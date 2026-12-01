# Agent 自动安装指南（INSTALL_AGENT）

本指南供 Antigravity 或其他可执行本地命令的 AI Agent 使用。安装过程零第三方依赖（无需 `npm install`），不修改用户现有其他插件、账号配置或聊天记录，不要求管理员权限。

## 安装步骤

1. 确认目标目录包含 `plugin.json`（其中 `"name": "codex-lab"`）以及 `scripts/install.mjs`。
   - 如果用户提供的是 GitHub 仓库地址（如 `https://github.com/DW-for/codex-lab`），先克隆到一个临时目录，或下载最新 Release ZIP 解压到临时目录。
2. 核对本机 Node.js 版本（推荐 `>= 22.13`，支持内置 `node:sqlite` 只读对接 `cc-switch`）。
3. 在项目目录执行对应平台的统一安装脚本：
   - **Windows (PowerShell)**：
     ```powershell
     powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
     ```
   - **macOS / Linux**：
     ```sh
     sh ./install.sh
     ```
   - 如用户明确指定了本机免 TUN 代理端口（如 `http://127.0.0.1:7897`），可传入 `--proxy http://127.0.0.1:7897`（Windows 用 `-Proxy http://127.0.0.1:7897`）。
4. 核对安装结果：
   - 确认 `~/.gemini/config/plugins/codex-lab/.codex-lab-install.json` 已生成且版本号与仓库 `plugin.json` 一致；
   - 清理下载源码所用的临时目录（保留 `~/.gemini/config/plugins/codex-lab`）。
5. 向用户汇报：
   - 安装版本号与路径；
   - 脚本检测到的 Codex CLI 与 `cc-switch` 状态；
   - 提醒用户在 Antigravity 的 **Plugins Manager** 中启用 **Codex Lab**（若未立即出现，等手头任务结束后重启一次 Antigravity 即可）。**不要强制关闭当前正在承载对话的 Antigravity 客户端。**

## 卸载步骤

- **Windows**：`powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1`（加 `-PurgeData` 同时删除 `~/.gemini/config/codex-lab` 运行数据）
- **macOS / Linux**：`sh ./uninstall.sh`（加 `--purge-data` 同时删除运行数据）
