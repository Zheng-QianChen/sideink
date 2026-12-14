import crypto from 'node:crypto';
import path from 'node:path';
import * as vscode from 'vscode';
import { marked } from 'marked';
import type { DocumentReviewSnapshot } from './review-engine.js';

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Injects clean Word-style red strikethroughs (<del>) and underlines (<ins>) into Markdown
 * prior to lightweight read-only rendering (0 CodeMirror 6, 0 heavy editor runtime!).
 */
function buildMarkedTrackHtml(snapshot: DocumentReviewSnapshot): string {
  const { content, hunks } = snapshot;
  let merged = '';
  let cursor = 0;

  for (const h of hunks) {
    merged += content.slice(cursor, h.newStart);
    const delPart = h.oldText
      ? `<del class="mr-del" data-hunk="${escapeHtml(h.id)}" data-line="${h.newLine}">${escapeHtml(h.oldText)}</del>`
      : '';
    const insPart = h.newText
      ? `<ins class="mr-ins" data-hunk="${escapeHtml(h.id)}" data-line="${h.newLine}">${escapeHtml(h.newText)}</ins>`
      : '';
    merged += delPart + insPart;
    cursor = h.newEnd;
  }
  merged += content.slice(cursor);

  // Strip YAML frontmatter for clean paper presentation
  let body = merged.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
  // Format display and inline LaTeX equations cleanly without heavy font bloat
  body = body.replace(/\$\$([\s\S]+?)\$\$/g, (_m, expr: string) => `\n<div class="mr-math-block">${escapeHtml(expr.trim())}</div>\n`);
  body = body.replace(/(?<!\\)\$([^$\n]+?)\$/g, (_m, expr: string) => `<span class="mr-math-inline">${escapeHtml(expr.trim())}</span>`);
  return marked.parse(body, { gfm: true, breaks: false }) as string;
}

/**
 * On-demand Read-Only Word Review Projection Tab (M2):
 * - Zero CodeMirror 6 inside VSIX!
 * - Renders academic paper sheet + Word Track Changes + margin comments sidebar
 * - Click any comment or tracked change to jump back to the exact line in VS Code editor
 * - Disposed completely on close (0 idle RAM)
 */
export class WordReviewProjectionPanel {
  private panel: vscode.WebviewPanel | null = null;
  private docUri: vscode.Uri | null = null;

  openOrUpdate(snapshot: DocumentReviewSnapshot, onJumpLine: (line: number) => void, onHunkAction: (action: 'accept' | 'reject', hunkId: string) => void): void {
    this.docUri = vscode.Uri.file(snapshot.absPath);
    if (!this.panel) {
      this.panel = vscode.window.createWebviewPanel(
        'markreview.wordPreview',
        `Word View: ${path.basename(snapshot.absPath)}`,
        vscode.ViewColumn.Beside,
        { enableScripts: true, retainContextWhenHidden: false },
      );
      this.panel.onDidDispose(() => {
        this.panel = null;
        this.docUri = null;
      });
      this.panel.webview.onDidReceiveMessage((msg: { type: string; line?: number; hunkId?: string }) => {
        if (msg.type === 'jump' && typeof msg.line === 'number') {
          onJumpLine(msg.line);
        } else if (msg.type === 'acceptHunk' && msg.hunkId) {
          onHunkAction('accept', msg.hunkId);
        } else if (msg.type === 'rejectHunk' && msg.hunkId) {
          onHunkAction('reject', msg.hunkId);
        }
      });
    } else {
      this.panel.title = `Word View: ${path.basename(snapshot.absPath)}`;
    }

    const nonce = crypto.randomBytes(16).toString('hex');
    const paperHtml = buildMarkedTrackHtml(snapshot);
    const cardsHtml = snapshot.threads
      .map((t) => {
        const anchor = snapshot.resolvedAnchors.get(t.id);
        const ln = anchor?.line || t.lineHint || 1;
        const isAi = t.authorRole === 'ai';
        const isResolved = t.status === 'resolved';
        const repliesHtml = t.replies
          .map((r) => `<div class="reply"><strong>${escapeHtml(r.author)}:</strong> ${escapeHtml(r.body)}</div>`)
          .join('');
        return `<div class="card ${isAi ? 'is-ai' : ''} ${isResolved ? 'is-resolved' : ''}" data-line="${ln}">
          <div class="card-head">
            <span class="author">${isAi ? '✦ ' : ''}${escapeHtml(t.author)}</span>
            <span class="meta">${escapeHtml(t.category)} · L${ln}${anchor?.deleted ? ' · deleted pin' : ''}</span>
          </div>
          <div class="quote">${escapeHtml(t.quote.slice(0, 120))}</div>
          <div class="body">${escapeHtml(t.body)}</div>
          ${repliesHtml}
        </div>`;
      })
      .join('');

    this.panel.webview.html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
  <style nonce="${nonce}">
    * { box-sizing: border-box; }
    body { margin: 0; font-family: Georgia, "Noto Serif SC", serif; background: var(--vscode-editor-background); color: var(--vscode-editor-foreground); display: grid; grid-template-columns: minmax(0, 1fr) 290px; height: 100vh; }
    .paper-pane { overflow: auto; padding: 28px 34px 80px; }
    .sheet { max-width: 760px; margin: 0 auto; line-height: 1.78; font-size: 15.5px; }
    .sheet h1, .sheet h2, .sheet h3 { font-family: system-ui, sans-serif; margin-top: 1.4em; }
    .sheet table { border-collapse: collapse; width: 100%; margin: 16px 0; font-size: 13.5px; }
    .sheet th, .sheet td { padding: 6px 10px; border-bottom: 1px solid var(--vscode-panel-border); text-align: left; }
    .sheet thead th { border-top: 2px solid currentColor; border-bottom: 1.5px solid currentColor; }
    .sheet tbody tr:last-child td { border-bottom: 2px solid currentColor; }
    .sheet code { font-family: var(--vscode-editor-font-family, monospace); font-size: 0.88em; background: rgba(128,128,128,0.14); padding: 1px 4px; border-radius: 3px; }
    .mr-math-block { font-family: "Cambria Math", Georgia, serif; font-style: italic; text-align: center; padding: 10px 14px; margin: 12px 0; background: rgba(128,128,128,0.08); border-radius: 6px; overflow-x: auto; }
    .mr-math-inline { font-family: "Cambria Math", Georgia, serif; font-style: italic; color: #1d4ed8; }
    .mr-del { color: #dc2626; text-decoration: line-through; background: rgba(220,38,38,0.08); cursor: pointer; padding: 0 2px; border-radius: 2px; }
    .mr-ins { color: #1d4ed8; text-decoration: underline; text-decoration-thickness: 1.5px; background: rgba(29,78,216,0.08); cursor: pointer; padding: 0 2px; border-radius: 2px; }
    .margin-pane { border-left: 1px solid var(--vscode-panel-border); overflow: auto; padding: 14px; font-family: var(--vscode-font-family, system-ui); background: var(--vscode-sideBar-background); }
    .margin-title { font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; opacity: 0.72; margin-bottom: 10px; }
    .card { border: 1px solid var(--vscode-panel-border); border-left: 3px solid #d97706; border-radius: 7px; padding: 9px 10px; margin-bottom: 10px; cursor: pointer; background: var(--vscode-editor-background); font-size: 12.2px; }
    .card.is-ai { border-left-color: #0891b2; }
    .card.is-resolved { opacity: 0.58; }
    .card-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 5px; gap: 6px; }
    .author { font-weight: 700; }
    .card.is-ai .author { color: #0891b2; }
    .meta { font-size: 10.5px; opacity: 0.7; }
    .quote { font-size: 11px; opacity: 0.75; border-left: 2px solid rgba(128,128,128,0.4); padding-left: 6px; margin-bottom: 5px; font-style: italic; }
    .body { line-height: 1.5; }
    .reply { margin-top: 6px; padding-top: 5px; border-top: 1px dashed var(--vscode-panel-border); font-size: 11.5px; opacity: 0.9; }
    .empty { font-size: 12px; opacity: 0.65; }
    @media (max-width: 780px) { body { grid-template-columns: 1fr; } .margin-pane { display: none; } }
  </style>
</head>
<body>
  <div class="paper-pane">
    <div class="sheet">${paperHtml}</div>
  </div>
  <aside class="margin-pane">
    <div class="margin-title">Margin Comments (${snapshot.threads.length}) · Changes (${snapshot.hunks.length})</div>
    ${cardsHtml || '<div class="empty">No comments yet. Select text in VS Code and press Alt+M to add a comment.</div>'}
  </aside>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.querySelectorAll('.card[data-line]').forEach((el) => {
      el.addEventListener('click', () => vscode.postMessage({ type: 'jump', line: Number(el.dataset.line) || 1 }));
    });
    document.querySelectorAll('[data-hunk]').forEach((el) => {
      el.addEventListener('click', (e) => {
        const line = Number(el.dataset.line) || 1;
        if (e.altKey) {
          vscode.postMessage({ type: 'acceptHunk', hunkId: el.dataset.hunk });
        } else {
          vscode.postMessage({ type: 'jump', line });
        }
      });
    });
  </script>
</body>
</html>`;
  }

  isOpenFor(absPath: string): boolean {
    return Boolean(this.panel && this.docUri && this.docUri.fsPath.toLowerCase() === absPath.toLowerCase());
  }

  dispose(): void {
    this.panel?.dispose();
    this.panel = null;
  }
}
