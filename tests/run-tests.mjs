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
        export { SideinkProtocolStore } from './packages/core/src/index.ts';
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
    const baseZh = '在单个文档段落 $m$ 的单轮校对中，算法提供两种精确修订方案：';
    const curZh =
      '系统并行批改时要求指明相邻字符的偏移以构建索引缓存，在只检查中文标点的情况下，修订方案需要单独说明。在单个文档段落 $m$ 的单轮校对中，提供两种精确修订方案：';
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
    `@article{wang2024,\n  author = {Wei Wang and Li Zhang},\n  title = {Plain-Text Collaborative Reviewing},\n  journal = {Journal of Academic Tools},\n  year = {2024}\n}\n`,
    'utf8',
  );

  const baselineMd = `---
title: Plain-Text Academic Review Workflow
author: Tester
abstract: We study lightweight plain-text reviewing workflows for collaborative technical writing.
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

    // Partial-write PNG integrity guard + image fingerprint detection
    assert.equal(lib.isCompleteImageBuffer(png1x1, '.png'), true);
    assert.equal(lib.isCompleteImageBuffer(png1x1.subarray(0, 24), '.png'), false, 'Truncated PNG without IEND must be rejected');
    const fpBefore = lib.getImageFingerprints(mdPath, ['fig 1.png'], wsDir);
    assert.ok(fpBefore['fig 1.png'], 'Expected image fingerprint for fig 1.png');

    // Seed baseline + comment on Abstract, body paragraph & Figure region, then apply edit
    const sc = lib.loadOrInitSidecar(mdPath, baselineMd);
    sc.comments.push(
      {
        id: 'c_abs',
        quote: 'plain-text reviewing workflows',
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
      {
        id: 'c_fig',
        quote: '[Fig] fig 1.png · Top-Right',
        prefix: '',
        suffix: '',
        headingContext: 'Deep Subheading',
        lineHint: 15,
        body: 'Enlarge legend font in the top-right panel.',
        author: 'Reviewer',
        category: 'polish',
        status: 'open',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        replies: [],
        imageAnchor: {
          src: 'fig 1.png',
          kind: 'rect',
          x: 0.62,
          y: 0.12,
          w: 0.3,
          h: 0.25,
          naturalWidth: 800,
          naturalHeight: 500,
        },
      },
    );
    lib.saveSidecar(mdPath, sc);
    fs.writeFileSync(mdPath, editedMd, 'utf8');

    // Test LaTeX export: inline `% [MD-REVIEW]` comments anchored directly above matching blocks & figures + Track Changes
    const texPercent = lib.exportPaperToLatex(mdPath, {
      outputPath: path.join(wsDir, 'paper-percent.tex'),
      includeComments: true,
      includeTrackChanges: true,
      latexCommentStyle: 'percent',
      workspaceRoot: wsDir,
    });
    assert.equal(texPercent.anchoredComments, 3);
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
    assert.ok(
      texStr.includes('Enlarge legend font in the top-right panel.') &&
        texStr.indexOf('Enlarge legend font') < texStr.indexOf('\\begin{figure}'),
      'Figure comment in percent mode was NOT placed directly before \\begin{figure}!',
    );

    // Test LaTeX export: visible PDF `\todo[inline]` annotations (figure todo MUST be outside float after \end{figure}!)
    const texTodo = lib.exportPaperToLatex(mdPath, {
      outputPath: path.join(wsDir, 'paper-todo.tex'),
      includeComments: true,
      latexCommentStyle: 'todonotes',
      workspaceRoot: wsDir,
    });
    assert.equal(texTodo.anchoredComments, 3);
    assert.equal(texTodo.appendixComments, 0);
    const todoStr = fs.readFileSync(texTodo.outputPath, 'utf8');
    assert.ok(todoStr.includes('\\usepackage[colorinlistoftodos,textsize=footnotesize]{todonotes}'));
    assert.ok(todoStr.includes('\\todo[inline,color=cyan!25]{'));
    assert.ok(
      todoStr.indexOf('\\end{figure}') < todoStr.indexOf('Enlarge legend font'),
      'Figure \\todo[inline] must be placed safely AFTER \\end{figure}!',
    );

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
      assert.equal(names.length, 8, `Non-UI host must expose only 8 model tools; got ${names.length}: ${names.join(', ')}`);
      assert.ok(names.includes('add_review_comment'), 'Expected add_review_comment model tool');
      assert.ok(names.includes('propose_edit'), 'Expected Option C propose_edit model tool');

      // First open_md_review MUST trigger First-Run Onboarding!
      const open1 = await s.rpc('tools/call', {
        name: 'open_md_review',
        arguments: { filePath: mdPath, workspaceRoot: wsDir },
      });
      assert.equal(open1.result.structuredContent.needsOnboarding, true);
      assert.ok(open1.result.content[0].text.includes('[Sideink First-Run Onboarding]'));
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
          quote: 'collaborative technical writing',
          body: 'Consider adding strong-scaling efficiency numbers alongside weak scaling.',
          category: 'question',
        },
      });
      assert.ok(!addAiResp.result.isError, addAiResp.result.content[0].text);
      assert.equal(addAiResp.result.structuredContent.author, 'AI Commenter');
      assert.ok(addAiResp.result.structuredContent.lineHint >= 1);

      // Second open_md_review MUST NOT trigger onboarding again!
      const open2 = await s.rpc('tools/call', {
        name: 'open_md_review',
        arguments: { filePath: mdPath, workspaceRoot: wsDir },
      });
      assert.equal(open2.result.structuredContent.needsOnboarding, false);
      assert.ok(!open2.result.content[0].text.includes('[Sideink First-Run Onboarding]'));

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

      // Verify figure annotation snapshot creation + dual-track get_review_comments + image fingerprint update + snapshot cleanup
      const pngDataUri = `data:image/png;base64,${png1x1.toString('base64')}`;
      const figAddRes = await (
        await fetch(`http://127.0.0.1:${localUrl.port}/api/tool`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-MD-Review-Token': token },
          body: JSON.stringify({
            name: 'review_add_comment',
            arguments: {
              filePath: mdPath,
              quote: '[Fig] fig 1.png · Top-Right',
              body: 'Check axis ticks in the boxed region.',
              category: 'revision',
              author: 'Tester',
              imageAnchor: {
                src: 'fig 1.png',
                kind: 'rect',
                x: 0.65,
                y: 0.1,
                w: 0.25,
                h: 0.25,
                naturalWidth: 1000,
                naturalHeight: 600,
              },
              annotatedImageDataUri: pngDataUri,
            },
          }),
        })
      ).json();
      assert.ok(!figAddRes.isError, 'review_add_comment with imageAnchor failed');
      const createdFigComment = figAddRes.structuredContent.comment;
      assert.ok(createdFigComment.imageAnchor?.annotatedImagePath, 'Expected annotatedImagePath');
      const snapAbsPath = path.join(wsDir, '.sideink', 'local', createdFigComment.imageAnchor.annotatedImagePath);
      assert.ok(fs.existsSync(snapAbsPath), `Annotated snapshot PNG must exist on disk at ${snapAbsPath}`);
      assert.equal(fs.existsSync(path.join(wsDir, '.md-review')), false, 'P0-1: unified store must never create legacy .md-review/ directory');

      // P0-1 Cross-Client Single-Store Contract: comment written by VS Code/Obsidian (@sideink/core) appears immediately in MCP get_review_comments!
      const coreStore = lib.SideinkProtocolStore.forFile(wsDir, mdPath, '.sideink').store;
      const crossThr = coreStore.createThread(mdPath, {
        anchor: { kind: 'text', quote: 'per run', prefix: '', suffix: '', sectionPath: 'Introduction', lineHint: 10 },
        quote: 'per run',
        sectionPath: 'Introduction',
        lineHint: 10,
        body: 'Cross-client single-store check from VS Code/Obsidian.',
        author: 'CoAuthor',
        authorRole: 'human',
        category: 'question',
        status: 'open',
      });

      // Dual-track delivery in get_review_comments (structured coords + absolute snapshot path for read_file)
      const getCommentsRpc = await s.rpc('tools/call', {
        name: 'get_review_comments',
        arguments: { filePath: mdPath, status: 'open' },
      });
      const commentsText = getCommentsRpc.result.content[0].text;
      assert.ok(commentsText.includes('Cross-client single-store check from VS Code/Obsidian.'), 'P0-1: thread written by @sideink/core must be visible in MCP get_review_comments');
      coreStore.deleteThread(mdPath, crossThr.id);

      // P0-7: save_review_baseline refuses to overwrite pending Track Changes without force=true
      const blockedBl = await s.rpc('tools/call', {
        name: 'save_review_baseline',
        arguments: { filePath: mdPath, label: 'Accidental reset' },
      });
      assert.equal(blockedBl.result.isError, true, 'save_review_baseline must refuse overwriting unreviewed Track Changes without force=true');
      assert.ok(commentsText.includes('Figure anchor: "fig 1.png"') && commentsText.includes('top-right'), `get_review_comments missing Figure Anchor line:\n${commentsText}`);
      assert.ok(commentsText.includes('Annotated snapshot') && commentsText.includes('read_file') && commentsText.includes(snapAbsPath), 'get_review_comments missing snapshot read_file path');

      // AI Reviewer tool add_review_comment also accepts imageAnchor
      const aiFigRpc = await s.rpc('tools/call', {
        name: 'add_review_comment',
        arguments: {
          filePath: mdPath,
          quote: '[Fig] fig 1.png',
          body: 'AI note: consider adding error bars to panel b.',
          category: 'question',
          imageAnchor: { src: 'fig 1.png', kind: 'point', x: 0.5, y: 0.5, w: 0, h: 0 },
        },
      });
      assert.ok(!aiFigRpc.result.isError, 'add_review_comment with imageAnchor failed');
      assert.equal(aiFigRpc.result.structuredContent.imageAnchor?.kind, 'point');

      // Image fingerprint updates immediately when figure is overwritten on disk
      const mtime1 = await (
        await fetch(`http://127.0.0.1:${localUrl.port}/api/tool`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-MD-Review-Token': token },
          body: JSON.stringify({
            name: 'review_check_mtime',
            arguments: { filePath: mdPath, workspaceRoot: wsDir, imageSrcs: ['fig 1.png'] },
          }),
        })
      ).json();
      const fp1 = mtime1.structuredContent?.imageFingerprints?.['fig 1.png'];
      assert.ok(fp1, 'Expected imageFingerprint from review_check_mtime');
      const figAbs = path.join(figDir, 'fig 1.png');
      const pngPadded = Buffer.concat([png1x1.subarray(0, png1x1.length - 12), Buffer.from([0, 0, 0, 0, 0x74, 0x45, 0x58, 0x74, 0, 0, 0, 0]), png1x1.subarray(png1x1.length - 12)]);
      fs.writeFileSync(figAbs, pngPadded);
      const mtime2 = await (
        await fetch(`http://127.0.0.1:${localUrl.port}/api/tool`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-MD-Review-Token': token },
          body: JSON.stringify({
            name: 'review_check_mtime',
            arguments: { filePath: mdPath, workspaceRoot: wsDir, imageSrcs: ['fig 1.png'] },
          }),
        })
      ).json();
      const fp2 = mtime2.structuredContent?.imageFingerprints?.['fig 1.png'];
      assert.notEqual(fp1, fp2, 'imageFingerprint must change when figure file is updated on disk');
      // Restore valid 1x1 PNG before .docx export
      fs.writeFileSync(figAbs, png1x1);

      // Deleting figure comment automatically cleans up its .md-review/annotated/<id>.png file!
      await fetch(`http://127.0.0.1:${localUrl.port}/api/tool`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-MD-Review-Token': token },
        body: JSON.stringify({
          name: 'review_delete_comment',
          arguments: { filePath: mdPath, commentId: createdFigComment.id },
        }),
      });
      assert.equal(fs.existsSync(snapAbsPath), false, 'Deleting figure comment must clean up annotated PNG snapshot');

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
          'import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); doc=z.read("word/document.xml").decode(); com=z.read("word/comments.xml").decode() if "word/comments.xml" in z.namelist() else ""; print(int("<w:ins " in doc), int("<w:del " in doc), int("<w:delText" in doc), int("Clarify scaling complexity" in com), int("Enlarge legend font" in com), int("Plain-Text Collaborative Reviewing" in doc), int("附：未直接定位到正文的审阅批注" not in doc), int("\\ue010" not in doc))';
        const flags = execFileSync(pyCmd, [...pyPrefix, '-c', pyInspect, outDocx], { encoding: 'utf8' }).trim();
        assert.equal(flags, '1 1 1 1 1 1 1 1', `Expected native OOXML ins/del/delText/comments/figComment/refs/no-appendix/no-pua; got: ${flags}`);

        // Verify M0 bugfixes: PUA sentinel stripping in code/math blocks, explicit SVG warning placeholder, and directory-safe figure matching!
        const m0Dir = path.join(tmpRoot, 'm0-docx-edge');
        fs.mkdirSync(path.join(m0Dir, 'exp1'), { recursive: true });
        fs.mkdirSync(path.join(m0Dir, 'exp2'), { recursive: true });
        fs.writeFileSync(path.join(m0Dir, 'exp1', 'loss.png'), png1x1);
        fs.writeFileSync(path.join(m0Dir, 'exp2', 'loss.png'), png1x1);
        fs.writeFileSync(path.join(m0Dir, 'diagram.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>', 'utf8');
        const m0MdPath = path.join(m0Dir, 'edge.md');
        const m0Base = '## Edge\n\n```py\nx = 1\n```\n\n$$\na = 1\n$$\n\n![Exp1](exp1/loss.png)\n\n![Exp2](exp2/loss.png)\n\n![Vec](diagram.svg)\n';
        const m0Cur = '## Edge\n\n```py\nx = 2\n```\n\n$$\na = 2\n$$\n\n![Exp1](exp1/loss.png)\n\n![Exp2](exp2/loss.png)\n\n![Vec](diagram.svg)\n';
        fs.writeFileSync(m0MdPath, m0Base, 'utf8');
        const m0Sidecar = lib.loadOrInitSidecar(m0MdPath, m0Base);
        m0Sidecar.comments.push({
          id: 'cmt-exp2-only',
          quote: 'Exp2',
          prefix: '',
          suffix: '',
          headingContext: 'Edge',
          lineHint: 12,
          body: 'Only for exp2 loss chart',
          author: 'Author',
          category: 'revision',
          status: 'open',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          replies: [],
          imageAnchor: { src: 'exp2/loss.png', kind: 'point', x: 0.5, y: 0.5, w: 0, h: 0 },
        });
        lib.saveSidecar(m0MdPath, m0Sidecar);
        fs.writeFileSync(m0MdPath, m0Cur, 'utf8');
        const edgeRpc = await s.rpc('tools/call', {
          name: 'export_reviewed_paper',
          arguments: {
            filePath: m0MdPath,
            format: 'docx',
            includeComments: true,
            includeTrackChanges: true,
            workspaceRoot: m0Dir,
          },
        });
        assert.ok(!edgeRpc.result.isError, edgeRpc.result.content[0].text);
        const edgeDocxPath = edgeRpc.result.structuredContent.outputPath;
        assert.ok(fs.existsSync(edgeDocxPath));
        const edgeInspect =
          'import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); doc=z.read("word/document.xml").decode(); com=z.read("word/comments.xml").decode() if "word/comments.xml" in z.namelist() else ""; print(int("\\ue010" not in doc and "\\ue011" not in doc and "\\ue012" not in doc and "\\ue013" not in doc), int("Figure not embedded: diagram.svg" in doc), int(com.count("Only for exp2 loss chart") == 1), int("附：未直接定位到正文的审阅批注" not in doc))';
        const edgeFlags = execFileSync(pyCmd, [...pyPrefix, '-c', edgeInspect, edgeDocxPath], { encoding: 'utf8' }).trim();
        assert.equal(edgeFlags, '1 1 1 1', `Expected M0 .docx edge invariants (no PUA / SVG warning / single exp2 comment / no appendix); got: ${edgeFlags}`);
        console.log('[PASS] 3a-docx. Native Word OOXML <w:ins>, <w:del>, <w:delText>, figure comments, M0 PUA/SVG/dir-safe invariants & References verified!');
      } else {
        console.log('[SKIP] 3a-docx. python-docx not installed in this environment');
      }

      // Verify Option C propose_edit + Protocol v2 .tex support over real MCP stdio!
      const texDir = path.join(tmpRoot, 'mcp-tex-v2');
      fs.mkdirSync(texDir, { recursive: true });
      const texFile = path.join(texDir, 'main.tex');
      fs.writeFileSync(texFile, '\\section{Intro}\nOriginal claim in LaTeX.\n', 'utf8');
      const texCmt = await s.rpc('tools/call', {
        name: 'add_review_comment',
        arguments: {
          filePath: texFile,
          quote: 'Original claim',
          body: 'Add citation for this claim.',
          category: 'citation',
        },
      });
      assert.ok(!texCmt.result.isError, texCmt.result.content[0].text);
      assert.equal(texCmt.result.structuredContent.protocolVersion, 2);
      const texProp = await s.rpc('tools/call', {
        name: 'propose_edit',
        arguments: {
          filePath: texFile,
          oldText: 'Original claim in LaTeX.',
          newText: 'Verified claim in LaTeX \\cite{wang2024}.',
          rationale: 'Back claim with citation',
          workspaceRoot: texDir,
        },
      });
      assert.ok(!texProp.result.isError, texProp.result.content[0].text);
      assert.equal(texProp.result.structuredContent.status, 'pending');
      const badProp = await s.rpc('tools/call', {
        name: 'propose_edit',
        arguments: {
          filePath: texFile,
          oldText: 'nonexistent anchor snippet',
          newText: 'replacement',
          rationale: 'Should fail cleanly',
          workspaceRoot: texDir,
        },
      });
      assert.equal(badProp.result.isError, true, 'propose_edit must reject non-matching oldText');
      assert.equal(fs.readFileSync(texFile, 'utf8'), '\\section{Intro}\nOriginal claim in LaTeX.\n', 'propose_edit must keep source .tex untouched');

      console.log('[PASS] 3a. Codex/DSH mode (8-tool gating, AI Commenter role, .tex Protocol v2, propose_edit, onboarding, loopback security)');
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
      assert.equal(toolsResp.result.tools.length, 25, `MCP Apps host expected 25 tools, got ${toolsResp.result.tools.length}`);
      console.log('[PASS] 3b. Antigravity/Cursor/ZCode MCP Apps mode (25 tools enabled)');
    } finally {
      s.child.kill();
    }
  }

  // 4. M0 CLI UX Checks (--help, --version, --demo --no-open)
  {
    const verOut = execFileSync(process.execPath, [DIST_SERVER, '--version'], { encoding: 'utf8' }).trim();
    assert.match(verOut, /^\d+\.\d+\.\d+$/, `Expected semver from --version, got: ${verOut}`);
    const helpOut = execFileSync(process.execPath, [DIST_SERVER, '--help'], { encoding: 'utf8' });
    assert.ok(helpOut.includes('--demo') && helpOut.includes('--serve') && helpOut.includes('--stdio'), 'Expected CLI help text');

    const demoChild = spawn(process.execPath, [DIST_SERVER, '--demo', '--no-open'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, MD_REVIEW_DATA_DIR: tmpDataDir },
    });
    try {
      const demoUrl = await new Promise((resolve, reject) => {
        let out = '';
        const t = setTimeout(() => reject(new Error(`--demo timed out; output=${out}`)), 8000);
        demoChild.stdout.on('data', (chunk) => {
          out += chunk.toString('utf8');
          const m = out.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[a-f0-9]+/);
          if (m) {
            clearTimeout(t);
            resolve(m[0]);
          }
        });
        demoChild.on('exit', (code) => {
          clearTimeout(t);
          reject(new Error(`--demo exited prematurely (${code}): ${out}`));
        });
      });
      const resp = await fetch(demoUrl);
      assert.equal(resp.status, 200, 'Expected HTTP 200 from --demo server');
      const html = await resp.text();
      assert.ok(html.includes('Sideink'), 'Expected Sideink UI HTML from --demo server');
      console.log('[PASS] 4. CLI ergonomics (--version, --help, --demo interactive workspace)');
    } finally {
      demoChild.kill();
    }
  }

  console.log('\n=== ALL SIDEINK TESTS PASSED ===');
} finally {
  setTimeout(() => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore cleanup lock
    }
  }, 300);
}
