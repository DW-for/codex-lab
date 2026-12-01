#!/usr/bin/env node
/**
 * Zero-dependency cross-platform installer for Codex Lab (Antigravity plugin).
 * Copies plugin runtime files into ~/.gemini/config/plugins/codex-lab without
 * modifying any other plugins, accounts, or existing user data.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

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

function parseArgs(argv) {
  let targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'codex-lab');
  let proxyUrl = '';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--target' && argv[i + 1]) {
      targetDir = path.resolve(argv[++i]);
    } else if (argv[i] === '--proxy' && argv[i + 1]) {
      proxyUrl = String(argv[++i]).trim();
    }
  }
  return { targetDir, proxyUrl };
}

function checkNodeVersion() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  const ok = major > 22 || (major === 22 && minor >= 13);
  return { version: process.versions.node, sqliteReady: ok };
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

async function main() {
  const { targetDir, proxyUrl } = parseArgs(process.argv.slice(2));
  const nodeInfo = checkNodeVersion();
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));

  console.log(`\n=== Installing ${manifest.displayName} v${manifest.version} ===`);
  console.log(`Source : ${REPO_ROOT}`);
  console.log(`Target : ${targetDir}`);
  console.log(`Node.js: v${nodeInfo.version}${nodeInfo.sqliteReady ? ' (node:sqlite ready)' : ' (WARNING: upgrade to Node >= 22.13 for cc-switch SQLite failover)'}`);

  if (path.resolve(REPO_ROOT) !== path.resolve(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
    for (const entry of RUNTIME_ENTRIES) {
      const from = path.join(REPO_ROOT, entry);
      const to = path.join(targetDir, entry);
      if (!fs.existsSync(from)) continue;
      if (fs.existsSync(to)) {
        fs.rmSync(to, { recursive: true, force: true });
      }
      copyRecursive(from, to);
    }
  }

  const installMeta = {
    name: manifest.name,
    version: manifest.version,
    installed_at: new Date().toISOString(),
    node_version: process.versions.node,
  };
  fs.writeFileSync(path.join(targetDir, '.codex-lab-install.json'), JSON.stringify(installMeta, null, 2), 'utf8');

  // Optional initial proxy configuration (never overwrites other existing user settings)
  const storeMod = await import(pathToFileURL(path.join(targetDir, 'src', 'store.mjs')).href);
  if (proxyUrl) {
    storeMod.saveConfig({ proxyUrl });
    console.log(`Saved proxyUrl in config.json: ${proxyUrl}`);
  }

  const codexBin = storeMod.resolveCodexBinary();
  const codexVer = storeMod.probeCodexVersion(codexBin);
  const ccDb = path.join(os.homedir(), '.cc-switch', 'cc-switch.db');

  console.log('\n--- Environment Check ---');
  console.log(`Codex CLI : ${codexBin ? `${codexBin} (${codexVer || 'detected'})` : 'NOT FOUND (install Codex CLI / Codex Desktop or set codexBin in sidebar settings)'}`);
  console.log(`cc-switch : ${fs.existsSync(ccDb) ? `Detected (${ccDb}) — A->B same-model failover ready` : 'Not detected (optional; single-provider ~/.codex mode works out of the box)'}`);
  console.log('\nDone! Next steps:');
  console.log('1. Open Antigravity -> Plugins Manager -> enable "Codex Lab" (or restart Antigravity if it does not appear immediately).');
  console.log('2. Open the "Codex Lab" sidebar monitor to check routing, quota, and run environment preflight.');
  console.log('3. Routine work stays 100% on Antigravity; Codex only runs when you explicitly ask for Codex.\n');
}

main().catch((err) => {
  console.error('Install failed:', err?.message || err);
  process.exit(1);
});
