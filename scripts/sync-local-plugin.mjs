import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'md-review');

// 1. Ensure fresh build
execFileSync(process.execPath, [path.join(repoRoot, 'scripts', 'build.mjs')], {
  cwd: repoRoot,
  stdio: 'inherit',
});

// 2. Copy runtime & source files into local Antigravity plugin dir (preserving .data/ and node_modules/)
fs.mkdirSync(targetDir, { recursive: true });

function copyDirClean(relDir) {
  const src = path.join(repoRoot, relDir);
  const dst = path.join(targetDir, relDir);
  if (!fs.existsSync(src)) return;
  try {
    fs.rmSync(dst, { recursive: true, force: true });
  } catch {
    // Fallback when host IDE holds a directory watcher handle on Windows (EBUSY)
  }
  fs.cpSync(src, dst, { recursive: true, force: true });
}

for (const dir of ['dist', 'src', 'scripts', 'skills', 'assets']) {
  copyDirClean(dir);
}

for (const file of ['plugin.json', 'mcp_config.json', 'package.json', 'README.md', 'README.zh-CN.md', 'LICENSE']) {
  const src = path.join(repoRoot, file);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(targetDir, file));
  }
}

console.log(`[sync:local] Synced MarkReview -> ${targetDir}`);
