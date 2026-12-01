import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  appendExperimentJournal,
  appendJobEvent,
  generateId,
  getJobRawLogPath,
  loadConfig,
  probeCodexVersion,
  readJob,
  readJobEvents,
  readPlan,
  resolveCodexBinary,
  saveJob,
  savePlan,
  validateAuthorizedDir,
} from './store.mjs';
import {
  buildAttemptPlan,
  classifyFailoverTrigger,
  getEffectiveProviderRouting,
  loadCcSwitchProviders,
  prepareProviderExecutionEnv,
  readAccountAQuota,
  readLiveCodexTomlInfo,
  recordProviderCooldown,
  recordProviderOutcome,
  runEnvironmentPreflight,
} from './providers.mjs';

const activeChildren = new Map(); // jobId -> { child, startedAtMs }

const VALID_MODES = new Set(['execute', 'review', 'plot', 'paper_review']);
const VALID_SANDBOXES = new Set(['read-only', 'workspace-write', 'remote-ssh']);
const VALID_EFFORTS = new Set(['inherit', 'low', 'medium', 'high', 'xhigh', 'ultra', 'max']);
const ARTIFACT_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.svg', '.pdf']);
const SKIP_SCAN_DIRS = new Set([
  '.git', 'node_modules', '__pycache__', '.venv', 'venv', 'dist', 'build',
  '.cache', '.mypy_cache', '.pytest_cache', 'wandb', 'mlruns', '.codex-lab',
]);

function killProcessTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch { /* ignore */ }
}

function snapshotArtifacts(dirs, maxDepth = 3) {
  const map = new Map();
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (SKIP_SCAN_DIRS.has(ent.name)) continue;
        walk(path.join(dir, ent.name), depth + 1);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (!ARTIFACT_EXTS.has(ext)) continue;
        const full = path.join(dir, ent.name);
        try {
          const st = fs.statSync(full);
          map.set(full, { mtimeMs: st.mtimeMs, size: st.size });
        } catch { /* ignore */ }
      }
    }
  };
  for (const d of dirs) {
    if (d && fs.existsSync(d)) walk(d, 0);
  }
  return map;
}

function diffArtifacts(beforeMap, dirs, baseCwd) {
  const afterMap = snapshotArtifacts(dirs);
  const changed = [];
  for (const [full, info] of afterMap.entries()) {
    const prev = beforeMap.get(full);
    if (!prev || info.mtimeMs > prev.mtimeMs + 10 || info.size !== prev.size) {
      let rel = path.relative(baseCwd, full);
      if (rel.startsWith('..')) rel = full;
      const ext = path.extname(full).toLowerCase();
      changed.push({
        path: full,
        rel_path: rel.replace(/\\/g, '/'),
        name: path.basename(full),
        size: info.size,
        ext,
        is_image: ext !== '.pdf',
      });
    }
  }
  changed.sort((a, b) => a.rel_path.localeCompare(b.rel_path));
  return changed.slice(0, 40);
}

function snapshotWorkspaceFiles(dirs, { maxDepth = 4, maxFiles = 4000 } = {}) {
  const map = new Map();
  let count = 0;
  const walk = (dir, depth) => {
    if (depth > maxDepth || count >= maxFiles) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (count >= maxFiles) return;
      if (ent.isDirectory()) {
        if (SKIP_SCAN_DIRS.has(ent.name)) continue;
        walk(path.join(dir, ent.name), depth + 1);
      } else if (ent.isFile()) {
        if (ent.name === 'EXPERIMENT_STATUS.md' || ent.name === 'DECISIONS_NEEDED.md' || ent.name === 'EXPERIMENT_JOURNAL.md') continue;
        const full = path.join(dir, ent.name);
        try {
          const st = fs.statSync(full);
          map.set(full, { mtimeMs: st.mtimeMs, size: st.size });
          count += 1;
        } catch { /* ignore */ }
      }
    }
  };
  for (const d of dirs) {
    if (d && fs.existsSync(d)) walk(d, 0);
  }
  return map;
}

function diffWorkspaceFiles(beforeMap, dirs, baseCwd) {
  if (!beforeMap) return [];
  const afterMap = snapshotWorkspaceFiles(dirs);
  const changes = [];
  for (const [full, info] of afterMap.entries()) {
    const prev = beforeMap.get(full);
    if (!prev || info.mtimeMs > prev.mtimeMs + 10 || info.size !== prev.size) {
      let rel = path.relative(baseCwd, full);
      if (rel.startsWith('..')) rel = full;
      changes.push({
        kind: prev ? 'modified' : 'added',
        rel_path: rel.replace(/\\/g, '/'),
        size: info.size,
      });
    }
  }
  changes.sort((a, b) => a.rel_path.localeCompare(b.rel_path));
  return changes.slice(0, 60);
}

export function extractRemoteSessionsFromCommand(cmdText) {
  const s = String(cmdText || '');
  if (!s) return [];
  const found = [];

  // Match `tmux new-session ... -s <name>` or `tmux new ... -s <name>` or `tmux attach -t <name>`
  const tmuxRegex = /tmux\s+(?:new-session|new|attach-session|attach|has-session)\b[^;&|\n]*?(?:-s|-t)\s+['"]?([a-zA-Z0-9._:-]+)['"]?/gi;
  let m;
  while ((m = tmuxRegex.exec(s)) !== null) {
    const sess = m[1];
    if (!sess || sess.startsWith('-')) continue;
    // Try to detect a nearby log file path (tee / redirection)
    let logPath = '';
    const teeMatch = s.match(/tee\s+(?:-a\s+)?['"]?([^\s'"|;&]+\.(?:log|txt|out))['"]?/i);
    const redirMatch = s.match(/(?:>>?)\s*['"]?([^\s'"|;&]+\.(?:log|txt|out))['"]?/i);
    if (teeMatch) logPath = teeMatch[1];
    else if (redirMatch) logPath = redirMatch[1];
    found.push({ session: sess, log: logPath });
  }
  return found;
}

function mergeRemoteSessions(existing = [], incoming = []) {
  const map = new Map();
  for (const item of existing) {
    if (item && item.session) map.set(item.session, { ...item });
  }
  for (const item of incoming) {
    if (!item || !item.session) continue;
    const prev = map.get(item.session);
    map.set(item.session, {
      session: item.session,
      log: item.log || prev?.log || '',
      updated_at: new Date().toISOString(),
    });
  }
  return Array.from(map.values()).slice(-10);
}

function buildPromptEnvelope({ mode, prompt, cwd, addDirs, remoteTarget, planId, stepId, isResume, cfg = null }) {
  if (isResume) {
    return [
      '[ANTIGRAVITY BRAIN DECISION / FOLLOW-UP]',
      prompt,
      '',
      'Reminder: When finishing this turn, end your response with one of:',
      'CODEX_LAB_STATUS: DONE',
      'or (if a long remote training job is running healthily in tmux and you are releasing Codex to save quota):',
      'CODEX_LAB_STATUS: DETACHED',
      'TMUX_SESSION: <session_name>',
      'REMOTE_LOG: <remote_log_path>',
      'REMOTE_EXIT_FILE: <exit_code_file_path>',
      'ESTIMATED_MIN: <integer_minutes>',
      'CHECK_AFTER_MIN: <integer_minutes>',
      'SUMMARY: <startup health status>',
      'or (if still blocked / needing decision):',
      'CODEX_LAB_STATUS: BLOCKED',
      'BLOCKER_REASON: <concise root cause>',
      'NEEDS_HUMAN: <true|false>',
      'OPTIONS: <bulleted candidate options>',
    ].join('\n');
  }

  const detachEnabled = cfg ? cfg.detachLongRemoteRuns !== false : true;
  const detachThresholdMin = Math.max(2, Number(cfg?.detachThresholdMin ?? 10));

  const authorizedLocal = [cwd, ...addDirs].map(d => `- ${d}`).join('\n');
  const lines = [
    '=== CODEX LAB EXECUTION CONTRACT ===',
    `Mode: ${mode}`,
    planId ? `Experiment Plan: ${planId}${stepId ? ` | Step: ${stepId}` : ''}` : null,
    '',
    '1. LOCAL FILESYSTEM BOUNDARY (STRICT):',
    mode === 'review' || mode === 'paper_review'
      ? '- READ-ONLY MODE: Do NOT create, edit, or delete any local files.'
      : `- You are ONLY authorized to modify local files inside:\n${authorizedLocal}\n- NEVER modify, delete, or write files outside the authorized local directories above.`,
    '',
    '2. REMOTE EXPERIMENT SERVER & ANTI-DISCONNECT PROTOCOL:',
    remoteTarget
      ? [
          `- Authorized remote target: ${remoteTarget}`,
          '- You MAY SSH into this remote server, install Python packages / dependencies, manage remote environments, run long training/evaluation scripts, and pull logs/metrics/figures back into the authorized local directories above.',
          '- NON-INTERACTIVE SSH RULE (MANDATORY): Always pass `-o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o StrictHostKeyChecking=accept-new` (and if `~/.ssh/known_hosts` is read-only inside the local sandbox, pass `-o UserKnownHostsFile=/dev/null`) so SSH never hangs waiting on a host-key prompt.',
          '- If SSH fails immediately due to local Windows sandbox ACL denying read access to `~/.ssh` private keys (`Permission denied` on local key file), STOP immediately and emit `CODEX_LAB_STATUS: BLOCKED` with `BLOCKER_REASON: Local Windows workspace-write sandbox denied ~/.ssh key access` and `OPTIONS: Retry this remote step with sandbox="remote-ssh"`.',
          '- RESOURCE & REPRODUCIBILITY CHECK: Before launching multi-hour training, check `nvidia-smi` and `df -h`; never re-download existing large datasets/weights unnecessarily; record the exact command, random seed, and script/git hash at the top of the remote run log.',
          '- ANTI-DISCONNECT RULE (MANDATORY for runs > 2 min): NEVER run multi-hour training in a bare foreground SSH command that dies on network blip. Always launch long remote jobs inside a named `tmux` session that also persists its exit code to a file (e.g. `tmux new-session -d -s exp_<step> \'bash -lc "python train.py 2>&1 | tee run.log; echo ${PIPESTATUS[0]} > exit_code.txt"\'`).',
          detachEnabled && mode === 'execute'
            ? [
                `- QUOTA-SAVING DETACH RULE (MANDATORY for remote runs estimated > ${detachThresholdMin} min):`,
                '  DO NOT sit in a sleep/poll loop monitoring multi-hour training inside this Codex session (continuous polling wastes massive Codex quota!).',
                '  Instead: (a) launch inside named `tmux` with log + exit-code file, (b) verify startup health for ONLY 1-2 minutes (no ImportError/CUDA OOM/NaN, GPU active, first steps progressing), (c) estimate total remaining runtime (`ESTIMATED_MIN`) and recommended next check-in time (`CHECK_AFTER_MIN`, typically 50-75% of estimated runtime or 30-60 min), then (d) IMMEDIATELY finish this turn with `CODEX_LAB_STATUS: DETACHED` so Antigravity schedules a zero-Codex-quota timer check-in!',
                '  (Only wait to completion directly inside Codex if the remote job will finish within ' + detachThresholdMin + ' minutes OR the instructions explicitly ask you to verify/harvest an already-finished run.)',
              ].join('\n')
            : '- Monitor periodically via short SSH status checks until completion, and include `TMUX_SESSION:` and `REMOTE_LOG:` in your final summary.',
        ].join('\n')
      : '- No remote server specified for this task; operate only within the authorized local directories above.',
    '',
  ].filter(v => v !== null);

  if (mode === 'execute') {
    lines.push(
      '3. STRICT EXPERIMENT EXECUTION & BLOCKER ESCALATION PROTOCOL:',
      '- Follow the plan strictly. Do NOT silently alter hyperparameters, dataset splits, evaluation metrics, or research methodology.',
      '- Run autonomously without asking unnecessary questions when execution succeeds.',
      '- If you encounter a blocking error, OOM that requires changing experiment parameters, missing dataset/script, ambiguous spec, or abnormal NaN/diverging metrics that requires a decision:',
      '  STOP immediately instead of improvising. Emit a structured BLOCKED report so Antigravity (the Brain) can decide.',
      '- ALWAYS end your final message with one of these structured footers:',
      '  When completed cleanly:',
      '  CODEX_LAB_STATUS: DONE',
      '  SUMMARY: <key results, metrics, created/updated files or remote paths>',
      '  When a long remote training job is running healthily in tmux and releasing Codex to save quota:',
      '  CODEX_LAB_STATUS: DETACHED',
      '  TMUX_SESSION: <session_name>',
      '  REMOTE_LOG: <remote_log_path>',
      '  REMOTE_EXIT_FILE: <remote_exit_code_file_path>',
      '  ESTIMATED_MIN: <integer minutes>',
      '  CHECK_AFTER_MIN: <integer minutes>',
      '  SUMMARY: <startup health check results, GPU status, initial loss/speed>',
      '  When blocked:',
      '  CODEX_LAB_STATUS: BLOCKED',
      '  BLOCKER_REASON: <exact failure or ambiguity>',
      '  NEEDS_HUMAN: <true|false>',
      '  OPTIONS: <concrete candidate fixes/choices>',
      ''
    );
  } else if (mode === 'plot') {
    lines.push(
      '3. PUBLICATION FIGURE PROTOCOL:',
      '- Generate clean, publication-grade figures strictly from real experiment data (never fabricate numbers).',
      '- Save plotting scripts and outputs (both vector PDF/SVG and high-DPI PNG when requested) inside the authorized directory.',
      '- Verify generated images/PDFs exist, are non-empty, have no clipped labels/overlaps, and match the requested data values.',
      '- End your final message with:',
      '  CODEX_LAB_STATUS: DONE',
      '  SUMMARY: <script paths, output figure paths, and verification checks>',
      '  (Or CODEX_LAB_STATUS: BLOCKED if input data is missing or inconsistent.)',
      ''
    );
  } else if (mode === 'review' || mode === 'paper_review') {
    lines.push(
      '3. INDEPENDENT AUDIT PROTOCOL:',
      '- Act as a rigorous, skeptical independent reviewer. Verify every claim directly against raw code, logs, tables, figures, and EXPERIMENT_JOURNAL.md (if present).',
      '- Report findings ordered by severity (Critical / Major / Minor) with exact file:line or section/table citations.',
      '- Clearly separate verified facts from hypotheses.',
      '- End your final message with:',
      '  CODEX_LAB_STATUS: DONE',
      ''
    );
  }

  lines.push('=== TASK INSTRUCTIONS ===', prompt);
  return lines.join('\n');
}

/**
 * Build a structured mid-task handoff prompt summarizing everything already executed
 * before an interruption (capacity/quota/error/cancel) so a backup provider or temporary
 * fallback model can seamlessly continue without re-running completed work.
 */
export function buildMidTaskHandoffPrompt(job, {
  interruptedReason = '',
  previousProvider = '',
  previousModel = '',
  extraInstructions = '',
} = {}) {
  const events = readJobEvents(job.job_id, 150);
  const completedCmds = [];
  const startedCmds = [];
  const agentMsgs = [];

  for (const ev of events) {
    if (ev.kind === 'cmd_done') {
      completedCmds.push(`- [exit ${ev.exit_code ?? '?'}] ${String(ev.command || '').slice(0, 180)}${ev.output_tail ? `\n    output: ${String(ev.output_tail).replace(/\r?\n/g, ' ').slice(-220)}` : ''}`);
    } else if (ev.kind === 'cmd_start') {
      startedCmds.push(String(ev.command || '').slice(0, 180));
    } else if (ev.kind === 'message' && ev.text) {
      agentMsgs.push(String(ev.text).slice(0, 600));
    }
  }

  const lines = [
    '=== SEAMLESS MID-TASK HANDOFF (CONTINUE UNFINISHED WORK) ===',
    `Previous attempt on provider "${previousProvider || job.provider_name || 'unknown'}" (model "${previousModel || job.model}") was interrupted before completion.`,
    interruptedReason ? `Interruption reason: ${interruptedReason}` : null,
    '',
    'HANDOFF INSTRUCTIONS:',
    '1. First inspect the current state of the authorized workspace (and remote server tmux sessions / logs if applicable) to verify what is already completed.',
    '2. DO NOT redo completed steps or overwrite valid outputs/checkpoints unless they are corrupted or incomplete.',
    '3. Seamlessly complete the remaining parts of the original task below and produce the required final status report.',
    '',
    'PROGRESS LEDGER FROM INTERRUPTED ATTEMPT:',
    job.remote_sessions?.length
      ? `Active/detected remote tmux sessions (CHECK & RE-ATTACH before starting new runs!):\n${job.remote_sessions.map(r => `- tmux session: ${r.session}${r.log ? ` (log: ${r.log})` : ''}`).join('\n')}`
      : null,
    job.touched_files?.length ? `Touched files:\n${job.touched_files.slice(-20).map(f => `- ${f}`).join('\n')}` : 'Touched files: (none recorded via file_change events)',
    completedCmds.length ? `Commands already executed (last ${Math.min(18, completedCmds.length)}):\n${completedCmds.slice(-18).join('\n')}` : (startedCmds.length ? `Last started command(s):\n${startedCmds.slice(-5).map(c => `- ${c}`).join('\n')}` : 'Commands executed: (none)'),
    agentMsgs.length ? `Latest progress messages from previous attempt:\n${agentMsgs.slice(-3).join('\n---\n')}` : null,
    job.result_text ? `Partial final message:\n${job.result_text.slice(-1200)}` : null,
    extraInstructions ? `\nADDITIONAL USER / BRAIN INSTRUCTIONS:\n${extraInstructions}` : null,
    '',
    'ORIGINAL TASK INSTRUCTIONS:',
    job.full_prompt || job.prompt_preview || '',
  ].filter(v => v !== null);

  return buildPromptEnvelope({
    mode: job.mode,
    prompt: lines.join('\n'),
    cwd: job.cwd,
    addDirs: job.add_dirs || [],
    remoteTarget: job.remote_target || '',
    planId: job.plan_id,
    stepId: job.step_id,
    isResume: false,
  });
}

export function parseStructuredOutcome(text) {
  const raw = String(text || '');
  const statusMatches = [...raw.matchAll(/CODEX_LAB_STATUS:\s*(DONE|BLOCKED|DETACHED)\b/gi)];
  const lastStatus = statusMatches.length ? statusMatches[statusMatches.length - 1][1].toUpperCase() : null;

  const reasonMatch = raw.match(/BLOCKER_REASON:\s*(.+)/i);
  const needsHumanMatch = raw.match(/NEEDS_HUMAN:\s*(true|false)/i);
  const tmuxMatch = raw.match(/TMUX_SESSION:\s*(.+)/i);
  const remoteLogMatch = raw.match(/REMOTE_LOG:\s*(.+)/i);
  const remoteExitMatch = raw.match(/REMOTE_EXIT_FILE:\s*(.+)/i);
  const estMinMatch = raw.match(/ESTIMATED_MIN:\s*(\d+(?:\.\d+)?)/i);
  const checkAfterMatch = raw.match(/CHECK_AFTER_MIN:\s*(\d+(?:\.\d+)?)/i);
  const summaryMatch = raw.match(/SUMMARY:\s*([\s\S]+?)(?:\n(?:CODEX_LAB_STATUS|BLOCKER_REASON|NEEDS_HUMAN|OPTIONS|TMUX_SESSION|REMOTE_LOG|REMOTE_EXIT_FILE|ESTIMATED_MIN|CHECK_AFTER_MIN):|$)/i);
  const optionsMatch = raw.match(/OPTIONS:\s*([\s\S]+?)(?:\n(?:CODEX_LAB_STATUS|BLOCKER_REASON|NEEDS_HUMAN|SUMMARY|TMUX_SESSION|REMOTE_LOG|REMOTE_EXIT_FILE|ESTIMATED_MIN|CHECK_AFTER_MIN):|$)/i);

  let options = [];
  if (optionsMatch) {
    options = optionsMatch[1]
      .split(/\r?\n/)
      .map(l => l.replace(/^\s*[-*•\d.)]+\s*/, '').trim())
      .filter(Boolean)
      .slice(0, 8);
  }

  return {
    protocol_status: lastStatus,
    blocker_reason: reasonMatch ? reasonMatch[1].trim() : null,
    needs_human: needsHumanMatch ? needsHumanMatch[1].toLowerCase() === 'true' : null,
    summary: summaryMatch ? summaryMatch[1].trim() : null,
    tmux_session: tmuxMatch ? tmuxMatch[1].trim() : null,
    remote_log: remoteLogMatch ? remoteLogMatch[1].trim() : null,
    remote_exit_file: remoteExitMatch ? remoteExitMatch[1].trim() : null,
    estimated_min: estMinMatch ? Math.round(Number(estMinMatch[1])) : null,
    check_after_min: checkAfterMatch ? Math.round(Number(checkAfterMatch[1])) : null,
    options,
  };
}

function buildCodexArgs({
  mode,
  sandbox,
  cwd,
  addDirs,
  model,
  effort,
  resumeSessionId,
  cfg,
  isolated = false,
  hasNodeReplMcp = false,
  hasAgentMemoryMcp = false,
}) {
  const isReadOnly = mode === 'review' || mode === 'paper_review' || sandbox === 'read-only';
  const effectiveSandbox = isReadOnly ? 'read-only' : (sandbox || cfg.defaultSandbox || 'workspace-write');

  const configFlags = ['-c', 'approval_policy="never"'];
  if (effectiveSandbox === 'workspace-write' && cfg.networkAccessInSandbox !== false) {
    configFlags.push('-c', 'sandbox_workspace_write.network_access=true');
  }
  if (cfg.disableDesktopMcps !== false && !isolated) {
    if (hasNodeReplMcp) configFlags.push('-c', 'mcp_servers.node_repl.enabled=false');
    if (hasAgentMemoryMcp) configFlags.push('-c', 'mcp_servers.agentmemory.enabled=false');
  }
  // Enforce true bias-isolated blind review by disabling cross-session desktop memories
  if (isReadOnly) {
    configFlags.push('-c', 'memories.use_memories=false', '-c', 'memories.generate_memories=false');
  }
  if (effort && effort !== 'inherit' && VALID_EFFORTS.has(effort)) {
    configFlags.push('-c', `model_reasoning_effort="${effort}"`);
  }

  const modelFlags = model ? ['-m', model] : [];

  if (resumeSessionId) {
    const permFlags = effectiveSandbox === 'remote-ssh'
      ? ['--dangerously-bypass-approvals-and-sandbox']
      : ['-c', `sandbox_mode="${effectiveSandbox}"`];
    return [
      'exec',
      'resume',
      '--json',
      '--skip-git-repo-check',
      ...permFlags,
      ...configFlags,
      ...modelFlags,
      resumeSessionId,
      '-',
    ];
  }

  const permFlags = effectiveSandbox === 'remote-ssh'
    ? ['--dangerously-bypass-approvals-and-sandbox']
    : ['-s', effectiveSandbox];

  const dirFlags = ['-C', cwd];
  if (!isReadOnly && effectiveSandbox === 'workspace-write') {
    for (const d of addDirs) {
      dirFlags.push('--add-dir', d);
    }
  }

  return [
    'exec',
    '--json',
    '--skip-git-repo-check',
    ...dirFlags,
    ...permFlags,
    ...configFlags,
    ...modelFlags,
    '-',
  ];
}

function updateLinkedPlanStep(job) {
  if (!job.plan_id || !job.step_id) return;
  const plan = readPlan(job.plan_id);
  if (!plan || !Array.isArray(plan.steps)) return;
  const step = plan.steps.find(s => s.id === job.step_id);
  if (!step) return;

  step.job_id = job.job_id;
  step.updated_at = new Date().toISOString();
  if (Array.isArray(job.remote_sessions) && job.remote_sessions.length > 0) {
    step.remote_sessions = mergeRemoteSessions(step.remote_sessions || [], job.remote_sessions);
  }
  if (job.status === 'running') {
    step.status = 'running';
  } else if (job.status === 'detached') {
    step.status = 'monitoring';
    if (job.estimated_min) step.estimated_min = job.estimated_min;
    if (job.next_check_at) step.next_check_at = job.next_check_at;
    if (job.remote_exit_file) step.remote_exit_file = job.remote_exit_file;
    step.decision_note = job.parsed_outcome?.summary
      ? job.parsed_outcome.summary.slice(0, 300)
      : `远程 tmux 已启动并释放 Codex（省额模式），建议 ${job.check_after_min || 30} 分钟后定时巡检`;
  } else if (job.status === 'done') {
    step.status = 'done';
    step.next_check_at = null;
    if (job.parsed_outcome?.summary) {
      step.metrics = job.parsed_outcome.summary.slice(0, 400);
    }
  } else if (job.status === 'blocked') {
    step.status = 'blocked';
    step.next_check_at = null;
    step.decision_note = job.parsed_outcome?.blocker_reason || 'Codex reported BLOCKED';
    if (job.parsed_outcome?.options?.length) {
      step.human_options = job.parsed_outcome.options;
    }
  } else if (job.status === 'failed') {
    step.status = 'blocked';
    step.next_check_at = null;
    step.decision_note = job.error || `Codex exited with code ${job.exit_code}`;
  }
  savePlan(plan);
  if (job.status === 'done' || job.status === 'blocked' || job.status === 'failed') {
    appendExperimentJournal(plan, step, { job });
  }
}

function mergeUsage(prev, next) {
  if (!next || typeof next !== 'object') return prev;
  if (!prev) return { ...next };
  return {
    input_tokens: (prev.input_tokens || 0) + (next.input_tokens || 0),
    cached_input_tokens: (prev.cached_input_tokens || 0) + (next.cached_input_tokens || 0),
    output_tokens: (prev.output_tokens || 0) + (next.output_tokens || 0),
    reasoning_output_tokens: (prev.reasoning_output_tokens || 0) + (next.reasoning_output_tokens || 0),
  };
}

function getNextFallbackModel(cfg, triedModels) {
  if (cfg.autoFallbackModelOnExhausted === false) return null;
  const list = [];
  if (Array.isArray(cfg.fallbackModels) && cfg.fallbackModels.length) {
    for (const m of cfg.fallbackModels) {
      const s = String(m || '').trim();
      if (s && !list.includes(s)) list.push(s);
    }
  }
  if (cfg.fallbackModel && String(cfg.fallbackModel).trim()) {
    const s = String(cfg.fallbackModel).trim();
    if (!list.includes(s)) list.unshift(s);
  }
  for (const candidate of list) {
    if (!triedModels.has(candidate)) return candidate;
  }
  return null;
}

function launchAttempt({
  job,
  attempts,
  attemptIdx,
  codexBin,
  wrappedPrompt,
  resolvedModel,
  effortArg,
  effectiveSandbox,
  isReadOnly,
  resumeSessionId,
  cfg,
  artifactBeforeMap,
  fileBeforeMap,
  triedModels = new Set(resolvedModel ? [resolvedModel] : []),
}) {
  const provider = attempts[attemptIdx];
  const hasNextProvider = attemptIdx + 1 < attempts.length;
  const nextFallbackModel = !hasNextProvider ? getNextFallbackModel(cfg, triedModels) : null;
  const isUsingFallbackModel = triedModels.size > 1;

  const { env, codexHome, isolated } = prepareProviderExecutionEnv(provider, {
    authorizedDirs: [job.cwd, ...(job.add_dirs || [])],
  });

  let hasNodeReplMcp = false;
  let hasAgentMemoryMcp = false;
  if (!isolated) {
    try {
      const globalToml = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
      hasNodeReplMcp = /\[mcp_servers\.node_repl\]/i.test(globalToml);
      hasAgentMemoryMcp = /\[mcp_servers\.agentmemory\]/i.test(globalToml);
    } catch { /* ignore */ }
  }

  const args = buildCodexArgs({
    mode: job.mode,
    sandbox: effectiveSandbox,
    cwd: job.cwd,
    addDirs: job.add_dirs || [],
    model: resolvedModel,
    effort: effortArg,
    resumeSessionId,
    cfg,
    isolated,
    hasNodeReplMcp,
    hasAgentMemoryMcp,
  });

  job.provider_id = provider.id;
  job.provider_name = provider.name;
  job.provider_base_url = provider.base_url || '';
  job.provider_isolated = isolated;
  job.model = resolvedModel || job.model;
  job.attempt_index = attemptIdx;
  job.last_activity = attemptIdx === 0 && !isUsingFallbackModel
    ? `正在通过 ${provider.name} 启动 ${resolvedModel || '默认模型'}...`
    : `已自动切至 ${provider.name} / ${resolvedModel || '默认模型'} 无感续跑中...`;
  saveJob(job);

  const rawLogStream = fs.createWriteStream(job.raw_log_path, { flags: 'a' });
  rawLogStream.write(`\n=== ATTEMPT ${attemptIdx + 1}/${attempts.length} | provider=${provider.name} (${provider.id}) | model=${resolvedModel || '(default)'} | tried_models=${Array.from(triedModels).join(',')} | codex_home=${codexHome} ===\n`);

  const child = spawn(codexBin, args, {
    cwd: job.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(codexBin),
    env,
  });

  job.codex_pid = child.pid || null;
  saveJob(job);
  updateLinkedPlanStep(job);
  activeChildren.set(job.job_id, { child, startedAtMs: Date.now() });

  let stdoutBuf = '';
  let lastFlushMs = Date.now();
  let lastAgentMessage = '';
  let turnCompleted = false;
  let streamError = null;
  let attemptCommandCount = 0;
  let failoverPlan = null; // { kind: 'provider' | 'fallback_model', trigger, nextAttempts, nextIdx, nextModel, useHandoffPrompt }
  let killingForFailover = false;

  const flushJobPeriodic = (force = false) => {
    const now = Date.now();
    if (force || now - lastFlushMs >= 1500) {
      lastFlushMs = now;
      saveJob(job);
    }
  };

  const maybeTriggerMidflightFailover = (rawText, { killChild = true } = {}) => {
    if (killingForFailover) return false;
    const trigger = classifyFailoverTrigger(rawText);
    if (!trigger) return false;

    // Only cool down the provider itself for capacity / quota issues (not when a relay simply doesn't host one model)
    const cd = (trigger.reasonType === 'capacity' || trigger.reasonType === 'quota')
      ? recordProviderCooldown(provider.id, trigger)
      : null;
    job.last_provider_warning = `${provider.name} ${trigger.label}: ${trigger.detail}`;

    const midTaskAllowed = cfg.midTaskFailoverEnabled !== false;
    const isMidTask = attemptCommandCount > 0 || (job.command_count || 0) > 0 || (job.touched_files?.length || 0) > 0 || Boolean(resumeSessionId);
    const allowContinue = !isMidTask || isReadOnly || midTaskAllowed;

    if (!allowContinue) {
      appendJobEvent(job.job_id, {
        kind: 'warn',
        text: `[${provider.name}] ${trigger.label}（已记录冷却 ${cd ? Math.ceil(cd.remaining_sec / 60) + 'm' : ''}）: ${trigger.detail}`,
      });
      flushJobPeriodic(true);
      return false;
    }

    // Stage 1: Switch provider with EXACT SAME MODEL
    if (hasNextProvider) {
      const nextProv = attempts[attemptIdx + 1];
      failoverPlan = {
        kind: 'provider',
        trigger,
        nextAttempts: attempts,
        nextIdx: attemptIdx + 1,
        nextModel: resolvedModel,
        nextTriedModels: new Set(triedModels),
        useHandoffPrompt: isMidTask,
      };
      killingForFailover = true;
      job.failover_history = [
        ...(job.failover_history || []),
        {
          ts: new Date().toISOString(),
          type: isMidTask ? 'mid_task_provider' : 'provider',
          from_provider: provider.name,
          to_provider: nextProv.name,
          from_model: resolvedModel || job.model,
          to_model: resolvedModel || job.model,
          model: resolvedModel || job.model,
          reason_type: trigger.reasonType,
          label: trigger.label,
          detail: trigger.detail,
          cooldown_sec: cd ? cd.remaining_sec : null,
        },
      ];
      const stageDesc = isMidTask ? '（中途无感断点交接续跑）' : '';
      job.last_activity = `⚡ ${provider.name} ${trigger.label} → 无感切至 ${nextProv.name}（同模型 ${resolvedModel || job.model}）${stageDesc}`;
      appendJobEvent(job.job_id, {
        kind: 'failover',
        from: provider.name,
        to: nextProv.name,
        model: resolvedModel || job.model,
        reason_type: trigger.reasonType,
        mid_task: isMidTask,
        text: `⚡ ${provider.name} 触发「${trigger.label}」，保持模型 ${resolvedModel || job.model} 不变，自动无感切换至 ${nextProv.name}${stageDesc}！`,
      });
      saveJob(job);
      recordProviderOutcome(provider.id, false);
      if (killChild) killProcessTree(child.pid);
      return true;
    }

    // Stage 2: All providers exhausted for this model -> seamlessly switch to next untried fallback model!
    if (nextFallbackModel) {
      const freshPlan = buildAttemptPlan();
      const targetAttempts = freshPlan.attempts.length ? freshPlan.attempts : [provider];
      const targetProv = targetAttempts[0];
      const nextTried = new Set(triedModels);
      nextTried.add(nextFallbackModel);

      failoverPlan = {
        kind: 'fallback_model',
        trigger,
        nextAttempts: targetAttempts,
        nextIdx: 0,
        nextModel: nextFallbackModel,
        nextTriedModels: nextTried,
        useHandoffPrompt: isMidTask,
      };
      killingForFailover = true;
      job.failover_history = [
        ...(job.failover_history || []),
        {
          ts: new Date().toISOString(),
          type: 'temp_fallback_model',
          from_provider: provider.name,
          to_provider: targetProv.name,
          from_model: resolvedModel || job.model,
          to_model: nextFallbackModel,
          model: nextFallbackModel,
          reason_type: trigger.reasonType,
          label: `全源受限→无感切备用模型`,
          detail: trigger.detail,
        },
      ];
      const stageDesc = isMidTask ? '（中途断点无感接力）' : '';
      job.last_activity = `🔄 全源 ${resolvedModel} 均受限 → 无感切至临时模型 ${nextFallbackModel}（${targetProv.name}）${stageDesc}`;
      appendJobEvent(job.job_id, {
        kind: 'failover',
        from: `${provider.name}/${resolvedModel}`,
        to: `${targetProv.name}/${nextFallbackModel}`,
        model: nextFallbackModel,
        reason_type: trigger.reasonType,
        mid_task: isMidTask,
        text: `🔄 所有供应商的 ${resolvedModel} 均受限（${trigger.label}），自动无感切换至临时备用模型 ${nextFallbackModel}（供应商 ${targetProv.name}）继续未完成任务${stageDesc}（不影响默认模型）！`,
      });
      saveJob(job);
      recordProviderOutcome(provider.id, false);
      if (killChild) killProcessTree(child.pid);
      return true;
    }

    appendJobEvent(job.job_id, {
      kind: 'warn',
      text: `[${provider.name}] ${trigger.label}（已无更多可用备用源/备用模型）: ${trigger.detail}`,
    });
    flushJobPeriodic(true);
    return false;
  };

  const handleJsonEvent = (evt) => {
    if (!evt || typeof evt !== 'object') return;
    job.last_event_at = new Date().toISOString();
    // Even if stderr already triggered failover 1ms earlier, still record already-completed commands/file_changes so handoff ledger is complete!
    if (killingForFailover) {
      const it = evt.item;
      if (it?.type === 'command_execution' && evt.type === 'item.completed') {
        attemptCommandCount += 1;
        job.command_count = (job.command_count || 0) + 1;
        const cmdStr = String(it.command || '').slice(0, 400);
        const detectedTmux = extractRemoteSessionsFromCommand(cmdStr);
        if (detectedTmux.length) {
          job.remote_sessions = mergeRemoteSessions(job.remote_sessions || [], detectedTmux);
        }
        appendJobEvent(job.job_id, {
          kind: 'cmd_done',
          command: cmdStr,
          exit_code: it.exit_code,
          status: it.status,
          output_tail: String(it.aggregated_output || '').slice(-600),
        });
      } else if (it?.type === 'file_change' && evt.type === 'item.completed') {
        const changes = Array.isArray(it.changes) ? it.changes.map(c => `${c.kind || 'edit'}: ${c.path}`) : [];
        job.touched_files = Array.from(new Set([...(job.touched_files || []), ...changes]));
      }
      return;
    }

    if (evt.type === 'thread.started' && evt.thread_id) {
      job.session_id = evt.thread_id;
      job.last_activity = `[${provider.name}] 会话已建立，等待模型响应...`;
      appendJobEvent(job.job_id, { kind: 'session', session_id: evt.thread_id, provider: provider.name, model: resolvedModel });
      flushJobPeriodic(true);
      return;
    }
    if (evt.type === 'turn.started') {
      job.last_activity = `[${provider.name}] ${resolvedModel || job.model} 正在思考与规划...`;
      appendJobEvent(job.job_id, { kind: 'turn', text: `turn.started (${provider.name} / ${resolvedModel || job.model})` });
      flushJobPeriodic(true);
      return;
    }
    if (evt.type === 'turn.completed') {
      turnCompleted = true;
      if (evt.usage) {
        job.usage = mergeUsage(job.usage, evt.usage);
      }
      job.last_activity = `[${provider.name}] 本轮执行已完成`;
      appendJobEvent(job.job_id, { kind: 'turn_done', usage: evt.usage || null });
      flushJobPeriodic(true);
      return;
    }
    if (evt.type === 'turn.failed' || evt.type === 'error') {
      const msg = evt.error?.message || evt.message || JSON.stringify(evt).slice(0, 300);
      if (maybeTriggerMidflightFailover(msg)) return;
      streamError = msg;
      job.last_activity = `错误: ${msg.slice(0, 120)}`;
      appendJobEvent(job.job_id, { kind: 'error', text: msg });
      flushJobPeriodic(true);
      return;
    }

    const item = evt.item;
    if (!item || typeof item !== 'object') return;

    if (item.type === 'command_execution') {
      const cmdText = String(item.command || '').slice(0, 400);
      const detectedTmux = extractRemoteSessionsFromCommand(cmdText);
      if (detectedTmux.length) {
        job.remote_sessions = mergeRemoteSessions(job.remote_sessions || [], detectedTmux);
        saveJob(job);
        updateLinkedPlanStep(job);
      }
      if (evt.type === 'item.started') {
        attemptCommandCount += 1;
        job.command_count = (job.command_count || 0) + 1;
        job.last_activity = `[${provider.name}] 执行命令: ${cmdText.slice(0, 100)}`;
        appendJobEvent(job.job_id, { kind: 'cmd_start', command: cmdText });
      } else if (evt.type === 'item.completed') {
        const rawOut = String(item.aggregated_output || '');
        const outPreview = rawOut.slice(-600);
        job.last_activity = `[${provider.name}] 命令完成 (exit ${item.exit_code ?? '?'}): ${cmdText.slice(0, 80)}`;
        appendJobEvent(job.job_id, {
          kind: 'cmd_done',
          command: cmdText,
          exit_code: item.exit_code,
          status: item.status,
          output_tail: outPreview,
        });
        if (
          effectiveSandbox === 'workspace-write' &&
          /(?:load key|identity file|\.ssh).*permission denied/i.test(rawOut)
        ) {
          appendJobEvent(job.job_id, {
            kind: 'warn',
            text: '⚠️ 检测到 Windows workspace-write 沙箱拦截了 ~/.ssh 私钥读取，建议对该远程步骤改用 sandbox="remote-ssh"（或启用 Windows ssh-agent）。',
          });
        }
      }
      flushJobPeriodic();
      return;
    }

    if (item.type === 'agent_message' && evt.type === 'item.completed') {
      const text = String(item.text || '');
      if (text) {
        lastAgentMessage = text;
        job.last_activity = `[${provider.name}] ${text.split(/\r?\n/)[0].slice(0, 120)}`;
        appendJobEvent(job.job_id, { kind: 'message', text: text.slice(0, 2000) });
        flushJobPeriodic(true);
      }
      return;
    }

    if (item.type === 'reasoning' && evt.type === 'item.completed' && item.text) {
      const summary = String(item.text).slice(0, 300);
      job.last_activity = `[${provider.name}] 思考: ${summary.split(/\r?\n/)[0].slice(0, 100)}`;
      appendJobEvent(job.job_id, { kind: 'reasoning', text: summary });
      flushJobPeriodic();
      return;
    }

    if (item.type === 'file_change' && evt.type === 'item.completed') {
      const changes = Array.isArray(item.changes) ? item.changes.map(c => `${c.kind || 'edit'}: ${c.path}`) : [];
      job.touched_files = Array.from(new Set([...(job.touched_files || []), ...changes]));
      job.last_activity = `[${provider.name}] 文件变更: ${changes.slice(0, 2).join(', ')}`;
      appendJobEvent(job.job_id, { kind: 'file_change', changes });
      flushJobPeriodic(true);
      return;
    }

    if (item.type === 'error' && item.message) {
      const msg = String(item.message);
      if (maybeTriggerMidflightFailover(msg)) return;
      if (!/deprecated|ignoring .* unrecognized|Under-development features/i.test(msg)) {
        appendJobEvent(job.job_id, { kind: 'warn', text: msg.slice(0, 500) });
        flushJobPeriodic();
      }
    }
  };

  child.stdout.on('data', (chunk) => {
    const str = chunk.toString('utf8');
    rawLogStream.write(str);
    stdoutBuf += str;
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() || '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        handleJsonEvent(JSON.parse(trimmed));
      } catch {
        if (!killingForFailover) {
          appendJobEvent(job.job_id, { kind: 'stdout', text: trimmed.slice(0, 400) });
        }
      }
    }
  });

  child.stderr.on('data', (chunk) => {
    const str = chunk.toString('utf8');
    rawLogStream.write(`[STDERR] ${str}`);
    if (killingForFailover) return;

    for (const line of str.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (maybeTriggerMidflightFailover(trimmed)) return;
      if (/ERROR|WARN|sampling_error|retry|failed|denied/i.test(trimmed) && !/Shell snapshot not supported|configured non-curated plugin/i.test(trimmed)) {
        appendJobEvent(job.job_id, { kind: 'stderr', text: trimmed.slice(0, 500) });
      }
    }
  });

  child.on('error', (err) => {
    activeChildren.delete(job.job_id);
    rawLogStream.end();
    if (killingForFailover) return;
    recordProviderOutcome(provider.id, false);
    job.status = 'failed';
    job.finished_at = new Date().toISOString();
    job.error = `Failed to spawn codex: ${err.message}`;
    job.last_activity = job.error;
    appendJobEvent(job.job_id, { kind: 'error', text: job.error });
    saveJob(job);
    updateLinkedPlanStep(job);
  });

  child.on('close', (code, signal) => {
    activeChildren.delete(job.job_id);
    if (stdoutBuf.trim()) {
      try {
        const tailEvt = JSON.parse(stdoutBuf.trim());
        // Always drain final command/file_change items before building a mid-task handoff ledger
        if (tailEvt?.item?.type === 'command_execution' && tailEvt.type === 'item.completed') {
          job.command_count = Math.max(job.command_count || 0, 1);
          appendJobEvent(job.job_id, {
            kind: 'cmd_done',
            command: String(tailEvt.item.command || '').slice(0, 400),
            exit_code: tailEvt.item.exit_code,
            status: tailEvt.item.status,
            output_tail: String(tailEvt.item.aggregated_output || '').slice(-600),
          });
        } else if (!killingForFailover) {
          handleJsonEvent(tailEvt);
        }
      } catch { /* ignore */ }
    }
    rawLogStream.end();

    const current = readJob(job.job_id) || job;
    if (current.status === 'canceled') {
      job.status = 'canceled';
      job.exit_code = code;
      job.finished_at = job.finished_at || new Date().toISOString();
      job.duration_sec = Math.max(0, Math.round((Date.now() - Date.parse(job.started_at)) / 1000));
      job.last_activity = '任务已被手动中止';
      appendJobEvent(job.job_id, { kind: 'finished', status: 'canceled', exit_code: code, duration_sec: job.duration_sec });
      saveJob(job);
      updateLinkedPlanStep(job);
      return;
    }

    if (!killingForFailover && (streamError || code !== 0)) {
      const combinedErr = [streamError, lastAgentMessage].filter(Boolean).join('\n');
      maybeTriggerMidflightFailover(combinedErr, { killChild: false });
    }

    if (killingForFailover && failoverPlan) {
      const needsHandoff = failoverPlan.useHandoffPrompt || (job.command_count || 0) > 0 || (job.touched_files?.length || 0) > 0 || Boolean(resumeSessionId);
      const nextPrompt = needsHandoff
        ? buildMidTaskHandoffPrompt(job, {
            interruptedReason: `${failoverPlan.trigger.label}: ${failoverPlan.trigger.detail}`,
            previousProvider: provider.name,
            previousModel: resolvedModel,
          })
        : wrappedPrompt;

      launchAttempt({
        job,
        attempts: failoverPlan.nextAttempts,
        attemptIdx: failoverPlan.nextIdx,
        codexBin,
        wrappedPrompt: nextPrompt,
        resolvedModel: failoverPlan.nextModel,
        effortArg,
        effectiveSandbox,
        isReadOnly,
        resumeSessionId: null,
        cfg,
        artifactBeforeMap,
        fileBeforeMap,
        triedModels: failoverPlan.nextTriedModels,
      });
      return;
    }

    job.exit_code = code;
    job.signal = signal || null;
    job.finished_at = new Date().toISOString();
    job.last_event_at = job.finished_at;
    job.duration_sec = Math.max(0, Math.round((Date.now() - Date.parse(job.started_at)) / 1000));
    job.result_text = lastAgentMessage || '';

    if (!isReadOnly && artifactBeforeMap) {
      job.artifacts = diffArtifacts(artifactBeforeMap, [job.cwd, ...(job.add_dirs || [])], job.cwd);
    }
    if (!isReadOnly && fileBeforeMap) {
      job.local_changes = diffWorkspaceFiles(fileBeforeMap, [job.cwd, ...(job.add_dirs || [])], job.cwd);
    }

    const parsed = parseStructuredOutcome(lastAgentMessage);
    job.parsed_outcome = parsed;
    if (parsed.tmux_session) {
      job.remote_sessions = mergeRemoteSessions(job.remote_sessions || [], [{
        session: parsed.tmux_session,
        log: parsed.remote_log || '',
      }]);
    }

    if (parsed.protocol_status === 'BLOCKED') {
      job.status = 'blocked';
      job.last_activity = `[${provider.name}] 阻塞待决策: ${(parsed.blocker_reason || '').slice(0, 100)}`;
      recordProviderOutcome(provider.id, true);
    } else if (parsed.protocol_status === 'DETACHED') {
      job.status = 'detached';
      const estMin = parsed.estimated_min || null;
      const checkMin = Math.max(1, Math.round(parsed.check_after_min || (estMin ? Math.min(60, Math.max(10, estMin * 0.6)) : 30)));
      job.estimated_min = estMin;
      job.check_after_min = checkMin;
      job.next_check_at = new Date(Date.now() + checkMin * 60000).toISOString();
      job.remote_exit_file = parsed.remote_exit_file || null;
      job.last_activity = `[${provider.name}] ⏰ 远程训练已托管释放（省额模式），建议 ${checkMin} 分钟后定时巡检`;
      recordProviderOutcome(provider.id, true);
    } else if (code === 0 && !streamError && (turnCompleted || lastAgentMessage)) {
      job.status = 'done';
      job.last_activity = `[${provider.name}] 任务已完成`;
      recordProviderOutcome(provider.id, true);
    } else if (streamError || code !== 0) {
      recordProviderOutcome(provider.id, false);
      job.status = 'failed';
      job.error = streamError || `Codex exited with code ${code}${signal ? ` (${signal})` : ''}`;
      job.last_activity = `[${provider.name}] ${job.error.slice(0, 120)}`;
    } else {
      recordProviderOutcome(provider.id, true);
      job.status = 'done';
      job.last_activity = `[${provider.name}] 任务已完成`;
    }

    appendJobEvent(job.job_id, {
      kind: 'finished',
      status: job.status,
      provider: provider.name,
      model: resolvedModel,
      exit_code: code,
      duration_sec: job.duration_sec,
      artifacts: (job.artifacts || []).length,
    });
    saveJob(job);
    updateLinkedPlanStep(job);
  });

  child.stdin.end(wrappedPrompt, 'utf8');
}

export function startCodexJob({
  mode = 'execute',
  title = '',
  prompt,
  cwd,
  addDirs = [],
  remoteTarget = '',
  planId = null,
  stepId = null,
  model = '',
  effort = '',
  sandbox = '',
  provider = '',
  resumeFromJobId = null,
  resumeSessionId = null,
  handoffFromJobId = null,
  preWrappedPrompt = null,
}) {
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Invalid mode "${mode}". Expected one of: execute, review, plot, paper_review.`);
  }
  if (!preWrappedPrompt && (!prompt || typeof prompt !== 'string' || !prompt.trim())) {
    throw new Error('prompt is required.');
  }

  const codexBin = resolveCodexBinary();
  if (!codexBin) {
    throw new Error('Codex CLI binary (codex.exe) not found. Set CODEX_BIN or install Codex Desktop / CLI.');
  }

  let parentJob = null;
  if (resumeFromJobId) {
    parentJob = readJob(resumeFromJobId);
    if (!parentJob) throw new Error(`Job not found: ${resumeFromJobId}`);
    if (!resumeSessionId) resumeSessionId = parentJob.session_id;
    if (!resumeSessionId) throw new Error(`Job ${resumeFromJobId} does not have a Codex session_id yet.`);
    if (!cwd) cwd = parentJob.cwd;
    if (!remoteTarget && parentJob.remote_target) remoteTarget = parentJob.remote_target;
    if (!planId && parentJob.plan_id) planId = parentJob.plan_id;
    if (!stepId && parentJob.step_id) stepId = parentJob.step_id;
    if (!addDirs.length && Array.isArray(parentJob.add_dirs)) addDirs = parentJob.add_dirs;
    if (!sandbox && parentJob.sandbox) sandbox = parentJob.sandbox;
    if (!provider && parentJob.provider_id) provider = parentJob.provider_id;
    if (!model && parentJob.model && !parentJob.model.startsWith('(')) model = parentJob.model;
    mode = parentJob.mode || mode;
  }

  const canonCwd = validateAuthorizedDir(cwd, 'cwd');
  const canonAddDirs = (Array.isArray(addDirs) ? addDirs : [])
    .filter(Boolean)
    .map((d, idx) => validateAuthorizedDir(d, `add_dirs[${idx}]`));

  const cfg = loadConfig();
  const liveToml = readLiveCodexTomlInfo();
  const isReadOnly = mode === 'review' || mode === 'paper_review';
  const effectiveSandbox = isReadOnly
    ? 'read-only'
    : (sandbox && VALID_SANDBOXES.has(sandbox) ? sandbox : (cfg.defaultSandbox || 'workspace-write'));

  const requestedModel = (model && model.trim()) ? model.trim() : (cfg.defaultModel || '');
  const resolvedModel = requestedModel || liveToml.model || '';

  const configuredEffort = isReadOnly ? (cfg.reviewEffort || 'inherit') : (cfg.defaultEffort || 'inherit');
  const effortArg = (effort && VALID_EFFORTS.has(effort)) ? effort : configuredEffort;
  const displayEffort = effortArg === 'inherit'
    ? (liveToml.model_reasoning_effort ? `${liveToml.model_reasoning_effort} (继承)` : 'inherit')
    : effortArg;

  const { attempts, skipped_primary } = buildAttemptPlan({
    requestedProvider: provider,
    includeFallbacksAfterRequested: Boolean(resumeSessionId),
  });
  const artifactBeforeMap = !isReadOnly ? snapshotArtifacts([canonCwd, ...canonAddDirs]) : null;
  const fileBeforeMap = !isReadOnly && cfg.enableLocalChangeAudit !== false
    ? snapshotWorkspaceFiles([canonCwd, ...canonAddDirs])
    : null;

  const jobId = generateId(mode === 'paper_review' ? 'paper' : mode);
  const rawPromptText = String(prompt || '').trim();
  const fullContextPrompt = parentJob
    ? `${parentJob.full_prompt || parentJob.prompt_preview || ''}\n\n[ANTIGRAVITY FOLLOW-UP DECISION]\n${rawPromptText}`.trim()
    : rawPromptText;
  const wrappedPrompt = preWrappedPrompt || buildPromptEnvelope({
    mode,
    prompt: rawPromptText,
    cwd: canonCwd,
    addDirs: canonAddDirs,
    remoteTarget: remoteTarget || '',
    planId,
    stepId,
    isResume: Boolean(resumeSessionId),
    cfg,
  });

  const firstProv = attempts[0];
  const nowIso = new Date().toISOString();
  const job = {
    job_id: jobId,
    parent_job_id: parentJob ? parentJob.job_id : null,
    handoff_from_job_id: handoffFromJobId || null,
    session_id: resumeSessionId || null,
    mode,
    title: title || (parentJob ? `续接: ${parentJob.title}` : rawPromptText.split(/\r?\n/)[0].slice(0, 60)),
    prompt_preview: rawPromptText.slice(0, 600),
    full_prompt: fullContextPrompt.slice(0, 24000),
    cwd: canonCwd,
    add_dirs: isReadOnly ? [] : canonAddDirs,
    remote_target: remoteTarget || '',
    remote_sessions: [],
    sandbox: effectiveSandbox,
    model: resolvedModel || '(codex-default)',
    effort: displayEffort,
    provider_id: firstProv.id,
    provider_name: firstProv.name,
    provider_base_url: firstProv.base_url || '',
    provider_isolated: false,
    provider_chain: attempts.map(a => a.name),
    failover_history: [],
    skipped_primary,
    plan_id: planId || null,
    step_id: stepId || null,
    status: 'running',
    owner_pid: process.pid,
    codex_pid: null,
    codex_bin: codexBin,
    started_at: nowIso,
    updated_at: nowIso,
    last_event_at: nowIso,
    finished_at: null,
    duration_sec: 0,
    command_count: 0,
    touched_files: [],
    local_changes: [],
    artifacts: [],
    usage: null,
    last_activity: `准备启动 (${firstProv.name} / ${resolvedModel || '默认模型'})...`,
    result_text: '',
    parsed_outcome: null,
    error: null,
    exit_code: null,
    raw_log_path: getJobRawLogPath(jobId),
  };

  saveJob(job);
  appendJobEvent(jobId, {
    kind: 'started',
    mode,
    sandbox: effectiveSandbox,
    cwd: canonCwd,
    add_dirs: job.add_dirs,
    remote_target: job.remote_target,
    model: job.model,
    effort: job.effort,
    provider: firstProv.name,
    provider_chain: job.provider_chain,
    resumed_from: resumeSessionId || null,
    handoff_from: handoffFromJobId || null,
  });

  if (skipped_primary) {
    const remMin = Math.max(1, Math.ceil((skipped_primary.cooldown?.remaining_sec || 60) / 60));
    const reasonText = skipped_primary.reason === 'low_quota_reserve'
      ? `低额度预防切换（${skipped_primary.detail}）`
      : `${skipped_primary.cooldown?.reason_type === 'quota' ? '额度冷却' : '高负载冷却'}（剩余约 ${remMin} 分钟）`;
    appendJobEvent(jobId, {
      kind: 'failover',
      from: skipped_primary.name,
      to: firstProv.name,
      model: job.model,
      text: `ℹ️ 主供应商 ${skipped_primary.name} 触发${reasonText}，本次直接使用备用供应商 ${firstProv.name}（同模型 ${job.model}）`,
    });
  }

  launchAttempt({
    job,
    attempts,
    attemptIdx: 0,
    codexBin,
    wrappedPrompt,
    resolvedModel,
    effortArg,
    effectiveSandbox,
    isReadOnly,
    resumeSessionId,
    cfg,
    artifactBeforeMap,
    fileBeforeMap,
    triedModels: new Set(resolvedModel ? [resolvedModel] : []),
  });

  return readJob(jobId) || job;
}

/**
 * Explicitly hand off an interrupted/failed/blocked/canceled job to another provider
 * and/or a temporary alternative model, carrying full progress ledger so unfinished work continues seamlessly.
 */
export function handoffCodexJob({
  jobId,
  provider = 'auto',
  model = '',
  effort = '',
  sandbox = '',
  extraInstructions = '',
  title = '',
}) {
  const prev = readJob(jobId);
  if (!prev) throw new Error(`Job not found: ${jobId}`);
  if (prev.status === 'running') {
    throw new Error(`Job ${jobId} is still running. Cancel it first before handing off.`);
  }

  const targetModel = (model && model.trim()) ? model.trim() : (prev.model && !prev.model.startsWith('(') ? prev.model : '');
  const handoffWrapped = buildMidTaskHandoffPrompt(prev, {
    interruptedReason: prev.error || prev.parsed_outcome?.blocker_reason || `Previous job ended with status=${prev.status}`,
    previousProvider: prev.provider_name || '',
    previousModel: prev.model || '',
    extraInstructions,
  });

  const modelChanged = targetModel && prev.model && targetModel !== prev.model;
  const derivedTitle = title || `断点续跑${modelChanged ? `[临时模型:${targetModel}]` : ''}: ${prev.title}`;

  return startCodexJob({
    mode: prev.mode || 'execute',
    title: derivedTitle,
    prompt: prev.full_prompt || prev.prompt_preview || prev.title,
    preWrappedPrompt: handoffWrapped,
    cwd: prev.cwd,
    addDirs: prev.add_dirs || [],
    remoteTarget: prev.remote_target || '',
    planId: prev.plan_id || null,
    stepId: prev.step_id || null,
    model: targetModel,
    effort: effort || '',
    sandbox: sandbox || prev.sandbox || '',
    provider: provider || 'auto',
    handoffFromJobId: prev.job_id,
  });
}

export function cancelCodexJob(jobId) {
  const job = readJob(jobId);
  if (!job) throw new Error(`Job not found: ${jobId}`);
  if (job.status !== 'running') {
    return { canceled: false, reason: `Job is already ${job.status}`, job };
  }

  job.status = 'canceled';
  job.finished_at = new Date().toISOString();
  job.last_activity = '正在中止任务...';
  saveJob(job);

  const entry = activeChildren.get(jobId);
  if (entry && entry.child) {
    killProcessTree(entry.child.pid);
  } else if (job.codex_pid) {
    killProcessTree(job.codex_pid);
  }

  appendJobEvent(jobId, { kind: 'canceled', text: 'Canceled by user/host.' });
  return { canceled: true, job: readJob(jobId) };
}

export function getHealthInfo({ workspace = '' } = {}) {
  const codexBin = resolveCodexBinary();
  const version = probeCodexVersion(codexBin);
  const cfg = loadConfig();
  const routing = getEffectiveProviderRouting();
  const preflight = runEnvironmentPreflight(workspace);

  return {
    codex_bin: codexBin,
    codex_version: version,
    codex_ready: Boolean(codexBin && version),
    active_jobs_in_process: activeChildren.size,
    default_sandbox: cfg.defaultSandbox,
    effective_model: cfg.defaultModel || routing.live_toml.model || '(unknown)',
    effective_effort: cfg.defaultEffort === 'inherit'
      ? `${routing.live_toml.model_reasoning_effort || 'default'} (继承 config.toml)`
      : cfg.defaultEffort,
    review_effort: cfg.reviewEffort === 'inherit'
      ? `${routing.live_toml.model_reasoning_effort || 'default'} (继承 config.toml)`
      : cfg.reviewEffort,
    account_a_quota: routing.account_a_quota,
    provider_routing: {
      failover_enabled: routing.failover_enabled,
      mid_task_failover_enabled: routing.mid_task_failover_enabled,
      quota_reserve_primary_pct: routing.quota_reserve_primary_pct,
      quota_reserve_weekly_pct: routing.quota_reserve_weekly_pct,
      auto_fallback_model_on_exhausted: routing.auto_fallback_model_on_exhausted,
      fallback_model: routing.fallback_model || null,
      primary: routing.primary ? {
        id: routing.primary.id,
        name: routing.primary.name,
        base_url: routing.primary.base_url,
        cooldown: routing.primary.cooldown,
      } : null,
      fallbacks: routing.fallbacks.map(f => ({
        id: f.id,
        name: f.name,
        base_url: f.base_url,
        ready: f.ready,
        cooldown: f.cooldown,
      })),
      live_toml_model: routing.live_toml.model,
      live_toml_effort: routing.live_toml.model_reasoning_effort,
      live_toml_provider: routing.live_toml.provider_display_name,
    },
    preflight,
    node_version: process.version,
  };
}

export function getAccountAQuotaInfo() {
  return readAccountAQuota();
}

export function getAvailableProvidersSummary() {
  return loadCcSwitchProviders({ includeSecretMaterial: false });
}
