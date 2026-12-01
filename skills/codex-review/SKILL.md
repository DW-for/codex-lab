---
name: codex-review
description: Delegate an independent, read-only code or data-analysis double-check to Codex without leaking Antigravity's prior bias.
---

# codex-review — 独立只读复查

当用户要求让 Codex 对 Antigravity 刚完成的分析、实验脚本或数据处理逻辑进行复查时：

1. **防偏见隔离**：不要把 Antigravity 自己的主观判断或“我认为这里没问题”塞给 Codex；只提供**客观文件路径、研究目的、以及需要核验的具体问题**。插件会自动禁用跨会话记忆（`memories=false`），确保完全独立审查。
2. **强制只读调用**：调用 `codex_start`：
   - `mode: "review"`（系统强制 `-s read-only`，禁止修改任何本地文件）
   - `cwd`: 当前项目目录
   - **不要硬传 `effort`**：留空自动继承侧边栏设置的 `reviewEffort`（如 `max`）或 `config.toml` 默认强度
   - `prompt`: 明确要求 Codex 直接读取代码、日志与输出表格，按 **Critical / Major / Minor** 给出带 `file:line` 引用的核查意见。
3. 使用返回的 `wait_command`（`WaitMsBeforeAsync: 500`）挂起等待自动唤醒。
4. 收到报告后，保留 Codex 的原始发现与严重程度排序，并由 Antigravity 结合全局背景给出修复建议。
