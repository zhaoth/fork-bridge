# Changelog

## 0.3.1 — 2026-12-29

- Added plugin page images: `assets/icon.png` (512×512), `assets/cover.png` (1600×1000), and two screenshots (`assets/screenshot-panel.png`, `assets/screenshot-submodule.png`) wired into `icon`, `cover` and `screenshots` in `orca-plugin.json` and shown in the README.
- Added `showcase` and `showcase-submodule` check scenarios with sample data for rendering the panel screenshots.

## 0.3.0 — 2026-12-29

- Redesigned the sidebar panel in the style of Qoder CN's Git manager: repo header (branch badge with `*` when dirty, ahead/behind badges, path, icon buttons to open in Fork / changes view / refresh), commit box with a full-width green submit button, changes list, submodule cards and workspace list; removed the recent-commits "图形" section.
- Changes, submodules and workspaces sections are collapsible.
- Submodules can now be committed and have their message generated separately: each submodule row has AI / 提交 / Fork buttons, and the commit target selector has its own AI and Fork buttons (`fork-bridge.open` accepts an optional `submodule`).
- Added MIT `LICENSE`, and `author`, `repository`, `license` in `orca-plugin.json`.

## 0.2.0 — 2026-12-29

- Submodule display (`git submodule status` plus per-submodule status, short SHA, branch and badges) and separate commits for the main repo and each submodule (`git add -A` + `git commit`).
- AI-generated commit messages (Conventional Commits) from status, diff, untracked files and recent history; OpenAI-compatible API via settings or env, local `qoderclicn` CLI as fallback, implicit env keys last.
- Settings: `aiApiKey`, `aiBaseUrl`, `aiModel`, `forkCliPath`.

## 0.1.0 — 2026-12-29

- First release: status bar item showing branch, ahead/behind and change count for the focused workspace; commands to open the repo or changes view in Fork; sidebar panel listing local Git workspaces and changed files (click a file for its history in Fork).
