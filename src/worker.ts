// The plugin's worker: reads the focused workspace and every local Git workspace through the host
// API, runs `git` for branch sync, changed files and submodules, asks an AI backend for
// commit messages, and calls Fork's bundled `fork_cli` to open things in Fork. Orca transpiles
// this file when it loads: no build step.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import type {
  ChangeTone,
  CommitResult,
  CurrentWorkspace,
  FileChange,
  ForkState,
  MessageResult,
  OpenResult,
  SubmoduleInfo,
  WorkspaceRow
} from './protocol'

const ITEM_ID = 'fork'
const COMMAND_OPEN = 'fork-bridge.open'
const COMMAND_CHANGES = 'fork-bridge.changes'
const COMMAND_REFRESH = 'fork-bridge.refresh'
const SETTING_CLI = 'forkCliPath'
const SETTING_AI_KEY = 'aiApiKey'
const SETTING_AI_BASE = 'aiBaseUrl'
const SETTING_AI_MODEL = 'aiModel'

const DEFAULT_INTERVAL_MS = 15_000
const EVENT_DEBOUNCE_MS = 400
const GIT_TIMEOUT_MS = 6_000
const FORK_TIMEOUT_MS = 4_000
const ADD_TIMEOUT_MS = 15_000
const COMMIT_TIMEOUT_MS = 30_000
const AI_API_TIMEOUT_MS = 30_000
const AI_CLI_TIMEOUT_MS = 90_000
const TEXT_MAX = 64
const TOOLTIP_MAX = 256
const MAX_FILES = 100
const GIT_CONCURRENCY = 4
const MESSAGE_MAX = 4000
const PROMPT_DIFF_MAX = 10_000

const DEFAULT_DASHSCOPE_BASE = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
const DEFAULT_OPENAI_BASE = 'https://api.openai.com/v1'
const DEFAULT_DEEPSEEK_BASE = 'https://api.deepseek.com/v1'

const NO_FOCUS_MESSAGE = '没有聚焦的工作区，先在 Orca 里选择一个工作区。'
const MISSING_WORKSPACE_MESSAGE = '找不到这个本地 Git 工作区，可能已被移除。'
const MISSING_CLI_MESSAGE =
  '未找到 fork_cli：请安装 Fork，或在「设置 → 插件 → Fork 集成」中填写 Fork CLI 路径。'
const MAIN_EMPTY_MESSAGE =
  '没有可提交的改动。若改动只在子模块内部，请在对应子模块中提交。'
const AI_NOT_CONFIGURED_MESSAGE =
  '未配置 AI：请在「设置 → 插件 → Fork 集成」填写 AI API Key（OpenAI 兼容接口），或设置环境变量 FORK_BRIDGE_AI_API_KEY，或安装并登录 qoderclicn。'
const AI_SYSTEM_PROMPT =
  '你是一个 Git 提交信息助手。只输出提交信息本身，不要代码块、引号或解释。'

type WorkspaceListRow = {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  project?: string | null
  projectId?: string | null
  path: string
  branch: string | null
  hostId: string | null
}

type WorkspaceContext = {
  workspaceId?: string
  branch: string
  displayName: string
  terminals: { id: string; title?: string }[]
}

type ProcessResult = {
  code: number | null
  signal: string | null
  stdout: string
  stderr: string
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(1, max - 1))}…`
}

function unrefTimer(handle: unknown): void {
  const timer = handle as { unref?: () => void }
  if (typeof timer.unref === 'function') timer.unref()
}

function runProcess(
  command: string,
  args: readonly string[],
  timeoutMs: number,
  options?: { cwd?: string }
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>
    try {
      child = options?.cwd ? spawn(command, args, { cwd: options.cwd }) : spawn(command, args)
    } catch (error) {
      reject(new Error(`无法运行 ${command}：${toError(error).message}`))
      return
    }
    let stdout = ''
    let stderr = ''
    const outDecoder = new TextDecoder()
    const errDecoder = new TextDecoder()
    let settled = false
    let timer: number | null = null
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      fn()
    }
    child.stdout?.on('data', (chunk) => {
      stdout += outDecoder.decode(chunk, { stream: true })
    })
    child.stderr?.on('data', (chunk) => {
      stderr += errDecoder.decode(chunk, { stream: true })
    })
    child.stdout?.on('error', () => {})
    child.stderr?.on('error', () => {})
    child.on('error', (error) => {
      finish(() => reject(new Error(`无法运行 ${command}：${error.message}`)))
    })
    child.on('close', (code, signal) => {
      stdout += outDecoder.decode()
      stderr += errDecoder.decode()
      finish(() => resolve({ code, signal, stdout, stderr }))
    })
    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // The process may already be gone.
      }
      finish(() => reject(new Error(`${command} 超时（${timeoutMs} 毫秒）`)))
    }, timeoutMs)
    unrefTimer(timer)
  })
}

export function describeChange(code: string): { label: string; tone: ChangeTone } {
  if (code === '??') return { label: '未跟踪', tone: 'neutral' }
  if (code === '!!') return { label: '忽略', tone: 'neutral' }
  if (code.includes('U') || code === 'AA' || code === 'DD') return { label: '冲突', tone: 'danger' }
  if (code.includes('R')) return { label: '重命名', tone: 'accent' }
  if (code.includes('C')) return { label: '复制', tone: 'accent' }
  if (code.includes('A')) return { label: '新增', tone: 'success' }
  if (code.includes('D')) return { label: '删除', tone: 'danger' }
  if (code.includes('M')) return { label: '修改', tone: 'warning' }
  if (code.includes('T')) return { label: '类型变更', tone: 'accent' }
  return { label: '改动', tone: 'neutral' }
}

/** Parses `git status --porcelain=v1 -z` output: NUL-separated `XY PATH` tokens, renames carry the old path as the next token. */
export function parsePorcelainZ(output: string): FileChange[] {
  const tokens = output.split('\0')
  const files: FileChange[] = []
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.length < 4) continue
    const code = token.slice(0, 2)
    const path = token.slice(3)
    if (!path) continue
    if (code.includes('R') || code.includes('C')) index += 1
    if (code === '!!') continue
    const described = describeChange(code)
    files.push({ path, status: code.trim(), ...described })
  }
  return files
}

export function isSafeRelativePath(file: string): boolean {
  if (!file || file.includes('\0') || file.startsWith('/')) return false
  const segments = file.split('/')
  return segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..')
}

async function gitChangedFiles(path: string): Promise<FileChange[]> {
  const result = await runProcess(
    'git',
    ['-C', path, 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
    GIT_TIMEOUT_MS
  )
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim() || `退出码 ${result.code}`
    throw new Error(`git status 失败：${truncate(detail, 200)}`)
  }
  return parsePorcelainZ(result.stdout)
}

async function gitAheadBehind(path: string): Promise<{ ahead: number; behind: number }> {
  try {
    const result = await runProcess(
      'git',
      ['-C', path, 'rev-list', '--left-right', '--count', '@{upstream}...HEAD'],
      GIT_TIMEOUT_MS
    )
    if (result.code !== 0) return { ahead: 0, behind: 0 }
    const parts = result.stdout.trim().split(/\s+/)
    const behind = Number.parseInt(parts[0] ?? '', 10)
    const ahead = Number.parseInt(parts[1] ?? '', 10)
    return {
      ahead: Number.isFinite(ahead) && ahead > 0 ? ahead : 0,
      behind: Number.isFinite(behind) && behind > 0 ? behind : 0
    }
  } catch {
    return { ahead: 0, behind: 0 }
  }
}

export type SubmoduleStatusEntry = { prefix: string; sha: string; path: string }

/** Parses `git submodule status` lines: `<prefix><sha> <path> (<describe>)`, prefix is ' ', '+', '-' or 'U'. */
export function parseSubmoduleStatus(output: string): SubmoduleStatusEntry[] {
  const entries: SubmoduleStatusEntry[] = []
  for (const rawLine of output.split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    if (line.length < 43) continue
    const prefix = line[0]
    if (prefix !== ' ' && prefix !== '+' && prefix !== '-' && prefix !== 'U') continue
    const sha = line.slice(1, 41)
    if (!/^[0-9a-fA-F]{40}$/.test(sha)) continue
    let rest = line.slice(42)
    if (rest.endsWith(')')) {
      const open = rest.lastIndexOf(' (')
      if (open >= 0) rest = rest.slice(0, open)
    }
    const path = rest.trim()
    if (!path) continue
    entries.push({ prefix, sha, path })
  }
  return entries
}

async function gitSubmoduleStatus(superPath: string): Promise<SubmoduleStatusEntry[]> {
  const result = await runProcess('git', ['-C', superPath, 'submodule', 'status'], GIT_TIMEOUT_MS)
  if (result.code !== 0) return []
  return parseSubmoduleStatus(result.stdout)
}

async function gitText(repoPath: string, args: readonly string[]): Promise<string> {
  try {
    const result = await runProcess('git', ['-C', repoPath, ...args], GIT_TIMEOUT_MS)
    return result.code === 0 ? result.stdout : ''
  } catch {
    return ''
  }
}

async function readSubmodule(
  superPath: string,
  entry: SubmoduleStatusEntry
): Promise<SubmoduleInfo> {
  const name = entry.path.split('/').filter(Boolean).pop() ?? entry.path
  const base = { path: entry.path, name, pointerChanged: entry.prefix === '+' }
  if (entry.prefix === '-') {
    return {
      ...base,
      branch: null,
      sha: null,
      changedCount: 0,
      state: 'uninitialized',
      label: '未初始化',
      tone: 'neutral',
      error: null
    }
  }
  if (entry.prefix === 'U') {
    return {
      ...base,
      branch: null,
      sha: entry.sha.slice(0, 7),
      changedCount: 0,
      state: 'conflict',
      label: '冲突',
      tone: 'danger',
      error: '子模块有合并冲突，请先解决冲突。'
    }
  }
  const repoPath = join(superPath, entry.path)
  try {
    const files = await gitChangedFiles(repoPath)
    const head = await runProcess('git', ['-C', repoPath, 'rev-parse', '--short', 'HEAD'], GIT_TIMEOUT_MS)
    const sha = head.code === 0 && head.stdout.trim() ? head.stdout.trim() : entry.sha.slice(0, 7)
    const sym = await runProcess(
      'git',
      ['-C', repoPath, 'symbolic-ref', '--short', '-q', 'HEAD'],
      GIT_TIMEOUT_MS
    )
    const branch = sym.code === 0 ? sym.stdout.trim() || null : null
    const changedCount = files.length
    const parts: string[] = []
    if (changedCount > 0) parts.push(`${changedCount} 改动`)
    if (base.pointerChanged) parts.push('主仓库指针待提交')
    const dirty = parts.length > 0
    return {
      ...base,
      branch,
      sha,
      changedCount,
      state: dirty ? 'dirty' : 'clean',
      label: dirty ? parts.join(' · ') : '干净',
      tone: changedCount > 0 ? 'warning' : dirty ? 'accent' : 'neutral',
      error: null
    }
  } catch (error) {
    return {
      ...base,
      branch: null,
      sha: entry.sha.slice(0, 7),
      changedCount: 0,
      state: 'error',
      label: '读取失败',
      tone: 'warning',
      error: toError(error).message
    }
  }
}

async function listSubmodules(superPath: string): Promise<SubmoduleInfo[]> {
  try {
    const entries = await gitSubmoduleStatus(superPath)
    if (entries.length === 0) return []
    return await mapLimit(entries, GIT_CONCURRENCY, (entry) => readSubmodule(superPath, entry))
  } catch {
    return []
  }
}

/** Finds Fork's bundled CLI: env override, the setting, the app bundle, then `fork` on PATH. */
export function resolveForkCli(
  env: Record<string, string | undefined>,
  settingPath: string
): string | null {
  const override = (env.FORK_BRIDGE_CLI ?? '').trim() || settingPath.trim()
  if (override === 'off' || override === 'none') return null
  if (override) return existsSync(override) ? override : null
  const home = env.HOME || homedir()
  const candidates = [
    '/Applications/Fork.app/Contents/Resources/fork_cli',
    join(home, 'Applications', 'Fork.app', 'Contents', 'Resources', 'fork_cli')
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  const windows = process.platform === 'win32'
  const delimiter = windows ? ';' : ':'
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, windows ? 'fork.exe' : 'fork')
    if (existsSync(candidate)) return candidate
  }
  return null
}

function isLocalHost(hostId: string | null): boolean {
  return hostId === null || hostId === 'local'
}

function isGitDir(path: string): boolean {
  return existsSync(join(path, '.git'))
}

function findFocusedRow(
  rows: WorkspaceListRow[],
  context: WorkspaceContext | null
): WorkspaceListRow | null {
  if (!context) return null
  if (context.workspaceId) {
    const byId = rows.find((row) => row.id === context.workspaceId)
    if (byId) return byId
  }
  const byNameBranch = rows.find(
    (row) => row.name === context.displayName && row.branch === context.branch
  )
  if (byNameBranch) return byNameBranch
  const byName = rows.find((row) => row.name === context.displayName)
  if (byName) return byName
  if (context.branch) {
    const byBranch = rows.find((row) => row.branch === context.branch)
    if (byBranch) return byBranch
  }
  return null
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const runners: Promise<void>[] = []
  const count = Math.min(Math.max(limit, 1), items.length)
  for (let runner = 0; runner < count; runner += 1) {
    runners.push(
      (async () => {
        while (next < items.length) {
          const current = next
          next += 1
          results[current] = await worker(items[current], current)
        }
      })()
    )
  }
  await Promise.all(runners)
  return results
}

function resolveInterval(raw: string | undefined): number {
  const text = (raw ?? '').trim()
  if (!text) return DEFAULT_INTERVAL_MS
  const value = Number(text)
  if (!Number.isFinite(value)) return DEFAULT_INTERVAL_MS
  if (value === 0) return 0
  if (value < 0) return DEFAULT_INTERVAL_MS
  return Math.max(1000, Math.floor(value))
}

function syncText(ahead: number, behind: number): string {
  let text = ''
  if (ahead > 0) text += ` ↑${ahead}`
  if (behind > 0) text += ` ↓${behind}`
  return text
}

export function statusTextOf(state: ForkState): string {
  const cur = state.current
  if (!cur) return state.error ? 'Fork · 读取失败' : 'Fork'
  if (cur.path === null) return 'Fork · 非 Git 工作区'
  const branch = cur.branch ?? 'HEAD'
  if (cur.error) return truncate(`${branch} · 读取失败`, TEXT_MAX)
  const summary = cur.fileTotal === 0 ? '无改动' : `${cur.fileTotal} 改动`
  return truncate(`${branch}${syncText(cur.ahead, cur.behind)} · ${summary}`, TEXT_MAX)
}

export function statusToneOf(state: ForkState): 'neutral' | 'warning' {
  if (state.error || state.current?.error) return 'warning'
  return 'neutral'
}

export function statusTooltipOf(state: ForkState): string {
  const lines: string[] = ['Fork 集成']
  const cur = state.current
  if (!cur) {
    lines.push('没有聚焦的工作区')
  } else {
    const branch = cur.branch ?? 'HEAD'
    if (cur.path === null) {
      lines.push(`${cur.name} · ${branch}`)
      lines.push('不在本机或不是 Git 仓库')
    } else {
      lines.push(`${cur.name} · ${branch}${syncText(cur.ahead, cur.behind)}`)
      if (cur.error) lines.push(`Git 状态读取失败：${cur.error}`)
      else lines.push(cur.fileTotal === 0 ? '没有未提交的改动' : `${cur.fileTotal} 个改动文件`)
      lines.push('点击在 Fork 中查看改动')
    }
  }
  if (state.error) lines.push(state.error)
  return truncate(lines.join('\n'), TOOLTIP_MAX)
}

async function runFork(
  cli: string,
  path: string,
  command: 'open' | 'status' | 'log',
  extra: readonly string[] = []
): Promise<void> {
  const result = await runProcess(cli, ['-C', path, command, ...extra], FORK_TIMEOUT_MS)
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim() || `退出码 ${result.code}`
    throw new Error(`fork_cli 失败：${truncate(detail, 200)}`)
  }
}

export type AiSettings = { apiKey: string; baseUrl: string; model: string }

export type AiBackend =
  | { kind: 'api'; endpoint: string; apiKey: string; model: string }
  | { kind: 'cli'; command: string }
  | { kind: 'none'; error: string }

function joinEndpoint(base: string): string {
  const trimmed = base.trim().replace(/\/+$/, '')
  if (trimmed.endsWith('/chat/completions')) return trimmed
  return `${trimmed}/chat/completions`
}

export function defaultModelForBase(base: string): string {
  const lower = base.toLowerCase()
  if (lower.includes('dashscope')) return 'qwen-plus'
  if (lower.includes('deepseek')) return 'deepseek-chat'
  return 'gpt-4o-mini'
}

function findOnPath(env: Record<string, string | undefined>, names: readonly string[]): string | null {
  const windows = process.platform === 'win32'
  for (const dir of (env.PATH ?? '').split(windows ? ';' : ':')) {
    if (!dir) continue
    for (const name of names) {
      const candidate = join(dir, windows ? `${name}.exe` : name)
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

/**
 * Picks the AI backend: explicit API key (setting or FORK_BRIDGE_AI_API_KEY), then a local
 * qoderclicn CLI (FORK_BRIDGE_AI_CLI override or auto-detected), then implicit provider keys.
 */
export function resolveAiBackend(
  env: Record<string, string | undefined>,
  settings: AiSettings
): AiBackend {
  const settingKey = (settings.apiKey ?? '').trim()
  const settingBase = (settings.baseUrl ?? '').trim()
  const settingModel = (settings.model ?? '').trim()
  const envBase = (env.FORK_BRIDGE_AI_BASE_URL ?? '').trim()
  const envModel = (env.FORK_BRIDGE_AI_MODEL ?? '').trim()

  const explicitKey = settingKey || (env.FORK_BRIDGE_AI_API_KEY ?? '').trim()
  if (explicitKey) {
    const base = settingBase || envBase || DEFAULT_DASHSCOPE_BASE
    return {
      kind: 'api',
      endpoint: joinEndpoint(base),
      apiKey: explicitKey,
      model: settingModel || envModel || defaultModelForBase(base)
    }
  }

  const cliOverride = (env.FORK_BRIDGE_AI_CLI ?? '').trim()
  if (cliOverride === 'off' || cliOverride === 'none') {
    return { kind: 'none', error: AI_NOT_CONFIGURED_MESSAGE }
  }
  if (cliOverride) {
    if (!existsSync(cliOverride)) {
      return { kind: 'none', error: `未找到 AI CLI：${cliOverride}（环境变量 FORK_BRIDGE_AI_CLI）。` }
    }
    return { kind: 'cli', command: cliOverride }
  }
  const home = env.HOME || homedir()
  const localCli = join(home, '.local', 'bin', 'qoderclicn')
  if (existsSync(localCli)) return { kind: 'cli', command: localCli }
  const onPath = findOnPath(env, ['qoderclicn'])
  if (onPath) return { kind: 'cli', command: onPath }

  const providers: { key: string | undefined; base: string }[] = [
    { key: env.DEEPSEEK_API_KEY, base: DEFAULT_DEEPSEEK_BASE },
    { key: env.OPENAI_API_KEY, base: DEFAULT_OPENAI_BASE },
    { key: env.AI_DASHSCOPE_API_KEY || env.DASHSCOPE_API_KEY, base: DEFAULT_DASHSCOPE_BASE }
  ]
  for (const provider of providers) {
    const key = (provider.key ?? '').trim()
    if (!key) continue
    const base = envBase || provider.base
    return {
      kind: 'api',
      endpoint: joinEndpoint(base),
      apiKey: key,
      model: envModel || defaultModelForBase(base)
    }
  }
  return { kind: 'none', error: AI_NOT_CONFIGURED_MESSAGE }
}

/** Drops CLI noise lines and wrapping code fences/quotes from an AI reply. */
export function cleanAiMessage(raw: string): string {
  const lines = raw
    .split(/\r?\n/)
    .filter(
      (line) =>
        !/^\s*Skill command '.*' was renamed to '.*'/.test(line) &&
        !/^\s*\d+ warnings? loading skill configs/.test(line)
    )
  let text = lines.join('\n').trim()
  const fenced = text.match(/^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```$/)
  if (fenced) text = fenced[1].trim()
  if (text.length >= 2) {
    const first = text[0]
    const last = text[text.length - 1]
    const pairs = ['"', "'", '`']
    if (first === last && pairs.includes(first)) text = text.slice(1, -1).trim()
  }
  return truncate(text, MESSAGE_MAX)
}

function extractContent(parsed: unknown): string {
  if (!parsed || typeof parsed !== 'object') return ''
  const choices = (parsed as { choices?: unknown }).choices
  if (!Array.isArray(choices) || choices.length === 0) return ''
  const first = choices[0] as { message?: { content?: unknown } } | null
  const content = first?.message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : ''
      )
      .join('')
  }
  return ''
}

async function callAiApi(
  backend: { endpoint: string; apiKey: string; model: string },
  prompt: string
): Promise<string> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), AI_API_TIMEOUT_MS)
  unrefTimer(timer)
  try {
    let response: Response
    try {
      response = await fetch(backend.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${backend.apiKey}`
        },
        body: JSON.stringify({
          model: backend.model,
          messages: [
            { role: 'system', content: AI_SYSTEM_PROMPT },
            { role: 'user', content: prompt }
          ],
          temperature: 0.3,
          stream: false
        }),
        signal: controller.signal
      })
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error(`AI 请求超时（${AI_API_TIMEOUT_MS / 1000} 秒）。`)
      }
      throw new Error(`AI 请求失败：${toError(error).message}`)
    }
    const bodyText = await response.text()
    let parsed: unknown = null
    try {
      parsed = JSON.parse(bodyText)
    } catch {
      parsed = null
    }
    if (!response.ok) {
      let detail = bodyText
      if (parsed && typeof parsed === 'object') {
        const err = (parsed as { error?: unknown }).error
        if (err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string') {
          detail = (err as { message: string }).message
        } else if (typeof (parsed as { message?: unknown }).message === 'string') {
          detail = (parsed as { message: string }).message
        }
      }
      throw new Error(`AI 接口返回 ${response.status}：${truncate(detail.trim().replace(/\s+/g, ' '), 200)}`)
    }
    const content = extractContent(parsed)
    if (!content.trim()) throw new Error('AI 没有返回内容。')
    return content
  } finally {
    clearTimeout(timer)
  }
}

async function callAiCli(command: string, prompt: string): Promise<string> {
  const result = await runProcess(
    command,
    ['-p', '--no-session-persistence', '--output-format', 'text', prompt],
    AI_CLI_TIMEOUT_MS,
    { cwd: tmpdir() }
  )
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim() || `退出码 ${result.code}`
    throw new Error(`AI CLI 失败：${truncate(detail.replace(/\s+/g, ' '), 200)}`)
  }
  const message = cleanAiMessage(result.stdout)
  if (!message) throw new Error('AI CLI 没有返回内容。')
  return message
}

type CommitContext = {
  branch: string
  statusLines: string
  stat: string
  diff: string
  untracked: string
  recent: string
}

async function collectCommitContext(
  repoPath: string
): Promise<{ ok: true; files: FileChange[]; context: CommitContext } | { ok: false; error: string }> {
  let files: FileChange[]
  try {
    files = await gitChangedFiles(repoPath)
  } catch (error) {
    return { ok: false, error: toError(error).message }
  }
  if (files.length === 0) return { ok: false, error: '没有可提交的改动。' }
  const [stat, diffHead, untracked, recent, branch] = await Promise.all([
    gitText(repoPath, ['diff', 'HEAD', '--stat']),
    gitText(repoPath, ['diff', 'HEAD']),
    gitText(repoPath, ['ls-files', '--others', '--exclude-standard']),
    gitText(repoPath, ['log', '-8', '--pretty=%s']),
    gitText(repoPath, ['symbolic-ref', '--short', '-q', 'HEAD'])
  ])
  let diff = diffHead
  if (!diff.trim()) diff = await gitText(repoPath, ['diff'])
  const untrackedLines = untracked
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 40)
  return {
    ok: true,
    files,
    context: {
      branch: branch.trim(),
      statusLines: files
        .slice(0, 60)
        .map((file) => `${file.status.padEnd(2)} ${file.path}`)
        .join('\n'),
      stat: stat.trim(),
      diff: diff.trim(),
      untracked: untrackedLines.join('\n'),
      recent: recent.trim()
    }
  }
}

function buildCommitPrompt(heading: string, context: CommitContext): string {
  const parts: string[] = []
  parts.push('请为下面的 Git 改动写一条提交信息。')
  parts.push(`仓库：${heading}${context.branch ? `，分支：${context.branch}` : ''}`)
  parts.push('')
  parts.push('要求：')
  parts.push('- 只输出提交信息本身，不要代码块、引号或解释。')
  parts.push('- 第一行是简明标题（不超过 72 个字符），用 Conventional Commits 风格（feat:、fix:、docs:、refactor:、chore: 等），可选空行后写要点。')
  parts.push('- 语言与最近提交的标题一致；没有可参考的最近提交时用中文。')
  parts.push('')
  parts.push('## 改动状态')
  parts.push(truncate(context.statusLines, 2000))
  if (context.stat) parts.push('', '## diff --stat', truncate(context.stat, 1500))
  if (context.untracked) parts.push('', '## 未跟踪的新文件', truncate(context.untracked, 1000))
  if (context.recent) parts.push('', '## 最近提交', truncate(context.recent, 800))
  if (context.diff) parts.push('', '## diff', truncate(context.diff, PROMPT_DIFF_MAX))
  return parts.join('\n')
}

let stopActive: (() => void) | null = null

export function deactivate(): void {
  stopActive?.()
  stopActive = null
}

export default function activate(orca: OrcaWorkerApi): void {
  stopActive?.()
  const env = process.env
  const subscriptions: Disposable[] = []
  let snapshot: ForkState = {
    current: null,
    workspaces: [],
    hiddenCount: 0,
    truncated: false,
    cliPath: null,
    error: null
  }
  let disposed = false
  let activeRefresh: Promise<void> | null = null
  let pendingAgain = false
  let eventTimer: number | null = null
  let timer: number | null = null
  let lastStatus = ''
  let lastPosted = ''
  let loggedFailure = ''
  let warnedNoSurface = false

  async function readCliPath(): Promise<string | null> {
    let settingPath = ''
    try {
      const value = await orca.settings.get(SETTING_CLI)
      if (typeof value === 'string') settingPath = value
    } catch (error) {
      orca.log(`读取设置失败：${toError(error).message}`)
    }
    return resolveForkCli(env, settingPath)
  }

  async function publish(): Promise<void> {
    if (disposed) return
    if (orca.host.has('statusBar.update')) {
      const text = statusTextOf(snapshot)
      const tone = statusToneOf(snapshot)
      const tooltip = statusTooltipOf(snapshot)
      const statusKey = `${tone}|${text}|${tooltip}`
      if (statusKey !== lastStatus) {
        try {
          await orca.host.call('statusBar.update', {
            id: ITEM_ID,
            text,
            icon: 'branch',
            tone,
            tooltip,
            visible: true
          })
          lastStatus = statusKey
        } catch (error) {
          orca.log(`更新状态栏失败：${toError(error).message}`)
        }
      }
    } else if (!warnedNoSurface) {
      warnedNoSurface = true
      orca.log('此 Orca 版本不支持状态栏更新，侧栏仍可使用。')
    }
    if (disposed) return
    const stateKey = JSON.stringify(snapshot)
    if (stateKey !== lastPosted) {
      try {
        orca.panels.post('fork-bridge.state', snapshot)
        lastPosted = stateKey
      } catch (error) {
        orca.log(`推送面板状态失败：${toError(error).message}`)
      }
    }
  }

  async function refreshOnce(): Promise<void> {
    let context: WorkspaceContext | null = null
    let list: { workspaces: WorkspaceListRow[]; truncated: boolean } | null = null
    let hostErrorText: string | null = null

    try {
      context = await orca.host.call('workspace.readContext')
    } catch (error) {
      hostErrorText = `读取当前工作区失败：${toError(error).message}`
    }
    try {
      list = await orca.host.call('workspace.list', {})
    } catch (error) {
      hostErrorText = hostErrorText ?? `读取工作区列表失败：${toError(error).message}`
    }
    if (disposed) return
    const cliPath = await readCliPath()
    if (disposed) return

    const rows = list?.workspaces ?? []
    const local: { row: WorkspaceListRow; path: string }[] = []
    let hiddenCount = 0
    for (const row of rows) {
      if (isLocalHost(row.hostId) && row.path && isGitDir(row.path)) {
        local.push({ row, path: row.path })
      } else {
        hiddenCount += 1
      }
    }

    const infos = await mapLimit(local, GIT_CONCURRENCY, async (entry) => {
      try {
        const files = await gitChangedFiles(entry.path)
        return { files, error: null as string | null }
      } catch (error) {
        return { files: [] as FileChange[], error: toError(error).message }
      }
    })
    if (disposed) return

    const focused = findFocusedRow(rows, context)
    const focusedId = focused?.id ?? null

    const workspaces: WorkspaceRow[] = local.map((entry, index) => ({
      id: entry.row.id,
      name: entry.row.name,
      path: entry.path,
      branch: entry.row.branch,
      current: focusedId !== null && entry.row.id === focusedId,
      changedCount: infos[index].files.length,
      error: infos[index].error
    }))

    let current: CurrentWorkspace | null = null
    if (context || focused) {
      const name = focused?.name || context?.displayName || '工作区'
      const branch = focused?.branch ?? (context && context.branch ? context.branch : null)
      const localIndex = focusedId === null ? -1 : local.findIndex((entry) => entry.row.id === focusedId)
      if (localIndex >= 0) {
        const info = infos[localIndex]
        let ahead = 0
        let behind = 0
        let submodules: SubmoduleInfo[] = []
        let files = info.files
        if (!info.error) {
          const [sync, subs] = await Promise.all([
            gitAheadBehind(local[localIndex].path),
            listSubmodules(local[localIndex].path)
          ])
          ahead = sync.ahead
          behind = sync.behind
          submodules = subs
          if (submodules.length > 0) {
            const subPaths = new Set(submodules.map((sub) => sub.path))
            files = files.map((file) => {
              const normalized = file.path.replace(/\/+$/, '')
              if (!subPaths.has(normalized)) return file
              return { ...file, status: 'S', label: '子模块', tone: 'accent' as ChangeTone }
            })
          }
        }
        if (disposed) return
        current = {
          id: local[localIndex].row.id,
          name,
          path: local[localIndex].path,
          branch,
          ahead,
          behind,
          files: files.slice(0, MAX_FILES),
          fileTotal: files.length,
          submodules,
          error: info.error
        }
      } else {
        current = {
          id: focused?.id ?? context?.workspaceId ?? '',
          name,
          path: null,
          branch,
          ahead: 0,
          behind: 0,
          files: [],
          fileTotal: 0,
          submodules: [],
          error: null
        }
      }
    }
    if (disposed) return

    snapshot = {
      current,
      workspaces,
      hiddenCount,
      truncated: list?.truncated ?? false,
      cliPath,
      error: hostErrorText
    }

    if (hostErrorText) {
      if (loggedFailure !== hostErrorText) {
        loggedFailure = hostErrorText
        orca.log(hostErrorText)
      }
    } else {
      loggedFailure = ''
    }
    await publish()
  }

  function refresh(): Promise<void> {
    if (activeRefresh) {
      pendingAgain = true
      return activeRefresh
    }
    activeRefresh = (async () => {
      try {
        do {
          pendingAgain = false
          await refreshOnce()
        } while (pendingAgain && !disposed)
      } catch (error) {
        const message = toError(error).message
        if (loggedFailure !== message) {
          loggedFailure = message
          orca.log(`刷新失败：${message}`)
        }
      } finally {
        activeRefresh = null
      }
    })()
    return activeRefresh
  }

  async function findWorkspaceRow(workspaceId: string): Promise<WorkspaceRow | null> {
    let row = snapshot.workspaces.find((item) => item.id === workspaceId)
    if (!row) {
      await refresh()
      row = snapshot.workspaces.find((item) => item.id === workspaceId)
    }
    return row ?? null
  }

  async function openWorkspace(
    workspaceId: string,
    view: 'repo' | 'changes',
    submodule?: string
  ): Promise<OpenResult> {
    const row = await findWorkspaceRow(workspaceId)
    if (!row) return { ok: false, error: MISSING_WORKSPACE_MESSAGE }
    let repoPath = row.path
    const sub = (submodule ?? '').trim().replace(/\/+$/, '')
    if (sub) {
      if (!isSafeRelativePath(sub)) return { ok: false, error: '子模块路径无效。' }
      const entries = await gitSubmoduleStatus(row.path)
      const entry = entries.find((item) => item.path === sub)
      if (!entry) return { ok: false, error: '找不到这个子模块。' }
      if (entry.prefix === '-') return { ok: false, error: '子模块尚未初始化，无法在 Fork 中打开。' }
      repoPath = join(row.path, sub)
    }
    const cli = await readCliPath()
    if (!cli) return { ok: false, error: MISSING_CLI_MESSAGE }
    try {
      await runFork(cli, repoPath, view === 'changes' ? 'status' : 'open')
      return { ok: true }
    } catch (error) {
      const message = toError(error).message
      orca.log(message)
      return { ok: false, error: message }
    }
  }

  async function openFileHistory(workspaceId: string, file: string): Promise<OpenResult> {
    if (!isSafeRelativePath(file)) return { ok: false, error: '文件路径无效。' }
    const row = await findWorkspaceRow(workspaceId)
    if (!row) return { ok: false, error: MISSING_WORKSPACE_MESSAGE }
    const cli = await readCliPath()
    if (!cli) return { ok: false, error: MISSING_CLI_MESSAGE }
    try {
      await runFork(cli, row.path, 'log', ['--', file])
      return { ok: true }
    } catch (error) {
      const message = toError(error).message
      orca.log(message)
      return { ok: false, error: message }
    }
  }

  type CommitTarget = {
    row: WorkspaceRow
    repoPath: string
    isSubmodule: boolean
    submodulePath: string | null
    label: string
  }

  async function resolveTarget(
    workspaceId: string,
    submodule: string | undefined
  ): Promise<{ ok: true; target: CommitTarget } | { ok: false; error: string }> {
    const row = await findWorkspaceRow(workspaceId)
    if (!row) return { ok: false, error: MISSING_WORKSPACE_MESSAGE }
    const sub = (submodule ?? '').trim().replace(/\/+$/, '')
    if (!sub) {
      return {
        ok: true,
        target: {
          row,
          repoPath: row.path,
          isSubmodule: false,
          submodulePath: null,
          label: `主仓库 ${row.name}`
        }
      }
    }
    if (!isSafeRelativePath(sub)) return { ok: false, error: '子模块路径无效。' }
    const entries = await gitSubmoduleStatus(row.path)
    const entry = entries.find((item) => item.path === sub)
    if (!entry) return { ok: false, error: '找不到这个子模块。' }
    if (entry.prefix === '-') return { ok: false, error: '子模块尚未初始化，无法提交。' }
    if (entry.prefix === 'U') return { ok: false, error: '子模块有冲突，请先解决冲突。' }
    const name = sub.split('/').filter(Boolean).pop() ?? sub
    return {
      ok: true,
      target: {
        row,
        repoPath: join(row.path, sub),
        isSubmodule: true,
        submodulePath: sub,
        label: `子模块 ${name}`
      }
    }
  }

  async function commitTarget(
    workspaceId: string,
    submodule: string | undefined,
    rawMessage: string
  ): Promise<CommitResult> {
    const message = rawMessage.trim()
    if (!message) return { ok: false, error: '请填写提交信息。' }
    if (message.length > MESSAGE_MAX) {
      return { ok: false, error: `提交信息太长（最多 ${MESSAGE_MAX} 字符）。` }
    }
    const resolved = await resolveTarget(workspaceId, submodule)
    if (!resolved.ok) return { ok: false, error: resolved.error }
    const { target } = resolved
    const emptyMessage = target.isSubmodule ? '没有可提交的改动。' : MAIN_EMPTY_MESSAGE
    try {
      const files = await gitChangedFiles(target.repoPath)
      if (files.length === 0) return { ok: false, error: emptyMessage }
      const added = await runProcess('git', ['-C', target.repoPath, 'add', '-A'], ADD_TIMEOUT_MS)
      if (added.code !== 0) {
        const detail = (added.stderr || added.stdout).trim() || `退出码 ${added.code}`
        return { ok: false, error: `git add 失败：${truncate(detail, 300)}` }
      }
      const staged = await runProcess(
        'git',
        ['-C', target.repoPath, 'diff', '--cached', '--quiet'],
        GIT_TIMEOUT_MS
      )
      if (staged.code === 0) return { ok: false, error: emptyMessage }
      if (staged.code !== 1) {
        const detail = (staged.stderr || staged.stdout).trim() || `退出码 ${staged.code}`
        return { ok: false, error: `git diff 失败：${truncate(detail, 300)}` }
      }
      const committed = await runProcess(
        'git',
        ['-C', target.repoPath, 'commit', '-m', message],
        COMMIT_TIMEOUT_MS
      )
      if (committed.code !== 0) {
        const raw = (committed.stderr || committed.stdout).trim()
        if (/nothing (added )?to commit|no changes added to commit/i.test(raw)) {
          return { ok: false, error: emptyMessage }
        }
        if (/Please tell me who you are|unable to auto-detect email|empty ident name/i.test(raw)) {
          return { ok: false, error: 'git 未配置提交者信息，请先设置 user.name 和 user.email。' }
        }
        return { ok: false, error: `git commit 失败：${truncate(raw || `退出码 ${committed.code}`, 300)}` }
      }
      const head = await runProcess('git', ['-C', target.repoPath, 'rev-parse', '--short', 'HEAD'], GIT_TIMEOUT_MS)
      const sha = head.code === 0 ? head.stdout.trim() || undefined : undefined
      const subjectRun = await runProcess('git', ['-C', target.repoPath, 'log', '-1', '--pretty=%s'], GIT_TIMEOUT_MS)
      const subject =
        (subjectRun.code === 0 ? subjectRun.stdout.trim() : '') || message.split('\n')[0]
      await refresh()
      return { ok: true, sha, subject, changedCount: files.length }
    } catch (error) {
      const detail = toError(error).message
      orca.log(detail)
      return { ok: false, error: detail }
    }
  }

  async function readAiSettings(): Promise<AiSettings> {
    const read = async (key: string): Promise<string> => {
      try {
        const value = await orca.settings.get(key)
        return typeof value === 'string' ? value : ''
      } catch (error) {
        orca.log(`读取设置失败：${toError(error).message}`)
        return ''
      }
    }
    return {
      apiKey: await read(SETTING_AI_KEY),
      baseUrl: await read(SETTING_AI_BASE),
      model: await read(SETTING_AI_MODEL)
    }
  }

  async function generateCommitMessage(
    workspaceId: string,
    submodule: string | undefined
  ): Promise<MessageResult> {
    const resolved = await resolveTarget(workspaceId, submodule)
    if (!resolved.ok) return { ok: false, error: resolved.error }
    const { target } = resolved
    const collected = await collectCommitContext(target.repoPath)
    if (!collected.ok) return { ok: false, error: collected.error }
    const backend = resolveAiBackend(env, await readAiSettings())
    if (backend.kind === 'none') return { ok: false, error: backend.error }
    const heading = target.isSubmodule
      ? `${target.label}（${target.row.name}/${target.submodulePath ?? ''}）`
      : target.label
    const prompt = buildCommitPrompt(heading, collected.context)
    try {
      const raw =
        backend.kind === 'api'
          ? await callAiApi(backend, prompt)
          : await callAiCli(backend.command, prompt)
      const message = cleanAiMessage(raw)
      if (!message) return { ok: false, error: 'AI 没有返回内容。' }
      return { ok: true, message }
    } catch (error) {
      const detail = toError(error).message
      orca.log(detail)
      return { ok: false, error: detail }
    }
  }

  subscriptions.push(
    orca.panels.handle('fork-bridge.state', async () => {
      await refresh()
      return snapshot
    })
  )
  subscriptions.push(
    orca.panels.handle('fork-bridge.open', async (input) => {
      if (!input || typeof input.workspaceId !== 'string' || !input.workspaceId) {
        return { ok: false, error: '缺少工作区。' }
      }
      return openWorkspace(
        input.workspaceId,
        input.view === 'changes' ? 'changes' : 'repo',
        typeof input.submodule === 'string' ? input.submodule : undefined
      )
    })
  )
  subscriptions.push(
    orca.panels.handle('fork-bridge.log', async (input) => {
      if (
        !input ||
        typeof input.workspaceId !== 'string' ||
        !input.workspaceId ||
        typeof input.file !== 'string'
      ) {
        return { ok: false, error: '缺少工作区或文件。' }
      }
      return openFileHistory(input.workspaceId, input.file)
    })
  )
  subscriptions.push(
    orca.panels.handle('fork-bridge.commit', async (input) => {
      if (!input || typeof input.workspaceId !== 'string' || !input.workspaceId) {
        return { ok: false, error: '缺少工作区。' }
      }
      if (typeof input.message !== 'string') return { ok: false, error: '请填写提交信息。' }
      if (input.submodule !== undefined && typeof input.submodule !== 'string') {
        return { ok: false, error: '子模块路径无效。' }
      }
      return commitTarget(input.workspaceId, input.submodule, input.message)
    })
  )
  subscriptions.push(
    orca.panels.handle('fork-bridge.generateMessage', async (input) => {
      if (!input || typeof input.workspaceId !== 'string' || !input.workspaceId) {
        return { ok: false, error: '缺少工作区。' }
      }
      if (input.submodule !== undefined && typeof input.submodule !== 'string') {
        return { ok: false, error: '子模块路径无效。' }
      }
      return generateCommitMessage(input.workspaceId, input.submodule)
    })
  )

  subscriptions.push(
    orca.commands.register(COMMAND_OPEN, async () => {
      await refresh()
      const cur = snapshot.current
      if (!cur) return NO_FOCUS_MESSAGE
      if (cur.path === null) return `当前工作区「${cur.name}」不在本机或不是 Git 仓库，Fork 无法打开。`
      const result = await openWorkspace(cur.id, 'repo')
      return result.ok
        ? `已在 Fork 中打开「${cur.name}」。`
        : `在 Fork 中打开失败：${result.error ?? '未知错误'}`
    })
  )
  subscriptions.push(
    orca.commands.register(COMMAND_CHANGES, async () => {
      await refresh()
      const cur = snapshot.current
      if (!cur) return NO_FOCUS_MESSAGE
      if (cur.path === null) return `当前工作区「${cur.name}」不在本机或不是 Git 仓库，Fork 无法打开。`
      const result = await openWorkspace(cur.id, 'changes')
      return result.ok
        ? `已在 Fork 中打开「${cur.name}」的改动视图。`
        : `在 Fork 中打开改动视图失败：${result.error ?? '未知错误'}`
    })
  )
  subscriptions.push(
    orca.commands.register(COMMAND_REFRESH, async () => {
      await refresh()
      const cur = snapshot.current
      if (!cur) return '已刷新：没有聚焦的工作区'
      if (cur.path === null) return `已刷新：当前工作区「${cur.name}」不在本机或不是 Git 仓库`
      const branch = cur.branch ?? 'HEAD'
      if (cur.error) return `已刷新：${cur.name}（${branch}）· 读取失败`
      const summary = cur.fileTotal === 0 ? '无改动' : `${cur.fileTotal} 个改动`
      return `已刷新：${cur.name}（${branch}${syncText(cur.ahead, cur.behind)}）· ${summary}`
    })
  )

  const schedule = (): void => {
    if (disposed) return
    if (eventTimer !== null) clearTimeout(eventTimer)
    eventTimer = setTimeout(() => {
      eventTimer = null
      void refresh()
    }, EVENT_DEBOUNCE_MS)
    unrefTimer(eventTimer)
  }
  subscriptions.push(orca.events.on('workspace.changed', schedule))
  subscriptions.push(orca.events.on('workspace.created', schedule))
  subscriptions.push(orca.events.on('workspace.removed', schedule))

  const intervalMs = resolveInterval(env.FORK_BRIDGE_INTERVAL_MS)
  if (intervalMs > 0) {
    timer = setInterval(() => {
      void refresh()
    }, intervalMs)
    unrefTimer(timer)
  }

  const stop = (): void => {
    if (disposed) return
    disposed = true
    if (timer !== null) clearInterval(timer)
    if (eventTimer !== null) clearTimeout(eventTimer)
    for (const subscription of subscriptions) {
      try {
        subscription.dispose()
      } catch {
        // Already disposed by Orca.
      }
    }
  }
  stopActive = stop

  void refresh()
}
