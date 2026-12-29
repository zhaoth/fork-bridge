// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
export type ChangeTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export type FileChange = {
  /** Workspace-relative path as git reports it. */
  path: string
  /** Two-letter porcelain status, trimmed (M, A, D, R, ??, ...). */
  status: string
  label: string
  tone: ChangeTone
}

export type SubmoduleStateName = 'clean' | 'dirty' | 'uninitialized' | 'conflict' | 'error'

export type SubmoduleInfo = {
  /** Submodule path relative to the superproject, as `git submodule status` reports it. */
  path: string
  /** Last path segment. */
  name: string
  branch: string | null
  /** Short commit of the submodule's checked-out HEAD; null when uninitialized. */
  sha: string | null
  changedCount: number
  /** The commit recorded in the superproject differs from the submodule's HEAD (`+` in `git submodule status`). */
  pointerChanged: boolean
  state: SubmoduleStateName
  label: string
  tone: ChangeTone
  error: string | null
}

export type CurrentWorkspace = {
  id: string
  name: string
  /** Local path of a Git workspace; null when the focused workspace is remote or not a Git repo. */
  path: string | null
  branch: string | null
  ahead: number
  behind: number
  /** At most MAX_FILES entries; fileTotal is the real count. */
  files: FileChange[]
  fileTotal: number
  submodules: SubmoduleInfo[]
  error: string | null
}

export type WorkspaceRow = {
  id: string
  name: string
  path: string
  branch: string | null
  current: boolean
  changedCount: number
  error: string | null
}

export type ForkState = {
  current: CurrentWorkspace | null
  /** Only local Git workspaces; remote and non-Git ones are counted in hiddenCount. */
  workspaces: WorkspaceRow[]
  hiddenCount: number
  truncated: boolean
  cliPath: string | null
  error: string | null
}

export type OpenResult = { ok: boolean; error?: string }

export type CommitResult = {
  ok: boolean
  error?: string
  /** Short commit hash of the new commit. */
  sha?: string
  /** First line of the new commit's message. */
  subject?: string
  /** Files that were staged and committed (`git add -A`). */
  changedCount?: number
}

export type MessageResult = { ok: boolean; error?: string; message?: string }

declare module 'orca' {
  interface PluginRequests {
    /** Current workspace, every local Git workspace, and the Fork CLI status. */
    'fork-bridge.state': { input: undefined; output: ForkState }
    /** Opens a workspace in Fork: its repository, or its Commit view (changed files). Optionally a submodule of it. */
    'fork-bridge.open': {
      input: { workspaceId: string; view: 'repo' | 'changes'; submodule?: string }
      output: OpenResult
    }
    /** Opens one file's history in Fork. */
    'fork-bridge.log': { input: { workspaceId: string; file: string }; output: OpenResult }
    /** Commits all current changes of the workspace's repository, or of one submodule, with `git add -A` + `git commit -m`. */
    'fork-bridge.commit': {
      input: { workspaceId: string; submodule?: string; message: string }
      output: CommitResult
    }
    /** Asks the configured AI backend for a commit message from the changed files and diff. */
    'fork-bridge.generateMessage': {
      input: { workspaceId: string; submodule?: string }
      output: MessageResult
    }
  }
  interface PluginPanelEvents {
    /** Posted whenever the worker's snapshot changes. */
    'fork-bridge.state': ForkState
  }
}
