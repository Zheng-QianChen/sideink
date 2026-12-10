import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DIST_SERVER = path.join(REPO_ROOT, 'dist', 'server.mjs');
const DIST_HTML = path.join(REPO_ROOT, 'dist', 'app.html');

// 0. Build output sanity checks
{
  assert.ok(fs.existsSync(DIST_SERVER), 'dist/server.mjs missing — run `npm run build` first');
  assert.ok(fs.existsSync(DIST_HTML), 'dist/app.html missing — run `npm run build` first');
  const srvCode = fs.readFileSync(DIST_SERVER, 'utf8');
  assert.ok(srvCode.slice(0, 40).startsWith('#!/usr/bin/env node'), 'dist/server.mjs must start with node shebang');
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(Object.keys(pkg.dependencies || {}).length, 0, 'package.json must have zero runtime dependencies for instant npx startup');
  const srvImports = [...srvCode.matchAll(/^\s*import\s+[\s\S]*?from\s*["']([^"']+)["']/gm)].map((x) => x[1]);
  assert.ok(
    srvImports.every((spec) => spec.startsWith('node:')),
    `dist/server.mjs must only import node:* built-ins; found: ${srvImports.join(', ')}`,
  );

  const html = fs.readFileSync(DIST_HTML, 'utf8');
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m, 'dist/app.html missing inline script');
  new vm.Script(m[1]);
  const nonScript = html.replace(/<script>[\s\S]*?<\/script>/, '');
  const hasExternalUrl = /https?:\/\/(?!www\.w3\.org\/2000\/svg)/i.test(nonScript);
  assert.equal(hasExternalUrl, false, 'dist/app.html must stay 100% offline with zero external CSS/HTML URLs');
  console.log('[PASS] 0. Bundle syntax, zero-dep runtime, CLI shebang & offline CSP invariants');
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'md-review-mcp-test-'));
const tmpDataDir = path.join(tmpRoot, 'data');

try {
  // Compile internal modules for direct unit assertions
  const unitBundle = path.join(tmpRoot, 'unit-lib.mjs');
  await esbuild.build({
    stdin: {
      contents: `
        export * from './src/shared/diff-engine.ts';
        export * from './src/review-store.ts';
        export * from './src/export.ts';
      `,
      resolveDir: REPO_ROOT,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: unitBundle,
  });
  const lib = await import('file:///' + unitBundle.replace(/\\/g, '/'));
  lib.setDataDir(tmpDataDir);

  // 1. Diff Engine v2 (CJK + English + LaTeX + 200 fuzz invariants)
  {
    // 1a. Chinese prepended sentence sharing chars ("在单")
    const baseZh = '在单个活跃格 $m$ 的单轮尝试中，算法提供两种精确提议机制：';
    const curZh =
      '插件并行采样时要求指明交换的原子对的距离以构建隔离盒子，在只抽取异种原子的情况下，提议机制需要单独说明。在单个活跃格 $m$ 的单轮尝试中，提供两种精确提议机制：';
    const hZh = lib.computeRevisions(baseZh, curZh);
    assert.equal(hZh.length, 2);
    assert.equal(hZh[0].type, 'insert');
    assert.equal(hZh[0].oldText, '');
    assert.equal(hZh[1].type, 'delete');
    assert.equal(hZh[1].oldText, '算法');

    // 1b. English prepended sentence sharing common words ("in", "the")
    const baseEn = 'In this section, the algorithm provides two exact proposals.';
    const curEn =
      'When sampling in parallel, the distance must be given. In this section, the algorithm provides two exact proposals.';
    const hEn = lib.computeRevisions(baseEn, curEn);
    assert.equal(hEn.length, 1);
    assert.equal(hEn[0].type, 'insert');
    assert.equal(hEn[0].oldText, '');

    // 1c. Do not bridge pure del + eq + pure ins into false delete+reinsert
    const hNoBridge = lib.computeRevisions('甲的乙', '的丙乙');
    assert.ok(hNoBridge.every((h) => !h.oldText.includes('的') && !h.newText.includes('的')));

    // 1d. Currency $50-$100 not grouped as math; bare \r normalized
    assert.ok(!lib.tokenizeAcademic('Cost is $50-$100 today').includes('$50-$'));
    assert.equal(lib.computeRevisions('a\rb\rc', 'a\nb\nc').length, 0);

    // 1e. Content-signature fallback on shifted index
    const h1 = lib.computeRevisions('Line 1.\nOriginal word.', 'Line 1.\nRevised word.');
    const h2 = lib.computeRevisions('Line 1.\nOriginal word.', 'Line 1 edited.\nRevised word.');
    const hit = lib.matchRevisionHunk(h2, h1[0].id);
    assert.ok(hit && hit.oldText === 'Original' && hit.newText === 'Revised');

    // 1f. 200 randomized fuzz lossless checks
    const vocab = ['在', '单', '个', '的', 'the', 'in', ' ', '。', '.', '\n', '$m$', '$50-$100', '|'];
    let seed = 2026;
    const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 0x100000000);
    const gen = (n) => Array.from({ length: n }, () => vocab[Math.floor(rnd() * vocab.length)]).join('');
    for (let i = 0; i < 200; i++) {
      const b = gen(28);
      const c = gen(28);
      const hs = lib.computeRevisions(b, c);
      let fwd = '', pO = 0;
      for (const h of hs) { fwd += b.slice(pO, h.oldStart) + h.newText; pO = h.oldEnd; }
      fwd += b.slice(pO);
      assert.equal(fwd, c, `Fuzz forward mismatch #${i}`);
      let rev = '', pN = 0;
      for (const h of hs) { rev += c.slice(pN, h.newStart) + h.oldText; pN = h.newEnd; }
      rev += c.slice(pN);
      assert.equal(rev, b, `Fuzz reverse mismatch #${i}`);
    }
    console.log('[PASS] 1. Diff Engine v2 (CJK, English, currency, content-sig fallback & 200 fuzz cases)');
  }

  // Prepare fixture academic workspace
  const wsDir = path.join(tmpRoot, 'paper-ws');
  const figDir = path.join(wsDir, 'figures');
  fs.mkdirSync(figDir, { recursive: true });
  const mdPath = path.join(wsDir, 'paper.md');
  const bibPath = path.join(wsDir, 'refs.bib');
  const png1x1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8nEAAAAASUVORK5CYII=',
    'base64',
  );
  fs.writeFileSync(path.join(figDir, 'fig 1.png'), png1x1);
  fs.writeFileSync(
    bibPath,
    `@article{wang2024,\n  author = {Wei Wang and Li Zhang},\n  title = {Local MD/MC Algorithms},\n  journal = {Acta Materialia},\n  year = {2024}\n}\n`,
    'utf8',
  );

  const baselineMd = `---
title: Local Hybrid MD/MC Framework
author: Tester
abstract: We study the core algorithmic framework for large-scale alloy simulations.
bibliography: refs.bib
---

# Introduction

The budget is $50-$100 per run [@wang2024]. We evaluate baseline convergence here.

##### Deep Subheading

![[fig 1.png|Figure 1 overview]]
`;
  const editedMd = baselineMd.replace(
    'We evaluate baseline convergence here.',
    'We evaluate accelerated convergence rigorously here.',
  );
  fs.writeFileSync(mdPath, baselineMd, 'utf8');

  // 2. Security, reject-all backup & LaTeX inline annotations + Track Changes
  {
    assert.equal(lib.loadLocalImageDataUri(mdPath, '\\\\evil\\share\\a.png', wsDir).ok, false);
    assert.equal(lib.loadLocalImageDataUri(mdPath, '//evil/share/a.png', wsDir).ok, false);
    assert.equal(lib.loadLocalImageDataUri(mdPath, 'file://evil/share/a.png', wsDir).ok, false);
    assert.equal(lib.loadLocalImageDataUri(mdPath, path.join(os.tmpdir(), 'outside.png'), wsDir).ok, false);
    assert.equal(lib.loadLocalImageDataUri(mdPath, 'fig 1.png', wsDir).ok, true);

    // Seed baseline + comment on Abstract & body paragraph, then apply edit
    const sc = lib.loadOrInitSidecar(mdPath, baselineMd);
    sc.comments.push(
      {
        id: 'c_abs',
        quote: 'core algorithmic framework',
        prefix: '',
        suffix: '',
        headingContext: 'Abstract',
        lineHint: 4,
        body: 'Clarify scaling complexity here.',
        author: 'Reviewer',
        category: 'revision',
        status: 'open',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        replies: [],
      },
      {
        id: 'c_body',
        quote: 'accelerated convergence',
        prefix: '',
        suffix: '',
        headingContext: 'Introduction',
        lineHint: 10,
        body: 'Cite the speedup factor from Table 1.',
        author: 'Reviewer',
        category: 'citation',
        status: 'open',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        replies: [],
      },
    );
    lib.saveSidecar(mdPath, sc);
    fs.writeFileSync(mdPath, editedMd, 'utf8');

    // Test LaTeX export: inline `% [MD-REVIEW]` comments anchored directly above matching blocks + Track Changes
    const texPercent = lib.exportPaperToLatex(mdPath, {
      outputPath: path.join(wsDir, 'paper-percent.tex'),
      includeComments: true,
      includeTrackChanges: true,
      latexCommentStyle: 'percent',
      workspaceRoot: wsDir,
    });
    assert.equal(texPercent.anchoredComments, 2);
    assert.equal(texPercent.appendixComments, 0);
    const texStr = fs.readFileSync(texPercent.outputPath, 'utf8');
    assert.ok(texStr.includes('\\$50-\\$100'), 'Currency $50-$100 mangled in .tex');
    assert.ok(texStr.includes('\\subparagraph{Deep Subheading}'), 'h5 missing in .tex');
    assert.ok(texStr.includes('\\textcolor{red!75!black}{\\sout{baseline}}'), 'LaTeX deletion missing');
    assert.ok(texStr.includes('\\textcolor{blue!75!black}{\\underline{accelerated}}'), 'LaTeX insertion missing');
    assert.ok(
      texStr.indexOf('% [MD-REVIEW | citation/open]') < texStr.indexOf('accelerated'),
      'Inline % comment was NOT placed directly above its anchored paragraph!',
    );

    // Test LaTeX export: visible PDF `\todo[inline]` annotations
    const texTodo = lib.exportPaperToLatex(mdPath, {
      outputPath: path.join(wsDir, 'paper-todo.tex'),
      includeComments: true,
      latexCommentStyle: 'todonotes',
      workspaceRoot: wsDir,
    });
    const todoStr = fs.readFileSync(texTodo.outputPath, 'utf8');
    assert.ok(todoStr.includes('\\usepackage[colorinlistoftodos,textsize=footnotesize]{todonotes}'));
    assert.ok(todoStr.includes('\\todo[inline,color=cyan!25]{'));

    // Reject-all creates backup in sidecar.history
    lib.rejectAllRevisions(mdPath);
    assert.equal(fs.readFileSync(mdPath, 'utf8'), baselineMd);
    const afterRej = lib.loadOrInitSidecar(mdPath, baselineMd);
    assert.ok(afterRej.history.some((h) => h.label === '全拒修订前自动备份'));

    // Restore edited content for live MCP tests below
    fs.writeFileSync(mdPath, editedMd, 'utf8');
    console.log('[PASS] 2. Security containment, reject-all auto-backup & LaTeX inline annotations/Track Changes');
  }

  // 3. Real MCP stdio Subprocess Tests (Onboarding + Dual-Transport + Real .docx OOXML Verification)
  function spawnMcp(extraArgs = []) {
    const child = spawn(process.execPath, [DIST_SERVER, ...extraArgs], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, MD_REVIEW_DATA_DIR: tmpDataDir },
    });
    let buf = '';
    const waiters = new Map();
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && waiters.has(msg.id)) {
          const resolve = waiters.get(msg.id);
          waiters.delete(msg.id);
          resolve(msg);
        }
      }
    });
    let nextId = 1;
    const rpc = (method, params) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 15000);
        waiters.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    const notify = (method, params) => {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    };
    return { child, rpc, notify };
  }

  // 3a. Codex/DSH CLI mode (6 tools only, First-Run Onboarding flow, Loopback security, Real .docx OOXML check)
  {
    const s = spawnMcp(['--no-open']);
    try {
      await s.rpc('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'codex-cli', version: '1.0.0' },
      });
      s.notify('notifications/initialized', {});
      await new Promise((r) => setTimeout(r, 120));

      const toolsResp = await s.rpc('tools/list', {});
      const names = toolsResp.result.tools.map((t) => t.name);
      assert.equal(names.length, 7, `Non-UI host must expose only 7 model tools; got ${names.length}: ${names.join(', ')}`);
      assert.ok(names.includes('add_review_comment'), 'Expected add_review_comment model tool');

      // First open_md_review MUST trigger First-Run Onboarding!
      const open1 = await s.rpc('tools/call', {
        name: 'open_md_review',
        arguments: { filePath: mdPath, workspaceRoot: wsDir },
      });
      assert.equal(open1.result.structuredContent.needsOnboarding, true);
      assert.ok(open1.result.content[0].text.includes('[MarkReview First-Run Onboarding]'));
      assert.equal(open1.result.structuredContent.transport, 'local-browser');

      // Complete onboarding via configure_md_review
      const cfgResp = await s.rpc('tools/call', {
        name: 'configure_md_review',
        arguments: {
          language: 'en',
          markupTheme: 'red-blue',
          latexCommentStyle: 'todonotes',
          defaultExportComments: true,
          defaultExportTrackChanges: true,
          markOnboarded: true,
          checkEnvironment: true,
        },
      });
      assert.equal(cfgResp.result.structuredContent.onboarding.completed, true);
      assert.equal(cfgResp.result.structuredContent.uiPrefs.language, 'en');

      // Test dedicated AI Reviewer role via add_review_comment (auto-context + default AI Reviewer author!)
      const addAiResp = await s.rpc('tools/call', {
        name: 'add_review_comment',
        arguments: {
          filePath: mdPath,
          quote: 'linear scaling',
          body: 'Consider adding strong-scaling efficiency numbers alongside weak scaling.',
          category: 'question',
        },
      });
      assert.ok(!addAiResp.result.isError, addAiResp.result.content[0].text);
      assert.equal(addAiResp.result.structuredContent.author, 'AI Reviewer');
      assert.ok(addAiResp.result.structuredContent.lineHint >= 1);

      // Second open_md_review MUST NOT trigger onboarding again!
      const open2 = await s.rpc('tools/call', {
        name: 'open_md_review',
        arguments: { filePath: mdPath, workspaceRoot: wsDir },
      });
      assert.equal(open2.result.structuredContent.needsOnboarding, false);
      assert.ok(!open2.result.content[0].text.includes('[MarkReview First-Run Onboarding]'));

      // Loopback HTTP security assertions
      const localUrl = new URL(open1.result.structuredContent.localUrl);
      const token = localUrl.searchParams.get('token');
      assert.equal((await fetch(`http://127.0.0.1:${localUrl.port}/`)).status, 401);
      assert.equal(
        (
          await fetch(`http://127.0.0.1:${localUrl.port}/api/tool`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-MD-Review-Token': token, Origin: 'https://evil.test' },
            body: JSON.stringify({ name: 'review_load_document', arguments: { filePath: mdPath } }),
          })
        ).status,
        403,
      );
      const badMtime = await (
        await fetch(`http://127.0.0.1:${localUrl.port}/api/tool`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-MD-Review-Token': token },
          body: JSON.stringify({ name: 'review_check_mtime', arguments: { filePath: bibPath } }),
        })
      ).json();
      assert.equal(badMtime.isError, true);

      // Real .docx export with BOTH native Word comments AND native OOXML <w:ins>/<w:del> Track Changes!
      const pyReady = Boolean(cfgResp.result.structuredContent.pythonDocx?.available);
      if (pyReady) {
        const docxRpc = await s.rpc('tools/call', {
          name: 'export_reviewed_paper',
          arguments: {
            filePath: mdPath,
            format: 'docx',
            includeComments: true,
            includeTrackChanges: true,
            workspaceRoot: wsDir,
          },
        });
        assert.ok(!docxRpc.result.isError, docxRpc.result.content[0].text);
        const outDocx = docxRpc.result.structuredContent.outputPath;
        assert.ok(fs.existsSync(outDocx));

        // Inspect actual OOXML inside .docx zip using the detected Python command (CI-safe on Ubuntu & Windows)
        const rawPyCmd = String(cfgResp.result.structuredContent.pythonDocx?.command || (process.platform === 'win32' ? 'python' : 'python3'))
          .replace(/\s*\([^)]*\)\s*$/, '')
          .trim();
        const pyTokens = rawPyCmd.split(/\s+/);
        const pyCmd = pyTokens[0];
        const pyPrefix = pyTokens.slice(1);
        const pyInspect =
          'import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); doc=z.read("word/document.xml").decode(); com=z.read("word/comments.xml").decode() if "word/comments.xml" in z.namelist() else ""; print(int("<w:ins " in doc), int("<w:del " in doc), int("<w:delText" in doc), int("Clarify scaling complexity" in com), int("Local MD/MC Algorithms" in doc), int("未自动定位的审阅批注" not in doc))';
        const flags = execFileSync(pyCmd, [...pyPrefix, '-c', pyInspect, outDocx], { encoding: 'utf8' }).trim();
        assert.equal(flags, '1 1 1 1 1 1', `Expected native OOXML ins/del/delText/comments/refs/no-appendix; got: ${flags}`);
        console.log('[PASS] 3a-docx. Native Word OOXML <w:ins>, <w:del>, <w:delText>, word/comments.xml & References verified!');
      } else {
        console.log('[SKIP] 3a-docx. python-docx not installed in this environment');
      }

      console.log('[PASS] 3a. Codex/DSH mode (7-tool gating, AI Reviewer role, first-run onboarding, loopback security)');
    } finally {
      s.child.kill();
    }
  }

  // 3b. MCP Apps host mode (Antigravity / Cursor / ZCode -> 24 tools enabled)
  {
    const s = spawnMcp([]);
    try {
      await s.rpc('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {
          extensions: {
            'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
          },
        },
        clientInfo: { name: 'cursor', version: '1.0.0' },
      });
      s.notify('notifications/initialized', {});
      await new Promise((r) => setTimeout(r, 120));
      const toolsResp = await s.rpc('tools/list', {});
      assert.equal(toolsResp.result.tools.length, 24, `MCP Apps host expected 24 tools, got ${toolsResp.result.tools.length}`);
      console.log('[PASS] 3b. Antigravity/Cursor/ZCode MCP Apps mode (24 tools enabled)');
    } finally {
      s.child.kill();
    }
  }

  console.log('\n=== ALL MARKREVIEW TESTS PASSED ===');
} finally {
  setTimeout(() => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore cleanup lock
    }
  }, 300);
}
