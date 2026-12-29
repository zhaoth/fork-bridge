# Fork 集成 · Fork Bridge

Orca 插件：在状态栏和右侧面板里查看各工作区的 Git 分支与改动，展示子模块，主仓库与子模块分别提交，提交信息可 AI 生成，并一键在 Fork 中打开仓库、Commit 视图和文件历史。
An Orca plugin that shows each workspace's Git branch and changes in the status bar and right sidebar, lists submodules, commits the main repo and submodules separately, generates commit messages with AI, and opens repos, Commit views and file history in Fork.

[中文](#中文) · [English](#english)

---

## 中文

### 截图

![封面：Orca 状态栏和侧栏中的 Fork 集成面板（示例数据）](assets/cover.png)

| 侧栏面板：分支、改动、子模块与工作区 | 子模块单独提交、AI 生成与状态栏示意 |
| --- | --- |
| ![侧栏面板（示例数据）](assets/screenshot-panel.png) | ![子模块提交（示例数据）](assets/screenshot-submodule.png) |

### 功能

- 状态栏项「Fork」：显示当前工作区的分支、领先/落后（`↑ahead ↓behind`）和改动数，例如 `main ↑1 ↓2 · 3 改动`；读取失败时显示 `main · 读取失败` 并变黄。点击等同命令「在 Fork 中查看当前改动」。
- 命令面板：
  - `Fork：在 Fork 中打开当前工作区`（仓库窗口）
  - `Fork：在 Fork 中查看当前改动`（Commit 视图），快捷键 `Mod+Alt+G`（macOS 为 Cmd+Option+G）
  - `Fork：刷新 Git 状态`
- 侧栏面板「Fork」（仿 Git 管理布局）：
  - 仓库头：当前工作区名称、分支徽标（有改动时带 `*`，如 `master*`）、领先/落后徽标和路径；右侧图标按钮依次为「在 Fork 中打开仓库」「在 Fork 中查看改动视图」「刷新 Git 状态」。
  - 提交：消息框（`消息(⌘Enter 在"分支"提交)`）+ 整行绿色「提交」按钮；下方「提交到」选择主仓库或某个子模块，旁边是「AI 生成」和「Fork」按钮（在 Fork 中打开当前提交目标：主仓库或所选子模块）。提交前会执行 `git add -A`（提交该仓库的全部改动），成功后自动刷新状态。子模块行上的「提交」按钮可直接选中该子模块。
  - 更改（可收起）：`更改 N` 标题 + 改动文件列表（每行带 `M` / `S` / `??` 等状态与说明），点击文件在 Fork 中查看该文件的文件历史。
  - 子模块（可收起）：列出当前仓库的子模块，显示分支、短 SHA 和状态（`N 改动`、`主仓库指针待提交`、`未初始化`、`冲突` 等）；每行有「AI」（选中该子模块并用 AI 生成提交信息）、「提交」（选中该子模块）、「Fork」（在 Fork 中打开该子模块）三个按钮；改动文件列表里的子模块条目带 `S` 标记。
  - AI 生成：点「AI 生成」根据改动状态、`diff`、未跟踪文件和最近提交记录生成一条 Conventional Commits 风格的提交信息（只输出信息本身），可修改后再提交。
  - 工作区与 Worktrees（可收起）：列出所有本地 Git 工作区，逐个提供「Fork」「改动」按钮；远端主机上的或非 Git 的文件夹会被隐藏并计数。
- 自动刷新：每 15 秒，以及工作区切换、新建、移除时（经 `workspace.*` 事件）。环境变量 `FORK_BRIDGE_INTERVAL_MS` 可调整间隔，`0` 关闭轮询。

### 安装

- Orca 界面：Settings → Plugins → Add plugin → 填入 Git 地址
  `https://github.com/zhaoth/fork-bridge#v0.3.2`（或最新 tag）。
- 命令行：`orca plugin install zhaoth/fork-bridge@v0.3.2`。
- 插件目录页：<https://orca.dev/plugins/zhaoth/fork-bridge>（收录后可直接在插件目录中搜索「Fork 集成」）。

本插件是 `trusted-worker`（运行自己的代码、调用本机 `git`、`fork_cli` 和 AI 后端），安装时需要批准一次；权限为 `workspace:read` 与 `settings:own`（AI Key 等设置只保存在本机 Orca 设置中）。

### Fork CLI

插件调用 Fork 自带的 `fork_cli`（默认查找 `/Applications/Fork.app/Contents/Resources/fork_cli` 与 `~/Applications/Fork.app/...`，再查 PATH 上的 `fork`）。也可以：

- 在 设置 → 插件 → Fork 集成 → Fork CLI 路径 中填写路径；
- 或设置环境变量 `FORK_BRIDGE_CLI`（设为 `off` 可禁用调用）。

### AI 生成提交信息

按以下优先级选择 AI 后端：

1. **OpenAI 兼容接口**：在 设置 → 插件 → Fork 集成 填写「AI API Key」（只保存在本机 Orca 设置），可选填「AI 接口地址」「AI 模型」；或设置环境变量 `FORK_BRIDGE_AI_API_KEY` / `FORK_BRIDGE_AI_BASE_URL` / `FORK_BRIDGE_AI_MODEL`。接口地址留空时按 `https://dashscope.aliyuncs.com/compatible-mode/v1`（默认模型 `qwen-plus`）；使用 DeepSeek/OpenAI 的 Key 时请同时填写对应地址（默认模型分别为 `deepseek-chat`、`gpt-4o-mini`）。
2. **本地 AI CLI**：未配置 Key 时，自动查找已登录的 `~/.local/bin/qoderclicn`（或 PATH 上的 `qoderclicn`），以 `-p --no-session-persistence --output-format text` 非交互调用，约 5–7 秒。可用 `FORK_BRIDGE_AI_CLI` 指定其他 CLI 路径，设为 `off` / `none` 禁用。
3. **环境变量里的 Key**：依次查找 `DEEPSEEK_API_KEY`、`OPENAI_API_KEY`、`AI_DASHSCOPE_API_KEY` / `DASHSCOPE_API_KEY`。

都不可用时返回 `未配置 AI：…` 的提示，不影响手动填写提交信息。

### 开发与验证

```sh
orca plugin validate .
/Users/zhaotianhao/Library/pnpm/tsc -p .
orca plugin test .
orca plugin check .
orca plugin dev load .
```

`src/worker.ts` 负责读取 Orca 的工作区（`workspace.readContext` / `workspace.list`）、运行 `git status` / `git rev-list` / `git submodule status` / `git log`（AI 生成时）、执行提交（`git add -A` + `git commit`）、调用 AI 后端和 `fork_cli`；`src/panel.tsx` 是侧栏界面；`src/protocol.ts` 是两侧共用的类型契约。Orca 加载时直接转译 `.ts/.tsx`，没有构建步骤。

### 从 Fork 跳回 Orca（可选，需自行配置）

本插件不会修改 Fork 的配置。如需要，可在 Fork 的 Settings → Custom Commands 添加：

- `Open in Orca`：`orca open --worktree "path:${repo:path}"`
- `Open File in Orca`：`orca file open "${file}" --worktree "path:${repo:path}" --focus`

`${repo:path}`、`${file}` 等占位符由 Fork 展开。

### 许可证

MIT · © 2026 zhaoth

---

## English

### Screenshots

![Cover: the Fork Bridge panel in Orca's status bar and sidebar (sample data)](assets/cover.png)

| Sidebar panel: branch, changes, submodules and workspaces | Submodule commits, AI generation and status bar sketch |
| --- | --- |
| ![Sidebar panel (sample data)](assets/screenshot-panel.png) | ![Submodule commit (sample data)](assets/screenshot-submodule.png) |

### Features

- Status bar item "Fork": shows the focused workspace's branch, ahead/behind (`↑ahead ↓behind`) and change count, e.g. `main ↑1 ↓2 · 3 改动`; on failure it shows `main · 读取失败` in warning color. Clicking runs the "view current changes in Fork" command.
- Command palette:
  - `Fork：在 Fork 中打开当前工作区` (Fork repository window)
  - `Fork：在 Fork 中查看当前改动` (Commit view), shortcut `Mod+Alt+G` (Cmd+Option+G on macOS)
  - `Fork：刷新 Git 状态` (refresh Git status)
- Sidebar panel "Fork" (Git-manager style):
  - Repo header: focused workspace name, branch badge (`*` when dirty, e.g. `master*`), ahead/behind badges and path; icon buttons on the right open the repo in Fork, open the changes view, and refresh Git status.
  - Commit: message box (`消息(⌘Enter 在"branch"提交)`) with a full-width green submit button; below it a "提交到" (commit to) selector for the main repo or a submodule, plus "AI 生成" and "Fork" buttons (open the current commit target in Fork: main repo or selected submodule). Committing runs `git add -A` (all changes in that repo) and refreshes the state on success. The "提交" button on a submodule row selects that submodule as the target.
  - Changes (collapsible): `更改 N` heading + changed files list (`M` / `S` / `??` states and labels); clicking a file shows its history in Fork.
  - Submodules (collapsible): lists the repo's submodules with branch, short SHA and state (`N 改动`, `主仓库指针待提交`, `未初始化`, `冲突`, ...); each row has "AI" (select the submodule and generate a message with AI), "提交" (select it as commit target) and "Fork" (open the submodule in Fork) buttons; submodule entries in the changed files list carry an `S` marker.
  - AI generation: "AI 生成" reads the change status, `diff`, untracked files and recent commits to produce a Conventional Commits message (the message only), which you can edit before committing.
  - Workspaces and Worktrees (collapsible): lists every local Git workspace with "Fork" and "改动" buttons; workspaces on remote hosts or not in a Git repo are hidden and counted.
- Auto refresh: every 15 seconds and on workspace switch/create/remove (`workspace.*` events). `FORK_BRIDGE_INTERVAL_MS` changes the interval; `0` disables polling.

### Install

- Orca UI: Settings → Plugins → Add plugin → enter the Git URL
  `https://github.com/zhaoth/fork-bridge#v0.3.2` (or the latest tag).
- CLI: `orca plugin install zhaoth/fork-bridge@v0.3.2`.
- Catalog page: <https://orca.dev/plugins/zhaoth/fork-bridge> (search for "Fork 集成" in the plugin catalog once indexed).

This is a `trusted-worker` plugin (runs its own code and calls local `git`, `fork_cli` and AI backends), so Orca asks for approval once on install. Capabilities: `workspace:read` and `settings:own` (AI keys and other settings stay in local Orca settings).

### Fork CLI

The plugin calls Fork's bundled `fork_cli` (searched at `/Applications/Fork.app/Contents/Resources/fork_cli`, `~/Applications/Fork.app/...`, then `fork` on `PATH`). You can also:

- set the path in Settings → Plugins → Fork 集成 → Fork CLI 路径;
- or set the `FORK_BRIDGE_CLI` environment variable (`off` disables calls).

### AI commit messages

AI backends are chosen in this order:

1. **OpenAI-compatible API**: set "AI API Key" in Settings → Plugins → Fork 集成 (stored only in local Orca settings), optionally "AI 接口地址" and "AI 模型"; or set `FORK_BRIDGE_AI_API_KEY` / `FORK_BRIDGE_AI_BASE_URL` / `FORK_BRIDGE_AI_MODEL`. With an empty base URL it uses `https://dashscope.aliyuncs.com/compatible-mode/v1` (default model `qwen-plus`); for DeepSeek/OpenAI keys also set the matching base URL (default models `deepseek-chat` and `gpt-4o-mini`).
2. **Local AI CLI**: without a key, it looks for a logged-in `~/.local/bin/qoderclicn` (or `qoderclicn` on `PATH`) and runs `-p --no-session-persistence --output-format text` non-interactively, about 5–7 seconds. `FORK_BRIDGE_AI_CLI` points to another CLI; `off` / `none` disables it.
3. **Keys in environment variables**: `DEEPSEEK_API_KEY`, `OPENAI_API_KEY`, then `AI_DASHSCOPE_API_KEY` / `DASHSCOPE_API_KEY`.

When none is available it returns `未配置 AI：…` without blocking manual messages.

### Development and verification

```sh
orca plugin validate .
/Users/zhaotianhao/Library/pnpm/tsc -p .
orca plugin test .
orca plugin check .
orca plugin dev load .
```

`src/worker.ts` reads Orca workspaces (`workspace.readContext` / `workspace.list`), runs `git status` / `git rev-list` / `git submodule status` / `git log` (for AI), commits (`git add -A` + `git commit`), calls AI backends and `fork_cli`; `src/panel.tsx` is the sidebar UI; `src/protocol.ts` is the shared type contract. Orca transpiles `.ts/.tsx` on load; there is no build step.

### Jump back from Fork to Orca (optional, manual setup)

The plugin does not change Fork's settings. If you want this, add to Fork's Settings → Custom Commands:

- `Open in Orca`: `orca open --worktree "path:${repo:path}"`
- `Open File in Orca`: `orca file open "${file}" --worktree "path:${repo:path}" --focus`

Placeholders such as `${repo:path}` and `${file}` are expanded by Fork.

### License

MIT · © 2026 zhaoth
