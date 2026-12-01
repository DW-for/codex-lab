#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  canonicalizePath,
  computePlanSummary,
  getJobEventsPath,
  getJobMetaPath,
  getJobRawLogPath,
  getPlanPath,
  listJobs,
  listPlans,
  loadConfig,
  normalizeComparePath,
  readJob,
  readJobEvents,
  saveConfig,
  PLUGIN_NAME,
  PLUGIN_VERSION,
} from '../store.mjs';
import { cancelCodexJob, getHealthInfo, handoffCodexJob } from '../runner.mjs';
import { clearProviderCooldown, getEffectiveProviderRouting, runEnvironmentPreflight } from '../providers.mjs';
import { checkForUpdates, getCachedUpdateState, performSelfUpdate } from '../updater.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = path.join(__dirname, 'ui.html');
const BIND_HOST = '127.0.0.1';

const ARTIFACT_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.pdf': 'application/pdf',
};

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function isAuthorized(req, url, expectedToken) {
  if (!expectedToken) return true;
  const headerToken = req.headers['x-sidecar-token'] || req.headers['x-antigravity-sidecar-token'] || '';
  const queryToken = url.searchParams.get('token') || '';
  return safeEqual(headerToken, expectedToken) || safeEqual(queryToken, expectedToken);
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk.toString('utf8');
      if (raw.length > 1024 * 1024) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

let cachedBinaryHealth = null;
let cachedBinaryHealthAt = 0;

function getFastHealth() {
  const now = Date.now();
  if (!cachedBinaryHealth || now - cachedBinaryHealthAt > 30000) {
    const full = getHealthInfo();
    cachedBinaryHealth = {
      codex_bin: full.codex_bin,
      codex_version: full.codex_version,
      codex_ready: full.codex_ready,
      node_version: full.node_version,
    };
    cachedBinaryHealthAt = now;
  }
  const routing = getEffectiveProviderRouting();
  const cfg = loadConfig();
  return {
    ...cachedBinaryHealth,
    effective_model: cfg.defaultModel || routing.live_toml.model || '(codex-default)',
    effective_effort: cfg.defaultEffort === 'inherit'
      ? (routing.live_toml.model_reasoning_effort || 'inherit')
      : cfg.defaultEffort,
    routing,
    config: cfg,
  };
}

function isPathInsideAny(targetPath, allowedDirs) {
  const normTarget = normalizeComparePath(targetPath);
  for (const dir of allowedDirs) {
    if (!dir) continue;
    const normDir = normalizeComparePath(dir);
    if (normTarget === normDir || normTarget.startsWith(normDir + path.sep) || normTarget.startsWith(normDir + '/')) {
      return true;
    }
  }
  return false;
}

function buildOverview({ workspace = null, scope = 'all' } = {}) {
  const wsFilter = scope === 'workspace' && workspace ? workspace : null;
  const rawPlans = listPlans({ workspace: wsFilter, limit: 30 });
  const jobs = listJobs({ workspace: wsFilter, limit: 80 });

  const plans = [];
  const allDecisions = [];
  for (const p of rawPlans) {
    const summary = computePlanSummary(p);
    plans.push({ ...p, summary });
    for (const d of summary.pendingHumanDecisions) allDecisions.push(d);
  }

  const jobCounts = { running: 0, detached: 0, done: 0, blocked: 0, failed: 0, canceled: 0 };
  const compactJobs = jobs.map(j => {
    if (Object.prototype.hasOwnProperty.call(jobCounts, j.status)) jobCounts[j.status] += 1;
    const elapsedSec = j.status === 'running'
      ? Math.max(0, Math.round((Date.now() - Date.parse(j.started_at || Date.now())) / 1000))
      : (j.duration_sec || 0);
    const staleSec = j.status === 'running'
      ? Math.max(0, Math.round((Date.now() - Date.parse(j.last_event_at || j.updated_at || j.started_at || Date.now())) / 1000))
      : 0;
    return {
      job_id: j.job_id,
      parent_job_id: j.parent_job_id,
      session_id: j.session_id,
      mode: j.mode,
      title: j.title,
      status: j.status,
      sandbox: j.sandbox,
      cwd: j.cwd,
      add_dirs: j.add_dirs || [],
      remote_target: j.remote_target || '',
      remote_sessions: j.remote_sessions || [],
      remote_exit_file: j.remote_exit_file || null,
      estimated_min: j.estimated_min || null,
      check_after_min: j.check_after_min || null,
      next_check_at: j.next_check_at || null,
      model: j.model,
      effort: j.effort,
      provider_id: j.provider_id || '',
      provider_name: j.provider_name || '',
      failover_history: j.failover_history || [],
      plan_id: j.plan_id,
      step_id: j.step_id,
      started_at: j.started_at,
      finished_at: j.finished_at,
      last_event_at: j.last_event_at || j.updated_at || j.started_at,
      elapsed_sec: elapsedSec,
      stale_sec: staleSec,
      command_count: j.command_count || 0,
      touched_files_count: (j.touched_files || []).length,
      local_changes_count: (j.local_changes || []).length,
      artifacts_count: (j.artifacts || []).length,
      usage: j.usage || null,
      last_activity: j.last_activity || '',
      error: j.error || null,
      blocker_reason: j.parsed_outcome?.blocker_reason || null,
      needs_human: j.parsed_outcome?.needs_human ?? null,
    };
  });

  const health = getFastHealth();
  return {
    ok: true,
    plugin: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    server_time: new Date().toISOString(),
    health,
    routing: health.routing,
    config: health.config,
    update: getCachedUpdateState(),
    counts: {
      running: jobCounts.running,
      detached: jobCounts.detached,
      done: jobCounts.done,
      blocked: jobCounts.blocked + jobCounts.failed,
      decisions: allDecisions.length,
    },
    plans,
    jobs: compactJobs,
    decisions: allDecisions,
  };
}

function deleteJobFiles(id) {
  for (const p of [getJobMetaPath(id), getJobEventsPath(id), getJobRawLogPath(id)]) {
    try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch { /* ignore */ }
  }
}

export function startMonitorServer({ port, token } = {}) {
  const listenPort = port !== undefined ? Number(port) : Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
  const expectedToken = token !== undefined ? String(token || '') : String(process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '');

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${BIND_HOST}`);
      if (!isAuthorized(req, url, expectedToken)) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      }

      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        const html = fs.readFileSync(UI_HTML_PATH, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        return res.end(html);
      }

      if (req.method === 'GET' && url.pathname === '/api/overview') {
        const scope = url.searchParams.get('scope') || 'all';
        const workspace = url.searchParams.get('workspace') || null;
        return sendJson(res, 200, buildOverview({ workspace, scope }));
      }

      if (req.method === 'GET' && url.pathname === '/api/job') {
        const id = String(url.searchParams.get('id') || '').trim();
        const tail = Number(url.searchParams.get('tail') || 100);
        if (!id) return sendJson(res, 400, { ok: false, error: 'Missing job id' });
        const job = readJob(id);
        if (!job) return sendJson(res, 404, { ok: false, error: 'Job not found' });
        const events = readJobEvents(id, tail);
        const elapsedSec = job.status === 'running'
          ? Math.max(0, Math.round((Date.now() - Date.parse(job.started_at || Date.now())) / 1000))
          : (job.duration_sec || 0);
        const staleSec = job.status === 'running'
          ? Math.max(0, Math.round((Date.now() - Date.parse(job.last_event_at || job.updated_at || job.started_at || Date.now())) / 1000))
          : 0;
        return sendJson(res, 200, { ok: true, job: { ...job, elapsed_sec: elapsedSec, stale_sec: staleSec }, events });
      }

      if (req.method === 'GET' && url.pathname === '/api/artifact') {
        const jobId = String(url.searchParams.get('job_id') || '').trim();
        const idx = Number(url.searchParams.get('index'));
        const job = readJob(jobId);
        if (!job || !Array.isArray(job.artifacts) || !Number.isInteger(idx) || idx < 0 || idx >= job.artifacts.length) {
          return sendJson(res, 404, { ok: false, error: 'Artifact not found' });
        }
        const art = job.artifacts[idx];
        const canonFile = canonicalizePath(art.path);
        const allowedDirs = [job.cwd, ...(job.add_dirs || [])];
        if (!isPathInsideAny(canonFile, allowedDirs) || !fs.existsSync(canonFile)) {
          return sendJson(res, 403, { ok: false, error: 'Artifact access denied' });
        }
        const ext = path.extname(canonFile).toLowerCase();
        const mime = ARTIFACT_MIME[ext];
        if (!mime) return sendJson(res, 400, { ok: false, error: 'Unsupported artifact type' });
        const data = fs.readFileSync(canonFile);
        res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' });
        return res.end(data);
      }

      if (req.method === 'POST' && url.pathname === '/api/settings') {
        const body = await readJsonBody(req);
        const allowed = [
          'defaultModel',
          'defaultEffort',
          'reviewEffort',
          'defaultSandbox',
          'failoverEnabled',
          'midTaskFailoverEnabled',
          'primaryProviderId',
          'fallbackProviderIds',
          'capacityCooldownMin',
          'quotaCooldownMin',
          'quotaReservePrimaryPct',
          'quotaReserveWeeklyPct',
          'autoFallbackModelOnExhausted',
          'fallbackModel',
          'fallbackModels',
          'staleWarnMin',
          'enableLocalChangeAudit',
          'proxyUrl',
          'proxyBypass',
          'proxyOnlyForOfficial',
          'proxyForceHttp1',
          'updateRepo',
          'autoCheckUpdates',
          'detachLongRemoteRuns',
          'detachThresholdMin',
        ];
        const patch = {};
        for (const k of allowed) {
          if (Object.prototype.hasOwnProperty.call(body, k)) patch[k] = body[k];
        }
        const next = saveConfig(patch);
        return sendJson(res, 200, { ok: true, config: next, routing: getEffectiveProviderRouting() });
      }

      if (req.method === 'POST' && url.pathname === '/api/update/check') {
        const update = checkForUpdates({ force: true });
        return sendJson(res, 200, { ok: !update.error, update, error: update.error || null });
      }

      if (req.method === 'POST' && url.pathname === '/api/update/apply') {
        const body = await readJsonBody(req);
        const runningJobs = listJobs({ limit: 50 }).filter(j => j.status === 'running');
        if (runningJobs.length > 0 && !body.force) {
          return sendJson(res, 409, {
            ok: false,
            error: `当前有 ${runningJobs.length} 个 Codex 任务正在运行，请等任务结束后再一键更新（避免影响进行中的进程）。`,
          });
        }
        const resUpd = performSelfUpdate();
        return sendJson(res, 200, { ...resUpd, update: getCachedUpdateState() });
      }

      if (req.method === 'POST' && url.pathname === '/api/job/handoff') {
        const body = await readJsonBody(req);
        const jobId = String(body.job_id || '').trim();
        if (!jobId) return sendJson(res, 400, { ok: false, error: 'Missing job_id' });
        const newJob = handoffCodexJob({
          jobId,
          provider: body.provider || 'auto',
          model: body.model || '',
          effort: body.effort || '',
          extraInstructions: body.extra_instructions || '',
          title: body.title || '',
        });
        return sendJson(res, 200, { ok: true, job: newJob });
      }

      if (req.method === 'POST' && url.pathname === '/api/cooldown/reset') {
        const body = await readJsonBody(req);
        clearProviderCooldown(body.provider_id || null);
        return sendJson(res, 200, { ok: true, routing: getEffectiveProviderRouting() });
      }

      if (req.method === 'POST' && url.pathname === '/api/preflight') {
        const body = await readJsonBody(req);
        const ws = String(body.workspace || '').trim();
        const checks = runEnvironmentPreflight(ws);
        cachedBinaryHealthAt = 0; // force fresh CLI probe
        const health = getFastHealth();
        return sendJson(res, 200, { ok: true, health, checks });
      }

      if (req.method === 'POST' && url.pathname === '/api/job/cancel') {
        const body = await readJsonBody(req);
        const id = String(body.job_id || '').trim();
        if (!id) return sendJson(res, 400, { ok: false, error: 'Missing job_id' });
        const result = cancelCodexJob(id);
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (req.method === 'POST' && url.pathname === '/api/job/delete') {
        const body = await readJsonBody(req);
        const id = String(body.job_id || '').trim();
        if (!id) return sendJson(res, 400, { ok: false, error: 'Missing job_id' });
        const job = readJob(id);
        if (job && job.status === 'running') {
          return sendJson(res, 409, { ok: false, error: 'Cannot delete a running job; cancel it first.' });
        }
        deleteJobFiles(id);
        return sendJson(res, 200, { ok: true, deleted: id });
      }

      if (req.method === 'POST' && url.pathname === '/api/jobs/cleanup') {
        const jobs = listJobs({ limit: 500 });
        let deleted = 0;
        for (const j of jobs) {
          if (j.status !== 'running') {
            deleteJobFiles(j.job_id);
            deleted += 1;
          }
        }
        return sendJson(res, 200, { ok: true, deleted });
      }

      if (req.method === 'POST' && url.pathname === '/api/plan/delete') {
        const body = await readJsonBody(req);
        const id = String(body.plan_id || '').trim();
        if (!id) return sendJson(res, 400, { ok: false, error: 'Missing plan_id' });
        const p = getPlanPath(id);
        try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch { /* ignore */ }
        return sendJson(res, 200, { ok: true, deleted: id });
      }

      sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || 'Internal error' });
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, BIND_HOST, () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : listenPort;
      process.stdout.write(`[codex-lab-sidecar] listening on ${BIND_HOST}:${actualPort}\n`);
      // Non-blocking background update check (never slows down startup or UI polling)
      const initTimer = setTimeout(() => {
        try {
          if (loadConfig().autoCheckUpdates !== false) checkForUpdates({ force: false });
        } catch { /* ignore */ }
      }, 4000);
      initTimer.unref?.();
      resolve({
        server,
        port: actualPort,
        close: () => new Promise(done => { clearTimeout(initTimer); server.closeAllConnections?.(); server.close(() => done()); }),
      });
    });
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const started = await startMonitorServer();
  const shutdown = () => { void started.close().then(() => { process.exitCode = 0; }); };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
