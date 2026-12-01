---
name: codex-experiment
description: Plan multi-hour experiments as the Brain (Antigravity) and delegate strict autonomous execution on rented remote servers or authorized local workspaces to Codex, with same-model provider failover, remote tmux anti-disconnect, automatic wakeup on completion/blockers, and skip-for-human continuation.
---

# codex-experiment — 长实验计划与托管执行

## 步骤 0：开跑前轻量预检（推荐）
- 首次在某个项目或远程服务器开跑多小时计划前，调用 `codex_health(workspace="<授权本地目录>")` 确认：
  - Codex CLI 与 Windows 沙箱服务状态；
  - 本机 `ssh`、`~/.ssh` 密钥与 `ssh_sandbox_acl` 状态（若提示 Windows `workspace-write` 沙箱可能拦截 `~/.ssh` 私钥读取，向用户说明后可对该远程步骤使用 `sandbox: "remote-ssh"`）；
  - 主账号 A 实时额度与供应商容灾路由（主账号 A 优先 → 低额度/高负载/限额自动同模型切 B）。

## 步骤 1：制定结构化实验计划（大脑）
1. 明确研究目标、实验拆分（`E1, E2, E3...`）、每个步骤的依赖关系（`depends_on`）、验收标准（`acceptance`）与**禁止 Codex 擅自改动的红线（`red_lines`）**。
2. 明确远程服务器信息（`remote_target`，如 SSH 命令与远程工作目录）以及本地唯一授权写入目录（`workspace`）。
3. 调用 `plan_create` 创建计划（自动同步 `EXPERIMENT_STATUS.md` 和侧边栏看板；历史轮次会自动保留不会被覆盖）。
4. 若执行中途发现异常需临时插入诊断步（如 `E2b`）或追加补充对照实验，直接调用 `plan_add_steps` 动态加步，无需重建计划。

## 步骤 2：派发给 Codex 自主执行（支持单步或多卡并行）
1. 调用 `plan_get(plan_id)` 获取当前 `next_runnable` 步骤。
2. 对可执行的步骤调用 `codex_start`（**每步独立新开会话，防止上下文膨胀**）：
   - `mode: "execute"`
   - `cwd`: 授权本地工作区路径
   - `remote_target`: 远程服务器连接与目录说明（插件会自动注入非交互 SSH 与具名 `tmux` 防断连契约，并实时提取 `tmux` 会话名）
   - `plan_id` & `step_id`: 关联步骤（状态、指标、`tmux` 会话、Token、产物与 `EXPERIMENT_JOURNAL.md` 会自动同步）
   - `prompt`: 清晰给出该步的精确执行命令/脚本规范、验收标准、数据/日志回传位置和红线。
   - **多卡并行规范**：若远程服务器有多张 GPU 且 `next_runnable` 有多个无依赖步骤，可并行启动多个 `codex_start`，但必须在每个 `prompt` 中**显式分配互不冲突的 `CUDA_VISIBLE_DEVICES` 与独立 `tmux` 会话名**，然后用单条命令 `node ".../wait-job.mjs" <job1> <job2> --timeout 21600 --stale-warn 30m` 同时挂起等待。
   - 不要硬传模型覆盖或 `effort` 覆盖；留空即继承用户在设置与 `config.toml` 中配置的模型和推理强度。
3. 拿到返回的 `wait_command` 后，用 `run_command`（`WaitMsBeforeAsync: 500`，`NotificationTimeoutSeconds: 1800`）挂起等待，然后停止调用其他工具等待自动唤醒。
   - **远程长训练省额释放（`exit 7` / `DETACHED`）**：
     - Codex 启动远程 `tmux` 并完成 1–2 分钟首轮健康校验后，会返回 `TMUX_SESSION`、`REMOTE_LOG`、`REMOTE_EXIT_FILE`、`ESTIMATED_MIN`、`CHECK_AFTER_MIN` 并主动释放自身会话（**避免 Codex 挂机盯屏狂烧额度**）。
     - Antigravity 收到 `exit 7` 后：**①** 若计划里还有其他无依赖步骤可并行先派发；**②** 调用 `schedule(DurationSeconds = CHECK_AFTER_MIN * 60, Prompt = ...)` 在提示中写明 `plan_id / step_id / remote_target / tmux_session / remote_log / remote_exit_file / cwd`，然后结束本轮零消耗休眠。
     - **定时唤醒后的零额度巡检**：Antigravity 直接跑一条 3 秒只读 `ssh` 命令检查 `tmux has-session`、`tail -n 20 <REMOTE_LOG>`、`cat <REMOTE_EXIT_FILE>` 与 `nvidia-smi`：
       - 仍在健康训练 → 根据当前 epoch/step 速率重估剩余时间，调用 `plan_update_step(status="monitoring", next_check_at=..., estimated_min=...)` 刷新侧边栏倒计时，继续 `schedule` 休眠（**全程 0 Codex 额度**）；
       - 报错/OOM/NaN 崩溃 → 立刻派发 `codex_start` 修复或进入步骤 3 分级决策；
       - 已正常跑完（`tmux` 退出且退出码为 0）→ 派发一次简短的 `codex_start` 验收完整产物并回传结果，完成后更新步骤为 `done` 写入 `EXPERIMENT_JOURNAL.md` 并推进下一步。
   - 若超时通知（`exit 2`）或静默看门狗告警（`exit 6`）到达，表示 Codex 仍在后台安全运行：调用 `codex_log` 查看尾日志与 `remote_sessions`；若确认远程训练正常推进则继续 `wait_command`，若确认 SSH/GPU 卡死再介入处理。
   - **断电/重启后原地续管**：若先前任务因本地重启/断网异常中断，先检查原任务或计划步骤里记录的 `remote_sessions`（`tmux` 会话名），指示 Codex 先 `tmux has-session` / 查日志接管未完成训练，绝不盲目重训浪费算力。

## 步骤 3：遇阻分级决策与跳过继续
当 `wait-job.mjs` 以 `exit 5`（`BLOCKED`）或 `exit 3`（`failed`）唤醒时：
1. 仔细阅读 Codex 的阻塞报告、容灾切换记录与尾日志（必要时调用 `codex_log`）。
2. **判断能否由大脑决策**：
   - **能决策**（例如远程缺包、脚本路径小 bug、显存 OOM 可按既定梯度累积等效替代、SSH 沙箱被拒改用 `remote-ssh`）：调用 `codex_continue(job_id, prompt=<明确修复指令>)` 或 `codex_handoff` 继续执行并重新挂起等待。
   - **不能决策**（例如核心假设不成立、实验结果严重异常需改模型结构、关键超参/数据集取舍、远程服务器宕机/欠费）：
     1. 调用 `plan_update_step(plan_id, step_id, status="skipped_human", human_question=..., human_options=[...])`；
     2. 调用 `plan_get(plan_id)` 查看其他不依赖该步的 `next_runnable` 步骤；
     3. **立刻继续派发后续无依赖实验**，直到所有可执行步骤跑完。

## 步骤 4：全轮汇总与跨轮台账沉淀
当 `next_runnable` 为空时：
1. 读取所有已完成步骤的指标、本地改动清单（`local_changes`）、日志与自动追加生成的 `EXPERIMENT_JOURNAL.md` 进行深度分析；
2. 向用户呈现：**① 本轮实验结论汇总表；② 跳过待拍板清单（对应 `DECISIONS_NEEDED.md`）；③ 基于本轮结果的下一轮实验建议**。
