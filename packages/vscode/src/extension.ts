import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  SideinkProtocolStore,
  acceptHunkOnBaseline,
  computeMinimalEditRange,
  exportMarkdownToDocx,
  rejectHunkWithMerge,
  resolveUniqueProposalRange,
  type ReviewThreadV2,
} from '../../core/src/index.js';
import { openFigureAnnotatorWebview } from './figure-webview.js';
import { getVsCodeStrings, resolveVsCodeLang } from './i18n.js';
import { VsCodeReviewEngine, type DocumentReviewSnapshot } from './review-engine.js';
import { SideinkStreamProvider } from './stream-view.js';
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
  const streamProvider = new SideinkStreamProvider(engine);
  const wordPreview = new WordReviewProjectionPanel();
  const snapshots = new Map<string, DocumentReviewSnapshot>();
  const nativeThreads = new Map<string, vscode.CommentThread>();
  const threadMetaMap = new WeakMap<vscode.CommentThread, NativeThreadMeta>();

  // ==================== Theme-Aware Always-On Native Decorations (P0-6) ====================
  const insDeco = vscode.window.createTextEditorDecorationType({
    textDecoration: 'underline #2563eb 1.5px',
    backgroundColor: new vscode.ThemeColor('sideink.insertionBackground'),
    overviewRulerColor: new vscode.ThemeColor('sideink.insertionOverview'),
    overviewRulerLane: vscode.OverviewRulerLane.Right,
  });

  const delMarkerDeco = vscode.window.createTextEditorDecorationType({
    overviewRulerColor: new vscode.ThemeColor('sideink.deletionOverview'),
    overviewRulerLane: vscode.OverviewRulerLane.Right,
  });

  const humanCommentDeco = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('sideink.humanCommentBackground'),
    borderWidth: '0 0 1.5px 0',
    borderStyle: 'solid',
    borderColor: new vscode.ThemeColor('sideink.humanCommentBorder'),
    overviewRulerColor: new vscode.ThemeColor('sideink.humanCommentBorder'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });

  const aiCommentDeco = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('sideink.aiCommentBackground'),
    borderWidth: '0 0 1.5px 0',
    borderStyle: 'solid',
    borderColor: new vscode.ThemeColor('sideink.aiCommentBorder'),
    overviewRulerColor: new vscode.ThemeColor('sideink.aiCommentBorder'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });

  const tombstoneDeco = vscode.window.createTextEditorDecorationType({
    after: {
      contentText: ' 💬×',
      color: new vscode.ThemeColor('sideink.deletionOverview'),
      fontWeight: '600',
    },
  });

  const proposalDeco = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('sideink.proposalBackground'),
    border: '1px dashed',
    borderColor: new vscode.ThemeColor('sideink.proposalBorder'),
    overviewRulerColor: new vscode.ThemeColor('sideink.proposalBorder'),
    overviewRulerLane: vscode.OverviewRulerLane.Right,
  });

  // ==================== Native CommentController (Gutter + Margin Threads) ====================
  const commentController = vscode.comments.createCommentController('sideink', 'Sideink');
  commentController.commentingRangeProvider = {
    provideCommentingRanges: (document: vscode.TextDocument) => {
      if (document.uri.scheme !== 'file') return [];
      const ext = path.extname(document.uri.fsPath).toLowerCase();
      if (!['.md', '.markdown', '.mdx', '.tex', '.ltx'].includes(ext)) return [];
      return [new vscode.Range(0, 0, Math.max(0, document.lineCount - 1), 0)];
    },
  };
  commentController.options = {
    placeHolder: 'Add Sideink comment (saved cleanly to .sideink/threads/)...',
    prompt: 'Sideink Comment',
  };

  // ==================== Activity Bar Stream View & Status Bar ====================
  const treeView = vscode.window.createTreeView('sideink.streamView', {
    treeDataProvider: streamProvider,
    showCollapseAll: true,
  });

  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 95);
  statusBar.command = 'sideink.quickMenu';
  statusBar.tooltip = 'Sideink — Click for Quick Review Actions';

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
      ct.label = thr.sectionPath ? `Sideink · ${thr.sectionPath}` : 'Sideink';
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
        // P0-6: Compact inline deletion pill (<= 24 chars + remaining count; full text lives cleanly in Hover!)
        const flat = h.oldText.replace(/\s+/g, ' ').trim();
        const clipped = flat.length > 24 ? `${flat.slice(0, 24)}… (+${flat.length - 24})` : flat;
        delMarkers.push({
          range: new vscode.Range(pos, pos),
          renderOptions: {
            before: {
              contentText: ` −${clipped} `,
              color: new vscode.ThemeColor('sideink.deletionOverview'),
              backgroundColor: 'rgba(220, 38, 38, 0.11)',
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
      const m = resolveUniqueProposalRange(snap.content, prop.oldText, prop.lineHint);
      if (m.ok && m.start !== undefined && m.end !== undefined && m.end > m.start) {
        propRanges.push({
          range: new vscode.Range(doc.positionAt(m.start), doc.positionAt(m.end)),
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

  function refreshEditor(editor?: vscode.TextEditor, options?: { refreshFigures?: boolean; forceDisk?: boolean }): void {
    const target = editor || vscode.window.activeTextEditor;
    if (!target) {
      statusBar.hide();
      streamProvider.update(null);
      return;
    }
    const snap = engine.computeDocumentSnapshot(target.document, options);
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
    const t = getVsCodeStrings();
    try {
      const wsOpen = streamProvider.getWorkspaceOpenCount();
      treeView.badge = wsOpen > 0 ? { value: wsOpen, tooltip: t.badgeTooltip(wsOpen) } : undefined;
    } catch {
      // older host without badge support
    }

    const openNotes = snap.threads.filter((thr) => thr.status === 'open').length;
    const changes = snap.hunks.length;
    const props = snap.proposals.length;
    statusBar.text = t.statusBar(openNotes, changes, props, snap.conflictBothDirs);
    statusBar.show();

    if (wordPreview.isOpenFor(snap.absPath)) {
      wordPreview.openOrUpdate(
        snap,
        (line) => jumpToLine(target, line),
        (action, hunkId) => {
          void vscode.commands.executeCommand(
            action === 'accept' ? 'sideink.acceptHunk' : 'sideink.rejectHunk',
            snap.absPath,
            hunkId,
          );
        },
        () => void vscode.commands.executeCommand('sideink.exportDocx', snap.absPath),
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

  // ==================== Rich Interactive HoverProvider (Strict Command Whitelist!) ====================
  const hoverProvider = vscode.languages.registerHoverProvider(SUPPORTED_SELECTOR, {
    provideHover(document, position) {
      const snap = snapshots.get(document.uri.fsPath.toLowerCase()) || engine.computeDocumentSnapshot(document);
      if (!snap) return null;
      const offset = document.offsetAt(position);
      const md = new vscode.MarkdownString();
      md.isTrusted = {
        enabledCommands: ['sideink.acceptHunk', 'sideink.rejectHunk', 'sideink.annotateFigure', 'sideink.copyNotesForAi'],
      };
      md.supportThemeIcons = true;
      let hasContent = false;

      const t = getVsCodeStrings();
      for (const h of snap.hunks) {
        const hit =
          (offset >= h.newStart && offset <= Math.max(h.newEnd, h.newStart + 1)) ||
          (h.type === 'delete' && position.line + 1 === h.newLine && Math.abs(offset - h.newStart) <= 2);
        if (hit) {
          hasContent = true;
          md.appendMarkdown(`**$(diff) ${t.hoverTrackChange}** (\`${h.type}\`)\n\n`);
          if (h.oldText) {
            md.appendMarkdown(`- **${t.hoverWas}** `);
            md.appendText(h.oldText.replace(/\r?\n/g, ' ↵ ').slice(0, 320));
            md.appendMarkdown('\n');
          }
          if (h.newText) {
            md.appendMarkdown(`- **${t.hoverNow}** `);
            md.appendText(h.newText.replace(/\r?\n/g, ' ↵ ').slice(0, 320));
            md.appendMarkdown('\n');
          }
          const acceptArgs = encodeURIComponent(JSON.stringify([snap.absPath, h.id]));
          const rejectArgs = encodeURIComponent(JSON.stringify([snap.absPath, h.id]));
          md.appendMarkdown(
            `\n[$(check) ${t.hoverAccept}](command:sideink.acceptHunk?${acceptArgs}) &nbsp;|&nbsp; [$(discard) ${t.hoverReject}](command:sideink.rejectHunk?${rejectArgs})\n\n---\n\n`,
          );
          break;
        }
      }

      for (const thr of snap.threads) {
        const a = snap.resolvedAnchors.get(thr.id);
        if (!a) continue;
        if (offset >= a.from && offset <= Math.max(a.to, a.from + 1)) {
          hasContent = true;
          const badge = thr.authorRole === 'ai' ? '$(sparkle) ' : '$(comment) ';
          md.appendMarkdown(`**${badge}`);
          md.appendText(thr.author);
          md.appendMarkdown(`** · \`${thr.category}\` (${thr.status})\n\n`);
          md.appendText(thr.body);
          md.appendMarkdown('\n\n');
          for (const r of thr.replies) {
            md.appendMarkdown('> **');
            md.appendText(r.author);
            md.appendMarkdown(':** ');
            md.appendText(r.body);
            md.appendMarkdown('\n\n');
          }
          const copyArgs = encodeURIComponent(JSON.stringify([snap.absPath]));
          md.appendMarkdown(`[$(copy) ${t.hoverCopyAi}](command:sideink.copyNotesForAi?${copyArgs})\n\n---\n\n`);
        }
      }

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

      // Cross-file LaTeX \ref / \eqref / \cref label lookup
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

      // Formula source preview on hover
      for (const mm of lineText.matchAll(/\$\$([^$\n]+)\$\$|\$([^$\n]+)\$/g)) {
        const s = mm.index ?? 0;
        const e = s + mm[0].length;
        if (position.character >= s && position.character <= e) {
          const expr = (mm[1] || mm[2] || '').trim();
          if (expr && !/^\d+(?:[.,]\d+)?$/.test(expr)) {
            hasContent = true;
            md.appendMarkdown(`**$(symbol-operator) Formula Source**\n\n\`\`\`latex\n${expr}\n\`\`\`\n\n`);
          }
        }
      }

      // Figure quick-annotate hover
      const figMatch =
        lineText.match(/\\includegraphics(?:\[([^\]]*)\])?\s*\{([^}\n]+)\}/) ||
        lineText.match(/!\[[^\]]*\]\((?:<([^>\n]+)>|([^\n)]+?))(?:\s+["'][^"']*["'])?\)/) ||
        lineText.match(/!\[\[([^\]|\n]+?)(?:\|[^\]]*)?\]\]/);
      if (figMatch) {
        const rawSrc = (figMatch[2] || figMatch[1] || '').trim();
        const opts = figMatch[0].startsWith('\\includegraphics') ? figMatch[1] || '' : '';
        const pageM = opts.match(/\bpage\s*=\s*(\d+)/i);
        const page = pageM ? Number(pageM[1]) : undefined;
        if (rawSrc) {
          hasContent = true;
          const figArgs = encodeURIComponent(JSON.stringify([snap.absPath, rawSrc, position.line + 1, page]));
          md.appendMarkdown(
            `**$(file-media) ${t.hoverFigure}** \`${rawSrc}\`${page ? ` (page ${page})` : ''} &nbsp; [$(edit) ${t.hoverBoxAnnotate}](command:sideink.annotateFigure?${figArgs})\n\n`,
          );
        }
      }

      return hasContent ? new vscode.Hover(md) : null;
    },
  });

  // ==================== Low-Noise CodeLensProvider (P0-6: defaults to active cursor line only!) ====================
  const codeLensProvider = vscode.languages.registerCodeLensProvider(SUPPORTED_SELECTOR, {
    onDidChangeCodeLenses: codeLensEmitter.event,
    provideCodeLenses(document) {
      const mode = vscode.workspace.getConfiguration('sideink').get<string>('codeLensMode', 'cursor');
      if (mode === 'off') return [];
      const snap = snapshots.get(document.uri.fsPath.toLowerCase()) || engine.computeDocumentSnapshot(document);
      if (!snap) return [];
      const lenses: vscode.CodeLens[] = [];

      const activeEditor = vscode.window.activeTextEditor;
      const activeLine = activeEditor && activeEditor.document === document ? activeEditor.selection.active.line + 1 : -1;

      const hunksToShow =
        mode === 'all'
          ? snap.hunks.slice(0, 40)
          : snap.hunks.filter((h) => Math.abs(h.newLine - activeLine) <= 1).slice(0, 4);

      const t = getVsCodeStrings();
      for (const h of hunksToShow) {
        const ln = Math.max(0, Math.min(document.lineCount - 1, h.newLine - 1));
        const r = new vscode.Range(ln, 0, ln, 0);
        lenses.push(
          new vscode.CodeLens(r, {
            title: t.lensAccept,
            command: 'sideink.acceptHunk',
            arguments: [snap.absPath, h.id],
          }),
          new vscode.CodeLens(r, {
            title: t.lensReject,
            command: 'sideink.rejectHunk',
            arguments: [snap.absPath, h.id],
          }),
        );
      }

      for (const p of snap.proposals) {
        const ln = Math.max(0, Math.min(document.lineCount - 1, (p.lineHint || 1) - 1));
        const r = new vscode.Range(ln, 0, ln, 0);
        lenses.push(
          new vscode.CodeLens(r, {
            title: t.lensApplyProposal(p.author),
            command: 'sideink.applyProposal',
            arguments: [snap.absPath, p.id],
          }),
          new vscode.CodeLens(r, {
            title: t.lensDismiss,
            command: 'sideink.dismissProposal',
            arguments: [snap.absPath, p.id],
          }),
        );
      }

      if (snap.format === 'latex') {
        for (const f of snap.texFigures) {
          const ln = Math.max(0, Math.min(document.lineCount - 1, f.line - 1));
          lenses.push(
            new vscode.CodeLens(new vscode.Range(ln, 0, ln, 0), {
              title: t.lensBoxFigure(f.isVectorPdf ? ` (PDF${f.page ? ` p.${f.page}` : ''})` : ''),
              command: 'sideink.annotateFigure',
              arguments: [snap.absPath, f.rawSrc, f.line, f.page],
            }),
          );
        }
      } else {
        for (const f of engine.extractMarkdownFigures(snap.content)) {
          const ln = Math.max(0, Math.min(document.lineCount - 1, f.line - 1));
          lenses.push(
            new vscode.CodeLens(new vscode.Range(ln, 0, ln, 0), {
              title: t.lensBoxFigure(''),
              command: 'sideink.annotateFigure',
              arguments: [snap.absPath, f.rawSrc, f.line],
            }),
          );
        }
      }

      return lenses;
    },
  });

  // ==================== P0-3 Live-Checked Minimal-Range WorkspaceEdit Hunk Accept / Reject ====================
  async function acceptHunkCmd(absPath?: string, hunkId?: string): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const targetPath = absPath || editor?.document.uri.fsPath;
    if (!targetPath) return;
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(targetPath));
    // P0-3: Always recompute against live `doc.getText()`, never a stale debounced snapshot!
    const snap = engine.computeDocumentSnapshot(doc);
    if (!snap || snap.hunks.length === 0) return;

    const hunk = hunkId ? snap.hunks.find((h) => h.id === hunkId) : snap.hunks[0];
    if (!hunk) {
      void vscode.window.showInformationMessage('Sideink: This tracked change was already updated — refreshed.');
      refreshEditor();
      return;
    }

    const { store } = engine.getStoreForFile(snap.workspaceRoot, snap.absPath);
    const nextBaseline = acceptHunkOnBaseline(snap.baseline.baselineContent, hunk);
    store.setBaseline(snap.absPath, nextBaseline, 'Accepted hunk');
    refreshEditor();
  }

  async function rejectHunkCmd(absPath?: string, hunkId?: string): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const targetPath = absPath || editor?.document.uri.fsPath;
    if (!targetPath) return;
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(targetPath));
    // P0-3: Always recompute live snapshot against current buffer before rejecting!
    const snap = engine.computeDocumentSnapshot(doc);
    if (!snap || snap.hunks.length === 0) return;

    const hunk = hunkId ? snap.hunks.find((h) => h.id === hunkId) : snap.hunks[0];
    if (!hunk) {
      void vscode.window.showInformationMessage('Sideink: This tracked change no longer exists — refreshed.');
      refreshEditor();
      return;
    }

    const { store } = engine.getStoreForFile(snap.workspaceRoot, snap.absPath);
    const lastAiCheckpoint = store.getLatestActorCheckpointContent(snap.absPath, ['ai', 'external']);
    const liveText = doc.getText();
    const res = rejectHunkWithMerge(snap.baseline.baselineContent, lastAiCheckpoint, liveText, hunk);

    if (!res.ok || res.conflict) {
      const choice = await vscode.window.showWarningMessage(
        `Sideink diff3 Guard: ${res.reason || 'Human edits overlap this change.'}`,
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

    // P0-3: Apply ONLY the minimal changed range (NEVER full-document replace -> preserves cursor, folds, scroll & undo!)
    const minEdit = res.minimalEdit || computeMinimalEditRange(liveText, res.newDoc);
    if (!minEdit) return;
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, new vscode.Range(doc.positionAt(minEdit.start), doc.positionAt(minEdit.end)), minEdit.insert);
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

    vscode.commands.registerCommand('sideink.addComment', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== 'file') return;
      const ctx = engine.extractQuoteContext(editor.document, editor.selection);
      const body = await vscode.window.showInputBox({
        prompt: `Comment on "${ctx.quote.slice(0, 60)}" (saved cleanly to .sideink/)`,
        placeHolder: 'Write your review comment...',
      });
      if (!body || !body.trim()) return;
      const wsRoot = engine.resolveWorkspaceRoot(editor.document.uri.fsPath);
      const { store } = engine.getStoreForFile(wsRoot, editor.document.uri.fsPath);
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

    vscode.commands.registerCommand('sideink.submitNativeComment', async (reply: vscode.CommentReply) => {
      const doc = await vscode.workspace.openTextDocument(reply.thread.uri);
      const ctx = engine.extractQuoteContext(doc, reply.thread.range);
      const wsRoot = engine.resolveWorkspaceRoot(doc.uri.fsPath);
      const { store } = engine.getStoreForFile(wsRoot, doc.uri.fsPath);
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

    vscode.commands.registerCommand('sideink.replyNativeComment', (reply: vscode.CommentReply) => {
      const meta = threadMetaMap.get(reply.thread);
      if (!meta) {
        void vscode.commands.executeCommand('sideink.submitNativeComment', reply);
        return;
      }
      const { store } = engine.getStoreForFile(meta.workspaceRoot, meta.absPath);
      store.replyToThread(meta.absPath, meta.threadId, {
        author: engine.getDefaultAuthor(),
        body: reply.text.trim(),
      });
      refreshEditor();
    }),

    vscode.commands.registerCommand('sideink.resolveThread', (thread: vscode.CommentThread) => {
      const meta = threadMetaMap.get(thread);
      if (!meta) return;
      engine.getStoreForFile(meta.workspaceRoot, meta.absPath).store.updateThread(meta.absPath, meta.threadId, (c) => ({
        ...c,
        status: 'resolved',
      }));
      refreshEditor();
    }),

    vscode.commands.registerCommand('sideink.reopenThread', (thread: vscode.CommentThread) => {
      const meta = threadMetaMap.get(thread);
      if (!meta) return;
      engine.getStoreForFile(meta.workspaceRoot, meta.absPath).store.updateThread(meta.absPath, meta.threadId, (c) => ({
        ...c,
        status: 'open',
      }));
      refreshEditor();
    }),

    vscode.commands.registerCommand('sideink.deleteThread', async (thread: vscode.CommentThread) => {
      const meta = threadMetaMap.get(thread);
      if (!meta) return;
      const ok = await vscode.window.showWarningMessage('Delete this Sideink comment thread?', { modal: true }, 'Delete');
      if (ok !== 'Delete') return;
      engine.getStoreForFile(meta.workspaceRoot, meta.absPath).store.deleteThread(meta.absPath, meta.threadId);
      thread.dispose();
      refreshEditor();
    }),

    vscode.commands.registerCommand('sideink.lockBaseline', () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== 'file') return;
      const wsRoot = engine.resolveWorkspaceRoot(editor.document.uri.fsPath);
      engine.getStoreForFile(wsRoot, editor.document.uri.fsPath).store.setBaseline(
        editor.document.uri.fsPath,
        editor.document.getText(),
        'Manual Baseline',
      );
      refreshEditor(editor);
      void vscode.window.showInformationMessage('Sideink: Current document locked as Track Changes baseline.');
    }),

    vscode.commands.registerCommand('sideink.acceptHunk', acceptHunkCmd),
    vscode.commands.registerCommand('sideink.rejectHunk', rejectHunkCmd),

    vscode.commands.registerCommand('sideink.acceptAllHunks', () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== 'file') return;
      const wsRoot = engine.resolveWorkspaceRoot(editor.document.uri.fsPath);
      const { store } = engine.getStoreForFile(wsRoot, editor.document.uri.fsPath);
      const oldBl = store.readBaseline(editor.document.uri.fsPath);
      if (oldBl) {
        store.recordCheckpoint(editor.document.uri.fsPath, oldBl.baselineContent, 'baseline', 'Baseline before Accept All');
      }
      store.setBaseline(
        editor.document.uri.fsPath,
        editor.document.getText(),
        'Accepted All',
      );
      refreshEditor(editor);
      void vscode.window.showInformationMessage('Sideink: Accepted all tracked changes.');
    }),

    vscode.commands.registerCommand('sideink.rejectAllHunks', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== 'file') return;
      const snap = engine.computeDocumentSnapshot(editor.document);
      if (!snap || snap.hunks.length === 0) return;
      const ok = await vscode.window.showWarningMessage(
        `Revert all ${snap.hunks.length} tracked change(s) back to baseline? (Current text is auto-saved as a compressed checkpoint.)`,
        { modal: true },
        'Revert All',
      );
      if (ok !== 'Revert All') return;
      const { store } = engine.getStoreForFile(snap.workspaceRoot, snap.absPath);
      store.recordCheckpoint(snap.absPath, editor.document.getText(), 'human', 'Backup before Reject All');
      const minEdit = computeMinimalEditRange(editor.document.getText(), snap.baseline.baselineContent);
      if (!minEdit) return;
      const edit = new vscode.WorkspaceEdit();
      edit.replace(
        editor.document.uri,
        new vscode.Range(editor.document.positionAt(minEdit.start), editor.document.positionAt(minEdit.end)),
        minEdit.insert,
      );
      await vscode.workspace.applyEdit(edit);
      refreshEditor(editor);
    }),

    vscode.commands.registerCommand('sideink.restorePreRejectBackup', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== 'file') return;
      const wsRoot = engine.resolveWorkspaceRoot(editor.document.uri.fsPath);
      const { store } = engine.getStoreForFile(wsRoot, editor.document.uri.fsPath);
      const backup = store.getLatestCheckpointByLabel(editor.document.uri.fsPath, 'Reject All');
      if (!backup) {
        void vscode.window.showInformationMessage('Sideink: No pre-reject backup checkpoint found for this document.');
        return;
      }
      const minEdit = computeMinimalEditRange(editor.document.getText(), backup.content);
      if (!minEdit) {
        void vscode.window.showInformationMessage('Sideink: Document already matches the last pre-reject backup.');
        return;
      }
      const edit = new vscode.WorkspaceEdit();
      edit.replace(
        editor.document.uri,
        new vscode.Range(editor.document.positionAt(minEdit.start), editor.document.positionAt(minEdit.end)),
        minEdit.insert,
      );
      const ok = await vscode.workspace.applyEdit(edit);
      if (ok) {
        refreshEditor(editor);
        void vscode.window.showInformationMessage(`Sideink: Restored backup from ${backup.createdAt}.`);
      }
    }),

    vscode.commands.registerCommand('sideink.relinkOrphanData', async (oldRelPathArg?: string, wsRootArg?: string) => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== 'file') {
        void vscode.window.showInformationMessage('Sideink: Open the moved .md/.tex document first, then relink review data.');
        return;
      }
      const absPath = editor.document.uri.fsPath;
      const wsRoot = wsRootArg || engine.resolveWorkspaceRoot(absPath);
      const { store } = engine.getStoreForFile(wsRoot, absPath);
      let chosenOldRel = oldRelPathArg;
      if (!chosenOldRel) {
        const orphans = store.findOrphanMatchesForFile(absPath, editor.document.getText());
        if (orphans.length === 0) {
          void vscode.window.showInformationMessage('Sideink: No unlinked review records found in this workspace.');
          return;
        }
        const picked = await vscode.window.showQuickPick(
          orphans.map((o) => ({
            label: o.oldRelPath,
            description: `${o.openComments} open comments · ${o.matchReason}`,
            oldRel: o.oldRelPath,
          })),
          { placeHolder: `Relink moved review data to ${path.basename(absPath)}` },
        );
        if (!picked) return;
        chosenOldRel = picked.oldRel;
      }
      const res = store.rekeyDocument(chosenOldRel, absPath);
      if (res.status === 'applied') {
        engine.invalidateCaches(wsRoot);
        refreshEditor(editor, { refreshFigures: true, forceDisk: true });
        void vscode.window.showInformationMessage(`Sideink: Relinked ${res.movedThreads} comment(s) from "${chosenOldRel}".`);
      } else if (res.conflicts.length > 0) {
        void vscode.window.showWarningMessage('Sideink: Target document already has separate review data; originals preserved.');
      }
    }),

    vscode.commands.registerCommand('sideink.applyProposal', async (absPath: string, proposalId: string) => {
      const wsRoot = engine.resolveWorkspaceRoot(absPath);
      const { store } = engine.getStoreForFile(wsRoot, absPath);
      const prop = store.listProposals(absPath, 'pending').find((p) => p.id === proposalId);
      if (!prop) return;
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(absPath));
      const text = doc.getText();
      const match = resolveUniqueProposalRange(text, prop.oldText, prop.lineHint);
      if (!match.ok || match.start === undefined || match.end === undefined) {
        void vscode.window.showWarningMessage(
          match.reason === 'ambiguous'
            ? `Sideink: AI proposal matches ${match.occurrences} places in document; aborted to avoid editing the wrong paragraph.`
            : 'Sideink: Original text for AI proposal no longer matches document.',
        );
        return;
      }
      const edit = new vscode.WorkspaceEdit();
      edit.replace(doc.uri, new vscode.Range(doc.positionAt(match.start), doc.positionAt(match.end)), prop.newText);
      const applied = await vscode.workspace.applyEdit(edit);
      if (!applied) {
        void vscode.window.showWarningMessage('Sideink: Failed to apply edit to editor buffer; proposal left pending.');
        return;
      }
      store.updateProposalStatus(absPath, proposalId, 'accepted');
      refreshEditor();
    }),

    vscode.commands.registerCommand('sideink.dismissProposal', (absPath: string, proposalId: string) => {
      const wsRoot = engine.resolveWorkspaceRoot(absPath);
      engine.getStoreForFile(wsRoot, absPath).store.updateProposalStatus(absPath, proposalId, 'rejected');
      refreshEditor();
    }),

    vscode.commands.registerCommand('sideink.annotateFigure', async (absPath?: string, rawSrc?: string, lineHint?: number, page?: number) => {
      const editor = vscode.window.activeTextEditor;
      const docPath = absPath || editor?.document.uri.fsPath;
      if (!docPath) return;
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(docPath));
      const snap = engine.computeDocumentSnapshot(doc, { refreshFigures: true });
      if (!snap) return;

      let chosenSrc = rawSrc;
      let chosenLine = lineHint || (editor ? editor.selection.active.line + 1 : 1);
      let chosenPage = page;
      if (!chosenSrc) {
        const candidates =
          snap.format === 'latex'
            ? snap.texFigures.map((f) => ({ label: f.rawSrc, line: f.line, page: f.page }))
            : engine.extractMarkdownFigures(snap.content).map((f) => ({ label: f.rawSrc, line: f.line, page: undefined }));
        if (candidates.length === 0) {
          void vscode.window.showInformationMessage('Sideink: No local figures detected in this document.');
          return;
        }
        if (candidates.length === 1) {
          chosenSrc = candidates[0].label;
          chosenLine = candidates[0].line;
          chosenPage = candidates[0].page;
        } else {
          const picked = await vscode.window.showQuickPick(
            candidates.map((c) => ({ label: c.label, description: `Line ${c.line}`, line: c.line, page: c.page })),
            { placeHolder: 'Select a figure to box-annotate' },
          );
          if (!picked) return;
          chosenSrc = picked.label;
          chosenLine = picked.line;
          chosenPage = picked.page;
        }
      }

      const resolvedImg = engine.resolveFigureAbsPath(snap.absPath, snap.workspaceRoot, chosenSrc, snap.texGraph);
      if (!resolvedImg) {
        void vscode.window.showWarningMessage(`Sideink: Could not resolve figure "${chosenSrc}" inside workspace.`);
        return;
      }

      const { store } = engine.getStoreForFile(snap.workspaceRoot, snap.absPath);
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
        page: chosenPage,
        store,
        existingThreads: figThreads,
        onSaved: () => refreshEditor(undefined, { refreshFigures: true, forceDisk: true }),
      });
    }),

    vscode.commands.registerCommand('sideink.openWordReviewView', () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const snap = engine.computeDocumentSnapshot(editor.document);
      if (!snap) return;
      wordPreview.openOrUpdate(
        snap,
        (line) => jumpToLine(editor, line),
        (action, hunkId) => {
          void vscode.commands.executeCommand(
            action === 'accept' ? 'sideink.acceptHunk' : 'sideink.rejectHunk',
            snap.absPath,
            hunkId,
          );
        },
        () => void vscode.commands.executeCommand('sideink.exportDocx', snap.absPath),
      );
    }),

    vscode.commands.registerCommand('sideink.exportDocx', async (absPathArg?: string) => {
      const editor = vscode.window.activeTextEditor;
      const targetPath = absPathArg || editor?.document.uri.fsPath;
      if (!targetPath) return;
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(targetPath));
      const snap = engine.computeDocumentSnapshot(doc);
      if (!snap) return;
      const t = getVsCodeStrings();
      try {
        const res = exportMarkdownToDocx({
          absFilePath: snap.absPath,
          content: snap.content,
          baselineContent: snap.baseline.baselineContent,
          threads: snap.threads,
          workspaceRoot: snap.workspaceRoot,
          softWrap: vscode.workspace.getConfiguration('sideink').get<boolean>('softWrapDiff', true),
          defaultAuthor: engine.getDefaultAuthor(),
        });
        const relOut = path.relative(snap.workspaceRoot, res.outputPath).replace(/\\/g, '/');
        void vscode.window.showInformationMessage(
          t.noticeExportedDocx(relOut, res.hunkCount, res.anchoredComments + res.fallbackComments),
        );
      } catch (err: unknown) {
        void vscode.window.showErrorMessage(t.noticeExportFailed(err instanceof Error ? err.message : String(err)));
      }
    }),

    vscode.commands.registerCommand('sideink.toggleLanguage', async () => {
      const cfg = vscode.workspace.getConfiguration('sideink');
      const next = resolveVsCodeLang() === 'zh' ? 'en' : 'zh';
      const target = vscode.ConfigurationTarget.Global ?? vscode.ConfigurationTarget.Workspace;
      await cfg.update('language', next, target);
      refreshEditor();
      void vscode.window.showInformationMessage(getVsCodeStrings().noticeLangSwitched);
    }),

    vscode.commands.registerCommand('sideink.jumpToPdf', async () => {
      const cmds = await vscode.commands.getCommands(true);
      if (cmds.includes('latex-workshop.synctex')) {
        await vscode.commands.executeCommand('latex-workshop.synctex');
      } else {
        void vscode.window.showInformationMessage(
          'Sideink: Install "LaTeX Workshop" extension to jump from .tex directly to compiled PDF via SyncTeX.',
        );
      }
    }),

    vscode.commands.registerCommand('sideink.copyNotesForAi', async (absPath?: string) => {
      const editor = vscode.window.activeTextEditor;
      const target = absPath || editor?.document.uri.fsPath;
      const wsRoot = target
        ? engine.resolveWorkspaceRoot(target)
        : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!wsRoot) return;
      const prompt = engine.buildAiPromptFromWorkspace(wsRoot, target);
      if (prompt.count === 0) {
        void vscode.window.showInformationMessage('Sideink: No open review comments to copy.');
        return;
      }
      await vscode.env.clipboard.writeText(prompt.text);
      void vscode.window.showInformationMessage(`Sideink: Copied ${prompt.count} open comment(s) for your AI agent.`);
    }),

    vscode.commands.registerCommand('sideink.toggleSoftWrapDiff', async () => {
      const cfg = vscode.workspace.getConfiguration('sideink');
      const next = !cfg.get<boolean>('softWrapDiff', true);
      await cfg.update('softWrapDiff', next, vscode.ConfigurationTarget.Workspace);
      refreshEditor();
      void vscode.window.showInformationMessage(`Sideink: Soft-Wrap Normalized Diff ${next ? 'ON' : 'OFF'}.`);
    }),

    vscode.commands.registerCommand('sideink.migrateLegacySidecar', () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== 'file') return;
      const wsRoot = engine.resolveWorkspaceRoot(editor.document.uri.fsPath);
      const { store } = engine.getStoreForFile(wsRoot, editor.document.uri.fsPath);
      const res = store.migrateLegacyMdReview(editor.document.uri.fsPath);
      if (res.migratedThreads === 0 && !res.migratedBaseline) {
        void vscode.window.showInformationMessage('Sideink: No unmigrated legacy .md-review/ or .markreview/ data found.');
      } else {
        refreshEditor(editor, { forceDisk: true });
        void vscode.window.showInformationMessage(
          `Sideink: Migrated ${res.migratedThreads} comment thread(s)${res.migratedBaseline ? ' + baseline' : ''} into ${store.sidecarDirName}/.`,
        );
      }
    }),

    // P0-6: Multi-host MCP config bridge supporting VS Code, Cursor & Claude Code!
    vscode.commands.registerCommand('sideink.configureMcpBridge', async () => {
      if (!vscode.workspace.isTrusted) {
        void vscode.window.showWarningMessage('Sideink: Trust this workspace before writing MCP configuration files.');
        return;
      }
      const wsRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!wsRoot) {
        void vscode.window.showWarningMessage('Sideink: Open a workspace folder first to write MCP configuration.');
        return;
      }
      const target = await vscode.window.showQuickPick(
        [
          { label: 'VS Code (.vscode/mcp.json)', relPath: '.vscode/mcp.json', rootKey: 'servers' as const, includeType: true },
          { label: 'Cursor (.cursor/mcp.json)', relPath: '.cursor/mcp.json', rootKey: 'mcpServers' as const, includeType: false },
          { label: 'Claude Code (.mcp.json)', relPath: '.mcp.json', rootKey: 'mcpServers' as const, includeType: false },
        ],
        { placeHolder: 'Select AI client config file to add Sideink MCP server ("npx -y sideink")' },
      );
      if (!target) return;

      const mcpPath = path.join(wsRoot, target.relPath);
      const choice = await vscode.window.showInformationMessage(
        `Write Sideink stdio MCP entry ("npx -y sideink") into ${target.relPath}?`,
        { modal: true },
        'Write Workspace Config',
      );
      if (choice !== 'Write Workspace Config') return;

      let existing: Record<string, unknown> = {};
      if (fs.existsSync(mcpPath)) {
        try {
          existing = JSON.parse(fs.readFileSync(mcpPath, 'utf8')) as Record<string, unknown>;
        } catch {
          existing = {};
        }
      }
      const mapObj = (existing[target.rootKey] && typeof existing[target.rootKey] === 'object'
        ? existing[target.rootKey]
        : {}) as Record<string, unknown>;
      mapObj.sideink = target.includeType
        ? { type: 'stdio', command: 'npx', args: ['-y', 'sideink'] }
        : { command: 'npx', args: ['-y', 'sideink'] };
      existing[target.rootKey] = mapObj;

      fs.mkdirSync(path.dirname(mcpPath), { recursive: true });
      fs.writeFileSync(mcpPath, JSON.stringify(existing, null, 2) + '\n', 'utf8');
      void vscode.window.showInformationMessage(`Sideink: Configured ${target.relPath} for AI agents.`);
    }),

    vscode.commands.registerCommand('sideink.refreshStream', () => {
      engine.invalidateCaches();
      refreshEditor(undefined, { refreshFigures: true, forceDisk: true });
    }),

    vscode.commands.registerCommand('sideink.quickMenu', async () => {
      const t = getVsCodeStrings();
      const items = [
        { label: '$(comment) Add Comment on Selection (Alt+M)', cmd: 'sideink.addComment' },
        { label: '$(file-media) Box-Annotate Figure', cmd: 'sideink.annotateFigure' },
        { label: '$(open-preview) Open Read-Only Word Review View (.md)', cmd: 'sideink.openWordReviewView' },
        { label: `$(export) ${t.quickExportDocx}`, cmd: 'sideink.exportDocx' },
        { label: `$(globe) ${t.quickToggleLang}`, cmd: 'sideink.toggleLanguage' },
        { label: '$(pin) Set Current Document as New Baseline', cmd: 'sideink.lockBaseline' },
        { label: '$(check-all) Accept All Tracked Changes', cmd: 'sideink.acceptAllHunks' },
        { label: '$(clear-all) Reject All Tracked Changes', cmd: 'sideink.rejectAllHunks' },
        { label: '$(history) Restore Backup Before Last Reject All', cmd: 'sideink.restorePreRejectBackup' },
        { label: '$(link) Relink Moved Review Data', cmd: 'sideink.relinkOrphanData' },
        { label: '$(copy) Copy Open Comments for AI Agent', cmd: 'sideink.copyNotesForAi' },
        { label: '$(plug) Configure AI MCP Bridge (VS Code / Cursor / Claude Code)', cmd: 'sideink.configureMcpBridge' },
        { label: '$(arrow-swap) Migrate Legacy .md-review/ or .markreview/ to .sideink/', cmd: 'sideink.migrateLegacySidecar' },
      ];
      const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Sideink Quick Actions' });
      if (pick) void vscode.commands.executeCommand(pick.cmd);
    }),
  );

  // ==================== Optional VS Code Native MCP Provider ====================
  const lmAny = (vscode as unknown as {
    lm?: {
      registerMcpServerDefinitionProvider?: (id: string, provider: unknown) => vscode.Disposable;
    };
  }).lm;
  if (
    lmAny?.registerMcpServerDefinitionProvider &&
    vscode.workspace.getConfiguration('sideink').get<boolean>('autoRegisterMcp', false)
  ) {
    try {
      context.subscriptions.push(
        lmAny.registerMcpServerDefinitionProvider('sideink.mcpProvider', {
          provideMcpServerDefinitions: () => [
            {
              label: 'Sideink',
              command: 'npx',
              args: ['-y', 'sideink'],
            },
          ],
        }),
      );
    } catch {
      // host does not implement MCP provider API
    }
  }

  // ==================== Zero-I/O Typing Debounce + FileSystemWatcher + Passive Checkpoints ====================
  let editTimer: NodeJS.Timeout | null = null;
  let lastDiffMs = 20;
  const scheduleRefresh = (editor?: vscode.TextEditor, options?: { refreshFigures?: boolean; forceDisk?: boolean }) => {
    if (editTimer) clearTimeout(editTimer);
    const delay = Math.max(180, Math.min(800, Math.round(lastDiffMs * 4)));
    editTimer = setTimeout(() => {
      const t0 = Date.now();
      refreshEditor(editor, options);
      lastDiffMs = Date.now() - t0;
    }, delay);
  };

  const sidecarWatcher = vscode.workspace.createFileSystemWatcher('**/{.sideink,_sideink}/{threads,proposals}/*.json');
  const onExternalSidecarChange = () => {
    engine.invalidateCaches();
    scheduleRefresh(undefined, { forceDisk: true });
  };
  sidecarWatcher.onDidCreate(onExternalSidecarChange);
  sidecarWatcher.onDidChange(onExternalSidecarChange);
  sidecarWatcher.onDidDelete(onExternalSidecarChange);

  context.subscriptions.push(
    sidecarWatcher,
    vscode.window.onDidChangeActiveTextEditor((ed) => refreshEditor(ed, { refreshFigures: true })),
    vscode.window.onDidChangeTextEditorSelection(() => {
      const mode = vscode.workspace.getConfiguration('sideink').get<string>('codeLensMode', 'cursor');
      if (mode === 'cursor') codeLensEmitter.fire();
    }),
    vscode.workspace.onDidChangeTextDocument((ev) => {
      if (vscode.window.activeTextEditor?.document === ev.document) {
        // P0-2: Typing path does ZERO figure stat/hash disk I/O and reuses cached threads!
        scheduleRefresh(vscode.window.activeTextEditor, { refreshFigures: false, forceDisk: false });
      }
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.uri.scheme !== 'file') return;
      const ext = path.extname(doc.uri.fsPath).toLowerCase();
      if (['.md', '.markdown', '.mdx', '.tex', '.ltx'].includes(ext)) {
        const wsRoot = engine.resolveWorkspaceRoot(doc.uri.fsPath);
        engine.getStoreForFile(wsRoot, doc.uri.fsPath).store.recordCheckpoint(doc.uri.fsPath, doc.getText(), 'human', 'Saved document');
        refreshEditor(undefined, { refreshFigures: true });
      }
    }),
    // v0.9.1 P0: Automatically re-key comments, proposals, baselines & checkpoints on file/folder rename!
    ...(typeof vscode.workspace.onDidRenameFiles === 'function'
      ? [
          vscode.workspace.onDidRenameFiles((ev) => {
            let changed = false;
            for (const pair of ev.files) {
              if (pair.oldUri.scheme !== 'file' || pair.newUri.scheme !== 'file') continue;
              const oldAbs = pair.oldUri.fsPath;
              const newAbs = pair.newUri.fsPath;
              const oldWs = engine.resolveWorkspaceRoot(oldAbs);
              const newWs = engine.resolveWorkspaceRoot(newAbs);
              if (oldWs.toLowerCase() !== newWs.toLowerCase()) continue;
              const { store } = engine.getStoreForFile(oldWs, oldAbs);
              if (!store.hasSidecarData() || store.isInsideSidecarPath(oldAbs) || store.isInsideSidecarPath(newAbs)) {
                continue;
              }
              let isDir = false;
              try {
                isDir = fs.statSync(newAbs).isDirectory();
              } catch {
                // fallback to extension heuristic
              }
              const res = isDir ? store.rekeyDirectory(oldAbs, newAbs) : store.rekeyDocument(oldAbs, newAbs);
              if (res.status === 'applied') {
                changed = true;
              } else if (res.conflicts.length > 0) {
                void vscode.window.showWarningMessage(
                  `Sideink: ${res.conflicts.length} moved file(s) already had separate review data; originals preserved.`,
                );
              }
            }
            if (changed) {
              engine.invalidateCaches();
              refreshEditor(undefined, { refreshFigures: true, forceDisk: true });
            }
          }),
        ]
      : []),
    ...(typeof vscode.workspace.onDidChangeConfiguration === 'function'
      ? [
          vscode.workspace.onDidChangeConfiguration((ev) => {
            if (ev.affectsConfiguration('sideink')) {
              refreshEditor();
            }
          }),
        ]
      : []),
    { dispose: () => wordPreview.dispose() },
  );

  // Initial open: check legacy `.md-review/` migration hint gently
  const initialEditor = vscode.window.activeTextEditor;
  if (initialEditor && initialEditor.document.uri.scheme === 'file') {
    const abs = initialEditor.document.uri.fsPath;
    if (SideinkProtocolStore.readLegacyMdReviewSidecar(abs)) {
      const wsRoot = engine.resolveWorkspaceRoot(abs);
      const { store } = engine.getStoreForFile(wsRoot, abs);
      if (store.listThreads(abs).length === 0) {
        void vscode.window
          .showInformationMessage('Sideink detected legacy .md-review/ comments for this file.', 'Migrate to .sideink/')
          .then((pick) => {
            if (pick) void vscode.commands.executeCommand('sideink.migrateLegacySidecar');
          });
      }
    }
    refreshEditor(initialEditor, { refreshFigures: true });
  }
}

export function deactivate(): void {
  // All disposables are automatically cleaned up via context.subscriptions
}
