import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  atomicWriteJson,
  getDataRoot,
  loadConfig,
  safeReadJson,
  PLUGIN_NAME,
  PLUGIN_VERSION,
} from './store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__dirname, '..');
export const DEFAULT_UPDATE_REPO = 'DW-for/codex-lab';

const UPDATE_CACHE_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours
const RUNTIME_ENTRIES = [
  'plugin.json',
  'mcp_config.json',
  'README.md',
  'LICENSE',
  'assets',
  'rules',
  'skills',
  'sidecars',
  'src',
];

function getUpdateStatePath() {
  return path.join(getDataRoot(), 'update-state.json');
}

export function compareSemver(a, b) {
  const parse = (v) => String(v || '0.0.0')
    .trim()
    .replace(/^v/i, '')
    .split('-')[0]
    .split('.')
    .map(n => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}

function getCurlBinary() {
  return process.platform === 'win32' ? 'curl.exe' : 'curl';
}

function fetchTextWithOptionalProxy(url, { proxyUrl = '', timeoutSec = 10 } = {}) {
  const curlBin = getCurlBinary();
  const baseArgs = [
    '-fsSL',
    '--max-time', String(timeoutSec),
    '-H', 'User-Agent: codex-lab-updater',
    '-H', 'Accept: application/vnd.github+json',
  ];

  // Try configured proxy first if provided, then direct fallback
  const attempts = [];
  if (proxyUrl) attempts.push(['-x', proxyUrl, ...baseArgs, url]);
  attempts.push([...baseArgs, url]);

  let lastErr = null;
  for (const args of attempts) {
    try {
      return execFileSync(curlBin, args, {
        encoding: 'utf8',
        timeout: (timeoutSec + 3) * 1000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error(`Failed to fetch ${url}`);
}

function downloadFileWithOptionalProxy(url, outFile, { proxyUrl = '', timeoutSec = 45 } = {}) {
  const curlBin = getCurlBinary();
  const baseArgs = [
    '-fsSL',
    '--max-time', String(timeoutSec),
    '-H', 'User-Agent: codex-lab-updater',
    '-o', outFile,
  ];
  const attempts = [];
  if (proxyUrl) attempts.push(['-x', proxyUrl, ...baseArgs, url]);
  attempts.push([...baseArgs, url]);

  let lastErr = null;
  for (const args of attempts) {
    try {
      execFileSync(curlBin, args, {
        timeout: (timeoutSec + 5) * 1000,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      if (fs.existsSync(outFile) && fs.statSync(outFile).size > 256) return true;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error(`Failed to download ${url}`);
}

function copyRecursive(src, dst) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const ent of fs.readdirSync(src)) {
      copyRecursive(path.join(src, ent), path.join(dst, ent));
    }
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

function extractZip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  if (process.platform === 'win32') {
    try {
      execFileSync('tar.exe', ['-xf', zipPath, '-C', destDir], {
        timeout: 30000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return;
    } catch {
      execFileSync('powershell.exe', [
        '-NoProfile',
        '-Command',
        `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
      ], { timeout: 40000, stdio: ['ignore', 'pipe', 'pipe'] });
      return;
    }
  }
  execFileSync('unzip', ['-qo', zipPath, '-d', destDir], {
    timeout: 30000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function getInstalledDiskVersion(targetRoot = PLUGIN_ROOT) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(targetRoot, 'plugin.json'), 'utf8'));
    if (raw && raw.version) return String(raw.version).trim();
  } catch { /* ignore */ }
  return PLUGIN_VERSION;
}

export function getCachedUpdateState() {
  const cached = safeReadJson(getUpdateStatePath(), null);
  const diskVer = getInstalledDiskVersion();
  const runningVer = PLUGIN_VERSION;
  const effectiveCurrent = compareSemver(diskVer, runningVer) > 0 ? diskVer : runningVer;
  const needsReload = compareSemver(diskVer, runningVer) > 0;

  if (!cached) {
    return {
      checked: false,
      available: false,
      current_version: runningVer,
      disk_version: diskVer,
      needs_reload: needsReload,
      latest_version: effectiveCurrent,
      repo: loadConfig().updateRepo || DEFAULT_UPDATE_REPO,
    };
  }

  const latest = cached.latest_version || effectiveCurrent;
  const available = Boolean(latest && compareSemver(latest, effectiveCurrent) > 0);
  return {
    ...cached,
    checked: true,
    current_version: runningVer,
    disk_version: diskVer,
    needs_reload: needsReload,
    available,
  };
}

export function checkForUpdates({ force = false } = {}) {
  const cfg = loadConfig();
  const repo = String(cfg.updateRepo || DEFAULT_UPDATE_REPO).trim() || DEFAULT_UPDATE_REPO;
  const proxyUrl = String(cfg.proxyUrl || '').trim();
  const cached = safeReadJson(getUpdateStatePath(), null);

  if (!force && cached && cached.checked_at_ms && (Date.now() - cached.checked_at_ms) < UPDATE_CACHE_TTL_MS) {
    return getCachedUpdateState();
  }

  const diskVer = getInstalledDiskVersion();
  const effectiveCurrent = compareSemver(diskVer, PLUGIN_VERSION) > 0 ? diskVer : PLUGIN_VERSION;

  let latestVersion = null;
  let releaseUrl = `https://github.com/${repo}`;
  let releaseNotes = '';
  let downloadUrl = `https://codeload.github.com/${repo}/zip/refs/heads/main`;
  let source = 'main';
  let error = null;

  // 1. Prefer GitHub Releases if published
  try {
    const raw = fetchTextWithOptionalProxy(`https://api.github.com/repos/${repo}/releases/latest`, { proxyUrl, timeoutSec: 8 });
    const rel = JSON.parse(raw);
    if (rel && rel.tag_name) {
      latestVersion = String(rel.tag_name).replace(/^v/i, '').trim();
      releaseUrl = rel.html_url || `https://github.com/${repo}/releases/tag/${rel.tag_name}`;
      releaseNotes = String(rel.body || '').trim().slice(0, 1200);
      downloadUrl = `https://codeload.github.com/${repo}/zip/refs/tags/${encodeURIComponent(rel.tag_name)}`;
      source = 'release';
    }
  } catch { /* fall through to main plugin.json */ }

  // 2. Also check main branch plugin.json (covers tag-only or main-branch version bumps)
  try {
    const rawManifest = fetchTextWithOptionalProxy(`https://raw.githubusercontent.com/${repo}/main/plugin.json`, { proxyUrl, timeoutSec: 8 });
    const manifest = JSON.parse(rawManifest);
    if (manifest && manifest.version) {
      const mainVer = String(manifest.version).replace(/^v/i, '').trim();
      if (!latestVersion || compareSemver(mainVer, latestVersion) > 0) {
        latestVersion = mainVer;
        releaseUrl = `https://github.com/${repo}`;
        downloadUrl = `https://codeload.github.com/${repo}/zip/refs/heads/main`;
        source = 'main';
      }
    }
  } catch (err) {
    if (!latestVersion) {
      error = `检查更新失败: ${err?.message || String(err)}`;
    }
  }

  const result = {
    repo,
    checked: true,
    checked_at: new Date().toISOString(),
    checked_at_ms: Date.now(),
    current_version: PLUGIN_VERSION,
    disk_version: diskVer,
    needs_reload: compareSemver(diskVer, PLUGIN_VERSION) > 0,
    latest_version: latestVersion || effectiveCurrent,
    available: Boolean(latestVersion && compareSemver(latestVersion, effectiveCurrent) > 0),
    release_url: releaseUrl,
    release_notes: releaseNotes,
    download_url: downloadUrl,
    source,
    error,
  };

  atomicWriteJson(getUpdateStatePath(), result);
  return result;
}

export function performSelfUpdate({ targetRoot = PLUGIN_ROOT, forceMain = false } = {}) {
  const cfg = loadConfig();
  const repo = String(cfg.updateRepo || DEFAULT_UPDATE_REPO).trim() || DEFAULT_UPDATE_REPO;
  const proxyUrl = String(cfg.proxyUrl || '').trim();
  const fromVersion = getInstalledDiskVersion(targetRoot);

  const check = checkForUpdates({ force: true });
  if (check.error && !forceMain) {
    throw new Error(check.error);
  }

  const candidateUrls = [];
  if (!forceMain && check.download_url) candidateUrls.push(check.download_url);
  const mainZip = `https://codeload.github.com/${repo}/zip/refs/heads/main`;
  if (!candidateUrls.includes(mainZip)) candidateUrls.push(mainZip);

  const tmpDir = path.join(getDataRoot(), `update-tmp-${Date.now()}`);
  const zipPath = path.join(tmpDir, 'codex-lab.zip');
  const extractDir = path.join(tmpDir, 'extracted');
  fs.mkdirSync(tmpDir, { recursive: true });

  try {
    let downloaded = false;
    let lastDlErr = null;
    for (const url of candidateUrls) {
      try {
        downloadFileWithOptionalProxy(url, zipPath, { proxyUrl, timeoutSec: 45 });
        downloaded = true;
        break;
      } catch (err) {
        lastDlErr = err;
      }
    }
    if (!downloaded) {
      throw new Error(`下载更新包失败: ${lastDlErr?.message || 'network error'}`);
    }

    extractZip(zipPath, extractDir);

    // GitHub zipball wraps contents in a single top-level folder (e.g. codex-lab-main/)
    const entries = fs.readdirSync(extractDir, { withFileTypes: true });
    let srcRoot = extractDir;
    if (entries.length === 1 && entries[0].isDirectory()) {
      srcRoot = path.join(extractDir, entries[0].name);
    }

    const newManifestPath = path.join(srcRoot, 'plugin.json');
    const newMcpPath = path.join(srcRoot, 'src', 'mcp-server.mjs');
    if (!fs.existsSync(newManifestPath) || !fs.existsSync(newMcpPath)) {
      throw new Error('下载的更新包结构异常（缺少 plugin.json 或 src/mcp-server.mjs），已中止更新。');
    }

    const newManifest = JSON.parse(fs.readFileSync(newManifestPath, 'utf8'));
    if (newManifest.name !== PLUGIN_NAME) {
      throw new Error(`更新包插件名不匹配: 期望 ${PLUGIN_NAME}，实际 ${newManifest.name}`);
    }

    fs.mkdirSync(targetRoot, { recursive: true });
    for (const entry of RUNTIME_ENTRIES) {
      const from = path.join(srcRoot, entry);
      const to = path.join(targetRoot, entry);
      if (!fs.existsSync(from)) continue;
      if (fs.existsSync(to)) {
        fs.rmSync(to, { recursive: true, force: true });
      }
      copyRecursive(from, to);
    }

    const toVersion = String(newManifest.version || check.latest_version || fromVersion);
    const installMeta = {
      name: PLUGIN_NAME,
      version: toVersion,
      updated_from: fromVersion,
      updated_at: new Date().toISOString(),
      repo,
      node_version: process.versions.node,
    };
    fs.writeFileSync(path.join(targetRoot, '.codex-lab-install.json'), JSON.stringify(installMeta, null, 2), 'utf8');

    const updatedState = {
      ...check,
      checked_at: new Date().toISOString(),
      checked_at_ms: Date.now(),
      current_version: PLUGIN_VERSION,
      disk_version: toVersion,
      latest_version: toVersion,
      available: false,
      needs_reload: compareSemver(toVersion, PLUGIN_VERSION) > 0,
      last_updated_at: new Date().toISOString(),
      error: null,
    };
    atomicWriteJson(getUpdateStatePath(), updatedState);

    return {
      ok: true,
      from_version: fromVersion,
      to_version: toVersion,
      needs_reload: true,
      message: `已更新至 v${toVersion}！请在 Plugins Manager 将 Codex Lab 关掉再打开（或重启 Antigravity）使新版本生效。`,
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
