import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const vsDir = path.join(root, 'packages', 'vscode');
const distDir = path.join(vsDir, 'dist');
const assetsDir = path.join(vsDir, 'assets');
fs.mkdirSync(distDir, { recursive: true });
fs.mkdirSync(assetsDir, { recursive: true });

// 1. Bundle extension.ts -> dist/extension.js (CommonJS for VS Code Extension Host, 0 CM6!)
const outJs = path.join(distDir, 'extension.js');
await esbuild.build({
  entryPoints: [path.join(vsDir, 'src', 'extension.ts')],
  outfile: outJs,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  minify: true,
  sourcemap: false,
  external: ['vscode', 'node:*'],
});

// 2. Ensure 128x128 light-paper Sideink icon.png exists (only synthesize fallback if missing)
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crcBuf]);
}
function buildFallbackSideinkIconPng() {
  const w = 128;
  const h = 128;
  const rgba = Buffer.alloc(w * h * 4, 0);
  const setPx = (x, y, r, g, b, a = 255) => {
    if (x < 0 || x >= w || y < 0 || y >= h) return;
    const i = (y * w + x) * 4;
    rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = a;
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = Math.max(24 - x, x - 103, 0);
      const dy = Math.max(24 - y, y - 103, 0);
      if (dx * dx + dy * dy <= 22 * 22) {
        setPx(x, y, 250, 248, 243, 255); // Warm ivory paper
      }
    }
  }
  const fill = (x, y, rw, rh, r, g, b) => {
    for (let py = y; py < y + rh; py++) for (let px = x; px < x + rw; px++) setPx(px, py, r, g, b, 255);
  };
  // Manuscript lines + vertical Sideink margin rule + teal margin ink accent
  fill(24, 30, 50, 7, 30, 41, 59);
  fill(24, 48, 56, 6, 100, 116, 139);
  fill(24, 62, 42, 6, 220, 38, 38);
  fill(24, 76, 54, 6, 37, 99, 235);
  fill(24, 90, 44, 6, 148, 163, 184);
  fill(88, 24, 3, 80, 203, 213, 225); // editorial margin rule
  for (let y = 44; y <= 76; y++) {
    for (let x = 94; x <= 114; x++) {
      const d = (x - 104) ** 2 + (y - 60) ** 2;
      if (d <= 10 * 10) setPx(x, y, 13, 148, 136, 255); // Sideink teal ink drop
    }
  }
  const stride = w * 4;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
const iconPngPath = path.join(assetsDir, 'icon.png');
if (!fs.existsSync(iconPngPath)) {
  fs.writeFileSync(iconPngPath, buildFallbackSideinkIconPng());
}

// 3. Copy LICENSE for standalone VSIX packaging
fs.copyFileSync(path.join(root, 'LICENSE'), path.join(vsDir, 'LICENSE'));

if (process.argv.includes('--compile-only')) {
  const jsKiB = (fs.statSync(outJs).size / 1024).toFixed(1);
  console.log(`[build-vscode] Compiled dist/extension.js (${jsKiB} KiB) [--compile-only]`);
  if (fs.readFileSync(outJs, 'utf8').includes('@codemirror/view')) {
    throw new Error('Zero-CM6 invariant violated in Sideink VS Code bundle!');
  }
  process.exit(0);
}

for (const f of fs.readdirSync(distDir)) {
  if (f.endsWith('.vsix')) {
    try { fs.unlinkSync(path.join(distDir, f)); } catch {}
  }
}

// 4. Package official Marketplace-compliant .vsix using @vscode/vsce (P0-6!)
const pkg = JSON.parse(fs.readFileSync(path.join(vsDir, 'package.json'), 'utf8'));
const vsixPath = path.join(distDir, `${pkg.name}-${pkg.version}.vsix`);
const vsceBin = path.join(root, 'node_modules', '@vscode', 'vsce', 'vsce');
if (!fs.existsSync(vsceBin)) {
  throw new Error('Missing @vscode/vsce in node_modules! Run `npm install` first.');
}
execFileSync(process.execPath, [vsceBin, 'package', '--no-dependencies', '-o', vsixPath], {
  cwd: vsDir,
  stdio: 'inherit',
});

const jsKiB = (fs.statSync(outJs).size / 1024).toFixed(1);
const vsixSize = fs.statSync(vsixPath).size;
const vsixKiB = (vsixSize / 1024).toFixed(1);
console.log(`[build-vscode] Built dist/extension.js (${jsKiB} KiB) & official vsce ${path.basename(vsixPath)} (${vsixKiB} KiB)`);

if (vsixSize > 2 * 1024 * 1024) {
  throw new Error(`VSIX exceeded 2 MiB budget (${vsixKiB} KiB)!`);
}
if (fs.readFileSync(outJs, 'utf8').includes('@codemirror/view')) {
  throw new Error('Zero-CM6 invariant violated in Sideink VS Code bundle!');
}
