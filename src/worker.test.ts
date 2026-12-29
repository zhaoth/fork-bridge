// Runs src/worker.ts's activate(orca) with the orca object Orca passes, over a mock host.
// `git` and `fork_cli` are shell stubs on PATH so the tests stay deterministic; some tests use real git.
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  afterEach,
  assert,
  mockHost,
  mountWorker,
  test,
  type MockHost,
  type TestWorker
} from 'orca/testing'
import type { ForkState, SubmoduleInfo } from './protocol'
import * as main from './worker'
import {
  cleanAiMessage,
  parsePorcelainZ,
  parseSubmoduleStatus,
  resolveAiBackend
} from './worker'

const FAKE_FORK = [
  '#!/bin/sh',
  'if [ -n "$FAKE_FORK_LOG" ]; then printf \'%s\\n\' "$*" >> "$FAKE_FORK_LOG"; fi',
  'if [ -n "$FAKE_FORK_FAIL" ]; then printf \'%s\' "$FAKE_FORK_FAIL" >&2; exit 1; fi',
  'exit 0',
  ''
].join('\n')

const FAKE_GIT = [
  '#!/bin/sh',
  'if [ -n "$FAKE_GIT_LOG" ]; then printf \'%s\\n\' "$*" >> "$FAKE_GIT_LOG"; fi',
  'sub="$3"',
  'name=$(basename "$2")',
  'fixtures="$FAKE_GIT_FIXTURES"',
  'case "$sub" in',
  '  status)',
  '    if [ -f "$fixtures/status.$name" ]; then cat "$fixtures/status.$name"; exit 0; fi',
  '    printf \'fatal: not a git repository: %s\\n\' "$2" >&2',
  '    exit 128',
  '    ;;',
  '  rev-list)',
  '    if [ -f "$fixtures/rev.$name" ]; then cat "$fixtures/rev.$name"; exit 0; fi',
  '    exit 1',
  '    ;;',
  '  submodule)',
  '    if [ -f "$fixtures/submodule.$name" ]; then cat "$fixtures/submodule.$name"; fi',
  '    exit 0',
  '    ;;',
  '  diff)',
  '    if [ "$4" = "--cached" ]; then',
  '      if [ -f "$fixtures/staged.$name" ]; then cat "$fixtures/staged.$name"; exit 0; fi',
  '      exit 1',
  '    fi',
  '    if [ -f "$fixtures/diff.$name" ]; then cat "$fixtures/diff.$name"; fi',
  '    exit 0',
  '    ;;',
  '  ls-files)',
  '    if [ -f "$fixtures/untracked.$name" ]; then cat "$fixtures/untracked.$name"; fi',
  '    exit 0',
  '    ;;',
  '  log)',
  '    if [ -f "$fixtures/log.$name" ]; then cat "$fixtures/log.$name"; exit 0; fi',
  '    exit 0',
  '    ;;',
  '  symbolic-ref)',
  '    if [ -f "$fixtures/branch.$name" ]; then cat "$fixtures/branch.$name"; exit 0; fi',
  '    exit 1',
  '    ;;',
  '  rev-parse)',
  '    if [ -f "$fixtures/revparse.$name" ]; then cat "$fixtures/revparse.$name"; exit 0; fi',
  '    exit 1',
  '    ;;',
  '  add)',
  '    if [ "$FAKE_GIT_FAIL" = "add" ]; then printf \'fatal: add failed\\n\' >&2; exit 1; fi',
  '    exit 0',
  '    ;;',
  '  commit)',
  '    if [ -n "$FAKE_GIT_COMMIT_ERR" ]; then printf \'%s\' "$FAKE_GIT_COMMIT_ERR" >&2; exit 1; fi',
  '    if [ "$FAKE_GIT_FAIL" = "commit" ]; then printf \'fatal: commit failed\\n\' >&2; exit 1; fi',
  '    printf \'[main abc1234] ok\\n\'',
  '    exit 0',
  '    ;;',
  '  *) exit 1 ;;',
  'esac',
  ''
].join('\n')

const FAKE_AI_CLI = [
  '#!/bin/sh',
  'if [ -n "$FAKE_AI_LOG" ]; then printf \'%s\\n\' "$*" >> "$FAKE_AI_LOG"; fi',
  'if [ -n "$FAKE_AI_FAIL" ]; then printf \'%s\' "$FAKE_AI_FAIL" >&2; exit 1; fi',
  'printf "%s\\n" "Skill command \'/statusline\' was renamed to \'/statusline1\' because it conflicts with built-in command."',
  'printf "%s\\n" "Skill command \'/review\' was renamed to \'/review1\' because it conflicts with built-in command."',
  'printf "%s\\n" "1 warning loading skill configs. Use /skills to see details."',
  'printf \'feat: from local cli\\n\'',
  ''
].join('\n')

const AI_ENV_KEYS = [
  'FORK_BRIDGE_AI_API_KEY',
  'FORK_BRIDGE_AI_BASE_URL',
  'FORK_BRIDGE_AI_MODEL',
  'FORK_BRIDGE_AI_CLI',
  'FAKE_AI_LOG',
  'FAKE_AI_FAIL',
  'AI_DASHSCOPE_API_KEY',
  'DASHSCOPE_API_KEY',
  'DEEPSEEK_API_KEY',
  'OPENAI_API_KEY'
]

const basePath = process.env.PATH ?? ''
const savedEnv = new Map<string, string | undefined>()
const stops: (() => unknown)[] = []
const sandboxRoots: string[] = []
const servers: { close: () => Promise<void> }[] = []

function setEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  if (value === undefined) Reflect.deleteProperty(process.env, key)
  else process.env[key] = value
}

afterEach(async () => {
  for (const stop of stops.splice(0)) {
    try {
      await stop()
    } catch {
      // The worker may already be stopped.
    }
  }
  for (const server of servers.splice(0)) {
    await server.close()
  }
  for (const [key, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, key)
    else process.env[key] = value
  }
  savedEnv.clear()
  for (const root of sandboxRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

type Sandbox = {
  root: string
  bin: string
  fixtures: string
  cli: string
  aiCli: string
  forkLog: string
  gitLog: string
  aiLog: string
  repoA: string
  repoB: string
  plain: string
}

function writeExecutable(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o755 })
  chmodSync(path, 0o755)
}

function makeSandbox(fixtures: Record<string, string> = {}): Sandbox {
  const root = mkdtempSync(join(tmpdir(), 'fork-bridge-test-'))
  sandboxRoots.push(root)
  const bin = join(root, 'bin')
  const fixtureDir = join(root, 'fixtures')
  const repoA = join(root, 'repoA')
  const repoB = join(root, 'repoB')
  const plain = join(root, 'plain')
  mkdirSync(bin, { recursive: true })
  mkdirSync(fixtureDir, { recursive: true })
  mkdirSync(join(repoA, '.git'), { recursive: true })
  mkdirSync(join(repoB, '.git'), { recursive: true })
  mkdirSync(plain, { recursive: true })
  const cli = join(bin, 'fake-fork-cli')
  const aiCli = join(bin, 'fake-ai-cli')
  writeExecutable(cli, FAKE_FORK)
  writeExecutable(aiCli, FAKE_AI_CLI)
  writeExecutable(join(bin, 'git'), FAKE_GIT)
  for (const [name, content] of Object.entries(fixtures)) {
    writeFileSync(join(fixtureDir, name), content)
  }
  return {
    root,
    bin,
    fixtures: fixtureDir,
    cli,
    aiCli,
    forkLog: join(root, 'fork.log'),
    gitLog: join(root, 'git.log'),
    aiLog: join(root, 'ai.log'),
    repoA,
    repoB,
    plain
  }
}

function useSandbox(sb: Sandbox): void {
  setEnv('PATH', `${sb.bin}:${basePath}`)
  setEnv('FORK_BRIDGE_CLI', sb.cli)
  setEnv('FORK_BRIDGE_INTERVAL_MS', '0')
  setEnv('FAKE_FORK_LOG', sb.forkLog)
  setEnv('FAKE_GIT_LOG', sb.gitLog)
  setEnv('FAKE_GIT_FIXTURES', sb.fixtures)
  setEnv('FAKE_FORK_FAIL', undefined)
  setEnv('FAKE_GIT_FAIL', undefined)
  setEnv('FAKE_GIT_COMMIT_ERR', undefined)
  for (const key of AI_ENV_KEYS) setEnv(key, undefined)
  setEnv('FAKE_AI_LOG', sb.aiLog)
  setEnv('FAKE_AI_FAIL', undefined)
}

function fixtureMap(): Record<string, string> {
  return {
    'status.repoA': ' M src/app.ts\0?? notes.txt\0R  new name.ts\0old name.ts\0',
    'rev.repoA': '2\t1\n',
    'status.repoB': 'A  lib/new.ts\0'
  }
}

function contextA() {
  return { workspaceId: 'ws-1', branch: 'main', displayName: 'app', terminals: [] }
}

function workspaceList(sb: Sandbox) {
  return {
    workspaces: [
      { id: 'ws-1', kind: 'worktree', name: 'app', path: sb.repoA, branch: 'main', hostId: 'local' },
      { id: 'ws-2', kind: 'worktree', name: 'lib', path: sb.repoB, branch: 'feat/x', hostId: 'local' },
      { id: 'ws-3', kind: 'worktree', name: 'api', path: '/remote/api', branch: 'main', hostId: 'ssh:dev' },
      { id: 'ws-4', kind: 'folder', name: 'docs', path: sb.plain, branch: null, hostId: null }
    ],
    truncated: false
  }
}

async function startWorker(host: MockHost): Promise<TestWorker> {
  const worker = await mountWorker(main, { host })
  stops.push(() => worker.deactivate())
  return worker
}

async function waitFor<T>(check: () => T | null | undefined, timeoutMs: number): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = check()
    if (value !== null && value !== undefined) return value
    if (Date.now() - started > timeoutMs) throw new Error('等待超时')
    await new Promise<void>((resolve) => setTimeout(resolve, 25))
  }
}

function runGit(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args)
    let stderr = ''
    child.stderr?.on('data', (chunk) => {
      stderr += new TextDecoder().decode(chunk)
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`git ${args.join(' ')} 失败：${stderr.trim()}`))
    })
  })
}

test('reports the focused workspace, lists local repos and drives fork_cli', async () => {
  const sb = makeSandbox(fixtureMap())
  useSandbox(sb)
  const host = mockHost({
    results: {
      'workspace.readContext': contextA(),
      'workspace.list': workspaceList(sb)
    }
  })
  const worker = await startWorker(host)
  const state = await worker.request('fork-bridge.state')

  assert.deepEqual(state, {
    current: {
      id: 'ws-1',
      name: 'app',
      path: sb.repoA,
      branch: 'main',
      ahead: 1,
      behind: 2,
      files: [
        { path: 'src/app.ts', status: 'M', label: '修改', tone: 'warning' },
        { path: 'notes.txt', status: '??', label: '未跟踪', tone: 'neutral' },
        { path: 'new name.ts', status: 'R', label: '重命名', tone: 'accent' }
      ],
      fileTotal: 3,
      submodules: [],
      error: null
    },
    workspaces: [
      {
        id: 'ws-1',
        name: 'app',
        path: sb.repoA,
        branch: 'main',
        current: true,
        changedCount: 3,
        error: null
      },
      {
        id: 'ws-2',
        name: 'lib',
        path: sb.repoB,
        branch: 'feat/x',
        current: false,
        changedCount: 1,
        error: null
      }
    ],
    hiddenCount: 2,
    truncated: false,
    cliPath: sb.cli,
    error: null
  })

  const lastPost = worker.posts[worker.posts.length - 1]
  assert.equal(lastPost.event, 'fork-bridge.state')
  assert.deepEqual(lastPost.payload, state)

  const updates = host.callsOf('statusBar.update') as {
    id: string
    text: string
    tone: string
    tooltip: string
  }[]
  const lastUpdate = updates[updates.length - 1]
  assert.equal(lastUpdate.id, 'fork')
  assert.equal(lastUpdate.text, 'main ↑1 ↓2 · 3 改动')
  assert.equal(lastUpdate.tone, 'neutral')
  assert.match(lastUpdate.tooltip, /app/)
  assert.match(lastUpdate.tooltip, /3 个改动/)

  assert.deepEqual(
    await worker.request('fork-bridge.open', { workspaceId: 'ws-2', view: 'repo' }),
    { ok: true }
  )
  assert.deepEqual(
    await worker.request('fork-bridge.open', { workspaceId: 'ws-1', view: 'changes' }),
    { ok: true }
  )
  assert.deepEqual(
    await worker.request('fork-bridge.log', { workspaceId: 'ws-1', file: 'src/app.ts' }),
    { ok: true }
  )

  const missing = await worker.request('fork-bridge.open', { workspaceId: 'ws-3', view: 'repo' })
  assert.equal(missing.ok, false)
  assert.match(missing.error ?? '', /找不到/)

  const unsafe = await worker.request('fork-bridge.log', {
    workspaceId: 'ws-1',
    file: '../etc/passwd'
  })
  assert.equal(unsafe.ok, false)
  assert.match(unsafe.error ?? '', /路径无效/)

  const lines = readFileSync(sb.forkLog, 'utf8').trim().split('\n')
  assert.deepEqual(lines, [
    `-C ${sb.repoB} open`,
    `-C ${sb.repoA} status`,
    `-C ${sb.repoA} log -- src/app.ts`
  ])
  assert.deepEqual(worker.refusals, [])
  assert.deepEqual(host.refusals, [])
})

test('commands open the focused workspace in Fork and report status', async () => {
  const sb = makeSandbox(fixtureMap())
  useSandbox(sb)
  const host = mockHost({
    results: {
      'workspace.readContext': contextA(),
      'workspace.list': workspaceList(sb)
    }
  })
  const worker = await startWorker(host)

  assert.match(String(await worker.command('fork-bridge.open')), /已在 Fork 中打开「app」/)
  assert.match(
    String(await worker.command('fork-bridge.changes')),
    /已在 Fork 中打开「app」的改动视图/
  )
  assert.equal(
    await worker.command('fork-bridge.refresh'),
    '已刷新：app（main ↑1 ↓2）· 3 个改动'
  )

  const lines = readFileSync(sb.forkLog, 'utf8').trim().split('\n')
  assert.deepEqual(lines, [`-C ${sb.repoA} open`, `-C ${sb.repoA} status`])
})

test('handles no focused workspace and no local repositories', async () => {
  const sb = makeSandbox({})
  useSandbox(sb)
  const host = mockHost({
    results: {
      'workspace.readContext': null,
      'workspace.list': { workspaces: [], truncated: false }
    }
  })
  const worker = await startWorker(host)
  const state = await worker.request('fork-bridge.state')
  assert.equal(state.current, null)
  assert.deepEqual(state.workspaces, [])
  assert.equal(state.hiddenCount, 0)

  assert.match(String(await worker.command('fork-bridge.open')), /没有聚焦的工作区/)
  assert.match(String(await worker.command('fork-bridge.refresh')), /没有聚焦的工作区/)

  const updates = host.callsOf('statusBar.update') as { text: string; tone: string }[]
  const lastUpdate = updates[updates.length - 1]
  assert.equal(lastUpdate.text, 'Fork')
  assert.equal(lastUpdate.tone, 'neutral')
})

test('refreshes when the focused workspace changes', async () => {
  const sb = makeSandbox(fixtureMap())
  useSandbox(sb)
  const host = mockHost({
    results: {
      'workspace.readContext': contextA(),
      'workspace.list': workspaceList(sb)
    }
  })
  const worker = await startWorker(host)
  await worker.request('fork-bridge.state')

  const contextB = { workspaceId: 'ws-2', branch: 'feat/x', displayName: 'lib', terminals: [] }
  host.respond('workspace.readContext', contextB)
  await worker.emit('workspace.changed', { context: contextB })

  const text = await waitFor(() => {
    const updates = host.callsOf('statusBar.update') as { text: string }[]
    const last = updates[updates.length - 1]
    return last && last.text.startsWith('feat/x') ? last.text : null
  }, 4000)
  assert.match(text, /feat\/x · 1 改动/)

  const lastPost = worker.posts[worker.posts.length - 1]
  const payload = lastPost.payload as ForkState
  assert.equal(payload.current?.id, 'ws-2')
  assert.equal(payload.current?.files.length, 1)
  assert.equal(payload.current?.files[0].path, 'lib/new.ts')
})

test('reports git failures without throwing', async () => {
  const sb = makeSandbox({})
  useSandbox(sb)
  const host = mockHost({
    results: {
      'workspace.readContext': contextA(),
      'workspace.list': workspaceList(sb)
    }
  })
  const worker = await startWorker(host)
  const state = await worker.request('fork-bridge.state')
  assert.ok(state.current)
  assert.match(state.current.error ?? '', /not a git repository/)
  assert.equal(state.current.fileTotal, 0)
  assert.equal(state.current.ahead, 0)
  assert.equal(state.current.behind, 0)
  assert.equal(state.workspaces[0].error !== null, true)
  assert.match(state.workspaces[1].error ?? '', /not a git repository/)
  assert.equal(state.error, null)

  const updates = host.callsOf('statusBar.update') as {
    text: string
    tone: string
    tooltip: string
  }[]
  const last = updates[updates.length - 1]
  assert.equal(last.text, 'main · 读取失败')
  assert.equal(last.tone, 'warning')
  assert.match(last.tooltip, /Git 状态读取失败/)
})

test('reports a missing or failing fork_cli', async () => {
  const sb = makeSandbox(fixtureMap())
  useSandbox(sb)
  setEnv('FORK_BRIDGE_CLI', join(sb.root, 'missing', 'fork_cli'))
  const host = mockHost({
    results: {
      'workspace.readContext': contextA(),
      'workspace.list': workspaceList(sb)
    }
  })
  const worker = await startWorker(host)

  const state = await worker.request('fork-bridge.state')
  assert.equal(state.cliPath, null)
  const open = await worker.request('fork-bridge.open', { workspaceId: 'ws-1', view: 'repo' })
  assert.equal(open.ok, false)
  assert.match(open.error ?? '', /fork_cli/)
  assert.match(String(await worker.command('fork-bridge.changes')), /未找到 fork_cli/)

  setEnv('FORK_BRIDGE_CLI', sb.cli)
  setEnv('FAKE_FORK_FAIL', 'boom')
  const failed = await worker.request('fork-bridge.open', { workspaceId: 'ws-1', view: 'repo' })
  assert.equal(failed.ok, false)
  assert.match(failed.error ?? '', /boom/)
  assert.deepEqual(worker.refusals, [])
})

test('uses the forkCliPath setting when the env override is absent', async () => {
  const sb = makeSandbox(fixtureMap())
  useSandbox(sb)
  setEnv('FORK_BRIDGE_CLI', undefined)
  const host = mockHost({
    results: {
      'workspace.readContext': contextA(),
      'workspace.list': workspaceList(sb)
    },
    settings: { forkCliPath: sb.cli }
  })
  const worker = await startWorker(host)
  const state = await worker.request('fork-bridge.state')
  assert.equal(state.cliPath, sb.cli)
  assert.deepEqual(
    await worker.request('fork-bridge.open', { workspaceId: 'ws-1', view: 'repo' }),
    { ok: true }
  )
  const lines = readFileSync(sb.forkLog, 'utf8').trim().split('\n')
  assert.deepEqual(lines, [`-C ${sb.repoA} open`])
})

test('parses porcelain output including renames and conflicts', () => {
  const files = parsePorcelainZ(
    'R  new.ts\0old.ts\0UU conflict.ts\0?? dir/\0 M file with space.txt\0'
  )
  assert.deepEqual(files, [
    { path: 'new.ts', status: 'R', label: '重命名', tone: 'accent' },
    { path: 'conflict.ts', status: 'UU', label: '冲突', tone: 'danger' },
    { path: 'dir/', status: '??', label: '未跟踪', tone: 'neutral' },
    { path: 'file with space.txt', status: 'M', label: '修改', tone: 'warning' }
  ])
})

test('reads real git status for modified and untracked files', async () => {
  const sb = makeSandbox({})
  useSandbox(sb)
  // Real git on PATH: only the fake fork_cli stays configured.
  setEnv('PATH', basePath)
  const realRepo = join(sb.root, 'real-repo')
  mkdirSync(realRepo, { recursive: true })
  await runGit(['-C', realRepo, 'init', '-q', '-b', 'main'])
  writeFileSync(join(realRepo, 'a.txt'), 'one\n')
  await runGit(['-C', realRepo, 'add', 'a.txt'])
  await runGit([
    '-C',
    realRepo,
    '-c',
    'user.email=test@example.com',
    '-c',
    'user.name=Test',
    '-c',
    'commit.gpgsign=false',
    '-c',
    'core.hooksPath=/dev/null',
    'commit',
    '-q',
    '-m',
    'init'
  ])
  writeFileSync(join(realRepo, 'a.txt'), 'two\n')
  writeFileSync(join(realRepo, 'b c.txt'), 'new\n')

  const host = mockHost({
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-r',
        branch: 'main',
        displayName: 'real',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-r',
            kind: 'worktree',
            name: 'real',
            path: realRepo,
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      }
    }
  })
  const worker = await startWorker(host)
  const state = await worker.request('fork-bridge.state')
  const cur = state.current
  assert.ok(cur)
  assert.equal(cur.error, null)
  assert.equal(cur.ahead, 0)
  assert.equal(cur.behind, 0)
  assert.deepEqual(cur.files, [
    { path: 'a.txt', status: 'M', label: '修改', tone: 'warning' },
    { path: 'b c.txt', status: '??', label: '未跟踪', tone: 'neutral' }
  ])
  assert.equal(cur.fileTotal, 2)
})

function hex(char: string): string {
  return char.repeat(40)
}

type CapturedRequest = {
  method: string
  url: string
  headers: Record<string, string | string[] | undefined>
  body: string
}

function startAiServer(
  reply: (request: CapturedRequest) => { status: number; body: string }
): Promise<{ port: number; requests: CapturedRequest[] }> {
  return new Promise((resolve) => {
    const requests: CapturedRequest[] = []
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => {
        body += new TextDecoder().decode(chunk)
      })
      req.on('end', () => {
        const captured: CapturedRequest = {
          method: req.method ?? '',
          url: req.url ?? '',
          headers: req.headers,
          body
        }
        requests.push(captured)
        const answer = reply(captured)
        res.statusCode = answer.status
        res.setHeader('Content-Type', 'application/json')
        res.end(answer.body)
      })
    })
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = address && typeof address === 'object' ? address.port ?? 0 : 0
      servers.push({
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done())
          })
      })
      resolve({ port, requests })
    })
  })
}

test('lists submodules with branch, sha, dirty state and pointer changes', async () => {
  const fixtures = fixtureMap()
  fixtures['status.repoA'] = ' M src/app.ts\0 M vendor/lib\0'
  fixtures['submodule.repoA'] = [
    ` ${hex('a')} vendor/lib (heads/feature)`,
    `+${hex('b')} vendor/ptr`,
    `-${hex('c')} vendor/uninit`,
    `U${hex('d')} vendor/conflict`,
    ''
  ].join('\n')
  fixtures['status.lib'] = ' M inner.ts\0'
  fixtures['branch.lib'] = 'feature/x\n'
  fixtures['revparse.lib'] = 'abc1234\n'
  fixtures['status.ptr'] = ''
  const sb = makeSandbox(fixtures)
  useSandbox(sb)
  const host = mockHost({
    results: {
      'workspace.readContext': contextA(),
      'workspace.list': workspaceList(sb)
    }
  })
  const worker = await startWorker(host)
  const state = await worker.request('fork-bridge.state')
  assert.ok(state.current)
  assert.deepEqual(state.current.files, [
    { path: 'src/app.ts', status: 'M', label: '修改', tone: 'warning' },
    { path: 'vendor/lib', status: 'S', label: '子模块', tone: 'accent' }
  ])
  assert.equal(state.current.fileTotal, 2)
  assert.deepEqual(state.current.submodules, [
    {
      path: 'vendor/lib',
      name: 'lib',
      branch: 'feature/x',
      sha: 'abc1234',
      changedCount: 1,
      pointerChanged: false,
      state: 'dirty',
      label: '1 改动',
      tone: 'warning',
      error: null
    },
    {
      path: 'vendor/ptr',
      name: 'ptr',
      branch: null,
      sha: 'bbbbbbb',
      changedCount: 0,
      pointerChanged: true,
      state: 'dirty',
      label: '主仓库指针待提交',
      tone: 'accent',
      error: null
    },
    {
      path: 'vendor/uninit',
      name: 'uninit',
      branch: null,
      sha: null,
      changedCount: 0,
      pointerChanged: false,
      state: 'uninitialized',
      label: '未初始化',
      tone: 'neutral',
      error: null
    },
    {
      path: 'vendor/conflict',
      name: 'conflict',
      branch: null,
      sha: 'ddddddd',
      changedCount: 0,
      pointerChanged: false,
      state: 'conflict',
      label: '冲突',
      tone: 'danger',
      error: '子模块有合并冲突，请先解决冲突。'
    }
  ])
  assert.deepEqual(worker.refusals, [])
})

test('commits the main repository or one submodule separately', async () => {
  const fixtures = fixtureMap()
  fixtures['submodule.repoA'] = ` ${hex('a')} vendor/lib\n`
  fixtures['status.lib'] = ' M inner.ts\0'
  fixtures['branch.lib'] = 'feature/x\n'
  fixtures['revparse.repoA'] = 'abc1234\n'
  fixtures['log.repoA'] = 'feat: add thing\n'
  fixtures['revparse.lib'] = 'def5678\n'
  fixtures['log.lib'] = 'fix: inner\n'
  const sb = makeSandbox(fixtures)
  useSandbox(sb)
  const host = mockHost({
    results: {
      'workspace.readContext': contextA(),
      'workspace.list': workspaceList(sb)
    }
  })
  const worker = await startWorker(host)
  await worker.request('fork-bridge.state')

  assert.deepEqual(
    await worker.request('fork-bridge.commit', { workspaceId: 'ws-1', message: '  feat: main work  ' }),
    { ok: true, sha: 'abc1234', subject: 'feat: add thing', changedCount: 3 }
  )
  assert.deepEqual(
    await worker.request('fork-bridge.commit', {
      workspaceId: 'ws-1',
      submodule: 'vendor/lib',
      message: 'fix: sub work'
    }),
    { ok: true, sha: 'def5678', subject: 'fix: inner', changedCount: 1 }
  )

  const lines = readFileSync(sb.gitLog, 'utf8').trim().split('\n')
  const subPath = join(sb.repoA, 'vendor/lib')
  assert.ok(lines.includes(`-C ${sb.repoA} add -A`))
  assert.ok(lines.includes(`-C ${sb.repoA} diff --cached --quiet`))
  assert.ok(lines.includes(`-C ${sb.repoA} commit -m feat: main work`))
  assert.ok(lines.includes(`-C ${subPath} add -A`))
  assert.ok(lines.includes(`-C ${subPath} commit -m fix: sub work`))
  assert.ok(lines.includes(`-C ${sb.repoA} submodule status`))
  assert.deepEqual(worker.refusals, [])
})

test('opens a submodule in Fork and rejects invalid ones', async () => {
  const fixtures = fixtureMap()
  fixtures['submodule.repoA'] = [
    ` ${hex('a')} vendor/lib`,
    `-${hex('c')} vendor/uninit`,
    ''
  ].join('\n')
  fixtures['status.lib'] = ''
  fixtures['branch.lib'] = 'feature/x\n'
  const sb = makeSandbox(fixtures)
  useSandbox(sb)
  const host = mockHost({
    results: {
      'workspace.readContext': contextA(),
      'workspace.list': workspaceList(sb)
    }
  })
  const worker = await startWorker(host)
  await worker.request('fork-bridge.state')

  assert.deepEqual(
    await worker.request('fork-bridge.open', {
      workspaceId: 'ws-1',
      view: 'repo',
      submodule: 'vendor/lib'
    }),
    { ok: true }
  )
  assert.deepEqual(
    await worker.request('fork-bridge.open', {
      workspaceId: 'ws-1',
      view: 'changes',
      submodule: 'vendor/lib'
    }),
    { ok: true }
  )
  assert.deepEqual(
    await worker.request('fork-bridge.open', {
      workspaceId: 'ws-1',
      view: 'repo',
      submodule: 'vendor/uninit'
    }),
    { ok: false, error: '子模块尚未初始化，无法在 Fork 中打开。' }
  )
  assert.deepEqual(
    await worker.request('fork-bridge.open', {
      workspaceId: 'ws-1',
      view: 'repo',
      submodule: '../etc'
    }),
    { ok: false, error: '子模块路径无效。' }
  )
  assert.deepEqual(
    await worker.request('fork-bridge.open', {
      workspaceId: 'ws-1',
      view: 'repo',
      submodule: 'vendor/nope'
    }),
    { ok: false, error: '找不到这个子模块。' }
  )

  const lines = readFileSync(sb.forkLog, 'utf8').trim().split('\n')
  const subPath = join(sb.repoA, 'vendor/lib')
  assert.deepEqual(lines, [`-C ${subPath} open`, `-C ${subPath} status`])
  assert.deepEqual(worker.refusals, [])
})

test('reports commit errors without committing', async () => {
  const fixtures = fixtureMap()
  fixtures['submodule.repoA'] = [
    ` ${hex('a')} vendor/lib`,
    `-${hex('b')} vendor/uninit`,
    ''
  ].join('\n')
  fixtures['status.lib'] = ''
  const sb = makeSandbox(fixtures)
  useSandbox(sb)
  const host = mockHost({
    results: {
      'workspace.readContext': contextA(),
      'workspace.list': workspaceList(sb)
    }
  })
  const worker = await startWorker(host)
  await worker.request('fork-bridge.state')

  const empty = await worker.request('fork-bridge.commit', { workspaceId: 'ws-1', message: '   ' })
  assert.deepEqual(empty, { ok: false, error: '请填写提交信息。' })
  const long = await worker.request('fork-bridge.commit', {
    workspaceId: 'ws-1',
    message: 'x'.repeat(4001)
  })
  assert.equal(long.ok, false)
  assert.match(long.error ?? '', /提交信息太长/)
  const uninit = await worker.request('fork-bridge.commit', {
    workspaceId: 'ws-1',
    submodule: 'vendor/uninit',
    message: 'x'
  })
  assert.deepEqual(uninit, { ok: false, error: '子模块尚未初始化，无法提交。' })
  const lib = await worker.request('fork-bridge.commit', {
    workspaceId: 'ws-1',
    submodule: 'vendor/lib',
    message: 'fix: nothing'
  })
  assert.deepEqual(lib, { ok: false, error: '没有可提交的改动。' })
  const unknown = await worker.request('fork-bridge.commit', {
    workspaceId: 'ws-1',
    submodule: 'vendor/nope',
    message: 'x'
  })
  assert.deepEqual(unknown, { ok: false, error: '找不到这个子模块。' })
  const unsafe = await worker.request('fork-bridge.commit', {
    workspaceId: 'ws-1',
    submodule: '../etc',
    message: 'x'
  })
  assert.deepEqual(unsafe, { ok: false, error: '子模块路径无效。' })
  const missing = await worker.request('fork-bridge.commit', { workspaceId: 'ws-9', message: 'x' })
  assert.equal(missing.ok, false)
  assert.match(missing.error ?? '', /找不到/)

  writeFileSync(join(sb.fixtures, 'staged.repoA'), '')
  const staged = await worker.request('fork-bridge.commit', {
    workspaceId: 'ws-1',
    message: 'feat: nothing staged'
  })
  assert.equal(staged.ok, false)
  assert.match(staged.error ?? '', /没有可提交的改动/)
  assert.ok(!readFileSync(sb.gitLog, 'utf8').includes('commit -m feat: nothing staged'))

  rmSync(join(sb.fixtures, 'staged.repoA'))
  setEnv('FAKE_GIT_FAIL', 'add')
  const addFail = await worker.request('fork-bridge.commit', { workspaceId: 'ws-1', message: 'feat: add fails' })
  assert.equal(addFail.ok, false)
  assert.match(addFail.error ?? '', /git add 失败：fatal: add failed/)
  setEnv('FAKE_GIT_FAIL', undefined)

  setEnv('FAKE_GIT_COMMIT_ERR', 'Author identity unknown\n\n*** Please tell me who you are.')
  const identity = await worker.request('fork-bridge.commit', { workspaceId: 'ws-1', message: 'feat: who' })
  assert.deepEqual(identity, {
    ok: false,
    error: 'git 未配置提交者信息，请先设置 user.name 和 user.email。'
  })
  setEnv('FAKE_GIT_COMMIT_ERR', undefined)

  setEnv('FAKE_GIT_FAIL', 'commit')
  const commitFail = await worker.request('fork-bridge.commit', { workspaceId: 'ws-1', message: 'feat: fails' })
  assert.equal(commitFail.ok, false)
  assert.match(commitFail.error ?? '', /git commit 失败：fatal: commit failed/)
  setEnv('FAKE_GIT_FAIL', undefined)
  assert.deepEqual(worker.refusals, [])
})

test('generates a commit message through an OpenAI-compatible API', async () => {
  const fixtures = fixtureMap()
  fixtures['diff.repoA'] = 'diff --git a/src/app.ts b/src/app.ts\n+const x = 1\n'
  fixtures['untracked.repoA'] = 'notes.txt\n'
  fixtures['log.repoA'] = 'feat: earlier\n'
  fixtures['branch.repoA'] = 'main\n'
  const sb = makeSandbox(fixtures)
  useSandbox(sb)
  const server = await startAiServer(() => ({
    status: 200,
    body: JSON.stringify({ choices: [{ message: { content: '"feat: add app feature"' } }] })
  }))
  setEnv('FORK_BRIDGE_AI_API_KEY', 'test-key')
  setEnv('FORK_BRIDGE_AI_BASE_URL', `http://127.0.0.1:${server.port}/v1`)
  const host = mockHost({
    results: {
      'workspace.readContext': contextA(),
      'workspace.list': workspaceList(sb)
    }
  })
  const worker = await startWorker(host)
  const result = await worker.request('fork-bridge.generateMessage', { workspaceId: 'ws-1' })
  assert.deepEqual(result, { ok: true, message: 'feat: add app feature' })
  assert.equal(server.requests.length, 1)
  const captured = server.requests[0]
  assert.equal(captured.method, 'POST')
  assert.equal(captured.url, '/v1/chat/completions')
  assert.equal(captured.headers.authorization, 'Bearer test-key')
  const body = JSON.parse(captured.body) as {
    model: string
    messages: { role: string; content: string }[]
  }
  assert.equal(body.model, 'gpt-4o-mini')
  assert.equal(body.messages[0].role, 'system')
  assert.match(body.messages[1].content, /const x = 1/)
  assert.match(body.messages[1].content, /notes\.txt/)
  assert.match(body.messages[1].content, /src\/app\.ts/)
  assert.match(body.messages[1].content, /feat: earlier/)
  assert.deepEqual(worker.refusals, [])
})

test('reports AI API errors and missing configuration', async () => {
  const sb = makeSandbox(fixtureMap())
  useSandbox(sb)
  const server = await startAiServer(() => ({
    status: 401,
    body: JSON.stringify({ error: { message: 'bad key' } })
  }))
  setEnv('FORK_BRIDGE_AI_API_KEY', 'wrong-key')
  setEnv('FORK_BRIDGE_AI_BASE_URL', `http://127.0.0.1:${server.port}/v1`)
  const host = mockHost({
    results: {
      'workspace.readContext': contextA(),
      'workspace.list': workspaceList(sb)
    }
  })
  const worker = await startWorker(host)
  const failed = await worker.request('fork-bridge.generateMessage', { workspaceId: 'ws-1' })
  assert.deepEqual(failed, { ok: false, error: 'AI 接口返回 401：bad key' })

  setEnv('FORK_BRIDGE_AI_API_KEY', undefined)
  setEnv('FORK_BRIDGE_AI_CLI', 'off')
  const unconfigured = await worker.request('fork-bridge.generateMessage', { workspaceId: 'ws-1' })
  assert.equal(unconfigured.ok, false)
  assert.match(unconfigured.error ?? '', /未配置 AI/)
  assert.equal(server.requests.length, 1)
  assert.deepEqual(worker.refusals, [])
})

test('generates a commit message with the local AI CLI and cleans its noise', async () => {
  const fixtures = fixtureMap()
  fixtures['branch.repoA'] = 'main\n'
  const sb = makeSandbox(fixtures)
  useSandbox(sb)
  setEnv('FORK_BRIDGE_AI_CLI', sb.aiCli)
  const host = mockHost({
    results: {
      'workspace.readContext': contextA(),
      'workspace.list': workspaceList(sb)
    }
  })
  const worker = await startWorker(host)
  const result = await worker.request('fork-bridge.generateMessage', { workspaceId: 'ws-1' })
  assert.deepEqual(result, { ok: true, message: 'feat: from local cli' })
  const log = readFileSync(sb.aiLog, 'utf8')
  assert.match(log, /^-p --no-session-persistence --output-format text 请为下面的 Git 改动写一条提交信息。/)
  assert.match(log, /仓库：主仓库 app，分支：main/)
  assert.match(log, /src\/app\.ts/)

  setEnv('FAKE_AI_FAIL', 'rate limited')
  const failed = await worker.request('fork-bridge.generateMessage', { workspaceId: 'ws-1' })
  assert.equal(failed.ok, false)
  assert.match(failed.error ?? '', /AI CLI 失败/)
  assert.match(failed.error ?? '', /rate limited/)
  setEnv('FAKE_AI_FAIL', undefined)

  writeFileSync(join(sb.fixtures, 'status.repoA'), '')
  const none = await worker.request('fork-bridge.generateMessage', { workspaceId: 'ws-1' })
  assert.deepEqual(none, { ok: false, error: '没有可提交的改动。' })
})

test('parses git submodule status output', () => {
  const output = [
    ` ${hex('a')} vendor/lib (heads/feature)`,
    `+${hex('b')} vendor/my lib (v1.2.0-3-gabc)`,
    `-${hex('c')} vendor/uninit`,
    `U${hex('d')} vendor/conflict`,
    'garbage line',
    ''
  ].join('\r\n')
  assert.deepEqual(parseSubmoduleStatus(output), [
    { prefix: ' ', sha: hex('a'), path: 'vendor/lib' },
    { prefix: '+', sha: hex('b'), path: 'vendor/my lib' },
    { prefix: '-', sha: hex('c'), path: 'vendor/uninit' },
    { prefix: 'U', sha: hex('d'), path: 'vendor/conflict' }
  ])
})

test('resolves the AI backend by priority', () => {
  const sb = makeSandbox({})
  const home = sb.root
  const empty: Record<string, string | undefined> = { HOME: home, PATH: '' }
  const none = resolveAiBackend(empty, { apiKey: '', baseUrl: '', model: '' })
  assert.equal(none.kind, 'none')

  const api = resolveAiBackend(empty, { apiKey: ' sk-1 ', baseUrl: '', model: '' })
  assert.deepEqual(api, {
    kind: 'api',
    endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    apiKey: 'sk-1',
    model: 'qwen-plus'
  })
  const deepseek = resolveAiBackend(
    { HOME: home, PATH: '', DEEPSEEK_API_KEY: 'dk' },
    { apiKey: '', baseUrl: '', model: '' }
  )
  assert.deepEqual(deepseek, {
    kind: 'api',
    endpoint: 'https://api.deepseek.com/v1/chat/completions',
    apiKey: 'dk',
    model: 'deepseek-chat'
  })
  const custom = resolveAiBackend(empty, {
    apiKey: 'sk-2',
    baseUrl: 'https://example.com/v1/chat/completions/',
    model: 'my-model'
  })
  assert.deepEqual(custom, {
    kind: 'api',
    endpoint: 'https://example.com/v1/chat/completions',
    apiKey: 'sk-2',
    model: 'my-model'
  })

  mkdirSync(join(home, '.local', 'bin'), { recursive: true })
  writeExecutable(join(home, '.local', 'bin', 'qoderclicn'), '#!/bin/sh\nexit 0\n')
  const auto = resolveAiBackend(empty, { apiKey: '', baseUrl: '', model: '' })
  assert.deepEqual(auto, { kind: 'cli', command: join(home, '.local', 'bin', 'qoderclicn') })

  const override = resolveAiBackend(
    { HOME: home, PATH: '', FORK_BRIDGE_AI_CLI: sb.aiCli },
    { apiKey: '', baseUrl: '', model: '' }
  )
  assert.deepEqual(override, { kind: 'cli', command: sb.aiCli })
  const off = resolveAiBackend(
    { HOME: home, PATH: '', FORK_BRIDGE_AI_CLI: 'off', OPENAI_API_KEY: 'sk' },
    { apiKey: '', baseUrl: '', model: '' }
  )
  assert.equal(off.kind, 'none')
  const missing = resolveAiBackend(
    { HOME: home, PATH: '', FORK_BRIDGE_AI_CLI: join(home, 'nope') },
    { apiKey: '', baseUrl: '', model: '' }
  )
  assert.equal(missing.kind, 'none')
  assert.match(missing.kind === 'none' ? missing.error : '', /未找到 AI CLI/)

  const keyWins = resolveAiBackend(
    { HOME: home, PATH: '', FORK_BRIDGE_AI_API_KEY: 'env-key', FORK_BRIDGE_AI_MODEL: 'env-model' },
    { apiKey: 'setting-key', baseUrl: '', model: '' }
  )
  assert.equal(keyWins.kind, 'api')
  if (keyWins.kind === 'api') {
    assert.equal(keyWins.apiKey, 'setting-key')
    assert.equal(keyWins.model, 'env-model')
  }
})

test('cleans AI replies', () => {
  assert.equal(
    cleanAiMessage(
      "Skill command '/statusline' was renamed to '/statusline1' because it conflicts with built-in command.\n1 warning loading skill configs. Use /skills to see details.\n\"feat: x\"\n"
    ),
    'feat: x'
  )
  assert.equal(cleanAiMessage('```\nfix: y\n\nbody line\n```'), 'fix: y\n\nbody line')
  assert.equal(cleanAiMessage('```text\nchore: z\n```'), 'chore: z')
  assert.equal(cleanAiMessage("'docs: q'"), 'docs: q')
})

test('shows and commits a real submodule from the superproject', async () => {
  const sb = makeSandbox({})
  useSandbox(sb)
  setEnv('PATH', basePath)
  setEnv('GIT_AUTHOR_NAME', 'Test')
  setEnv('GIT_AUTHOR_EMAIL', 'test@example.com')
  setEnv('GIT_COMMITTER_NAME', 'Test')
  setEnv('GIT_COMMITTER_EMAIL', 'test@example.com')
  setEnv('GIT_CONFIG_GLOBAL', '/dev/null')

  const origin = join(sb.root, 'sub-origin')
  mkdirSync(origin, { recursive: true })
  await runGit(['-C', origin, 'init', '-q', '-b', 'main'])
  writeFileSync(join(origin, 'lib.txt'), 'v1\n')
  await runGit(['-C', origin, 'add', 'lib.txt'])
  await runGit(['-C', origin, 'commit', '-q', '-m', 'init lib'])

  const superRepo = join(sb.root, 'super')
  mkdirSync(superRepo, { recursive: true })
  await runGit(['-C', superRepo, 'init', '-q', '-b', 'main'])
  writeFileSync(join(superRepo, 'root.txt'), 'root\n')
  await runGit(['-C', superRepo, 'add', 'root.txt'])
  await runGit(['-C', superRepo, 'commit', '-q', '-m', 'init root'])
  await runGit([
    '-C',
    superRepo,
    '-c',
    'protocol.file.allow=always',
    'submodule',
    'add',
    '-q',
    origin,
    'vendor/lib'
  ])
  await runGit(['-C', superRepo, 'commit', '-q', '-m', 'add submodule'])
  writeFileSync(join(superRepo, 'vendor', 'lib', 'lib.txt'), 'v2\n')

  const host = mockHost({
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-s',
        branch: 'main',
        displayName: 'super',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-s',
            kind: 'worktree',
            name: 'super',
            path: superRepo,
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      }
    }
  })
  const worker = await startWorker(host)
  const state = await worker.request('fork-bridge.state')
  const findSub = (value: ForkState): SubmoduleInfo | undefined =>
    (value.current?.submodules ?? []).find((item) => item.path === 'vendor/lib')
  const sub = findSub(state)
  assert.ok(sub)
  assert.equal(sub.state, 'dirty')
  assert.equal(sub.changedCount, 1)
  assert.equal(sub.branch, 'main')
  assert.equal(sub.pointerChanged, false)
  assert.equal(sub.label, '1 改动')
  assert.match(sub.sha ?? '', /^[0-9a-f]{7,}$/)

  const subCommit = await worker.request('fork-bridge.commit', {
    workspaceId: 'ws-s',
    submodule: 'vendor/lib',
    message: 'fix: bump lib'
  })
  assert.equal(subCommit.ok, true)
  assert.equal(subCommit.subject, 'fix: bump lib')
  assert.equal(subCommit.changedCount, 1)

  const afterSub = await worker.request('fork-bridge.state')
  const subAfter = findSub(afterSub)
  assert.ok(subAfter)
  assert.equal(subAfter.changedCount, 0)
  assert.equal(subAfter.pointerChanged, true)
  assert.equal(subAfter.state, 'dirty')
  assert.equal(subAfter.label, '主仓库指针待提交')

  const mainCommit = await worker.request('fork-bridge.commit', {
    workspaceId: 'ws-s',
    message: 'chore: update vendor/lib'
  })
  assert.equal(mainCommit.ok, true)
  assert.equal(mainCommit.changedCount, 1)

  const afterMain = await worker.request('fork-bridge.state')
  assert.equal(afterMain.current?.fileTotal, 0)
  const subFinal = findSub(afterMain)
  assert.ok(subFinal)
  assert.equal(subFinal.pointerChanged, false)
  assert.equal(subFinal.state, 'clean')
  assert.equal(subFinal.label, '干净')
})
