---
name: codex-plot
description: Delegate publication-grade academic figure generation (matplotlib/seaborn/SVG/PDF/high-DPI PNG) to Codex from verified experiment outputs inside the authorized local workspace.
---

# codex-plot — 论文期刊级绘图

当论文写作阶段需要让 Codex 绘制图表时：

1. **大脑先定义视觉与数据规格**：Antigravity 明确写出每张图的：
   - **真实数据来源文件路径**（CSV/JSON/日志或 `EXPERIMENT_JOURNAL.md` 路径，严禁 Codex 编造数据）；
   - **图表类型与核心论点**（这张图要向审稿人证明什么结论）；
   - **期刊排版规格**：图幅宽高（单栏 ~3.5 in / 双栏 ~7.0 in）、字体（如 Arial/Helvetica/Times New Roman）、字号（7–9 pt 清晰可读）、色盲友好配色、分辨率（>=300/600 DPI）、输出格式（矢量 `PDF`/`SVG` + 预览 `PNG`）；
   - **输出目录**：必须在授权 `cwd` 内（如 `figures/`）。
2. 调用 `codex_start`：
   - `mode: "plot"`
   - `cwd`: 论文/项目授权目录
   - `add_dirs`: 若实验数据文件位于另一个本地目录，仅显式添加该目录（或在 prompt 中指明路径）
   - `prompt`: 包含上述完整规格，要求 Codex 写出可复现的独立绘图脚本并检查生成结果（无文字截断/遮挡、图例完整、数值与原表一致）。
3. 使用 `wait_command` 挂起等待完成后，由 Antigravity 核对生成文件（侧边栏会自动展示 `PNG/SVG` 预览与矢量 `PDF` 卡片并支持一键复制路径/LaTeX 代码，同时列出 `local_changes` 本地变动审计）；若需微调配色/排版，用 `codex_continue` 在原会话迭代。
