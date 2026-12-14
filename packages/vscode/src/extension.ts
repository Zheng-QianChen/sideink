import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  MarkReviewProtocolStore,
  acceptHunkOnBaseline,
  rejectHunkWithMerge,
  type ReviewThreadV2,
} from '../../core/src/index.js';
import { openFigureAnnotatorWebview } from './figure-webview.js';
import { VsCodeReviewEngine, type DocumentReviewSnapshot } from './review-engine.js';
import { MarkReviewStreamProvider } from './stream-view.js';
import { WordReviewProjectionPanel } from './word-preview-webview.js';

const SUPPORTED_SELECTOR: vscode.DocumentSelector = [
  { scheme: 'file', language: 'markdown' },
  { scheme: 'file', language: 'latex' },
  { scheme: 'file', language: 'tex' },
  { scheme: 'file', pattern: '**/*.{md,markdown,mdx,tex,ltx}' },
];

interface NativeThreadMeta {
  absPath: string;
  workspaceRoot: string;
  threadId: string;
}

export function activate(context: vscode.ExtensionContext): void {
  const engine = new VsCodeReviewEngine();
  const streamProvider = new MarkReviewStreamProvider(engine);
  const wordPreview = new WordReviewProjectionPanel();
  const snapshots = new Map<string, DocumentReviewSnapshot>();
  const nativeThreads = new Map<string, vscode.CommentThread>();
  const threadMetaMap = new WeakMap<vscode.CommentThread, NativeThreadMeta>();

  // ==================== Native Always-On Editor Decorations (0 CM6, 0 Webview RAM) ====================
  const insDeco = vscode.window.createTextEditorDecorationType({
    textDecoration: 'underline #2563eb 1.5px',
    backgroundColor: 'rgba(37, 99, 235, 0.08)',
    overviewRulerColor: '#2563eb',
    overviewRulerLane: vscode.OverviewRulerLane.Right,
  });

  const delMarkerDeco = vscode.window.createTextEditorDecorationType({
    overviewRulerColor: '#dc2626',
    overviewRulerLane: vscode.OverviewRulerLane.Right,
  });

  const humanCommentDeco = vscode.window.createTextEditorDecorationType({
    backgroundColor: 'rgba(217, 119, 6, 0.14)',
    borderWidth: '0 0 1.5px 0',
    borderStyle: 'solid',
    borderColor: '#d97706',
    overviewRulerColor: '#d97706',
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });

  const aiCommentDeco = vscode.window.createTextEditorDecorationType({
    backgroundColor: 'rgba(8, 145, 178, 0.14)',
    borderWidth: '0 0 1.5px 0',
    borderStyle: 'solid',
    borderColor: '#0891b2',
    overviewRulerColor: '#0891b2',
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });

  const tombstoneDeco = vscode.window.createTextEditorDecorationType({
    after: {
      contentText: ' 💬×',
      color: '#dc2626',
      fontWeight: '600',
    },
  });

  const proposalDeco = vscode.window.createTextEditorDecorationType({
    backgroundColor: 'rgba(124, 58, 237, 0.12)',
    border: '1px dashed #7c3aed',
    overviewRulerColor: '#7c3aed',
    overviewRulerLane: vscode.OverviewRulerLane.Right,
  });

  // ==================== Native CommentController (Gutter + Margin Threads) ====================
  const commentController = vscode.comments.createCommentController('markreview', 'MarkReview');
  commentController.commentingRangeProvider = {
    provideCommentingRanges: (document: vscode.TextDocument) => {
      if (document.uri.scheme !== 'file') return [];
      const ext = path.extname(document.uri.fsPath).toLowerCase();
      if (!['.md', '.markdown', '.mdx', '.tex', '.ltx'].includes(ext)) return [];
      return [new vscode.Range(0, 0, Math.max(0, document.lineCount - 1), 0)];
    },
  };
  commentController.options = {
    placeHolder: 'Add MarkReview comment (saved cleanly to .markreview/threads/)...',
    prompt: 'MarkReview Comment',
  };

  // ==================== Activity Bar Stream View & Status Bar ====================
  const treeView = vscode.window.createTreeView('markreview.streamView', {
    treeDataProvider: streamProvider,
    showCollapseAll: true,
  });

  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 95);
  statusBar.command = 'markreview.quickMenu';
  statusBar.tooltip = 'MarkReview — Click for Quick Review Actions';

  const codeLensEmitter = new vscode.EventEmitter<void>();

  function syncNativeCommentThreads(doc: vscode.TextDocument, snap: DocumentReviewSnapshot): void {
    const uriKeyPrefix = `${doc.uri.fsPath.toLowerCase()}::`;
    const activeIds = new Set<string>();

    for (const thr of snap.threads) {
      const key = `${uriKeyPrefix}${thr.id}`;
      activeIds.add(key);
      const anchor = snap.resolvedAnchors.get(thr.id);
      const lineIdx = Math.max(0, Math.min(doc.lineCount - 1, (anchor?.line || thr.lineHint || 1) - 1));
      const range = new vscode.Range(lineIdx, 0, lineIdx, doc.lineAt(lineIdx).text.length);

      const comments: vscode.Comment[] = [
        {
          author: { name: thr.authorRole === 'ai' ? `✦ ${thr.author}` : thr.author },
          body: new vscode.MarkdownString(
            `${thr.anchor.kind === 'figure' ? `**[Figure: ${thr.anchor.src}${thr.anchor.stale ? ' · STALE' : ''}]** ` : ''}${thr.body}`,
          ),
          mode: vscode.CommentMode.Preview,
          label: `${thr.category}${thr.status === 'resolved' ? ' · resolved' : ''}`,
        },
        ...thr.replies.map((r) => ({
          author: { name: r.authorRole === 'ai' ? `✦ ${r.author}` : r.author },
          body: new vscode.MarkdownString(r.body),
          mode: vscode.CommentMode.Preview,
        })),
      ];

      let ct = nativeThreads.get(key);
      if (!ct) {
        ct = commentController.createCommentThread(doc.uri, range, comments);
        ct.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
        nativeThreads.set(key, ct);
      } else {
        ct.range = range;
        ct.comments = comments;
      }
      ct.label = thr.sectionPath ? `MarkReview · ${thr.sectionPath}` : 'MarkReview';
      ct.contextValue = thr.status === 'resolved' ? 'resolved' : 'open';
      ct.state =
        thr.status === 'resolved'
          ? vscode.CommentThreadState.Resolved
          : vscode.CommentThreadState.Unresolved;
      threadMetaMap.set(ct, {
        absPath: snap.absPath,
        workspaceRoot: snap.workspaceRoot,
        threadId: thr.id,
      });
    }

    // Dispose removed threads for this document
    for (const [key, ct] of nativeThreads.entries()) {
      if (key.startsWith(uriKeyPrefix) && !activeIds.has(key)) {
        ct.dispose();
        nativeThreads.delete(key);
      }
    }
  }

  function applyEditorDecorations(editor: vscode.TextEditor, snap: DocumentReviewSnapshot): void {
    const doc = editor.document;
    const insRanges: vscode.DecorationOptions[] = [];
    const delMarkers: vscode.DecorationOptions[] = [];
    const humanRanges: vscode.DecorationOptions[] = [];
    const aiRanges: vscode.DecorationOptions[] = [];
    const tombstones: vscode.DecorationOptions[] = [];
    const propRanges: vscode.DecorationOptions[] = [];

    for (const h of snap.hunks) {
      if (h.newText.length > 0) {
        const range = new vscode.Range(doc.positionAt(h.newStart), doc.positionAt(h.newEnd));
        insRanges.push({ range });
      }
      if (h.oldText.length > 0) {
        const pos = doc.positionAt(h.newStart);
        const preview = h.oldText.replace(/\s+/g, ' ').trim().slice(0, 36);
        delMarkers.push({
          range: new vscode.Range(pos, pos),
          renderOptions: {
            before: {
              contentText: ` −${preview}${h.oldText.trim().length > 36 ? '…' : ''} `,
              color: '#dc2626',
              backgroundColor: 'rgba(220, 38, 38, 0.12)',
              textDecoration: 'line-through',
              margin: '0 4px 0 0',
            },
          },
        });
      }
    }

    for (const thr of snap.threads) {
      if (thr.status === 'resolved') continue;
      const anchor = snap.resolvedAnchors.get(thr.id);
      if (!anchor) continue;
      if (anchor.deleted) {
        const pos = doc.positionAt(Math.min(anchor.from, snap.content.length));
        tombstones.push({ range: new vscode.Range(pos, pos) });
      } else {
        const range = new vscode.Range(doc.positionAt(anchor.from), doc.positionAt(anchor.to));
        if (thr.authorRole === 'ai') aiRanges.push({ range });
        else humanRanges.push({ range });
      }
    }

    for (const prop of snap.proposals) {
      const idx = prop.oldText ? snap.content.indexOf(prop.oldText) : -1;
      if (idx !== -1) {
        propRanges.push({
          range: new vscode.Range(doc.positionAt(idx), doc.positionAt(idx + prop.oldText.length)),
        });
      } else {
        const ln = Math.max(0, Math.min(doc.lineCount - 1, (prop.lineHint || 1) - 1));
        propRanges.push({ range: doc.lineAt(ln).range });
      }
    }

    editor.setDecorations(insDeco, insRanges);
    editor.setDecorations(delMarkerDeco, delMarkers);
    editor.setDecorations(humanCommentDeco, humanRanges);
    editor.setDecorations(aiCommentDeco, aiRanges);
    editor.setDecorations(tombstoneDeco, tombstones);
    editor.setDecorations(proposalDeco, propRanges);
  }

  function refreshEditor(editor?: vscode.TextEditor): void {
    const target = editor || vscode.window.activeTextEditor;
    if (!target) {
      statusBar.hide();
      streamProvider.update(null);
      return;
    }
    const snap = engine.computeDocumentSnapshot(target.document);
    if (!snap) {
      statusBar.hide();
      streamProvider.update(null);
      return;
    }

    snapshots.set(snap.absPath.toLowerCase(), snap);
    applyEditorDecorations(target, snap);
    syncNativeCommentThreads(target.document, snap);
    streamProvider.update(snap);
    codeLensEmitter.fire();

    const openNotes = snap.threads.filter((t) => t.status === 'open').length;
    const changes = snap.hunks.length;
    const props = snap.proposals.length;
    statusBar.text = `$(book) MarkReview · ${openNotes} notes · ${changes} changes${props > 0 ? ` · ${props} AI proposals` : ''}`;
    statusBar.show();

    if (wordPreview.isOpenFor(snap.absPath)) {
      wordPreview.openOrUpdate(
        snap,
        (line) => jumpToLine(target, line),
        (action, hunkId) => {
          void vscode.commands.executeCommand(
            action === 'accept' ? 'markreview.acceptHunk' : 'markreview.rejectHunk',
            snap.absPath,
            hunkId,
          );
        },
      );
    }
  }

  function jumpToLine(editor: vscode.TextEditor, oneBasedLine: number): void {
    const idx = Math.max(0, Math.min(editor.document.lineCount - 1, oneBasedLine - 1));
    const pos = new vscode.Position(idx, 0);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
    void vscode.window.showTextDocument(editor.document, editor.viewColumn);
  }

  // ==================== Rich Interactive HoverProvider (isTrusted = true) ====================
  const hoverProvider = vscode.languages.registerHoverProvider(SUPPORTED_SELECTOR, {
    provideHover(document, position) {
      const snap = snapshots.get(document.uri.fsPath.toLowerCase()) || engine.computeDocumentSnapshot(document);
      if (!snap) return null;
      const offset = document.offsetAt(position);
      const md = new vscode.MarkdownString();
      md.isTrusted = true;
      md.supportThemeIcons = true;
      let hasContent = false;

      // 1. Track Changes Hunk Hover (with clickable Accept / Reject command links!)
      for (const h of snap.hunks) {
        const hit =
          (offset >= h.newStart && offset <= Math.max(h.newEnd, h.newStart + 1)) ||
          (h.type === 'delete' && position.line + 1 === h.newLine && Math.abs(offset - h.newStart) <= 2);
        if (hit) {
          hasContent = true;
          md.appendMarkdown(`**$(diff) MarkReview Track Change** (\`${h.type}\`)\n\n`);
          if (h.oldText) md.appendMarkdown(`- **Was:** ~~${h.oldText.replace(/\n/g, ' ↵ ').slice(0, 240)}~~\n`);
          if (h.newText) md.appendMarkdown(`- **Now:** **${h.newText.replace(/\n/g, ' ↵ ').slice(0, 240)}**\n`);
          const acceptArgs = encodeURIComponent(JSON.stringify([snap.absPath, h.id]));
          const rejectArgs = encodeURIComponent(JSON.stringify([snap.absPath, h.id]));
          md.appendMarkdown(
            `\n[$(check) Accept](command:markreview.acceptHunk?${acceptArgs}) &nbsp;|&nbsp; [$(discard) Reject (diff3 Safe)](command:markreview.rejectHunk?${rejectArgs})\n\n---\n\n`,
          );
          break;
        }
      }

      // 2. Comment Thread Hover
      for (const thr of snap.threads) {
        const a = snap.resolvedAnchors.get(thr.id);
        if (!a) continue;
        if (offset >= a.from && offset <= Math.max(a.to, a.from + 1)) {
          hasContent = true;
          const badge = thr.authorRole === 'ai' ? '$(sparkle) ' : '$(comment) ';
          md.appendMarkdown(`**${badge}${thr.author}** · \`${thr.category}\` (${thr.status})\n\n${thr.body}\n\n`);
          for (const r of thr.replies) {
            md.appendMarkdown(`> **${r.author}:** ${r.body}\n\n`);
          }
          const copyArgs = encodeURIComponent(JSON.stringify([snap.absPath]));
          md.appendMarkdown(`[$(copy) Copy Open Notes for AI](command:markreview.copyNotesForAi?${copyArgs})\n\n---\n\n`);
        }
      }

      // 3. BibTeX Citation Hover (`[@key]` in Markdown or `\cite{key}` in LaTeX)
      const lineText = document.lineAt(position.line).text;
      const citeKeys: string[] = [];
      for (const m of lineText.matchAll(/\\cite[a-z*]*\*?(?:\[[^\]]*\]){0,2}\{([^}]+)\}/g)) {
        const s = m.index ?? 0;
        const e = s + m[0].length;
        if (position.character >= s && position.character <= e) {
          citeKeys.push(...m[1].split(',').map((k) => k.trim()).filter(Boolean));
        }
      }
      for (const m of lineText.matchAll(/@([A-Za-z0-9_:-]+)/g)) {
        const s = m.index ?? 0;
        const e = s + m[0].length;
        if (position.character >= s && position.character <= e) {
          citeKeys.push(m[1]);
        }
      }
      for (const key of citeKeys) {
        const bib = snap.bibliography[key];
        if (bib) {
          hasContent = true;
          md.appendMarkdown(
            `**$(book) ${bib.shortAuthor} (${bib.year || 'n.d.'})** — *${bib.title}*\n\n${bib.author}${bib.venue ? ` · ${bib.venue}` : ''} (\`${bib.sourceFile}\`)\n\n`,
          );
        }
      }

      // 3b. Cross-file LaTeX \ref{...} / \eqref{...} / \autoref{...} label lookup across multi-file .tex graph
      if (snap.format === 'latex') {
        for (const rm of lineText.matchAll(/\\(?:eq|auto|page|c|C)?ref\{([^}\n]+)\}/g)) {
          const s = rm.index ?? 0;
          const e = s + rm[0].length;
          if (position.character >= s && position.character <= e) {
            const labelKey = rm[1].trim();
            const searchFiles = snap.texGraph?.files.length
              ? snap.texGraph.files.map((f) => path.resolve(snap.workspaceRoot, f.relPath))
              : [snap.absPath];
            const escapedLbl = labelKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const lblRe = new RegExp(`\\\\label\\{${escapedLbl}\\}`);
            for (const fAbs of searchFiles) {
              try {
                const txt = fAbs.toLowerCase() === snap.absPath.toLowerCase() ? snap.content : fs.readFileSync(fAbs, 'utf8');
                const mLbl = lblRe.exec(txt);
                if (mLbl) {
                  const beforeLines = txt.slice(0, mLbl.index).split(/\r?\n/);
                  const lnNum = beforeLines.length;
                  const allLines = txt.split(/\r?\n/);
                  const snippet = allLines
                    .slice(Math.max(0, lnNum - 3), Math.min(allLines.length, lnNum + 3))
                    .join('\n')
                    .trim();
                  hasContent = true;
                  md.appendMarkdown(
                    `**$(references) Label \`${labelKey}\`** (\`${path.relative(snap.workspaceRoot, fAbs)}:${lnNum}\`)\n\n\`\`\`latex\n${snippet.slice(0, 320)}\n\`\`\`\n\n`,
                  );
                  break;
                }
              } catch {
                // ignore unreadable file
              }
            }
          }
        }
      }

      // 3c. Inline / display LaTeX formula preview on hover
      for (const mm of lineText.matchAll(/\$\$([^$\n]+)\$\$|\$([^$\n]+)\$/g)) {
        const s = mm.index ?? 0;
        const e = s + mm[0].length;
        if (position.character >= s && position.character <= e) {
          const expr = (mm[1] || mm[2] || '').trim();
          if (expr && !/^\d+(?:[.,]\d+)?$/.test(expr)) {
            hasContent = true;
            md.appendMarkdown(`**$(symbol-operator) Formula Preview**\n\n\`\`\`latex\n${expr}\n\`\`\`\n\n`);
          }
        }
      }

      // 4. Figure Reference Hover (Markdown image OR LaTeX `\includegraphics`)
      const figMatch =
        lineText.match(/\\includegraphics(?:\[[^\]]*\])?\s*\{([^}\n]+)\}/) ||
        lineText.match(/!\[[^\]]*\]\((?:<([^>\n]+)>|([^\n)]+?))(?:\s+["'][^"']*["'])?\)/) ||
        lineText.match(/!\[\[([^\]|\n]+?)(?:\|[^\]]*)?\]\]/);
      if (figMatch) {
        const rawSrc = (figMatch[1] || figMatch[2] || '').trim();
        if (rawSrc) {
          hasContent = true;
          const figArgs = encodeURIComponent(JSON.stringify([snap.absPath, rawSrc, position.line + 1]));
          md.appendMarkdown(
            `**$(file-media) Figure:** \`${rawSrc}\` &nbsp; [$(edit) Box-Annotate Figure](command:markreview.annotateFigure?${figArgs})\n\n`,
          );
        }
      }

      return hasContent ? new vscode.Hover(md) : null;
    },
  });

  // ==================== Native CodeLensProvider ====================
  const codeLensProvider = vscode.languages.registerCodeLensProvider(SUPPORTED_SELECTOR, {
    onDidChangeCodeLenses: codeLensEmitter.event,
    provideCodeLenses(document) {
      if (!vscode.workspace.getConfiguration('markreview').get<boolean>('showCodeLens', true)) {
        return [];
      }
      const snap = snapshots.get(document.uri.fsPath.toLowerCase()) || engine.computeDocumentSnapshot(document);
      if (!snap) return [];
      const lenses: vscode.CodeLens[] = [];

      // Hunk Accept / Reject CodeLenses (cap at 60 to stay ultra-fast on massive diffs)
      for (const h of snap.hunks.slice(0, 60)) {
        const ln = Math.max(0, Math.min(document.lineCount - 1, h.newLine - 1));
        const r = new vscode.Range(ln, 0, ln, 0);
        lenses.push(
          new vscode.CodeLens(r, {
            title: '$(check) Accept',
            command: 'markreview.acceptHunk',
            arguments: [snap.absPath, h.id],
          }),
          new vscode.CodeLens(r, {
            title: '$(discard) Reject',
            command: 'markreview.rejectHunk',
            arguments: [snap.absPath, h.id],
          }),
        );
      }

      // Option C AI Proposals CodeLenses
      for (const p of snap.proposals) {
        const ln = Math.max(0, Math.min(document.lineCount - 1, (p.lineHint || 1) - 1));
        const r = new vscode.Range(ln, 0, ln, 0);
        lenses.push(
          new vscode.CodeLens(r, {
            title: `$(sparkle) Apply AI Proposal (${p.author})`,
            command: 'markreview.applyProposal',
            arguments: [snap.absPath, p.id],
          }),
          new vscode.CodeLens(r, {
            title: '$(close) Dismiss',
            command: 'markreview.dismissProposal',
            arguments: [snap.absPath, p.id],
          }),
        );
      }

      // Figure Box-Annotate CodeLenses (.tex \includegraphics AND .md images)
      if (snap.format === 'latex') {
        for (const f of snap.texFigures) {
          const ln = Math.max(0, Math.min(document.lineCount - 1, f.line - 1));
          lenses.push(
            new vscode.CodeLens(new vscode.Range(ln, 0, ln, 0), {
              title: `$(file-media) Box-Annotate Figure${f.isVectorPdf ? ' (PDF)' : ''}`,
              command: 'markreview.annotateFigure',
              arguments: [snap.absPath, f.rawSrc, f.line],
            }),
          );
        }
      } else {
        for (const f of engine.extractMarkdownFigures(snap.content)) {
          const ln = Math.max(0, Math.min(document.lineCount - 1, f.line - 1));
          lenses.push(
            new vscode.CodeLens(new vscode.Range(ln, 0, ln, 0), {
              title: '$(file-media) Box-Annotate Figure',
              command: 'markreview.annotateFigure',
              arguments: [snap.absPath, f.rawSrc, f.line],
            }),
          );
        }
      }

      return lenses;
    },
  });

  // ==================== Native WorkspaceEdit Hunk Accept / Reject (Option C diff3 Safe!) ====================
  async function acceptHunkCmd(absPath?: string, hunkId?: string): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const targetPath = absPath || editor?.document.uri.fsPath;
    if (!targetPath) return;
    const snap = snapshots.get(targetPath.toLowerCase()) || (editor ? engine.computeDocumentSnapshot(editor.document) : null);
    if (!snap || snap.hunks.length === 0) return;

    const hunk = hunkId ? snap.hunks.find((h) => h.id === hunkId) : snap.hunks[0];
    if (!hunk) return;

    const store = engine.getStore(snap.workspaceRoot);
    const nextBaseline = acceptHunkOnBaseline(snap.baseline.baselineContent, hunk);
    store.setBaseline(snap.absPath, nextBaseline, 'Accepted hunk');
    refreshEditor();
  }

  async function rejectHunkCmd(absPath?: string, hunkId?: string): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const targetPath = absPath || editor?.document.uri.fsPath;
    if (!targetPath) return;
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(targetPath));
    const snap = snapshots.get(targetPath.toLowerCase()) || engine.computeDocumentSnapshot(doc);
    if (!snap || snap.hunks.length === 0) return;

    const hunk = hunkId ? snap.hunks.find((h) => h.id === hunkId) : snap.hunks[0];
    if (!hunk) return;

    const lastAiCheckpoint =
      [...snap.baseline.checkpoints].reverse().find((c) => c.actor === 'ai' || c.actor === 'external')?.content || null;
    const res = rejectHunkWithMerge(snap.baseline.baselineContent, lastAiCheckpoint, doc.getText(), hunk);

    if (!res.ok || res.conflict) {
      const choice = await vscode.window.showWarningMessage(
        `MarkReview diff3 Guard: ${res.reason || 'Human edits overlap this change.'}`,
        'Force Revert Hunk',
        'Cancel',
      );
      if (choice !== 'Force Revert Hunk') return;
      const edit = new vscode.WorkspaceEdit();
      edit.replace(doc.uri, new vscode.Range(doc.positionAt(hunk.newStart), doc.positionAt(hunk.newEnd)), hunk.oldText);
      await vscode.workspace.applyEdit(edit);
      refreshEditor();
      return;
    }

    // Apply via native WorkspaceEdit -> preserves full VS Code Ctrl+Z undo stack!
    const fullRange = new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, fullRange, res.newDoc);
    await vscode.workspace.applyEdit(edit);
    refreshEditor();
  }

  // ==================== Commands ====================
  context.subscriptions.push(
    insDeco,
    delMarkerDeco,
    humanCommentDeco,
    aiCommentDeco,
    tombstoneDeco,
    proposalDeco,
    commentController,
    treeView,
    statusBar,
    hoverProvider,
    codeLensProvider,
    codeLensEmitter,

    vscode.commands.registerCommand('markreview.addComment', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== 'file') return;
      const ctx = engine.extractQuoteContext(editor.document, editor.selection);
      const body = await vscode.window.showInputBox({
        prompt: `Comment on "${ctx.quote.slice(0, 60)}" (saved cleanly to .markreview/)`,
        placeHolder: 'Write your review comment...',
      });
      if (!body || !body.trim()) return;
      const wsRoot = engine.resolveWorkspaceRoot(editor.document.uri.fsPath);
      const store = engine.getStore(wsRoot);
      store.createThread(editor.document.uri.fsPath, {
        anchor: {
          kind: 'text',
          quote: ctx.quote,
          prefix: ctx.prefix,
          suffix: ctx.suffix,
          sectionPath: ctx.sectionPath,
          lineHint: ctx.lineHint,
          startOffset: ctx.startOffset,
          endOffset: ctx.endOffset,
        },
        quote: ctx.quote,
        sectionPath: ctx.sectionPath,
        lineHint: ctx.lineHint,
        body: body.trim(),
        author: engine.getDefaultAuthor(),
        category: 'revision',
      });
      refreshEditor(editor);
    }),

    vscode.commands.registerCommand('markreview.submitNativeComment', async (reply: vscode.CommentReply) => {
      const doc = await vscode.workspace.openTextDocument(reply.thread.uri);
      const ctx = engine.extractQuoteContext(doc, reply.thread.range);
      const wsRoot = engine.resolveWorkspaceRoot(doc.uri.fsPath);
      const store = engine.getStore(wsRoot);
      store.createThread(doc.uri.fsPath, {
        anchor: {
          kind: 'text',
          quote: ctx.quote,
          prefix: ctx.prefix,
          suffix: ctx.suffix,
          sectionPath: ctx.sectionPath,
          lineHint: ctx.lineHint,
          startOffset: ctx.startOffset,
          endOffset: ctx.endOffset,
        },
        quote: ctx.quote,
        sectionPath: ctx.sectionPath,
        lineHint: ctx.lineHint,
        body: reply.text.trim(),
        author: engine.getDefaultAuthor(),
      });
      reply.thread.dispose();
      refreshEditor();
    }),

    vscode.commands.registerCommand('markreview.replyNativeComment', (reply: vscode.CommentReply) => {
      const meta = threadMetaMap.get(reply.thread);
      if (!meta) {
        void vscode.commands.executeCommand('markreview.submitNativeComment', reply);
        return;
      }
      const store = engine.getStore(meta.workspaceRoot);
      store.replyToThread(meta.absPath, meta.threadId, {
        author: engine.getDefaultAuthor(),
        body: reply.text.trim(),
      });
      refreshEditor();
    }),

    vscode.commands.registerCommand('markreview.resolveThread', (thread: vscode.CommentThread) => {
      const meta = threadMetaMap.get(thread);
      if (!meta) return;
      engine.getStore(meta.workspaceRoot).updateThread(meta.absPath, meta.threadId, (c) => ({ ...c, status: 'resolved' }));
      refreshEditor();
    }),

    vscode.commands.registerCommand('markreview.reopenThread', (thread: vscode.CommentThread) => {
      const meta = threadMetaMap.get(thread);
      if (!meta) return;
      engine.getStore(meta.workspaceRoot).updateThread(meta.absPath, meta.threadId, (c) => ({ ...c, status: 'open' }));
      refreshEditor();
    }),

    vscode.commands.registerCommand('markreview.deleteThread', (thread: vscode.CommentThread) => {
      const meta = threadMetaMap.get(thread);
      if (!meta) return;
      engine.getStore(meta.workspaceRoot).deleteThread(meta.absPath, meta.threadId);
      thread.dispose();
      refreshEditor();
    }),

    vscode.commands.registerCommand('markreview.lockBaseline', () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== 'file') return;
      const wsRoot = engine.resolveWorkspaceRoot(editor.document.uri.fsPath);
      engine.getStore(wsRoot).setBaseline(editor.document.uri.fsPath, editor.document.getText(), 'Manual Baseline');
      refreshEditor(editor);
      void vscode.window.showInformationMessage('MarkReview: Current document locked as Track Changes baseline.');
    }),

    vscode.commands.registerCommand('markreview.acceptHunk', acceptHunkCmd),
    vscode.commands.registerCommand('markreview.rejectHunk', rejectHunkCmd),

    vscode.commands.registerCommand('markreview.acceptAllHunks', () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== 'file') return;
      const wsRoot = engine.resolveWorkspaceRoot(editor.document.uri.fsPath);
      engine.getStore(wsRoot).setBaseline(editor.document.uri.fsPath, editor.document.getText(), 'Accepted All');
      refreshEditor(editor);
      void vscode.window.showInformationMessage('MarkReview: Accepted all tracked changes.');
    }),

    vscode.commands.registerCommand('markreview.rejectAllHunks', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== 'file') return;
      const snap = engine.computeDocumentSnapshot(editor.document);
      if (!snap || snap.hunks.length === 0) return;
      const ok = await vscode.window.showWarningMessage(
        `Revert all ${snap.hunks.length} tracked change(s) back to baseline? (Current text is auto-saved as a checkpoint.)`,
        'Revert All',
        'Cancel',
      );
      if (ok !== 'Revert All') return;
      const store = engine.getStore(snap.workspaceRoot);
      store.recordCheckpoint(snap.absPath, editor.document.getText(), 'human', 'Backup before Reject All');
      const fullRange = new vscode.Range(
        editor.document.positionAt(0),
        editor.document.positionAt(editor.document.getText().length),
      );
      const edit = new vscode.WorkspaceEdit();
      edit.replace(editor.document.uri, fullRange, snap.baseline.baselineContent);
      await vscode.workspace.applyEdit(edit);
      refreshEditor(editor);
    }),

    vscode.commands.registerCommand('markreview.applyProposal', async (absPath: string, proposalId: string) => {
      const wsRoot = engine.resolveWorkspaceRoot(absPath);
      const store = engine.getStore(wsRoot);
      const prop = store.listProposals(absPath, 'pending').find((p) => p.id === proposalId);
      if (!prop) return;
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(absPath));
      const text = doc.getText();
      const idx = prop.oldText ? text.indexOf(prop.oldText) : doc.offsetAt(new vscode.Position(Math.max(0, prop.lineHint - 1), 0));
      if (idx === -1) {
        void vscode.window.showWarningMessage('MarkReview: Original text for AI proposal no longer matches document.');
        return;
      }
      const edit = new vscode.WorkspaceEdit();
      edit.replace(doc.uri, new vscode.Range(doc.positionAt(idx), doc.positionAt(idx + prop.oldText.length)), prop.newText);
      await vscode.workspace.applyEdit(edit);
      store.updateProposalStatus(absPath, proposalId, 'accepted');
      refreshEditor();
    }),

    vscode.commands.registerCommand('markreview.dismissProposal', (absPath: string, proposalId: string) => {
      const wsRoot = engine.resolveWorkspaceRoot(absPath);
      engine.getStore(wsRoot).updateProposalStatus(absPath, proposalId, 'rejected');
      refreshEditor();
    }),

    vscode.commands.registerCommand('markreview.annotateFigure', async (absPath?: string, rawSrc?: string, lineHint?: number) => {
      const editor = vscode.window.activeTextEditor;
      const docPath = absPath || editor?.document.uri.fsPath;
      if (!docPath) return;
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(docPath));
      const snap = engine.computeDocumentSnapshot(doc);
      if (!snap) return;

      let chosenSrc = rawSrc;
      let chosenLine = lineHint || (editor ? editor.selection.active.line + 1 : 1);
      if (!chosenSrc) {
        const candidates =
          snap.format === 'latex'
            ? snap.texFigures.map((f) => ({ label: f.rawSrc, line: f.line }))
            : engine.extractMarkdownFigures(snap.content).map((f) => ({ label: f.rawSrc, line: f.line }));
        if (candidates.length === 0) {
          void vscode.window.showInformationMessage('MarkReview: No local figures detected in this document.');
          return;
        }
        if (candidates.length === 1) {
          chosenSrc = candidates[0].label;
          chosenLine = candidates[0].line;
        } else {
          const picked = await vscode.window.showQuickPick(
            candidates.map((c) => ({ label: c.label, description: `Line ${c.line}`, line: c.line })),
            { placeHolder: 'Select a figure to box-annotate' },
          );
          if (!picked) return;
          chosenSrc = picked.label;
          chosenLine = picked.line;
        }
      }

      const resolvedImg = engine.resolveFigureAbsPath(snap.absPath, snap.workspaceRoot, chosenSrc, snap.texGraph);
      if (!resolvedImg) {
        void vscode.window.showWarningMessage(`MarkReview: Could not resolve figure "${chosenSrc}" inside workspace.`);
        return;
      }

      const store = engine.getStore(snap.workspaceRoot);
      const figThreads: ReviewThreadV2[] = snap.threads.filter(
        (t) => t.anchor.kind === 'figure' && t.anchor.src === chosenSrc,
      );

      await openFigureAnnotatorWebview({
        docAbsPath: snap.absPath,
        rawSrc: chosenSrc,
        resolvedImageAbsPath: resolvedImg,
        lineHint: chosenLine,
        sectionPath: '',
        defaultAuthor: engine.getDefaultAuthor(),
        store,
        existingThreads: figThreads,
        onSaved: () => refreshEditor(),
      });
    }),

    vscode.commands.registerCommand('markreview.openWordReviewView', () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const snap = engine.computeDocumentSnapshot(editor.document);
      if (!snap) return;
      wordPreview.openOrUpdate(
        snap,
        (line) => jumpToLine(editor, line),
        (action, hunkId) => {
          void vscode.commands.executeCommand(
            action === 'accept' ? 'markreview.acceptHunk' : 'markreview.rejectHunk',
            snap.absPath,
            hunkId,
          );
        },
      );
    }),

    vscode.commands.registerCommand('markreview.jumpToPdf', async () => {
      // Bridge cleanly to LaTeX Workshop SyncTeX if installed!
      const cmds = await vscode.commands.getCommands(true);
      if (cmds.includes('latex-workshop.synctex')) {
        await vscode.commands.executeCommand('latex-workshop.synctex');
      } else {
        void vscode.window.showInformationMessage(
          'MarkReview: Install "LaTeX Workshop" extension to jump from .tex directly to compiled PDF via SyncTeX.',
        );
      }
    }),

    vscode.commands.registerCommand('markreview.copyNotesForAi', async (absPath?: string) => {
      const editor = vscode.window.activeTextEditor;
      const target = absPath || editor?.document.uri.fsPath;
      const wsRoot = target
        ? engine.resolveWorkspaceRoot(target)
        : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!wsRoot) return;
      const prompt = engine.buildAiPromptFromWorkspace(wsRoot, target);
      if (prompt.count === 0) {
        void vscode.window.showInformationMessage('MarkReview: No open review comments to copy.');
        return;
      }
      await vscode.env.clipboard.writeText(prompt.text);
      void vscode.window.showInformationMessage(`MarkReview: Copied ${prompt.count} open comment(s) for your AI agent.`);
    }),

    vscode.commands.registerCommand('markreview.toggleSoftWrapDiff', async () => {
      const cfg = vscode.workspace.getConfiguration('markreview');
      const next = !cfg.get<boolean>('softWrapDiff', true);
      await cfg.update('softWrapDiff', next, vscode.ConfigurationTarget.Workspace);
      refreshEditor();
      void vscode.window.showInformationMessage(`MarkReview: Soft-Wrap Normalized Diff ${next ? 'ON' : 'OFF'}.`);
    }),

    vscode.commands.registerCommand('markreview.migrateLegacySidecar', () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== 'file') return;
      const wsRoot = engine.resolveWorkspaceRoot(editor.document.uri.fsPath);
      const store = engine.getStore(wsRoot);
      const res = store.migrateLegacyMdReview(editor.document.uri.fsPath);
      if (res.migratedThreads === 0 && !res.migratedBaseline) {
        void vscode.window.showInformationMessage('MarkReview: No unmigrated legacy .md-review/ data found for this file.');
      } else {
        refreshEditor(editor);
        void vscode.window.showInformationMessage(
          `MarkReview: Migrated ${res.migratedThreads} comment thread(s)${res.migratedBaseline ? ' + baseline' : ''} into ${store.sidecarDirName}/ v2.`,
        );
      }
    }),

    vscode.commands.registerCommand('markreview.configureMcpBridge', async () => {
      const wsRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!wsRoot) {
        void vscode.window.showWarningMessage('MarkReview: Open a workspace folder first to write .vscode/mcp.json.');
        return;
      }
      const mcpPath = path.join(wsRoot, '.vscode', 'mcp.json');
      const choice = await vscode.window.showInformationMessage(
        `Add MarkReview stdio MCP server ("npx -y markreview") to ${path.relative(wsRoot, mcpPath)}?`,
        { modal: true },
        'Write Workspace Config',
      );
      if (choice !== 'Write Workspace Config') return;

      let existing: { servers?: Record<string, unknown> } = {};
      if (fs.existsSync(mcpPath)) {
        try {
          existing = JSON.parse(fs.readFileSync(mcpPath, 'utf8')) as { servers?: Record<string, unknown> };
        } catch {
          existing = {};
        }
      }
      existing.servers = {
        ...(existing.servers || {}),
        markreview: {
          type: 'stdio',
          command: 'npx',
          args: ['-y', 'markreview'],
        },
      };
      fs.mkdirSync(path.dirname(mcpPath), { recursive: true });
      fs.writeFileSync(mcpPath, JSON.stringify(existing, null, 2) + '\n', 'utf8');
      void vscode.window.showInformationMessage('MarkReview: Configured .vscode/mcp.json for AI agents.');
    }),

    vscode.commands.registerCommand('markreview.refreshStream', () => {
      engine.invalidateCaches();
      refreshEditor();
    }),

    vscode.commands.registerCommand('markreview.quickMenu', async () => {
      const items = [
        { label: '$(comment) Add Comment on Selection (Alt+M)', cmd: 'markreview.addComment' },
        { label: '$(file-media) Box-Annotate Figure', cmd: 'markreview.annotateFigure' },
        { label: '$(open-preview) Open Read-Only Word Review View (.md)', cmd: 'markreview.openWordReviewView' },
        { label: '$(pin) Set Current Document as New Baseline', cmd: 'markreview.lockBaseline' },
        { label: '$(check-all) Accept All Tracked Changes', cmd: 'markreview.acceptAllHunks' },
        { label: '$(clear-all) Reject All Tracked Changes', cmd: 'markreview.rejectAllHunks' },
        { label: '$(copy) Copy Open Comments for AI Agent', cmd: 'markreview.copyNotesForAi' },
        { label: '$(plug) Configure Workspace AI MCP Bridge', cmd: 'markreview.configureMcpBridge' },
        { label: '$(arrow-swap) Migrate Legacy .md-review/ to .markreview/ v2', cmd: 'markreview.migrateLegacySidecar' },
      ];
      const pick = await vscode.window.showQuickPick(items, { placeHolder: 'MarkReview Quick Actions' });
      if (pick) void vscode.commands.executeCommand(pick.cmd);
    }),
  );

  // ==================== Optional VS Code Native MCP Server Definition Provider ====================
  const lmAny = (vscode as unknown as {
    lm?: {
      registerMcpServerDefinitionProvider?: (id: string, provider: unknown) => vscode.Disposable;
    };
  }).lm;
  if (
    lmAny?.registerMcpServerDefinitionProvider &&
    vscode.workspace.getConfiguration('markreview').get<boolean>('autoRegisterMcp', false)
  ) {
    try {
      context.subscriptions.push(
        lmAny.registerMcpServerDefinitionProvider('markreview.mcpProvider', {
          provideMcpServerDefinitions: () => [
            {
              label: 'MarkReview',
              command: 'npx',
              args: ['-y', 'markreview'],
            },
          ],
        }),
      );
    } catch {
      // host does not implement MCP provider API
    }
  }

  // ==================== Debounced Listeners & Passive 32-Step Checkpoints ====================
  let editTimer: NodeJS.Timeout | null = null;
  const scheduleRefresh = (editor?: vscode.TextEditor) => {
    if (editTimer) clearTimeout(editTimer);
    editTimer = setTimeout(() => refreshEditor(editor), 180);
  };

  const sidecarWatcher = vscode.workspace.createFileSystemWatcher('**/{.markreview,_markreview}/{threads,proposals}/*.json');
  sidecarWatcher.onDidCreate(() => scheduleRefresh());
  sidecarWatcher.onDidChange(() => scheduleRefresh());
  sidecarWatcher.onDidDelete(() => scheduleRefresh());

  context.subscriptions.push(
    sidecarWatcher,
    vscode.window.onDidChangeActiveTextEditor((ed) => refreshEditor(ed)),
    vscode.workspace.onDidChangeTextDocument((ev) => {
      if (vscode.window.activeTextEditor?.document === ev.document) {
        scheduleRefresh(vscode.window.activeTextEditor);
      }
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.uri.scheme !== 'file') return;
      const ext = path.extname(doc.uri.fsPath).toLowerCase();
      if (['.md', '.markdown', '.mdx', '.tex', '.ltx'].includes(ext)) {
        const wsRoot = engine.resolveWorkspaceRoot(doc.uri.fsPath);
        engine.getStore(wsRoot).recordCheckpoint(doc.uri.fsPath, doc.getText(), 'human', 'Saved document');
        refreshEditor();
      }
    }),
    { dispose: () => wordPreview.dispose() },
  );

  // Check if active doc has legacy `.md-review/` on first open (non-intrusive hint)
  const initialEditor = vscode.window.activeTextEditor;
  if (initialEditor && initialEditor.document.uri.scheme === 'file') {
    const abs = initialEditor.document.uri.fsPath;
    if (MarkReviewProtocolStore.readLegacyMdReviewSidecar(abs)) {
      const wsRoot = engine.resolveWorkspaceRoot(abs);
      const store = engine.getStore(wsRoot);
      if (store.listThreads(abs).length === 0) {
        void vscode.window
          .showInformationMessage('MarkReview detected legacy .md-review/ comments for this file.', 'Migrate to .markreview/ v2')
          .then((pick) => {
            if (pick) void vscode.commands.executeCommand('markreview.migrateLegacySidecar');
          });
      }
    }
    refreshEditor(initialEditor);
  }
}

export function deactivate(): void {
  // All disposables are automatically cleaned up via context.subscriptions
}
