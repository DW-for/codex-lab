<div align="center">
  <img src="assets/logo.svg" width="76" height="76" alt="Codex Lab Logo" />
  <h1>Codex Lab</h1>
  <p><strong>Antigravity（大脑）+ Codex（双手）科研实验托管与论文协作插件</strong></p>
  <p>严格按需触发 · 主账号额度感知与同模型秒级容灾 · 远程长训练发射即释放（省额定时巡检） · 跨轮实验台账 · 矢量 PDF 预览 · GitHub 一键更新</p>
</div>

---

## 核心设计理念

在科研与论文工作流中，让两个模型各司其职：

- **Antigravity（大脑）**：负责日常分析、写代码、制定多小时实验计划、在 Codex 遇到阻塞时拍板、汇总跨轮实验结果、撰写论文正文。
- **Codex（双手 & 独立审查员）**：**严格按需启动**（只有你明确点名让 Codex 干活时才启动，平时完全静默）。负责在租用的远程 GPU 服务器上装包并执行长时训练、按规格生成期刊级图表、以只读隔离视角做代码复查与论文盲审。

---

## 核心特性

- **严格按需触发**：未点名 Codex 时绝不后台启动，不干扰任何日常对话。
- **主账号额度监测 + 同模型秒级全自动容灾**（可选只读对接 `cc-switch`）：
  - 实时读取官方主账号 A 的 5 小时与每周剩余额度；额度充足时优先消耗 A，低于保留阈值自动直走备用中转站 B。
  - 运行中遇到 `Selected model is at capacity` / `429` / `usage_limit` 时秒级中止卡死重试，**锁定同一模型不变**无感切换备用源；中途中断自动打包已执行命令、文件与远程 `tmux` 进度交接续跑。
  - 若所有供应商对原模型均受限，按备用模型队列自动无感接力续跑（不改默认配置）。
  - 通过隔离 `CODEX_HOME` 执行备用源，**永不修改**你的 `~/.codex` 和 `cc-switch.db`。
- **远程长训练省额模式（发射即释放 + 零额度定时巡检）**：
  - 预计超过 10 分钟的远程 GPU 训练，Codex 启动具名 `tmux`（含退出码落盘文件）并完成 1–2 分钟首轮健康验证后，主动以 `CODEX_LAB_STATUS: DETACHED`（`exit 7`）释放自身会话，不再挂机轮询狂烧 Codex 额度。
  - Antigravity 立即调用内置 `schedule` 定时器休眠，到期后用一条轻量只读 SSH 命令零 Codex 额度巡检训练进度与 GPU 状态；仍在健康训练则自动重估剩余时间继续定时休眠，仅在报错或训练完成后再唤醒 Codex 修复或验收拉取产物（预计可省 85%–95% 额度）。
- **GitHub 自动检查与一键更新**：
  - 侧边栏自动检测 `DW-for/codex-lab` 新版本并弹出顶部提示横幅，点击 **「一键更新」** 即可自动拉取覆盖最新插件代码，完整保留你本机的 `config.json` 与历史实验记录。
- **多小时远程 GPU 实验托管 + 防假死看门狗**：
  - 强制非交互 SSH 与具名 `tmux` 防断连，实时捕获 `tmux` 会话名并支持侧边栏一键复制 `attach`（本地重启/断网后仍可原地续管）。
  - 内置零轮询后台等待器（`wait-job.mjs`）与静默假死告警（超时无新活动以 `exit 6` 唤醒大脑核查，不盲杀进程）。
  - 遇阻分级决策：工程小问题大脑直接拍板继续；核心假设/数据取舍问题记入 `DECISIONS_NEEDED.md`，自动跳过该步及其依赖、**立刻继续跑其他无依赖实验**。
  - 支持执行中途通过 `plan_add_steps` 动态插步（如插入诊断步或补充消融）与多卡并行。
- **跨轮实验总台账 + 本地安全边界审计**：
  - 本地默认 `-s workspace-write` 硬拦截系统目录/敏感配置目录，仅允许改动授权工作区；任务后自动输出 `local_changes` 本地文件变动审计。
  - `EXPERIMENT_STATUS.md` 自动保留同工作区历史轮次不被覆盖；`DECISIONS_NEEDED.md` 全部解决后自动标为完成；只追加不覆盖的 `EXPERIMENT_JOURNAL.md` 沉淀每轮真实指标，直接衔接写论文与盲审。
- **论文绘图预览 & 无偏见独立盲审**：
  - 自动发现并展示 `PNG / SVG / JPG / WEBP` 缩略图（点击放大）与期刊矢量 **`PDF`** 卡片，一键复制路径与 LaTeX `\includegraphics` 代码。
  - `review` / `paper_review` 强制 `-s read-only` 并禁用跨会话记忆（`memories=false`），确保完全独立无偏见审查。
- **内置侧边栏实时监控面板（Codex Lab）**：
  - 实时展示供应商路由与主账号额度条、实验计划进度条、最新在前且支持「仅看汇报」过滤的实时活动流、Token 与缓存命中率、图表预览、断点续跑与一键环境预检（含 Windows 沙箱 / SSH ACL / 免 TUN 代理端口检测）。

---

## 环境要求

- **Antigravity 2.0+**
- **Node.js `>= 22.13`**（使用内置 `node:sqlite` 只读对接 `cc-switch`，零 `npm install` 依赖）
- 本机已安装 **OpenAI Codex CLI** 或微软商店版 **Codex Desktop**（插件会自动发现 `codex` / `codex.exe`）
- *(可选)* `cc-switch`（用于配置多个备用中转站实现 A → B 同模型自动容灾）

---

## 安装与卸载

### 方式一：发给 Antigravity 一键自动安装（推荐）

直接复制下面这段话发给你的 Antigravity：

> 请帮我安装 Codex Lab 插件：https://github.com/DW-for/codex-lab 。先阅读仓库里的 README.md 和 docs/INSTALL_AGENT.md，克隆到本地临时目录后运行项目自带的安装脚本（install.ps1 或 install.sh），保留我现有的其他插件、账号配置和聊天记录，不要强制关闭当前客户端。安装完成后告诉我检测到的 Codex CLI 状态，并提醒我去插件管理启用 Codex Lab。

### 方式二：命令行手动安装

```powershell
# Windows (PowerShell)
git clone https://github.com/DW-for/codex-lab.git
cd codex-lab
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

```bash
# macOS / Linux
git clone https://github.com/DW-for/codex-lab.git
cd codex-lab
sh ./install.sh
```

> 如需配合本机免 TUN 代理（如 Clash Verge 混合端口 `127.0.0.1:7897`），可在安装后打开侧边栏「设置与容灾 → 🌐 免 TUN 独立代理」填写代理地址（默认仅对官方主账号 A 走代理，中转站与 SSH 自动直连），或安装时传入 `-Proxy http://127.0.0.1:7897`。

### 启用插件

1. 打开 Antigravity → **Plugins Manager** → 启用 **Codex Lab**（若列表未立即显示，重启一次 Antigravity 即可）。
2. 打开侧边栏的 **Codex Lab** 监控面板，在「设置与容灾」页点击 **「运行预检」** 确认 Codex CLI、沙箱与 SSH 状态。

### 卸载

```powershell
# Windows（默认保留你的历史实验记录；加 -PurgeData 可一并清理数据目录）
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1
```

```bash
# macOS / Linux
sh ./uninstall.sh
```

---

## 日常怎么用？

平时一切常规工作照常让 Antigravity 自己完成（Codex 不会启动）。需要 Codex 出手时，直接明确点名即可：

- **跑多小时远程实验**：`帮我制定本轮实验计划，并在远程服务器 ssh -p 12345 root@xxx（目录 /root/exp1）上让 Codex 执行`
- **代码/数据独立复查**：`让 Codex 以只读模式独立复查一下我刚写的训练与评估脚本有没有数据泄漏或指标 bug`
- **论文期刊绘图**：`根据 EXPERIMENT_JOURNAL.md 和结果 CSV 给出规格，让 Codex 绘制期刊双栏矢量 PDF + PNG 图`
- **论文独立盲审**：`论文初稿写完了，让 Codex 对照实验台账和原始日志做一次严格盲审`

---

## 安全与隐私说明

- 插件源码与运行数据完全分离：插件位于 `~/.gemini/config/plugins/codex-lab`，个人配置与日志仅保存在本机 `~/.gemini/config/codex-lab`。
- 以只读方式读取 `~/.cc-switch/cc-switch.db`，绝不修改数据库，绝不在日志或界面中打印 API Key。
- 复查与论文盲审强制只读沙箱且关闭跨会话记忆。

## License

[MIT](./LICENSE)
