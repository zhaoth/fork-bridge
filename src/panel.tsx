// No build step: Orca strips the types and compiles the JSX when the panel loads.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Collapsible,
  EmptyState,
  IconButton,
  List,
  ListItem,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import type { CurrentWorkspace, ForkState, SubmoduleInfo, WorkspaceRow } from './protocol'

/** The worker's last snapshot; null until it answers. */
const stateAtom = atom<ForkState | null>(null)
const loadErrorAtom = atom<string | null>(null)
const noticeAtom = atom<{ tone: 'success' | 'danger'; text: string } | null>(null)
const busyAtom = atom<string | null>(null)
/** Draft commit message; cleared when the commit target changes or a commit succeeds. */
const messageAtom = atom<string>('')
/** '' = the main repository, otherwise the submodule path. */
const targetAtom = atom<string>('')
/** Select option values must be non-empty; this stands for the main repository. */
const MAIN_TARGET = '__main__'
const aiBusyAtom = atom(false)
const commitBusyAtom = atom(false)

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function requestState(): Promise<void> {
  try {
    const state = await plugin.request('fork-bridge.state', undefined, { timeoutMs: 45000 })
    set(stateAtom, state)
    set(loadErrorAtom, null)
  } catch (error) {
    set(loadErrorAtom, `读取 Git 状态失败：${errorMessage(error)}`)
  }
}

async function handleOpen(
  workspace: { id: string; name: string },
  view: 'repo' | 'changes'
): Promise<void> {
  set(busyAtom, `${view}:${workspace.id}`)
  set(noticeAtom, null)
  try {
    const result = await plugin.request('fork-bridge.open', {
      workspaceId: workspace.id,
      view
    })
    if (result.ok) {
      set(noticeAtom, {
        tone: 'success',
        text:
          view === 'changes'
            ? `已在 Fork 中打开 ${workspace.name} 的改动视图`
            : `已在 Fork 中打开 ${workspace.name}`
      })
    } else {
      set(noticeAtom, { tone: 'danger', text: result.error ?? '在 Fork 中打开失败' })
    }
  } catch (error) {
    set(noticeAtom, { tone: 'danger', text: `在 Fork 中打开失败：${errorMessage(error)}` })
  } finally {
    set(busyAtom, null)
  }
}

async function handleOpenSubmodule(
  workspaceId: string,
  submodule: string,
  name: string
): Promise<void> {
  set(busyAtom, `sub:${workspaceId}:${submodule}`)
  set(noticeAtom, null)
  try {
    const result = await plugin.request('fork-bridge.open', {
      workspaceId,
      view: 'repo',
      submodule
    })
    if (result.ok) {
      set(noticeAtom, { tone: 'success', text: `已在 Fork 中打开子模块 ${name}` })
    } else {
      set(noticeAtom, { tone: 'danger', text: result.error ?? '在 Fork 中打开失败' })
    }
  } catch (error) {
    set(noticeAtom, { tone: 'danger', text: `在 Fork 中打开失败：${errorMessage(error)}` })
  } finally {
    set(busyAtom, null)
  }
}

async function handleLog(workspaceId: string, file: string): Promise<void> {
  set(busyAtom, `log:${workspaceId}:${file}`)
  set(noticeAtom, null)
  try {
    const result = await plugin.request('fork-bridge.log', { workspaceId, file })
    if (result.ok) {
      set(noticeAtom, { tone: 'success', text: `已在 Fork 中查看 ${file} 的文件历史` })
    } else {
      set(noticeAtom, { tone: 'danger', text: result.error ?? '查看文件历史失败' })
    }
  } catch (error) {
    set(noticeAtom, { tone: 'danger', text: `查看文件历史失败：${errorMessage(error)}` })
  } finally {
    set(busyAtom, null)
  }
}

async function handleRefresh(): Promise<void> {
  set(busyAtom, 'refresh')
  set(noticeAtom, null)
  await requestState()
  set(busyAtom, null)
}

function selectTarget(path: string): void {
  set(targetAtom, path)
  set(messageAtom, '')
}

async function handleGenerate(workspaceId: string, submodule: string, label: string): Promise<void> {
  set(busyAtom, 'ai')
  set(aiBusyAtom, true)
  set(noticeAtom, null)
  try {
    const result = await plugin.request(
      'fork-bridge.generateMessage',
      submodule ? { workspaceId, submodule } : { workspaceId },
      { timeoutMs: 120000 }
    )
    if (result.ok && result.message) {
      set(messageAtom, result.message)
      set(noticeAtom, { tone: 'success', text: `已为${label}生成提交信息，可修改后提交。` })
    } else {
      set(noticeAtom, { tone: 'danger', text: result.error ?? 'AI 生成失败' })
    }
  } catch (error) {
    set(noticeAtom, { tone: 'danger', text: `AI 生成失败：${errorMessage(error)}` })
  } finally {
    set(aiBusyAtom, false)
    set(busyAtom, null)
  }
}

async function handleCommit(
  workspaceId: string,
  submodule: string,
  rawMessage: string,
  label: string
): Promise<void> {
  const message = rawMessage.trim()
  if (!message) {
    set(noticeAtom, { tone: 'danger', text: '请先填写提交信息。' })
    return
  }
  set(busyAtom, 'commit')
  set(commitBusyAtom, true)
  set(noticeAtom, null)
  try {
    const result = await plugin.request(
      'fork-bridge.commit',
      submodule ? { workspaceId, submodule, message } : { workspaceId, message },
      { timeoutMs: 60000 }
    )
    if (result.ok) {
      const sha = result.sha ? `${result.sha} ` : ''
      const count = result.changedCount ? `（${result.changedCount} 个文件）` : ''
      set(noticeAtom, {
        tone: 'success',
        text: `已提交到${label}：${sha}${result.subject ?? message.split('\n')[0]}${count}`
      })
      set(messageAtom, '')
      await requestState()
    } else {
      set(noticeAtom, { tone: 'danger', text: result.error ?? '提交失败' })
    }
  } catch (error) {
    set(noticeAtom, { tone: 'danger', text: `提交失败：${errorMessage(error)}` })
  } finally {
    set(commitBusyAtom, false)
    set(busyAtom, null)
  }
}

/** Runs once before the first render; what it pushes to `subscriptions` ends with the panel. */
export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('fork-bridge.state', (payload) => {
      set(stateAtom, payload)
      set(loadErrorAtom, null)
    })
  )
  void requestState()
}

function splitPath(path: string): { name: string; dir: string } {
  const index = path.lastIndexOf('/')
  if (index < 0) return { name: path, dir: '' }
  return { name: path.slice(index + 1), dir: path.slice(0, index) }
}

function isDirty(current: CurrentWorkspace): boolean {
  return (
    current.fileTotal > 0 ||
    current.submodules.some((sub) => sub.changedCount > 0 || sub.pointerChanged)
  )
}

function RepoHeader({ current, busy }: { current: CurrentWorkspace | null; busy: string | null }) {
  const refresh = (
    <IconButton
      key="refresh"
      icon="refresh"
      label="刷新 Git 状态"
      size="sm"
      variant="ghost"
      disabled={busy !== null}
      onPress={handleRefresh}
    />
  )
  if (!current) {
    return (
      <Row justify="between" align="center">
        <Text weight="semibold">Fork</Text>
        {refresh}
      </Row>
    )
  }
  const branch = current.branch ?? 'HEAD'
  const dirty = current.path !== null && isDirty(current)
  return (
    <Stack gap="xs">
      <Row justify="between" align="center" gap="sm">
        <Row gap="xs" wrap align="center">
          <Text weight="semibold" truncate>
            {current.name}
          </Text>
          <Badge tone={dirty ? 'accent' : 'neutral'}>{`${branch}${dirty ? '*' : ''}`}</Badge>
          {current.ahead > 0 ? <Badge tone="neutral">{`↑${current.ahead}`}</Badge> : null}
          {current.behind > 0 ? <Badge tone="neutral">{`↓${current.behind}`}</Badge> : null}
        </Row>
        <Row gap="none" align="center">
          {current.path !== null ? (
            <IconButton
              key="open-current"
              icon="open-external"
              label="在 Fork 中打开仓库"
              size="sm"
              variant="ghost"
              disabled={busy !== null}
              onPress={() => void handleOpen(current, 'repo')}
            />
          ) : null}
          {current.path !== null ? (
            <IconButton
              key="changes-current"
              icon="edit"
              label="在 Fork 中查看改动"
              size="sm"
              variant="ghost"
              disabled={busy !== null}
              onPress={() => void handleOpen(current, 'changes')}
            />
          ) : null}
          {refresh}
        </Row>
      </Row>
      {current.path === null ? (
        <Text muted size="xs">
          不在本机或不是 Git 仓库，无法用 Fork 打开。
        </Text>
      ) : (
        <Text muted size="xs" truncate>
          {current.path}
        </Text>
      )}
    </Stack>
  )
}

function CommitSection({
  current,
  busy,
  aiBusy,
  commitBusy,
  target,
  message
}: {
  current: CurrentWorkspace
  busy: string | null
  aiBusy: boolean
  commitBusy: boolean
  target: string
  message: string
}) {
  const selected = current.submodules.some((sub) => sub.path === target) ? target : ''
  const selectedSub = selected
    ? current.submodules.find((sub) => sub.path === selected) ?? null
    : null
  const targetLabel = selectedSub ? `子模块 ${selectedSub.name}` : `主仓库 ${current.name}`
  const branch = selectedSub?.branch ?? current.branch ?? 'HEAD'
  const subBlocked =
    selectedSub !== null &&
    (selectedSub.state === 'uninitialized' ||
      selectedSub.state === 'conflict' ||
      selectedSub.state === 'error' ||
      selectedSub.changedCount === 0)
  const targetBlocked = selectedSub
    ? subBlocked
    : current.fileTotal === 0 || current.error !== null
  const disabled = busy !== null
  const options = [
    {
      value: MAIN_TARGET,
      label: `主仓库 ${current.name}（${current.fileTotal > 0 ? `${current.fileTotal} 改动` : '无改动'}）`
    },
    ...current.submodules.map((sub) => ({
      value: sub.path,
      label: `子模块 ${sub.path}（${sub.changedCount > 0 ? `${sub.changedCount} 改动` : sub.label}）`
    }))
  ]
  return (
    <Stack gap="sm">
      <Textarea
        key="commit-message"
        label="提交信息"
        labelHidden
        placeholder={`消息(⌘Enter 在"${branch}"提交)`}
        rows={2}
        maxLength={4000}
        value={message}
        disabled={disabled || targetBlocked}
        onChange={(value) => set(messageAtom, value)}
        onSubmit={(value) => {
          void handleCommit(current.id, selected, value, targetLabel)
        }}
      />
      <Stack align="stretch">
        <Button
          key="commit-submit"
          variant="solid"
          tone="success"
          icon="check"
          disabled={disabled || targetBlocked || message.trim() === ''}
          onPress={() => void handleCommit(current.id, selected, message, targetLabel)}
        >
          {commitBusy ? '提交中…' : '提交'}
        </Button>
      </Stack>
      <Row gap="xs" align="center">
        <Box grow minWidth={0}>
          <Select
            key="commit-target"
            label="提交到"
            labelHidden
            value={selected === '' ? MAIN_TARGET : selected}
            options={options}
            disabled={disabled}
            onChange={(value) => selectTarget(value === MAIN_TARGET ? '' : value)}
          />
        </Box>
        <Button
          key="generate-message"
          size="sm"
          variant="outline"
          icon="bot"
          tooltip="用 AI 根据改动生成提交信息"
          disabled={disabled || targetBlocked}
          onPress={() => void handleGenerate(current.id, selected, targetLabel)}
        >
          {aiBusy ? 'AI 生成中…' : 'AI 生成'}
        </Button>
        <Button
          key="open-target"
          size="sm"
          variant="outline"
          icon="open-external"
          tooltip="在 Fork 中打开当前提交目标"
          disabled={disabled || selectedSub?.state === 'uninitialized'}
          onPress={() => {
            if (selectedSub) {
              void handleOpenSubmodule(current.id, selectedSub.path, selectedSub.name)
            } else {
              void handleOpen(current, 'repo')
            }
          }}
        >
          Fork
        </Button>
      </Row>
      {selected === '' && current.submodules.some((sub) => sub.changedCount > 0) ? (
        <Text muted size="xs">
          子模块内的改动需要在对应子模块里单独提交；主仓库只提交子模块指针。
        </Text>
      ) : null}
      {selected === '' &&
      current.fileTotal === 0 &&
      current.submodules.some((sub) => sub.changedCount > 0) ? (
        <Text muted size="xs">
          主仓库没有可提交的改动，可在「提交到」里选择子模块。
        </Text>
      ) : null}
      {selectedSub?.pointerChanged ? (
        <Text muted size="xs">
          该子模块的 HEAD 与主仓库记录的提交不同，提交主仓库可以更新指针。
        </Text>
      ) : null}
    </Stack>
  )
}

function ChangesSection({ current, busy }: { current: CurrentWorkspace; busy: string | null }) {
  const clean =
    !current.error &&
    current.fileTotal === 0 &&
    !current.submodules.some((sub) => sub.changedCount > 0 || sub.pointerChanged)
  return (
    <Stack gap="xs">
      {current.error ? (
        <Callout tone="warning" title="读取改动失败">
          <Text size="sm">{current.error}</Text>
        </Callout>
      ) : null}
      {current.fileTotal > 0 ? (
        <Stack gap="xs">
          <List label="更改文件">
            {current.files.map((file) => {
              const parts = splitPath(file.path)
              return (
                <ListItem
                  key={`file-${file.path}`}
                  icon={file.status === 'S' ? 'layers' : 'file'}
                  title={parts.name}
                  description={`${file.status} ${file.label}${parts.dir ? ` · ${parts.dir}` : ''}`}
                  disabled={busy !== null}
                  onPress={() => handleLog(current.id, file.path)}
                />
              )
            })}
          </List>
          {current.fileTotal > current.files.length ? (
            <Text muted size="xs">
              {`还有 ${current.fileTotal - current.files.length} 个改动文件未列出。`}
            </Text>
          ) : null}
        </Stack>
      ) : null}
      {clean ? (
        <Text muted size="sm">
          工作区干净，没有未提交的改动。
        </Text>
      ) : null}
    </Stack>
  )
}

function SubmodulesSection({
  workspaceId,
  submodules,
  busy
}: {
  workspaceId: string
  submodules: SubmoduleInfo[]
  busy: string | null
}) {
  return (
    <Stack gap="xs">
      {submodules.map((sub) => (
        <SubmoduleRow key={`sub-${sub.path}`} workspaceId={workspaceId} sub={sub} busy={busy} />
      ))}
    </Stack>
  )
}

function SubmoduleRow({
  workspaceId,
  sub,
  busy
}: {
  workspaceId: string
  sub: SubmoduleInfo
  busy: string | null
}) {
  const blocked =
    sub.state === 'uninitialized' || sub.state === 'conflict' || sub.state === 'error'
  const canCommit = !blocked && sub.changedCount > 0
  return (
    <Box border radius="sm" padding="sm">
      <Row justify="between" align="center" gap="sm">
        <Box grow minWidth={0}>
          <Stack gap="xs">
            <Row gap="xs" wrap align="center">
              <Text weight="medium" size="sm" truncate>
                {sub.name}
              </Text>
              {sub.branch ? <Badge tone="accent">{sub.branch}</Badge> : null}
              {sub.sha ? <Badge tone="neutral">{sub.sha}</Badge> : null}
              <Badge tone={sub.tone}>{sub.label}</Badge>
            </Row>
            <Text muted size="xs" truncate>
              {sub.path}
            </Text>
            {sub.error ? (
              <Text tone="danger" size="xs">
                {sub.error}
              </Text>
            ) : null}
          </Stack>
        </Box>
        <Row gap="none" align="center">
          <Button
            key={`ai-sub-${sub.path}`}
            size="xs"
            variant="ghost"
            icon="bot"
            tooltip="AI 生成这个子模块的提交信息"
            disabled={busy !== null || !canCommit}
            onPress={() => {
              selectTarget(sub.path)
              void handleGenerate(workspaceId, sub.path, `子模块 ${sub.name}`)
            }}
          >
            AI
          </Button>
          <Button
            key={`sub-commit-${sub.path}`}
            size="xs"
            variant="ghost"
            icon="check"
            tooltip="选中这个子模块并填写提交信息"
            disabled={busy !== null || !canCommit}
            onPress={() => selectTarget(sub.path)}
          >
            提交
          </Button>
          <Button
            key={`fork-sub-${sub.path}`}
            size="xs"
            variant="ghost"
            icon="open-external"
            tooltip="在 Fork 中打开这个子模块"
            disabled={busy !== null || sub.state === 'uninitialized'}
            onPress={() => void handleOpenSubmodule(workspaceId, sub.path, sub.name)}
          >
            Fork
          </Button>
        </Row>
      </Row>
    </Box>
  )
}

function CurrentBody({
  current,
  busy,
  aiBusy,
  commitBusy,
  target,
  message
}: {
  current: CurrentWorkspace | null
  busy: string | null
  aiBusy: boolean
  commitBusy: boolean
  target: string
  message: string
}) {
  if (!current) {
    return (
      <Text muted size="sm">
        没有聚焦的工作区。在 Orca 侧栏点选一个工作区后，这里会显示它的分支和改动。
      </Text>
    )
  }
  if (current.path === null) return null
  const canCommit = !current.error
  return (
    <Stack gap="md">
      {canCommit ? (
        <CommitSection
          current={current}
          busy={busy}
          aiBusy={aiBusy}
          commitBusy={commitBusy}
          target={target}
          message={message}
        />
      ) : null}
      {canCommit ? <Separator /> : null}
      <Collapsible
        key="changes-collapse"
        title={`更改 ${current.fileTotal}`}
        defaultOpen
      >
        <ChangesSection current={current} busy={busy} />
      </Collapsible>
      {current.submodules.length > 0 ? (
        <Collapsible
          key="submodules-collapse"
          title={`子模块 ${current.submodules.length}`}
          defaultOpen
        >
          <SubmodulesSection
            workspaceId={current.id}
            submodules={current.submodules}
            busy={busy}
          />
        </Collapsible>
      ) : null}
    </Stack>
  )
}

function WorkspacesSection({
  workspaces,
  hiddenCount,
  truncated,
  busy
}: {
  workspaces: WorkspaceRow[]
  hiddenCount: number
  truncated: boolean
  busy: string | null
}) {
  return (
    <Collapsible key="workspaces-collapse" title="工作区与 Worktrees" defaultOpen>
      <Stack gap="sm">
      <Row justify="end" align="center">
        <Text muted size="xs">{`${workspaces.length} 个本地 Git 工作区`}</Text>
      </Row>
      {workspaces.length === 0 ? (
        <EmptyState
          icon="branch"
          title="没有本地 Git 工作区"
          description="Orca 里的工作区都在远端主机上，或不是 Git 仓库。"
        />
      ) : (
        <Stack gap="xs">
          {workspaces.map((ws) => (
            <Box key={ws.id} border radius="sm" padding="sm">
              <Row justify="between" align="center" gap="sm">
                <Box grow minWidth={0}>
                  <Stack gap="xs">
                    <Row gap="xs" wrap align="center">
                      <Text weight="medium" truncate>
                        {ws.name}
                      </Text>
                      {ws.current ? <Badge tone="accent">当前</Badge> : null}
                      <Badge tone="neutral">{ws.branch ?? 'HEAD'}</Badge>
                      <Badge tone={ws.changedCount > 0 ? 'warning' : 'neutral'}>
                        {ws.changedCount > 0 ? `${ws.changedCount} 改动` : '无改动'}
                      </Badge>
                    </Row>
                    <Text muted size="xs" truncate>
                      {ws.path}
                    </Text>
                    {ws.error ? (
                      <Text tone="danger" size="xs">
                        {ws.error}
                      </Text>
                    ) : null}
                  </Stack>
                </Box>
                <Row gap="xs" align="center">
                  <Button
                    key={`open-${ws.id}`}
                    size="xs"
                    variant="ghost"
                    icon="open-external"
                    tooltip="在 Fork 中打开仓库"
                    disabled={busy !== null}
                    onPress={() => handleOpen(ws, 'repo')}
                  >
                    Fork
                  </Button>
                  <Button
                    key={`changes-${ws.id}`}
                    size="xs"
                    variant="ghost"
                    icon="edit"
                    tooltip="在 Fork 中打开 Commit 视图"
                    disabled={busy !== null}
                    onPress={() => handleOpen(ws, 'changes')}
                  >
                    改动
                  </Button>
                </Row>
              </Row>
            </Box>
          ))}
        </Stack>
      )}
      {hiddenCount > 0 ? (
        <Text muted size="xs">
          {`已隐藏 ${hiddenCount} 个不在本机或不是 Git 仓库的工作区。`}
        </Text>
      ) : null}
      {truncated ? (
        <Text muted size="xs">
          工作区列表过长，Orca 只返回了前一部分。
        </Text>
      ) : null}
      </Stack>
    </Collapsible>
  )
}

export default function Panel() {
  const state = read(stateAtom)
  const loadError = read(loadErrorAtom)
  const notice = read(noticeAtom)
  const busy = read(busyAtom)
  const message = read(messageAtom)
  const target = read(targetAtom)
  const aiBusy = read(aiBusyAtom)
  const commitBusy = read(commitBusyAtom)
  return (
    <Stack gap="md">
      <RepoHeader current={state?.current ?? null} busy={state === null ? 'loading' : busy} />
      {loadError ? (
        <Callout tone="danger" title="无法读取状态">
          <Text size="sm">{loadError}</Text>
        </Callout>
      ) : null}
      {notice ? (
        <Callout tone={notice.tone} title={notice.tone === 'success' ? '完成' : '失败'}>
          <Text size="sm">{notice.text}</Text>
        </Callout>
      ) : null}
      {state === null ? (
        <Stack gap="sm" align="center">
          <Spinner label="正在读取 Git 状态" />
          <Text muted size="sm">
            正在读取 Git 状态…
          </Text>
        </Stack>
      ) : (
        <>
          {state.error ? (
            <Callout tone="warning" title="部分数据不可用">
              <Text size="sm">{state.error}</Text>
            </Callout>
          ) : null}
          {state.cliPath === null ? (
            <Callout tone="warning" title="未找到 fork_cli">
              <Text size="sm">
                请安装 Fork，或在「设置 → 插件 → Fork 集成」中填写 Fork CLI 路径。侧栏仍可查看分支与改动。
              </Text>
            </Callout>
          ) : null}
          <CurrentBody
            current={state.current}
            busy={busy}
            aiBusy={aiBusy}
            commitBusy={commitBusy}
            target={target}
            message={message}
          />
          <Separator />
          <WorkspacesSection
            workspaces={state.workspaces}
            hiddenCount={state.hiddenCount}
            truncated={state.truncated}
            busy={busy}
          />
          <Text muted size="xs">
            点击文件查看文件历史；右上角按钮在 Fork 中打开仓库或改动视图。主仓库和每个子模块可分别提交，提交前会执行 git add -A。数据每 15 秒刷新。
          </Text>
        </>
      )}
    </Stack>
  )
}
