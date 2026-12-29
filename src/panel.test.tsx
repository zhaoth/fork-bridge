// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { assert, hostError, mockHost, mount, test } from 'orca/testing'
import type { ForkState } from './protocol'
import * as panel from './panel'

function baseState(): ForkState {
  return {
    current: {
      id: 'ws-1',
      name: 'app',
      path: '/work/app',
      branch: 'main',
      ahead: 1,
      behind: 2,
      files: [
        { path: 'src/app.ts', status: 'M', label: '修改', tone: 'warning' },
        { path: 'notes.txt', status: '??', label: '未跟踪', tone: 'neutral' }
      ],
      fileTotal: 2,
      submodules: [],
      error: null
    },
    workspaces: [
      {
        id: 'ws-1',
        name: 'app',
        path: '/work/app',
        branch: 'main',
        current: true,
        changedCount: 2,
        error: null
      },
      {
        id: 'ws-2',
        name: 'lib',
        path: '/work/lib',
        branch: 'feat/x',
        current: false,
        changedCount: 0,
        error: null
      }
    ],
    hiddenCount: 1,
    truncated: false,
    cliPath: '/Applications/Fork.app/Contents/Resources/fork_cli',
    error: null
  }
}

test('shows the current workspace, files and opens Fork from buttons', async () => {
  const opens: unknown[] = []
  const logs: unknown[] = []
  const host = mockHost({
    requests: {
      'fork-bridge.state': () => baseState(),
      'fork-bridge.open': (input) => {
        opens.push(input)
        return { ok: true }
      },
      'fork-bridge.log': (input) => {
        logs.push(input)
        return { ok: true }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()

  assert.ok(view.findAll({ text: 'main' }).length >= 1)
  assert.ok(view.findAll({ text: 'feat/x' }).length >= 1)
  assert.ok(view.find({ text: '2 个本地 Git 工作区' }))
  assert.ok(view.find({ text: /已隐藏 1 个/ }))

  assert.ok(view.find({ text: 'main*' }))
  assert.ok(view.find({ text: /更改 2/ }))
  assert.ok(view.find({ testId: 'commit-submit' }))
  assert.match(view.find({ testId: 'commit-submit' })?.text ?? '', /提交/)

  const fileItem = view.find({ testId: 'file-src/app.ts' })
  assert.ok(fileItem)
  assert.match(fileItem.text, /app\.ts/)
  assert.match(fileItem.text, /修改 · src/)

  await view.press({ testId: 'changes-current' })
  assert.deepEqual(opens, [{ workspaceId: 'ws-1', view: 'changes' }])
  assert.ok(view.find({ text: '已在 Fork 中打开 app 的改动视图' }))

  await view.press({ testId: 'open-current' })
  assert.deepEqual(opens[1], { workspaceId: 'ws-1', view: 'repo' })
  assert.ok(view.find({ text: '已在 Fork 中打开 app' }))

  await view.press({ testId: 'file-src/app.ts' })
  assert.deepEqual(logs, [{ workspaceId: 'ws-1', file: 'src/app.ts' }])
  assert.ok(view.find({ text: '已在 Fork 中查看 src/app.ts 的文件历史' }))

  await view.toggle({ testId: 'changes-collapse' })
  assert.equal(view.find({ testId: 'file-src/app.ts' }), null)
  await view.toggle({ testId: 'changes-collapse' })
  assert.ok(view.find({ testId: 'file-src/app.ts' }))

  await view.press({ testId: 'open-ws-2' })
  assert.deepEqual(opens[2], { workspaceId: 'ws-2', view: 'repo' })
  assert.ok(view.find({ text: '已在 Fork 中打开 lib' }))

  await view.press({ testId: 'changes-ws-2' })
  assert.deepEqual(opens[3], { workspaceId: 'ws-2', view: 'changes' })

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('refreshes state, takes worker posts and reports Fork errors', async () => {
  let stateCalls = 0
  let state = baseState()
  let openResult: { ok: boolean; error?: string } = { ok: true }
  const host = mockHost({
    requests: {
      'fork-bridge.state': () => {
        stateCalls += 1
        return state
      },
      'fork-bridge.open': () => openResult,
      'fork-bridge.log': () => ({ ok: true })
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  assert.equal(stateCalls, 1)

  const clean = baseState()
  const cleanCurrent = clean.current
  assert.ok(cleanCurrent)
  clean.current = { ...cleanCurrent, files: [], fileTotal: 0 }
  await view.post('fork-bridge.state', clean)
  assert.ok(view.find({ text: /工作区干净/ }))

  const next = baseState()
  const nextCurrent = next.current
  assert.ok(nextCurrent)
  next.current = { ...nextCurrent, branch: 'release' }
  state = next
  await view.press({ testId: 'refresh' })
  assert.equal(stateCalls, 2)
  assert.ok(view.findAll({ text: /release/ }).length >= 1)

  openResult = { ok: false, error: '未找到 fork_cli' }
  await view.press({ testId: 'changes-current' })
  assert.ok(view.find({ text: '未找到 fork_cli' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('shows load errors and empty states', async () => {
  let fail = true
  const host = mockHost({
    requests: {
      'fork-bridge.state': (): ForkState => {
        if (fail) throw hostError('unavailable', 'worker 未启动')
        return {
          current: null,
          workspaces: [],
          hiddenCount: 0,
          truncated: false,
          cliPath: null,
          error: null
        }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  assert.ok(view.find({ text: /worker 未启动/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()

  fail = false
  const second = await mount(panel, { host })
  await second.settled()
  assert.ok(second.find({ text: /没有聚焦的工作区/ }))
  assert.ok(second.find({ text: /没有本地 Git 工作区/ }))
  assert.ok(second.find({ text: /未找到 fork_cli/ }))
  assert.deepEqual(second.errors, [])
  await second.unmount()
})

function submoduleState(): ForkState {
  const state = baseState()
  const cur = state.current
  assert.ok(cur)
  state.current = {
    ...cur,
    files: [
      { path: 'src/app.ts', status: 'M', label: '修改', tone: 'warning' },
      { path: 'vendor/lib', status: 'S', label: '子模块', tone: 'accent' }
    ],
    fileTotal: 2,
    submodules: [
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
        path: 'vendor/clean',
        name: 'clean',
        branch: null,
        sha: 'def5678',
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
      }
    ]
  }
  return state
}

test('shows submodules, generates a message with AI and commits main and submodule separately', async () => {
  const commits: unknown[] = []
  const generated: unknown[] = []
  let stateCalls = 0
  const state = submoduleState()
  const host = mockHost({
    requests: {
      'fork-bridge.state': () => {
        stateCalls += 1
        return state
      },
      'fork-bridge.commit': (input) => {
        commits.push(input)
        return { ok: true, sha: 'def5678', subject: 'fix: inner', changedCount: 1 }
      },
      'fork-bridge.generateMessage': (input) => {
        generated.push(input)
        return { ok: true, message: 'feat: ai message' }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  assert.equal(stateCalls, 1)

  assert.ok(view.find({ text: /子模块 3/ }))
  assert.ok(view.findAll({ text: 'lib' }).length >= 1)
  assert.ok(view.find({ text: 'feature/x' }))
  assert.ok(view.find({ text: 'abc1234' }))
  assert.ok(view.find({ text: '主仓库指针待提交' }))
  assert.ok(view.find({ text: '未初始化' }))
  assert.match(view.find({ testId: 'file-vendor/lib' })?.text ?? '', /子模块 · vendor/)
  assert.ok(view.find({ text: /主仓库只提交子模块指针/ }))
  assert.match(view.find({ testId: 'commit-submit' })?.text ?? '', /^提交$/)

  await view.press({ testId: 'sub-commit-vendor/lib' })
  assert.equal(view.valueOf({ testId: 'commit-target' }), 'vendor/lib')
  assert.match(view.find({ testId: 'commit-submit' })?.text ?? '', /^提交$/)
  await view.type({ testId: 'commit-message' }, 'fix: inner change')
  await view.press({ testId: 'commit-submit' })
  assert.deepEqual(commits, [
    { workspaceId: 'ws-1', submodule: 'vendor/lib', message: 'fix: inner change' }
  ])
  assert.ok(view.find({ text: '已提交到子模块 lib：def5678 fix: inner（1 个文件）' }))
  assert.equal(stateCalls, 2)
  assert.equal(view.valueOf({ testId: 'commit-message' }), '')

  await view.select({ testId: 'commit-target' }, '__main__')
  assert.equal(view.valueOf({ testId: 'commit-target' }), '__main__')
  await view.press({ testId: 'generate-message' })
  assert.deepEqual(generated, [{ workspaceId: 'ws-1' }])
  assert.ok(view.find({ text: /已为主仓库 app生成提交信息/ }))
  assert.equal(view.valueOf({ testId: 'commit-message' }), 'feat: ai message')

  await view.submit({ testId: 'commit-message' })
  assert.deepEqual(commits[1], { workspaceId: 'ws-1', message: 'feat: ai message' })
  assert.ok(view.find({ text: '已提交到主仓库 app：def5678 fix: inner（1 个文件）' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('generates a submodule message with AI and jumps to Fork for submodules', async () => {
  const opens: unknown[] = []
  const generated: unknown[] = []
  const state = submoduleState()
  const host = mockHost({
    requests: {
      'fork-bridge.state': () => state,
      'fork-bridge.open': (input) => {
        opens.push(input)
        return { ok: true }
      },
      'fork-bridge.generateMessage': (input) => {
        generated.push(input)
        return { ok: true, message: 'fix: sub message' }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()

  await view.press({ testId: 'ai-sub-vendor/lib' })
  assert.deepEqual(generated, [{ workspaceId: 'ws-1', submodule: 'vendor/lib' }])
  assert.equal(view.valueOf({ testId: 'commit-target' }), 'vendor/lib')
  assert.equal(view.valueOf({ testId: 'commit-message' }), 'fix: sub message')
  assert.ok(view.find({ text: /已为子模块 lib生成提交信息/ }))

  await view.press({ testId: 'fork-sub-vendor/lib' })
  assert.deepEqual(opens[0], { workspaceId: 'ws-1', view: 'repo', submodule: 'vendor/lib' })
  assert.ok(view.find({ text: '已在 Fork 中打开子模块 lib' }))

  await view.press({ testId: 'open-target' })
  assert.deepEqual(opens[1], { workspaceId: 'ws-1', view: 'repo', submodule: 'vendor/lib' })

  await view.select({ testId: 'commit-target' }, '__main__')
  await view.press({ testId: 'open-target' })
  assert.deepEqual(opens[2], { workspaceId: 'ws-1', view: 'repo' })
  assert.ok(view.find({ text: '已在 Fork 中打开 app' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('shows commit errors, keeps the draft and blocks a clean target', async () => {
  const state = submoduleState()
  const cur = state.current
  assert.ok(cur)
  state.current = { ...cur, fileTotal: 0, files: [] }
  const host = mockHost({
    requests: {
      'fork-bridge.state': () => state,
      'fork-bridge.commit': () => ({ ok: false, error: '没有可提交的改动。' }),
      'fork-bridge.generateMessage': () => ({ ok: false, error: '未配置 AI：请填写 AI API Key。' })
    }
  })
  const view = await mount(panel, { host })
  await view.settled()

  assert.ok(view.find({ text: /主仓库没有可提交的改动/ }))
  await view.select({ testId: 'commit-target' }, 'vendor/lib')
  assert.equal(view.valueOf({ testId: 'commit-target' }), 'vendor/lib')
  await view.type({ testId: 'commit-message' }, 'fix: draft')
  await view.press({ testId: 'commit-submit' })
  assert.ok(view.find({ text: '没有可提交的改动。' }))
  assert.equal(view.valueOf({ testId: 'commit-message' }), 'fix: draft')

  await view.press({ testId: 'generate-message' })
  assert.ok(view.find({ text: /未配置 AI/ }))
  assert.equal(view.valueOf({ testId: 'commit-message' }), 'fix: draft')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
