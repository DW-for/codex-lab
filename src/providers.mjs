import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  atomicWriteJson,
  ensureDataDirs,
  getDataRoot,
  loadConfig,
  safeReadJson,
  saveConfig,
} from './store.mjs';

export function getGlobalCodexDir() {
  return path.join(os.homedir(), '.codex');
}

export function getCcSwitchDbPath() {
  return path.join(os.homedir(), '.cc-switch', 'cc-switch.db');
}

export function getProviderStatePath() {
  return path.join(getDataRoot(), 'provider-state.json');
}

export function getRuntimeHomesRoot() {
  return path.join(getDataRoot(), 'runtime-homes');
}

/**
 * Lightweight parser for top-level keys and [model_providers.<id>] in Codex config.toml.
 * Never returns secrets.
 */
export function parseCodexTomlSummary(tomlText) {
  const raw = String(tomlText || '');
  const lines = raw.split(/\r?\n/);
  let currentSection = '';
  const top = {};
  const providers = {};

  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const secMatch = /^\[([^\]]+)\]$/.exec(line);
    if (secMatch) {
      currentSection = secMatch[1].trim();
      continue;
    }
    const kvMatch = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
    if (!kvMatch) continue;
    const key = kvMatch[1].trim();
    let val = kvMatch[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    } else if (val === 'true') {
      val = true;
    } else if (val === 'false') {
      val = false;
    }

    if (!currentSection) {
      top[key] = val;
    } else if (currentSection.startsWith('model_providers.')) {
      const provKey = currentSection.slice('model_providers.'.length).trim();
      if (!providers[provKey]) providers[provKey] = {};
      if (!/api_key|token|secret/i.test(key)) {
        providers[provKey][key] = val;
      }
    }
  }

  const activeProvKey = typeof top.model_provider === 'string' ? top.model_provider : 'openai';
  const activeProvBlock = providers[activeProvKey] || {};
  return {
    model: typeof top.model === 'string' ? top.model : '',
    model_reasoning_effort: typeof top.model_reasoning_effort === 'string' ? top.model_reasoning_effort : '',
    model_provider: activeProvKey,
    provider_display_name: activeProvBlock.name || activeProvKey,
    base_url: typeof activeProvBlock.base_url === 'string' ? activeProvBlock.base_url : '',
    wire_api: typeof activeProvBlock.wire_api === 'string' ? activeProvBlock.wire_api : '',
    supports_websockets: activeProvBlock.supports_websockets,
  };
}

export function readLiveCodexTomlInfo() {
  const tomlPath = path.join(getGlobalCodexDir(), 'config.toml');
  try {
    const raw = fs.readFileSync(tomlPath, 'utf8');
    return { exists: true, path: tomlPath, ...parseCodexTomlSummary(raw) };
  } catch {
    return {
      exists: false,
      path: tomlPath,
      model: '',
      model_reasoning_effort: '',
      model_provider: '',
      provider_display_name: '',
      base_url: '',
      wire_api: '',
    };
  }
}

/**
 * Read available Codex model slugs from ~/.codex/models_cache.json for dropdowns & fallback suggestions.
 */
export function listAvailableCodexModels() {
  const cachePath = path.join(getGlobalCodexDir(), 'models_cache.json');
  try {
    if (fs.existsSync(cachePath)) {
      const data = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (Array.isArray(data?.models)) {
        return data.models
          .filter(m => m && m.slug && m.visibility !== 'hide')
          .map(m => ({
            slug: String(m.slug),
            display_name: String(m.display_name || m.slug),
            default_effort: m.default_reasoning_level || '',
          }));
      }
    }
  } catch { /* ignore */ }
  return [
    { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', default_effort: 'low' },
    { slug: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra', default_effort: 'low' },
    { slug: 'gpt-6.1-sol', display_name: 'GPT-6.1-Sol', default_effort: 'low' },
    { slug: 'gpt-6.1-terra', display_name: 'GPT-6.1 Terra', default_effort: 'low' },
    { slug: 'gpt-6-sol', display_name: 'GPT-6-Sol', default_effort: 'medium' },
  ];
}

/**
 * Read ground-truth OpenAI Official (Account A) quota telemetry from local ~/.codex/sessions/ rollout JSONL files.
 * Zero network calls, zero token consumption, instant (<20ms).
 * Automatically resets expired windows when current time passes resets_at.
 */
export function readAccountAQuota({ maxFiles = 18 } = {}) {
  const sessRoot = path.join(getGlobalCodexDir(), 'sessions');
  if (!fs.existsSync(sessRoot)) {
    return { available: false, reason: 'sessions directory not found' };
  }

  // Collect recent rollout files efficiently by walking newest year/month/day dirs first
  const candidates = [];
  const listDesc = (dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => b.name.localeCompare(a.name));
    } catch { return []; }
  };

  for (const yr of listDesc(sessRoot)) {
    if (!yr.isDirectory()) continue;
    const yrPath = path.join(sessRoot, yr.name);
    for (const mo of listDesc(yrPath)) {
      if (!mo.isDirectory()) continue;
      const moPath = path.join(yrPath, mo.name);
      for (const dy of listDesc(moPath)) {
        if (!dy.isDirectory()) continue;
        const dyPath = path.join(moPath, dy.name);
        for (const f of listDesc(dyPath)) {
          if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
          const full = path.join(dyPath, f.name);
          try {
            const st = fs.statSync(full);
            candidates.push({ full, mtime: st.mtimeMs });
          } catch { /* ignore */ }
        }
        if (candidates.length >= maxFiles * 2) break;
      }
      if (candidates.length >= maxFiles * 2) break;
    }
    if (candidates.length >= maxFiles * 2) break;
  }

  candidates.sort((a, b) => b.mtime - a.mtime);

  let newest = null;
  for (const item of candidates.slice(0, maxFiles)) {
    let raw;
    try {
      // Read tail 256KB at most so huge sessions stay instant
      const st = fs.statSync(item.full);
      const readLen = Math.min(st.size, 256 * 1024);
      const fd = fs.openSync(item.full, 'r');
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, Math.max(0, st.size - readLen));
      fs.closeSync(fd);
      raw = buf.toString('utf8');
    } catch { continue; }

    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (!line.includes('"rate_limits"')) continue;
      try {
        const obj = JSON.parse(line);
        const rl = obj?.payload?.rate_limits;
        if (rl && (rl.primary || rl.secondary)) {
          const ts = Date.parse(obj.timestamp || 0) || item.mtime;
          if (!newest || ts > newest.ts) {
            newest = { ts, timestamp: obj.timestamp || new Date(ts).toISOString(), file: path.basename(item.full), rl };
          }
          break;
        }
      } catch { /* partial line at chunk head, skip */ }
    }
  }

  if (!newest) {
    return { available: false, reason: 'no rate_limits telemetry found in recent Codex sessions' };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const normalizeWindow = (win) => {
    if (!win) return null;
    const resetsAt = Number(win.resets_at || 0);
    const expired = resetsAt > 0 && nowSec >= resetsAt;
    const rawUsed = Number(win.used_percent ?? 0);
    const usedPct = expired ? 0 : Math.max(0, Math.min(100, rawUsed));
    const remPct = Math.max(0, Math.min(100, Number((100 - usedPct).toFixed(1))));
    return {
      window_minutes: Number(win.window_minutes || 0),
      used_percent: usedPct,
      remaining_percent: remPct,
      resets_at: resetsAt || null,
      resets_at_iso: resetsAt ? new Date(resetsAt * 1000).toISOString() : null,
      resets_in_sec: resetsAt && !expired ? Math.max(0, resetsAt - nowSec) : 0,
      window_reset_passed: expired,
    };
  };

  const primaryWin = normalizeWindow(newest.rl.primary);
  const secondaryWin = normalizeWindow(newest.rl.secondary);
  const cfg = loadConfig();
  const reserve5h = Math.max(0, Number(cfg.quotaReservePrimaryPct ?? 10));
  const reserveWeekly = Math.max(0, Number(cfg.quotaReserveWeeklyPct ?? 5));

  const low5h = Boolean(primaryWin && !primaryWin.window_reset_passed && reserve5h > 0 && primaryWin.remaining_percent <= reserve5h);
  const lowWeekly = Boolean(secondaryWin && !secondaryWin.window_reset_passed && reserveWeekly > 0 && secondaryWin.remaining_percent <= reserveWeekly);
  const reachedType = newest.rl.rate_limit_reached_type || null;

  let lowReason = null;
  if (low5h) {
    lowReason = `5 小时剩余额度仅 ${primaryWin.remaining_percent}%（≤ 保留阈值 ${reserve5h}%）`;
  } else if (lowWeekly) {
    lowReason = `每周剩余额度仅 ${secondaryWin.remaining_percent}%（≤ 保留阈值 ${reserveWeekly}%）`;
  } else if (reachedType && primaryWin && !primaryWin.window_reset_passed) {
    lowReason = `已触发官方限流标记 (${reachedType})`;
  }

  return {
    available: true,
    plan_type: newest.rl.plan_type || 'unknown',
    limit_id: newest.rl.limit_id || 'codex',
    observed_at: newest.timestamp,
    observed_age_sec: Math.max(0, Math.floor((Date.now() - newest.ts) / 1000)),
    source_file: newest.file,
    primary_5h: primaryWin,
    secondary_weekly: secondaryWin,
    credits: newest.rl.credits || null,
    reserve_primary_pct: reserve5h,
    reserve_weekly_pct: reserveWeekly,
    low_quota_triggered: Boolean(lowReason),
    low_quota_reason: lowReason,
  };
}

/**
 * Read Codex providers from ~/.cc-switch/cc-switch.db in strict read-only mode.
 * Never returns raw API keys unless includeSecretMaterial=true (strictly internal spawn use).
 */
export function loadCcSwitchProviders({ includeSecretMaterial = false } = {}) {
  const dbPath = getCcSwitchDbPath();
  if (!fs.existsSync(dbPath)) return [];
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare(
      "SELECT id, name, is_current, sort_index, category, website_url, settings_config FROM providers WHERE app_type = 'codex' ORDER BY sort_index ASC, id ASC"
    ).all();

    return rows.map((r) => {
      let sc = {};
      try { sc = JSON.parse(r.settings_config || '{}'); } catch { sc = {}; }
      const tomlInfo = parseCodexTomlSummary(sc.config || '');
      const authObj = sc.auth && typeof sc.auth === 'object' ? sc.auth : {};
      const hasApiKey = Boolean(authObj.OPENAI_API_KEY && String(authObj.OPENAI_API_KEY).trim());
      const isOfficial = r.category === 'official' || r.id === 'codex-official';

      const base = {
        id: String(r.id),
        name: String(r.name || r.id),
        is_current: Boolean(r.is_current),
        sort_index: Number(r.sort_index ?? 999),
        category: r.category || (isOfficial ? 'official' : 'relay'),
        is_official: isOfficial,
        has_api_key: hasApiKey,
        base_url: tomlInfo.base_url || (isOfficial ? 'https://chatgpt.com/backend-api/codex' : ''),
        configured_model: tomlInfo.model || '',
        configured_effort: tomlInfo.model_reasoning_effort || '',
        ready: isOfficial ? true : hasApiKey,
      };
      if (includeSecretMaterial) {
        base._auth = authObj;
        base._rawConfig = String(sc.config || '');
      }
      return base;
    });
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

// --- Provider Cooldown State ---

export function loadProviderState() {
  ensureDataDirs();
  const state = safeReadJson(getProviderStatePath(), { cooldowns: {}, stats: {} });
  if (!state.cooldowns) state.cooldowns = {};
  if (!state.stats) state.stats = {};
  return state;
}

export function saveProviderState(state) {
  ensureDataDirs();
  atomicWriteJson(getProviderStatePath(), state);
  return state;
}

export function getActiveCooldown(providerId) {
  if (!providerId) return null;
  const state = loadProviderState();
  const entry = state.cooldowns[providerId];
  if (!entry || !entry.until) return null;
  const untilMs = Date.parse(entry.until);
  if (!Number.isFinite(untilMs) || untilMs <= Date.now()) {
    delete state.cooldowns[providerId];
    saveProviderState(state);
    return null;
  }
  return {
    ...entry,
    remaining_sec: Math.max(1, Math.ceil((untilMs - Date.now()) / 1000)),
  };
}

export function recordProviderCooldown(providerId, { reasonType, detail, resetAtEpochSec = null }) {
  if (!providerId) return null;
  const cfg = loadConfig();
  const state = loadProviderState();
  const nowMs = Date.now();
  let untilMs;

  if (reasonType === 'quota' && resetAtEpochSec && resetAtEpochSec * 1000 > nowMs + 10000) {
    const maxCapMs = nowMs + Math.max(5, Number(cfg.quotaCooldownMin || 60)) * 60 * 1000;
    untilMs = Math.min(resetAtEpochSec * 1000, maxCapMs);
  } else if (reasonType === 'quota') {
    untilMs = nowMs + Math.max(5, Number(cfg.quotaCooldownMin || 60)) * 60 * 1000;
  } else {
    untilMs = nowMs + Math.max(1, Number(cfg.capacityCooldownMin || 3)) * 60 * 1000;
  }

  state.cooldowns[providerId] = {
    reason_type: reasonType,
    detail: String(detail || '').slice(0, 300),
    since: new Date(nowMs).toISOString(),
    until: new Date(untilMs).toISOString(),
  };
  saveProviderState(state);
  return getActiveCooldown(providerId);
}

export function clearProviderCooldown(providerId = null) {
  const state = loadProviderState();
  if (providerId) {
    delete state.cooldowns[providerId];
  } else {
    state.cooldowns = {};
  }
  saveProviderState(state);
  return state;
}

export function recordProviderOutcome(providerId, ok) {
  if (!providerId) return;
  const state = loadProviderState();
  const cur = state.stats[providerId] || { ok: 0, fail: 0, last_used_at: null };
  if (ok) cur.ok += 1;
  else cur.fail += 1;
  cur.last_used_at = new Date().toISOString();
  state.stats[providerId] = cur;
  if (ok && state.cooldowns[providerId]) {
    delete state.cooldowns[providerId];
  }
  saveProviderState(state);
}

/**
 * Resolve effective failover routing config + Account A live quota telemetry.
 */
export function getEffectiveProviderRouting() {
  const cfg = loadConfig();
  const ccProviders = loadCcSwitchProviders({ includeSecretMaterial: false });
  const liveToml = readLiveCodexTomlInfo();
  const accountAQuota = readAccountAQuota();

  const currentCc = ccProviders.find(p => p.is_current) || null;
  let primaryId = cfg.primaryProviderId || 'active';
  let primaryProvider = null;

  if (primaryId === 'active') {
    primaryProvider = currentCc || ccProviders.find(p => p.is_official) || null;
  } else {
    primaryProvider = ccProviders.find(p => p.id === primaryId || p.name === primaryId) || currentCc;
  }

  let fallbackIds = Array.isArray(cfg.fallbackProviderIds) ? cfg.fallbackProviderIds : null;
  if (fallbackIds === null) {
    fallbackIds = ccProviders
      .filter(p => (!primaryProvider || p.id !== primaryProvider.id) && p.has_api_key)
      .map(p => p.id);
    if (fallbackIds.length > 0) {
      saveConfig({ fallbackProviderIds: fallbackIds });
    }
  }

  const fallbackProviders = fallbackIds
    .map(fid => ccProviders.find(p => p.id === fid || p.name === fid))
    .filter(p => p && (!primaryProvider || p.id !== primaryProvider.id));

  const state = loadProviderState();
  const enrich = (p) => ({
    ...p,
    cooldown: getActiveCooldown(p.id),
    stats: state.stats[p.id] || { ok: 0, fail: 0, last_used_at: null },
  });

  return {
    failover_enabled: cfg.failoverEnabled !== false,
    mid_task_failover_enabled: cfg.midTaskFailoverEnabled !== false,
    capacity_cooldown_min: Number(cfg.capacityCooldownMin ?? 3),
    quota_cooldown_min: Number(cfg.quotaCooldownMin ?? 60),
    quota_reserve_primary_pct: Number(cfg.quotaReservePrimaryPct ?? 10),
    quota_reserve_weekly_pct: Number(cfg.quotaReserveWeeklyPct ?? 5),
    auto_fallback_model_on_exhausted: cfg.autoFallbackModelOnExhausted !== false,
    fallback_model: String(cfg.fallbackModel || 'gpt-6.2-astra'),
    fallback_models: Array.isArray(cfg.fallbackModels) && cfg.fallbackModels.length
      ? cfg.fallbackModels.map(String).filter(Boolean)
      : (cfg.fallbackModel ? [String(cfg.fallbackModel)] : ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-sol']),
    primary_provider_setting: primaryId,
    primary: primaryProvider ? enrich(primaryProvider) : null,
    fallbacks: fallbackProviders.map(enrich),
    all_providers: ccProviders.map(enrich),
    account_a_quota: accountAQuota,
    available_models: listAvailableCodexModels(),
    live_toml: liveToml,
  };
}

/**
 * Build ordered provider attempt plan:
 * 1) Explicit provider override -> single target.
 * 2) Otherwise prioritize Account A unless:
 *    - Account A is in active cooldown (capacity/quota), OR
 *    - Account A is official AND local quota telemetry shows remaining % <= configured reserve threshold!
 *    In both cases, proactively route straight to Provider B (same model) and keep A untouched until reset.
 */
export function buildAttemptPlan({ requestedProvider = '', includeFallbacksAfterRequested = false } = {}) {
  const routing = getEffectiveProviderRouting();
  const fullProviders = loadCcSwitchProviders({ includeSecretMaterial: true });
  const findFull = (idOrName) => fullProviders.find(p => p.id === idOrName || p.name === idOrName) || null;

  if (requestedProvider && requestedProvider !== 'auto') {
    const p = findFull(requestedProvider);
    if (p) {
      const chain = [p];
      if (includeFallbacksAfterRequested && routing.failover_enabled) {
        for (const fb of routing.fallbacks) {
          const fullFb = findFull(fb.id);
          if (fullFb && !chain.some(c => c.id === fullFb.id)) chain.push(fullFb);
        }
        if (routing.primary) {
          const fullPri = findFull(routing.primary.id);
          if (fullPri && !chain.some(c => c.id === fullPri.id) && !getActiveCooldown(fullPri.id)) {
            chain.push(fullPri);
          }
        }
      }
      return { attempts: chain, skipped_primary: null, routing };
    }
  }

  const chain = [];
  let skippedPrimary = null;

  if (routing.primary) {
    const fullPrimary = findFull(routing.primary.id);
    if (fullPrimary) {
      const cd = getActiveCooldown(fullPrimary.id);
      const lowQuotaSkip = Boolean(
        fullPrimary.is_official &&
        routing.failover_enabled &&
        routing.fallbacks.length > 0 &&
        routing.account_a_quota?.available &&
        routing.account_a_quota.low_quota_triggered
      );

      if (cd && routing.failover_enabled && routing.fallbacks.length > 0) {
        skippedPrimary = {
          id: fullPrimary.id,
          name: fullPrimary.name,
          reason: cd.reason_type === 'quota' ? 'quota_cooldown' : 'capacity_cooldown',
          detail: cd.detail,
          cooldown: cd,
        };
      } else if (lowQuotaSkip) {
        skippedPrimary = {
          id: fullPrimary.id,
          name: fullPrimary.name,
          reason: 'low_quota_reserve',
          detail: routing.account_a_quota.low_quota_reason,
          cooldown: {
            reason_type: 'quota',
            remaining_sec: routing.account_a_quota.primary_5h?.resets_in_sec || 1800,
          },
        };
      } else {
        chain.push(fullPrimary);
      }
    }
  }

  if (routing.failover_enabled) {
    for (const fb of routing.fallbacks) {
      const fullFb = findFull(fb.id);
      if (!fullFb) continue;
      if (chain.some(c => c.id === fullFb.id)) continue;
      chain.push(fullFb);
    }
  }

  if (chain.length === 0) {
    chain.push({
      id: 'local-default',
      name: routing.live_toml.provider_display_name || 'Local ~/.codex',
      is_current: true,
      is_official: true,
      has_api_key: false,
      base_url: routing.live_toml.base_url || '',
      configured_model: routing.live_toml.model || '',
      configured_effort: routing.live_toml.model_reasoning_effort || '',
      ready: true,
      _auth: null,
      _rawConfig: '',
    });
  }

  return { attempts: chain, skipped_primary: skippedPrimary, routing };
}

const PROXY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
const DEFAULT_PROXY_BYPASS = 'localhost,127.0.0.1,::1';

function applyProxyToEnv(envObj, provider, cfg) {
  const proxyUrl = String(cfg?.proxyUrl ?? '').trim();
  const proxyBypass = String(cfg?.proxyBypass ?? DEFAULT_PROXY_BYPASS).trim() || 'localhost,127.0.0.1,::1';
  const proxyOnlyForOfficial = cfg?.proxyOnlyForOfficial !== false;
  const isOfficial = Boolean(!provider || provider.is_official || provider.id === 'local-default');

  if (!proxyUrl) {
    return envObj;
  }

  if (proxyOnlyForOfficial && !isOfficial) {
    for (const k of PROXY_ENV_KEYS) delete envObj[k];
    return envObj;
  }

  for (const k of PROXY_ENV_KEYS) envObj[k] = proxyUrl;
  envObj.NO_PROXY = proxyBypass;
  envObj.no_proxy = proxyBypass;
  if (cfg?.proxyForceHttp1) {
    envObj.GODEBUG = 'http2client=0';
  }
  return envObj;
}

export function prepareProviderExecutionEnv(provider, { authorizedDirs = [] } = {}) {
  const cfg = loadConfig();
  const baseEnv = applyProxyToEnv({
    ...process.env,
    RUST_LOG: 'codex_core::responses_retry=warn,codex_api=warn',
  }, provider, cfg);

  if (!provider || provider.is_current || provider.id === 'local-default' || (provider.is_official && !provider.has_api_key)) {
    return {
      env: baseEnv,
      codexHome: getGlobalCodexDir(),
      isolated: false,
    };
  }

  const safeId = String(provider.id).replace(/[^a-zA-Z0-9._-]/g, '_');
  const homeDir = path.join(getRuntimeHomesRoot(), safeId);
  fs.mkdirSync(homeDir, { recursive: true });

  const authPath = path.join(homeDir, 'auth.json');
  if (provider._auth && Object.keys(provider._auth).length > 0) {
    fs.writeFileSync(authPath, JSON.stringify(provider._auth, null, 2), { encoding: 'utf8', mode: 0o600 });
  }

  let rawToml = String(provider._rawConfig || '').trim();
  rawToml = rawToml.replace(/\r?\n\[mcp_servers\.node_repl(?:\.[^\]]+)?\][\s\S]*?(?=\r?\n\[|$)/g, '');
  rawToml = rawToml.replace(/\r?\n\[mcp_servers\.agentmemory(?:\.[^\]]+)?\][\s\S]*?(?=\r?\n\[|$)/g, '');
  rawToml = rawToml.replace(/^\s*notify\s*=.*$/gm, '');

  const extraLines = [''];
  if (!/\[sandbox_workspace_write\]/i.test(rawToml)) {
    extraLines.push('[sandbox_workspace_write]', 'network_access = true', '');
  }
  if (!/\[windows\]/i.test(rawToml)) {
    extraLines.push('[windows]', 'sandbox = "elevated"', '');
  }
  for (const dir of authorizedDirs) {
    if (!dir) continue;
    const normKey = dir.toLowerCase();
    if (!rawToml.toLowerCase().includes(normKey)) {
      extraLines.push(`[projects.'${dir.replace(/'/g, "''")}']`, 'trust_level = "trusted"', '');
    }
  }

  const configPath = path.join(homeDir, 'config.toml');
  fs.writeFileSync(configPath, rawToml + '\n' + extraLines.join('\n'), 'utf8');

  return {
    env: {
      ...baseEnv,
      CODEX_HOME: homeDir,
      ...(provider._auth?.OPENAI_API_KEY ? { OPENAI_API_KEY: String(provider._auth.OPENAI_API_KEY) } : {}),
    },
    codexHome: homeDir,
    isolated: true,
  };
}

export function classifyFailoverTrigger(text) {
  const s = String(text || '');
  if (!s) return null;

  let resetAtEpochSec = null;
  const epochMatch = /"resets_at"\s*:\s*(\d{9,12})/i.exec(s);
  if (epochMatch) resetAtEpochSec = Number(epochMatch[1]);

  if (
    /usage_limit_reached|usage limit|rate_limit_exceeded|rate limit reached|rate_limit_reached|too many requests|\b429\b|insufficient_quota|quota exceeded|out of credits|credit balance|limit reached|exceeded your current quota/i.test(s)
  ) {
    return {
      reasonType: 'quota',
      label: '额度耗尽/限流',
      detail: s.trim().slice(0, 260),
      resetAtEpochSec,
    };
  }

  if (
    /selected model is at capacity|at capacity|model_overloaded|server_is_overloaded|overloaded|high demand|\b503\b|\b529\b|service unavailable|temporarily unavailable/i.test(s)
  ) {
    return {
      reasonType: 'capacity',
      label: '模型高负载',
      detail: s.trim().slice(0, 260),
      resetAtEpochSec: null,
    };
  }

  if (
    /model_not_found|model .* does not exist|unsupported model|invalid model|unknown model|not available for your/i.test(s)
  ) {
    return {
      reasonType: 'model_unsupported',
      label: '该供应商不支持此模型',
      detail: s.trim().slice(0, 260),
      resetAtEpochSec: null,
    };
  }

  if (
    /bad gateway|gateway timeout|\b502\b|\b504\b|econnreset|etimedout|connection reset|upstream request failed/i.test(s)
  ) {
    return {
      reasonType: 'transient',
      label: '上游网络/网关异常',
      detail: s.trim().slice(0, 260),
      resetAtEpochSec: null,
    };
  }

  return null;
}

export function runEnvironmentPreflight(workspace = '') {
  const checks = [];

  let sshPath = null;
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', ['ssh'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    sshPath = out.split(/\r?\n/)[0]?.trim() || null;
  } catch { /* ignore */ }
  checks.push({
    name: 'ssh_cli',
    ok: Boolean(sshPath),
    detail: sshPath || '未在 PATH 中找到 ssh，远程服务器连接将不可用',
  });

  const sshDir = path.join(os.homedir(), '.ssh');
  let sshFiles = [];
  try {
    if (fs.existsSync(sshDir)) {
      sshFiles = fs.readdirSync(sshDir).filter(f => !f.startsWith('.'));
    }
  } catch { /* ignore */ }
  checks.push({
    name: 'ssh_keys',
    ok: sshFiles.length > 0,
    detail: sshFiles.length > 0
      ? `~/.ssh 存在 ${sshFiles.length} 个文件（${sshFiles.slice(0, 5).join(', ')}）`
      : '~/.ssh 目录为空或不存在（如使用密码或远程端口转发可忽略）',
  });

  if (process.platform === 'win32') {
    let svcRunning = false;
    try {
      const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq codex-windows-sandbox-service.exe', '/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
        timeout: 4000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      svcRunning = /codex-windows-sandbox-service\.exe/i.test(out);
    } catch { /* ignore */ }
    checks.push({
      name: 'windows_sandbox_service',
      ok: svcRunning,
      detail: svcRunning
        ? 'codex-windows-sandbox-service 正在运行（workspace-write 本地目录隔离可用）'
        : '未检测到 codex-windows-sandbox-service 进程（如遇沙箱报错可先打开 Codex 桌面端或使用 remote-ssh 模式）',
    });

    // Check if ~/.ssh is restricted solely to Administrator/SYSTEM while ssh-agent is stopped
    if (sshFiles.length > 0) {
      let sshAgentRunning = false;
      try {
        const scOut = execFileSync('sc.exe', ['query', 'ssh-agent'], {
          encoding: 'utf8',
          timeout: 3000,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        sshAgentRunning = /RUNNING/i.test(scOut);
      } catch { /* ignore */ }

      let restrictedSshAcl = false;
      try {
        const aclOut = execFileSync('icacls', [sshDir], {
          encoding: 'utf8',
          timeout: 3000,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        const principalLines = aclOut.replace(sshDir, '').replace(/C:\\Users\\[^\s]+/gi, '');
        const hasBroadRead = /(?:BUILTIN\\Users|NT AUTHORITY\\Authenticated Users|\bEveryone\b|CodexSandbox)/i.test(principalLines);
        restrictedSshAcl = !hasBroadRead;
      } catch { /* ignore */ }

      checks.push({
        name: 'ssh_sandbox_acl',
        ok: sshAgentRunning || !restrictedSshAcl,
        detail: sshAgentRunning
          ? 'Windows ssh-agent 服务已运行，沙箱内可通过 ssh-agent 认证远程服务器'
          : restrictedSshAcl
            ? '~/.ssh 目录权限仅限当前管理员账户且 ssh-agent 未启动：在 Windows workspace-write 沙箱内读取私钥可能触发 Permission denied；跑远程 GPU 实验时若遇私钥被拒，请将该步切为 sandbox="remote-ssh"（或启用 ssh-agent）'
            : '~/.ssh 权限兼容受限读取',
      });
    }
  }

  const cfg = loadConfig();
  const proxyUrl = String(cfg.proxyUrl || '').trim();
  if (proxyUrl) {
    let proxyOk = false;
    let proxyDetail = '';
    try {
      const u = new URL(proxyUrl);
      const host = u.hostname || '127.0.0.1';
      const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
      const probeCode = `const net=require('net');const s=net.createConnection({host:${JSON.stringify(host)},port:${port}});const t=setTimeout(()=>{s.destroy();process.exit(2);},700);s.on('connect',()=>{clearTimeout(t);s.end();process.exit(0);});s.on('error',()=>{clearTimeout(t);process.exit(1);});`;
      execFileSync(process.execPath, ['-e', probeCode], { timeout: 1500, stdio: 'ignore' });
      proxyOk = true;
      proxyDetail = cfg.proxyOnlyForOfficial !== false
        ? `本机免 TUN 代理 ${proxyUrl} 在线（官方主账号 A 走代理，中转站 B 与远程 SSH 自动直连）`
        : `本机免 TUN 代理 ${proxyUrl} 在线（所有供应商走代理，绕过列表内域名直连）`;
    } catch {
      proxyOk = false;
      proxyDetail = `本机免 TUN 代理 ${proxyUrl} 未监听，请先在后台启动 Clash Verge（无需开 TUN 和系统代理）`;
    }
    checks.push({ name: 'proxy_port', ok: proxyOk, detail: proxyDetail });
  }

  if (workspace && typeof workspace === 'string' && workspace.trim()) {
    try {
      const ws = path.resolve(workspace.trim());
      const exists = fs.existsSync(ws) && fs.statSync(ws).isDirectory();
      if (!exists) {
        checks.push({ name: 'workspace', ok: false, detail: `工作区不存在: ${ws}` });
      } else {
        const probeFile = path.join(ws, `.codex-lab-probe-${process.pid}.tmp`);
        fs.writeFileSync(probeFile, 'ok', 'utf8');
        fs.unlinkSync(probeFile);
        const isUnderTemp = /\\AppData\\Local\\Temp/i.test(ws);
        checks.push({
          name: 'workspace',
          ok: !isUnderTemp,
          detail: isUnderTemp
            ? `工作区位于系统 Temp 目录（${ws}），Windows elevated 沙箱可能拒绝受限用户写入，建议改用正常项目目录`
            : `工作区可正常读写：${ws}`,
        });
      }
    } catch (err) {
      checks.push({ name: 'workspace', ok: false, detail: `工作区读写检测失败: ${err.message}` });
    }
  }

  return checks;
}
