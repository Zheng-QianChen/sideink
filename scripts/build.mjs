import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, '..');
const distDir = path.join(root, 'dist');

fs.mkdirSync(distDir, { recursive: true });

// 1. Build self-contained Node ESM MCP Server -> dist/server.mjs (with CLI shebang for `npx markreview`)
const serverOutPath = path.join(distDir, 'server.mjs');
await esbuild.build({
  entryPoints: [path.join(root, 'src', 'server.ts')],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  outfile: serverOutPath,
  banner: {
    js: `#!/usr/bin/env node\nimport { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);`,
  },
  sourcemap: false,
  minify: false,
});
try {
  fs.chmodSync(serverOutPath, 0o755);
} catch {
  // Windows chmod no-op
}

// Workaround for upstream bug in @codemirror/view@6.44.2 HeightMapText.updateHeight:
// When a line IS measured from DOM (and has no LineGap), `estimate` remained `true` when `force || this.outdated`,
// causing CM6 to overwrite the real measured wrapped paragraph height (CJK & proportional serif + KaTeX) with an ASCII estimate!
// Fails the build loudly if @codemirror/view@6.44.2 loads without patching or an upstream fix!
let cm6ViewLoaded = false;
let cm6PatchVerified = false;
const patchCodeMirrorHeightMapPlugin = {
  name: 'patch-cm6-heightmap-text-update',
  setup(build) {
    build.onLoad({ filter: /@codemirror[\\/]view[\\/]dist[\\/]index\.js$/ }, async (args) => {
      cm6ViewLoaded = true;
      let contents = await fs.promises.readFile(args.path, 'utf8');
      const buggyRe =
        /let estimate = force \|\| this\.outdated;\s*if \(measured && measured\.from <= offset && measured\.more\) \{\s*this\.setMeasuredHeight\(measured\);\s*if \(measured\.hasGap\(offset, offset \+ this\.length\)\)\s*estimate = true;\s*\}/;
      const fixedRe =
        /this\.setMeasuredHeight\(measured\);\s*estimate = measured\.hasGap\(offset, offset \+ this\.length\);/;

      if (buggyRe.test(contents)) {
        contents = contents.replace(
          buggyRe,
          `let estimate = force || this.outdated;\n        if (measured && measured.from <= offset && measured.more) {\n            this.setMeasuredHeight(measured);\n            estimate = measured.hasGap(offset, offset + this.length);\n        }`,
        );
        cm6PatchVerified = true;
        console.log('[build] Patched @codemirror/view HeightMapText.updateHeight measurement bug');
      } else if (fixedRe.test(contents)) {
        cm6PatchVerified = true;
        console.log('[build] @codemirror/view already includes HeightMapText.updateHeight upstream fix');
      } else {
        throw new Error(
          '[build] FATAL: @codemirror/view HeightMapText.updateHeight signature changed! Refusing to emit silently broken heightMap bundle.',
        );
      }
      return { contents, loader: 'js' };
    });
  },
};

// 2. Build self-contained Browser JS for MCP App UI
const uiJsResult = await esbuild.build({
  entryPoints: [path.join(root, 'src', 'ui', 'app.ts')],
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  format: 'iife',
  write: false,
  minify: true,
  plugins: [patchCodeMirrorHeightMapPlugin],
});
if (!cm6ViewLoaded || !cm6PatchVerified) {
  throw new Error('[build] FATAL: @codemirror/view patch plugin did not match during UI bundle!');
}
const uiJs = uiJsResult.outputFiles[0].text;

// 3. Inline KaTeX CSS with ONLY .woff2 fonts as base64 data URLs (compact & 100% offline CSP-safe!)
const katexCssPath = path.join(root, 'node_modules', 'katex', 'dist', 'katex.min.css');
const katexFontsDir = path.join(root, 'node_modules', 'katex', 'dist', 'fonts');
let katexCss = fs.readFileSync(katexCssPath, 'utf8');

katexCss = katexCss.replace(
  /src:url\(fonts\/([^)]+\.woff2)\) format\("woff2"\)(?:,url\(fonts\/[^)]+\) format\("[^"]+"\))*/g,
  (_, woff2File) => {
    const fontPath = path.join(katexFontsDir, woff2File);
    if (!fs.existsSync(fontPath)) return '';
    const b64 = fs.readFileSync(fontPath).toString('base64');
    return `src:url("data:font/woff2;base64,${b64}") format("woff2")`;
  },
);

const appCss = fs.readFileSync(path.join(root, 'src', 'ui', 'styles.css'), 'utf8');
const htmlTemplate = fs.readFileSync(path.join(root, 'src', 'ui', 'index.html'), 'utf8');

const safeScript = uiJs.replace(/<\/script>/gi, '<\\/script>');
const finalHtml = htmlTemplate
  .replace('<!-- INJECTED_CSS -->', () => `<style>\n${katexCss}\n</style>\n<style>\n${appCss}\n</style>`)
  .replace('<!-- INJECTED_JS -->', () => `<script>\n${safeScript}\n</script>`);

const outHtmlPath = path.join(distDir, 'app.html');
fs.writeFileSync(outHtmlPath, finalHtml, 'utf8');

const serverKb = (fs.statSync(serverOutPath).size / 1024).toFixed(1);
const htmlKb = (fs.statSync(outHtmlPath).size / 1024).toFixed(1);
console.log(`Built dist/server.mjs (${serverKb} KiB) and dist/app.html (${htmlKb} KiB)`);
