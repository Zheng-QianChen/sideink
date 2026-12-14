import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import type { CommentCategory, ReviewThreadV2, SideinkProtocolStore } from '../../core/src/index.js';
import { rasterizeVectorPdfFigure } from './pdf-rasterizer.js';

export interface OpenFigureAnnotatorArgs {
  docAbsPath: string;
  rawSrc: string;
  resolvedImageAbsPath: string;
  lineHint: number;
  sectionPath: string;
  defaultAuthor: string;
  page?: number;
  store: SideinkProtocolStore;
  existingThreads: ReviewThreadV2[];
  onSaved: () => void;
}

function getImageMime(ext: string): string {
  switch (ext.toLowerCase()) {
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    case '.svg':
      return 'image/svg+xml';
    default:
      return 'image/png';
  }
}

export async function openFigureAnnotatorWebview(args: OpenFigureAnnotatorArgs): Promise<void> {
  let displayAbsPath = args.resolvedImageAbsPath;
  let rasterNote = '';

  if (path.extname(displayAbsPath).toLowerCase() === '.pdf') {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage('Sideink: Trust this workspace to run local PDF figure rasterizers.');
      return;
    }
    const page = args.page || 1;
    const rast = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Sideink: Rendering vector PDF ${path.basename(displayAbsPath)} (p.${page})...` },
      () => rasterizeVectorPdfFigure(displayAbsPath, args.store, page),
    );
    if (!rast.ok || !rast.pngAbsPath) {
      void vscode.window.showWarningMessage(rast.error || 'Unable to rasterize PDF figure.');
      return;
    }
    displayAbsPath = rast.pngAbsPath;
    rasterNote = `PDF p.${page} via ${rast.toolUsed}`;
  }

  const bytes = fs.readFileSync(displayAbsPath);
  const mime = getImageMime(path.extname(displayAbsPath));
  const dataUri = `data:${mime};base64,${bytes.toString('base64')}`;
  const hashInfo = args.store.computeImageHashFast(args.resolvedImageAbsPath);

  const panel = vscode.window.createWebviewPanel(
    'sideink.figureAnnotator',
    `Sideink Annotate: ${path.basename(args.rawSrc)}`,
    vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: false },
  );

  const nonce = crypto.randomBytes(16).toString('hex');
  const existingBoxes = args.existingThreads
    .filter((t) => t.anchor.kind === 'figure')
    .map((t, idx) => ({
      num: idx + 1,
      id: t.id,
      author: t.author,
      body: t.body,
      stale: t.anchor.kind === 'figure' ? Boolean(t.anchor.stale) : false,
      anchor: t.anchor,
    }));

  panel.webview.html = buildFigureWebviewHtml({
    nonce,
    dataUri,
    rawSrc: args.rawSrc,
    rasterNote,
    sidecarDirName: args.store.sidecarDirName,
    defaultAuthor: args.defaultAuthor,
    existingBoxesJson: JSON.stringify(existingBoxes),
  });

  panel.webview.onDidReceiveMessage((msg: {
    type: string;
    shape?: 'rect' | 'point';
    x?: number;
    y?: number;
    w?: number;
    h?: number;
    naturalWidth?: number;
    naturalHeight?: number;
    body?: string;
    author?: string;
    category?: CommentCategory;
    snapshotDataUri?: string;
  }) => {
    if (msg.type === 'save' && msg.body?.trim()) {
      const shape = msg.shape === 'point' ? 'point' : 'rect';
      const x = Math.max(0, Math.min(1, Number(msg.x || 0)));
      const y = Math.max(0, Math.min(1, Number(msg.y || 0)));
      const w = shape === 'point' ? 0 : Math.max(0.01, Math.min(1 - x, Number(msg.w || 0.1)));
      const h = shape === 'point' ? 0 : Math.max(0.01, Math.min(1 - y, Number(msg.h || 0.1)));

      const thread = args.store.createThread(args.docAbsPath, {
        anchor: {
          kind: 'figure',
          src: args.rawSrc,
          shape,
          x,
          y,
          w,
          h,
          ...(args.page ? { page: args.page } : {}),
          naturalWidth: msg.naturalWidth,
          naturalHeight: msg.naturalHeight,
          imageSha256: hashInfo?.sha256,
          imageMtimeMs: hashInfo?.mtimeMs,
          imageSize: hashInfo?.size,
          stale: false,
        },
        quote: `[Fig] ${path.basename(args.rawSrc)}`,
        sectionPath: args.sectionPath,
        lineHint: args.lineHint,
        body: msg.body.trim(),
        author: (msg.author || args.defaultAuthor).trim() || 'Author',
        category: msg.category || 'revision',
      });

      if (msg.snapshotDataUri) {
        const snapRel = args.store.saveAnnotatedSnapshotPng(thread.id, msg.snapshotDataUri);
        if (snapRel) {
          args.store.updateThread(args.docAbsPath, thread.id, (cur) => ({
            ...cur,
            anchor:
              cur.anchor.kind === 'figure'
                ? { ...cur.anchor, annotatedSnapshotRelPath: snapRel }
                : cur.anchor,
          }));
        }
      }

      args.onSaved();
      void vscode.window.showInformationMessage(`Sideink: Saved figure annotation on ${path.basename(args.rawSrc)}`);
      panel.dispose();
    }
  });
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function buildFigureWebviewHtml(params: {
  nonce: string;
  dataUri: string;
  rawSrc: string;
  rasterNote: string;
  sidecarDirName: string;
  defaultAuthor: string;
  existingBoxesJson: string;
}): string {
  const { nonce, dataUri, rawSrc, rasterNote, sidecarDirName, defaultAuthor, existingBoxesJson } = params;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
  <style nonce="${nonce}">
    * { box-sizing: border-box; }
    body { margin: 0; font-family: var(--vscode-font-family, system-ui); color: var(--vscode-foreground); background: var(--vscode-editor-background); display: flex; flex-direction: column; height: 100vh; }
    header { display: flex; align-items: center; justify-content: space-between; padding: 10px 14px; border-bottom: 1px solid var(--vscode-panel-border); gap: 10px; }
    .title { font-weight: 600; font-size: 13px; }
    .sub { opacity: 0.72; font-size: 11px; margin-left: 8px; }
    .tools { display: flex; gap: 6px; }
    button { border: 1px solid var(--vscode-button-border, transparent); background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); padding: 4px 10px; border-radius: 5px; cursor: pointer; font-size: 12px; }
    button.active, button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
    main { flex: 1; display: grid; grid-template-columns: 1fr 290px; min-height: 0; }
    .stage-wrap { overflow: auto; display: flex; align-items: center; justify-content: center; padding: 18px; background: rgba(128,128,128,0.06); }
    .stage { position: relative; display: inline-block; user-select: none; cursor: crosshair; line-height: 0; }
    .stage img { max-width: 100%; max-height: 76vh; display: block; border-radius: 4px; box-shadow: 0 4px 20px rgba(0,0,0,0.2); }
    .box { position: absolute; border: 2px solid #e11d48; background: rgba(225,29,72,0.12); pointer-events: none; }
    .box.existing { border-color: #0891b2; background: rgba(8,145,178,0.10); }
    .box.stale { border-style: dashed; border-color: #d97706; }
    .pin { position: absolute; width: 14px; height: 14px; margin: -7px 0 0 -7px; border-radius: 50%; border: 2px solid #fff; background: #e11d48; box-shadow: 0 2px 6px rgba(0,0,0,0.35); pointer-events: none; }
    .badge { position: absolute; top: -11px; left: -2px; background: #0891b2; color: #fff; font-size: 10px; font-weight: 700; padding: 1px 5px; border-radius: 99px; line-height: 1.2; }
    aside { border-left: 1px solid var(--vscode-panel-border); padding: 14px; display: flex; flex-direction: column; gap: 10px; overflow: auto; }
    label { font-size: 11.5px; opacity: 0.85; display: block; margin-bottom: 4px; }
    input, select, textarea { width: 100%; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, #555); border-radius: 5px; padding: 6px 8px; font-family: inherit; font-size: 12.5px; }
    textarea { min-height: 100px; resize: vertical; }
    .hint { font-size: 11px; opacity: 0.7; line-height: 1.5; }
    .existing-list { margin-top: 8px; border-top: 1px solid var(--vscode-panel-border); padding-top: 8px; display: flex; flex-direction: column; gap: 6px; }
    .existing-item { font-size: 11.5px; padding: 6px 8px; border-radius: 5px; background: rgba(128,128,128,0.1); }
  </style>
</head>
<body>
  <header>
    <div>
      <span class="title">${escapeHtml(rawSrc)}</span>
      ${rasterNote ? `<span class="sub">(${escapeHtml(rasterNote)})</span>` : ''}
    </div>
    <div class="tools">
      <button id="btnRect" class="active">Box Select</button>
      <button id="btnPoint">Pin Point</button>
    </div>
  </header>
  <main>
    <div class="stage-wrap">
      <div class="stage" id="stage">
        <img id="figImg" src="${dataUri}" draggable="false" />
        <div id="existingLayer"></div>
        <div id="draftOverlay"></div>
      </div>
    </div>
    <aside>
      <div class="hint">Drag a rectangle (or click to drop a pin) on the figure. A boxed PNG snapshot is saved cleanly into <code>${escapeHtml(sidecarDirName)}/local/annotated/</code> without altering your original figure.</div>
      <div>
        <label>Reviewer</label>
        <input id="authorInput" value="${escapeHtml(defaultAuthor)}" />
      </div>
      <div>
        <label>Category</label>
        <select id="catInput">
          <option value="revision">Revision</option>
          <option value="polish">Polish</option>
          <option value="question">Question</option>
          <option value="citation">Citation</option>
          <option value="praise">Keep</option>
        </select>
      </div>
      <div>
        <label>Figure Comment</label>
        <textarea id="bodyInput" placeholder="Describe the visual fix needed in the boxed region (Ctrl+Enter to save)..."></textarea>
      </div>
      <div id="coordLabel" class="hint">No region selected yet.</div>
      <button id="saveBtn" class="primary">Save Figure Annotation</button>
      <div class="existing-list" id="existingList"></div>
    </aside>
  </main>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const img = document.getElementById('figImg');
    const stage = document.getElementById('stage');
    const draftOverlay = document.getElementById('draftOverlay');
    const existingLayer = document.getElementById('existingLayer');
    const existingList = document.getElementById('existingList');
    const coordLabel = document.getElementById('coordLabel');
    const existingBoxes = ${existingBoxesJson};

    let tool = 'rect';
    let dragging = false;
    let startPt = null;
    let draft = null;

    document.getElementById('btnRect').onclick = () => {
      tool = 'rect';
      document.getElementById('btnRect').classList.add('active');
      document.getElementById('btnPoint').classList.remove('active');
    };
    document.getElementById('btnPoint').onclick = () => {
      tool = 'point';
      document.getElementById('btnPoint').classList.add('active');
      document.getElementById('btnRect').classList.remove('active');
    };

    for (const item of existingBoxes) {
      const a = item.anchor;
      const el = document.createElement('div');
      if (a.shape === 'point') {
        el.className = 'pin';
        el.style.left = (a.x * 100) + '%';
        el.style.top = (a.y * 100) + '%';
        el.style.background = item.stale ? '#d97706' : '#0891b2';
      } else {
        el.className = 'box existing' + (item.stale ? ' stale' : '');
        el.style.left = (a.x * 100) + '%';
        el.style.top = (a.y * 100) + '%';
        el.style.width = (a.w * 100) + '%';
        el.style.height = (a.h * 100) + '%';
        const b = document.createElement('span');
        b.className = 'badge';
        b.textContent = '#' + item.num + (item.stale ? ' stale' : '');
        el.appendChild(b);
      }
      existingLayer.appendChild(el);
      const row = document.createElement('div');
      row.className = 'existing-item';
      row.textContent = '#' + item.num + ' ' + item.author + ': ' + item.body + (item.stale ? ' [figure updated]' : '');
      existingList.appendChild(row);
    }

    function toNorm(e) {
      const rect = img.getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
        y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
      };
    }

    function renderDraft() {
      draftOverlay.textContent = '';
      if (!draft) return;
      const el = document.createElement('div');
      if (draft.shape === 'point') {
        el.className = 'pin';
        el.style.left = (draft.x * 100) + '%';
        el.style.top = (draft.y * 100) + '%';
        coordLabel.textContent = 'Pin at (' + Math.round(draft.x * 100) + '%, ' + Math.round(draft.y * 100) + '%)';
      } else {
        el.className = 'box';
        el.style.left = (draft.x * 100) + '%';
        el.style.top = (draft.y * 100) + '%';
        el.style.width = (draft.w * 100) + '%';
        el.style.height = (draft.h * 100) + '%';
        coordLabel.textContent = 'Box (' + Math.round(draft.x * 100) + '%, ' + Math.round(draft.y * 100) + '%, ' + Math.round(draft.w * 100) + '% x ' + Math.round(draft.h * 100) + '%)';
      }
      draftOverlay.appendChild(el);
    }

    stage.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      const p = toNorm(e);
      if (tool === 'point') {
        draft = { shape: 'point', x: p.x, y: p.y, w: 0, h: 0 };
        renderDraft();
        return;
      }
      dragging = true;
      startPt = p;
      draft = { shape: 'rect', x: p.x, y: p.y, w: 0.01, h: 0.01 };
      renderDraft();
    });

    window.addEventListener('mousemove', (e) => {
      if (!dragging || !startPt) return;
      const p = toNorm(e);
      draft = {
        shape: 'rect',
        x: Math.min(startPt.x, p.x),
        y: Math.min(startPt.y, p.y),
        w: Math.max(0.01, Math.abs(p.x - startPt.x)),
        h: Math.max(0.01, Math.abs(p.y - startPt.y)),
      };
      renderDraft();
    });

    window.addEventListener('mouseup', () => { dragging = false; });

    function buildSnapshotPng() {
      if (!draft || !img.naturalWidth || !img.naturalHeight) return undefined;
      const scale = Math.min(1, 1400 / Math.max(img.naturalWidth, img.naturalHeight));
      const cw = Math.max(1, Math.round(img.naturalWidth * scale));
      const ch = Math.max(1, Math.round(img.naturalHeight * scale));
      const canvas = document.createElement('canvas');
      canvas.width = cw;
      canvas.height = ch;
      const ctx = canvas.getContext('2d');
      if (!ctx) return undefined;
      ctx.drawImage(img, 0, 0, cw, ch);
      ctx.strokeStyle = '#e11d48';
      ctx.lineWidth = Math.max(3, Math.round(Math.min(cw, ch) * 0.006));
      if (draft.shape === 'point') {
        ctx.beginPath();
        ctx.arc(draft.x * cw, draft.y * ch, 12, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(225,29,72,0.35)';
        ctx.fill();
        ctx.stroke();
      } else {
        ctx.fillStyle = 'rgba(225,29,72,0.12)';
        ctx.fillRect(draft.x * cw, draft.y * ch, draft.w * cw, draft.h * ch);
        ctx.strokeRect(draft.x * cw, draft.y * ch, draft.w * cw, draft.h * ch);
      }
      return canvas.toDataURL('image/png');
    }

    function submit() {
      const body = document.getElementById('bodyInput').value.trim();
      if (!draft || !body) {
        coordLabel.textContent = !draft ? 'Please draw a box or drop a pin first.' : 'Please enter a comment.';
        return;
      }
      vscode.postMessage({
        type: 'save',
        ...draft,
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        body,
        author: document.getElementById('authorInput').value.trim(),
        category: document.getElementById('catInput').value,
        snapshotDataUri: buildSnapshotPng(),
      });
    }

    document.getElementById('saveBtn').onclick = submit;
    document.getElementById('bodyInput').addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') submit();
    });
  </script>
</body>
</html>`;
}
