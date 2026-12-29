// `orca plugin check` renders the panel once per scenario, each with the worker on a fresh
// host. The worker reads the focused workspace and the workspace list from the host.
import { defineCheck } from 'orca/testing'
import type { ForkState } from './protocol'

const showcaseState: ForkState = {
  current: {
    id: 'ws-web',
    name: 'web-app',
    path: '/Users/you/projects/web-app',
    branch: 'feat/submodules',
    ahead: 2,
    behind: 1,
    files: [
      { path: 'src/App.tsx', status: 'M', label: '修改', tone: 'accent' },
      { path: 'src/api/client.ts', status: 'M', label: '修改', tone: 'accent' },
      { path: 'src/components/CommitBox.tsx', status: 'A', label: '新增', tone: 'success' },
      { path: 'packages/ui', status: 'S', label: '子模块', tone: 'accent' }
    ],
    fileTotal: 4,
    submodules: [
      {
        path: 'packages/ui',
        name: 'ui',
        branch: 'main',
        sha: '3f9a1c2',
        changedCount: 2,
        pointerChanged: true,
        state: 'dirty',
        label: '2 改动 · 主仓库指针待提交',
        tone: 'accent',
        error: null
      },
      {
        path: 'packages/shared',
        name: 'shared',
        branch: 'release/1.4',
        sha: '8c2d4e0',
        changedCount: 0,
        pointerChanged: true,
        state: 'clean',
        label: '主仓库指针待提交',
        tone: 'warning',
        error: null
      }
    ],
    error: null
  },
  workspaces: [
    {
      id: 'ws-web',
      name: 'web-app',
      path: '/Users/you/projects/web-app',
      branch: 'feat/submodules',
      current: true,
      changedCount: 4,
      error: null
    },
    {
      id: 'ws-api',
      name: 'api',
      path: '/Users/you/projects/api',
      branch: 'main',
      current: false,
      changedCount: 0,
      error: null
    },
    {
      id: 'ws-docs',
      name: 'docs',
      path: '/Users/you/projects/docs',
      branch: 'main',
      current: false,
      changedCount: 1,
      error: null
    }
  ],
  hiddenCount: 1,
  truncated: false,
  cliPath: '/Applications/Fork.app/Contents/Resources/fork_cli',
  error: null
}

const submoduleState: ForkState = {
  current: {
    id: 'ws-ds',
    name: 'design-system',
    path: '/Users/you/projects/design-system',
    branch: 'main',
    ahead: 0,
    behind: 0,
    files: [{ path: 'packages/ui', status: 'S', label: '子模块', tone: 'accent' }],
    fileTotal: 1,
    submodules: [
      {
        path: 'packages/ui',
        name: 'ui',
        branch: 'feat/button',
        sha: 'b41c7d9',
        changedCount: 2,
        pointerChanged: false,
        state: 'dirty',
        label: '2 改动',
        tone: 'accent',
        error: null
      }
    ],
    error: null
  },
  workspaces: [
    {
      id: 'ws-ds',
      name: 'design-system',
      path: '/Users/you/projects/design-system',
      branch: 'main',
      current: true,
      changedCount: 2,
      error: null
    }
  ],
  hiddenCount: 2,
  truncated: false,
  cliPath: '/Applications/Fork.app/Contents/Resources/fork_cli',
  error: null
}

export default defineCheck({
  fresh: {},
  noFocus: {
    results: {
      'workspace.readContext': null,
      'workspace.list': { workspaces: [], truncated: false }
    }
  },
  remoteOnly: {
    results: {
      'workspace.readContext': {
        workspaceId: 'w1',
        branch: 'main',
        displayName: 'api',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'w1',
            kind: 'worktree',
            name: 'api',
            path: '/remote/api',
            branch: 'main',
            hostId: 'ssh:dev'
          }
        ],
        truncated: false
      }
    }
  },
  showcase: {
    requests: { 'fork-bridge.state': showcaseState }
  },
  'showcase-submodule': {
    requests: { 'fork-bridge.state': submoduleState }
  }
})
