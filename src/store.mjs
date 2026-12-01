import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const PLUGIN_NAME = 'codex-lab';
export const PLUGIN_VERSION = '1.4.0';

export function getDataRoot() {
  if (process.env.CODEX_LAB_DATA_DIR) {
    return path.resolve(process.env.CODEX_LAB_DATA_DIR);
  }
  return path.join(os.homedir(), '.gemini', 'config', 'codex-lab');
}

export function getJobsDir() {
  return path.join(getDataRoot(), 'jobs');
}

export function getPlansDir() {
  return path.join(getDataRoot(), 'plans');
}

export function getConfigPath() {
  return path.join(getDataRoot(), 'config.json');
}

export function ensureDataDirs() {
  for (const dir of [getDataRoot(), getJobsDir(), getPlansDir()]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Windows fallback if another reader briefly locks destination
    fs.copyFileSync(tmpPath, filePath);
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
  }
}

export function safeReadJson(filePath, fallback = null) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function loadConfig() {
  ensureDataDirs();
  const cfgPath = getConfigPath();
  const defaults = {
    codexBin: '',
    defaultModel: '',
    defaultEffort: 'inherit',
    reviewEffort: 'inherit',
    disableDesktopMcps: true,
    defaultSandbox: 'workspace-write',
    networkAccessInSandbox: true,
    failoverEnabled: true,
    midTaskFailoverEnabled: true,
    primaryProviderId: 'active',
    fallbackProviderIds: null,
    capacityCooldownMin: 3,
    quotaCooldownMin: 60,
    quotaReservePrimaryPct: 10,
    quotaReserveWeeklyPct: 5,
    autoFallbackModelOnExhausted: true,
    fallbackModel: 'gpt-6.2-astra',
    fallbackModels: ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-sol'],
    staleWarnMin: 30,
    enableLocalChangeAudit: true,
    proxyUrl: '',
    proxyBypass: 'localhost,127.0.0.1,::1',
    proxyOnlyForOfficial: true,
    proxyForceHttp1: false,
    updateRepo: 'DW-for/codex-lab',
    autoCheckUpdates: true,
    detachLongRemoteRuns: true,
    detachThresholdMin: 10,
  };
  const saved = safeReadJson(cfgPath, null);
  if (!saved) {
    atomicWriteJson(cfgPath, defaults);
    return defaults;
  }
  return { ...defaults, ...saved };
}

export function saveConfig(patch) {
  const next = { ...loadConfig(), ...patch };
  atomicWriteJson(getConfigPath(), next);
  return next;
}

export function canonicalizePath(inputPath) {
  if (!inputPath || typeof inputPath !== 'string') return '';
  let p = inputPath.trim();
  if (p.startsWith('file:///')) {
    try {
      const u = new URL(p);
      p = decodeURIComponent(u.pathname);
      if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(p)) {
        p = p.slice(1);
      }
    } catch { /* keep as-is */ }
  }
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function normalizeComparePath(p) {
  const c = canonicalizePath(p);
  return process.platform === 'win32' ? c.toLowerCase().replace(/[\\/]+$/, '') : c.replace(/\/+$/, '');
}

function getForbiddenRoots() {
  const home = normalizeComparePath(os.homedir());
  const list = [
    home,
    normalizeComparePath(path.join(home, '.gemini', 'config')),
    normalizeComparePath(path.join(home, '.gemini', 'antigravity', 'brain')),
    normalizeComparePath(path.join(home, '.codex')),
    normalizeComparePath(path.join(home, '.ssh')),
  ];
  if (process.platform === 'win32') {
    list.push(
      'c:\\windows',
      'c:\\program files',
      'c:\\program files (x86)',
      'c:\\programdata'
    );
  } else {
    list.push('/', '/etc', '/usr', '/bin', '/sbin', '/var', '/System');
  }
  return list;
}

export function validateAuthorizedDir(dirPath, label = 'cwd') {
  if (!dirPath || typeof dirPath !== 'string' || !dirPath.trim()) {
    throw new Error(`${label} is required and must be an existing local directory explicitly authorized by Antigravity.`);
  }
  const canon = canonicalizePath(dirPath);
  if (!fs.existsSync(canon)) {
    throw new Error(`${label} does not exist: ${canon}`);
  }
  const stat = fs.statSync(canon);
  if (!stat.isDirectory()) {
    throw new Error(`${label} must be a directory, got file: ${canon}`);
  }

  const norm = normalizeComparePath(canon);
  // Reject drive roots like C: or /
  if (process.platform === 'win32' && /^[a-z]:$/i.test(norm)) {
    throw new Error(`Security policy: ${label} cannot be a drive root (${canon}). Specify a project folder.`);
  }
  if (norm === '' || norm === '/') {
    throw new Error(`Security policy: ${label} cannot be filesystem root.`);
  }

  const forbidden = getForbiddenRoots();
  for (const bad of forbidden) {
    if (norm === bad) {
      throw new Error(`Security policy: ${label} cannot be protected directory (${canon}). Grant a specific project subfolder instead.`);
    }
    // Block anything inside .gemini / .codex / .ssh / Windows
    if (
      bad !== normalizeComparePath(os.homedir()) &&
      (norm.startsWith(bad + path.sep) || norm.startsWith(bad + '/'))
    ) {
      throw new Error(`Security policy: ${label} cannot reside inside protected directory (${bad}).`);
    }
  }

  return canon;
}

export function resolveCodexBinary() {
  const cfg = loadConfig();
  const candidates = [];

  if (process.env.CODEX_BIN) candidates.push(process.env.CODEX_BIN);
  if (cfg.codexBin) candidates.push(cfg.codexBin);

  // Check PATH
  try {
    const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(cmd, ['codex'], { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (out) {
      for (const line of out.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed && fs.existsSync(trimmed)) candidates.push(trimmed);
      }
    }
  } catch { /* not on PATH */ }

  // Windows Microsoft Store / Codex Desktop App bundled CLI (auto-tracks hash updates)
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const codexBinRoot = path.join(localAppData, 'OpenAI', 'Codex', 'bin');
    try {
      if (fs.existsSync(codexBinRoot)) {
        const subdirs = fs.readdirSync(codexBinRoot, { withFileTypes: true })
          .filter(d => d.isDirectory())
          .map(d => {
            const exe = path.join(codexBinRoot, d.name, 'codex.exe');
            if (!fs.existsSync(exe)) return null;
            return { exe, mtime: fs.statSync(exe).mtimeMs };
          })
          .filter(Boolean)
          .sort((a, b) => b.mtime - a.mtime);
        for (const item of subdirs) candidates.push(item.exe);
      }
    } catch { /* ignore */ }

    const winApps = 'C:\\Program Files\\WindowsApps';
    try {
      if (fs.existsSync(winApps)) {
        const dirs = fs.readdirSync(winApps)
          .filter(name => name.startsWith('OpenAI.Codex_'))
          .sort()
          .reverse();
        for (const d of dirs) {
          const exe = path.join(winApps, d, 'app', 'resources', 'codex.exe');
          if (fs.existsSync(exe)) candidates.push(exe);
        }
      }
    } catch { /* ignore */ }
  }

  for (const bin of candidates) {
    try {
      if (bin && fs.existsSync(bin)) {
        return canonicalizePath(bin);
      }
    } catch { /* continue */ }
  }
  return null;
}

export function probeCodexVersion(binPath) {
  if (!binPath) return null;
  try {
    return execFileSync(binPath, ['--version'], {
      encoding: 'utf8',
      timeout: 6000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return null;
  }
}

// --- Job Storage ---

export function generateId(prefix) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${String(now.getFullYear()).slice(-2)}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${prefix}-${stamp}-${crypto.randomBytes(2).toString('hex')}`;
}

export function getJobMetaPath(jobId) {
  return path.join(getJobsDir(), `${jobId}.json`);
}

export function getJobEventsPath(jobId) {
  return path.join(getJobsDir(), `${jobId}.events.jsonl`);
}

export function getJobRawLogPath(jobId) {
  return path.join(getJobsDir(), `${jobId}.raw.log`);
}

export function saveJob(job) {
  ensureDataDirs();
  job.updated_at = new Date().toISOString();
  atomicWriteJson(getJobMetaPath(job.job_id), job);
  return job;
}

export function readJob(jobId) {
  return safeReadJson(getJobMetaPath(jobId), null);
}

export function appendJobEvent(jobId, event) {
  ensureDataDirs();
  const line = JSON.stringify({ ts: new Date().toISOString(), ...event }) + '\n';
  fs.appendFileSync(getJobEventsPath(jobId), line, 'utf8');
}

export function readJobEvents(jobId, tailLines = 80) {
  const filePath = getJobEventsPath(jobId);
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const slice = tailLines > 0 ? lines.slice(-tailLines) : lines;
    return slice.map(line => {
      try { return JSON.parse(line); } catch { return { ts: '', kind: 'raw', text: line }; }
    });
  } catch {
    return [];
  }
}

export function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

export function listJobs({ workspace = null, planId = null, limit = 50 } = {}) {
  ensureDataDirs();
  const dir = getJobsDir();
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
  const normWs = workspace ? normalizeComparePath(workspace) : null;

  const jobs = [];
  for (const f of files) {
    const job = safeReadJson(path.join(dir, f), null);
    if (!job || !job.job_id) continue;
    // Detect orphaned running jobs whose owner MCP process died
    if (job.status === 'running' && job.owner_pid && !isPidAlive(job.owner_pid)) {
      job.status = 'failed';
      job.finished_at = job.finished_at || new Date().toISOString();
      job.error = job.error || 'Host MCP process exited before job finished.';
      saveJob(job);
    }
    if (normWs && normalizeComparePath(job.cwd) !== normWs) continue;
    if (planId && job.plan_id !== planId) continue;
    jobs.push(job);
  }

  jobs.sort((a, b) => (b.started_at || '').localeCompare(a.started_at || ''));
  return limit > 0 ? jobs.slice(0, limit) : jobs;
}

// --- Plan Storage ---

export function getPlanPath(planId) {
  return path.join(getPlansDir(), `${planId}.json`);
}

export function savePlan(plan) {
  ensureDataDirs();
  plan.updated_at = new Date().toISOString();
  atomicWriteJson(getPlanPath(plan.plan_id), plan);
  syncWorkspacePlanFiles(plan);
  return plan;
}

export function readPlan(planId) {
  return safeReadJson(getPlanPath(planId), null);
}

export function listPlans({ workspace = null, limit = 30 } = {}) {
  ensureDataDirs();
  const dir = getPlansDir();
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
  const normWs = workspace ? normalizeComparePath(workspace) : null;

  const plans = [];
  for (const f of files) {
    const plan = safeReadJson(path.join(dir, f), null);
    if (!plan || !plan.plan_id) continue;
    if (normWs && normalizeComparePath(plan.workspace) !== normWs) continue;
    plans.push(plan);
  }
  plans.sort((a, b) => (b.updated_at || b.created_at || '').localeCompare(a.updated_at || a.created_at || ''));
  return limit > 0 ? plans.slice(0, limit) : plans;
}

export function computePlanSummary(plan) {
  const counts = {
    total: 0,
    pending: 0,
    running: 0,
    monitoring: 0,
    done: 0,
    blocked: 0,
    skipped_human: 0,
    failed: 0,
  };
  const stepMap = new Map();
  for (const step of plan.steps || []) {
    counts.total += 1;
    const st = step.status || 'pending';
    if (Object.prototype.hasOwnProperty.call(counts, st)) counts[st] += 1;
    stepMap.set(step.id, step);
  }

  const nextRunnable = [];
  const blockedByDep = [];
  const pendingHumanDecisions = [];

  for (const step of plan.steps || []) {
    if (step.status === 'skipped_human') {
      pendingHumanDecisions.push({
        plan_id: plan.plan_id,
        plan_title: plan.title,
        workspace: plan.workspace,
        step_id: step.id,
        step_title: step.title,
        question: step.human_question || step.decision_note || '需要人工决策',
        options: step.human_options || [],
        job_id: step.job_id || null,
        updated_at: step.updated_at || plan.updated_at,
      });
    }
    if (step.status !== 'pending') continue;
    const deps = Array.isArray(step.depends_on) ? step.depends_on : [];
    const failedDeps = deps.filter(d => {
      const ds = stepMap.get(d);
      return ds && (ds.status === 'skipped_human' || ds.status === 'failed');
    });
    const unfinishedDeps = deps.filter(d => {
      const ds = stepMap.get(d);
      return ds && ds.status !== 'done';
    });
    if (failedDeps.length > 0) {
      blockedByDep.push({ step_id: step.id, title: step.title, waiting_on: failedDeps });
    } else if (unfinishedDeps.length === 0) {
      nextRunnable.push({ step_id: step.id, title: step.title });
    }
  }

  return { counts, nextRunnable, blockedByDep, pendingHumanDecisions };
}

export function appendExperimentJournal(plan, step, { job = null, eventNote = '' } = {}) {
  if (!plan || !step || !plan.write_workspace_docs || !plan.workspace) return;
  try {
    if (!fs.existsSync(plan.workspace)) return;
    const journalPath = path.join(plan.workspace, 'EXPERIMENT_JOURNAL.md');
    const entryKey = `${plan.plan_id}|${step.id}|${step.status}|${step.job_id || ''}|${step.updated_at || ''}`;
    const marker = `<!-- codex-lab-entry: ${entryKey} -->`;

    let existing = '';
    if (fs.existsSync(journalPath)) {
      existing = fs.readFileSync(journalPath, 'utf8');
      if (existing.includes(marker)) return;
    } else {
      const header = [
        '# 跨轮科研实验总台账（EXPERIMENT_JOURNAL）',
        '',
        '> 由 Codex Lab 自动追加维护（只追加不覆盖）。记录每轮实验的步骤、真实指标、远程 tmux/日志路径、产物文件与人工决策结论，供跨轮分析、论文撰写取数与独立盲审溯源使用。',
        '',
      ].join('\n');
      fs.writeFileSync(journalPath, header, 'utf8');
    }

    const ts = step.updated_at || new Date().toISOString();
    const statusLabel = {
      done: '✅ DONE',
      skipped_human: '⏭️ SKIPPED_HUMAN (待人工拍板)',
      failed: '❌ FAILED',
      blocked: '🚧 BLOCKED',
      pending: '⬜ REOPENED',
    }[step.status] || String(step.status || '').toUpperCase();

    const lines = [
      marker,
      `## [${ts.slice(0, 19).replace('T', ' ')}] ${plan.title} · \`${step.id}\` ${step.title}`,
      `- **状态**：${statusLabel}`,
      `- **计划 ID**：\`${plan.plan_id}\`${step.job_id ? ` | **任务 ID**：\`${step.job_id}\`` : ''}`,
    ];
    if (job) {
      lines.push(`- **执行环境**：供应商 \`${job.provider_name || '-'}\` | 模型 \`${job.model || '-'}\` | effort=\`${job.effort || '-'}\` | 耗时 ${job.duration_sec || 0}s | 命令 ${job.command_count || 0}`);
    }
    if (plan.remote_target) {
      lines.push(`- **远程服务器**：${plan.remote_target}`);
    }
    const remoteSessions = Array.isArray(step.remote_sessions) && step.remote_sessions.length
      ? step.remote_sessions
      : (Array.isArray(job?.remote_sessions) ? job.remote_sessions : []);
    if (remoteSessions.length) {
      const sessStr = remoteSessions.map(s => `\`${s.session}\`${s.log ? ` (log: \`${s.log}\`)` : ''}`).join(', ');
      lines.push(`- **远程 tmux / 日志**：${sessStr}`);
    }
    if (step.metrics) {
      lines.push(`- **核心指标与结果**：${String(step.metrics).replace(/\r?\n/g, ' ')}`);
    }
    if (step.decision_note) {
      lines.push(`- **决策/备注**：${String(step.decision_note).replace(/\r?\n/g, ' ')}`);
    }
    if (step.human_question) {
      lines.push(`- **待人工拍板问题**：${String(step.human_question).replace(/\r?\n/g, ' ')}`);
      if (Array.isArray(step.human_options) && step.human_options.length) {
        lines.push(`- **候选方案**：${step.human_options.join(' / ')}`);
      }
    }
    if (eventNote) {
      lines.push(`- **补充说明**：${eventNote}`);
    }
    if (job?.artifacts?.length) {
      lines.push(`- **生成图表产物**：${job.artifacts.slice(0, 12).map(a => `\`${a.rel_path}\``).join(', ')}`);
    }
    if (job?.local_changes?.length) {
      lines.push(`- **本地变更文件**：${job.local_changes.slice(0, 12).map(c => `${c.kind === 'added' ? '+' : '~'}\`${c.rel_path}\``).join(', ')}`);
    }
    lines.push('');

    fs.appendFileSync(journalPath, lines.join('\n') + '\n', 'utf8');
  } catch {
    // Never break plan save if journal append fails
  }
}

export function syncWorkspacePlanFiles(plan) {
  if (!plan || !plan.write_workspace_docs || !plan.workspace) return;
  try {
    if (!fs.existsSync(plan.workspace)) return;
    const allWsPlans = listPlans({ workspace: plan.workspace, limit: 25 });
    const orderedPlans = [
      plan,
      ...allWsPlans.filter(p => p.plan_id !== plan.plan_id),
    ];

    const summary = computePlanSummary(plan);
    const statusIcon = {
      done: '✅',
      running: '⏳',
      monitoring: '⏰ 定时巡检中',
      blocked: '🚧',
      skipped_human: '⏭️ 待人工决策',
      failed: '❌',
      pending: '⬜',
    };
    const lines = [
      `# 实验进度看板：${plan.title}`,
      '',
      `- **当前活跃计划 ID**：\`${plan.plan_id}\``,
      `- **目标**：${plan.goal || '-'}`,
      `- **远程服务器**：${plan.remote_target || '本地授权目录'}`,
      `- **更新时间**：${plan.updated_at}`,
      `- **总进度**：完成 ${summary.counts.done}/${summary.counts.total} | 运行中 ${summary.counts.running} | 定时巡检中 ${summary.counts.monitoring || 0} | 阻塞 ${summary.counts.blocked} | 待人工拍板跳过 ${summary.counts.skipped_human} | 失败 ${summary.counts.failed}`,
      `- **跨轮总台账**：参见同目录 [EXPERIMENT_JOURNAL.md](./EXPERIMENT_JOURNAL.md)（只追加不覆盖）`,
      '',
      '| 步骤 | 任务名称 | 状态 | 依赖 | 远程 tmux | 最新任务 ID | 指标 / 备注 |',
      '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
    ];
    for (const s of plan.steps || []) {
      const icon = statusIcon[s.status] || s.status;
      const deps = (s.depends_on && s.depends_on.length) ? s.depends_on.join(', ') : '-';
      const tmuxCell = (Array.isArray(s.remote_sessions) && s.remote_sessions.length)
        ? s.remote_sessions.map(r => `\`${r.session}\``).join(', ')
        : '-';
      const note = (s.metrics || s.decision_note || s.human_question || '-').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').slice(0, 120);
      lines.push(`| \`${s.id}\` | ${s.title} | ${icon} | ${deps} | ${tmuxCell} | ${s.job_id ? `\`${s.job_id}\`` : '-'} | ${note} |`);
    }

    // Preserve previous rounds in the same workspace instead of overwriting them
    const earlierPlans = orderedPlans.slice(1);
    if (earlierPlans.length > 0) {
      lines.push('', '---', '', '## 历史轮次实验计划汇总（自动保留，不被新轮次覆盖）', '');
      for (const prev of earlierPlans) {
        const ps = computePlanSummary(prev);
        lines.push(`### ${prev.title} (\`${prev.plan_id}\`)`);
        lines.push(`- **进度**：完成 ${ps.counts.done}/${ps.counts.total} | 跳过待人工 ${ps.counts.skipped_human} | 失败 ${ps.counts.failed} | 更新时间：${prev.updated_at || prev.created_at || '-'}`);
        if (prev.goal) lines.push(`- **目标**：${prev.goal}`);
        for (const st of prev.steps || []) {
          const ic = statusIcon[st.status] || st.status;
          const nt = (st.metrics || st.decision_note || st.human_question || '').replace(/\r?\n/g, ' ').slice(0, 100);
          lines.push(`  - \`${st.id}\` ${st.title}：${ic}${nt ? ` — ${nt}` : ''}`);
        }
        lines.push('');
      }
    }

    fs.writeFileSync(path.join(plan.workspace, 'EXPERIMENT_STATUS.md'), lines.join('\n') + '\n', 'utf8');

    // Aggregate pending human decisions across ALL plans in this workspace
    const allPending = [];
    for (const p of orderedPlans) {
      const s = p.plan_id === plan.plan_id ? summary : computePlanSummary(p);
      for (const item of s.pendingHumanDecisions) allPending.push(item);
    }

    const decisionsPath = path.join(plan.workspace, 'DECISIONS_NEEDED.md');
    if (allPending.length > 0) {
      const dLines = [
        `# 待人工决策清单（共 ${allPending.length} 项）`,
        '',
        `以下实验步骤在自动执行中遇到 Antigravity 无法独自拍板的问题，已按规则跳过并继续执行其他无依赖实验。请回来后逐项拍板：`,
        '',
      ];
      for (const item of allPending) {
        dLines.push(`## [${item.plan_title}] ${item.step_id}：${item.step_title}`);
        dLines.push(`- **计划 ID**：\`${item.plan_id}\` | **关联 Codex 任务**：${item.job_id ? `\`${item.job_id}\`` : '无'}`);
        dLines.push(`- **待决策问题**：${item.question}`);
        if (item.options && item.options.length > 0) {
          dLines.push(`- **候选方案**：`);
          for (const opt of item.options) dLines.push(`  - ${opt}`);
        }
        dLines.push('');
      }
      fs.writeFileSync(decisionsPath, dLines.join('\n') + '\n', 'utf8');
    } else if (fs.existsSync(decisionsPath)) {
      const resolvedDoc = [
        '# 待人工决策清单',
        '',
        `✅ 当前工作区所有待人工决策事项均已处理完毕（更新时间：${new Date().toISOString()}）。`,
        '',
      ].join('\n');
      fs.writeFileSync(decisionsPath, resolvedDoc, 'utf8');
    }
  } catch {
    // Never break plan save if workspace doc write fails
  }
}
