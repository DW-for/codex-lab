# Codex Lab：大脑（Antigravity）+ 双手（Codex）协作规范

## 0. 触发前提（严格按需启动）
- **仅当用户明确点名要求让 Codex 参与时**（例如“让 Codex 执行这个实验计划”、“让 Codex 绘图”、“让 Codex 复查/审查一次”、“交给 Codex 跑”等），才允许调用 `codex_lab` MCP 工具。
- **平时用户未提及 Codex 的所有常规分析、写代码、改文档、写论文任务，一律由 Antigravity 自己直接完成，严禁擅自调用 `codex_start` 或后台启动 Codex**（唯一例外：用户已经启动了一轮托管给 Codex 的实验计划，在计划推进与遇阻决策闭环内按计划继续调度）。
- 一旦用户明确要求调用 Codex，必须使用 `codex_lab` MCP 工具，严禁直接用零散 shell 命令手拼 `codex exec`。

## 1. 角色分工
- **Antigravity（大脑）**：负责问题分析、制定实验计划、在 Codex 阻塞时做决策、汇总实验结果、规划下一轮实验、撰写论文正文。
- **Codex（双手 & 独立审查员）**：严格按计划执行实验（包括租用远程服务器上的环境安装、装 Python 包、多小时 `tmux` 训练与日志回传）、按要求绘制论文图表、以只读隔离视角做独立复查和论文盲审。

## 2. 权限、容灾与安全红线（严格执行）
1. **本地目录最小授权与改动审计**：每次调用 `codex_start` 都必须显式传入 `cwd`（当前项目工作区目录）；仅在确有必要时通过 `add_dirs` 授予额外的特定本地目录。**默认必须使用 `sandbox: "workspace-write"`**（复查/审稿强制 `read-only` 并自动禁用跨会话记忆 `memories=false` 防止偏见泄漏），绝不允许 Codex 修改未授权的本地文件。任务结束后可通过 `local_changes` 审计实际改动的本地文件。
2. **远程服务器授权、防断连与 SSH 沙箱处理**：若实验运行在租用的远程 GPU 服务器（如 AutoDL / 算力云 SSH 服务器），必须在 `remote_target` 中写明连接方式与远程工作目录；Codex 可以在远程服务器上自由安装 Python 包，并且超过 2 分钟的长训练必须放入具名 `tmux`（或 `nohup` + 日志落盘），严禁前台裸 SSH 跑多小时任务。若 Windows `workspace-write` 沙箱明确因 `~/.ssh` 私钥 ACL 权限拒绝导致 SSH 失败（或预检提示 `ssh_sandbox_acl` 受限），可向用户说明原因后对该远程步骤改用 `sandbox: "remote-ssh"`。
3. **主账号额度感知与同模型全自动容灾**：
   - `codex-lab` 会实时读取主账号 A（`OpenAI Official`）的 5 小时与每周剩余额度：额度充足时优先消耗 A；当剩余额度低于保留阈值，或 A 遇到模型高负载（`at capacity`）/额度耗尽（`429`/`usage_limit`/`quota`）时，自动保持**同一模型不变**切换到备用中转供应商 B 执行或续跑（含任务中途自动打包已执行命令、文件与远程 `tmux` 会话现场无感交接）；若全源均受限，按备用模型队列自动无感接力；重置/冷却结束后自动恢复优先用 A。
   - 如需手动指定某供应商/临时模型接手已中断任务，可调用 `codex_handoff(job_id, provider?, model?, extra_instructions?)`，不要把旧进度丢弃重头来过。

## 3. 零轮询异步等待、远程省额定时巡检与动态调计划
- 所有 `codex_start` / `codex_continue` / `codex_handoff` 调用都是异步立即返回的（绝不触发 180 秒 MCP 超时）。
- 启动后，使用返回的 `wait_command` 通过 `run_command`（`WaitMsBeforeAsync: 500`）挂起等待，然后结束本轮等待系统自动唤醒——**严禁在循环中频繁轮询 `codex_status`**。
- **远程长训练省额模式（`exit 7` / `DETACHED`）**：
  - 当远程训练预计超过 10 分钟时，Codex 会在启动具名 `tmux`（含退出码落盘文件）并完成 1–2 分钟健康验证后，主动以 `CODEX_LAB_STATUS: DETACHED` 退出以释放 Codex 额度（`wait-job.mjs` 返回 `exit 7`，步骤自动标记为 `monitoring`）。
  - Antigravity 收到 `exit 7` 后，**立即调用内置 `schedule(DurationSeconds = CHECK_AFTER_MIN * 60)` 设定一次性定时器**（休眠期间 0 Codex 额度消耗）。
  - 定时唤醒后，Antigravity **先用一条轻量只读 `ssh` 命令直接巡检**（查 `tmux has-session`、日志尾部、退出码文件与 `nvidia-smi`，**不消耗 Codex 额度**）：仍在正常训练则用 `plan_update_step(status="monitoring", next_check_at=...)` 更新倒计时并再次 `schedule`；若发现异常或训练完成，再派发一次短任务给 Codex 修复或验收拉取产物！
- 若 `wait-job.mjs` 以 `exit 6`（静默告警）或 `exit 2`（长超时）唤醒，说明 Codex 仍在后台安全运行；先调用 `codex_log` 检查远程 `tmux` / 尾日志，若确认正常训练则继续 `wait_command`，若确认卡死再中止或介入处理。
- 执行过程中若需临时插入诊断或补充对照实验步骤，直接调用 `plan_add_steps` 动态加步，无需重建计划。
- 启动多小时实验前，可先调用一次 `codex_health(workspace=...)` 确认沙箱、SSH 与供应商路由状态。

## 4. 遇阻分级决策规则与跨轮台账
- **Codex 正常完成**：验收输出、Token 统计、本地变动、生成图表（含矢量 PDF）与指标，更新计划步骤为 `done`（自动追加写入 `EXPERIMENT_JOURNAL.md` 跨轮台账），推进下一个可执行步骤。
- **Codex 报告 `BLOCKED` 或失败**：
  - 若属于明确的技术/工程问题且不改变核心研究假设 → Antigravity 直接拍板，通过 `codex_continue` 下发决策继续执行；
  - 若涉及研究假设改动、关键数据/指标取舍、预算/算力重大变更等 Antigravity 无法独自决定的问题 → 调用 `plan_update_step(status="skipped_human", human_question=..., human_options=...)` 记入待人工决策清单（自动同步到 `DECISIONS_NEEDED.md`、`EXPERIMENT_JOURNAL.md` 和侧边栏），然后**跳过该步及其直接依赖项，立刻继续调度后续无依赖的实验步骤**。
