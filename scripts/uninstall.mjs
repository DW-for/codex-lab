#!/usr/bin/env node
/**
 * Clean uninstaller for Codex Lab.
 * Removes ~/.gemini/config/plugins/codex-lab while preserving user experiment logs
 * in ~/.gemini/config/codex-lab unless --purge-data is passed.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const argv = process.argv.slice(2);
let targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'codex-lab');
const purgeData = argv.includes('--purge-data');
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === '--target' && argv[i + 1]) {
    targetDir = path.resolve(argv[++i]);
  }
}

const dataDir = path.join(os.homedir(), '.gemini', 'config', 'codex-lab');

if (fs.existsSync(targetDir)) {
  fs.rmSync(targetDir, { recursive: true, force: true });
  console.log(`Removed plugin directory: ${targetDir}`);
} else {
  console.log(`Plugin directory not found (already removed): ${targetDir}`);
}

if (purgeData && fs.existsSync(dataDir)) {
  fs.rmSync(dataDir, { recursive: true, force: true });
  console.log(`Purged runtime data directory: ${dataDir}`);
} else if (fs.existsSync(dataDir)) {
  console.log(`Preserved runtime data directory: ${dataDir} (pass --purge-data to remove)`);
}

console.log('Codex Lab uninstalled. Restart Antigravity to complete cleanup.');
