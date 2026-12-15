import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../../..');
const coreMod = await import(pathToFileURL(path.join(root, 'packages/core/dist/index.js')).href);

const {
  SideinkProtocolStore,
  resolveReviewRoot,
  computeRevisionsV3,
  computeMinimalEditRange,
  acceptHunkOnBaseline,
  rejectHunkWithMerge,
  resolveThreadAnchor,
  buildTexProjectGraph,
  extractTexFigures,
  extractSectionHeadingAtLine,
  withShortDirLock,
  sha256Text,
  resolveUniqueProposalRange,
  exportMarkdownToDocx,
} = coreMod;

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sideink-core-test-'));

try {
  // 1. Unified resolveReviewRoot + Single-Thread Store + os.tmpdir Lock + Corrupt JSON Guard + CAS
  {
    const ws = path.join(tmpRoot, 'ws-proto');
    fs.mkdirSync(ws, { recursive: true });
    const mdFile = path.join(ws, 'paper.md');
    fs.writeFileSync(mdFile, '# Intro\n\nAlpha beta gamma delta.\n', 'utf8');

    const store = new SideinkProtocolStore(ws);
    store.ensureInitialized('markdown');
    const gi = fs.readFileSync(path.join(ws, '.sideink', '.gitignore'), 'utf8');
    assert.ok(gi.includes('local/'), '.sideink/.gitignore must ignore local/');
    assert.ok(store.locksDir.startsWith(os.tmpdir()), 'Locks MUST live in os.tmpdir(), never inside workspace!');

    // Unified root discovery: Obsidian asking for `_sideink` in a workspace that already has `.sideink` MUST reuse `.sideink`!
    const resObs = resolveReviewRoot(ws, mdFile, '_sideink');
    assert.equal(resObs.sidecarDirName, '.sideink');
    assert.equal(resObs.conflictBothDirs, false);

    const t1 = store.createThread(mdFile, {
      anchor: { kind: 'text', quote: 'beta gamma', prefix: 'Alpha ', suffix: ' delta.', sectionPath: 'Intro', lineHint: 3 },
      quote: 'beta gamma',
      body: 'Clarify definition.',
      author: 'Author',
      category: 'revision',
    });
    assert.equal(t1.rev, 1);
    assert.equal(t1.authorRole, 'human');

    const t2 = store.createThread(mdFile, {
      anchor: { kind: 'text', quote: 'Alpha', prefix: '', suffix: ' beta', sectionPath: 'Intro', lineHint: 3 },
      quote: 'Alpha',
      body: 'Consider expanding intro.',
      author: 'AI Commenter',
      category: 'polish',
    });
    assert.equal(t2.authorRole, 'ai');

    // Drop a corrupted JSON file into threads/ -> MUST NOT crash listThreads()!
    fs.writeFileSync(path.join(ws, '.sideink', 'threads', 'corrupt_half_synced.json'), '{broken json', 'utf8');
    store.invalidateMemoryCache();
    const listed = store.listThreads(mdFile);
    assert.equal(listed.length, 2, 'Corrupt thread file must be gracefully skipped');
    assert.ok(store.getCorruptThreadFiles().includes('corrupt_half_synced.json'));

    // CAS update succeeds on matching rev, throws on stale rev
    const updated = store.updateThread(mdFile, t1.id, (cur) => ({ ...cur, body: 'Updated note' }), 1);
    assert.equal(updated.rev, 2);
    assert.throws(() => store.updateThread(mdFile, t1.id, (cur) => ({ ...cur, body: 'Stale write' }), 1), /CAS revision conflict/);

    // Reply deduplication by replyId
    const rep1 = store.replyToThread(mdFile, t1.id, { id: 'rep_fixed_1', author: 'AI Commenter', body: 'Done.', resolve: true });
    const rep2 = store.replyToThread(mdFile, t1.id, { id: 'rep_fixed_1', author: 'AI Commenter', body: 'Done.', resolve: true });
    assert.equal(rep1.replies.length, 1);
    assert.equal(rep2.replies.length, 1, 'Duplicate replyId must be deduplicated');

    // Stale lock auto-reaping (>5s)
    const staleLock = path.join(store.locksDir, 'stale.lock');
    fs.mkdirSync(staleLock, { recursive: true });
    const oldTime = new Date(Date.now() - 10_000);
    fs.utimesSync(staleLock, oldTime, oldTime);
    assert.equal(withShortDirLock(staleLock, () => 42), 42);
    assert.equal(fs.existsSync(staleLock), false);

    // Dual-dir conflict detection when both `.sideink` and `_sideink` exist
    new SideinkProtocolStore(ws, '_sideink').ensureInitialized('markdown');
    const conflictCheck = resolveReviewRoot(ws, mdFile, '.sideink');
    assert.equal(conflictCheck.conflictBothDirs, true, 'Must detect conflict when both .sideink and _sideink exist');

    console.log('[PASS] 1. Unified resolveReviewRoot, .sideink/ store, os.tmpdir lock, corrupt-JSON guard & CAS');
  }

  // 2. P0-2 Hot/Cold Split: Lightweight Single Baseline + Content-Addressed Gzipped Checkpoints + diff3 minimalEdit
  {
    const ws = path.join(tmpRoot, 'ws-optc');
    fs.mkdirSync(ws, { recursive: true });
    const mdFile = path.join(ws, 'draft.md');
    const baseline = 'Paragraph one introduces the model.\n\nParagraph two reports baseline accuracy of 81%.\n';
    const aiAfter = 'Paragraph one introduces the model.\n\nParagraph two reports improved accuracy of 94%.\n';
    const humanAlsoEdited = 'Paragraph one thoroughly introduces our novel model.\n\nParagraph two reports improved accuracy of 94%.\n';
    const humanOverlapped = 'Paragraph one introduces the model.\n\nParagraph two reports manually-tuned accuracy of 95%.\n';

    fs.writeFileSync(mdFile, baseline, 'utf8');
    const store = new SideinkProtocolStore(ws);
    store.loadOrInitBaseline(mdFile, baseline, 'B0');
    for (let k = 0; k < 40; k++) {
      store.recordCheckpoint(mdFile, `${baseline}\nstep-${k}\n${'x'.repeat(2000)}`, 'human', `step-${k}`);
    }
    const blState = store.loadOrInitBaseline(mdFile, baseline);
    assert.equal(blState.checkpoints.length, 32, 'Gzipped checkpoint index must cap at 32 entries');
    // Verify baseline file stays tiny constant size (does NOT contain 32 full copies!)
    const { docKey } = store.getDocIdentity(mdFile);
    const baseFileSize = fs.statSync(path.join(store.baselinesDir, `${docKey}.base.json`)).size;
    assert.ok(baseFileSize < 2048, `Baseline JSON must stay tiny constant size, got ${baseFileSize} bytes`);
    // Verify checkpoint content decompresses cleanly
    const latestTxt = store.readCheckpointContent(mdFile, blState.checkpoints[blState.checkpoints.length - 1].id);
    assert.ok(latestTxt && latestTxt.includes('step-39'), 'Gzipped checkpoint must decompress cleanly');

    const aiHunks = computeRevisionsV3(baseline, aiAfter, { format: 'markdown', softWrap: false });
    assert.ok(aiHunks.length >= 1);

    let mergedDoc = humanAlsoEdited;
    for (const h of [...aiHunks].reverse()) {
      const res = rejectHunkWithMerge(baseline, aiAfter, mergedDoc, h);
      assert.equal(res.ok, true, `Expected clean diff3 reject: ${res.reason}`);
      assert.ok(res.minimalEdit, 'Reject must return minimalEdit range');
      const patched = mergedDoc.slice(0, res.minimalEdit.start) + res.minimalEdit.insert + mergedDoc.slice(res.minimalEdit.end);
      assert.equal(patched, res.newDoc, 'minimalEdit must produce exact newDoc');
      assert.ok(res.minimalEdit.end - res.minimalEdit.start < 30, 'minimalEdit must NOT replace whole document');
      mergedDoc = res.newDoc;
    }
    assert.ok(mergedDoc.includes('thoroughly introduces our novel model'));
    assert.ok(mergedDoc.includes('baseline accuracy of 81%'));

    const overlapRes = rejectHunkWithMerge(baseline, aiAfter, humanOverlapped, aiHunks[0]);
    assert.equal(overlapRes.ok, false);
    assert.equal(overlapRes.conflict, true);

    const minE = computeMinimalEditRange('hello world today', 'hello brave world today');
    assert.deepEqual(minE, { start: 6, end: 6, insert: 'brave ' });
    assert.notEqual(acceptHunkOnBaseline(baseline, aiHunks[0]), baseline);

    console.log('[PASS] 2. P0-2 gzipped checkpoints, tiny constant baseline, diff3 & minimalEdit range');
  }

  // 3. P0-4 CRLF Offset-Safe Soft-Wrap + Verbatim/Percent Protection + Fail-Safe LaTeX Tokenizer
  {
    // Windows CRLF `.tex` with 80-col reflow + `%` line-end join + verbatim + \citep + \cref!
    const texCrlfBefore = [
      '\\section{Introduction}',
      'Modern algorithms achieve strong convergence',
      'across large benchmarks \\citep{vaswani2017attention}',
      'with minimal overhead as shown in \\cref{eq:loss}.',
      'Word% ',
      'join here.',
      '\\begin{verbatim}',
      'line1',
      'line2',
      '\\end{verbatim}',
      '\\includegraphics[width=0.8\\linewidth,page=2]{figs/scaling}',
    ].join('\r\n');

    const texCrlfReflow = [
      '\\section{Introduction}',
      'Modern algorithms achieve',
      'strong convergence across large',
      'benchmarks \\citep{vaswani2017attention} with',
      'minimal overhead as shown in',
      '\\cref{eq:loss}.',
      'Word% ',
      'join here.',
      '\\begin{verbatim}',
      'line1',
      'line2',
      '\\end{verbatim}',
      '\\includegraphics[width=0.8\\linewidth,page=2]{figs/scaling}',
    ].join('\r\n');

    assert.equal(
      computeRevisionsV3(texCrlfBefore, texCrlfReflow, { format: 'latex', softWrap: true }).length,
      0,
      'Windows CRLF soft-wrap reflow MUST produce 0 fake redlines!',
    );

    // Semantic change in CRLF document MUST map to exact UTF-16 raw offsets in CRLF string!
    const texCrlfEdit = texCrlfReflow.replace('strong convergence', 'quadratic convergence');
    const crlfHunks = computeRevisionsV3(texCrlfBefore, texCrlfEdit, { format: 'latex', softWrap: true });
    assert.equal(crlfHunks.length, 1);
    assert.equal(texCrlfEdit.slice(crlfHunks[0].newStart, crlfHunks[0].newEnd), 'quadratic');
    assert.equal(texCrlfBefore.slice(crlfHunks[0].oldStart, crlfHunks[0].oldEnd), 'strong');

    // Verbatim line break change MUST NOT be swallowed by soft-wrap!
    const texVerbEdit = texCrlfBefore.replace('line1\r\nline2', 'line1 line2');
    assert.ok(
      computeRevisionsV3(texCrlfBefore, texVerbEdit, { format: 'latex', softWrap: true }).length >= 1,
      'Verbatim environment line break MUST remain significant!',
    );

    // Fail-safe tokenizer: unclosed `$` and broken `\cite{` MUST NOT swallow following paragraphs!
    const malformedBefore = 'Budget is $5 plus broken \\cite{unclosed_key\n\nSecond paragraph has baseline accuracy.\n';
    const malformedAfter = 'Budget is $5 plus broken \\cite{unclosed_key\n\nSecond paragraph has improved accuracy.\n';
    const malHunks = computeRevisionsV3(malformedBefore, malformedAfter, { format: 'latex', softWrap: true });
    assert.equal(malHunks.length, 1);
    assert.equal(malHunks[0].oldText, 'baseline');
    assert.equal(malHunks[0].newText, 'improved');

    const figLoc = resolveThreadAnchor(texCrlfBefore, {
      quote: 'Scaling figure',
      lineHint: 11,
      anchor: { kind: 'figure', src: 'figs/scaling.pdf', shape: 'rect', x: 0.1, y: 0.2, w: 0.3, h: 0.2 },
    });
    assert.equal(figLoc.tier, 'figure-line');
    assert.equal(figLoc.line, 11);

    console.log('[PASS] 3. P0-4 CRLF offset-safe soft-wrap, verbatim/% guards & fail-safe LaTeX tokenizer');
  }

  // 4. Image SHA-256 Fast-Path Cache + Idempotent Double-Migration from `.md-review/` & `.markreview/`
  {
    const ws = path.join(tmpRoot, 'ws-mig');
    fs.mkdirSync(path.join(ws, 'figures'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.md-review'), { recursive: true });
    const mdFile = path.join(ws, 'paper.md');
    const imgFile = path.join(ws, 'figures', 'plot.png');
    fs.writeFileSync(mdFile, '# Results\n\n![Plot](figures/plot.png)\n', 'utf8');
    fs.writeFileSync(imgFile, Buffer.from([137, 80, 78, 71, 1, 2, 3, 4]));

    fs.writeFileSync(
      SideinkProtocolStore.getLegacySidecarPath(mdFile),
      JSON.stringify({
        version: 1,
        filePath: mdFile,
        baseline: { content: '# Results\n\nOld text\n', updatedAt: new Date().toISOString(), label: 'v1' },
        history: [],
        comments: [
          {
            id: 'cmt-v1-fig',
            quote: 'Plot',
            prefix: '',
            suffix: '',
            headingContext: 'Results',
            lineHint: 3,
            body: 'Fix y-axis label',
            author: 'Reviewer',
            category: 'revision',
            status: 'open',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            replies: [],
            imageAnchor: { src: 'figures/plot.png', kind: 'rect', x: 0.1, y: 0.1, w: 0.4, h: 0.3 },
          },
        ],
      }),
      'utf8',
    );

    const store = new SideinkProtocolStore(ws);
    const mig1 = store.migrateLegacyMdReview(mdFile);
    const mig2 = store.migrateLegacyMdReview(mdFile); // Idempotent second call!
    assert.equal(mig1.migratedThreads, 1);
    assert.equal(mig2.migratedThreads, 0, 'Migration must be strictly idempotent');
    assert.equal(store.listThreads(mdFile).length, 1);

    const h1 = store.computeImageHashFast(imgFile);
    assert.equal(h1.cacheHit, false);
    const h2 = store.computeImageHashFast(imgFile);
    assert.equal(h2.cacheHit, true);

    store.refreshFigureStaleness(mdFile, () => imgFile);
    fs.writeFileSync(imgFile, Buffer.from([137, 80, 78, 71, 9, 8, 7, 6, 5]));
    const st2 = store.refreshFigureStaleness(mdFile, () => imgFile);
    assert.deepEqual(st2.staleIds, ['cmt-v1-fig']);

    console.log('[PASS] 4. Image SHA-256 fast-path cache, stale flagging & idempotent legacy migration');
  }

  // 5. Physical Multi-File `.tex` Project Graph (with shell-escape & verbatim guards + page=2!)
  {
    const ws = path.join(tmpRoot, 'ws-tex');
    fs.mkdirSync(path.join(ws, 'sections'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'figs'), { recursive: true });
    const mainTex = path.join(ws, 'main.tex');
    const sec1Tex = path.join(ws, 'sections', 'method.tex');
    const bibFile = path.join(ws, 'refs.bib');
    const vecPdf = path.join(ws, 'figs', 'arch.pdf');

    fs.writeFileSync(vecPdf, '%PDF-1.4\n%%EOF\n', 'utf8');
    fs.writeFileSync(
      bibFile,
      `@inproceedings{vaswani2017,\n  author = {Ashish Vaswani and Noam Shazeer},\n  title = {Attention Is All You Need},\n  booktitle = {NeurIPS},\n  year = {2017}\n}\n`,
      'utf8',
    );
    fs.writeFileSync(
      mainTex,
      '\\documentclass{article}\n\\graphicspath{{figs/}}\n\\begin{document}\n\\input{sections/method}\n\\input{|"echo evil"}\n\\bibliography{refs}\n\\end{document}\n',
      'utf8',
    );
    fs.writeFileSync(
      sec1Tex,
      [
        '% !TEX root = ../main.tex',
        '\\section{Methodology}',
        '\\begin{verbatim}',
        '\\input{sections/fake_verbatim_include}',
        '\\end{verbatim}',
        'See \\cite{vaswani2017} and Figure~\\ref{fig:arch}.',
        '\\includegraphics[width=0.9\\textwidth,page=2]{arch}',
      ].join('\n'),
      'utf8',
    );

    const graph = buildTexProjectGraph(ws, sec1Tex);
    assert.equal(graph.rootTexRelPath, 'main.tex');
    assert.deepEqual(graph.files.map((f) => f.relPath), ['main.tex', 'sections/method.tex']);
    assert.ok(graph.bibliography.vaswani2017);

    const figs = extractTexFigures(fs.readFileSync(sec1Tex, 'utf8'), sec1Tex, ws, graph.graphicsPaths, mainTex);
    assert.equal(figs.length, 1);
    assert.equal(figs[0].resolvedRelPath, 'figs/arch.pdf');
    assert.equal(figs[0].page, 2);
    assert.equal(extractSectionHeadingAtLine(fs.readFileSync(sec1Tex, 'utf8'), 6, 'latex'), 'Methodology');

    console.log('[PASS] 5. Physical multi-file .tex graph, shell-escape/verbatim guards, page=2 & .bib');
  }

  // 6. 50,000-Word Manuscript Diff Performance Benchmark (with O(n) prefix/suffix fast trim!)
  {
    const para =
      'Modern scientific workflows combine plain-text Markdown and LaTeX manuscripts with automated AI review loops to maintain reproducibility and clarity across multi-author revisions. ';
    const paras = Array.from({ length: 2000 }, (_, i) => `## Section ${i}\n\n${para}Iteration ${i}.\n`);
    const docA = paras.join('\n');
    const parasB = [...paras];
    parasB[1000] = parasB[1000].replace('reproducibility and clarity', 'rigorous reproducibility and typographic clarity');
    const docB = parasB.join('\n');

    const t0 = performance.now();
    const hunks = computeRevisionsV3(docA, docB, { format: 'markdown', softWrap: false });
    const elapsedMs = performance.now() - t0;
    assert.equal(hunks.length, 2);
    assert.ok(elapsedMs < 150, `50k-word diff exceeded fast ceiling (${elapsedMs.toFixed(1)} ms)`);
    console.log(`[PASS] 6. 50k-word manuscript diff latency verified (${elapsedMs.toFixed(1)} ms for ${(docA.length / 1024).toFixed(0)} KiB text)`);
  }

  // 7. v0.9.1 P0: rekeyDocument, rekeyDirectory (segment boundary + idempotency + case-only + conflict guard) & orphan relink
  {
    const ws = path.join(tmpRoot, 'ws-rekey');
    fs.mkdirSync(path.join(ws, 'ch01'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'ch01-extra'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'manuscript'), { recursive: true });

    const f1 = path.join(ws, 'ch01', 'Intro.md');
    const fExtra = path.join(ws, 'ch01-extra', 'Notes.md');
    const fConflict = path.join(ws, 'manuscript', 'existing.md');
    fs.writeFileSync(f1, '# Intro\nOriginal text here.\n', 'utf8');
    fs.writeFileSync(fExtra, '# Extra\nDo not touch.\n', 'utf8');
    fs.writeFileSync(fConflict, '# Existing\nDifferent paper.\n', 'utf8');

    const store = new SideinkProtocolStore(ws, '_sideink');
    assert.equal(store.hasSidecarData(), false);
    assert.equal(store.readBaseline(f1), null);
    assert.equal(store.hasSidecarData(), false, 'readBaseline must remain strictly read-only without creating _sideink/');

    store.setBaseline(f1, '# Intro\nOriginal text here.\n', 'Init');
    store.recordCheckpoint(f1, '# Intro\nEdited draft.\n', 'human', 'Before reject-all');
    store.createThread(f1, {
      anchor: { kind: 'text', quote: 'Original text', prefix: '', suffix: '', sectionPath: 'Intro', lineHint: 2 },
      quote: 'Original text',
      body: 'Tighten intro claim',
      author: 'Reviewer',
    });
    store.createProposal(f1, {
      baseSha256: 'abc',
      oldText: 'Original text',
      newText: 'Sharper text',
      lineHint: 2,
      rationale: 'Clarity',
      author: 'AI Commenter',
    });
    store.setBaseline(fExtra, '# Extra\nDo not touch.\n', 'Init');
    store.setBaseline(fConflict, '# Existing\nDifferent paper.\n', 'Existing');
    store.createThread(fConflict, {
      anchor: { kind: 'text', quote: 'Different', prefix: '', suffix: '', sectionPath: 'Existing', lineHint: 2 },
      quote: 'Different',
      body: 'Keep existing',
      author: 'Author',
    });

    fs.writeFileSync(path.join(store.threadsDir, 'fake (conflicted copy).json'), '{"corrupt":true}', 'utf8');
    assert.equal(store.countSyncConflictFiles(), 1);

    const f1Lower = path.join(ws, 'ch01', 'intro.md');
    const caseRes = store.rekeyDocument(f1, f1Lower);
    assert.equal(caseRes.status, 'applied');
    assert.equal(caseRes.movedThreads, 1);
    assert.equal(caseRes.movedProposals, 1);
    assert.equal(store.listThreads(f1Lower, { forceDisk: true })[0].docRelPath, 'ch01/intro.md');

    const movedDir = path.join(ws, 'manuscript', 'ch01');
    fs.renameSync(path.join(ws, 'ch01'), movedDir);
    const f1Moved = path.join(movedDir, 'intro.md');
    const dirRes1 = store.rekeyDirectory(path.join(ws, 'ch01'), movedDir);
    assert.equal(dirRes1.status, 'applied');
    assert.equal(dirRes1.movedDocs, 1);
    const dirRes2 = store.rekeyDocument(f1Lower, f1Moved);
    assert.equal(dirRes2.status, 'noop', 'Second rekey after folder move must be idempotent noop');
    assert.equal(store.listThreads(f1Moved, { forceDisk: true }).length, 1);
    assert.ok(store.readBaseline(fExtra), 'ch01-extra must NOT be touched when renaming ch01');
    assert.ok(store.getLatestCheckpointByLabel(f1Moved, 'reject-all'), 'Checkpoints must survive folder rekey');

    const confRes = store.rekeyDocument(f1Moved, fConflict);
    assert.equal(confRes.status, 'conflict');
    assert.equal(confRes.conflicts.length, 1);
    assert.equal(store.listThreads(f1Moved, { forceDisk: true }).length, 1, 'Source data preserved on conflict');
    assert.equal(store.listThreads(fConflict, { forceDisk: true }).length, 1, 'Target data preserved on conflict');

    const fExternalMoved = path.join(ws, 'manuscript', 'relocated.md');
    fs.renameSync(f1Moved, fExternalMoved);
    const summaries = store.listWorkspaceSummaries({ forceDisk: true });
    assert.ok(summaries.some((s) => s.docRelPath === 'manuscript/ch01/intro.md' && s.existsOnDisk === false));
    const orphanHits = store.findOrphanMatchesForFile(fExternalMoved, fs.readFileSync(fExternalMoved, 'utf8'));
    assert.equal(orphanHits[0]?.matchReason, 'content-hash');
    assert.equal(orphanHits[0]?.oldRelPath, 'manuscript/ch01/intro.md');

    console.log('[PASS] 7. v0.9.1 P0 rekeyDocument/rekeyDirectory, case-only, conflict guard, lazy zero-mkdir & orphan match');
  }

  // 8. Shared Safe Proposal Target Matcher (fixes duplicate-text ambiguity & lineHint selection!)
  {
    const doc = 'Line 1: alpha\nLine 2: target phrase\nLine 3: middle\nLine 4: middle\nLine 5: middle\nLine 6: middle\nLine 7: target phrase\n';
    assert.equal(resolveUniqueProposalRange(doc, 'missing').reason, 'not_found');
    assert.equal(resolveUniqueProposalRange(doc, 'target phrase').reason, 'ambiguous', 'Must reject ambiguous duplicate without close lineHint');
    const hit2 = resolveUniqueProposalRange(doc, 'target phrase', 7);
    assert.equal(hit2.ok, true);
    assert.equal(doc.slice(hit2.start, hit2.end), 'target phrase');
    assert.ok(hit2.start > doc.indexOf('Line 6'), 'Must select the 2nd occurrence at line 7, not the 1st!');
    console.log('[PASS] 8. Safe proposal matcher (unique/ambiguous/lineHint disambiguation)');
  }

  // 9. Zero-Dependency Pure-Node Native Word (.docx) OOXML Exporter (Track Changes + Comments + Tables + Embedded PNG)
  {
    const docxWs = path.join(tmpRoot, 'docx-ws');
    fs.mkdirSync(docxWs, { recursive: true });
    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8nEAAAAASUVORK5CYII=',
      'base64',
    );
    fs.writeFileSync(path.join(docxWs, 'fig1.png'), png1x1);
    const mdAbs = path.join(docxWs, 'draft.md');
    const baseMd = '---\ntitle: Sample Manuscript\nauthor: Reviewer A\n---\n\n# Intro\n\nOriginal baseline text here.\n\n![Figure 1](fig1.png)\n';
    const curMd = '---\ntitle: Sample Manuscript\nauthor: Reviewer A\n---\n\n# Intro\n\nRevised improved text here.\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n![Figure 1](fig1.png)\n';
    fs.writeFileSync(mdAbs, curMd, 'utf8');
    const store = new SideinkProtocolStore(docxWs, '.sideink');
    store.setBaseline(mdAbs, baseMd, 'v0');
    const thr = store.createThread(mdAbs, {
      anchor: { kind: 'text', quote: 'improved text', prefix: 'Revised ', suffix: ' here.' },
      quote: 'improved text',
      body: 'Verify wording clarity.',
      author: 'AI Commenter',
      authorRole: 'ai',
      category: 'polish',
      lineHint: 8,
    });
    store.replyToThread(mdAbs, thr.id, { author: 'Author', authorRole: 'human', body: 'Done.' });

    const res = exportMarkdownToDocx({
      absFilePath: mdAbs,
      content: curMd,
      baselineContent: baseMd,
      threads: store.listThreads(mdAbs),
      workspaceRoot: docxWs,
      defaultAuthor: 'Author',
    });
    assert.ok(fs.existsSync(res.outputPath), 'Exported .docx file must exist');
    assert.equal(res.anchoredComments, 1, 'Expected 1 anchored native Word comment');
    assert.equal(res.embeddedFigures, 1, 'Expected 1 embedded PNG figure');
    assert.ok(res.hunkCount >= 1, 'Expected Track Changes hunks');

    const buf = fs.readFileSync(res.outputPath);
    const zipEntries = new Map();
    let off = 0;
    while (off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
      const method = buf.readUInt16LE(off + 8);
      const compSize = buf.readUInt32LE(off + 18);
      const nameLen = buf.readUInt16LE(off + 26);
      const extraLen = buf.readUInt16LE(off + 28);
      const name = buf.subarray(off + 30, off + 30 + nameLen).toString('utf8');
      const dataStart = off + 30 + nameLen + extraLen;
      const payload = buf.subarray(dataStart, dataStart + compSize);
      zipEntries.set(name, method === 8 ? zlib.inflateRawSync(payload) : payload);
      off = dataStart + compSize;
    }
    const docXml = zipEntries.get('word/document.xml')?.toString('utf8') || '';
    const comXml = zipEntries.get('word/comments.xml')?.toString('utf8') || '';
    assert.ok(docXml.includes('<w:ins ') && docXml.includes('<w:del ') && docXml.includes('<w:delText'), 'Native OOXML <w:ins>/<w:del>/<w:delText> missing');
    assert.ok(docXml.includes('<w:commentRangeStart w:id="1"/>') && docXml.includes('<w:commentReference w:id="1"/>'), 'Anchored Word comment markers missing');
    assert.ok(docXml.includes('<w:tbl>') && docXml.includes('<w:drawing>'), 'Table and embedded figure drawing missing');
    assert.ok(comXml.includes('Verify wording clarity.') && comXml.includes('Done.'), 'word/comments.xml body & reply missing');
    assert.ok(zipEntries.has('word/media/image1.png'), 'word/media/image1.png missing from ZIP');
    console.log(`[PASS] 9. Zero-dep native Word (.docx) OOXML exporter (${(res.bytes / 1024).toFixed(1)} KiB, ins/del/comments/table/PNG verified!)`);
  }

  console.log('\n=== ALL @sideink/core P0 TESTS PASSED ===');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
