import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Prepares a 100% self-contained, auditable & reproducible standalone directory
 * ready to push to `Zheng-QianChen/sideink-obsidian` for Obsidian Community Plugins review.
 *
 * Usage:
 *   node scripts/prepare-obsidian-mirror.mjs [targetDir]
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const obsRoot = path.join(root, 'packages/obsidian');
const coreSrc = path.join(root, 'packages/core/src');
const outDir = path.resolve(process.argv[2] || path.join(root, 'packages/obsidian/dist/mirror-repo'));

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(path.join(outDir, 'src', 'core'), { recursive: true });

// 1. Copy core sources into src/core/
for (const entry of fs.readdirSync(coreSrc)) {
  if (!entry.endsWith('.ts')) continue;
  fs.copyFileSync(path.join(coreSrc, entry), path.join(outDir, 'src', 'core', entry));
}

// 2. Copy obsidian sources into src/ and rewrite ../../core/src/ imports -> ./core/
// Skip local obsidian-types.d.ts because standalone mirror uses official `obsidian` + `@codemirror/*` typings!
const obsSrc = path.join(obsRoot, 'src');
for (const entry of fs.readdirSync(obsSrc)) {
  if (!entry.endsWith('.ts') || entry === 'obsidian-types.d.ts') continue;
  const raw = fs.readFileSync(path.join(obsSrc, entry), 'utf8');
  const rewritten = raw.replace(/\.\.\/\.\.\/core\/src\//g, './core/');
  fs.writeFileSync(path.join(outDir, 'src', entry), rewritten, 'utf8');
}
fs.copyFileSync(path.join(root, 'src', 'types.d.ts'), path.join(outDir, 'src', 'diff.d.ts'));

// 3. Copy root metadata, styles, README, LICENSE & compiled main.js (for quick inspection; .gitignore keeps main.js untracked if desired, or release uploads it)
for (const f of ['manifest.json', 'versions.json', 'styles.css', 'README.md']) {
  fs.copyFileSync(path.join(obsRoot, f), path.join(outDir, f));
}
fs.copyFileSync(path.join(root, 'LICENSE'), path.join(outDir, 'LICENSE'));

// 4. Write standalone package.json, tsconfig.json, build.mjs & .gitignore
const manifest = JSON.parse(fs.readFileSync(path.join(obsRoot, 'manifest.json'), 'utf8'));
const standalonePkg = {
  name: 'sideink-obsidian',
  version: manifest.version,
  description: manifest.description,
  main: 'main.js',
  type: 'module',
  license: 'MIT',
  scripts: {
    typecheck: 'tsc --noEmit',
    build: 'node build.mjs',
  },
  devDependencies: {
    '@codemirror/state': '^6.5.2',
    '@codemirror/view': '^6.44.2',
    '@types/node': '^22.0.0',
    diff: '^7.0.0',
    esbuild: '^0.25.0',
    obsidian: 'latest',
    typescript: '^5.8.0',
  },
};
fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify(standalonePkg, null, 2) + '\n', 'utf8');

const standaloneTsconfig = {
  compilerOptions: {
    target: 'ES2022',
    module: 'ESNext',
    moduleResolution: 'Bundler',
    lib: ['ES2022', 'DOM'],
    types: ['node'],
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    esModuleInterop: true,
    isolatedModules: true,
    forceConsistentCasingInFileNames: true,
  },
  include: ['src/**/*.ts', 'src/**/*.d.ts'],
  exclude: ['node_modules'],
};
fs.writeFileSync(path.join(outDir, 'tsconfig.json'), JSON.stringify(standaloneTsconfig, null, 2) + '\n', 'utf8');

const standaloneBuildMjs = `import * as esbuild from 'esbuild';
import fs from 'node:fs';

const stripNodePrefixPlugin = {
  name: 'strip-node-prefix',
  setup(build) {
    build.onResolve({ filter: /^node:/ }, (args) => ({
      path: args.path.slice(5),
      external: true,
    }));
  },
};

await esbuild.build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  outfile: 'main.js',
  external: [
    'obsidian',
    'electron',
    '@codemirror/autocomplete',
    '@codemirror/collab',
    '@codemirror/commands',
    '@codemirror/language',
    '@codemirror/lint',
    '@codemirror/search',
    '@codemirror/state',
    '@codemirror/view',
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
  minify: true,
  legalComments: 'none',
  sourcemap: false,
  plugins: [stripNodePrefixPlugin],
  logLevel: 'info',
});

const kb = (fs.statSync('main.js').size / 1024).toFixed(1);
console.log(\`[sideink-obsidian] Built main.js (\${kb} KiB)\`);
`;
fs.writeFileSync(path.join(outDir, 'build.mjs'), standaloneBuildMjs, 'utf8');
fs.writeFileSync(path.join(outDir, '.gitignore'), 'node_modules/\nmain.js\n*.log\n.DS_Store\n', 'utf8');

console.log(`[prepare-obsidian-mirror] Staged auditable standalone repo at ${outDir} (v${manifest.version})`);
