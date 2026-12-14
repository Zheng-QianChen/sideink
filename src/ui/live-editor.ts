import {
  Compartment,
  EditorState,
  Range,
  StateEffect,
  StateField,
  Transaction,
  type Extension,
} from '@codemirror/state';
import {
  Decoration,
  EditorView,
  GutterMarker,
  WidgetType,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  lineNumberWidgetMarker,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import type { MarkdownConfig } from '@lezer/markdown';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import katex from 'katex';
import { computeRevisions, type RevisionHunk } from '../shared/diff-engine.js';
import {
  FIG_ANNOTATE_SVG,
  FIG_REFRESH_SVG,
  FIG_SOURCE_SVG,
  buildTrackChangesMarkdown,
  imageRefsMatch,
  renderAcademicMarkdown,
  type BibEntryUI,
  type ImageAnchorUI,
  type ReviewCommentUI,
  type TocHeading,
} from './markdown-renderer.js';
import {
  AI_DEFAULT_COLOR,
  buildAuthorColorMap,
  normalizeAuthorName,
  resolveCommentColorKey,
  type CommentColorMode,
  type ReviewerColorKey,
} from './reviewer-colors.js';

export interface LiveTocHeading extends TocHeading {
  pos: number;
}

let activeEditorLang: 'zh-CN' | 'en' = 'zh-CN';

export function setLiveEditorLanguage(lang: 'zh-CN' | 'en'): void {
  activeEditorLang = lang;
}

function lt(zh: string, en: string): string {
  return activeEditorLang === 'en' ? en : zh;
}

export type ImageLoaderFn = (
  rawSrc: string,
  options?: { force?: boolean },
) => Promise<{ ok: boolean; dataUri?: string; reason?: string; mtimeMs?: number; incomplete?: boolean }>;

export interface LiveOverlayConfig {
  livePreview: boolean;
  showLineNumbers: boolean;
  trackChanges: boolean;
  viewMode: 'all' | 'final' | 'original';
  baselineContent: string;
  hadPriorRevisions: boolean;
  revisions: RevisionHunk[];
  comments: ReviewCommentUI[];
  showResolved: boolean;
  commentColorMode: CommentColorMode;
  reviewerColors: Record<string, string>;
  aiReviewerColor: ReviewerColorKey;
  authorFilter: string | null;
  activeCommentId: string | null;
  activeRevId: string | null;
  bibliography: Record<string, BibEntryUI>;
  images: Record<string, string>;
  imageVersions: Record<string, string>;
  loadImage?: ImageLoaderFn;
  onRefreshImage?: (rawSrc: string) => void;
  onAnnotateImage?: (rawSrc: string, focusCommentId?: string) => void;
  onFigureCommentClick?: (commentId: string) => void;
  onMediaLayoutChange?: () => void;
  readOnly: boolean;
}

export interface LiveSelectionInfo {
  from: number;
  to: number;
  quote: string;
  prefix: string;
  suffix: string;
  headingContext: string;
  lineHint: number;
  rect: DOMRect;
}

export interface ResolvedCommentAnchor {
  kind: 'exact' | 'deleted';
  from: number;
  to: number;
}

export interface LiveEditorCallbacks {
  onDocChange: (newContent: string, revisions: RevisionHunk[], isComposing: boolean) => void;
  onCompositionEnd: (newContent: string, revisions: RevisionHunk[]) => void;
  onSelectionChange: (sel: LiveSelectionInfo | null) => void;
  onSaveShortcut: () => void;
  onCommentShortcut: () => void;
  onFindShortcut?: (withReplace: boolean) => void;
  onToggleTocShortcut?: () => void;
  onZoomShortcut?: (delta: 'in' | 'out' | 'reset') => void;
  onTocChange: (toc: LiveTocHeading[]) => void;
  onAnchoredCommentsChange: (
    anchoredIds: Set<string>,
    deletedPinIds: Set<string>,
    anchorMap: Map<string, ResolvedCommentAnchor>,
  ) => void;
  onActiveMathChange: (math: { expr: string; displayMode: boolean } | null) => void;
  onCursorLineChange?: (line: number, totalLines: number) => void;
  onCommentClick: (commentId: string) => void;
  onRevisionClick: (revId: string, rect: DOMRect) => void;
}

const setOverlayEffect = StateEffect.define<LiveOverlayConfig>();
const setComposingEffect = StateEffect.define<boolean>();
const setSearchEffect = StateEffect.define<{ matches: Array<{ from: number; to: number }>; activeIndex: number }>();

const defaultOverlay: LiveOverlayConfig = {
  livePreview: true,
  showLineNumbers: true,
  trackChanges: true,
  viewMode: 'all',
  baselineContent: '',
  hadPriorRevisions: false,
  revisions: [],
  comments: [],
  showResolved: false,
  commentColorMode: 'author',
  reviewerColors: {},
  aiReviewerColor: AI_DEFAULT_COLOR,
  authorFilter: null,
  activeCommentId: null,
  activeRevId: null,
  bibliography: {},
  images: {},
  imageVersions: {},
  readOnly: false,
};

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderInlineKatexSafe(expr: string, displayMode = false): string {
  try {
    return katex.renderToString(expr.trim(), {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
      trust: false,
    });
  } catch {
    return `<code class="mdr-math-err">${escapeHtml(expr)}</code>`;
  }
}

function renderDeletedSnippetHtml(raw: string, bibliography: Record<string, BibEntryUI>): string {
  const parts: string[] = [];
  const tokenRe = /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|(?<!\\)\$(?!\s)[^\n$]+?(?<!\s)\$(?!\d)|\\\([^\n]+?\\\)|\[(?:@[A-Za-z0-9_.:-]+(?:\s*;\s*)?)+\])/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(raw)) !== null) {
    if (m.index > last) parts.push(escapeHtml(raw.slice(last, m.index)));
    const tok = m[0];
    if (tok.startsWith('$$') && tok.endsWith('$$')) {
      parts.push(`<span class="mdr-math-inline">${renderInlineKatexSafe(tok.slice(2, -2), false)}</span>`);
    } else if (tok.startsWith('\\[') && tok.endsWith('\\]')) {
      parts.push(`<span class="mdr-math-inline">${renderInlineKatexSafe(tok.slice(2, -2), false)}</span>`);
    } else if (tok.startsWith('$') && tok.endsWith('$')) {
      const inner = tok.slice(1, -1);
      if (/^\d+(?:[.,]\d+)?$/.test(inner.trim())) {
        parts.push(escapeHtml(tok));
      } else {
        parts.push(`<span class="mdr-math-inline">${renderInlineKatexSafe(inner, false)}</span>`);
      }
    } else if (tok.startsWith('\\(') && tok.endsWith('\\)')) {
      parts.push(`<span class="mdr-math-inline">${renderInlineKatexSafe(tok.slice(2, -2), false)}</span>`);
    } else if (tok.startsWith('[@')) {
      const keys = tok
        .slice(1, -1)
        .split(';')
        .map((k) => k.trim().replace(/^@/, ''))
        .filter(Boolean);
      const label = keys
        .map((k) => {
          const e = bibliography[k];
          return e ? `${e.shortAuthor}${e.year ? ', ' + e.year : ''}` : k;
        })
        .join('; ');
      parts.push(`(${escapeHtml(label)})`);
    } else {
      parts.push(escapeHtml(tok));
    }
    last = m.index + tok.length;
  }
  if (last < raw.length) parts.push(escapeHtml(raw.slice(last)));
  return parts.join('').replace(/\n/g, ' ↵ ');
}

function jumpCursorToWidgetDOM(view: EditorView, el: HTMLElement) {
  try {
    const rawPos = view.posAtDOM(el);
    const pos = Math.max(0, Math.min(rawPos, view.state.doc.length));
    view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
    view.focus();
  } catch {
    view.focus();
  }
}

// Lightweight table HTML cache keyed on markdown + bib keys + image version fingerprints
const tableHtmlCache = new Map<string, string>();
function renderTableCached(
  md: string,
  bibliography: Record<string, BibEntryUI>,
  images: Record<string, string>,
  imageVersions: Record<string, string>,
): string {
  const bibSig = Object.keys(bibliography).join(',');
  const imgSig = Object.keys(images)
    .map((k) => `${k}@${imageVersions[k] || '0'}`)
    .join(',');
  const key = `${md}||${bibSig}||${imgSig}`;
  const hit = tableHtmlCache.get(key);
  if (hit !== undefined) return hit;
  const { html } = renderAcademicMarkdown(md, bibliography, images);
  if (tableHtmlCache.size > 60) tableHtmlCache.clear();
  tableHtmlCache.set(key, html);
  return html;
}

// ==================== CodeMirror 6 Widgets (ZERO stale fromPos, proper ignoreEvent!) ====================

class DeletedTextWidget extends WidgetType {
  constructor(
    readonly revId: string,
    readonly text: string,
    readonly active: boolean,
    readonly bibliography: Record<string, BibEntryUI>,
  ) {
    super();
  }
  eq(other: DeletedTextWidget): boolean {
    return (
      other.revId === this.revId &&
      other.text === this.text &&
      other.active === this.active &&
      other.bibliography === this.bibliography
    );
  }
  toDOM(): HTMLElement {
    const del = document.createElement('del');
    del.className = `tc-del cm-tc-del-widget${this.active ? ' is-active' : ''}`;
    del.dataset.revId = this.revId;
    del.title = lt('Word 修订删除项（点击接受或拒绝）', 'Deleted text (click to accept or reject)');
    del.innerHTML = renderDeletedSnippetHtml(this.text, this.bibliography);
    return del;
  }
  ignoreEvent(): boolean {
    return true; // Click handled reliably by outer view.dom delegated listener without moving CM6 cursor!
  }
}

class InlineMathWidget extends WidgetType {
  constructor(
    readonly expr: string,
    readonly insertedRevId: string | null,
    readonly isActiveRev: boolean,
    readonly commentClass: string | null,
    readonly commentId: string | null,
  ) {
    super();
  }
  eq(other: InlineMathWidget): boolean {
    return (
      other.expr === this.expr &&
      other.insertedRevId === this.insertedRevId &&
      other.isActiveRev === this.isActiveRev &&
      other.commentClass === this.commentClass &&
      other.commentId === this.commentId
    );
  }
  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className =
      'cm-live-math-inline mdr-math-inline' +
      (this.insertedRevId ? ' tc-ins' : '') +
      (this.isActiveRev ? ' is-active' : '') +
      (this.commentClass ? ` ${this.commentClass}` : '');
    if (this.insertedRevId) span.dataset.revId = this.insertedRevId;
    if (this.commentId) span.dataset.commentId = this.commentId;
    span.title = lt('点击展开编辑 LaTeX 公式', 'Click to edit LaTeX math');
    span.innerHTML = renderInlineKatexSafe(this.expr, false);
    return span;
  }
  ignoreEvent(): boolean {
    return false; // Let CM6 place cursor inside formula on click to unfold it!
  }
}

class DisplayMathWidget extends WidgetType {
  constructor(
    readonly expr: string,
    readonly oldExpr: string | null,
    readonly revId: string | null,
    readonly activeRev: boolean,
  ) {
    super();
  }
  eq(other: DisplayMathWidget): boolean {
    return (
      other.expr === this.expr &&
      other.oldExpr === this.oldExpr &&
      other.revId === this.revId &&
      other.activeRev === this.activeRev
    );
  }
  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = `cm-live-block cm-live-math-block${this.revId ? ' mdr-has-revision' : ''}`;
    if (this.oldExpr && this.revId) {
      const delDiv = document.createElement('div');
      delDiv.className = `tc-del cm-math-rev-del${this.activeRev ? ' is-active' : ''}`;
      delDiv.dataset.revId = this.revId;
      delDiv.innerHTML = renderInlineKatexSafe(this.oldExpr, true);
      wrap.appendChild(delDiv);
    }
    const curDiv = document.createElement('div');
    curDiv.className = `mdr-math-display${this.revId ? ' tc-ins' : ''}${this.activeRev ? ' is-active' : ''}`;
    if (this.revId) curDiv.dataset.revId = this.revId;
    curDiv.title = lt('点击展开编辑公式源码（Alt+点击处理修订）', 'Click to edit equation source (Alt+Click to review change)');
    curDiv.innerHTML = renderInlineKatexSafe(this.expr, true);
    wrap.appendChild(curDiv);

    wrap.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;
      if (target.closest('.tc-del') || (e.altKey && target.closest('.tc-ins'))) return;
      jumpCursorToWidgetDOM(view, wrap);
    });
    return wrap;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

class CiteWidget extends WidgetType {
  constructor(
    readonly rawInner: string,
    readonly bibliography: Record<string, BibEntryUI>,
    readonly insertedRevId: string | null,
  ) {
    super();
  }
  eq(other: CiteWidget): boolean {
    return (
      other.rawInner === this.rawInner &&
      other.insertedRevId === this.insertedRevId &&
      other.bibliography === this.bibliography
    );
  }
  toDOM(): HTMLElement {
    const keys = this.rawInner
      .split(';')
      .map((s) => s.trim().replace(/^@/, ''))
      .filter(Boolean);
    const wrap = document.createElement('span');
    wrap.className = `mdr-cite-group cm-live-cite${this.insertedRevId ? ' tc-ins' : ''}`;
    if (this.insertedRevId) wrap.dataset.revId = this.insertedRevId;
    const html = keys
      .map((k) => {
        const e = this.bibliography[k];
        if (e) {
          const label = `${e.shortAuthor}${e.year ? ', ' + e.year : ''}`;
          const tip = [e.author, e.title, e.venue, e.year].filter(Boolean).join(' · ');
          return `<span class="mdr-cite" title="${escapeHtml(tip)}">${escapeHtml(label)}</span>`;
        }
        return `<span class="mdr-cite mdr-cite-raw" title="@${escapeHtml(k)}">${escapeHtml(k)}</span>`;
      })
      .join('; ');
    wrap.innerHTML = `(${html})`;
    return wrap;
  }
  ignoreEvent(): boolean {
    return false; // Clicking places cursor to edit [@key]
  }
}

class FootnoteWidget extends WidgetType {
  constructor(readonly id: string) {
    super();
  }
  eq(other: FootnoteWidget): boolean {
    return other.id === this.id;
  }
  toDOM(): HTMLElement {
    const sup = document.createElement('sup');
    sup.className = 'mdr-fn-ref cm-live-fn';
    sup.textContent = `[${this.id}]`;
    return sup;
  }
  ignoreEvent(): boolean {
    return false;
  }
}

class BulletWidget extends WidgetType {
  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cm-live-bullet';
    span.textContent = '• ';
    return span;
  }
  ignoreEvent(): boolean {
    return false;
  }
}

class HrWidget extends WidgetType {
  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cm-live-block cm-live-hr-wrap';
    const hr = document.createElement('hr');
    hr.className = 'cm-live-hr';
    wrap.appendChild(hr);
    wrap.addEventListener('click', () => jumpCursorToWidgetDOM(view, wrap));
    return wrap;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

class FrontmatterWidget extends WidgetType {
  constructor(readonly rawYaml: string) {
    super();
  }
  eq(other: FrontmatterWidget): boolean {
    return other.rawYaml === this.rawYaml;
  }
  toDOM(view: EditorView): HTMLElement {
    const fm: Record<string, string> = {};
    let currentKey = '';
    for (const line of this.rawYaml.split('\n')) {
      const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
      if (kv) {
        currentKey = kv[1].trim().toLowerCase();
        let val = kv[2].trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        fm[currentKey] = val;
      } else if (currentKey && /^\s+/.test(line)) {
        fm[currentKey] = (fm[currentKey] ? fm[currentKey] + ' ' : '') + line.trim().replace(/^-\s*/, '');
      }
    }

    const wrap = document.createElement('div');
    wrap.className = 'cm-live-block cm-live-frontmatter-wrap';
    wrap.title = lt('点击展开编辑 YAML 论文头信息', 'Click to edit YAML frontmatter');
    const header = document.createElement('header');
    header.className = 'paper-header cm-live-frontmatter';
    header.innerHTML = `
      ${fm.title ? `<h1 class="paper-title">${escapeHtml(fm.title)}</h1>` : `<div class="paper-meta">${lt('YAML Frontmatter（点击展开编辑）', 'YAML Frontmatter (click to edit)')}</div>`}
      ${fm.author || fm.date ? `<div class="paper-meta">${escapeHtml([fm.author, fm.date].filter(Boolean).join(' · '))}</div>` : ''}
      ${fm.abstract ? `<div class="paper-abstract"><strong>Abstract.</strong> ${escapeHtml(fm.abstract)}</div>` : ''}
      ${fm.keywords ? `<div class="paper-keywords"><strong>Keywords:</strong> ${escapeHtml(fm.keywords)}</div>` : ''}
    `;
    wrap.appendChild(header);
    wrap.addEventListener('click', () => jumpCursorToWidgetDOM(view, wrap));
    return wrap;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

class TableWidget extends WidgetType {
  constructor(
    readonly renderedHtml: string,
    readonly hasRevision: boolean,
    readonly loadImage?: ImageLoaderFn,
  ) {
    super();
  }
  eq(other: TableWidget): boolean {
    return other.renderedHtml === this.renderedHtml && other.hasRevision === this.hasRevision;
  }
  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = `cm-live-block cm-live-table paper-body${this.hasRevision ? ' mdr-has-revision' : ''}`;
    wrap.innerHTML = `<button type="button" class="cm-table-edit-btn" title="${lt('展开编辑表格 Markdown 源码', 'Edit Markdown table source')}">✎ ${lt('编辑表格', 'Edit Table')}</button>${this.renderedHtml}`;
    if (this.loadImage) {
      const imgs = Array.from(wrap.querySelectorAll<HTMLImageElement>('img[data-pending-src]'));
      for (const img of imgs) {
        const rawSrc = img.dataset.pendingSrc;
        if (!rawSrc) continue;
        this.loadImage(rawSrc)
          .then((res) => {
            if (!img.isConnected) return;
            const fig = img.closest('.mdr-figure');
            const ph = fig?.querySelector('.mdr-figure-placeholder');
            if (res.ok && res.dataUri) {
              img.src = res.dataUri;
              img.removeAttribute('data-pending-src');
              ph?.remove();
              fig?.classList.remove('mdr-figure-loading');
              img.addEventListener('load', () => view.requestMeasure(), { once: true });
              view.requestMeasure();
            } else if (ph) {
              ph.classList.add('mdr-figure-error');
              ph.textContent = `🖼 ${res.reason || lt(`图片未找到：${rawSrc}`, `Image not found: ${rawSrc}`)}`;
              view.requestMeasure();
            }
          })
          .catch(() => {});
      }
    }
    wrap.addEventListener('click', (e) => {
      const t = e.target as HTMLElement;
      if (t.closest('.cm-table-edit-btn')) {
        e.stopPropagation();
        jumpCursorToWidgetDOM(view, wrap);
        return;
      }
      // Only clicking red deleted text or Alt+Click on inserted text triggers revision popover; normal click opens table for editing!
      if (t.closest('.tc-del') || (e.altKey && t.closest('.tc-ins'))) return;
      jumpCursorToWidgetDOM(view, wrap);
    });
    return wrap;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

interface ImageOverlayEntry {
  id: string;
  index: number;
  anchor: ImageAnchorUI;
  colorKey: ReviewerColorKey;
  isActive: boolean;
  isResolved: boolean;
  author: string;
  body: string;
}

class ImageWidget extends WidgetType {
  constructor(
    readonly alt: string,
    readonly dataSrc: string | null,
    readonly rawSrc: string,
    readonly imageVersion: string,
    readonly widthHint: string | null,
    readonly annotations: ImageOverlayEntry[],
    readonly loadImage?: ImageLoaderFn,
    readonly onRefreshImage?: (rawSrc: string) => void,
    readonly onAnnotateImage?: (rawSrc: string, focusCommentId?: string) => void,
    readonly onCommentClick?: (commentId: string) => void,
    readonly onMediaLayoutChange?: () => void,
  ) {
    super();
  }
  private getAnnotSig(): string {
    return this.annotations
      .map((a) => `${a.id}:${a.index}:${a.colorKey}:${a.isActive ? 1 : 0}:${a.isResolved ? 1 : 0}:${a.anchor.x}:${a.anchor.y}:${a.anchor.w}:${a.anchor.h}`)
      .join('|');
  }
  eq(other: ImageWidget): boolean {
    return (
      other.alt === this.alt &&
      other.dataSrc === this.dataSrc &&
      other.rawSrc === this.rawSrc &&
      other.imageVersion === this.imageVersion &&
      other.widthHint === this.widthHint &&
      other.getAnnotSig() === this.getAnnotSig()
    );
  }
  private applyImgSizing(img: HTMLImageElement, view: EditorView) {
    const notifyLayout = () => {
      view.requestMeasure();
      this.onMediaLayoutChange?.();
    };
    if (this.widthHint) {
      const px = this.widthHint.match(/^(\d+(?:\.\d+)?)(?:px)?$/i);
      if (px) {
        img.style.setProperty('--img-natural-w', `${px[1]}px`);
        img.classList.add('has-natural-w');
        img.addEventListener('load', notifyLayout, { once: true });
        return;
      }
      if (/^\d+(?:\.\d+)?%$/.test(this.widthHint)) {
        img.style.width = this.widthHint;
        img.addEventListener('load', notifyLayout, { once: true });
        return;
      }
    }
    const setNatural = () => {
      if (img.naturalWidth > 0) {
        img.style.setProperty('--img-natural-w', `${Math.min(img.naturalWidth, 680)}px`);
        img.classList.add('has-natural-w');
      }
      notifyLayout();
    };
    if (img.complete && img.naturalWidth > 0) setNatural();
    else img.addEventListener('load', setNatural, { once: true });
  }
  private mountOverlays(stage: HTMLElement) {
    const overlayHost = document.createElement('div');
    overlayHost.className = 'mdr-fig-overlays';
    for (const item of this.annotations) {
      const a = item.anchor;
      const el = document.createElement('div');
      if (a.kind === 'point' || (a.w <= 0.001 && a.h <= 0.001)) {
        el.className = `mdr-fig-point mdr-fig-rc-${item.colorKey}${item.isActive ? ' is-active' : ''}${item.isResolved ? ' is-resolved' : ''}`;
        el.style.left = `${(a.x * 100).toFixed(2)}%`;
        el.style.top = `${(a.y * 100).toFixed(2)}%`;
        el.innerHTML = `<span class="mdr-fig-badge">${item.index}</span>`;
      } else {
        el.className = `mdr-fig-box mdr-fig-rc-${item.colorKey}${item.isActive ? ' is-active' : ''}${item.isResolved ? ' is-resolved' : ''}`;
        el.style.left = `${(a.x * 100).toFixed(2)}%`;
        el.style.top = `${(a.y * 100).toFixed(2)}%`;
        el.style.width = `${(a.w * 100).toFixed(2)}%`;
        el.style.height = `${(a.h * 100).toFixed(2)}%`;
        el.innerHTML = `<span class="mdr-fig-badge">${item.index}</span>`;
      }
      el.dataset.commentId = item.id;
      el.dataset.figSrc = a.src;
      el.title = `${item.author}: ${item.body.slice(0, 120)}`;
      el.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (e.ctrlKey || e.metaKey) {
          this.onAnnotateImage?.(this.rawSrc, item.id);
        } else {
          this.onCommentClick?.(item.id);
        }
      });
      el.addEventListener('dblclick', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.onAnnotateImage?.(this.rawSrc, item.id);
      });
      overlayHost.appendChild(el);
    }
    stage.appendChild(overlayHost);
  }
  private mountActionBar(stage: HTMLElement, view: EditorView, fig: HTMLElement) {
    const bar = document.createElement('div');
    bar.className = 'mdr-fig-actions';

    const refBtn = document.createElement('button');
    refBtn.type = 'button';
    refBtn.className = 'mdr-fig-btn';
    refBtn.dataset.figRefresh = this.rawSrc;
    refBtn.title = lt('重新从磁盘加载此图（AI 改图后刷新）', 'Reload figure from disk (refresh after AI edits)');
    refBtn.innerHTML = FIG_REFRESH_SVG;
    refBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      refBtn.classList.add('is-spinning');
      this.onRefreshImage?.(this.rawSrc);
      window.setTimeout(() => refBtn.classList.remove('is-spinning'), 700);
    });

    const annBtn = document.createElement('button');
    annBtn.type = 'button';
    annBtn.className = 'mdr-fig-btn';
    annBtn.dataset.figAnnotate = this.rawSrc;
    annBtn.title = lt('框选标注图片 (Ctrl/⌘ + 左键)', 'Annotate figure region (Ctrl/⌘ + Click)');
    annBtn.innerHTML = `${FIG_ANNOTATE_SVG}<span>${lt('标注', 'Annotate')}</span>`;
    annBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.onAnnotateImage?.(this.rawSrc);
    });

    const srcBtn = document.createElement('button');
    srcBtn.type = 'button';
    srcBtn.className = 'mdr-fig-btn';
    srcBtn.dataset.figSource = this.rawSrc;
    srcBtn.title = lt('展开编辑图片 Markdown 源码', 'Edit Markdown image source');
    srcBtn.innerHTML = FIG_SOURCE_SVG;
    srcBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      jumpCursorToWidgetDOM(view, fig);
    });

    bar.appendChild(refBtn);
    bar.appendChild(annBtn);
    bar.appendChild(srcBtn);
    stage.appendChild(bar);
  }
  toDOM(view: EditorView): HTMLElement {
    const fig = document.createElement('figure');
    fig.className = 'mdr-figure cm-live-block cm-live-image';
    fig.dataset.figSrc = this.rawSrc;
    fig.title = lt('点击展开源码 · Ctrl/⌘+点击打开图片框选标注', 'Click to edit source · Ctrl/⌘+Click to annotate figure');

    const renderImg = (src: string) => {
      fig.innerHTML = '';
      const stage = document.createElement('div');
      stage.className = 'mdr-fig-stage';
      stage.dataset.figSrc = this.rawSrc;
      const img = document.createElement('img');
      img.src = src;
      img.dataset.rawSrc = this.rawSrc;
      img.alt = this.alt;
      this.applyImgSizing(img, view);
      stage.appendChild(img);
      this.mountOverlays(stage);
      this.mountActionBar(stage, view, fig);
      fig.appendChild(stage);
      if (this.alt) {
        const cap = document.createElement('figcaption');
        cap.textContent = this.alt;
        fig.appendChild(cap);
      }
    };

    if (this.dataSrc) {
      renderImg(this.dataSrc);
    } else if (this.loadImage) {
      fig.innerHTML = `<div class="mdr-figure-placeholder">⏳ ${lt('正在加载图片：', 'Loading figure: ')}${escapeHtml(this.alt || this.rawSrc)}</div>${this.alt ? `<figcaption>${escapeHtml(this.alt)}</figcaption>` : ''}`;
      this.loadImage(this.rawSrc)
        .then((res) => {
          if (!fig.isConnected) return;
          if (res.ok && res.dataUri) {
            renderImg(res.dataUri);
            view.requestMeasure();
            this.onMediaLayoutChange?.();
          } else {
            const errBox = document.createElement('div');
            errBox.className = 'mdr-figure-placeholder mdr-figure-error';
            errBox.textContent = `🖼 ${res.reason || lt(`图片未找到：${this.rawSrc}`, `Image not found: ${this.rawSrc}`)}`;
            const retryBtn = document.createElement('button');
            retryBtn.type = 'button';
            retryBtn.className = 'mdr-fig-retry-btn';
            retryBtn.textContent = lt('↻ 重试', '↻ Retry');
            retryBtn.addEventListener('click', (e) => {
              e.preventDefault();
              e.stopPropagation();
              this.onRefreshImage?.(this.rawSrc);
            });
            errBox.appendChild(retryBtn);
            fig.innerHTML = '';
            fig.appendChild(errBox);
            if (this.alt) {
              const cap = document.createElement('figcaption');
              cap.textContent = this.alt;
              fig.appendChild(cap);
            }
            view.requestMeasure();
            this.onMediaLayoutChange?.();
          }
        })
        .catch(() => {
          if (!fig.isConnected) return;
          fig.innerHTML = `<div class="mdr-figure-placeholder mdr-figure-error">🖼 ${lt('图片加载失败：', 'Failed to load figure: ')}${escapeHtml(this.rawSrc)}</div>`;
          view.requestMeasure();
        });
    } else {
      fig.innerHTML = `<div class="mdr-figure-placeholder">🖼 ${lt('图片：', 'Figure: ')}${escapeHtml(this.alt || this.rawSrc)}</div>`;
    }

    fig.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;
      if (target.closest('.mdr-fig-actions') || target.closest('.mdr-fig-box') || target.closest('.mdr-fig-point')) {
        return;
      }
      // Power-user shortcut: Ctrl+Click (Windows/Linux) or Cmd+Click (macOS) directly opens Figure Annotation Lightbox!
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        e.stopPropagation();
        this.onAnnotateImage?.(this.rawSrc);
        return;
      }
      jumpCursorToWidgetDOM(view, fig);
    });
    return fig;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

// ==================== Comment Anchor Matching ====================

function findCommentRangeInMarkdown(
  docText: string,
  comment: ReviewCommentUI,
): { from: number; to: number } | null {
  const q = (comment.quote || '').trim();
  if (!q) return null;

  const positions: number[] = [];
  let searchFrom = 0;
  while (searchFrom < docText.length) {
    const idx = docText.indexOf(q, searchFrom);
    if (idx === -1) break;
    positions.push(idx);
    searchFrom = idx + 1;
  }

  if (positions.length === 1) {
    return { from: positions[0], to: positions[0] + q.length };
  }
  if (positions.length > 1) {
    let best = positions[0];
    let bestScore = -1;
    const pre = (comment.prefix || '').slice(-20);
    const suf = (comment.suffix || '').slice(0, 20);
    for (const pos of positions) {
      let score = 0;
      const before = docText.slice(Math.max(0, pos - 28), pos);
      const after = docText.slice(pos + q.length, pos + q.length + 28);
      if (pre && before.includes(pre.slice(-10))) score += 2;
      if (suf && after.includes(suf.slice(0, 10))) score += 2;
      if (score > bestScore) {
        bestScore = score;
        best = pos;
      }
    }
    return { from: best, to: best + q.length };
  }

  // Fallback: match ignoring markdown emphasis/code markers
  const indexMap: number[] = [];
  let plain = '';
  for (let i = 0; i < docText.length; i++) {
    const ch = docText[i];
    if (ch === '*' || ch === '_' || ch === '`') continue;
    plain += ch;
    indexMap.push(i);
  }
  const plainQ = q.replace(/[*_`]/g, '');
  if (!plainQ) return null;
  const pIdx = plain.indexOf(plainQ);
  if (pIdx !== -1 && pIdx + plainQ.length - 1 < indexMap.length) {
    const from = indexMap[pIdx];
    const to = indexMap[pIdx + plainQ.length - 1] + 1;
    if (from < to) return { from, to };
  }

  return null;
}

class DeletedAnchorPinWidget extends WidgetType {
  constructor(
    readonly commentId: string,
    readonly colorKey: ReviewerColorKey,
    readonly quote: string,
    readonly isActive: boolean,
  ) {
    super();
  }
  eq(other: DeletedAnchorPinWidget): boolean {
    return (
      other.commentId === this.commentId &&
      other.colorKey === this.colorKey &&
      other.isActive === this.isActive
    );
  }
  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = `mdr-del-pin mdr-del-rc-${this.colorKey}${this.isActive ? ' is-active' : ''}`;
    span.dataset.commentId = this.commentId;
    span.title = lt(
      `原批注文字已删除：“${(this.quote || '').slice(0, 80)}”`,
      `Quoted text deleted: "${(this.quote || '').slice(0, 80)}"`,
    );
    span.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><line x1="9" y1="9" x2="15" y2="15"/><line x1="15" y1="9" x2="9" y2="15"/></svg>';
    return span;
  }
  ignoreEvent(): boolean {
    return false;
  }
}

export function resolveCommentAnchorInMarkdown(
  docText: string,
  comment: ReviewCommentUI,
  revisions: RevisionHunk[] = [],
): ResolvedCommentAnchor {
  // Tier 0: Figure region / point comment -> anchor directly to the matching Markdown image line!
  if (comment.imageAnchor?.src) {
    const targetSrc = comment.imageAnchor.src;
    const imgLineRe = /^[^\n]*(?:!\[[^\]]*\]\((?:<([^>\n]+)>|([^\n)]+?))(?:\s+["'][^"']*["'])?\)|!\[\[([^\]|\n]+?)(?:\|[^\]]*)?\]\]|<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>)[^\n]*$/gim;
    let im: RegExpExecArray | null;
    while ((im = imgLineRe.exec(docText)) !== null) {
      const candidateSrc = (im[1] || im[2] || im[3] || im[4] || '').trim();
      if (candidateSrc && imageRefsMatch(candidateSrc, targetSrc)) {
        return { kind: 'exact', from: im.index, to: im.index + im[0].length };
      }
    }
  }

  // Tier 1: Exact or markdown-stripped quote match
  const exact = findCommentRangeInMarkdown(docText, comment);
  if (exact) {
    return { kind: 'exact', from: exact.from, to: exact.to };
  }

  // Tier 2: Active Track Changes deletion hunk containing the deleted quote
  const q = (comment.quote || '').trim();
  const plainQ = q.replace(/[*_`]/g, '').trim();
  if (q && revisions.length > 0) {
    for (const h of revisions) {
      if (!h.oldText) continue;
      if (h.oldText.includes(q) || (plainQ.length >= 2 && h.oldText.replace(/[*_`]/g, '').includes(plainQ))) {
        const pos = Math.max(0, Math.min(h.newStart, docText.length));
        return { kind: 'deleted', from: pos, to: pos };
      }
    }
  }

  // Compute approximate target offset from lineHint for tie-breaking
  let hintPos = 0;
  if (comment.lineHint && comment.lineHint > 1) {
    let curLine = 1;
    for (let i = 0; i < docText.length && curLine < comment.lineHint; i++) {
      if (docText.charCodeAt(i) === 10) curLine++;
      hintPos = i + 1;
    }
  }

  const findClosest = (needle: string): number[] => {
    const hits: number[] = [];
    if (!needle) return hits;
    let idx = 0;
    while (idx < docText.length) {
      const f = docText.indexOf(needle, idx);
      if (f === -1) break;
      hits.push(f);
      idx = f + 1;
    }
    return hits;
  };

  // Tier 3: Prefix + Suffix stitch recovery (works even AFTER deletions are accepted / permanently gone!)
  const pre = (comment.prefix || '').trim();
  const suf = (comment.suffix || '').trim();
  const preLens = [24, 16, 10, 6];
  const sufLens = [24, 16, 10, 6];

  let bestPairPos: number | null = null;
  let bestPairDist = Infinity;

  for (const pl of preLens) {
    if (pre.length < Math.min(pl, 4)) continue;
    const pNeedle = pre.slice(-pl);
    const pHits = findClosest(pNeedle);
    if (!pHits.length) continue;
    for (const ph of pHits) {
      const pEnd = ph + pNeedle.length;
      for (const sl of sufLens) {
        if (suf.length < Math.min(sl, 4)) continue;
        const sNeedle = suf.slice(0, sl);
        const sIdx = docText.indexOf(sNeedle, Math.max(0, pEnd - 4));
        if (sIdx !== -1 && sIdx - pEnd <= 280) {
          const dist = Math.abs(pEnd - hintPos);
          if (dist < bestPairDist) {
            bestPairDist = dist;
            bestPairPos = pEnd;
          }
        }
      }
    }
    if (bestPairPos !== null) {
      return { kind: 'deleted', from: bestPairPos, to: bestPairPos };
    }
  }

  for (const pl of preLens) {
    if (pre.length < Math.min(pl, 5)) continue;
    const pNeedle = pre.slice(-pl);
    const hits = findClosest(pNeedle);
    if (hits.length) {
      const best = hits.reduce((a, b) => (Math.abs(a - hintPos) <= Math.abs(b - hintPos) ? a : b));
      const pos = Math.min(docText.length, best + pNeedle.length);
      return { kind: 'deleted', from: pos, to: pos };
    }
  }

  for (const sl of sufLens) {
    if (suf.length < Math.min(sl, 5)) continue;
    const sNeedle = suf.slice(0, sl);
    const hits = findClosest(sNeedle);
    if (hits.length) {
      const best = hits.reduce((a, b) => (Math.abs(a - hintPos) <= Math.abs(b - hintPos) ? a : b));
      return { kind: 'deleted', from: best, to: best };
    }
  }

  // Tier 4: Heading + lineHint fallback (even if the entire surrounding paragraph was deleted!)
  if (comment.headingContext) {
    const toc = extractTocFromText(docText);
    const matchH = toc.find((h) => h.text.trim() === comment.headingContext.trim());
    if (matchH) {
      const pos = Math.max(0, Math.min(hintPos > matchH.pos ? hintPos : matchH.pos, docText.length));
      return { kind: 'deleted', from: pos, to: pos };
    }
  }

  const fallbackPos = Math.max(0, Math.min(hintPos, docText.length));
  return { kind: 'deleted', from: fallbackPos, to: fallbackPos };
}

// ==================== StateFields (Synchronous Revision + Decoration Maintenance, IME-safe!) ====================

const searchHighlightField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setSearchEffect)) {
        const { matches, activeIndex } = e.value;
        const len = tr.state.doc.length;
        const ranges: Range<Decoration>[] = [];
        for (let i = 0; i < matches.length; i++) {
          const m = matches[i];
          const from = Math.max(0, Math.min(m.from, len));
          const to = Math.max(from, Math.min(m.to, len));
          if (from < to) {
            ranges.push(
              Decoration.mark({
                class: i === activeIndex ? 'cm-search-match cm-search-match-active' : 'cm-search-match',
              }).range(from, to),
            );
          }
        }
        return Decoration.set(ranges, true);
      }
    }
    return tr.docChanged ? value.map(tr.changes) : value;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const overlayField = StateField.define<LiveOverlayConfig>({
  create: () => defaultOverlay,
  update(value, tr) {
    let next = value;
    for (const e of tr.effects) {
      if (e.is(setOverlayEffect)) next = e.value;
    }
    return next;
  },
});

const composingField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    let next = value;
    for (const e of tr.effects) {
      if (e.is(setComposingEffect)) next = e.value;
    }
    return next;
  },
});

function selectionTouches(state: EditorState, from: number, to: number): boolean {
  for (const r of state.selection.ranges) {
    if (r.from <= to && r.to >= from) return true;
  }
  return false;
}

interface DecoFieldValue {
  decos: DecorationSet;
  revisions: RevisionHunk[];
  anchoredIds: Set<string>;
  deletedPinIds: Set<string>;
  anchorMap: Map<string, ResolvedCommentAnchor>;
  activeMath: { expr: string; displayMode: boolean } | null;
}

function computeEffectiveRevisionsForState(state: EditorState, cfg: LiveOverlayConfig): RevisionHunk[] {
  if (cfg.viewMode === 'original') return [];
  // When Track Changes is OFF and there were no prior unreviewed revisions, edits stay clean with zero red flash!
  if (!cfg.trackChanges && !cfg.hadPriorRevisions) return [];
  return computeRevisions(cfg.baselineContent, state.doc.toString());
}

function buildDecorations(state: EditorState, revisions: RevisionHunk[]): DecoFieldValue {
  const cfg = state.field(overlayField);
  const doc = state.doc;
  const fullText = doc.toString();
  const decos: Range<Decoration>[] = [];
  const anchoredIds = new Set<string>();
  const deletedPinIds = new Set<string>();
  const anchorMap = new Map<string, ResolvedCommentAnchor>();
  let activeMath: { expr: string; displayMode: boolean } | null = null;

  const replacedBlocks: Array<{ from: number; to: number }> = [];
  const replacedInline: Array<{ from: number; to: number }> = [];

  const isStrictlyInsideReplacedBlock = (from: number, to: number) =>
    replacedBlocks.some((b) => from >= b.from && to <= b.to && (from > b.from || to < b.to || (from === b.from && to === b.to && to > from)));

  const overlapsReplacedBlock = (from: number, to: number) =>
    replacedBlocks.some((b) => from < b.to && to > b.from);

  const canReplaceInline = (from: number, to: number) =>
    from < to &&
    !overlapsReplacedBlock(from, to) &&
    !replacedInline.some((r) => from < r.to && to > r.from);

  const addBlockReplace = (from: number, to: number, widget: WidgetType) => {
    if (from >= to || overlapsReplacedBlock(from, to)) return false;
    replacedBlocks.push({ from, to });
    decos.push(Decoration.replace({ widget, block: true }).range(from, to));
    return true;
  };

  const addInlineReplace = (from: number, to: number, widget?: WidgetType) => {
    if (!canReplaceInline(from, to)) return false;
    replacedInline.push({ from, to });
    decos.push((widget ? Decoration.replace({ widget }) : Decoration.replace({})).range(from, to));
    return true;
  };

  const showMarkup = cfg.viewMode === 'all' && revisions.length > 0;
  const activeRevisions = showMarkup ? revisions : [];
  const findInsertedHunkAt = (from: number, to: number): RevisionHunk | undefined =>
    activeRevisions.find((h) => h.newText && h.newStart <= from && to <= h.newEnd);

  // Locate comment anchors (exact + deleted-text tombstone pin recovery!)
  const aiColor = cfg.aiReviewerColor || AI_DEFAULT_COLOR;
  const authorColorMap = buildAuthorColorMap(
    cfg.comments.map((c) => c.author),
    cfg.reviewerColors || {},
    aiColor,
  );
  const resolvedComments: Array<{ comment: ReviewCommentUI; anchor: ResolvedCommentAnchor; colorKey: ReviewerColorKey }> = [];
  const visibleComments = cfg.comments.filter(
    (c) =>
      (cfg.showResolved || c.status === 'open') &&
      (!cfg.authorFilter || normalizeAuthorName(c.author) === cfg.authorFilter),
  );
  for (const c of visibleComments) {
    const anchor = resolveCommentAnchorInMarkdown(fullText, c, revisions);
    const colorKey = resolveCommentColorKey(c, cfg.commentColorMode || 'author', authorColorMap, cfg.reviewerColors || {}, aiColor);
    resolvedComments.push({ comment: c, anchor, colorKey });
    anchorMap.set(c.id, anchor);
  }

  // ---- PHASE 1: Live Preview Block & Inline Decorations ----
  if (cfg.livePreview) {
    // 1A. Validated YAML Frontmatter at offset 0 (must contain at least one `key:` line so leading `---` HR isn't swallowed!)
    let unfoldedFrontmatterEndLine = 0;
    const fmMatch = fullText.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
    if (fmMatch && /^[A-Za-z0-9_-]+\s*:/m.test(fmMatch[1])) {
      const fmFrom = 0;
      const fmTo = fmMatch[0].endsWith('\n') ? fmMatch[0].length - 1 : fmMatch[0].length;
      if (!selectionTouches(state, fmFrom, fmTo)) {
        addBlockReplace(fmFrom, fmTo, new FrontmatterWidget(fmMatch[1]));
      } else {
        unfoldedFrontmatterEndLine = doc.lineAt(fmTo).number;
      }
    }

    // 1B. Walk lines
    let lineNum = 1;
    const totalLines = doc.lines;
    let activeFence: { char: string; len: number } | null = null;

    while (lineNum <= totalLines) {
      const line = doc.line(lineNum);
      if (overlapsReplacedBlock(line.from, line.to)) {
        lineNum++;
        continue;
      }
      if (lineNum <= unfoldedFrontmatterEndLine) {
        decos.push(Decoration.line({ class: 'cm-md-codeblock' }).range(line.from));
        lineNum++;
        continue;
      }

      const text = line.text;
      const trimmed = text.trim();

      // Fenced code blocks (supports both ``` and ~~~ with matching fence length)
      const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
      if (fenceMatch) {
        const fc = fenceMatch[1][0];
        const fl = fenceMatch[1].length;
        if (!activeFence) {
          activeFence = { char: fc, len: fl };
        } else if (activeFence.char === fc && fl >= activeFence.len && trimmed === fc.repeat(fl)) {
          activeFence = null;
        }
        decos.push(Decoration.line({ class: 'cm-md-codeblock cm-md-codefence' }).range(line.from));
        lineNum++;
        continue;
      }
      if (activeFence) {
        decos.push(Decoration.line({ class: 'cm-md-codeblock' }).range(line.from));
        lineNum++;
        continue;
      }

      // Display Math Blocks: $$...$$, \[...\], \begin{equation|align|gather|multline|eqnarray}*
      const isDollarBlock = trimmed === '$$' || (trimmed.startsWith('$$') && !trimmed.startsWith('$$$'));
      const isBracketBlock = trimmed.startsWith('\\[');
      const envMatch = trimmed.match(/^\\begin\{(equation\*?|align\*?|gather\*?|multline\*?|eqnarray\*?)\}/);

      if (isDollarBlock || isBracketBlock || envMatch) {
        let endLineNum = lineNum;
        let expr = '';
        let closed = false;

        if (isDollarBlock) {
          // Single-line `$$expr$$` (exact line)
          if (trimmed.length > 4 && trimmed.endsWith('$$')) {
            expr = trimmed.slice(2, -2);
            closed = true;
          } else if (trimmed === '$$' || trimmed.indexOf('$$', 2) === -1) {
            const inner: string[] = [];
            if (trimmed.length > 2) inner.push(trimmed.slice(2));
            let scan = lineNum + 1;
            while (scan <= totalLines && scan <= lineNum + 80) {
              const lt = doc.line(scan).text.trim();
              if (/^(`{3,}|~{3,})/.test(lt)) break; // never cross into code fence
              if (lt.endsWith('$$')) {
                const tail = lt.slice(0, -2);
                if (tail) inner.push(tail);
                endLineNum = scan;
                closed = true;
                break;
              }
              inner.push(doc.line(scan).text);
              scan++;
            }
            expr = inner.join('\n');
          }
        } else if (isBracketBlock) {
          if (trimmed.length > 4 && trimmed.endsWith('\\]')) {
            expr = trimmed.slice(2, -2);
            closed = true;
          } else {
            const inner: string[] = [];
            if (trimmed.length > 2) inner.push(trimmed.slice(2));
            let scan = lineNum + 1;
            while (scan <= totalLines && scan <= lineNum + 80) {
              const lt = doc.line(scan).text.trim();
              if (/^(`{3,}|~{3,})/.test(lt)) break;
              if (lt.endsWith('\\]')) {
                const tail = lt.slice(0, -2);
                if (tail) inner.push(tail);
                endLineNum = scan;
                closed = true;
                break;
              }
              inner.push(doc.line(scan).text);
              scan++;
            }
            expr = inner.join('\n');
          }
        } else if (envMatch) {
          const endTag = `\\end{${envMatch[1]}}`;
          const inner: string[] = [text];
          if (trimmed.includes(endTag)) {
            closed = true;
          } else {
            let scan = lineNum + 1;
            while (scan <= totalLines && scan <= lineNum + 80) {
              const ltxt = doc.line(scan).text;
              inner.push(ltxt);
              if (ltxt.includes(endTag)) {
                endLineNum = scan;
                closed = true;
                break;
              }
              scan++;
            }
          }
          expr = inner.join('\n');
        }

        if (closed) {
          const blockFrom = line.from;
          const blockTo = doc.line(endLineNum).to;
          if (!selectionTouches(state, blockFrom, blockTo)) {
            const revHunk = activeRevisions.find((h) => h.newStart >= blockFrom && h.newEnd <= blockTo);
            const oldMath = revHunk?.oldText
              ? revHunk.oldText.replace(/^\$\$|\$\$$|^\\\[|\\\]$/g, '').trim()
              : null;
            addBlockReplace(
              blockFrom,
              blockTo,
              new DisplayMathWidget(
                expr,
                oldMath,
                revHunk ? revHunk.id : null,
                Boolean(revHunk && cfg.activeRevId === revHunk.id),
              ),
            );
          } else {
            // Dock live KaTeX preview cleanly in zero-layout-shift viewport bar!
            activeMath = { expr, displayMode: true };
            for (let ln = lineNum; ln <= endLineNum; ln++) {
              decos.push(Decoration.line({ class: 'cm-md-math-block-source' }).range(doc.line(ln).from));
            }
          }
          lineNum = endLineNum + 1;
          continue;
        }
      }

      // GFM Table block -> Academic Three-Line Table widget (or monospace when cursor is inside!)
      if (
        trimmed.includes('|') &&
        lineNum + 1 <= totalLines &&
        /^\|?[\s:|-]+\|?$/.test(doc.line(lineNum + 1).text.trim()) &&
        doc.line(lineNum + 1).text.includes('-')
      ) {
        let endLineNum = lineNum + 1;
        while (
          endLineNum + 1 <= totalLines &&
          doc.line(endLineNum + 1).text.trim() !== '' &&
          doc.line(endLineNum + 1).text.includes('|')
        ) {
          endLineNum++;
        }
        const blockFrom = line.from;
        const blockTo = doc.line(endLineNum).to;
        if (!selectionTouches(state, blockFrom, blockTo)) {
          const rawTable = fullText.slice(blockFrom, blockTo);
          // Only pass hunks strictly contained inside this table so outside prose is never duplicated!
          const tableHunks = activeRevisions.filter((h) => h.newStart >= blockFrom && h.newEnd <= blockTo);
          let mdForRender = rawTable;
          if (tableHunks.length > 0) {
            const localHunks = tableHunks.map((h) => ({
              ...h,
              newStart: h.newStart - blockFrom,
              newEnd: h.newEnd - blockFrom,
            }));
            mdForRender = buildTrackChangesMarkdown(rawTable, localHunks);
          }
          const html = renderTableCached(mdForRender, cfg.bibliography, cfg.images, cfg.imageVersions || {});
          addBlockReplace(blockFrom, blockTo, new TableWidget(html, tableHunks.length > 0, cfg.loadImage));
        } else {
          for (let ln = lineNum; ln <= endLineNum; ln++) {
            decos.push(Decoration.line({ class: 'cm-md-table-line' }).range(doc.line(ln).from));
          }
        }
        lineNum = endLineNum + 1;
        continue;
      }

      // Standalone Image line:
      // 1) Standard Markdown ![alt](path) / ![alt](<path with spaces>){width=80%}
      // 2) Obsidian wikilink ![[file.png]] / ![[file.png|500]]
      // 3) Standalone HTML <img src="..." alt="..." width="..." />
      let parsedImg: { alt: string; rawSrc: string; widthHint: string | null } | null = null;
      const mdImgMatch = trimmed.match(/^!\[([^\]]*)\]\((?:<([^>\n]+)>|([^\n)]+?))(?:\s+["'][^"']*["'])?\)(?:\{([^}]*)\})?$/);
      if (mdImgMatch) {
        const wAttr = mdImgMatch[4]?.match(/width\s*=\s*([^\s,}]+)/i)?.[1] || null;
        parsedImg = { alt: mdImgMatch[1], rawSrc: (mdImgMatch[2] || mdImgMatch[3] || '').trim(), widthHint: wAttr };
      } else {
        const wikiImgMatch = trimmed.match(/^!\[\[([^\]|\n]+?)(?:\|([^\]]*))?\]\]$/);
        if (wikiImgMatch) {
          const extra = (wikiImgMatch[2] || '').trim();
          const isSize = /^\d+(?:px|%)?$/i.test(extra);
          parsedImg = {
            alt: isSize ? '' : extra,
            rawSrc: wikiImgMatch[1].trim(),
            widthHint: isSize ? extra : null,
          };
        } else {
          const htmlImgMatch = trimmed.match(/^(?:<(?:p|div|center)[^>]*>\s*)?<img\b([^>]*)\bsrc\s*=\s*["']([^"']+)["']([^>]*)\/?>(?:\s*<\/(?:p|div|center)>)?$/i);
          if (htmlImgMatch) {
            const attrs = `${htmlImgMatch[1]} ${htmlImgMatch[3]}`;
            const altM = attrs.match(/\balt\s*=\s*["']([^"']*)["']/i);
            const widthM = attrs.match(/\bwidth\s*=\s*["']?([^"'\s>]+)["']?/i);
            parsedImg = {
              alt: altM ? altM[1] : '',
              rawSrc: htmlImgMatch[2].trim(),
              widthHint: widthM ? widthM[1] : null,
            };
          }
        }
      }

      if (parsedImg && !selectionTouches(state, line.from, line.to)) {
        const resolved = cfg.images[parsedImg.rawSrc] || (/^data:image\//i.test(parsedImg.rawSrc) ? parsedImg.rawSrc : null);
        const imgVer = cfg.imageVersions?.[parsedImg.rawSrc] || '';
        const figAnnotations: ImageOverlayEntry[] = [];
        let figIdx = 0;
        for (const rc of resolvedComments) {
          if (rc.comment.imageAnchor?.src && imageRefsMatch(rc.comment.imageAnchor.src, parsedImg.rawSrc)) {
            figAnnotations.push({
              id: rc.comment.id,
              index: ++figIdx,
              anchor: rc.comment.imageAnchor,
              colorKey: rc.colorKey,
              isActive: cfg.activeCommentId === rc.comment.id,
              isResolved: rc.comment.status === 'resolved',
              author: rc.comment.author,
              body: rc.comment.body,
            });
          }
        }
        addBlockReplace(
          line.from,
          line.to,
          new ImageWidget(
            parsedImg.alt,
            resolved,
            parsedImg.rawSrc,
            imgVer,
            parsedImg.widthHint,
            figAnnotations,
            cfg.loadImage,
            cfg.onRefreshImage,
            cfg.onAnnotateImage,
            cfg.onFigureCommentClick,
            cfg.onMediaLayoutChange,
          ),
        );
        lineNum++;
        continue;
      }

      // Horizontal Rule --- / ***
      if (/^([-*_])\1{2,}$/.test(trimmed) && !selectionTouches(state, line.from, line.to)) {
        addBlockReplace(line.from, line.to, new HrWidget());
        lineNum++;
        continue;
      }

      // Line styling: Blockquote (check BEFORE heading so `> ## Heading` works!)
      let contentOffset = 0;
      const qm = text.match(/^(\s*>\s?)/);
      if (qm) {
        decos.push(Decoration.line({ class: 'cm-md-quote' }).range(line.from));
        contentOffset = qm[1].length;
        if (!selectionTouches(state, line.from, line.from + qm[1].length)) {
          addInlineReplace(line.from, line.from + qm[1].length);
        }
      }

      const restLine = text.slice(contentOffset);
      const hm = restLine.match(/^(\s{0,3})(#{1,6})(\s+)/);
      if (hm) {
        const level = Math.min(hm[2].length, 4);
        decos.push(Decoration.line({ class: `cm-md-h cm-md-h${level}` }).range(line.from));
        const markerFrom = line.from + contentOffset + hm[1].length;
        const markerTo = markerFrom + hm[2].length + hm[3].length;
        if (!selectionTouches(state, line.from, line.to)) {
          addInlineReplace(markerFrom, markerTo);
        }
      }

      const lm = !hm ? restLine.match(/^(\s*)([-*+])(\s+)/) : null;
      if (lm) {
        const mFrom = line.from + contentOffset + lm[1].length;
        const mTo = mFrom + lm[2].length + lm[3].length;
        if (!selectionTouches(state, mFrom, mTo)) {
          addInlineReplace(mFrom, mTo, new BulletWidget());
        }
      }

      // ---- Inline Protected Spans (Code + Inline Math) — skipped by bold/italic/strike/link! ----
      const protectedRanges: Array<[number, number]> = [];
      const inProtected = (from: number, to: number) =>
        protectedRanges.some(([pf, pt]) => from < pt && to > pf);

      // 1. Inline code `code`
      const codeRe = /`([^`\n]+)`/g;
      let cm: RegExpExecArray | null;
      while ((cm = codeRe.exec(text)) !== null) {
        const f = line.from + cm.index;
        const t = f + cm[0].length;
        protectedRanges.push([f, t]);
        decos.push(Decoration.mark({ class: 'cm-md-inline-code' }).range(f + 1, t - 1));
        if (!selectionTouches(state, f, t)) {
          addInlineReplace(f, f + 1);
          addInlineReplace(t - 1, t);
        }
      }

      // 2. Inline math $...$ and \(...\) (also added to protectedRanges so $x^* + y^*$ is NEVER eaten by italicRe!)
      const mathRe = /(?<!\\)\$(?!\s)([^\n$]+?)(?<!\s)\$(?!\d)|\\\(([^\n]+?)\\\)/g;
      let mm: RegExpExecArray | null;
      while ((mm = mathRe.exec(text)) !== null) {
        const f = line.from + mm.index;
        const t = f + mm[0].length;
        if (inProtected(f, t)) continue;
        const expr = mm[1] ?? mm[2] ?? '';
        // Skip pure numeric currency like $500 or $50-$100
        if (mm[1] !== undefined && /^\d+(?:[.,]\d+)?$/.test(expr.trim())) continue;
        protectedRanges.push([f, t]);

        if (!selectionTouches(state, f, t)) {
          const insHunk = findInsertedHunkAt(f, t);
          const cHit = resolvedComments.find((rc) => rc.anchor.kind === 'exact' && rc.anchor.from <= f && rc.anchor.to >= t);
          const cCls = cHit
            ? `mdr-hl mdr-rc-${cHit.colorKey}${cHit.comment.status === 'resolved' ? ' mdr-hl-resolved' : ''}${cfg.activeCommentId === cHit.comment.id ? ' is-active' : ''}`
            : null;
          addInlineReplace(
            f,
            t,
            new InlineMathWidget(
              expr,
              insHunk ? insHunk.id : null,
              Boolean(insHunk && cfg.activeRevId === insHunk.id),
              cCls,
              cHit ? cHit.comment.id : null,
            ),
          );
        } else {
          decos.push(Decoration.mark({ class: 'cm-md-math-source' }).range(f, t));
          activeMath = { expr, displayMode: false };
        }
      }

      // 3. Pandoc Citations [@key1; @key2]
      const citeRe = /\[((?:@[A-Za-z0-9_.:-]+(?:\s*;\s*)?)+)\]/g;
      let citeM: RegExpExecArray | null;
      while ((citeM = citeRe.exec(text)) !== null) {
        const f = line.from + citeM.index;
        const t = f + citeM[0].length;
        if (inProtected(f, t)) continue;
        protectedRanges.push([f, t]);
        if (!selectionTouches(state, f, t)) {
          const insHunk = findInsertedHunkAt(f, t);
          addInlineReplace(f, t, new CiteWidget(citeM[1], cfg.bibliography, insHunk ? insHunk.id : null));
        }
      }

      // 4. Footnotes [^id]
      if (!/^\s*\[\^[^\]]+\]:/.test(text)) {
        const fnRe = /\[\^([^\]]+)\]/g;
        let fnM: RegExpExecArray | null;
        while ((fnM = fnRe.exec(text)) !== null) {
          const f = line.from + fnM.index;
          const t = f + fnM[0].length;
          if (inProtected(f, t)) continue;
          if (!selectionTouches(state, f, t)) {
            addInlineReplace(f, t, new FootnoteWidget(fnM[1].trim()));
          }
        }
      }

      // 5. Links [label](url)
      const linkRe = /(?<!!)\[([^\]]+)\]\(([^)]+)\)/g;
      let lkM: RegExpExecArray | null;
      while ((lkM = linkRe.exec(text)) !== null) {
        const f = line.from + lkM.index;
        const t = f + lkM[0].length;
        if (inProtected(f, t)) continue;
        if (lkM[1].trim().startsWith('@') || lkM[1].trim().startsWith('^')) continue;
        const labelStart = f + 1;
        const labelEnd = labelStart + lkM[1].length;
        decos.push(Decoration.mark({ class: 'cm-md-link' }).range(labelStart, labelEnd));
        if (!selectionTouches(state, f, t)) {
          addInlineReplace(f, labelStart);
          addInlineReplace(labelEnd, t);
        }
      }

      // 6. Bold+Italic ***...*** (allow inline $math$/`code` inside while checking delimiters!)
      const biRe = /\*\*\*([^*\n]+?)\*\*\*/g;
      let bim: RegExpExecArray | null;
      while ((bim = biRe.exec(text)) !== null) {
        const f = line.from + bim.index;
        const t = f + bim[0].length;
        if (inProtected(f, f + 3) || inProtected(t - 3, t)) continue;
        protectedRanges.push([f, f + 3], [t - 3, t]);
        decos.push(Decoration.mark({ class: 'cm-md-bold cm-md-italic' }).range(f + 3, t - 3));
        if (!selectionTouches(state, f, t)) {
          addInlineReplace(f, f + 3);
          addInlineReplace(t - 3, t);
        }
      }

      // 7. Bold **...** (allow inline $math$/`code` inside while checking delimiters!)
      const boldRe = /\*\*([^*\n]+?)\*\*/g;
      let bm: RegExpExecArray | null;
      while ((bm = boldRe.exec(text)) !== null) {
        const f = line.from + bm.index;
        const t = f + bm[0].length;
        if (inProtected(f, f + 2) || inProtected(t - 2, t)) continue;
        decos.push(Decoration.mark({ class: 'cm-md-bold' }).range(f + 2, t - 2));
        if (!selectionTouches(state, f, t)) {
          addInlineReplace(f, f + 2);
          addInlineReplace(t - 2, t);
        }
      }

      // 8. Italic *...* (skips delimiters inside math/code/*** while allowing inner math/code)
      const italicRe = /(?<!\*)\*(?!\*)([^*\n]+?)(?<!\*)\*(?!\*)/g;
      let im: RegExpExecArray | null;
      while ((im = italicRe.exec(text)) !== null) {
        const f = line.from + im.index;
        const t = f + im[0].length;
        if (inProtected(f, f + 1) || inProtected(t - 1, t)) continue;
        decos.push(Decoration.mark({ class: 'cm-md-italic' }).range(f + 1, t - 1));
        if (!selectionTouches(state, f, t)) {
          addInlineReplace(f, f + 1);
          addInlineReplace(t - 1, t);
        }
      }

      // 9. Strikethrough ~~...~~
      const strikeRe = /~~([^~\n]+?)~~/g;
      let sm: RegExpExecArray | null;
      while ((sm = strikeRe.exec(text)) !== null) {
        const f = line.from + sm.index;
        const t = f + sm[0].length;
        if (inProtected(f, f + 2) || inProtected(t - 2, t)) continue;
        decos.push(Decoration.mark({ class: 'cm-md-strike' }).range(f + 2, t - 2));
        if (!selectionTouches(state, f, t)) {
          addInlineReplace(f, f + 2);
          addInlineReplace(t - 2, t);
        }
      }

      lineNum++;
    }
  }

  // ---- PHASE 2: LIVE Word Track Changes Overlay ----
  if (showMarkup) {
    const revLines = new Set<number>();
    for (const h of activeRevisions) {
      const clampedStart = Math.max(0, Math.min(h.newStart, doc.length));
      const clampedEnd = Math.max(clampedStart, Math.min(h.newEnd, doc.length));
      const isActive = cfg.activeRevId === h.id;

      // Only skip hunks strictly contained inside a collapsed block widget (so block-boundary deletes & cross-block edits are NEVER dropped!)
      if (isStrictlyInsideReplacedBlock(clampedStart, clampedEnd)) {
        continue;
      }

      const startLine = doc.lineAt(clampedStart).number;
      const endLine = doc.lineAt(clampedEnd).number;
      for (let ln = startLine; ln <= endLine; ln++) revLines.add(ln);

      if (h.oldText) {
        decos.push(
          Decoration.widget({
            widget: new DeletedTextWidget(h.id, h.oldText, isActive, cfg.bibliography),
            side: -1,
          }).range(clampedStart),
        );
      }

      if (h.newText && clampedStart < clampedEnd) {
        for (let ln = startLine; ln <= endLine; ln++) {
          const lineObj = doc.line(ln);
          const segFrom = Math.max(clampedStart, lineObj.from);
          const segTo = Math.min(clampedEnd, lineObj.to);
          if (segFrom < segTo && !overlapsReplacedBlock(segFrom, segTo)) {
            decos.push(
              Decoration.mark({
                class: `tc-ins${isActive ? ' is-active' : ''}`,
                attributes: { 'data-rev-id': h.id },
              }).range(segFrom, segTo),
            );
          }
        }
      }
    }

    for (const ln of revLines) {
      if (ln >= 1 && ln <= doc.lines) {
        const lineObj = doc.line(ln);
        if (!overlapsReplacedBlock(lineObj.from, lineObj.to)) {
          decos.push(Decoration.line({ class: 'cm-has-revision' }).range(lineObj.from));
        }
      }
    }
  }

  // ---- PHASE 3: LIVE Word Comment Highlight + Deleted-Text Tombstone Pin Overlay ----
  for (const { comment, anchor, colorKey } of resolvedComments) {
    const clampedFrom = Math.max(0, Math.min(anchor.from, doc.length));
    const clampedTo = Math.max(clampedFrom, Math.min(anchor.to, doc.length));
    anchoredIds.add(comment.id);

    if (anchor.kind === 'deleted' || clampedFrom >= clampedTo) {
      deletedPinIds.add(comment.id);
      if (!overlapsReplacedBlock(clampedFrom, clampedFrom)) {
        decos.push(
          Decoration.widget({
            widget: new DeletedAnchorPinWidget(
              comment.id,
              colorKey,
              comment.quote,
              cfg.activeCommentId === comment.id,
            ),
            side: 0,
          }).range(clampedFrom),
        );
      }
      continue;
    }

    if (overlapsReplacedBlock(clampedFrom, clampedTo)) continue;

    const cls =
      `mdr-hl mdr-rc-${colorKey}` +
      (comment.status === 'resolved' ? ' mdr-hl-resolved' : '') +
      (cfg.activeCommentId === comment.id ? ' is-active' : '');

    const sLine = doc.lineAt(clampedFrom).number;
    const eLine = doc.lineAt(clampedTo).number;
    for (let ln = sLine; ln <= eLine; ln++) {
      const lineObj = doc.line(ln);
      const segFrom = Math.max(clampedFrom, lineObj.from);
      const segTo = Math.min(clampedTo, lineObj.to);
      if (segFrom < segTo && !overlapsReplacedBlock(segFrom, segTo)) {
        decos.push(
          Decoration.mark({
            class: cls,
            attributes: { 'data-comment-id': comment.id },
          }).range(segFrom, segTo),
        );
      }
    }
  }

  return {
    decos: Decoration.set(decos, true),
    revisions,
    anchoredIds,
    deletedPinIds,
    anchorMap,
    activeMath,
  };
}

const liveDecoField = StateField.define<DecoFieldValue>({
  create(state) {
    const cfg = state.field(overlayField);
    const revs = cfg.revisions.length ? cfg.revisions : computeEffectiveRevisionsForState(state, cfg);
    return buildDecorations(state, revs);
  },
  update(value, tr) {
    const hasOverlay = tr.effects.some((e) => e.is(setOverlayEffect));
    const composingChanged = tr.effects.some((e) => e.is(setComposingEffect));
    const isComposing = tr.state.field(composingField);

    // During active Chinese IME composition, ONLY map existing decorations smoothly — ZERO DOM rebuild/churn!
    if (isComposing && tr.docChanged && !hasOverlay) {
      return {
        ...value,
        decos: value.decos.map(tr.changes),
      };
    }

    if (tr.docChanged || hasOverlay || composingChanged) {
      const cfg = tr.state.field(overlayField);
      const revs = hasOverlay && !tr.docChanged
        ? (cfg.viewMode === 'original' ? [] : computeEffectiveRevisionsForState(tr.state, cfg))
        : computeEffectiveRevisionsForState(tr.state, cfg);
      return buildDecorations(tr.state, revs);
    }

    if (tr.selection) {
      return buildDecorations(tr.state, value.revisions);
    }

    return value;
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.decos),
});

/**
 * Teaches Lezer's Markdown parser about LaTeX math ($...$, $$...$$, \(...\), \[...\], \begin{align}... )
 * BEFORE Emphasis/Escape rules run, so subscripts `_` (e.g. $\|\cdot\|_{\min}$ ... $2 R_{\mathrm{dep}}$)
 * and superscripts `*` inside math NEVER falsely trigger Markdown italics across Chinese/English prose!
 */
const latexMathMarkdownExtension: MarkdownConfig = {
  defineNodes: [
    { name: 'InlineMath', style: tags.special(tags.string) },
    { name: 'BlockMath', block: true, style: tags.special(tags.string) },
  ],
  parseBlock: [
    {
      name: 'LatexBlockMath',
      before: 'FencedCode',
      parse(cx, line) {
        const text = line.text.slice(line.pos);
        const trimmed = text.trim();
        const envM = trimmed.match(/^\\begin\{(equation\*?|align\*?|gather\*?|multline\*?|eqnarray\*?)\}/);
        const isDollar = trimmed === '$$' || (trimmed.startsWith('$$') && !trimmed.startsWith('$$$'));
        const isBracket = trimmed.startsWith('\\[');
        if (!isDollar && !isBracket && !envM) return false;

        const start = cx.lineStart + line.pos;
        if (isDollar && trimmed.length > 4 && trimmed.endsWith('$$')) {
          cx.addElement(cx.elt('BlockMath', start, cx.lineStart + line.text.length));
          cx.nextLine();
          return true;
        }
        if (isBracket && trimmed.length > 4 && trimmed.endsWith('\\]')) {
          cx.addElement(cx.elt('BlockMath', start, cx.lineStart + line.text.length));
          cx.nextLine();
          return true;
        }
        if (envM && trimmed.includes(`\\end{${envM[1]}}`)) {
          cx.addElement(cx.elt('BlockMath', start, cx.lineStart + line.text.length));
          cx.nextLine();
          return true;
        }

        const endMarker = isDollar ? '$$' : isBracket ? '\\]' : `\\end{${envM![1]}}`;
        let linesConsumed = 0;
        while (cx.nextLine() && linesConsumed++ < 120) {
          const cur = line.text.trim();
          if (/^(`{3,}|~{3,})/.test(cur)) return false; // Never swallow code fences on unclosed $$
          if (isDollar || isBracket ? cur.endsWith(endMarker) : cur.includes(endMarker)) {
            const endPos = cx.lineStart + line.text.length;
            cx.addElement(cx.elt('BlockMath', start, endPos));
            cx.nextLine();
            return true;
          }
        }
        return false;
      },
    },
  ],
  parseInline: [
    {
      name: 'LatexInlineMath',
      before: 'Escape',
      parse(cx, next, pos) {
        // 1. $...$ or $$...$$ (strict single-line, currency-safe, handles escaped \\$)
        if (next === 36 /* '$' */) {
          // Count consecutive preceding backslashes: odd => escaped \$, even => real $
          let bs = 0;
          for (let p = pos - 1; p >= cx.offset && cx.char(p) === 92; p--) bs++;
          if (bs % 2 === 1) return -1;

          const isDouble = cx.char(pos + 1) === 36;
          if (!isDouble) {
            const after = cx.char(pos + 1);
            if (after === 32 || after === 9 || after === 10 || after === -1 || after === 36) return -1;
          }
          const startScan = pos + (isDouble ? 2 : 1);
          for (let i = startScan; i < cx.end; i++) {
            const ch = cx.char(i);
            if (ch === 10 /* '\n' */ || ch === 13) return -1; // Never cross lines into code spans / next paragraph
            if (ch === 92 /* '\\' */) {
              i++;
              continue;
            }
            if (isDouble) {
              if (ch === 36 && cx.char(i + 1) === 36) {
                return cx.addElement(cx.elt('InlineMath', pos, i + 2));
              }
            } else if (ch === 36) {
              const prev = cx.char(i - 1);
              const afterClose = cx.char(i + 1);
              // Guard currency like $50-$100 (closing $ followed by digit) or pure numeric $500$
              if (afterClose >= 48 && afterClose <= 57) return -1;
              if (i > startScan && prev !== 32 && prev !== 9) {
                const inner = cx.slice(startScan, i).trim();
                if (/^\d+(?:[.,]\d+)?$/.test(inner)) return -1;
                return cx.addElement(cx.elt('InlineMath', pos, i + 1));
              }
              return -1;
            }
          }
          return -1;
        }

        // 2. \(...\) or \[...\] (single-line)
        if (next === 92 /* '\\' */) {
          const second = cx.char(pos + 1);
          if (second !== 40 /* '(' */ && second !== 91 /* '[' */) return -1;
          const closeChar = second === 40 ? 41 /* ')' */ : 93 /* ']' */;
          for (let i = pos + 2; i < cx.end - 1; i++) {
            const ch = cx.char(i);
            if (ch === 10 || ch === 13) return -1;
            if (ch === 92 && cx.char(i + 1) === closeChar) {
              return cx.addElement(cx.elt('InlineMath', pos, i + 2));
            }
          }
        }
        return -1;
      },
    },
  ],
};

const academicHighlightStyle = HighlightStyle.define([
  { tag: tags.heading, fontWeight: '700' },
  { tag: tags.strong, fontWeight: '700' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.monospace, fontFamily: 'var(--font-mono)' },
  { tag: tags.link, color: 'var(--accent)' },
  { tag: tags.special(tags.string), color: 'var(--accent)' },
  { tag: tags.meta, color: 'var(--text-faint)' },
  { tag: tags.processingInstruction, color: 'var(--text-faint)' },
]);

export function extractTocFromText(text: string): LiveTocHeading[] {
  const toc: LiveTocHeading[] = [];
  const lines = text.split('\n');
  let pos = 0;
  let activeFence: { char: string; len: number } | null = null;
  let inFrontmatter = false;
  let counter = 0;

  // Detect validated frontmatter
  const fmMatch = text.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  const hasValidFm = Boolean(fmMatch && /^[A-Za-z0-9_-]+\s*:/m.test(fmMatch[1]));

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (i === 0 && hasValidFm && trimmed === '---') {
      inFrontmatter = true;
      pos += line.length + 1;
      continue;
    }
    if (inFrontmatter) {
      if (trimmed === '---') inFrontmatter = false;
      pos += line.length + 1;
      continue;
    }
    const fm = trimmed.match(/^(`{3,}|~{3,})/);
    if (fm) {
      if (!activeFence) activeFence = { char: fm[1][0], len: fm[1].length };
      else if (activeFence.char === fm[1][0] && fm[1].length >= activeFence.len && trimmed === fm[1][0].repeat(fm[1].length)) {
        activeFence = null;
      }
      pos += line.length + 1;
      continue;
    }
    if (!activeFence) {
      const hm = line.match(/^\s{0,3}(?:>\s*)?(#{1,4})\s+(.+?)\s*#*$/);
      if (hm) {
        toc.push({
          id: `sec-${++counter}`,
          level: hm[1].length,
          text: hm[2].replace(/[*_`]/g, '').trim(),
          pos,
        });
      }
    }
    pos += line.length + 1;
  }
  return toc;
}

class WidgetLineNumberMarker extends GutterMarker {
  constructor(readonly label: string) {
    super();
  }
  eq(other: WidgetLineNumberMarker): boolean {
    return other.label === this.label;
  }
  toDOM(): Node {
    return document.createTextNode(this.label);
  }
}

function buildLineNumbersExtension(enabled: boolean): Extension {
  if (!enabled) return [];
  return [
    lineNumbers({
      domEventHandlers: {
        mousedown(view, line) {
          const targetLine = view.state.doc.lineAt(line.from);
          view.dispatch({
            selection: { anchor: targetLine.from },
            scrollIntoView: false,
          });
          view.focus();
          return true;
        },
      },
    }),
    highlightActiveLineGutter(),
    lineNumberWidgetMarker.of((view, widget, block) => {
      // Keep the rendered paper title/abstract frontmatter header visually clean without a gutter number
      if (widget instanceof FrontmatterWidget) return null;
      if (
        widget instanceof TableWidget ||
        widget instanceof DisplayMathWidget ||
        widget instanceof ImageWidget ||
        widget instanceof HrWidget
      ) {
        const ln = view.state.doc.lineAt(block.from).number;
        return new WidgetLineNumberMarker(String(ln));
      }
      return null;
    }),
  ];
}

// ==================== Public Controller Class ====================

export class LivePaperEditor {
  readonly view: EditorView;
  private readonly readOnlyCompartment = new Compartment();
  private readonly lineNumbersCompartment = new Compartment();
  private overlay: LiveOverlayConfig;
  private callbacks: LiveEditorCallbacks;
  private suppressDocChange = false;
  private destroyed = false;
  private wasComposing = false;
  private lastAnchorKey = '';
  private lastActiveMathKey = '';
  private lastCursorLineKey = '';
  private readonly onDomClick: (e: MouseEvent) => void;
  private resizeObserver: ResizeObserver | null = null;
  private lastObservedWidth = 0;

  constructor(
    parent: HTMLElement,
    initialContent: string,
    initialOverlay: LiveOverlayConfig,
    callbacks: LiveEditorCallbacks,
  ) {
    this.overlay = initialOverlay;
    this.callbacks = callbacks;

    this.view = new EditorView({
      state: this.createEditorState(initialContent, initialOverlay),
      parent,
    });

    // Keep CM6's heightMap synchronized whenever paper width changes (pane resize, sidebar toggle) or fonts finish loading
    if (typeof ResizeObserver !== 'undefined') {
      this.lastObservedWidth = Math.round(parent.getBoundingClientRect().width);
      this.resizeObserver = new ResizeObserver((entries) => {
        if (this.destroyed) return;
        const w = Math.round(entries[0]?.contentRect.width ?? parent.getBoundingClientRect().width);
        if (w > 0 && w !== this.lastObservedWidth) {
          this.lastObservedWidth = w;
          this.view.requestMeasure();
        }
      });
      this.resizeObserver.observe(parent);
    }
    if (typeof document !== 'undefined' && 'fonts' in document) {
      document.fonts.ready.then(() => {
        if (!this.destroyed) this.view.requestMeasure();
      });
    }

    // Reliable outer DOM click handler (NOT swallowed by CM6 WidgetType.ignoreEvent!)
    // Deliberately decouples normal .tc-ins click (places cursor cleanly for editing!)
    // from .tc-del click / Alt+Click .tc-ins (opens Accept/Reject popover!)
    this.onDomClick = (e: MouseEvent) => {
      if (this.destroyed) return;
      const target = e.target as HTMLElement;

      const delEl = target.closest<HTMLElement>('.tc-del');
      if (delEl && delEl.dataset.revId) {
        e.stopPropagation();
        this.callbacks.onRevisionClick(delEl.dataset.revId, delEl.getBoundingClientRect());
        return;
      }

      const insEl = target.closest<HTMLElement>('.tc-ins');
      if (insEl && insEl.dataset.revId && e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        this.callbacks.onRevisionClick(insEl.dataset.revId, insEl.getBoundingClientRect());
        return;
      }

      const hl = target.closest<HTMLElement>('.mdr-hl, .mdr-del-pin');
      if (hl && hl.dataset.commentId && (hl.classList.contains('mdr-del-pin') || this.view.state.selection.main.empty)) {
        this.callbacks.onCommentClick(hl.dataset.commentId);
      }
    };
    this.view.dom.addEventListener('click', this.onDomClick);

    this.callbacks.onTocChange(extractTocFromText(initialContent));
    const initFv = this.view.state.field(liveDecoField);
    this.callbacks.onAnchoredCommentsChange(initFv.anchoredIds, initFv.deletedPinIds, initFv.anchorMap);
    this.emitCursorLine(this.view.state);
  }

  private createEditorState(content: string, overlay: LiveOverlayConfig): EditorState {
    const extensions: Extension[] = [
      history(),
      keymap.of([
        {
          key: 'Mod-s',
          run: () => {
            this.callbacks.onSaveShortcut();
            return true;
          },
        },
        {
          key: 'Mod-b',
          run: () => {
            if (!this.overlay.readOnly) this.toggleWrap('**');
            return true;
          },
        },
        {
          key: 'Mod-i',
          run: () => {
            if (!this.overlay.readOnly) this.toggleWrap('*');
            return true;
          },
        },
        {
          key: 'Mod-Shift-m',
          run: () => {
            if (!this.overlay.readOnly) this.insertAcademicSnippet('math-inline');
            return true;
          },
        },
        {
          key: 'Mod-Alt-m',
          run: () => {
            this.emitSelection(this.view);
            this.callbacks.onCommentShortcut();
            return true;
          },
        },
        {
          key: 'Mod-f',
          run: () => {
            this.callbacks.onFindShortcut?.(false);
            return true;
          },
        },
        {
          key: 'Mod-h',
          run: () => {
            this.callbacks.onFindShortcut?.(true);
            return true;
          },
        },
        {
          key: 'Mod-Shift-o',
          run: () => {
            this.callbacks.onToggleTocShortcut?.();
            return true;
          },
        },
        {
          key: 'Mod-=',
          run: () => {
            this.callbacks.onZoomShortcut?.('in');
            return true;
          },
        },
        {
          key: 'Mod-+',
          run: () => {
            this.callbacks.onZoomShortcut?.('in');
            return true;
          },
        },
        {
          key: 'Mod--',
          run: () => {
            this.callbacks.onZoomShortcut?.('out');
            return true;
          },
        },
        {
          key: 'Mod-0',
          run: () => {
            this.callbacks.onZoomShortcut?.('reset');
            return true;
          },
        },
        ...defaultKeymap,
        ...historyKeymap,
      ]),
      markdown({ base: markdownLanguage, extensions: [latexMathMarkdownExtension] }),
      syntaxHighlighting(academicHighlightStyle),
      EditorView.lineWrapping,
      this.lineNumbersCompartment.of(buildLineNumbersExtension(overlay.showLineNumbers)),
      this.readOnlyCompartment.of(EditorState.readOnly.of(overlay.readOnly)),
      overlayField.init(() => overlay),
      composingField,
      liveDecoField,
      searchHighlightField,
      EditorView.domEventHandlers({
        compositionstart: (_e, view) => {
          this.wasComposing = true;
          view.dispatch({ effects: setComposingEffect.of(true) });
          return false;
        },
        compositionend: (_e, view) => {
          // Ensure cancelling CJK IME via Esc (with zero docChanged!) still clears composingField reliably
          window.setTimeout(() => {
            if (this.destroyed || view.composing) return;
            if (this.wasComposing || view.state.field(composingField)) {
              this.wasComposing = false;
              view.dispatch({ effects: setComposingEffect.of(false) });
              const latestVal = view.state.field(liveDecoField);
              this.callbacks.onCompositionEnd(view.state.doc.toString(), latestVal.revisions);
              this.callbacks.onTocChange(extractTocFromText(view.state.doc.toString()));
            }
          }, 0);
          return false;
        },
        mouseup: (_e, view) => {
          window.setTimeout(() => {
            if (!this.destroyed) this.emitSelection(view);
          }, 15);
          return false;
        },
      }),
      EditorView.updateListener.of((update: ViewUpdate) => {
        if (this.destroyed) return;
        const composingNow = update.view.composing;
        const decoVal = update.state.field(liveDecoField);

        // Defer clearing composingField to a microtask instead of dispatching synchronously inside updateListener
        if (this.wasComposing && !composingNow) {
          this.wasComposing = false;
          if (update.state.field(composingField)) {
            queueMicrotask(() => {
              if (this.destroyed || update.view.composing) return;
              if (update.view.state.field(composingField)) {
                update.view.dispatch({ effects: setComposingEffect.of(false) });
                const latestVal = update.view.state.field(liveDecoField);
                this.callbacks.onCompositionEnd(update.view.state.doc.toString(), latestVal.revisions);
                this.callbacks.onTocChange(extractTocFromText(update.view.state.doc.toString()));
              }
            });
            return;
          }
        }

        if (update.docChanged && !this.suppressDocChange) {
          const text = update.state.doc.toString();
          this.callbacks.onDocChange(text, decoVal.revisions, composingNow);
          if (!composingNow) {
            this.callbacks.onTocChange(extractTocFromText(text));
          }
        }

        // Sync anchored comments & deleted-text pins
        const key =
          Array.from(decoVal.anchorMap.entries())
            .sort((a, b) => a[0].localeCompare(b[0]))
            .map(([id, a]) => `${id}:${a.kind}:${a.from}`)
            .join('|');
        if (key !== this.lastAnchorKey) {
          this.lastAnchorKey = key;
          this.callbacks.onAnchoredCommentsChange(decoVal.anchoredIds, decoVal.deletedPinIds, decoVal.anchorMap);
        }

        // Sync zero-layout-shift floating formula preview dock
        const mathKey = decoVal.activeMath ? `${decoVal.activeMath.displayMode ? 'D' : 'I'}:${decoVal.activeMath.expr}` : '';
        if (mathKey !== this.lastActiveMathKey) {
          this.lastActiveMathKey = mathKey;
          this.callbacks.onActiveMathChange(decoVal.activeMath);
        }

        // Sync live cursor line number in status bar
        if (update.selectionSet || update.docChanged) {
          this.emitCursorLine(update.state);
        }
      }),
    ];

    let initialAnchor = 0;
    const fmMatch = content.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n)+/);
    if (fmMatch && fmMatch[0].length < content.length) {
      initialAnchor = fmMatch[0].length;
    }
    return EditorState.create({ doc: content, selection: { anchor: initialAnchor }, extensions });
  }

  private emitCursorLine(state: EditorState) {
    if (!this.callbacks.onCursorLineChange) return;
    const head = state.selection.main.head;
    const line = state.doc.lineAt(Math.max(0, Math.min(head, state.doc.length))).number;
    const total = state.doc.lines;
    const key = `${line}/${total}`;
    if (key !== this.lastCursorLineKey) {
      this.lastCursorLineKey = key;
      this.callbacks.onCursorLineChange(line, total);
    }
  }

  private emitSelection(view: EditorView) {
    const sel = view.state.selection.main;
    if (sel.empty) {
      this.callbacks.onSelectionChange(null);
      return;
    }
    const rawQuote = view.state.sliceDoc(sel.from, sel.to).trim();
    if (!rawQuote) {
      this.callbacks.onSelectionChange(null);
      return;
    }
    const docText = view.state.doc.toString();
    const prefix = docText.slice(Math.max(0, sel.from - 36), sel.from);
    const suffix = docText.slice(sel.to, Math.min(docText.length, sel.to + 36));
    const lineHint = view.state.doc.lineAt(sel.from).number;

    let headingContext = '';
    for (let ln = lineHint; ln >= 1; ln--) {
      const hm = view.state.doc.line(ln).text.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*$/);
      if (hm) {
        headingContext = hm[1].replace(/[*_`]/g, '').trim();
        break;
      }
    }

    const startCoords = view.coordsAtPos(sel.from);
    const endCoords = view.coordsAtPos(sel.to);
    const top = Math.min(startCoords?.top ?? 120, endCoords?.top ?? 120);
    const bottom = Math.max(startCoords?.bottom ?? 140, endCoords?.bottom ?? 140);
    const left = Math.min(startCoords?.left ?? 120, endCoords?.left ?? 120);
    const right = Math.max(startCoords?.right ?? 220, endCoords?.right ?? 220);
    const rect = new DOMRect(left, top, Math.max(20, right - left), Math.max(16, bottom - top));

    this.callbacks.onSelectionChange({
      from: sel.from,
      to: sel.to,
      quote: rawQuote,
      prefix,
      suffix,
      headingContext,
      lineHint,
      rect,
    });
  }

  getContent(): string {
    return this.view.state.doc.toString();
  }

  getRevisions(): RevisionHunk[] {
    return this.view.state.field(liveDecoField).revisions;
  }

  setDocument(
    content: string,
    overlay: LiveOverlayConfig,
    options?: { resetHistory?: boolean; preserveSelection?: boolean },
  ) {
    this.overlay = overlay;

    // Reset full EditorState (fresh undo history!) when switching to a different file!
    if (options?.resetHistory) {
      this.suppressDocChange = true;
      try {
        this.view.setState(this.createEditorState(content, overlay));
      } finally {
        this.suppressDocChange = false;
      }
      this.callbacks.onTocChange(extractTocFromText(content));
      const fv = this.view.state.field(liveDecoField);
      this.callbacks.onAnchoredCommentsChange(fv.anchoredIds, fv.deletedPinIds, fv.anchorMap);
      this.lastCursorLineKey = '';
      this.emitCursorLine(this.view.state);
      return;
    }

    const current = this.view.state.doc.toString();
    const effects: StateEffect<unknown>[] = [
      setOverlayEffect.of(overlay),
      this.lineNumbersCompartment.reconfigure(buildLineNumbersExtension(overlay.showLineNumbers)),
      this.readOnlyCompartment.reconfigure(EditorState.readOnly.of(overlay.readOnly)),
    ];

    if (current !== content) {
      this.suppressDocChange = true;
      try {
        const curSel = this.view.state.selection.main;
        const clampedAnchor = Math.min(curSel.anchor, content.length);
        const clampedHead = Math.min(curSel.head, content.length);
        this.view.dispatch({
          changes: { from: 0, to: current.length, insert: content },
          selection: options?.preserveSelection ? { anchor: clampedAnchor, head: clampedHead } : { anchor: 0 },
          annotations: Transaction.addToHistory.of(false),
          effects,
        });
      } finally {
        this.suppressDocChange = false;
      }
      this.callbacks.onTocChange(extractTocFromText(content));
    } else {
      this.view.dispatch({ effects });
    }
  }

  updateOverlay(partial: Partial<LiveOverlayConfig>) {
    const prevShowLn = this.overlay.showLineNumbers;
    this.overlay = { ...this.overlay, ...partial };
    const effects: StateEffect<unknown>[] = [
      setOverlayEffect.of(this.overlay),
      this.readOnlyCompartment.reconfigure(EditorState.readOnly.of(this.overlay.readOnly)),
    ];
    if (this.overlay.showLineNumbers !== prevShowLn) {
      effects.push(this.lineNumbersCompartment.reconfigure(buildLineNumbersExtension(this.overlay.showLineNumbers)));
    }
    this.view.dispatch({ effects });
    if (this.overlay.showLineNumbers !== prevShowLn) {
      this.view.requestMeasure();
    }
  }

  scrollToPos(pos: number, center = true) {
    const clamped = Math.max(0, Math.min(pos, this.view.state.doc.length));
    this.view.dispatch({
      effects: EditorView.scrollIntoView(clamped, { y: center ? 'center' : 'start', yMargin: 28 }),
    });
  }

  scrollToLine(lineNum: number, center = true) {
    if (!lineNum || lineNum < 1) return;
    const clampedLine = Math.max(1, Math.min(lineNum, this.view.state.doc.lines));
    this.scrollToPos(this.view.state.doc.line(clampedLine).from, center);
  }

  getCommentAnchorMap(): Map<string, ResolvedCommentAnchor> {
    return this.view.state.field(liveDecoField).anchorMap;
  }

  getSelectedText(): string {
    const sel = this.view.state.selection.main;
    if (sel.empty) return '';
    return this.view.state.sliceDoc(sel.from, sel.to);
  }

  getPosDocTop(pos: number): number {
    const clamped = Math.max(0, Math.min(pos, this.view.state.doc.length));
    return this.view.lineBlockAt(clamped).top;
  }

  getViewportTopAnchor(scroller: HTMLElement): { line: number; fraction: number } {
    if (scroller.scrollTop <= 8) return { line: 1, fraction: 0 };
    const scRect = scroller.getBoundingClientRect();
    const hostRect = this.view.dom.getBoundingClientRect();
    const hostTopInScroller = hostRect.top - scRect.top + scroller.scrollTop;
    const probeY = Math.max(0, scroller.scrollTop - hostTopInScroller + 28);
    const block = this.view.lineBlockAtHeight(probeY);
    const lineObj = this.view.state.doc.lineAt(Math.max(0, Math.min(block.from, this.view.state.doc.length)));
    const fraction = block.height > 0 ? Math.max(0, Math.min(1, (probeY - block.top) / block.height)) : 0;
    return { line: lineObj.number, fraction };
  }

  scrollToSourceAnchor(scroller: HTMLElement, line: number, fraction = 0) {
    if (line <= 1 && fraction <= 0.02) {
      scroller.scrollTop = 0;
      return;
    }
    const clampedLine = Math.max(1, Math.min(Math.round(line), this.view.state.doc.lines));
    const pos = this.view.state.doc.line(clampedLine).from;
    const block = this.view.lineBlockAt(pos);
    const scRect = scroller.getBoundingClientRect();
    const hostRect = this.view.dom.getBoundingClientRect();
    const hostTopInScroller = hostRect.top - scRect.top + scroller.scrollTop;
    const targetTop = Math.max(0, Math.round(hostTopInScroller + block.top + fraction * block.height - 28));
    scroller.scrollTop = targetTop;
  }

  getPosViewportRect(pos: number): DOMRect | null {
    const clamped = Math.max(0, Math.min(pos, this.view.state.doc.length));
    const c = this.view.coordsAtPos(clamped);
    if (!c) return null;
    return new DOMRect(c.left, c.top, Math.max(2, c.right - c.left), Math.max(14, c.bottom - c.top));
  }

  setSearchMatches(matches: Array<{ from: number; to: number }>, activeIndex: number, scrollToActive = false) {
    const effects: StateEffect<unknown>[] = [setSearchEffect.of({ matches, activeIndex })];
    const active = activeIndex >= 0 && activeIndex < matches.length ? matches[activeIndex] : null;
    if (scrollToActive && active) {
      const clampedFrom = Math.max(0, Math.min(active.from, this.view.state.doc.length));
      effects.push(EditorView.scrollIntoView(clampedFrom, { y: 'center', yMargin: 48 }));
    }
    this.view.dispatch({ effects });
  }

  replaceRange(from: number, to: number, insert: string) {
    if (this.overlay.readOnly) return;
    const len = this.view.state.doc.length;
    const f = Math.max(0, Math.min(from, len));
    const t = Math.max(f, Math.min(to, len));
    this.view.dispatch({
      changes: { from: f, to: t, insert },
      selection: { anchor: f, head: f + insert.length },
      scrollIntoView: true,
    });
  }

  replaceAllRanges(changes: Array<{ from: number; to: number; insert: string }>) {
    if (this.overlay.readOnly || changes.length === 0) return;
    this.view.dispatch({ changes });
  }

  scrollToComment(comment: ReviewCommentUI) {
    const resolved = resolveCommentAnchorInMarkdown(this.getContent(), comment, this.getRevisions());
    this.scrollToPos(resolved.from, true);
  }

  scrollToRevision(revId: string) {
    const h = this.getRevisions().find((r) => r.id === revId);
    if (h) {
      this.scrollToPos(h.newStart, true);
    }
  }

  toggleWrap(marker: string) {
    const sel = this.view.state.selection.main;
    const len = marker.length;
    const doc = this.view.state.doc;
    const selected = doc.sliceString(sel.from, sel.to);

    // Unwrap if already wrapped outside or inside selection
    if (
      sel.from >= len &&
      sel.to + len <= doc.length &&
      doc.sliceString(sel.from - len, sel.from) === marker &&
      doc.sliceString(sel.to, sel.to + len) === marker
    ) {
      this.view.dispatch({
        changes: [
          { from: sel.from - len, to: sel.from, insert: '' },
          { from: sel.to, to: sel.to + len, insert: '' },
        ],
        selection: { anchor: sel.from - len, head: sel.to - len },
      });
      this.view.focus();
      return;
    }

    if (selected.startsWith(marker) && selected.endsWith(marker) && selected.length >= len * 2) {
      const inner = selected.slice(len, -len);
      this.view.dispatch({
        changes: { from: sel.from, to: sel.to, insert: inner },
        selection: { anchor: sel.from, head: sel.from + inner.length },
      });
      this.view.focus();
      return;
    }

    const placeholder = marker === '**' ? lt('加粗文本', 'bold text') : lt('斜体文本', 'italic text');
    const body = selected || placeholder;
    this.view.dispatch({
      changes: { from: sel.from, to: sel.to, insert: `${marker}${body}${marker}` },
      selection: { anchor: sel.from + len, head: sel.from + len + body.length },
    });
    this.view.focus();
  }

  insertAcademicSnippet(kind: string, customCiteKey?: string) {
    if (kind === 'bold') {
      this.toggleWrap('**');
      return;
    }
    if (kind === 'italic') {
      this.toggleWrap('*');
      return;
    }

    const sel = this.view.state.selection.main;
    const selected = this.view.state.sliceDoc(sel.from, sel.to);
    let insert = '';
    let anchorOff = 0;
    let headOff = 0;

    switch (kind) {
      case 'h2':
        insert = `\n## ${selected || lt('二级标题', 'Section Heading')}\n`;
        anchorOff = 4;
        headOff = insert.length - 1;
        break;
      case 'h3':
        insert = `\n### ${selected || lt('三级标题', 'Subsection Heading')}\n`;
        anchorOff = 5;
        headOff = insert.length - 1;
        break;
      case 'math-inline':
        insert = `$${selected || '\\Delta E'}$`;
        anchorOff = 1;
        headOff = insert.length - 1;
        break;
      case 'math-block':
        insert = `\n$$\n${selected || '\\mathcal{L}(\\theta) = \\frac{1}{N} \\sum_{i=1}^{N} \\ell(f_\\theta(x_i), y_i)'}\n$$\n`;
        anchorOff = 4;
        headOff = insert.length - 4;
        break;
      case 'cite': {
        const key = customCiteKey || selected || Object.keys(this.overlay.bibliography)[0] || 'author2024';
        insert = `[@${key}]`;
        anchorOff = 2;
        headOff = insert.length - 1;
        break;
      }
      case 'table':
        insert = lt(
          `\n| 方法 | 指标 A | 指标 B |\n| --- | --- | --- |\n| Baseline | 0.00 | 0.00 |\n| Ours | 0.00 | 0.00 |\n`,
          `\n| Method | Metric A | Metric B |\n| --- | ---: | ---: |\n| Baseline | 0.00 | 0.00 |\n| Ours | 0.00 | 0.00 |\n`,
        );
        anchorOff = 1;
        headOff = insert.length - 1;
        break;
      case 'footnote': {
        // Auto-increment footnote number and append definition cleanly at document end without breaking current paragraph!
        const docText = this.getContent();
        let maxNum = 0;
        for (const m of docText.matchAll(/\[\^(\d+)\]/g)) {
          const v = Number(m[1]);
          if (v > maxNum) maxNum = v;
        }
        const nextNum = maxNum + 1;
        const ref = `[^${nextNum}]`;
        const def = `${docText.endsWith('\n') ? '\n' : '\n\n'}[^${nextNum}]: ${lt('注释说明内容', 'Footnote text')}\n`;
        this.view.dispatch({
          changes: [
            { from: sel.from, to: sel.to, insert: ref },
            { from: docText.length, to: docText.length, insert: def },
          ],
          selection: { anchor: sel.from + ref.length },
          scrollIntoView: true,
        });
        this.view.focus();
        return;
      }
      default:
        return;
    }

    this.view.dispatch({
      changes: { from: sel.from, to: sel.to, insert },
      selection: selected
        ? { anchor: sel.from + insert.length }
        : { anchor: sel.from + anchorOff, head: sel.from + headOff },
      scrollIntoView: true,
    });
    this.view.focus();
  }

  requestMeasure() {
    if (!this.destroyed) {
      this.view.requestMeasure();
    }
  }

  destroy() {
    this.destroyed = true;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.view.dom.removeEventListener('click', this.onDomClick);
    this.view.destroy();
  }
}
