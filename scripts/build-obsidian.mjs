import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const obsDir = path.join(root, 'packages', 'obsidian');
const distDir = path.join(obsDir, 'dist');
fs.mkdirSync(distDir, { recursive: true });

// P0-5 Security Gate: Zero innerHTML / outerHTML / insertAdjacentHTML across ALL Obsidian source files!
for (const name of fs.readdirSync(path.join(obsDir, 'src'))) {
  if (!name.endsWith('.ts')) continue;
  const src = fs.readFileSync(path.join(obsDir, 'src', name), 'utf8');
  if (/\b(innerHTML|outerHTML|insertAdjacentHTML)\b/.test(src)) {
    throw new Error(`P0-5 Obsidian security gate failed in ${name}: innerHTML/outerHTML/insertAdjacentHTML is strictly forbidden!`);
  }
}

// Strip `node:` prefix from Node built-in imports so Obsidian's Electron require() resolves `fs`, `path`, `crypto`, `zlib`, `os` cleanly!
const stripNodePrefixPlugin = {
  name: 'strip-node-prefix',
  setup(build) {
    build.onResolve({ filter: /^node:/ }, (args) => ({
      path: args.path.slice(5),
      external: true,
    }));
  },
};

const outJs = path.join(distDir, 'main.js');
await esbuild.build({
  entryPoints: [path.join(obsDir, 'src', 'main.ts')],
  outfile: outJs,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  minify: true,
  legalComments: 'none',
  sourcemap: false,
  // Externalize Obsidian's built-in runtime CM6 so ZERO duplicate CodeMirror 6 implementation is ever bundled!
  external: [
    'obsidian',
    'electron',
    '@codemirror/state',
    '@codemirror/view',
    '@codemirror/language',
    '@lezer/common',
    '@lezer/highlight',
    '@lezer/lr',
    'fs',
    'path',
    'os',
    'crypto',
    'zlib',
    'util',
  ],
  plugins: [stripNodePrefixPlugin],
});

fs.copyFileSync(path.join(obsDir, 'manifest.json'), path.join(distDir, 'manifest.json'));
fs.copyFileSync(path.join(obsDir, 'versions.json'), path.join(distDir, 'versions.json'));
fs.copyFileSync(path.join(obsDir, 'styles.css'), path.join(distDir, 'styles.css'));

const outCode = fs.readFileSync(outJs, 'utf8');
const sizeBytes = Buffer.byteLength(outCode, 'utf8');
const sizeKiB = (sizeBytes / 1024).toFixed(1);
console.log(`[build-obsidian] Built packages/obsidian/dist/main.js (${sizeKiB} KiB) + manifest.json + versions.json + styles.css`);

if (sizeBytes > 200 * 1024) {
  throw new Error(`Obsidian plugin main.js exceeded 200 KiB hard budget (${sizeKiB} KiB)!`);
}
if (outCode.includes('HeightMapText') || outCode.includes('cm-contentEditable')) {
  throw new Error('Zero-bundled-CM6 invariant violated: CodeMirror implementation leaked into Obsidian main.js!');
}
if (outCode.includes('node:fs') || outCode.includes('node:path')) {
  throw new Error('P0-5 gate failed: node:* specifier leaked into Obsidian main.js!');
}
