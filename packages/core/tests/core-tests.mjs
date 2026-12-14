import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../../..');
const coreMod = await import(pathToFileURL(path.join(root, 'packages/core/dist/index.js')).href);

const {
  MarkReviewProtocolStore,
  computeRevisionsV3,
  acceptHunkOnBaseline,
  rejectHunkWithMerge,
  resolveThreadAnchor,
  buildTexProjectGraph,
  extractTexFigures,
  extractSectionHeadingAtLine,
  withShortDirLock,
  sha256Text,
} = coreMod;

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'markreview-core-test-'));

try {
  // 1. Protocol v2 Single-Thread Store, .gitignore, Optimistic CAS & Short Lock
  {
    const ws = path.join(tmpRoot, 'ws-proto');
    fs.mkdirSync(ws, { recursive: true });
    const mdFile = path.join(ws, 'paper.md');
    fs.writeFileSync(mdFile, '# Intro\n\nAlpha beta gamma delta.\n', 'utf8');

    const store = new MarkReviewProtocolStore(ws);
    store.ensureInitialized('markdown');
    const gi = fs.readFileSync(path.join(ws, '.markreview', '.gitignore'), 'utf8');
    assert.ok(gi.includes('local/'), '.markreview/.gitignore must ignore local/');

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

    // Verify single-thread files exist separately (zero JSONL merge conflicts!)
    const threadFiles = fs.readdirSync(path.join(ws, '.markreview', 'threads')).filter((f) => f.endsWith('.json'));
    assert.equal(threadFiles.length, 2);

    // CAS update succeeds on matching rev, throws on stale rev
    const updated = store.updateThread(mdFile, t1.id, (cur) => ({ ...cur, body: 'Updated note' }), 1);
    assert.equal(updated.rev, 2);
    assert.throws(() => store.updateThread(mdFile, t1.id, (cur) => ({ ...cur, body: 'Stale write' }), 1), /CAS revision conflict/);

    // Reply + resolve
    const replied = store.replyToThread(mdFile, t1.id, { author: 'AI Commenter', body: 'Done.', resolve: true });
    assert.equal(replied.status, 'resolved');
    assert.equal(replied.replies.length, 1);
    assert.equal(replied.replies[0].authorRole, 'ai');

    // Stale lock auto-reaping (>5s)
    const staleLock = path.join(ws, '.markreview', 'local', 'locks', 'stale.lock');
    fs.mkdirSync(staleLock, { recursive: true });
    const oldTime = new Date(Date.now() - 10_000);
    fs.utimesSync(staleLock, oldTime, oldTime);
    const val = withShortDirLock(staleLock, () => 42);
    assert.equal(val, 42);
    assert.equal(fs.existsSync(staleLock), false);

    // Non-dot `_markreview` store (Obsidian Sync / iCloud compatibility)
    const obsStore = new MarkReviewProtocolStore(ws, '_markreview');
    obsStore.createThread(mdFile, {
      anchor: { kind: 'text', quote: 'Alpha', prefix: '', suffix: '', sectionPath: 'Intro', lineHint: 3 },
      quote: 'Alpha',
      body: 'Obsidian sync safe',
      author: 'Author',
    });
    assert.equal(obsStore.listThreads(mdFile).length, 1);
    assert.ok(fs.existsSync(path.join(ws, '_markreview', 'project.json')));

    console.log('[PASS] 1. Protocol v2 single-thread store, .gitignore, CAS, stale lock reap & _markreview mode');
  }

  // 2. Option C: 32-Step Passive Checkpoints + diff3 Human-Edit-Preserving Hunk Reject + Proposals
  {
    const ws = path.join(tmpRoot, 'ws-optc');
    fs.mkdirSync(ws, { recursive: true });
    const mdFile = path.join(ws, 'draft.md');
    const baseline = 'Paragraph one introduces the model.\n\nParagraph two reports baseline accuracy of 81%.\n';
    const aiAfter = 'Paragraph one introduces the model.\n\nParagraph two reports improved accuracy of 94%.\n';
    // Human subsequently edits paragraph ONE while leaving AI's paragraph TWO hunk intact!
    const humanAlsoEdited = 'Paragraph one thoroughly introduces our novel model.\n\nParagraph two reports improved accuracy of 94%.\n';
    // Human directly modifies words INSIDE AI's hunk!
    const humanOverlapped = 'Paragraph one introduces the model.\n\nParagraph two reports manually-tuned accuracy of 95%.\n';

    fs.writeFileSync(mdFile, baseline, 'utf8');
    const store = new MarkReviewProtocolStore(ws);
    store.loadOrInitBaseline(mdFile, baseline, 'B0');
    for (let k = 0; k < 40; k++) {
      store.recordCheckpoint(mdFile, `${baseline}\nstep-${k}`, 'human', `step-${k}`);
    }
    const blState = store.loadOrInitBaseline(mdFile, baseline);
    assert.equal(blState.checkpoints.length, 32, 'Checkpoint ring buffer must cap cleanly at 32 entries');

    const aiHunks = computeRevisionsV3(baseline, aiAfter, { format: 'markdown', softWrap: false });
    assert.ok(aiHunks.length >= 1);

    // Non-overlapping reject preserves 100% of human edits in Paragraph 1!
    let mergedDoc = humanAlsoEdited;
    for (const h of [...aiHunks].reverse()) {
      const res = rejectHunkWithMerge(baseline, aiAfter, mergedDoc, h);
      assert.equal(res.ok, true, `Expected clean diff3 reject: ${res.reason}`);
      assert.equal(res.conflict, false);
      mergedDoc = res.newDoc;
    }
    assert.ok(mergedDoc.includes('thoroughly introduces our novel model'), 'Human edit in paragraph 1 MUST be preserved!');
    assert.ok(mergedDoc.includes('baseline accuracy of 81%'), 'AI edit in paragraph 2 MUST be reverted!');

    // Overlapping reject refuses to clobber human's manual edit inside the hunk!
    const overlapRes = rejectHunkWithMerge(baseline, aiAfter, humanOverlapped, aiHunks[0]);
    assert.equal(overlapRes.ok, false);
    assert.equal(overlapRes.conflict, true);
    assert.equal(overlapRes.newDoc, humanOverlapped, 'Conflicting reject must never mutate document');

    // Accept single hunk updates baseline cleanly
    const acceptedBase = acceptHunkOnBaseline(baseline, aiHunks[0]);
    assert.notEqual(acceptedBase, baseline);

    // Optional Option C proposal lifecycle
    const prop = store.createProposal(mdFile, {
      baseSha256: sha256Text(baseline),
      oldText: 'baseline accuracy of 81%',
      newText: 'state-of-the-art accuracy of 94%',
      lineHint: 3,
      rationale: 'Reflect final Table 2 benchmark',
      author: 'AI Commenter',
    });
    assert.equal(store.listProposals(mdFile, 'pending').length, 1);
    const doneProp = store.updateProposalStatus(mdFile, prop.id, 'accepted');
    assert.equal(doneProp.status, 'accepted');
    assert.equal(store.listProposals(mdFile, 'pending').length, 0);

    console.log('[PASS] 2. Option C 32-step checkpoints, diff3 human-edit-preserving reject & proposals');
  }

  // 3. Soft-Wrap Normalization + LaTeX Atomic Diff + 4-Tier Anchoring (MD + TeX)
  {
    const texBefore = [
      '\\section{Introduction}',
      'Modern algorithms achieve strong convergence',
      'across large benchmarks \\cite{vaswani2017attention}',
      'with minimal overhead as shown in Eq.~\\eqref{eq:loss}.',
      '',
      '\\includegraphics[width=0.8\\linewidth]{figs/scaling}',
    ].join('\n');

    // Pure line-reflow (80-col -> 45-col) MUST produce ZERO fake revisions!
    const texReflowOnly = [
      '\\section{Introduction}',
      'Modern algorithms achieve',
      'strong convergence across large',
      'benchmarks \\cite{vaswani2017attention} with',
      'minimal overhead as shown in',
      'Eq.~\\eqref{eq:loss}.',
      '',
      '\\includegraphics[width=0.8\\linewidth]{figs/scaling}',
    ].join('\n');
    const reflowHunks = computeRevisionsV3(texBefore, texReflowOnly, { format: 'latex', softWrap: true });
    assert.equal(reflowHunks.length, 0, `Pure LaTeX reflow must produce 0 diffs, got ${reflowHunks.length}`);

    // Reflow + 1 semantic word change MUST isolate ONLY that word and map to exact raw offsets!
    const texReflowPlusEdit = texReflowOnly.replace('strong convergence', 'quadratic convergence');
    const editHunks = computeRevisionsV3(texBefore, texReflowPlusEdit, { format: 'latex', softWrap: true });
    assert.equal(editHunks.length, 1, `Expected exactly 1 semantic hunk, got ${editHunks.length}`);
    assert.equal(editHunks[0].oldText.trim(), 'strong');
    assert.equal(editHunks[0].newText.trim(), 'quadratic');
    assert.equal(texReflowPlusEdit.slice(editHunks[0].newStart, editHunks[0].newEnd), editHunks[0].newText);

    // Deleted-text tombstone anchor recovery + LaTeX figure anchor resolution
    const delText = texBefore.replace('with minimal overhead ', '');
    const delHunks = computeRevisionsV3(texBefore, delText, { format: 'latex', softWrap: false });
    const tombstone = resolveThreadAnchor(
      delText,
      {
        quote: 'minimal overhead',
        lineHint: 4,
        anchor: {
          kind: 'text',
          quote: 'minimal overhead',
          prefix: 'with ',
          suffix: ' as shown in Eq.',
          sectionPath: 'Introduction',
          lineHint: 4,
        },
      },
      delHunks,
    );
    assert.equal(tombstone.deleted, true);
    assert.equal(tombstone.tier, 'deleted-tombstone');

    const figLoc = resolveThreadAnchor(texBefore, {
      quote: 'Scaling figure',
      lineHint: 6,
      anchor: { kind: 'figure', src: 'figs/scaling.pdf', shape: 'rect', x: 0.1, y: 0.2, w: 0.3, h: 0.2 },
    });
    assert.equal(figLoc.tier, 'figure-line');
    assert.equal(figLoc.line, 6);

    console.log('[PASS] 3. LaTeX soft-wrap diff normalization, atomic \\cite/\\eqref & 4-tier tombstone/figure anchoring');
  }

  // 4. Image SHA-256 Fast-Path Cache, Stale Detection & Legacy `.md-review/` 1-Click Migration
  {
    const ws = path.join(tmpRoot, 'ws-mig');
    fs.mkdirSync(path.join(ws, 'figures'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.md-review'), { recursive: true });
    const mdFile = path.join(ws, 'paper.md');
    const imgFile = path.join(ws, 'figures', 'plot.png');
    fs.writeFileSync(mdFile, '# Results\n\n![Plot](figures/plot.png)\n', 'utf8');
    fs.writeFileSync(imgFile, Buffer.from([137, 80, 78, 71, 1, 2, 3, 4]));

    // Seed legacy v1 `.md-review/paper.md.review.json`
    const legacyPath = MarkReviewProtocolStore.getLegacySidecarPath(mdFile);
    fs.writeFileSync(
      legacyPath,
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

    const store = new MarkReviewProtocolStore(ws);
    const mig = store.migrateLegacyMdReview(mdFile);
    assert.equal(mig.migratedThreads, 1);
    assert.equal(mig.migratedBaseline, true);

    // First image hash -> miss; second -> fast-path cache hit!
    const h1 = store.computeImageHashFast(imgFile);
    assert.equal(h1.cacheHit, false);
    const h2 = store.computeImageHashFast(imgFile);
    assert.equal(h2.cacheHit, true);
    assert.equal(h1.sha256, h2.sha256);

    // Backfill hash -> not stale; overwrite image -> automatically flagged stale!
    const st1 = store.refreshFigureStaleness(mdFile, () => imgFile);
    assert.equal(st1.staleIds.length, 0);
    fs.writeFileSync(imgFile, Buffer.from([137, 80, 78, 71, 9, 8, 7, 6, 5]));
    const st2 = store.refreshFigureStaleness(mdFile, () => imgFile);
    assert.deepEqual(st2.staleIds, ['cmt-v1-fig']);
    assert.equal(store.getThread(mdFile, 'cmt-v1-fig').anchor.stale, true);

    console.log('[PASS] 4. Image SHA-256 fast-path cache, stale flagging & legacy .md-review/ lossless migration');
  }

  // 5. Physical Multi-File `.tex` Project Graph (% !TEX root, \input, \graphicspath, .pdf figure & .bib)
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
      [
        '\\documentclass{article}',
        '\\graphicspath{{figs/}}',
        '\\begin{document}',
        '\\input{sections/method}',
        '\\bibliography{refs}',
        '\\end{document}',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      sec1Tex,
      [
        '% !TEX root = ../main.tex',
        '\\section{Methodology}',
        'See \\cite{vaswani2017} and Figure~\\ref{fig:arch}.',
        '% \\input{sections/commented_out_should_be_ignored}',
        '\\includegraphics[width=0.9\\textwidth]{arch}',
      ].join('\n'),
      'utf8',
    );

    const graph = buildTexProjectGraph(ws, sec1Tex);
    assert.equal(graph.rootTexRelPath, 'main.tex');
    assert.deepEqual(graph.files.map((f) => f.relPath), ['main.tex', 'sections/method.tex']);
    assert.deepEqual(graph.graphicsPaths, ['figs/']);
    assert.ok(graph.bibliography.vaswani2017, 'Expected parsed BibTeX entry vaswani2017');
    assert.equal(graph.bibliography.vaswani2017.shortAuthor, 'Vaswani et al.');

    const figs = extractTexFigures(fs.readFileSync(sec1Tex, 'utf8'), sec1Tex, ws, graph.graphicsPaths, mainTex);
    assert.equal(figs.length, 1);
    assert.equal(figs[0].resolvedRelPath, 'figs/arch.pdf');
    assert.equal(figs[0].isVectorPdf, true);
    assert.equal(extractSectionHeadingAtLine(fs.readFileSync(sec1Tex, 'utf8'), 5, 'latex'), 'Methodology');

    console.log('[PASS] 5. Physical multi-file .tex project graph, % !TEX root, \\graphicspath, .pdf figure & .bib');
  }

  // 6. 50,000-Word Manuscript Diff Performance Benchmark
  {
    const para =
      'Modern scientific workflows combine plain-text Markdown and LaTeX manuscripts with automated AI review loops to maintain reproducibility and clarity across multi-author revisions. ';
    const paras = Array.from({ length: 2000 }, (_, i) => `## Section ${i}\n\n${para}Iteration ${i}.\n`);
    const docA = paras.join('\n'); // ~52,000 words!
    const parasB = [...paras];
    parasB[1000] = parasB[1000].replace('reproducibility and clarity', 'rigorous reproducibility and typographic clarity');
    const docB = parasB.join('\n');

    const t0 = performance.now();
    const hunks = computeRevisionsV3(docA, docB, { format: 'markdown', softWrap: false });
    const elapsedMs = performance.now() - t0;
    assert.equal(hunks.length, 2, `Expected 2 clean localized word hunks on 50k-word doc, got ${hunks.length}`);
    assert.ok(elapsedMs < 350, `50k-word diff exceeded latency ceiling (${elapsedMs.toFixed(1)} ms)`);
    console.log(`[PASS] 6. 50k-word manuscript diff latency verified (${elapsedMs.toFixed(1)} ms for ${(docA.length / 1024).toFixed(0)} KiB text)`);
  }

  console.log('\n=== ALL @markreview/core TESTS PASSED ===');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
