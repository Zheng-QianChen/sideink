import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const obsDir = path.join(root, 'packages', 'obsidian');
const distDir = path.join(obsDir, 'dist');
fs.mkdirSync(distDir, { recursive: true });

const outJs = path.join(distDir, 'main.js');
await esbuild.build({
  entryPoints: [path.join(obsDir, 'src', 'main.ts')],
  outfile: outJs,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  minify: true,
  sourcemap: false,
  external: ['obsidian', 'electron', 'node:*'],
});

fs.copyFileSync(path.join(obsDir, 'manifest.json'), path.join(distDir, 'manifest.json'));
fs.copyFileSync(path.join(obsDir, 'styles.css'), path.join(distDir, 'styles.css'));

const sizeBytes = fs.statSync(outJs).size;
const sizeKiB = (sizeBytes / 1024).toFixed(1);
console.log(`[build-obsidian] Built packages/obsidian/dist/main.js (${sizeKiB} KiB) + manifest.json + styles.css`);

if (sizeBytes > 500 * 1024) {
  throw new Error(`Obsidian plugin main.js exceeded 500 KiB budget (${sizeKiB} KiB)!`);
}
if (fs.readFileSync(outJs, 'utf8').includes('@codemirror/view')) {
  throw new Error('Zero-CM6 invariant violated in obsidian-markreview bundle!');
}
