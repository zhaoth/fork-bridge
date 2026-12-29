// `orca plugin check` renders the panel once per scenario, each with the worker on a fresh
// host. The worker reads the focused workspace and the workspace list from the host.
import { defineCheck } from 'orca/testing'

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
  }
})
