# 更新日志 · Changelog

## 0.3.2 — 2026-12-29

**中文**
- 文档补齐中英双语：README 的「中文」和「English」两节都有截图；CHANGELOG 每条同时提供中文与 English；manifest 的 `description` 同时包含中英文说明。

**English**
- Documentation is now bilingual throughout: both the Chinese and English README sections show the screenshots; every CHANGELOG entry is given in Chinese and English; the manifest `description` carries both Chinese and English text.

## 0.3.1 — 2026-12-29

**中文**
- 插件页展示图放入 `assets/` 并接入 `orca-plugin.json`：`icon`（512×512）、`cover`（1600×1000）和两张 1600×1000 截图（侧栏面板、子模块提交），带 alt 与说明文字；截图使用示例数据。
- README 展示封面与截图；新增 `showcase` / `showcase-submodule` check 场景用于渲染面板截图。

**English**
- Plugin page images in `assets/`, wired into `orca-plugin.json`: `icon` (512×512), `cover` (1600×1000) and two 1600×1000 screenshots (sidebar panel, submodule commit) with alt text and captions; the screenshots use sample data.
- The README shows the cover and screenshots; added `showcase` and `showcase-submodule` check scenarios for rendering the panel screenshots.

## 0.3.0 — 2026-12-29

**中文**
- 按 Git 管理风格重做侧栏面板：仓库头（分支徽标有改动带 `*`、领先/落后、路径、打开 Fork / 改动视图 / 刷新图标按钮）、提交框与整行绿色提交按钮、更改列表、子模块卡片与工作区列表；去掉最近提交「图形」区块。
- 「更改」「子模块」「工作区与 Worktrees」分区可收起。
- 子模块可分别提交并由 AI 单独生成提交信息：每个子模块行有 AI / 提交 / Fork 按钮，提交目标选择器旁有 AI 与 Fork 按钮（`fork-bridge.open` 支持可选 `submodule`）。
- 新增 MIT `LICENSE`，在 `orca-plugin.json` 补 `author`、`repository`、`license`。

**English**
- Redesigned the sidebar panel in a Git-manager style: repo header (branch badge with `*` when dirty, ahead/behind, path, icon buttons to open in Fork / changes view / refresh), commit box with a full-width green submit button, changes list, submodule cards and workspace list; removed the recent-commits "图形" section.
- Changes, submodules and workspaces sections are collapsible.
- Submodules can now be committed and have their message generated separately: each submodule row has AI / 提交 / Fork buttons, and the commit target selector has its own AI and Fork buttons (`fork-bridge.open` accepts an optional `submodule`).
- Added MIT `LICENSE`, and `author`, `repository`, `license` in `orca-plugin.json`.

## 0.2.0 — 2026-12-29

**中文**
- 子模块展示（`git submodule status` 加每个子模块的状态、短 SHA、分支与徽标）以及主仓库和每个子模块分别提交（`git add -A` + `git commit`）。
- AI 生成提交信息（Conventional Commits）：上下文为改动状态、diff、未跟踪文件和最近提交；优先 OpenAI 兼容接口（设置或环境变量），其次本地 `qoderclicn` CLI，最后隐式环境变量 Key。
- 设置项：`aiApiKey`、`aiBaseUrl`、`aiModel`、`forkCliPath`。

**English**
- Submodule display (`git submodule status` plus per-submodule status, short SHA, branch and badges) and separate commits for the main repo and each submodule (`git add -A` + `git commit`).
- AI-generated commit messages (Conventional Commits) from status, diff, untracked files and recent history; OpenAI-compatible API via settings or env, local `qoderclicn` CLI as fallback, implicit env keys last.
- Settings: `aiApiKey`, `aiBaseUrl`, `aiModel`, `forkCliPath`.

## 0.1.0 — 2026-12-29

**中文**
- 首个版本：状态栏项显示聚焦工作区的分支、领先/落后和改动数；命令在 Fork 中打开仓库或改动视图；侧栏面板列出本地 Git 工作区和改动文件（点击文件在 Fork 中查看文件历史）。

**English**
- First release: status bar item showing branch, ahead/behind and change count for the focused workspace; commands to open the repo or changes view in Fork; sidebar panel listing local Git workspaces and changed files (click a file for its history in Fork).
