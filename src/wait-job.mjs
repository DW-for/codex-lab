#!/usr/bin/env node
/**
 * Zero-token background waiter for codex-lab jobs.
 * Watches the job metadata JSON file until the job reaches a terminal state
 * (done | blocked | failed | canceled) or timeout expires, then prints a
 * concise structured summary and exits so Antigravity wakes up automatically.
 *
 * Exit codes:
 *   0 = done
 *   2 = still running (timeout reached; Codex keeps running safely in MCP server)
 *   3 = failed
 *   4 = canceled
 *   5 = blocked (needs Antigravity Brain decision or human escalation)
 *   6 = stale-activity warning (zero new events for --stale-warn duration; Codex is STILL RUNNING safely)
 *   7 = detached (long remote training verified healthy in tmux & Codex session released to save quota; schedule timed SSH check-in!)
 */
import fs from 'node:fs';
import { getJobMetaPath, isPidAlive, readJob, readJobEvents } from './store.mjs';

function parseDurationSec(raw, fallbackSec = 0) {
  const s = String(raw || '').trim();
  const m = /^(\d+(?:\.\d+)?)(s|m|h)?$/i.exec(s);
  if (!m) return fallbackSec;
  const val = Number(m[1]);
  const unit = (m[2] || 's').toLowerCase();
  if (val <= 0) return 0;
  return Math.max(5, Math.round(unit === 'h' ? val * 3600 : unit === 'm' ? val * 60 : val));
}

function parseArgs(argv) {
  const ids = [];
  let timeoutSec = 21600; // default 6 hours
  let staleWarnSec = 0;   // 0 = disabled unless --stale-warn is passed
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--timeout' && argv[i + 1]) {
      timeoutSec = parseDurationSec(argv[++i], 21600) || 21600;
    } else if (arg === '--stale-warn' && argv[i + 1]) {
      staleWarnSec = parseDurationSec(argv[++i], 0);
    } else if (!arg.startsWith('-')) {
      ids.push(arg);
    }
  }
  return { ids, timeoutSec, staleWarnSec };
}

function isTerminal(job) {
  if (!job) return false;
  if (job.status !== 'running') return true;
  if (job.owner_pid && !isPidAlive(job.owner_pid)) return true;
  return false;
}

function getStaleSec(job) {
  if (!job || job.status !== 'running') return 0;
  const ref = Date.parse(job.last_event_at || job.updated_at || job.started_at || Date.now());
  return Math.max(0, Math.round((Date.now() - ref) / 1000));
}

function formatUsage(u) {
  if (!u) return null;
  const inp = u.input_tokens || 0;
  const cached = u.cached_input_tokens || 0;
  const out = u.output_tokens || 0;
  const hit = inp > 0 ? Math.round((cached / inp) * 100) : 0;
  return `in=${inp} (cached=${cached}, ${hit}%) | out=${out}`;
}

function formatJobReport(job) {
  const elapsed = job.duration_sec || Math.max(0, Math.round((Date.now() - Date.parse(job.started_at || Date.now())) / 1000));
  const failoverSummary = (job.failover_history || []).length
    ? job.failover_history.map(f => `${f.from_provider} -> ${f.to_provider} (${f.label})`).join('; ')
    : null;
  const usageStr = formatUsage(job.usage);

  const lines = [
    `=== CODEX LAB JOB REPORT ===`,
    `job_id: ${job.job_id}`,
    `status: ${String(job.status || 'unknown').toUpperCase()}`,
    `provider: ${job.provider_name || '-'} | model: ${job.model} | effort: ${job.effort}`,
    `mode: ${job.mode} | sandbox: ${job.sandbox}`,
    failoverSummary ? `provider_failover: ${failoverSummary}` : null,
    `cwd: ${job.cwd}`,
    job.remote_target ? `remote_target: ${job.remote_target}` : null,
    job.plan_id ? `plan_id: ${job.plan_id} | step_id: ${job.step_id || '-'}` : null,
    job.session_id ? `session_id: ${job.session_id}` : null,
    `duration_sec: ${elapsed} | commands: ${job.command_count || 0}`,
    usageStr ? `tokens: ${usageStr}` : null,
    job.remote_sessions?.length
      ? `remote_tmux: ${job.remote_sessions.map(r => `${r.session}${r.log ? ` (log: ${r.log})` : ''}`).join(', ')}`
      : null,
    job.touched_files?.length ? `touched_files: ${job.touched_files.slice(0, 15).join(', ')}` : null,
    job.local_changes?.length
      ? `local_changes (${job.local_changes.length}): ${job.local_changes.slice(0, 15).map(c => `${c.kind === 'added' ? '+' : '~'}${c.rel_path}`).join(', ')}`
      : null,
    job.artifacts?.length ? `artifacts: ${job.artifacts.map(a => a.rel_path).join(', ')}` : null,
    job.error ? `error: ${job.error}` : null,
  ].filter(Boolean);

  if (job.parsed_outcome) {
    const p = job.parsed_outcome;
    if (p.protocol_status) lines.push(`protocol_status: ${p.protocol_status}`);
    if (p.tmux_session) lines.push(`tmux_session: ${p.tmux_session}`);
    if (p.remote_log) lines.push(`remote_log: ${p.remote_log}`);
    if (p.remote_exit_file || job.remote_exit_file) lines.push(`remote_exit_file: ${p.remote_exit_file || job.remote_exit_file}`);
    if (job.estimated_min || p.estimated_min) lines.push(`estimated_min: ${job.estimated_min || p.estimated_min}`);
    if (job.check_after_min || p.check_after_min) lines.push(`check_after_min: ${job.check_after_min || p.check_after_min}`);
    if (job.next_check_at) lines.push(`next_check_at: ${job.next_check_at}`);
    if (job.status === 'detached') {
      const waitSec = Math.max(60, Math.round((job.check_after_min || p.check_after_min || 30) * 60));
      lines.push(`NEXT_ACTION: Codex session released cleanly to save quota! Call Antigravity schedule(DurationSeconds=${waitSec}) to wake up and run a quick 0-Codex-quota SSH probe (tmux has-session + tail remote_log + remote_exit_file). Only invoke Codex again when training finishes, errors out, or needs intervention.`);
    }
    if (p.blocker_reason) lines.push(`blocker_reason: ${p.blocker_reason}`);
    if (p.needs_human !== null && p.needs_human !== undefined) lines.push(`needs_human: ${p.needs_human}`);
    if (p.options?.length) {
      lines.push('options:');
      for (const opt of p.options) lines.push(`  - ${opt}`);
    }
  }

  lines.push('');
  if (job.result_text) {
    const text = job.result_text.length > 12000
      ? `...(truncated ${job.result_text.length - 12000} chars)...\n` + job.result_text.slice(-12000)
      : job.result_text;
    lines.push('--- CODEX FINAL RESPONSE ---', text);
  } else {
    const tail = readJobEvents(job.job_id, 15);
    lines.push('--- RECENT EVENTS ---', JSON.stringify(tail, null, 2));
  }
  return lines.join('\n');
}

async function main() {
  const { ids, timeoutSec, staleWarnSec } = parseArgs(process.argv.slice(2));
  if (ids.length === 0) {
    console.error('Usage: node wait-job.mjs <job_id> [job_id2 ...] [--timeout 21600|6h|30m] [--stale-warn 30m|0]');
    process.exit(1);
  }

  for (const id of ids) {
    if (!fs.existsSync(getJobMetaPath(id))) {
      console.error(`Job not found: ${id}`);
      process.exit(1);
    }
  }

  const deadline = Date.now() + timeoutSec * 1000;

  while (true) {
    const jobs = ids.map(id => readJob(id));
    const allDone = jobs.every(j => isTerminal(j));
    if (allDone) {
      for (const j of jobs) {
        console.log(formatJobReport(j));
        if (jobs.length > 1) console.log('');
      }
      if (jobs.some(j => j.status === 'blocked')) process.exit(5);
      if (jobs.some(j => j.status === 'failed')) process.exit(3);
      if (jobs.some(j => j.status === 'canceled')) process.exit(4);
      if (jobs.some(j => j.status === 'detached')) process.exit(7);
      process.exit(0);
    }

    if (staleWarnSec > 0) {
      const staleJobs = jobs.filter(j => !isTerminal(j) && getStaleSec(j) >= staleWarnSec);
      if (staleJobs.length > 0) {
        const summary = staleJobs.map(j => ({
          job_id: j.job_id,
          status: j.status,
          provider: j.provider_name || null,
          model: j.model,
          stale_sec: getStaleSec(j),
          elapsed_sec: Math.max(0, Math.round((Date.now() - Date.parse(j.started_at || Date.now())) / 1000)),
          commands: j.command_count || 0,
          remote_sessions: j.remote_sessions || [],
          last_activity: j.last_activity,
        }));
        console.log('=== STALE ACTIVITY WARNING (Codex is STILL RUNNING safely; inspect codex_log before deciding) ===');
        console.log(JSON.stringify(summary, null, 2));
        process.exit(6);
      }
    }

    if (Date.now() >= deadline) {
      const summary = jobs.map(j => ({
        job_id: j.job_id,
        status: j.status,
        provider: j.provider_name || null,
        model: j.model,
        stale_sec: getStaleSec(j),
        elapsed_sec: Math.max(0, Math.round((Date.now() - Date.parse(j.started_at || Date.now())) / 1000)),
        commands: j.command_count || 0,
        remote_sessions: j.remote_sessions || [],
        last_activity: j.last_activity,
      }));
      console.log('=== WAIT TIMEOUT (Codex is STILL RUNNING safely in background) ===');
      console.log(JSON.stringify(summary, null, 2));
      process.exit(2);
    }

    await new Promise(resolve => setTimeout(resolve, 2000));
  }
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
