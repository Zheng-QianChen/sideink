import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const coreDir = path.join(root, 'packages', 'core');
const outFile = path.join(coreDir, 'dist', 'index.js');

fs.mkdirSync(path.dirname(outFile), { recursive: true });

await esbuild.build({
  entryPoints: [path.join(coreDir, 'src', 'index.ts')],
  outfile: outFile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  minify: true,
  sourcemap: false,
  external: ['node:*'],
});

const rawBytes = fs.readFileSync(outFile);
const gzBytes = zlib.gzipSync(rawBytes);
const rawKiB = (rawBytes.length / 1024).toFixed(1);
const gzKiB = (gzBytes.length / 1024).toFixed(1);
console.log(`[build-core] Built packages/core/dist/index.js (${rawKiB} KiB raw / ${gzKiB} KiB gzip)`);

if (gzBytes.length > 60 * 1024) {
  throw new Error(`@markreview/core exceeded 60 KiB gzip budget (${gzKiB} KiB)!`);
}
