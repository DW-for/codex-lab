---
name: codex-paper-review
description: Delegate an independent, adversarial blind peer review of a completed manuscript against its real experiment logs, tables, figures, and codebase using read-only Codex mode.
---

# codex-paper-review — 论文独立盲审

当论文初稿或修改稿完成后，让 Codex 进行独立严格审查：

1. **严禁灌输作者辩护词**：不要替论文辩护，只提供论文文件（`.tex` / `.md` / `.docx` 导出文本）、图表路径、跨轮实验台账（`EXPERIMENT_JOURNAL.md` 若存在）和原始实验数据/代码目录。插件会自动关闭跨会话记忆（`memories=false`），保证完全无偏见盲审。
2. 调用 `codex_start`：
   - `mode: "paper_review"`（系统强制 `read-only`）
   - `cwd`: 论文所在项目目录
   - **不要硬传 `effort`**：留空自动继承侧边栏设置的 `reviewEffort`（如 `max`）或 `config.toml` 默认强度
   - `prompt`: 要求 Codex 扮演顶刊/顶会严苛审稿人，从以下 5 个维度独立审查：
     1. **声称 vs 证据一致性**：正文中的每个数字、提升幅度、显著性声明是否与 `EXPERIMENT_JOURNAL.md`、原始实验日志/表格/图表完全一致；
     2. **方法论与实验严谨性**：消融实验是否完整、基线对比是否公平、是否存在数据泄漏或指标口径偏差；
     3. **图表质量与自洽性**：图注、坐标轴、单位与正文引用是否一一对应；
     4. **逻辑与写作漏洞**：过度宣传（overclaiming）、缺失局限性讨论、符号定义前后不一致；
     5. **可落地修改清单**：按 **Reject-level (Major) / Minor / Editorial** 给出具体修改建议与定位。
3. 使用 `wait_command` 等待返回，完整呈现 Codex 审稿意见并由 Antigravity 逐条协助制定修改方案。
