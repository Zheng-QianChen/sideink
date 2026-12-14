import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import katex from 'katex';
import { z } from 'zod';
import { computeRevisions } from '../shared/diff-engine.js';
import {
  annotateRevisionBlocks,
  applyCommentHighlights,
  applySearchHighlightsInContainer,
  buildTrackChangesMarkdown,
  clearSearchHighlightsInContainer,
  describeImageRegionUi,
  enhanceReadModeFigures,
  imageRefsMatch,
  renderAcademicMarkdown,
  type BibEntryUI,
  type ImageAnchorUI,
  type ReviewCommentUI,
  type RevisionHunkUI,
} from './markdown-renderer.js';
import {
  LivePaperEditor,
  extractTocFromText,
  resolveCommentAnchorInMarkdown,
  setLiveEditorLanguage,
  type LiveOverlayConfig,
  type LiveTocHeading,
  type ResolvedCommentAnchor,
} from './live-editor.js';
import { getDict, resolveUiLanguage, type LangPref, type ResolvedLang } from './i18n.js';
import {
  AI_DEFAULT_COLOR,
  REVIEWER_PALETTE,
  buildAuthorColorMap,
  getCanonicalAiAuthorName,
  getPaletteEntry,
  isAiReviewerName,
  isValidReviewerColorKey,
  normalizeAuthorName,
  resolveCommentColorKey,
  type CommentColorMode,
  type ReviewerColorKey,
} from './reviewer-colors.js';

interface MarkdownFileItemUI {
  path: string;
  name: string;
  relPath: string;
  mtimeMs: number;
  openComments: number;
  hasPendingChanges: boolean;
}

interface HistoryItemUI {
  id: string;
  createdAt: string;
  label: string;
  length: number;
}

interface UiPrefsUI {
  zoomPercent: number;
  fontSerif: boolean;
  showLineNumbers?: boolean;
  commentColorMode?: CommentColorMode;
  reviewerColors?: Record<string, string>;
  currentAuthor?: string;
  aiAuthorName?: string;
  aiReviewerColor?: string;
  markupTheme: 'word-red' | 'red-blue';
  uiTheme?: 'auto' | 'light' | 'dark';
  language?: LangPref;
  latexCommentStyle?: 'percent' | 'todonotes';
  defaultExportComments?: boolean;
  defaultExportTrackChanges?: boolean;
  aiResolveAfterEdit?: boolean;
}

interface DocumentPayload {
  empty: boolean;
  filePath: string | null;
  fileName: string | null;
  workspaceRoot: string;
  mtimeMs?: number;
  sidecarMtimeMs?: number;
  content?: string;
  baseline?: { content: string; updatedAt: string; label: string };
  history?: HistoryItemUI[];
  frontmatter?: Record<string, string>;
  revisions?: RevisionHunkUI[];
  comments?: ReviewCommentUI[];
  bibliography?: Record<string, BibEntryUI>;
  images?: Record<string, string>;
  imageVersions?: Record<string, string>;
  files: MarkdownFileItemUI[];
  recentFiles: string[];
  uiPrefs?: UiPrefsUI;
}

interface SaveLightResponse {
  conflict: boolean;
  currentMtimeMs?: number;
  mtimeMs?: number;
  sidecarMtimeMs?: number;
  baseline?: { content: string; updatedAt: string; label: string };
  revisions?: RevisionHunkUI[];
  preservedPriorBaseline?: boolean;
}

type ViewMode = 'all' | 'final' | 'original';
type EditorMode = 'live' | 'review' | 'source';
type MarkupTheme = 'word-red' | 'red-blue';
type RightTab = 'all' | 'comments' | 'revisions';
type CommentCategory = ReviewCommentUI['category'];

const CATEGORY_BADGES: Record<CommentCategory, string> = {
  revision: 'amber',
  polish: 'orange',
  citation: 'blue',
  question: 'purple',
  praise: 'green',
};

function safeCategory(cat: string): CommentCategory {
  return Object.prototype.hasOwnProperty.call(CATEGORY_BADGES, cat) ? (cat as CommentCategory) : 'revision';
}

function getCategoryMeta(cat: CommentCategory): { label: string; badge: string } {
  return { label: t().catLabels[cat], badge: CATEGORY_BADGES[cat] };
}

interface BridgeBootstrapConfig {
  token: string;
  initialOpen?: { filePath?: string | null; workspaceRoot?: string; viewMode?: ViewMode } | null;
}

declare global {
  interface Window {
    __MD_REVIEW_BRIDGE__?: BridgeBootstrapConfig;
  }
}

const bridgeConfig: BridgeBootstrapConfig | null =
  typeof window !== 'undefined' && window.__MD_REVIEW_BRIDGE__?.token
    ? window.__MD_REVIEW_BRIDGE__
    : null;
const isStandaloneBrowserMode = Boolean(bridgeConfig);

const app = isStandaloneBrowserMode
  ? null
  : new App(
      { name: 'Sideink', version: '0.9.0' },
      { availableDisplayModes: ['inline', 'fullscreen'] },
      { autoResize: false },
    );

const state = {
  doc: null as DocumentPayload | null,
  loadedFilePath: null as string | null,
  viewMode: 'all' as ViewMode,
  editorMode: 'live' as EditorMode,
  markupTheme: 'word-red' as MarkupTheme,
  uiTheme: 'auto' as 'auto' | 'light' | 'dark',
  hostTheme: null as 'light' | 'dark' | null,
  languagePref: 'auto' as LangPref,
  resolvedLang: resolveUiLanguage('auto') as ResolvedLang,
  zoomPercent: 100,
  prefsLoaded: false,
  trackChanges: true,
  autoSave: true,
  rightTab: 'all' as RightTab,
  showResolved: false,
  fontSerif: true,
  showLineNumbers: true,
  commentColorMode: 'author' as CommentColorMode,
  reviewerColors: {} as Record<string, string>,
  currentAuthor: '' as string,
  aiAuthorName: '' as string,
  aiReviewerColor: AI_DEFAULT_COLOR as ReviewerColorKey,
  authorFilter: null as string | null,
  colorPickerAuthor: null as string | null,
  cursorLine: 1,
  totalLines: 1,
  tocOpen: false,
  reviewOpen: window.innerWidth >= 920,
  activeCommentId: null as string | null,
  activeRevId: null as string | null,
  replyingCommentId: null as string | null,
  editingCommentId: null as string | null,
  selectedCommentIds: new Set<string>(),
  anchoredCommentIds: new Set<string>(),
  deletedPinIds: new Set<string>(),
  commentAnchorOrder: new Map<string, number>(),
  toc: [] as LiveTocHeading[],
  tocFilter: '' as string,
  activeTocId: null as string | null,
  marginSync: true,
  hoveredCardKey: null as string | null,
  findOpen: false,
  replaceOpen: false,
  findQuery: '' as string,
  replaceQuery: '' as string,
  findCase: false,
  findWord: false,
  findRegex: false,
  findMatches: [] as Array<{ from: number; to: number }>,
  findActiveIdx: -1,
  reviewSearchMarks: [] as HTMLElement[],
  manualReviewScrollUntil: 0,
  draftContent: '' as string,
  liveRevisions: [] as RevisionHunkUI[],
  dirty: false,
  saving: false,
  pendingSave: false,
  hunkBusy: false,
  rejectAllArmed: false,
  hasConflict: false,
  isComposing: false,
  canMessage: false,
  canUpdateContext: false,
  isAntigravityHost: false,
  displayMode: 'inline' as 'inline' | 'fullscreen' | 'pip',
  canFullscreen: false,
  pendingSelection: null as {
    quote: string;
    prefix: string;
    suffix: string;
    headingContext: string;
    lineHint: number;
    rect: DOMRect;
  } | null,
  composerCategory: 'revision' as CommentCategory,
  imageVersions: {} as Record<string, string>,
  figModal: {
    open: false,
    rawSrc: '',
    tool: 'rect' as 'rect' | 'point',
    draft: null as { kind: 'rect' | 'point'; x: number; y: number; w: number; h: number } | null,
    dragging: false,
    startX: 0,
    startY: 0,
    category: 'revision' as CommentCategory,
    focusCommentId: null as string | null,
    imageMtimeMs: 0,
  },
  lastMtimeMs: 0,
  lastSidecarMtimeMs: 0,
  staleOnDisk: false,
  loading: false,
  loadSeq: 0,
  lastRequestedOpenKey: '' as string,
};

let liveEditor: LivePaperEditor | null = null;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

let toastTimer: number | null = null;
let autoSaveTimer: number | null = null;
let sidebarSyncTimer: number | null = null;
let prefsSaveTimer: number | null = null;
let pollIntervalId: number | null = null;
let rejectConfirmTimer: number | null = null;
let connectorRafId: number | null = null;
let activeSavePromise: Promise<boolean> | null = null;
let bridgeEventSource: EventSource | null = null;
const inflightImageRequests = new Map<
  string,
  Promise<{ ok: boolean; dataUri?: string; reason?: string; mtimeMs?: number; sizeBytes?: number; incomplete?: boolean }>
>();

function t() {
  return getDict(state.resolvedLang);
}

function applyEffectiveTheme() {
  let resolved: 'light' | 'dark';
  if (state.uiTheme === 'light' || state.uiTheme === 'dark') {
    resolved = state.uiTheme;
  } else if (state.hostTheme) {
    resolved = state.hostTheme;
  } else {
    resolved = window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  document.documentElement.setAttribute('data-theme', resolved);
  if (app && state.uiTheme === 'auto' && state.hostTheme) {
    applyDocumentTheme(state.hostTheme);
  }
}

function applyStaticI18n() {
  const d = t();
  document.documentElement.lang = state.resolvedLang;
  setLiveEditorLanguage(state.resolvedLang);
  const setTxt = (id: string, val: string) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  };
  document.querySelectorAll<HTMLButtonElement>('[data-editor-mode]').forEach((b) => {
    const m = b.dataset.editorMode;
    b.textContent = m === 'live' ? d.modeLive : m === 'review' ? d.modeReview : d.modeSource;
  });
  document.querySelectorAll<HTMLButtonElement>('[data-view-mode]').forEach((b) => {
    const m = b.dataset.viewMode;
    b.textContent = m === 'all' ? d.viewAll : m === 'final' ? d.viewFinal : d.viewOriginal;
  });
  setTxt('moreMenuLabel', d.optionsBtn);
  setTxt('secDisplayTitle', d.secDisplay);
  setTxt('langOptLabel', d.optLang);
  setTxt('uiThemeOptLabel', d.optUiTheme);
  setTxt('fontOptLabel', d.optSerif);
  setTxt('lineNumbersOptLabel', d.optLineNumbers);
  setTxt('markupOptLabel', d.optMarkupTheme);
  setTxt('commentColorOptLabel', d.optCommentColor);
  setTxt('aiRoleOptLabel', d.optAiRole);
  setTxt('composerAuthorLabel', d.composerAuthorLabel);
  setTxt('autoSaveOptLabel', d.optAutoSave);
  setTxt('refreshOptLabel', d.optRefresh);
  setTxt('secBaselineTitle', d.secBaseline);
  setTxt('saveBaselineOptLabel', d.optSaveBaseline);
  setTxt('secExportTitle', d.secExport);
  setTxt('expDocxTcLabel', d.expDocxTrackComments);
  setTxt('expDocxComLabel', d.expDocxComments);
  setTxt('expDocxCleanLabel', d.expDocxClean);
  setTxt('expTexInlineLabel', d.expTexInline);
  setTxt('expTexTodoLabel', d.expTexTodo);
  setTxt('expTexCleanLabel', d.expTexClean);
  setTxt('conflictMsgText', d.conflictMsg);
  setTxt('conflictForceSaveBtn', d.conflictOverwrite);
  setTxt('conflictReloadBtn', d.conflictReload);
  setTxt('tocTitleText', d.tocTitle);
  setTxt('tocBtnLabel', d.tocBtnLabel);
  setTxt('originalReadOnlyPill', d.readonlyPill);
  setTxt('toolbarHint', d.toolbarHint);
  setTxt('tabAllLabel', d.tabAllLabel);
  setTxt('tabCommentsLabel', d.tabCommentsLabel);
  setTxt('tabRevisionsLabel', d.tabRevisionsLabel);
  setTxt('showResolvedLabel', d.showResolved);
  setTxt('marginSyncLabel', state.marginSync ? d.marginSyncFollow : d.marginSyncList);
  setTxt('replaceOneBtn', d.btnReplace);
  setTxt('replaceAllBtn', d.btnReplaceAll);
  setTxt('commentShortcutHintText', d.commentShortcutHint);
  setTxt('openComposerLabel', d.addCommentPill);
  setTxt('composerSidecarHintText', d.composerSidecarHint);
  setTxt('composerCancelBtn', d.cancel);
  setTxt('composerSubmitBtn', d.saveComment);
  setTxt('revPopAcceptLabel', d.acceptHere);
  setTxt('revPopRejectLabel', d.rejectHere);
  setTxt('promptCopyModalTitle', d.copyModalTitle);
  setTxt('promptCopySelectBtn', d.selectAll);
  setTxt('promptCopyDoneBtn', d.close);
  setTxt('openPathBtn', d.openBtn);
  setTxt('fmtMathInlineLabel', d.toolbarMathInline);
  setTxt('fmtCiteLabel', d.toolbarCite);
  setTxt('fmtTableBtn', d.toolbarTable);
  setTxt('fmtFootnoteBtn', d.toolbarFootnote);
  setTxt('figToolRectBtn', d.figModalRect);
  setTxt('figToolPointBtn', d.figModalPoint);
  setTxt('figModalRefreshLabel', d.figModalRefresh);
  setTxt('figModalDragTip', d.figModalDragTip);
  setTxt('figAuthorLabel', d.composerAuthorLabel);
  setTxt('figModalSnapshotHint', d.figModalSnapshotHint);
  setTxt('figModalCancelBtn', d.cancel);
  setTxt('figModalSubmitBtn', d.figModalSave);

  document.querySelectorAll<HTMLButtonElement>('.cat-pill').forEach((p) => {
    const cat = safeCategory(p.dataset.cat || p.dataset.figCat || 'revision');
    const lbl = p.querySelector('.cat-lbl');
    if (lbl) lbl.textContent = d.catLabels[cat];
  });

  const pathInp = document.getElementById('manualPathInput') as HTMLInputElement | null;
  if (pathInp) pathInp.placeholder = d.pathPlaceholder;
  const citeInp = document.getElementById('citeSearchInput') as HTMLInputElement | null;
  if (citeInp) citeInp.placeholder = d.citeSearchPlaceholder;
  const compInp = document.getElementById('composerInput') as HTMLTextAreaElement | null;
  if (compInp) compInp.placeholder = d.composerPlaceholder;
  const authInp = document.getElementById('composerAuthorInput') as HTMLInputElement | null;
  if (authInp) authInp.placeholder = d.composerAuthorPlaceholder;
  const figInp = document.getElementById('figModalInput') as HTMLTextAreaElement | null;
  if (figInp) figInp.placeholder = d.figModalPlaceholder;
  const figAuthInp = document.getElementById('figAuthorInput') as HTMLInputElement | null;
  if (figAuthInp) figAuthInp.placeholder = d.composerAuthorPlaceholder;
  const tocInp = document.getElementById('tocFilterInput') as HTMLInputElement | null;
  if (tocInp) tocInp.placeholder = d.tocFilterPlaceholder;
  const findInp = document.getElementById('findInput') as HTMLInputElement | null;
  if (findInp) findInp.placeholder = d.findPlaceholder;
  const repInp = document.getElementById('replaceInput') as HTMLInputElement | null;
  if (repInp) repInp.placeholder = d.replacePlaceholder;
  const findBtn = document.getElementById('openFindBtn');
  if (findBtn) findBtn.title = d.findBtnTitle;
  const lnBtn = document.getElementById('toggleLineNumbersBtn');
  if (lnBtn) lnBtn.title = d.lineNumBtnTitle;
  const syncBtn = document.getElementById('marginSyncToggleBtn');
  if (syncBtn) syncBtn.title = d.marginSyncTitle;
  const caseBtn = document.getElementById('findCaseBtn');
  if (caseBtn) caseBtn.title = d.findCaseTitle;
  const wordBtn = document.getElementById('findWordBtn');
  if (wordBtn) wordBtn.title = d.findWordTitle;
  const regexBtn = document.getElementById('findRegexBtn');
  if (regexBtn) regexBtn.title = d.findRegexTitle;
}

function scheduleSaveUiPrefs() {
  if (prefsSaveTimer) window.clearTimeout(prefsSaveTimer);
  prefsSaveTimer = window.setTimeout(() => {
    callTool('review_save_prefs', {
      zoomPercent: state.zoomPercent,
      fontSerif: state.fontSerif,
      showLineNumbers: state.showLineNumbers,
      commentColorMode: state.commentColorMode,
      reviewerColors: state.reviewerColors,
      currentAuthor: state.currentAuthor,
      aiAuthorName: state.aiAuthorName,
      aiReviewerColor: state.aiReviewerColor,
      markupTheme: state.markupTheme,
      uiTheme: state.uiTheme,
      language: state.languagePref,
    }).catch(() => {});
  }, 350);
}

function applyZoom(nextPercent: number, options?: { persist?: boolean; toast?: boolean }) {
  const clamped = Math.max(60, Math.min(200, Math.round(nextPercent)));
  if (clamped === state.zoomPercent && !options?.toast) {
    document.documentElement.style.setProperty('--paper-scale', String(clamped / 100));
    ($('zoomSlider') as HTMLInputElement).value = String(clamped);
    $('zoomResetBtn').textContent = `${clamped}%`;
    return;
  }

  // Anchor reading position proportionally during zoom
  const scroller = state.editorMode === 'review' ? $('paperScroll') : $('liveScroll');
  const maxBefore = Math.max(1, scroller.scrollHeight - scroller.clientHeight);
  const ratio = scroller.scrollTop / maxBefore;

  state.zoomPercent = clamped;
  document.documentElement.style.setProperty('--paper-scale', String(clamped / 100));
  ($('zoomSlider') as HTMLInputElement).value = String(clamped);
  $('zoomResetBtn').textContent = `${clamped}%`;

  window.requestAnimationFrame(() => {
    liveEditor?.requestMeasure();
    const maxAfter = Math.max(1, scroller.scrollHeight - scroller.clientHeight);
    if (scroller.scrollTop > 0) {
      scroller.scrollTop = Math.round(ratio * maxAfter);
    }
    scheduleMarginSyncAndConnectors(true);
  });

  if (options?.persist !== false) scheduleSaveUiPrefs();
  if (options?.toast) showToast(bi(`页面缩放：${clamped}%`, `Zoom: ${clamped}%`), 1000);
}

function extractImageRefsClient(md: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    let s = raw.trim().replace(/^<|>$/g, '');
    s = s.replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, '').trim();
    if (!s || /^https?:\/\//i.test(s) || /^data:/i.test(s)) return;
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  };
  const mdRe = /!\[[^\]]*\]\(([^)\n]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = mdRe.exec(md)) !== null) add(m[1]);
  const htmlRe = /<img\b[^>]*\bsrc=["']([^"']+)["']/gi;
  while ((m = htmlRe.exec(md)) !== null) add(m[1]);
  return out;
}

function getLatestImageMtimeMs(rawSrc: string): number {
  const direct = state.imageVersions[rawSrc];
  if (direct) {
    const n = Number(direct.split(':')[0]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  for (const [k, v] of Object.entries(state.imageVersions)) {
    if (imageRefsMatch(k, rawSrc)) {
      const n = Number(v.split(':')[0]);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  return 0;
}

async function loadPaperImageOnDemand(
  rawSrc: string,
  options?: { force?: boolean; attempt?: number },
): Promise<{ ok: boolean; dataUri?: string; reason?: string; mtimeMs?: number; sizeBytes?: number; incomplete?: boolean }> {
  const doc = state.doc;
  if (!doc?.filePath) return { ok: false, reason: '未打开文档' };
  const key = `${doc.filePath}||${rawSrc}`;
  if (options?.force) {
    if (doc.images) delete doc.images[rawSrc];
    inflightImageRequests.delete(key);
  } else {
    const cached = doc.images?.[rawSrc];
    if (cached) return { ok: true, dataUri: cached };
    const existing = inflightImageRequests.get(key);
    if (existing) return existing;
  }

  const p = callTool<{
    ok: boolean;
    dataUri?: string;
    reason?: string;
    mtimeMs?: number;
    sizeBytes?: number;
    incomplete?: boolean;
  }>('review_load_image', {
    filePath: doc.filePath,
    imageSrc: rawSrc,
    workspaceRoot: doc.workspaceRoot,
  })
    .then(async (res) => {
      if (!res.ok && res.incomplete && (options?.attempt ?? 0) < 1) {
        await new Promise((r) => window.setTimeout(r, 350));
        return loadPaperImageOnDemand(rawSrc, { force: true, attempt: (options?.attempt ?? 0) + 1 });
      }
      if (res.ok && res.dataUri && state.doc?.filePath === doc.filePath) {
        if (!state.doc.images) state.doc.images = {};
        state.doc.images[rawSrc] = res.dataUri;
        if (typeof res.mtimeMs === 'number' && res.mtimeMs > 0) {
          state.imageVersions = {
            ...state.imageVersions,
            [rawSrc]: `${Math.round(res.mtimeMs)}:${res.sizeBytes || 0}`,
          };
        }
      }
      return res;
    })
    .catch((err) => ({ ok: false, reason: err instanceof Error ? err.message : String(err) }))
    .finally(() => {
      inflightImageRequests.delete(key);
    });

  inflightImageRequests.set(key, p);
  return p;
}

async function refreshSingleImage(
  rawSrc: string,
  options?: { silent?: boolean; triggerBtn?: HTMLElement | null },
): Promise<boolean> {
  const doc = state.doc;
  if (!doc?.filePath || !rawSrc) return false;
  options?.triggerBtn?.classList.add('is-spinning');
  try {
    const prevFp = state.imageVersions[rawSrc] || '';
    const res = await loadPaperImageOnDemand(rawSrc, { force: true });
    if (!res.ok || !res.dataUri) {
      if (!options?.silent) {
        showToast(bi(`刷新图片失败：${res.reason || rawSrc}`, `Failed to reload figure: ${res.reason || rawSrc}`), 3400);
      }
      return false;
    }

    // Ensure fingerprint changes on explicit refresh even if filesystem mtime granularity stayed equal
    const nextFp = res.mtimeMs
      ? `${Math.round(res.mtimeMs)}:${res.sizeBytes || 0}`
      : `r:${Date.now()}`;
    state.imageVersions = {
      ...state.imageVersions,
      [rawSrc]: nextFp === prevFp ? `${nextFp}:r${Date.now()}` : nextFp,
    };
    if (state.doc?.images) {
      // Also update any alias keys pointing to the same image reference
      for (const k of Object.keys(state.doc.images)) {
        if (k !== rawSrc && imageRefsMatch(k, rawSrc)) {
          state.doc.images[k] = res.dataUri;
          state.imageVersions[k] = state.imageVersions[rawSrc];
        }
      }
    }

    if (state.editorMode === 'review') {
      const pb = document.getElementById('paperBody');
      if (pb) {
        let updatedAny = false;
        const imgs = Array.from(pb.querySelectorAll<HTMLImageElement>('img[data-raw-src], img[data-pending-src]'));
        for (const img of imgs) {
          const srcAttr = img.dataset.rawSrc || img.dataset.pendingSrc || '';
          if (srcAttr === rawSrc || imageRefsMatch(srcAttr, rawSrc)) {
            updatedAny = true;
            img.src = res.dataUri;
            img.removeAttribute('data-pending-src');
            const fig = img.closest('.mdr-figure');
            fig?.querySelector('.mdr-figure-placeholder')?.remove();
            fig?.classList.remove('mdr-figure-loading');
            const onReload = () => {
              if (!img.dataset.imgWidth && img.naturalWidth > 0) {
                img.style.setProperty('--img-natural-w', `${Math.min(img.naturalWidth, 680)}px`);
                img.classList.add('has-natural-w');
              }
              scheduleMarginSyncAndConnectors(true);
            };
            if (img.complete && img.naturalWidth > 0) onReload();
            else img.addEventListener('load', onReload, { once: true });
          }
        }
        if (!updatedAny) renderPureReviewPaper();
      }
    } else {
      liveEditor?.updateOverlay(buildOverlayConfig());
      window.requestAnimationFrame(() => {
        liveEditor?.requestMeasure();
        scheduleMarginSyncAndConnectors(true);
      });
    }

    if (state.figModal.open && imageRefsMatch(state.figModal.rawSrc, rawSrc)) {
      const modalImg = document.getElementById('figModalImg') as HTMLImageElement | null;
      if (modalImg) modalImg.src = res.dataUri;
      state.figModal.imageMtimeMs = res.mtimeMs || Date.now();
    }

    renderReviewSidebar();
    if (!options?.silent) {
      const fname = rawSrc.split(/[\\/]/).pop() || rawSrc;
      showToast(t().figRefreshedToast(fname), 1800);
    }
    return true;
  } finally {
    options?.triggerBtn?.classList.remove('is-spinning');
  }
}

function hydratePendingImages(container: HTMLElement) {
  const imgs = Array.from(container.querySelectorAll<HTMLImageElement>('img[data-pending-src]'));
  for (const img of imgs) {
    const rawSrc = img.dataset.pendingSrc;
    if (!rawSrc) continue;
    const widthHint = img.dataset.imgWidth || null;
    const fig = img.closest('.mdr-figure');
    const placeholder = fig?.querySelector('.mdr-figure-placeholder');

    loadPaperImageOnDemand(rawSrc).then((res) => {
      if (!img.isConnected) return;
      if (res.ok && res.dataUri) {
        img.src = res.dataUri;
        img.removeAttribute('data-pending-src');
        if (widthHint) {
          const px = widthHint.match(/^(\d+(?:\.\d+)?)(?:px)?$/i);
          if (px) {
            img.style.setProperty('--img-natural-w', `${px[1]}px`);
            img.classList.add('has-natural-w');
          } else if (/^\d+(?:\.\d+)?%$/.test(widthHint)) {
            img.style.width = widthHint;
          }
          const onSizedLoad = () => scheduleMarginSyncAndConnectors(true);
          if (img.complete) onSizedLoad();
          else img.addEventListener('load', onSizedLoad, { once: true });
        } else {
          const onImgLoad = () => {
            if (img.naturalWidth > 0) {
              img.style.setProperty('--img-natural-w', `${Math.min(img.naturalWidth, 680)}px`);
              img.classList.add('has-natural-w');
            }
            scheduleMarginSyncAndConnectors(true);
          };
          if (img.complete && img.naturalWidth > 0) onImgLoad();
          else img.addEventListener('load', onImgLoad, { once: true });
        }
        placeholder?.remove();
        fig?.classList.remove('mdr-figure-loading');
      } else if (placeholder) {
        placeholder.classList.add('mdr-figure-error');
        placeholder.innerHTML = `${escapeHtml(`🖼 ${res.reason || `图片未找到：${rawSrc}`}`)} <button type="button" class="mdr-fig-retry-btn" data-fig-refresh="${escapeHtml(rawSrc)}">↻</button>`;
      }
    });
  }
}

function bi(zh: string, en: string): string {
  return state.resolvedLang === 'en' ? en : zh;
}

interface PendingDeleteEntry {
  filePath: string;
  comment: ReviewCommentUI;
  index: number;
  timer: number;
}
let pendingCommentDelete: PendingDeleteEntry | null = null;

async function commitPendingCommentDelete(entry: PendingDeleteEntry): Promise<void> {
  if (pendingCommentDelete === entry) {
    window.clearTimeout(entry.timer);
    pendingCommentDelete = null;
  }
  try {
    const res = await callTool<{ comments: ReviewCommentUI[]; sidecarMtimeMs?: number }>('review_delete_comment', {
      filePath: entry.filePath,
      commentId: entry.comment.id,
    });
    if (state.doc && state.doc.filePath === entry.filePath) {
      state.doc.comments = res.comments;
      if (res.sidecarMtimeMs) state.lastSidecarMtimeMs = res.sidecarMtimeMs;
      renderAll({ preserveSelection: true });
    }
  } catch (err) {
    if (state.doc && state.doc.filePath === entry.filePath && state.doc.comments) {
      if (!state.doc.comments.some((c) => c.id === entry.comment.id)) {
        state.doc.comments.splice(Math.min(entry.index, state.doc.comments.length), 0, entry.comment);
        renderAll({ preserveSelection: true });
      }
    }
    showToast(bi(`删除批注失败：${err instanceof Error ? err.message : String(err)}`, `Delete failed: ${err instanceof Error ? err.message : String(err)}`), 3500);
  }
}

function flushPendingCommentDeleteSync() {
  if (!pendingCommentDelete) return;
  const entry = pendingCommentDelete;
  window.clearTimeout(entry.timer);
  pendingCommentDelete = null;
  void commitPendingCommentDelete(entry);
}

window.addEventListener('beforeunload', flushPendingCommentDeleteSync);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushPendingCommentDeleteSync();
});

function showToast(msg: string, duration = 2600, action?: { label: string; onClick: () => void }) {
  const el = $('toast');
  el.innerHTML = '';
  const span = document.createElement('span');
  span.textContent = msg;
  el.appendChild(span);
  if (action) {
    el.classList.add('has-action');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-undo-btn';
    btn.textContent = action.label;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      el.classList.remove('show', 'has-action');
      if (toastTimer) window.clearTimeout(toastTimer);
      action.onClick();
    });
    el.appendChild(btn);
  } else {
    el.classList.remove('has-action');
  }
  el.classList.add('show');
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove('show', 'has-action'), duration);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatTime(iso?: string): string {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    const now = Date.now();
    const diffMin = Math.round((now - d.getTime()) / 60000);
    if (diffMin < 1) return t().justNow;
    if (diffMin < 60) return t().minAgo(diffMin);
    if (diffMin < 1440) return t().hrAgo(Math.round(diffMin / 60));
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  } catch {
    return '';
  }
}

/**
 * Clean academic word count: strips YAML frontmatter, LaTeX math commands, citations,
 * and Markdown markers so STEM papers don't inflate English word counts.
 */
function countAcademicWords(text: string): { cjk: number; words: number; total: number } {
  const body = text
    .replace(/^---\n[\s\S]*?\n---\n?/, '')
    .replace(/(```|~~~)[\s\S]*?\1/g, ' ')
    .replace(/\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\begin\{[a-z*]+\}[\s\S]*?\\end\{[a-z*]+\}/g, ' ')
    .replace(/\$[^\n$]+?\$|\\\([^\n]+?\\\)/g, ' ')
    .replace(/\[(?:@[A-Za-z0-9_.:-]+(?:\s*;\s*)?)+\]/g, ' ')
    .replace(/\\[A-Za-z]+/g, ' ');
  const cjk = (body.match(/[\u4e00-\u9fff]/g) || []).length;
  const words = (body.replace(/[\u4e00-\u9fff]/g, ' ').match(/[A-Za-z0-9]+/g) || []).length;
  return { cjk, words, total: cjk + words };
}

function toFileUri(winOrPosixPath: string): string {
  const normalized = winOrPosixPath.replace(/\\/g, '/');
  if (/^[A-Za-z]:\//.test(normalized)) {
    return 'file:///' + encodeURI(normalized);
  }
  return 'file://' + encodeURI(normalized);
}

async function callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
  if (isStandaloneBrowserMode && bridgeConfig) {
    const resp = await fetch('/api/tool', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-MD-Review-Token': bridgeConfig.token,
      },
      body: JSON.stringify({ name, arguments: args }),
    });
    const res = (await resp.json()) as {
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: Record<string, unknown>;
    };
    if (!resp.ok || res.isError) {
      const errText = res.content?.map((c) => c.text || '').join(' ') || `Tool ${name} failed (${resp.status})`;
      throw new Error(errText);
    }
    return (res.structuredContent || {}) as T;
  }

  if (!app) {
    throw new Error('MCP App client is not initialized');
  }
  const res = await app.callServerTool({ name, arguments: args });
  if (res.isError) {
    const errText = res.content?.map((c) => ('text' in c ? c.text : '')).join(' ') || `Tool ${name} failed`;
    throw new Error(errText);
  }
  return (res.structuredContent || {}) as T;
}

function getEffectiveContent(): string {
  return state.dirty ? state.draftContent : (state.doc?.content ?? state.draftContent);
}

function getEffectiveRevisions(): RevisionHunkUI[] {
  if (!state.doc || state.doc.empty) return [];
  if (state.dirty) return state.liveRevisions;
  return state.doc.revisions || [];
}

function getCurrentAuthorName(): string {
  return state.currentAuthor.trim() || t().authorSelf;
}

function getAiRoleDisplayName(): string {
  return getCanonicalAiAuthorName(state.aiAuthorName, state.resolvedLang);
}

function getEffectiveAuthorColorMap(): Map<string, ReviewerColorKey> {
  const authors = (state.doc?.comments || []).map((c) => c.author);
  authors.push(getCurrentAuthorName());
  return buildAuthorColorMap(authors, state.reviewerColors, state.aiReviewerColor);
}

function getCommentColorKey(c: { author?: string; category?: string }): ReviewerColorKey {
  return resolveCommentColorKey(
    c,
    state.commentColorMode,
    getEffectiveAuthorColorMap(),
    state.reviewerColors,
    state.aiReviewerColor,
  );
}

function isDarkThemeActive(): boolean {
  return document.documentElement.getAttribute('data-theme') === 'dark';
}

function syncComposerAuthorDot() {
  const inp = document.getElementById('composerAuthorInput') as HTMLInputElement | null;
  const dot = document.getElementById('composerColorDotBtn');
  if (!dot) return;
  const name = normalizeAuthorName(inp?.value || getCurrentAuthorName());
  const map = buildAuthorColorMap(
    [...(state.doc?.comments || []).map((c) => c.author), name],
    state.reviewerColors,
    state.aiReviewerColor,
  );
  const key = resolveCommentColorKey(
    { author: name, category: state.composerCategory },
    'author',
    map,
    state.reviewerColors,
    state.aiReviewerColor,
  );
  dot.className = `reviewer-dot-btn rc-${key}`;
  dot.title = t().reviewerChipColorTip;
}

function closeReviewerColorPicker() {
  state.colorPickerAuthor = null;
  document.getElementById('reviewerColorPopover')?.classList.remove('open');
}

function openReviewerColorPicker(rawAuthor: string, anchorEl: HTMLElement) {
  const author = normalizeAuthorName(rawAuthor);
  state.colorPickerAuthor = author;
  const pop = $('reviewerColorPopover');
  const d = t();
  $('reviewerColorPopoverTitle').textContent = d.reviewerPickerTitle(author);
  const map = buildAuthorColorMap(
    [...(state.doc?.comments || []).map((c) => c.author), author],
    state.reviewerColors,
    state.aiReviewerColor,
  );
  const currentKey = resolveCommentColorKey({ author }, 'author', map, state.reviewerColors, state.aiReviewerColor);
  const isZh = state.resolvedLang === 'zh-CN';
  const CHECK_SVG =
    '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
  $('reviewerSwatchGrid').innerHTML = REVIEWER_PALETTE.map(
    (p) => `
    <button type="button" class="color-swatch-item ${p.key === currentKey ? 'is-selected' : ''}" data-pick-swatch="${p.key}">
      <span class="color-swatch-circle" style="background:${p.stroke};">${p.key === currentKey ? CHECK_SVG : ''}</span>
      <span>${escapeHtml(isZh ? p.labelZh : p.labelEn)}</span>
    </button>
  `,
  ).join('');
  const rect = anchorEl.getBoundingClientRect();
  const { x, y } = clampPopoverPosition(rect.left - 80, rect.bottom + 6, 210, 148);
  pop.style.left = `${x}px`;
  pop.style.top = `${y}px`;
  pop.classList.add('open');
}

// ==================== Zero-Jump Source-Line Scroll Preservation Across Views ====================
interface ViewportSourceAnchor {
  line: number;
  fraction: number;
  fromViewMode: ViewMode;
}

function captureViewportSourceAnchor(): ViewportSourceAnchor {
  if (state.editorMode !== 'review') {
    const scroller = $('liveScroll');
    const a = liveEditor ? liveEditor.getViewportTopAnchor(scroller) : { line: 1, fraction: 0 };
    return { line: a.line, fraction: a.fraction, fromViewMode: state.viewMode };
  }
  const scroller = $('paperScroll');
  if (scroller.scrollTop <= 8) return { line: 1, fraction: 0, fromViewMode: state.viewMode };
  const scRect = scroller.getBoundingClientRect();
  const blocks = Array.from(document.querySelectorAll<HTMLElement>('#paperBody [data-src-line]'));
  for (const el of blocks) {
    const r = el.getBoundingClientRect();
    if (r.height === 0) continue;
    if (r.bottom > scRect.top + 18) {
      const line = Number(el.getAttribute('data-src-line')) || 1;
      const fraction = r.height > 0 ? Math.max(0, Math.min(1, (scRect.top + 28 - r.top) / r.height)) : 0;
      return { line, fraction, fromViewMode: state.viewMode };
    }
  }
  return { line: 1, fraction: 0, fromViewMode: state.viewMode };
}

function mapSourceLineAcrossViewModes(line: number, fromMode: ViewMode, toMode: ViewMode): number {
  const fromOrig = fromMode === 'original';
  const toOrig = toMode === 'original';
  if (fromOrig === toOrig || line <= 1) return line;
  const revisions = getEffectiveRevisions();
  if (!revisions.length) return line;
  const curText = getEffectiveContent();
  const baseText = state.doc?.baseline?.content ?? curText;
  const countNl = (s: string) => {
    let n = 0;
    for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++;
    return n;
  };
  let delta = 0;
  for (const h of revisions) {
    const hLine = fromOrig
      ? countNl(baseText.slice(0, h.oldStart)) + 1
      : countNl(curText.slice(0, h.newStart)) + 1;
    if (hLine >= line) break;
    const oldNl = countNl(h.oldText || '');
    const newNl = countNl(h.newText || '');
    delta += fromOrig ? newNl - oldNl : oldNl - newNl;
  }
  return Math.max(1, line + delta);
}

function restoreViewportSourceAnchor(anchor: ViewportSourceAnchor, targetViewMode: ViewMode) {
  const targetLine = mapSourceLineAcrossViewModes(anchor.line, anchor.fromViewMode, targetViewMode);

  const applyOnce = () => {
    if (state.editorMode !== 'review') {
      const scroller = $('liveScroll');
      if (liveEditor) {
        liveEditor.scrollToSourceAnchor(scroller, targetLine, anchor.fraction);
      }
      return;
    }

    const scroller = $('paperScroll');
    if (targetLine <= 1 && anchor.fraction <= 0.02) {
      scroller.scrollTop = 0;
      return;
    }
    const scRect = scroller.getBoundingClientRect();
    const blocks = Array.from(document.querySelectorAll<HTMLElement>('#paperBody [data-src-line]'))
      .map((el) => ({ el, line: Number(el.getAttribute('data-src-line')) || 0 }))
      .filter((b) => b.line > 0)
      .sort((a, b) => a.line - b.line);
    if (!blocks.length) return;

    let chosen = blocks[0];
    for (const b of blocks) {
      if (b.line <= targetLine) chosen = b;
      else break;
    }
    const r = chosen.el.getBoundingClientRect();
    const docTop = r.top - scRect.top + scroller.scrollTop;
    const offsetInBlock = chosen.line === targetLine ? anchor.fraction * r.height : 0;
    scroller.scrollTop = Math.max(0, Math.round(docTop + offsetInBlock - 28));
  };

  liveEditor?.requestMeasure();
  applyOnce();
  // Re-apply on next animation frame after CM6 block widgets (images/tables/math) complete DOM measurement!
  window.requestAnimationFrame(() => {
    liveEditor?.requestMeasure();
    window.requestAnimationFrame(() => {
      applyOnce();
      scheduleMarginSyncAndConnectors(true);
    });
  });
}

function focusCommentById(commentId: string) {
  state.activeCommentId = commentId;
  state.activeRevId = null;
  if (!state.reviewOpen) {
    state.reviewOpen = true;
  }
  if (state.rightTab === 'revisions') state.rightTab = 'comments';
  renderHeaderState();
  renderReviewSidebar();
  scrollCardIntoView(commentId);
  liveEditor?.updateOverlay(buildOverlayConfig());
}

function buildOverlayConfig(): LiveOverlayConfig {
  const doc = state.doc;
  const isOriginal = state.viewMode === 'original';
  const hadPriorRevisions = Boolean(doc?.baseline && doc.content !== undefined && doc.baseline.content !== doc.content);
  return {
    livePreview: state.editorMode === 'live',
    showLineNumbers: state.showLineNumbers,
    trackChanges: state.trackChanges,
    viewMode: state.viewMode,
    baselineContent: doc?.baseline?.content ?? '',
    hadPriorRevisions,
    revisions: isOriginal ? [] : getEffectiveRevisions(),
    comments: doc?.comments || [],
    showResolved: state.showResolved,
    commentColorMode: state.commentColorMode,
    reviewerColors: state.reviewerColors,
    aiReviewerColor: state.aiReviewerColor,
    authorFilter: state.authorFilter,
    activeCommentId: state.activeCommentId,
    activeRevId: state.activeRevId,
    bibliography: doc?.bibliography || {},
    images: doc?.images || {},
    imageVersions: state.imageVersions,
    loadImage: loadPaperImageOnDemand,
    onRefreshImage: (rawSrc) => {
      refreshSingleImage(rawSrc);
    },
    onAnnotateImage: (rawSrc) => {
      openFigureAnnotator(rawSrc);
    },
    onFigureCommentClick: (commentId) => {
      focusCommentById(commentId);
    },
    onMediaLayoutChange: () => {
      scheduleMarginSyncAndConnectors(true);
    },
    readOnly: isOriginal,
  };
}

function renderActiveMathDock(math: { expr: string; displayMode: boolean } | null) {
  const dock = $('mathPreviewDock');
  const body = $('mathPreviewDockBody');
  if (!math || !math.expr.trim() || state.editorMode !== 'live') {
    dock.classList.remove('open');
    return;
  }
  try {
    body.innerHTML = katex.renderToString(math.expr.trim(), {
      displayMode: math.displayMode,
      throwOnError: false,
      strict: 'ignore',
      trust: false,
    });
    dock.classList.add('open');
  } catch {
    dock.classList.remove('open');
  }
}

function ensureLiveEditorMounted() {
  if (liveEditor) return liveEditor;
  const host = $('liveEditorHost');
  liveEditor = new LivePaperEditor(host, state.draftContent, buildOverlayConfig(), {
    onDocChange: (newContent, revisions, isComposing) => {
      if (state.viewMode === 'original') return;
      $('revPopover').classList.remove('open');
      state.draftContent = newContent;
      state.liveRevisions = revisions;
      state.dirty = newContent !== (state.doc?.content ?? '');
      state.isComposing = isComposing;
      if (!isComposing) {
        scheduleSidebarSync();
        scheduleAutoSave();
      }
    },
    onCompositionEnd: (newContent, revisions) => {
      if (state.viewMode === 'original') return;
      state.isComposing = false;
      state.draftContent = newContent;
      state.liveRevisions = revisions;
      state.dirty = newContent !== (state.doc?.content ?? '');
      scheduleSidebarSync();
      scheduleAutoSave();
    },
    onSelectionChange: (sel) => {
      if (!sel) {
        if (!$('composerPopover').classList.contains('open')) {
          $('selectionPill').classList.remove('open');
        }
        return;
      }
      state.pendingSelection = sel;
      const pill = $('selectionPill');
      const { x, y } = clampPopoverPosition(sel.rect.left + sel.rect.width / 2 - 58, sel.rect.top - 38, 126, 34);
      pill.style.left = `${x}px`;
      pill.style.top = `${y}px`;
      pill.classList.add('open');
    },
    onSaveShortcut: () => {
      if (state.viewMode !== 'original') {
        saveContentToDisk({ silent: false });
      }
    },
    onCommentShortcut: () => {
      if (state.pendingSelection) openCommentComposer();
    },
    onFindShortcut: (withReplace) => {
      openFindBar(withReplace);
    },
    onToggleTocShortcut: () => {
      $('toggleTocBtn').click();
    },
    onZoomShortcut: (dir) => {
      if (dir === 'in') applyZoom(state.zoomPercent + 10, { toast: true });
      else if (dir === 'out') applyZoom(state.zoomPercent - 10, { toast: true });
      else applyZoom(100, { toast: true });
    },
    onTocChange: (toc) => {
      state.toc = toc;
      renderToc();
    },
    onAnchoredCommentsChange: (anchored, deletedPins, anchorMap) => {
      state.anchoredCommentIds = anchored;
      state.deletedPinIds = deletedPins;
      state.commentAnchorOrder = new Map(Array.from(anchorMap.entries()).map(([id, a]) => [id, a.from]));
      renderToc();
      renderReviewSidebar();
      scheduleMarginSyncAndConnectors();
    },
    onActiveMathChange: (math) => {
      renderActiveMathDock(math);
    },
    onCursorLineChange: (line, total) => {
      state.cursorLine = line;
      state.totalLines = total;
      renderStatusBar();
    },
    onCommentClick: (commentId) => {
      focusCommentById(commentId);
    },
    onRevisionClick: (revId, rect) => {
      state.activeRevId = revId;
      state.activeCommentId = null;
      liveEditor?.updateOverlay(buildOverlayConfig());
      renderReviewSidebar();
      const pop = $('revPopover');
      pop.dataset.revId = revId;
      const { x, y } = clampPopoverPosition(rect.left, rect.bottom + 6, 175, 36);
      pop.style.left = `${x}px`;
      pop.style.top = `${y}px`;
      pop.classList.add('open');
    },
  });
  return liveEditor;
}

function scheduleSidebarSync() {
  if (sidebarSyncTimer) window.clearTimeout(sidebarSyncTimer);
  sidebarSyncTimer = window.setTimeout(() => {
    renderHeaderState();
    renderReviewSidebar();
    renderStatusBar();
  }, 160);
}

function applyFullDocumentPayload(
  payload: DocumentPayload,
  isFileSwitch: boolean,
  options?: { clearImageCache?: boolean },
) {
  // Preserve cached workspace file list and still-fresh lazily-loaded images when lightweight mutations omit them!
  const incomingVersions = payload.imageVersions || {};
  if (!isFileSwitch && !options?.clearImageCache && state.doc) {
    if (!payload.files && state.doc.files) {
      payload.files = state.doc.files;
    }
    if (state.doc.images) {
      const kept: Record<string, string> = {};
      for (const [src, uri] of Object.entries(state.doc.images)) {
        const oldFp = state.imageVersions[src];
        const newFp = incomingVersions[src];
        // Evict cached data URI if disk fingerprint changed!
        if (newFp && oldFp && newFp !== oldFp) continue;
        kept[src] = uri;
      }
      payload.images = { ...kept, ...(payload.images || {}) };
    }
  }
  state.imageVersions =
    isFileSwitch || options?.clearImageCache
      ? { ...incomingVersions }
      : { ...state.imageVersions, ...incomingVersions };
  if (!payload.files) payload.files = [];
  state.doc = payload;
  state.loadedFilePath = payload.filePath;
  state.lastMtimeMs = payload.mtimeMs || 0;
  state.lastSidecarMtimeMs = payload.sidecarMtimeMs || 0;
  state.staleOnDisk = false;
  state.hasConflict = false;
  $('conflictBar').classList.remove('open');

  // Restore saved user preferences (language, appearance theme, zoom, serif, markup color) once on initial load
  if (!state.prefsLoaded && payload.uiPrefs) {
    state.prefsLoaded = true;
    state.fontSerif = payload.uiPrefs.fontSerif;
    if (typeof payload.uiPrefs.showLineNumbers === 'boolean') {
      state.showLineNumbers = payload.uiPrefs.showLineNumbers;
    }
    if (payload.uiPrefs.commentColorMode === 'author' || payload.uiPrefs.commentColorMode === 'category') {
      state.commentColorMode = payload.uiPrefs.commentColorMode;
    }
    if (payload.uiPrefs.reviewerColors && typeof payload.uiPrefs.reviewerColors === 'object') {
      state.reviewerColors = { ...payload.uiPrefs.reviewerColors };
    }
    if (typeof payload.uiPrefs.currentAuthor === 'string') {
      state.currentAuthor = payload.uiPrefs.currentAuthor;
    }
    if (typeof payload.uiPrefs.aiAuthorName === 'string') {
      state.aiAuthorName = payload.uiPrefs.aiAuthorName;
    }
    if (isValidReviewerColorKey(payload.uiPrefs.aiReviewerColor)) {
      state.aiReviewerColor = payload.uiPrefs.aiReviewerColor;
    }
    state.markupTheme = payload.uiPrefs.markupTheme;
    if (payload.uiPrefs.uiTheme) {
      state.uiTheme = payload.uiPrefs.uiTheme;
      applyEffectiveTheme();
    }
    if (payload.uiPrefs.language) {
      state.languagePref = payload.uiPrefs.language;
      state.resolvedLang = resolveUiLanguage(payload.uiPrefs.language);
      applyStaticI18n();
    }
    applyZoom(payload.uiPrefs.zoomPercent, { persist: false });
  }

  state.draftContent = payload.content || '';
  state.liveRevisions = payload.revisions || [];
  state.dirty = false;
  if (isFileSwitch) {
    state.selectedCommentIds.clear();
    state.activeCommentId = null;
    state.activeRevId = null;
  }
}

async function loadDocument(
  filePath?: string,
  workspaceRoot?: string,
  options?: { preserveScroll?: boolean; skipIfDirty?: boolean; clearImageCache?: boolean },
) {
  const seq = ++state.loadSeq;
  const prevPath = state.loadedFilePath;
  const prevLiveScroll = $('liveScroll').scrollTop;
  const prevPaperScroll = $('paperScroll').scrollTop;

  state.loading = true;
  renderHeaderState();
  try {
    const payload = await callTool<DocumentPayload>('review_load_document', {
      ...(filePath ? { filePath } : {}),
      ...(workspaceRoot ? { workspaceRoot } : {}),
    });

    // Discard stale out-of-order response or avoid clobbering edits typed while load was in flight!
    if (seq !== state.loadSeq) return;
    if (options?.skipIfDirty && state.dirty) {
      state.staleOnDisk = true;
      renderHeaderState();
      return;
    }

    const isFileSwitch = Boolean(
      payload.filePath &&
        (!prevPath || payload.filePath.toLowerCase() !== prevPath.toLowerCase()),
    );
    applyFullDocumentPayload(payload, isFileSwitch, { clearImageCache: options?.clearImageCache });
    closePopovers();
    renderAll({ resetHistory: isFileSwitch, preserveSelection: !isFileSwitch });

    if (options?.preserveScroll && !isFileSwitch) {
      window.requestAnimationFrame(() => {
        $('liveScroll').scrollTop = prevLiveScroll;
        $('paperScroll').scrollTop = prevPaperScroll;
      });
    }
  } catch (err) {
    if (seq === state.loadSeq) {
      showToast(bi(`加载失败：${err instanceof Error ? err.message : String(err)}`, `Load failed: ${err instanceof Error ? err.message : String(err)}`), 4000);
    }
  } finally {
    if (seq === state.loadSeq) {
      state.loading = false;
      renderHeaderState();
    }
  }
}

/**
 * Single-flight serialized save queue with real Promise chaining:
 * - Callers awaiting `saveContentToDisk()` ALWAYS wait until all queued edits are persisted on disk!
 * - Never triggers false mtime conflict from concurrent saves or drops trailing keystrokes before file switch/hunk ops.
 */
async function saveContentToDisk(options?: { force?: boolean; silent?: boolean }): Promise<boolean> {
  const doc = state.doc;
  if (!doc?.filePath || state.viewMode === 'original') return false;
  if (autoSaveTimer) {
    window.clearTimeout(autoSaveTimer);
    autoSaveTimer = null;
  }

  if (activeSavePromise) {
    state.pendingSave = true;
    await activeSavePromise;
    if (state.dirty && !state.hasConflict && !state.isComposing && state.doc?.filePath === doc.filePath) {
      return saveContentToDisk(options);
    }
    return !state.hasConflict;
  }

  const run = async (): Promise<boolean> => {
    const contentToSave = state.draftContent;
    const targetFile = doc.filePath!;
    state.saving = true;
    state.pendingSave = false;
    renderHeaderState();

    try {
      const res = await callTool<SaveLightResponse>('review_save_document', {
        filePath: targetFile,
        content: contentToSave,
        expectedMtimeMs: options?.force ? undefined : state.lastMtimeMs,
        force: Boolean(options?.force),
        trackChanges: state.trackChanges,
      });

      if (res.conflict) {
        state.hasConflict = true;
        $('conflictBar').classList.add('open');
        showToast(bi('检测到外部修改冲突，请选择覆盖或重载', 'External file change detected — choose Overwrite or Reload'), 4000);
        return false;
      }

      if (state.doc && state.doc.filePath === targetFile) {
        state.doc.content = contentToSave;
        if (res.baseline) state.doc.baseline = res.baseline;
        if (res.revisions) state.doc.revisions = res.revisions;
        if (res.mtimeMs) state.lastMtimeMs = res.mtimeMs;
        if (res.sidecarMtimeMs) state.lastSidecarMtimeMs = res.sidecarMtimeMs;
        state.hasConflict = false;
        state.staleOnDisk = false;
        $('conflictBar').classList.remove('open');

        if (state.draftContent === contentToSave) {
          state.dirty = false;
          state.liveRevisions = res.revisions || [];
        } else {
          state.dirty = true;
          state.pendingSave = true;
          if (state.doc.baseline) {
            state.liveRevisions = computeRevisions(state.doc.baseline.content, state.draftContent);
          }
        }

        liveEditor?.updateOverlay(buildOverlayConfig());
        renderHeaderState();
        renderReviewSidebar();
        renderStatusBar();
      }

      if (!options?.silent) {
        if (res.preservedPriorBaseline) {
          showToast(bi('已保存（因存在未处理的待审修订，已保留原基线）', 'Saved (kept original baseline due to pending revisions)'), 3200);
        } else {
          showToast(state.trackChanges ? bi('已保存（Word 修订留痕已更新）', 'Saved (Track Changes updated)') : bi('已保存', 'Saved'));
        }
      }
      return true;
    } catch (err) {
      showToast(bi(`保存失败：${err instanceof Error ? err.message : String(err)}`, `Save failed: ${err instanceof Error ? err.message : String(err)}`), 4000);
      return false;
    } finally {
      state.saving = false;
      activeSavePromise = null;
      renderHeaderState();
    }
  };

  activeSavePromise = run();
  const ok = await activeSavePromise;

  if (ok && state.pendingSave && state.dirty && !state.hasConflict && !state.isComposing && state.doc?.filePath === doc.filePath) {
    state.pendingSave = false;
    return saveContentToDisk({ silent: true });
  }
  return ok;
}

function scheduleAutoSave() {
  if (!state.autoSave || state.hasConflict || state.viewMode === 'original') return;
  if (autoSaveTimer) window.clearTimeout(autoSaveTimer);
  autoSaveTimer = window.setTimeout(() => {
    if (state.dirty && !state.isComposing) {
      saveContentToDisk({ silent: true });
    }
  }, 850);
}

function renderHeaderState() {
  const doc = state.doc;
  const d = t();
  $('fileNameLabel').textContent = state.loading
    ? d.loading
    : doc?.fileName || d.pickFileDefault;
  $('dirtyDot').style.display = state.dirty && !state.loading ? 'inline-block' : 'none';

  const openComments = doc?.comments?.filter((c) => c.status === 'open').length || 0;
  const revisions = getEffectiveRevisions();
  const revCount = revisions.length;

  document.querySelectorAll<HTMLButtonElement>('[data-editor-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.editorMode === state.editorMode);
  });

  const saveBtn = $('saveDocBtn') as HTMLButtonElement;
  saveBtn.style.display = doc && !doc.empty ? 'inline-flex' : 'none';
  saveBtn.disabled = state.saving || (!state.dirty && !state.hasConflict);
  saveBtn.classList.toggle('dirty-save', state.dirty && !state.saving);
  $('saveIconSynced').style.display = state.dirty ? 'none' : 'inline-block';
  $('saveIconDirty').style.display = state.dirty ? 'inline-block' : 'none';

  const tcBtn = $('trackChangesToggleBtn');
  tcBtn.classList.toggle('track-on', state.trackChanges);
  $('trackToggleLabel').textContent = state.trackChanges ? d.trackOn : d.trackOff;

  $('langStateTag').textContent =
    state.languagePref === 'auto' ? d.langAuto : state.languagePref === 'zh-CN' ? '中文' : 'EN';
  $('uiThemeTag').textContent =
    state.uiTheme === 'light' ? d.optUiThemeLight : state.uiTheme === 'dark' ? d.optUiThemeDark : d.optUiThemeAuto;
  $('markupColorTag').textContent = state.markupTheme === 'word-red' ? d.optThemeRed : d.optThemeRedBlue;
  $('commentColorModeTag').textContent = state.commentColorMode === 'author' ? d.optColorByAuthor : d.optColorByCategory;
  $('aiRoleNameTag').textContent = getAiRoleDisplayName();
  $('aiRoleColorDot').className = `reviewer-dot-inline rc-${state.aiReviewerColor}`;
  $('fontStateTag').textContent = state.fontSerif ? d.optSerifOn : d.optSerifOff;
  $('lineNumbersTag').textContent = state.showLineNumbers ? d.optOn : d.optOff;
  $('toggleLineNumbersBtn').classList.toggle('active', state.showLineNumbers);
  $('autoSaveTag').textContent = state.autoSave ? d.optOn : d.optOff;
  document.documentElement.setAttribute('data-markup-theme', state.markupTheme);

  document.querySelectorAll<HTMLButtonElement>('[data-view-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.viewMode === state.viewMode);
  });

  $('originalReadOnlyPill').style.display = state.viewMode === 'original' ? 'inline-flex' : 'none';

  // Reclaim ~210px in narrow panes (Cursor 649px / side pane) when there are 0 revisions!
  const bulkBox = $('trackBulkActions');
  if (revCount > 0 && !doc?.empty) {
    bulkBox.style.display = 'inline-flex';
    $('acceptAllLabel').textContent = d.acceptAll(revCount);
  } else {
    bulkBox.style.display = 'none';
    if (state.rejectAllArmed) {
      state.rejectAllArmed = false;
      if (rejectConfirmTimer) window.clearTimeout(rejectConfirmTimer);
    }
  }

  const rejBtn = $('rejectAllBtn');
  rejBtn.classList.toggle('confirming', state.rejectAllArmed);
  $('rejectAllLabel').textContent = state.rejectAllArmed ? d.confirmRejectAll : d.rejectAll;

  const fsBtn = $('fullscreenToggleBtn');
  fsBtn.style.display = state.canFullscreen ? 'inline-flex' : 'none';
  $('fsEnterIcon').style.display = state.displayMode === 'fullscreen' ? 'none' : 'inline-block';
  $('fsExitIcon').style.display = state.displayMode === 'fullscreen' ? 'inline-block' : 'none';

  $('openSourceLabel').textContent = state.isAntigravityHost ? d.optOpenSource : d.optCopyPath;

  const reviewToggle = $('toggleReviewBtn');
  reviewToggle.classList.toggle('active', state.reviewOpen);
  $('reviewCountBadge').textContent = String(openComments + revCount);

  $('toggleTocBtn').classList.toggle('active', state.tocOpen);
  syncDrawerBackdrop();

  const sendBtn = $('sendToAiBtn') as HTMLButtonElement;
  const attachBtn = $('attachCtxBtn') as HTMLButtonElement;
  const copyBtn = $('copyPromptBtn') as HTMLButtonElement;
  sendBtn.style.display = state.canMessage ? 'inline-flex' : 'none';
  attachBtn.style.display = state.canUpdateContext ? 'inline-flex' : 'none';
  copyBtn.style.display = !state.canMessage ? 'inline-flex' : 'none';

  const chosenCount = state.selectedCommentIds.size > 0 ? state.selectedCommentIds.size : openComments;
  sendBtn.disabled = !doc || doc.empty || chosenCount === 0;
  attachBtn.disabled = !doc || doc.empty || chosenCount === 0;
  copyBtn.disabled = !doc || doc.empty || chosenCount === 0;
  $('sendToAiLabel').textContent = d.sendToAi(openComments, state.selectedCommentIds.size);
  $('copyPromptLabel').textContent = d.copyNotes(openComments, state.selectedCommentIds.size);

  $('refreshBtn').classList.toggle('is-current', state.staleOnDisk);
}

function syncDrawerBackdrop() {
  const isNarrow = window.innerWidth <= 920;
  $('drawerBackdrop').classList.toggle('open', isNarrow && (state.tocOpen || state.reviewOpen));
}

function renderFileMenu() {
  const doc = state.doc;
  const listEl = $('fileListContainer');
  if (!doc) {
    listEl.innerHTML = '<div class="empty-cards">暂无文件列表</div>';
    return;
  }

  const parts: string[] = [];
  if (doc.files && doc.files.length > 0) {
    parts.push(`<div class="dropdown-section-title">工作区 Markdown (${doc.files.length})</div>`);
    for (const f of doc.files) {
      const isCur = doc.filePath && f.path.toLowerCase() === doc.filePath.toLowerCase();
      const badges: string[] = [];
      if (f.openComments > 0) badges.push(`<span class="badge amber">${f.openComments} 批注</span>`);
      if (f.hasPendingChanges) badges.push(`<span class="badge red">有修订</span>`);
      parts.push(`
        <button class="dropdown-item ${isCur ? 'is-current' : ''}" data-open-file="${escapeHtml(f.path)}">
          <div style="min-width:0;overflow:hidden;">
            <div>${escapeHtml(f.name)}</div>
            <div class="sub-path">${escapeHtml(f.relPath)}</div>
          </div>
          <div style="display:flex;gap:4px;flex-shrink:0;">${badges.join('')}</div>
        </button>
      `);
    }
  }

  const extraRecent = (doc.recentFiles || []).filter(
    (rf) => !doc.files.some((f) => f.path.toLowerCase() === rf.toLowerCase()),
  );
  if (extraRecent.length > 0) {
    parts.push('<div class="dropdown-section-title">最近审阅</div>');
    for (const rf of extraRecent.slice(0, 8)) {
      const name = rf.split(/[\\/]/).pop() || rf;
      parts.push(`
        <button class="dropdown-item" data-open-file="${escapeHtml(rf)}">
          <div style="min-width:0;overflow:hidden;">
            <div>${escapeHtml(name)}</div>
            <div class="sub-path">${escapeHtml(rf)}</div>
          </div>
        </button>
      `);
    }
  }

  listEl.innerHTML = parts.join('') || '<div class="empty-cards">当前目录下未找到 .md 文件，可在上方直接输入绝对路径打开。</div>';
}

function renderCiteMenu(filter = '') {
  const bib = state.doc?.bibliography || {};
  const q = filter.trim().toLowerCase();
  const entries = Object.values(bib).filter(
    (e) =>
      !q ||
      e.key.toLowerCase().includes(q) ||
      e.author.toLowerCase().includes(q) ||
      e.title.toLowerCase().includes(q) ||
      e.year.includes(q),
  );
  const container = $('citeListContainer');
  if (!entries.length) {
    container.innerHTML = `<div style="padding:8px;font-size:11.5px;color:var(--text-faint);">${
      q ? `按回车直接插入 [@${escapeHtml(filter.trim())}]` : '未检测到同目录 .bib 文件，可直接输入 citation key 回车插入。'
    }</div>`;
    return;
  }
  container.innerHTML = entries
    .slice(0, 25)
    .map(
      (e) => `
      <button class="dropdown-item" data-insert-cite="${escapeHtml(e.key)}">
        <div style="min-width:0;overflow:hidden;">
          <div><strong>${escapeHtml(e.shortAuthor)}</strong>${e.year ? ` (${escapeHtml(e.year)})` : ''} <span class="sub-path">@${escapeHtml(e.key)}</span></div>
          <div class="sub-path">${escapeHtml(e.title || e.venue)}</div>
        </div>
      </button>
    `,
    )
    .join('');
}

function renderBaselineMenu() {
  const doc = state.doc;
  const container = $('baselineHistoryList');
  if (!doc || doc.empty || !doc.history || doc.history.length === 0) {
    container.innerHTML = '<div style="padding:5px 8px;color:var(--text-faint);font-size:11px;">暂无历史基线快照</div>';
    return;
  }
  container.innerHTML = doc.history
    .map(
      (h) => `
      <button class="dropdown-item" data-restore-history="${escapeHtml(h.id)}">
        <span>${escapeHtml(h.label)}</span>
        <span class="sub-path">${formatTime(h.createdAt)}</span>
      </button>
    `,
    )
    .join('');
}

function parseFrontmatterClient(content: string): Record<string, string> {
  const m = content.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m || !/^[A-Za-z0-9_-]+\s*:/m.test(m[1])) return {};
  const fm: Record<string, string> = {};
  let currentKey = '';
  for (const line of m[1].split('\n')) {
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
  return fm;
}

function syncCenterView(options?: { resetHistory?: boolean; preserveSelection?: boolean }) {
  const doc = state.doc;
  const liveScroll = $('liveScroll');
  const paperScroll = $('paperScroll');
  const liveToolbar = $('liveToolbar');
  const liveSheet = $('livePaperSheet');

  if (!doc || doc.empty || doc.content === undefined) {
    liveToolbar.style.display = 'none';
    liveScroll.style.display = 'none';
    paperScroll.style.display = 'block';
    renderActiveMathDock(null);
    const d = t();
    paperScroll.innerHTML = `
      <div class="empty-state">
        <div class="empty-logo">
          <svg viewBox="0 0 128 128" width="54" height="54">
            <defs>
              <linearGradient id="empMrPaper" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stop-color="#FFFFFF"/>
                <stop offset="100%" stop-color="#F2EFE8"/>
              </linearGradient>
              <linearGradient id="empMrRed" x1="0%" y1="100%" x2="100%" y2="0%">
                <stop offset="0%" stop-color="#D91F3A"/>
                <stop offset="100%" stop-color="#F43F5E"/>
              </linearGradient>
            </defs>
            <rect x="4" y="4" width="120" height="120" rx="28" fill="url(#empMrPaper)" stroke="#DDD8CE" stroke-width="2.5"/>
            <path d="M32 92 V40 C32 35.5 37.5 33.5 41 37.5 L63 64.5" fill="none" stroke="#1E2430" stroke-width="13" stroke-linecap="round" stroke-linejoin="round"/>
            <path d="M95 58 V92" fill="none" stroke="#1E2430" stroke-width="13" stroke-linecap="round"/>
            <path d="M63 64.5 L95 34.5" fill="none" stroke="url(#empMrRed)" stroke-width="13" stroke-linecap="round"/>
          </svg>
        </div>
        <h2>${escapeHtml(d.emptyTitle)}</h2>
        <div class="empty-subtitle">${escapeHtml(d.emptySubtitle)}</div>
        <div class="empty-features">
          <span class="empty-feat-chip"><span class="cat-dot cat-dot-revision"></span>${escapeHtml(d.emptyFeatComment)}</span>
          <span class="empty-feat-chip"><span class="cat-dot" style="background:#dc2626;"></span>${escapeHtml(d.emptyFeatTrack)}</span>
          <span class="empty-feat-chip"><span class="cat-dot cat-dot-citation"></span>${escapeHtml(d.emptyFeatExport)}</span>
        </div>
        <p class="empty-desc">${d.emptyDesc}</p>
        <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">
          <button class="btn primary cta-btn" id="emptyPickBtn">
            <svg class="ico ico-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
            <span>${escapeHtml(d.emptyPickBtn)}</span>
          </button>
        </div>
      </div>
    `;
    const btn = document.getElementById('emptyPickBtn');
    if (btn) btn.addEventListener('click', () => toggleDropdown('fileMenu'));
    state.toc = [];
    renderToc();
    return;
  }

  if (state.editorMode === 'live' || state.editorMode === 'source') {
    liveToolbar.style.display = 'flex';
    liveScroll.style.display = 'block';
    paperScroll.style.display = 'none';
    liveSheet.classList.toggle('font-serif', state.fontSerif);
    liveSheet.classList.toggle('show-line-numbers', state.showLineNumbers);
    liveSheet.classList.toggle('mode-source', state.editorMode === 'source');
    if (state.editorMode !== 'live') renderActiveMathDock(null);

    const editor = ensureLiveEditorMounted();
    const displayDoc =
      state.viewMode === 'original' && doc.baseline
        ? doc.baseline.content
        : getEffectiveContent();
    editor.setDocument(displayDoc, buildOverlayConfig(), options);
    return;
  }

  liveToolbar.style.display = 'none';
  liveScroll.style.display = 'none';
  paperScroll.style.display = 'block';
  renderActiveMathDock(null);
  renderPureReviewPaper();
}

function renderPureReviewPaper() {
  const doc = state.doc;
  const scrollEl = $('paperScroll');
  if (!doc || doc.empty || doc.content === undefined) return;
  const prevScrollTop = scrollEl.scrollTop;

  const currentMd = getEffectiveContent();
  const revisions = getEffectiveRevisions();
  let sourceMd = currentMd;
  if (state.viewMode === 'original' && doc.baseline) {
    sourceMd = doc.baseline.content;
  } else if (state.viewMode === 'all' && revisions.length > 0) {
    sourceMd = buildTrackChangesMarkdown(currentMd, revisions);
  }

  const { html } = renderAcademicMarkdown(sourceMd, doc.bibliography || {}, doc.images || {});
  state.toc = extractTocFromText(state.viewMode === 'original' && doc.baseline ? doc.baseline.content : currentMd);
  renderToc();

  const fm = parseFrontmatterClient(state.viewMode === 'original' && doc.baseline ? doc.baseline.content : currentMd);
  let headerHtml = '';
  if (fm.title || fm.author || fm.abstract || fm.keywords) {
    headerHtml = `<header class="paper-header">
      ${fm.title ? `<h1 class="paper-title">${escapeHtml(fm.title)}</h1>` : ''}
      ${fm.author || fm.date ? `<div class="paper-meta">${escapeHtml([fm.author, fm.date].filter(Boolean).join(' · '))}</div>` : ''}
      ${fm.abstract ? `<div class="paper-abstract"><strong>Abstract.</strong> ${escapeHtml(fm.abstract)}</div>` : ''}
      ${fm.keywords ? `<div class="paper-keywords"><strong>Keywords:</strong> ${escapeHtml(fm.keywords)}</div>` : ''}
    </header>`;
  }

  scrollEl.innerHTML = `
    <article class="paper-sheet ${state.fontSerif ? 'font-serif' : ''} ${state.showLineNumbers ? 'show-line-numbers' : ''}" id="paperSheet">
      ${headerHtml}
      <div class="paper-body" id="paperBody">${html}</div>
    </article>
  `;

  const paperBody = $('paperBody');
  annotateRevisionBlocks(paperBody);
  const d = t();
  enhanceReadModeFigures(paperBody, {
    refreshTitle: d.figRefreshTitle,
    annotateLabel: d.figAnnotateLabel,
    annotateTitle: d.figAnnotateTitle,
  });
  hydratePendingImages(paperBody);
  const hlRes = applyCommentHighlights(
    paperBody,
    doc.comments || [],
    state.showResolved,
    state.activeCommentId,
    {
      mode: state.commentColorMode,
      reviewerColors: state.reviewerColors,
      aiReviewerColor: state.aiReviewerColor,
      authorFilter: state.authorFilter,
    },
  );
  state.anchoredCommentIds = hlRes.anchoredIds;
  state.deletedPinIds = hlRes.deletedPinIds;
  state.commentAnchorOrder = hlRes.anchorOrder;

  if (state.activeRevId) {
    paperBody
      .querySelectorAll(`[data-rev-id="${CSS.escape(state.activeRevId)}"]`)
      .forEach((el) => el.classList.add('is-active'));
  }

  scrollEl.scrollTop = prevScrollTop;
  if (state.findOpen && state.findQuery) {
    runFind({ scrollToActive: false });
  }
  scheduleMarginSyncAndConnectors();
}

function renderToc() {
  const pane = $('tocPane');
  pane.classList.toggle('open', state.tocOpen);
  const list = $('tocList');
  if (!state.toc.length) {
    list.innerHTML = `<div class="empty-cards">${escapeHtml(t().tocEmpty)}</div>`;
    return;
  }

  const q = state.tocFilter.trim().toLowerCase();
  const visibleComments = (state.doc?.comments || []).filter((c) => c.status === 'open');
  const revisions = getEffectiveRevisions();
  const docLen = getEffectiveContent().length;

  const items: string[] = [];
  for (let i = 0; i < state.toc.length; i++) {
    const h = state.toc[i];
    if (q && !h.text.toLowerCase().includes(q)) continue;
    const secStart = h.pos;
    const secEnd = i + 1 < state.toc.length ? state.toc[i + 1].pos : docLen + 1;
    const hasComment = visibleComments.some((c) => {
      const pos = state.commentAnchorOrder.get(c.id);
      if (typeof pos === 'number' && state.editorMode !== 'review') {
        return pos >= secStart && pos < secEnd;
      }
      return (c.headingContext || '').trim() === h.text.trim();
    });
    const hasRev = revisions.some((r) => r.newStart >= secStart && r.newStart < secEnd);
    const isAct = state.activeTocId === h.id;
    const dots =
      hasComment || hasRev
        ? `<span class="toc-item-dots">${hasComment ? '<span class="toc-dot comment" title="含批注"></span>' : ''}${hasRev ? '<span class="toc-dot rev" title="含待审修订"></span>' : ''}</span>`
        : '';
    items.push(`
      <button class="toc-item lvl-${Math.min(h.level, 4)}${isAct ? ' is-active' : ''}" data-jump-sec="${escapeHtml(h.id)}" data-jump-pos="${h.pos}" title="${escapeHtml(h.text)}">
        <span class="toc-item-text">${escapeHtml(h.text)}</span>
        ${dots}
      </button>
    `);
  }

  list.innerHTML = items.join('') || `<div class="empty-cards">${escapeHtml(t().findNoMatch)}</div>`;
}

function updateTocScrollSpy() {
  if (!state.tocOpen || !state.toc.length) return;
  let activeId: string | null = state.toc[0].id;

  if (state.editorMode === 'review') {
    const scroller = $('paperScroll');
    const scTop = scroller.getBoundingClientRect().top;
    const headings = Array.from(document.querySelectorAll<HTMLElement>('#paperBody .mdr-heading'));
    for (const el of headings) {
      if (el.getBoundingClientRect().top <= scTop + 110) {
        activeId = el.id || activeId;
      } else {
        break;
      }
    }
  } else if (liveEditor) {
    const scroller = $('liveScroll');
    const sheetOffset = $('liveEditorHost').offsetTop;
    const threshold = scroller.scrollTop - sheetOffset + 96;
    for (const h of state.toc) {
      if (liveEditor.getPosDocTop(h.pos) <= threshold) {
        activeId = h.id;
      } else {
        break;
      }
    }
  }

  if (activeId !== state.activeTocId) {
    state.activeTocId = activeId;
    const list = $('tocList');
    list.querySelectorAll<HTMLElement>('.toc-item.is-active').forEach((el) => el.classList.remove('is-active'));
    if (activeId) {
      const target = list.querySelector<HTMLElement>(`[data-jump-sec="${CSS.escape(activeId)}"]`);
      if (target) {
        target.classList.add('is-active');
        target.scrollIntoView({ block: 'nearest' });
      }
    }
  }
}

// ==================== Find & Replace (Ctrl+F / Ctrl+H) ====================
function buildFindRegex(): { regex: RegExp | null; invalid: boolean } {
  if (!state.findQuery) return { regex: null, invalid: false };
  const flags = state.findCase ? 'g' : 'gi';
  try {
    let source = state.findRegex
      ? state.findQuery
      : state.findQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (state.findWord) {
      source = `\\b(?:${source})\\b`;
    }
    return { regex: new RegExp(source, flags), invalid: false };
  } catch {
    return { regex: null, invalid: true };
  }
}

function updateFindBarUi(invalidRegex = false) {
  const d = t();
  const bar = $('findReplaceBar');
  bar.classList.toggle('open', state.findOpen);
  $('openFindBtn').classList.toggle('active', state.findOpen);
  $('replaceRow').style.display = state.replaceOpen ? 'flex' : 'none';
  $('toggleReplaceRowBtn').classList.toggle('expanded', state.replaceOpen);
  $('findCaseBtn').classList.toggle('active', state.findCase);
  $('findWordBtn').classList.toggle('active', state.findWord);
  $('findRegexBtn').classList.toggle('active', state.findRegex);

  const countEl = $('findCountLabel');
  const total = state.editorMode === 'review' ? state.reviewSearchMarks.length : state.findMatches.length;
  if (!state.findQuery) {
    countEl.textContent = '0 / 0';
    countEl.classList.remove('no-match');
  } else if (invalidRegex || total === 0) {
    countEl.textContent = invalidRegex ? 'Regex!' : d.findNoMatch;
    countEl.classList.add('no-match');
  } else {
    countEl.textContent = `${state.findActiveIdx + 1} / ${total}`;
    countEl.classList.remove('no-match');
  }

  const canReplace = state.editorMode !== 'review' && state.viewMode !== 'original' && total > 0;
  ($('replaceOneBtn') as HTMLButtonElement).disabled = !canReplace;
  ($('replaceAllBtn') as HTMLButtonElement).disabled = !canReplace;
}

function runFind(options?: { scrollToActive?: boolean; resetIndex?: boolean }) {
  const { regex, invalid } = buildFindRegex();
  if (!state.findOpen || !regex) {
    state.findMatches = [];
    state.findActiveIdx = -1;
    state.reviewSearchMarks = [];
    liveEditor?.setSearchMatches([], -1, false);
    const pb = document.getElementById('paperBody');
    if (pb) clearSearchHighlightsInContainer(pb);
    updateFindBarUi(invalid);
    return;
  }

  if (state.editorMode === 'review') {
    const pb = document.getElementById('paperBody');
    if (!pb) {
      updateFindBarUi(false);
      return;
    }
    const probe = applySearchHighlightsInContainer(pb, regex, 0);
    const total = probe.length;
    if (total === 0) {
      state.findActiveIdx = -1;
      state.reviewSearchMarks = [];
      updateFindBarUi(false);
      return;
    }
    const nextIdx = options?.resetIndex || state.findActiveIdx < 0 ? 0 : Math.min(state.findActiveIdx, total - 1);
    state.findActiveIdx = nextIdx;
    state.reviewSearchMarks = applySearchHighlightsInContainer(pb, regex, nextIdx);
    if (options?.scrollToActive && state.reviewSearchMarks[nextIdx]) {
      state.reviewSearchMarks[nextIdx].scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    updateFindBarUi(false);
    return;
  }

  const text = getEffectiveContent();
  const matches: Array<{ from: number; to: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    if (m[0].length === 0) {
      regex.lastIndex++;
      continue;
    }
    matches.push({ from: m.index, to: m.index + m[0].length });
    if (matches.length >= 2500) break;
  }
  state.findMatches = matches;
  if (!matches.length) {
    state.findActiveIdx = -1;
  } else if (options?.resetIndex || state.findActiveIdx < 0) {
    state.findActiveIdx = 0;
  } else {
    state.findActiveIdx = Math.min(state.findActiveIdx, matches.length - 1);
  }
  liveEditor?.setSearchMatches(matches, state.findActiveIdx, Boolean(options?.scrollToActive));
  updateFindBarUi(false);
}

function stepFind(delta: number) {
  const total = state.editorMode === 'review' ? state.reviewSearchMarks.length : state.findMatches.length;
  if (total === 0) return;
  state.findActiveIdx = (state.findActiveIdx + delta + total) % total;
  if (state.editorMode === 'review') {
    state.reviewSearchMarks.forEach((el, idx) => el.classList.toggle('is-active', idx === state.findActiveIdx));
    state.reviewSearchMarks[state.findActiveIdx]?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    updateFindBarUi(false);
  } else {
    liveEditor?.setSearchMatches(state.findMatches, state.findActiveIdx, true);
    updateFindBarUi(false);
  }
}

function openFindBar(withReplace: boolean) {
  if (!state.doc || state.doc.empty) return;
  state.findOpen = true;
  if (withReplace) state.replaceOpen = true;
  const selText =
    state.editorMode === 'review'
      ? (window.getSelection()?.toString() || '').trim()
      : (liveEditor?.getSelectedText() || '').trim();
  const inp = $('findInput') as HTMLInputElement;
  if (selText && !selText.includes('\n') && selText.length <= 80) {
    state.findQuery = selText;
    inp.value = selText;
  }
  updateFindBarUi(false);
  runFind({ scrollToActive: true, resetIndex: true });
  inp.focus();
  inp.select();
}

function closeFindBar() {
  if (!state.findOpen) return;
  state.findOpen = false;
  state.findMatches = [];
  state.findActiveIdx = -1;
  state.reviewSearchMarks = [];
  liveEditor?.setSearchMatches([], -1, false);
  const pb = document.getElementById('paperBody');
  if (pb) clearSearchHighlightsInContainer(pb);
  updateFindBarUi(false);
}

function replaceCurrentMatch() {
  if (state.editorMode === 'review' || state.viewMode === 'original') {
    showToast(t().replaceReadOnlyTip);
    return;
  }
  if (!liveEditor || state.findActiveIdx < 0 || state.findActiveIdx >= state.findMatches.length) return;
  const target = state.findMatches[state.findActiveIdx];
  const { regex } = buildFindRegex();
  const original = getEffectiveContent().slice(target.from, target.to);
  const insert = state.findRegex && regex ? original.replace(new RegExp(regex.source, state.findCase ? '' : 'i'), state.replaceQuery) : state.replaceQuery;
  liveEditor.replaceRange(target.from, target.to, insert);
  runFind({ scrollToActive: true, resetIndex: false });
  showToast(t().replacedCountToast(1), 1500);
}

function replaceAllMatches() {
  if (state.editorMode === 'review' || state.viewMode === 'original') {
    showToast(t().replaceReadOnlyTip);
    return;
  }
  if (!liveEditor || !state.findMatches.length) return;
  const { regex } = buildFindRegex();
  const text = getEffectiveContent();
  const singleRe = state.findRegex && regex ? new RegExp(regex.source, state.findCase ? '' : 'i') : null;
  const changes = state.findMatches.map((m) => ({
    from: m.from,
    to: m.to,
    insert: singleRe ? text.slice(m.from, m.to).replace(singleRe, state.replaceQuery) : state.replaceQuery,
  }));
  const count = changes.length;
  liveEditor.replaceAllRanges(changes);
  runFind({ scrollToActive: false, resetIndex: true });
  showToast(t().replacedCountToast(count), 2200);
}

// ==================== Word-Style Paragraph-Aligned Margin Sync & Dashed SVG Connectors ====================
const CATEGORY_STROKE_COLORS: Record<CommentCategory, string> = {
  revision: '#d97706',
  polish: '#ea580c',
  citation: '#0284c7',
  question: '#9333ea',
  praise: '#16a34a',
};

function getActivePaperScroller(): HTMLElement {
  return state.editorMode === 'review' ? $('paperScroll') : $('liveScroll');
}

function getCardDocAnchorPos(cardEl: HTMLElement): number | null {
  const cid = cardEl.dataset.commentCard;
  if (cid) {
    const pos = state.commentAnchorOrder.get(cid);
    if (typeof pos === 'number') return pos;
  }
  const rid = cardEl.dataset.revCard;
  if (rid) {
    const rev = getEffectiveRevisions().find((r) => r.id === rid);
    if (rev) return rev.newStart;
  }
  return null;
}

const CARD_CONNECTOR_OFFSET_Y = 22;

function getLastElementClientRect(el: HTMLElement): DOMRect {
  const rects = Array.from(el.getClientRects()).filter((q) => q.width > 0 || q.height > 0);
  return rects.length > 0 ? rects[rects.length - 1] : el.getBoundingClientRect();
}

function getCardTargetDocY(cardEl: HTMLElement): number | null {
  const scroller = getActivePaperScroller();
  const scRect = scroller.getBoundingClientRect();
  const cid = cardEl.dataset.commentCard;
  const rid = cardEl.dataset.revCard;
  const root = state.editorMode === 'review' ? document.getElementById('paperBody') : document.getElementById('liveEditorHost');

  // 1. Prefer mounted DOM rect for pixel-exact alignment to the actual wrapped visual line
  if (root) {
    let anchorEl: HTMLElement | null = null;
    if (cid) {
      const els = Array.from(root.querySelectorAll<HTMLElement>(`[data-comment-id="${CSS.escape(cid)}"]`));
      if (els.length > 0) anchorEl = els[els.length - 1];
    } else if (rid) {
      anchorEl = root.querySelector<HTMLElement>(`[data-rev-id="${CSS.escape(rid)}"]`);
    }
    if (anchorEl) {
      const r = getLastElementClientRect(anchorEl);
      if (r.width > 0 || r.height > 0) {
        if (anchorEl.classList.contains('mdr-fig-box') || anchorEl.classList.contains('mdr-fig-point')) {
          return r.top + r.height / 2 - scRect.top + scroller.scrollTop;
        }
        const drop = anchorEl.classList.contains('mdr-del-pin') ? 5.5 : 3;
        return r.bottom + drop - scRect.top + scroller.scrollTop;
      }
    }
  }

  // 2. Fallback to CM6 virtual line block position when the anchor is scrolled off-screen
  if (state.editorMode !== 'review' && liveEditor) {
    const pos = getCardDocAnchorPos(cardEl);
    if (pos !== null) {
      const hostEl = $('liveEditorHost');
      const hostTopInScroller = hostEl.getBoundingClientRect().top - scRect.top + scroller.scrollTop;
      return hostTopInScroller + liveEditor.getPosDocTop(pos) + 26;
    }
  }
  return null;
}

function layoutMarginSyncCards(preservedScrollTop?: number) {
  const listEl = $('reviewList');
  const shouldSync =
    state.marginSync &&
    state.reviewOpen &&
    window.innerWidth > 920 &&
    Boolean(state.doc && !state.doc.empty);

  const canvas = listEl.querySelector<HTMLElement>('.review-sync-canvas');
  if (!shouldSync || !canvas) {
    listEl.classList.remove('is-margin-sync');
    return;
  }

  const cards = Array.from(canvas.querySelectorAll<HTMLElement>('.review-card'));
  if (!cards.length) {
    listEl.classList.remove('is-margin-sync');
    return;
  }

  listEl.classList.add('is-margin-sync');
  const scroller = getActivePaperScroller();
  const scRect = scroller.getBoundingClientRect();
  const listRect = listEl.getBoundingClientRect();
  // Account for vertical header offset between paper scroll viewport and review list viewport
  const headerDelta = listRect.top - scRect.top;
  const paperHeight = Math.max(scroller.scrollHeight, scroller.clientHeight);
  let prevBottom = 6;

  for (const card of cards) {
    const rawY = getCardTargetDocY(card);
    const desired =
      rawY !== null ? Math.max(8, rawY - headerDelta - CARD_CONNECTOR_OFFSET_Y) : prevBottom + 10;
    const placedY = Math.max(desired, prevBottom + 10);
    card.style.top = `${Math.round(placedY)}px`;
    const h = card.offsetHeight || 110;
    prevBottom = placedY + h;
  }

  canvas.style.height = `${Math.max(paperHeight, prevBottom + 64)}px`;

  // Keep review margin smoothly locked to paper scroll unless user is actively wheel-scrolling the margin
  if (Date.now() >= state.manualReviewScrollUntil) {
    listEl.scrollTop = scroller.scrollTop;
  } else if (typeof preservedScrollTop === 'number') {
    listEl.scrollTop = preservedScrollTop;
  }
}

function getAnchorViewportPointForCard(
  cardEl: HTMLElement,
): { x: number; y: number; stemTopY?: number; isDeletedPin: boolean } | null {
  const cid = cardEl.dataset.commentCard;
  const rid = cardEl.dataset.revCard;
  const root = state.editorMode === 'review' ? document.getElementById('paperBody') : document.getElementById('liveEditorHost');
  if (!root) return null;

  if (cid) {
    const els = Array.from(root.querySelectorAll<HTMLElement>(`[data-comment-id="${CSS.escape(cid)}"]`));
    if (els.length > 0) {
      const el = els[els.length - 1];
      const r = getLastElementClientRect(el);
      if (r.width > 0 || r.height > 0) {
        if (el.classList.contains('mdr-fig-box') || el.classList.contains('mdr-fig-point')) {
          const midY = r.top + r.height / 2;
          return {
            x: r.right,
            y: midY,
            stemTopY: midY,
            isDeletedPin: false,
          };
        }
        const isDel = el.classList.contains('mdr-del-pin');
        return {
          x: isDel ? r.left + r.width / 2 : r.right,
          y: r.bottom + (isDel ? 5.5 : 3),
          stemTopY: isDel ? r.bottom : r.bottom - 1,
          isDeletedPin: isDel,
        };
      }
    }
    if (state.editorMode !== 'review' && liveEditor) {
      const pos = state.commentAnchorOrder.get(cid);
      if (typeof pos === 'number') {
        const vr = liveEditor.getPosViewportRect(pos);
        if (vr) {
          return {
            x: vr.right,
            y: vr.bottom + 3,
            stemTopY: vr.bottom,
            isDeletedPin: state.deletedPinIds.has(cid),
          };
        }
      }
    }
  }

  if (rid) {
    const el = root.querySelector<HTMLElement>(`[data-rev-id="${CSS.escape(rid)}"]`);
    if (el) {
      const r = getLastElementClientRect(el);
      if (r.width > 0 || r.height > 0) {
        return { x: r.right, y: r.bottom + 3, stemTopY: r.bottom - 1, isDeletedPin: false };
      }
    }
  }
  return null;
}

function drawMarginConnectors() {
  const svg = document.getElementById('marginConnectorSvg') as SVGSVGElement | null;
  if (!svg) return;

  if (!state.reviewOpen || window.innerWidth <= 920 || !state.doc || state.doc.empty) {
    svg.innerHTML = '';
    return;
  }

  const wsRect = $('workspace').getBoundingClientRect();
  const scroller = getActivePaperScroller();
  const scRect = scroller.getBoundingClientRect();
  const listEl = $('reviewList');
  const listRect = listEl.getBoundingClientRect();
  const sheetEl = state.editorMode === 'review' ? document.getElementById('paperSheet') : document.getElementById('livePaperSheet');
  const paperRight = sheetEl ? sheetEl.getBoundingClientRect().right : scRect.right - 20;

  const cards = Array.from(listEl.querySelectorAll<HTMLElement>('.review-card'));
  const paths: string[] = [];

  for (const card of cards) {
    const cid = card.dataset.commentCard;
    const rid = card.dataset.revCard;
    const cardKey = cid ? `c:${cid}` : rid ? `r:${rid}` : '';
    const isActive =
      (cid && state.activeCommentId === cid) ||
      (rid && state.activeRevId === rid) ||
      (cardKey && state.hoveredCardKey === cardKey);

    // Always draw connectors for comments; for revisions draw when active/hovered or in margin-sync with <= 12 cards
    if (rid && !isActive && cards.length > 12) continue;

    const cRect = card.getBoundingClientRect();
    if (cRect.bottom < listRect.top || cRect.top > listRect.bottom) continue;

    const anchorPt = getAnchorViewportPointForCard(card);
    if (!anchorPt) continue;
    if (anchorPt.y < scRect.top - 8 || anchorPt.y > scRect.bottom + 8) continue;

    const x1 = Math.max(scRect.left, Math.min(anchorPt.x, listRect.left - 8)) - wsRect.left;
    const y1 = anchorPt.y - wsRect.top;
    const stemY = typeof anchorPt.stemTopY === 'number' ? anchorPt.stemTopY - wsRect.top : y1;
    const x2 = cRect.left - wsRect.left;
    const y2 = Math.max(listRect.top + 8, Math.min(cRect.top + CARD_CONNECTOR_OFFSET_Y, listRect.bottom - 8)) - wsRect.top;

    if (x2 <= x1 + 6) continue;

    let color = '#d97706';
    if (cid) {
      const cObj = state.doc.comments?.find((x) => x.id === cid);
      const colorKey = getCommentColorKey(cObj || {});
      const entry = getPaletteEntry(colorKey);
      color = isDarkThemeActive() ? entry.strokeDark : entry.stroke;
    } else if (rid) {
      color = card.classList.contains('rev-delete') ? '#be1e2d' : '#2557d6';
    }

    const elbowX = Math.max(x1 + 12, Math.min(x2 - 14, paperRight - wsRect.left + 8));
    const dy = y2 - y1;
    const r = Math.min(8, Math.abs(dy) / 2, Math.max(0, (x2 - elbowX) / 2));
    // Start cleanly from bottom edge of anchor and glide through the inter-line gap so lines never strike across prose glyphs
    const prefixMove =
      Math.abs(y1 - stemY) > 1.2
        ? `M ${x1.toFixed(1)} ${stemY.toFixed(1)} L ${x1.toFixed(1)} ${y1.toFixed(1)} `
        : `M ${x1.toFixed(1)} ${y1.toFixed(1)} `;
    let dPath: string;
    if (Math.abs(dy) < 2) {
      dPath = `${prefixMove}L ${x2.toFixed(1)} ${y2.toFixed(1)}`;
    } else {
      const sy = dy > 0 ? 1 : -1;
      dPath =
        `${prefixMove}` +
        `L ${(elbowX - r).toFixed(1)} ${y1.toFixed(1)} ` +
        `Q ${elbowX.toFixed(1)} ${y1.toFixed(1)} ${elbowX.toFixed(1)} ${(y1 + sy * r).toFixed(1)} ` +
        `L ${elbowX.toFixed(1)} ${(y2 - sy * r).toFixed(1)} ` +
        `Q ${elbowX.toFixed(1)} ${y2.toFixed(1)} ${(elbowX + r).toFixed(1)} ${y2.toFixed(1)} ` +
        `L ${x2.toFixed(1)} ${y2.toFixed(1)}`;
    }

    const opacity = isActive ? '0.9' : '0.36';
    const width = isActive ? '1.8' : '1.15';
    const dash = isActive ? '5 3' : '3.5 3';
    paths.push(
      `<path d="${dPath}" fill="none" stroke="${color}" stroke-width="${width}" stroke-opacity="${opacity}" stroke-dasharray="${dash}" stroke-linecap="round" stroke-linejoin="round" />`,
    );
    if (isActive || anchorPt.isDeletedPin) {
      paths.push(`<circle cx="${x1.toFixed(1)}" cy="${y1.toFixed(1)}" r="${isActive ? '2.8' : '2.2'}" fill="${color}" fill-opacity="${isActive ? '0.95' : '0.65'}" />`);
    }
    if (isActive) {
      paths.push(`<circle cx="${x2.toFixed(1)}" cy="${y2.toFixed(1)}" r="2.8" fill="${color}" fill-opacity="0.95" />`);
    }
  }

  svg.innerHTML = paths.join('');
}

function scheduleMarginSyncAndConnectors(reLayout = false) {
  if (connectorRafId !== null) window.cancelAnimationFrame(connectorRafId);
  connectorRafId = window.requestAnimationFrame(() => {
    connectorRafId = null;
    if (reLayout) {
      layoutMarginSyncCards();
    } else if (state.marginSync && state.reviewOpen && window.innerWidth > 920) {
      const listEl = $('reviewList');
      if (listEl.classList.contains('is-margin-sync') && Date.now() >= state.manualReviewScrollUntil) {
        listEl.scrollTop = getActivePaperScroller().scrollTop;
      }
    }
    drawMarginConnectors();
    updateTocScrollSpy();
  });
}

function renderReviewSidebar(options?: { force?: boolean }) {
  const pane = $('reviewPane');
  pane.classList.toggle('collapsed', !state.reviewOpen);
  syncDrawerBackdrop();
  const doc = state.doc;
  const listEl = $('reviewList');

  const comments = doc?.comments || [];
  const revisions = getEffectiveRevisions();
  const visibleComments = comments.filter((c) => state.showResolved || c.status === 'open');
  const openCount = comments.filter((c) => c.status === 'open').length;

  const d = t();
  $('tabAllCount').textContent = String(visibleComments.length + revisions.length);
  $('tabCommentsCount').textContent = String(openCount);
  $('tabRevisionsCount').textContent = String(revisions.length);

  document.querySelectorAll<HTMLButtonElement>('.review-tab').forEach((t) => {
    t.classList.toggle('active', t.dataset.rightTab === state.rightTab);
  });

  // Preserve unsent reply / edit textarea drafts during background 5s polling or typing debounce!
  if (!options?.force) {
    const active = document.activeElement as HTMLElement | null;
    if (active && listEl.contains(active) && (active.id.startsWith('replyInput_') || active.id.startsWith('editInput_'))) {
      return;
    }
  }

  if (!doc || doc.empty) {
    $('reviewerBar').style.display = 'none';
    listEl.innerHTML = `<div class="empty-cards">${escapeHtml(d.emptyCardsNoDoc)}</div>`;
    return;
  }

  const syncBtn = $('marginSyncToggleBtn');
  syncBtn.classList.toggle('active', state.marginSync);
  $('marginSyncLabel').textContent = state.marginSync ? d.marginSyncFollow : d.marginSyncList;

  // Render Word-style Per-Reviewer Color & Filter Legend Bar
  const authorColorMap = getEffectiveAuthorColorMap();
  const reviewerCounts = new Map<string, number>();
  for (const c of visibleComments) {
    const name = normalizeAuthorName(c.author);
    reviewerCounts.set(name, (reviewerCounts.get(name) || 0) + 1);
  }
  if (state.authorFilter && !reviewerCounts.has(state.authorFilter)) {
    state.authorFilter = null;
  }
  const ICO_SPARKLE =
    '<svg class="ai-sparkle-ico" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2l2.1 6.9L21 11l-6.9 2.1L12 20l-2.1-6.9L3 11l6.9-2.1L12 2z"/></svg>';

  const revBar = $('reviewerBar');
  if (state.commentColorMode === 'author' && reviewerCounts.size > 0 && state.rightTab !== 'revisions') {
    revBar.style.display = 'flex';
    revBar.innerHTML = Array.from(reviewerCounts.entries())
      .map(([name, cnt]) => {
        const cKey = resolveCommentColorKey(
          { author: name },
          'author',
          authorColorMap,
          state.reviewerColors,
          state.aiReviewerColor,
        );
        const isFiltered = state.authorFilter === name;
        const isAi = isAiReviewerName(name);
        return `
          <span class="reviewer-chip ${isAi ? 'is-ai' : ''} ${isFiltered ? 'is-filtered' : ''}">
            <button type="button" class="reviewer-dot-btn rc-${cKey}" data-pick-author-color="${escapeHtml(name)}" title="${escapeHtml(d.reviewerChipColorTip)}"></button>
            <button type="button" class="reviewer-chip-name" data-filter-author="${escapeHtml(name)}" title="${escapeHtml(d.reviewerChipFilterTip)}">
              ${isAi ? ICO_SPARKLE : ''}<span>${escapeHtml(name)}</span>
              <span class="reviewer-chip-count">${cnt}</span>
            </button>
          </span>
        `;
      })
      .join('');
  } else {
    revBar.style.display = 'none';
  }

  const filteredComments = state.authorFilter
    ? visibleComments.filter((c) => normalizeAuthorName(c.author) === state.authorFilter)
    : visibleComments;

  const entries: Array<{ sortPos: number; group: number; html: string }> = [];

  const ICO_CHECK = '<svg class="ico ico-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
  const ICO_X = '<svg class="ico ico-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
  const ICO_REPLY = '<svg class="ico ico-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/></svg>';
  const ICO_EDIT = '<svg class="ico ico-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>';
  const ICO_TRASH = '<svg class="ico ico-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>';

  if (state.rightTab === 'all' || state.rightTab === 'comments') {
    const curMd = getEffectiveContent();
    filteredComments.forEach((c) => {
      const safeCat = safeCategory(c.category);
      const cat = getCategoryMeta(safeCat);
      const authorName = normalizeAuthorName(c.author);
      const isAi = isAiReviewerName(authorName);
      const colorKey = resolveCommentColorKey(
        c,
        state.commentColorMode,
        authorColorMap,
        state.reviewerColors,
        state.aiReviewerColor,
      );
      const authorColorKey = resolveCommentColorKey(
        { author: authorName },
        'author',
        authorColorMap,
        state.reviewerColors,
        state.aiReviewerColor,
      );
      const isAct = state.activeCommentId === c.id;
      const isAnchored = state.anchoredCommentIds.has(c.id);
      const isDeletedPin = state.deletedPinIds.has(c.id);
      const checked = state.selectedCommentIds.has(c.id);
      const isEditing = state.editingCommentId === c.id;
      const isReplying = state.replyingCommentId === c.id;
      const initial = authorName.slice(0, 1).toUpperCase();
      let sortPos = state.commentAnchorOrder.get(c.id);
      if (typeof sortPos !== 'number') {
        const res = resolveCommentAnchorInMarkdown(curMd, c, revisions);
        sortPos = res.from;
        state.commentAnchorOrder.set(c.id, sortPos);
      }

      const aiEntry = getPaletteEntry(state.aiReviewerColor);
      const aiStroke = isDarkThemeActive() ? aiEntry.strokeDark : aiEntry.stroke;
      const repliesHtml = c.replies.length
        ? `<div class="card-replies">${c.replies
            .map((r) => {
              const rIsAi = isAiReviewerName(r.author);
              const rStyle = rIsAi ? ` style="border-left-color:${aiStroke};"` : '';
              return `
              <div class="reply-item ${rIsAi ? 'is-ai-reply' : ''}"${rStyle}>
                <div class="reply-meta">
                  <span class="reply-author-wrap">${rIsAi ? `<span style="color:${aiStroke};display:inline-flex;">${ICO_SPARKLE}</span>` : ''}<span>${escapeHtml(r.author)}</span>${rIsAi ? `<span class="ai-role-badge" style="color:${aiStroke};background:${aiStroke}22;">AI</span>` : ''}</span>
                  <span class="card-time">${formatTime(r.createdAt)}</span>
                </div>
                <div>${escapeHtml(r.body)}</div>
              </div>
            `;
            })
            .join('')}</div>`
        : '';

      const editBoxHtml = isEditing
        ? `<div class="inline-reply-box" data-stop-card>
            <textarea id="editInput_${escapeHtml(c.id)}">${escapeHtml(c.body)}</textarea>
            <div style="display:flex;gap:5px;justify-content:flex-end;">
              <button class="mini-btn" data-cancel-edit>${escapeHtml(d.cancel)}</button>
              <button class="mini-btn accept" data-save-edit="${escapeHtml(c.id)}">${escapeHtml(d.btnSave)}</button>
            </div>
          </div>`
        : `<div class="card-body">${escapeHtml(c.body)}</div>`;

      const replyBoxHtml = isReplying
        ? `<div class="inline-reply-box" data-stop-card>
            <textarea id="replyInput_${escapeHtml(c.id)}" placeholder="${escapeHtml(d.replyPlaceholder)}"></textarea>
            <div style="display:flex;gap:5px;justify-content:flex-end;">
              <button class="mini-btn" data-cancel-reply>${escapeHtml(d.cancel)}</button>
              <button class="mini-btn accept" data-submit-reply="${escapeHtml(c.id)}">${escapeHtml(d.btnReply)}</button>
            </div>
          </div>`
        : '';

      const pinBadgeHtml = isDeletedPin
        ? `<span class="badge red" title="${escapeHtml(d.badgeDeletedPinTitle)}">${escapeHtml(d.badgeDeletedPin)}</span>`
        : !isAnchored && c.status === 'open'
          ? `<span class="badge red" title="${escapeHtml(d.badgeOrphanTitle)}">${escapeHtml(d.badgeOrphan)}</span>`
          : '';

      let quoteOrFigHtml = `<div class="card-quote">“${escapeHtml(c.quote)}”</div>`;
      if (c.imageAnchor?.src) {
        const fname = c.imageAnchor.src.split(/[\\/]/).pop() || c.imageAnchor.src;
        const region = describeImageRegionUi(c.imageAnchor, state.resolvedLang);
        const curImgMtime = getLatestImageMtimeMs(c.imageAnchor.src);
        const isStaleFig = Boolean(
          curImgMtime && c.imageAnchor.imageMtimeMs && curImgMtime > c.imageAnchor.imageMtimeMs + 500,
        );
        quoteOrFigHtml = `
          <div class="card-fig-meta" data-stop-card>
            <span class="card-fig-label" title="${escapeHtml(c.imageAnchor.src)}">🖼 ${escapeHtml(fname)} · ${escapeHtml(region)}</span>
            ${isStaleFig ? `<span class="badge blue">${escapeHtml(d.figBadgeUpdated)}</span>` : ''}
            <button type="button" class="card-fig-inspect-btn" data-inspect-figure="${escapeHtml(c.id)}">${escapeHtml(d.figBadgeZoom)}</button>
          </div>
        `;
      }

      entries.push({
        sortPos,
        group: 0,
        html: `
        <div class="review-card cat-${safeCat} rc-${colorKey} ${isAi ? 'is-ai-card' : ''} ${c.status === 'resolved' ? 'is-resolved' : ''} ${isAct ? 'is-active' : ''}" data-comment-card="${escapeHtml(c.id)}">
          <div class="card-head">
            <input type="checkbox" data-select-comment="${escapeHtml(c.id)}" ${checked ? 'checked' : ''} />
            <button type="button" class="author-avatar author-avatar-btn ${isAi ? 'is-ai' : ''} rc-${authorColorKey}" data-pick-author-color="${escapeHtml(authorName)}" data-stop-card title="${escapeHtml(d.reviewerChipColorTip)}">${isAi ? ICO_SPARKLE : escapeHtml(initial)}</button>
            <span class="card-author">${escapeHtml(authorName)}</span>
            ${isAi ? `<span class="ai-role-badge" style="color:${aiStroke};background:${aiStroke}22;">AI</span>` : ''}
            <span class="badge ${cat.badge}"><span class="cat-dot cat-dot-${safeCat}"></span>${escapeHtml(cat.label)}</span>
            ${c.status === 'resolved' ? `<span class="badge green">${escapeHtml(d.badgeResolved)}</span>` : ''}
            ${pinBadgeHtml}
            <span class="card-time">${formatTime(c.createdAt)}</span>
          </div>
          ${quoteOrFigHtml}
          ${editBoxHtml}
          ${repliesHtml}
          ${replyBoxHtml}
          <div class="card-actions" data-stop-card>
            <button class="mini-btn" data-open-reply="${escapeHtml(c.id)}">${ICO_REPLY}<span>${escapeHtml(d.btnReply)}</span></button>
            <button class="mini-btn" data-start-edit="${escapeHtml(c.id)}">${ICO_EDIT}<span>${escapeHtml(d.btnEdit)}</span></button>
            <button class="mini-btn" data-toggle-resolve="${escapeHtml(c.id)}" data-next-status="${c.status === 'open' ? 'resolved' : 'open'}">
              ${ICO_CHECK}<span>${escapeHtml(c.status === 'open' ? d.btnResolve : d.btnReopen)}</span>
            </button>
            <button class="mini-btn danger-ghost" data-delete-comment="${escapeHtml(c.id)}" title="${escapeHtml(d.btnDelete)}">${ICO_TRASH}</button>
          </div>
        </div>
      `,
      });
    });
  }

  if (state.rightTab === 'all' || state.rightTab === 'revisions') {
    revisions.forEach((h, idx) => {
      const badgeCls = h.type === 'insert' ? 'blue' : h.type === 'delete' ? 'red' : 'purple';
      const isAct = state.activeRevId === h.id;
      entries.push({
        sortPos: h.newStart,
        group: 1,
        html: `
        <div class="review-card rev-card ${h.type === 'delete' ? 'rev-delete' : ''} ${isAct ? 'is-active' : ''}" data-rev-card="${escapeHtml(h.id)}">
          <div class="card-head">
            <span class="badge ${badgeCls}">${escapeHtml(d.revBadge(idx + 1, h.type))}</span>
            <span class="card-time">${escapeHtml(h.headingContext || `L${h.lineNumber}`)}</span>
          </div>
          <div class="rev-diff-preview">
            ${h.previewOld ? `<div class="rev-diff-old"><span class="diff-sign">−</span><span class="diff-txt">${escapeHtml(h.previewOld)}</span></div>` : ''}
            ${h.previewNew ? `<div class="rev-diff-new"><span class="diff-sign">+</span><span class="diff-txt">${escapeHtml(h.previewNew)}</span></div>` : ''}
          </div>
          <div class="card-actions">
            <button class="mini-btn accept" data-accept-hunk="${escapeHtml(h.id)}">${ICO_CHECK}<span>${escapeHtml(d.btnAccept)}</span></button>
            <button class="mini-btn reject" data-reject-hunk="${escapeHtml(h.id)}">${ICO_X}<span>${escapeHtml(d.btnReject)}</span></button>
          </div>
        </div>
      `,
      });
    });
  }

  if (state.marginSync) {
    entries.sort((a, b) => a.sortPos - b.sortPos || a.group - b.group);
  } else {
    entries.sort((a, b) => a.group - b.group || a.sortPos - b.sortPos);
  }

  const prevListScroll = listEl.scrollTop;
  if (!entries.length) {
    listEl.classList.remove('is-margin-sync');
    listEl.innerHTML = `
      <div class="empty-cards">
        ${state.rightTab === 'revisions' ? d.emptyCardsNoRev : d.emptyCardsNoComment}
      </div>
    `;
  } else if (state.marginSync && window.innerWidth > 920) {
    listEl.innerHTML = `<div class="review-sync-canvas">${entries.map((e) => e.html).join('')}</div>`;
    layoutMarginSyncCards(prevListScroll);
  } else {
    listEl.classList.remove('is-margin-sync');
    listEl.innerHTML = entries.map((e) => e.html).join('');
    listEl.scrollTop = prevListScroll;
  }
  scheduleMarginSyncAndConnectors(true);
}

function renderStatusBar() {
  const doc = state.doc;
  const d = t();
  const dot = $('statusDot');
  if (!doc || doc.empty) {
    dot.className = 'status-dot synced';
    $('statusLeft').textContent = d.statusReady;
    $('statusRight').textContent = '';
    return;
  }
  const counts = countAcademicWords(getEffectiveContent());
  const openComments = (doc.comments || []).filter((c) => c.status === 'open').length;
  const revCount = getEffectiveRevisions().length;
  const saveLabel = state.saving ? d.statusSaving : state.dirty ? d.statusDirty : d.statusSynced;
  dot.className = `status-dot ${state.saving ? 'saving' : state.dirty ? 'dirty' : 'synced'}`;
  const linePart =
    state.editorMode !== 'review' && state.totalLines > 0
      ? ` · ${d.statusLine(state.cursorLine, state.totalLines)}`
      : '';
  $('statusLeft').textContent = `${saveLabel}${linePart} · ${d.statusWords(counts.total, counts.cjk, counts.words)} · ${d.statusComments(openComments)} · ${d.statusRevs(revCount)}`;
  $('statusRight').textContent = doc.baseline ? d.statusBaseline(doc.baseline.label, formatTime(doc.baseline.updatedAt)) : '';
}

function renderAll(options?: { resetHistory?: boolean; preserveSelection?: boolean }) {
  renderHeaderState();
  renderFileMenu();
  renderBaselineMenu();
  renderCiteMenu();
  syncCenterView(options);
  renderReviewSidebar();
  renderStatusBar();
  if (state.findOpen && state.findQuery) {
    runFind({ scrollToActive: false });
  }
  scheduleMarginSyncAndConnectors(true);
}

function closeDropdowns(exceptId?: string) {
  document.querySelectorAll('.dropdown-menu').forEach((m) => {
    if (m.id !== exceptId) m.classList.remove('open');
  });
}

function toggleDropdown(id: string) {
  const el = $(id);
  const willOpen = !el.classList.contains('open');
  closeDropdowns(willOpen ? id : undefined);
  el.classList.toggle('open', willOpen);
}

function closePopovers() {
  $('selectionPill').classList.remove('open');
  $('composerPopover').classList.remove('open');
  $('revPopover').classList.remove('open');
  closeReviewerColorPicker();
}

function clampPopoverPosition(left: number, top: number, width: number, height: number) {
  const pad = 10;
  const x = Math.max(pad, Math.min(left, window.innerWidth - width - pad));
  const y = Math.max(pad, Math.min(top, window.innerHeight - height - pad));
  return { x, y };
}

function capturePureReviewSelection(): typeof state.pendingSelection {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const paperBody = document.getElementById('paperBody');
  if (!paperBody) return null;

  const range = sel.getRangeAt(0);
  if (!paperBody.contains(range.commonAncestorContainer)) return null;

  const quote = sel.toString().trim();
  if (quote.length < 1) return null;

  const parentEl =
    range.startContainer.nodeType === Node.TEXT_NODE
      ? range.startContainer.parentElement
      : (range.startContainer as HTMLElement);
  const block = parentEl?.closest('p, li, blockquote, td, th, h1, h2, h3, h4, h5, h6') || paperBody;
  const blockText = block.textContent || '';
  const idx = blockText.indexOf(quote);
  const prefix = idx > 0 ? blockText.slice(Math.max(0, idx - 36), idx) : '';
  const suffix = idx >= 0 ? blockText.slice(idx + quote.length, idx + quote.length + 36) : '';

  let headingContext = '';
  const allHeadings = Array.from(paperBody.querySelectorAll<HTMLElement>('.mdr-heading'));
  const selRect = range.getBoundingClientRect();
  for (const h of allHeadings) {
    if (h.getBoundingClientRect().top <= selRect.top + 8) {
      headingContext = h.textContent?.trim() || '';
    } else {
      break;
    }
  }

  let lineHint = 0;
  const content = getEffectiveContent();
  if (content) {
    const rawIdx = content.indexOf(quote.slice(0, 30));
    if (rawIdx >= 0) lineHint = content.slice(0, rawIdx).split('\n').length;
  }

  return { quote, prefix, suffix, headingContext, lineHint, rect: selRect };
}

function openCommentComposer() {
  const sel = state.pendingSelection;
  if (!sel) return;
  $('selectionPill').classList.remove('open');
  const pop = $('composerPopover');
  $('composerQuote').textContent = `“${sel.quote.slice(0, 120)}${sel.quote.length > 120 ? '…' : ''}”`;
  const authInp = $('composerAuthorInput') as HTMLInputElement;
  authInp.value = getCurrentAuthorName();
  const knownAuthors = new Set<string>([
    getCurrentAuthorName(),
    t().authorSelf,
    state.resolvedLang === 'zh-CN' ? '导师' : 'Advisor',
    state.resolvedLang === 'zh-CN' ? '审稿人 1' : 'Reviewer 1',
    state.resolvedLang === 'zh-CN' ? '审稿人 2' : 'Reviewer 2',
  ]);
  for (const c of state.doc?.comments || []) {
    if (c.author?.trim()) knownAuthors.add(c.author.trim());
  }
  $('reviewerAuthorList').innerHTML = Array.from(knownAuthors)
    .map((a) => `<option value="${escapeHtml(a)}"></option>`)
    .join('');
  syncComposerAuthorDot();

  const input = $('composerInput') as HTMLTextAreaElement;
  input.value = '';
  const { x, y } = clampPopoverPosition(sel.rect.left, sel.rect.bottom + 8, 320, 265);
  pop.style.left = `${x}px`;
  pop.style.top = `${y}px`;
  pop.classList.add('open');
  input.focus();
}

async function submitNewComment() {
  const doc = state.doc;
  const sel = state.pendingSelection;
  const input = $('composerInput') as HTMLTextAreaElement;
  const body = input.value.trim();
  if (!doc?.filePath || !sel || !body) return;
  const authInp = $('composerAuthorInput') as HTMLInputElement;
  const chosenAuthor = authInp.value.trim() || getCurrentAuthorName();
  if (chosenAuthor !== state.currentAuthor) {
    state.currentAuthor = chosenAuthor;
    scheduleSaveUiPrefs();
  }

  try {
    const res = await callTool<{ comment: ReviewCommentUI; comments: ReviewCommentUI[]; sidecarMtimeMs?: number }>(
      'review_add_comment',
      {
        filePath: doc.filePath,
        quote: sel.quote,
        prefix: sel.prefix,
        suffix: sel.suffix,
        headingContext: sel.headingContext,
        lineHint: sel.lineHint,
        body,
        category: state.composerCategory,
        author: chosenAuthor,
      },
    );
    doc.comments = res.comments;
    if (res.sidecarMtimeMs) state.lastSidecarMtimeMs = res.sidecarMtimeMs;
    state.activeCommentId = res.comment.id;
    state.reviewOpen = true;
    if (state.rightTab === 'revisions') state.rightTab = 'comments';
    state.pendingSelection = null;
    window.getSelection()?.removeAllRanges();
    closePopovers();
    renderAll({ preserveSelection: true });
    scrollCardIntoView(res.comment.id);
    showToast(bi('已添加批注', 'Comment added'));
  } catch (err) {
    showToast(bi(`保存批注失败：${err instanceof Error ? err.message : String(err)}`, `Failed to save comment: ${err instanceof Error ? err.message : String(err)}`), 3500);
  }
}

// ==================== Zoomed Figure Region Annotation Lightbox & Canvas Snapshot ====================
function getFigModalCurrentColorKey(): ReviewerColorKey {
  const inp = document.getElementById('figAuthorInput') as HTMLInputElement | null;
  const name = normalizeAuthorName(inp?.value || getCurrentAuthorName());
  const map = buildAuthorColorMap(
    [...(state.doc?.comments || []).map((c) => c.author), name],
    state.reviewerColors,
    state.aiReviewerColor,
  );
  return resolveCommentColorKey(
    { author: name, category: state.figModal.category },
    state.commentColorMode,
    map,
    state.reviewerColors,
    state.aiReviewerColor,
  );
}

function syncFigModalAuthorDot() {
  const dot = document.getElementById('figColorDotBtn');
  if (!dot) return;
  const inp = document.getElementById('figAuthorInput') as HTMLInputElement | null;
  const name = normalizeAuthorName(inp?.value || getCurrentAuthorName());
  const map = buildAuthorColorMap(
    [...(state.doc?.comments || []).map((c) => c.author), name],
    state.reviewerColors,
    state.aiReviewerColor,
  );
  const key = resolveCommentColorKey({ author: name }, 'author', map, state.reviewerColors, state.aiReviewerColor);
  dot.className = `reviewer-dot-btn rc-${key}`;
  dot.title = t().reviewerChipColorTip;
  updateFigDraftUi();
}

function renderFigModalExistingOverlays() {
  const host = $('figAnnotExisting');
  host.innerHTML = '';
  const rawSrc = state.figModal.rawSrc;
  const comments = (state.doc?.comments || []).filter(
    (c) =>
      c.imageAnchor?.src &&
      imageRefsMatch(c.imageAnchor.src, rawSrc) &&
      (state.showResolved || c.status === 'open' || c.id === state.figModal.focusCommentId),
  );
  comments.forEach((c, idx) => {
    const a = c.imageAnchor!;
    const colorKey = getCommentColorKey(c);
    const isFocus = c.id === state.figModal.focusCommentId || c.id === state.activeCommentId;
    const el = document.createElement('div');
    if (a.kind === 'point' || (a.w <= 0.001 && a.h <= 0.001)) {
      el.className = `mdr-fig-point mdr-fig-rc-${colorKey}${isFocus ? ' is-active' : ''}${c.status === 'resolved' ? ' is-resolved' : ''}`;
      el.style.left = `${(a.x * 100).toFixed(2)}%`;
      el.style.top = `${(a.y * 100).toFixed(2)}%`;
    } else {
      el.className = `mdr-fig-box mdr-fig-rc-${colorKey}${isFocus ? ' is-active' : ''}${c.status === 'resolved' ? ' is-resolved' : ''}`;
      el.style.left = `${(a.x * 100).toFixed(2)}%`;
      el.style.top = `${(a.y * 100).toFixed(2)}%`;
      el.style.width = `${(a.w * 100).toFixed(2)}%`;
      el.style.height = `${(a.h * 100).toFixed(2)}%`;
    }
    el.dataset.figExistingId = c.id;
    el.title = `${c.author}: ${c.body}`;
    el.innerHTML = `<span class="mdr-fig-badge">${idx + 1}</span>`;
    host.appendChild(el);
  });
}

function updateFigDraftUi() {
  const draftEl = $('figAnnotDraft');
  const pill = $('figModalRegionPill');
  const d = t();
  const draft = state.figModal.draft;
  if (!draft) {
    draftEl.style.display = 'none';
    pill.textContent = state.figModal.tool === 'point' ? d.figModalPoint : d.figModalRect;
    return;
  }
  const colorKey = getFigModalCurrentColorKey();
  const entry = getPaletteEntry(colorKey);
  const stroke = isDarkThemeActive() ? entry.strokeDark : entry.stroke;
  draftEl.style.display = 'block';
  draftEl.style.setProperty('--fig-draft-color', stroke);
  if (draft.kind === 'point') {
    draftEl.className = 'fig-annot-draft is-point';
    draftEl.style.left = `${(draft.x * 100).toFixed(2)}%`;
    draftEl.style.top = `${(draft.y * 100).toFixed(2)}%`;
    draftEl.style.width = '';
    draftEl.style.height = '';
    const region = describeImageRegionUi({ src: state.figModal.rawSrc, ...draft }, state.resolvedLang);
    pill.textContent = `${region} (${Math.round(draft.x * 100)}%, ${Math.round(draft.y * 100)}%)`;
  } else {
    draftEl.className = 'fig-annot-draft is-rect';
    draftEl.style.left = `${(draft.x * 100).toFixed(2)}%`;
    draftEl.style.top = `${(draft.y * 100).toFixed(2)}%`;
    draftEl.style.width = `${(draft.w * 100).toFixed(2)}%`;
    draftEl.style.height = `${(draft.h * 100).toFixed(2)}%`;
    const region = describeImageRegionUi({ src: state.figModal.rawSrc, ...draft }, state.resolvedLang);
    pill.textContent = `${region} · ${Math.round(draft.w * 100)}%×${Math.round(draft.h * 100)}%`;
  }
}

async function openFigureAnnotator(rawSrc: string, focusCommentId?: string | null) {
  if (!state.doc?.filePath || !rawSrc) return;
  closePopovers();
  closeDropdowns();

  state.figModal.open = true;
  state.figModal.rawSrc = rawSrc;
  state.figModal.tool = 'rect';
  state.figModal.draft = null;
  state.figModal.dragging = false;
  state.figModal.focusCommentId = focusCommentId || null;
  state.figModal.imageMtimeMs = getLatestImageMtimeMs(rawSrc);

  const fname = rawSrc.split(/[\\/]/).pop() || rawSrc;
  $('figModalFileName').textContent = fname;
  $('figModalFileName').title = rawSrc;

  document.querySelectorAll<HTMLButtonElement>('[data-fig-tool]').forEach((b) => {
    b.classList.toggle('active', b.dataset.figTool === state.figModal.tool);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-fig-cat]').forEach((b) => {
    b.classList.toggle('active', b.dataset.figCat === state.figModal.category);
  });

  const authInp = $('figAuthorInput') as HTMLInputElement;
  authInp.value = getCurrentAuthorName();
  const knownAuthors = new Set<string>([
    getCurrentAuthorName(),
    t().authorSelf,
    state.resolvedLang === 'zh-CN' ? '导师' : 'Advisor',
    state.resolvedLang === 'zh-CN' ? '审稿人 1' : 'Reviewer 1',
    state.resolvedLang === 'zh-CN' ? '审稿人 2' : 'Reviewer 2',
  ]);
  for (const c of state.doc?.comments || []) {
    if (c.author?.trim()) knownAuthors.add(c.author.trim());
  }
  $('reviewerAuthorList').innerHTML = Array.from(knownAuthors)
    .map((a) => `<option value="${escapeHtml(a)}"></option>`)
    .join('');

  ($('figModalInput') as HTMLTextAreaElement).value = '';
  syncFigModalAuthorDot();
  renderFigModalExistingOverlays();
  updateFigDraftUi();

  const imgEl = $('figModalImg') as HTMLImageElement;
  let dataUri = state.doc.images?.[rawSrc];
  if (!dataUri && state.doc.images) {
    for (const [k, v] of Object.entries(state.doc.images)) {
      if (imageRefsMatch(k, rawSrc)) {
        dataUri = v;
        break;
      }
    }
  }
  if (dataUri) {
    imgEl.src = dataUri;
  } else {
    imgEl.removeAttribute('src');
    const loaded = await loadPaperImageOnDemand(rawSrc);
    if (!state.figModal.open || state.figModal.rawSrc !== rawSrc) return;
    if (loaded.ok && loaded.dataUri) {
      imgEl.src = loaded.dataUri;
      if (loaded.mtimeMs) state.figModal.imageMtimeMs = loaded.mtimeMs;
    } else {
      showToast(bi(`无法加载图片：${loaded.reason || rawSrc}`, `Cannot load figure: ${loaded.reason || rawSrc}`), 3400);
      closeFigureAnnotator();
      return;
    }
  }

  $('figureAnnotateModal').classList.add('open');
}

function closeFigureAnnotator() {
  state.figModal.open = false;
  state.figModal.dragging = false;
  state.figModal.draft = null;
  state.figModal.focusCommentId = null;
  $('figureAnnotateModal').classList.remove('open');
}

function findFigureHeadingAndLine(rawSrc: string): { headingContext: string; lineHint: number } {
  const lines = getEffectiveContent().split('\n');
  let headingContext = '';
  for (let i = 0; i < lines.length; i++) {
    const hm = lines[i].match(/^#{1,6}\s+(.+)$/);
    if (hm) headingContext = hm[1].trim();
    const imgM =
      lines[i].match(/!\[[^\]]*\]\(([^)\n]+)\)/) ||
      lines[i].match(/!\[\[([^\]|\n]+?)(?:\|[^\]]*)?\]\]/) ||
      lines[i].match(/<img\b[^>]*\bsrc=["']([^"']+)["']/i);
    if (imgM) {
      const cleaned = imgM[1].trim().replace(/^<|>$/g, '').replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, '').trim();
      if (imageRefsMatch(cleaned, rawSrc)) {
        return { headingContext, lineHint: i + 1 };
      }
    }
  }
  return { headingContext, lineHint: 0 };
}

function renderAnnotatedSnapshotDataUri(
  imgEl: HTMLImageElement,
  anchor: ImageAnchorUI,
  strokeHex: string,
  badgeNum: number,
): string | undefined {
  try {
    const nw = imgEl.naturalWidth || imgEl.width;
    const nh = imgEl.naturalHeight || imgEl.height;
    if (nw <= 0 || nh <= 0) return undefined;
    const maxDim = 1600;
    const scale = Math.min(1, maxDim / Math.max(nw, nh));
    const cw = Math.max(1, Math.round(nw * scale));
    const ch = Math.max(1, Math.round(nh * scale));
    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    ctx.drawImage(imgEl, 0, 0, cw, ch);

    const lineW = Math.max(3, Math.round(Math.min(cw, ch) * 0.006));
    const fontSize = Math.max(14, Math.round(Math.min(cw, ch) * 0.028));

    if (anchor.kind === 'point' || (anchor.w <= 0.001 && anchor.h <= 0.001)) {
      const px = anchor.x * cw;
      const py = anchor.y * ch;
      const rad = Math.max(13, Math.round(fontSize * 0.8));
      // Outer crisp white halo + reviewer-colored circle
      ctx.beginPath();
      ctx.arc(px, py, rad + 2.5, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();

      ctx.beginPath();
      ctx.arc(px, py, rad, 0, Math.PI * 2);
      ctx.fillStyle = strokeHex;
      ctx.fill();

      ctx.fillStyle = '#ffffff';
      ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(badgeNum), px, py + 1);
    } else {
      const bx = anchor.x * cw;
      const by = anchor.y * ch;
      const bw = Math.max(8, anchor.w * cw);
      const bh = Math.max(8, anchor.h * ch);

      // Subtle translucent tint inside box
      ctx.save();
      ctx.globalAlpha = 0.14;
      ctx.fillStyle = strokeHex;
      ctx.fillRect(bx, by, bw, bh);
      ctx.restore();

      // White outer halo so box pops on both dark and light chart areas
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = lineW + 3;
      ctx.strokeRect(bx, by, bw, bh);

      // Crisp reviewer-colored border
      ctx.strokeStyle = strokeHex;
      ctx.lineWidth = lineW;
      ctx.strokeRect(bx, by, bw, bh);

      // Numbered badge pill anchored to top-left corner of box
      const badgePadX = Math.max(8, Math.round(fontSize * 0.5));
      const badgeH = Math.max(22, Math.round(fontSize * 1.45));
      const label = `#${badgeNum}`;
      ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
      const textW = ctx.measureText(label).width;
      const badgeW = Math.max(badgeH, Math.round(textW + badgePadX * 2));
      const pillX = Math.max(2, Math.min(cw - badgeW - 2, bx));
      const pillY = by >= badgeH + 4 ? by - badgeH - 2 : by + 2;

      ctx.fillStyle = strokeHex;
      ctx.fillRect(pillX, pillY, badgeW, badgeH);
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, pillX + badgeW / 2, pillY + badgeH / 2 + 1);
    }

    return canvas.toDataURL('image/png');
  } catch {
    return undefined;
  }
}

async function submitFigureAnnotation() {
  const doc = state.doc;
  const draft = state.figModal.draft;
  const input = $('figModalInput') as HTMLTextAreaElement;
  const body = input.value.trim();
  if (!doc?.filePath || !state.figModal.rawSrc) return;
  if (!draft) {
    showToast(t().figModalNeedRegion, 2400);
    return;
  }
  if (!body) {
    input.focus();
    return;
  }

  const authInp = $('figAuthorInput') as HTMLInputElement;
  const chosenAuthor = authInp.value.trim() || getCurrentAuthorName();
  if (chosenAuthor !== state.currentAuthor) {
    state.currentAuthor = chosenAuthor;
    scheduleSaveUiPrefs();
  }

  const imgEl = $('figModalImg') as HTMLImageElement;
  const imageAnchor: ImageAnchorUI = {
    src: state.figModal.rawSrc,
    kind: draft.kind,
    x: Number(draft.x.toFixed(4)),
    y: Number(draft.y.toFixed(4)),
    w: Number(draft.w.toFixed(4)),
    h: Number(draft.h.toFixed(4)),
    ...(imgEl.naturalWidth > 0 ? { naturalWidth: imgEl.naturalWidth } : {}),
    ...(imgEl.naturalHeight > 0 ? { naturalHeight: imgEl.naturalHeight } : {}),
    ...(state.figModal.imageMtimeMs > 0 ? { imageMtimeMs: state.figModal.imageMtimeMs } : {}),
  };

  const colorKey = getFigModalCurrentColorKey();
  const entry = getPaletteEntry(colorKey);
  const existingCount = (doc.comments || []).filter(
    (c) => c.status === 'open' && c.imageAnchor?.src && imageRefsMatch(c.imageAnchor.src, state.figModal.rawSrc),
  ).length;
  const annotatedImageDataUri = renderAnnotatedSnapshotDataUri(imgEl, imageAnchor, entry.stroke, existingCount + 1);

  const fname = state.figModal.rawSrc.split(/[\\/]/).pop() || state.figModal.rawSrc;
  const regionLabel = describeImageRegionUi(imageAnchor, state.resolvedLang);
  const quote = state.resolvedLang === 'en' ? `[Fig] ${fname} · ${regionLabel}` : `[图] ${fname} · ${regionLabel}`;
  const loc = findFigureHeadingAndLine(state.figModal.rawSrc);

  try {
    const res = await callTool<{ comment: ReviewCommentUI; comments: ReviewCommentUI[]; sidecarMtimeMs?: number }>(
      'review_add_comment',
      {
        filePath: doc.filePath,
        quote,
        prefix: '',
        suffix: '',
        headingContext: loc.headingContext,
        lineHint: loc.lineHint,
        body,
        category: state.figModal.category,
        author: chosenAuthor,
        imageAnchor,
        ...(annotatedImageDataUri ? { annotatedImageDataUri } : {}),
      },
    );
    doc.comments = res.comments;
    if (res.sidecarMtimeMs) state.lastSidecarMtimeMs = res.sidecarMtimeMs;
    state.activeCommentId = res.comment.id;
    state.reviewOpen = true;
    if (state.rightTab === 'revisions') state.rightTab = 'comments';
    closeFigureAnnotator();
    renderAll({ preserveSelection: true });
    scrollCardIntoView(res.comment.id);
    showToast(state.resolvedLang === 'en' ? 'Figure annotation saved' : '已保存图片框选批注');
  } catch (err) {
    showToast(bi(`保存图片批注失败：${err instanceof Error ? err.message : String(err)}`, `Failed to save figure note: ${err instanceof Error ? err.message : String(err)}`), 3600);
  }
}

function scrollCardIntoView(commentId: string) {
  layoutMarginSyncCards();
  const listEl = $('reviewList');
  const card = listEl.querySelector<HTMLElement>(`[data-comment-card="${CSS.escape(commentId)}"]`);
  if (card) {
    const listRect = listEl.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    const fullyVisible = cardRect.top >= listRect.top + 4 && cardRect.bottom <= listRect.bottom - 4;
    if (!fullyVisible) {
      state.manualReviewScrollUntil = Date.now() + 1400;
      card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }
  drawMarginConnectors();
  window.setTimeout(() => drawMarginConnectors(), 180);
}

function stepRevision(delta: number) {
  const revs = getEffectiveRevisions();
  if (!revs.length) return;
  if (state.viewMode !== 'all') state.viewMode = 'all';
  const curIdx = revs.findIndex((r) => r.id === state.activeRevId);
  const nextIdx = curIdx === -1 ? (delta > 0 ? 0 : revs.length - 1) : (curIdx + delta + revs.length) % revs.length;
  const target = revs[nextIdx];
  state.activeRevId = target.id;
  state.activeCommentId = null;
  renderAll({ preserveSelection: true });
  if (state.editorMode === 'review') {
    document.querySelector<HTMLElement>(`#paperBody [data-rev-id="${CSS.escape(target.id)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  } else {
    liveEditor?.scrollToRevision(target.id);
  }
  showToast(bi(`修订 ${nextIdx + 1} / ${revs.length}`, `Change ${nextIdx + 1} / ${revs.length}`), 1200);
}

function buildAiFeedbackPrompt(): { text: string; count: number } | null {
  const doc = state.doc;
  if (!doc?.filePath || !doc.comments) return null;
  const targetComments =
    state.selectedCommentIds.size > 0
      ? doc.comments.filter((c) => state.selectedCommentIds.has(c.id))
      : doc.comments.filter((c) => c.status === 'open');
  if (targetComments.length === 0) return null;

  if (state.resolvedLang === 'en') {
    const lines: string[] = [
      `Please revise the paper file \`${doc.filePath}\` based on my ${targetComments.length} review comment(s) in Sideink:`,
      '',
      'Guidelines:',
      '1. Keep the source `.md` file 100% clean — do NOT inject raw comment markers into the Markdown.',
      '2. Edit the `.md` file directly while preserving my locked Track Changes baseline so I can review and Accept/Reject each hunk in Sideink.',
      '3. Call `reply_review_comment` for each addressed comment explaining your edit briefly, or `add_review_comment` to leave your own AI Commenter margin comments (Sideink auto-syncs changes).',
      '',
      'Review Comments:',
    ];
    targetComments.forEach((c, idx) => {
      const cat = getCategoryMeta(safeCategory(c.category)).label;
      lines.push(`${idx + 1}. [${cat}] (ID: \`${c.id}\`, Section: ${c.headingContext || 'Body'}${c.lineHint ? `, ~line ${c.lineHint}` : ''})`);
      if (c.imageAnchor?.src) {
        const a = c.imageAnchor;
        const region = describeImageRegionUi(a, 'en');
        const pct =
          a.kind === 'point' || (a.w <= 0.001 && a.h <= 0.001)
            ? `point=(${(a.x * 100).toFixed(1)}%, ${(a.y * 100).toFixed(1)}%)`
            : `bbox=[x=${(a.x * 100).toFixed(1)}%, y=${(a.y * 100).toFixed(1)}%, w=${(a.w * 100).toFixed(1)}%, h=${(a.h * 100).toFixed(1)}%]`;
        const pxInfo =
          a.naturalWidth && a.naturalHeight
            ? ` (${Math.round(a.x * a.naturalWidth)}, ${Math.round(a.y * a.naturalHeight)}${
                a.kind === 'rect' ? `, ${Math.round(a.w * a.naturalWidth)}×${Math.round(a.h * a.naturalHeight)}px` : 'px'
              } on ${a.naturalWidth}×${a.naturalHeight})`
            : '';
        lines.push(`   - Figure Anchor: \`${a.src}\` — ${region}, ${pct}${pxInfo}`);
        if (a.annotatedImagePath) {
          const sep = doc.filePath!.includes('\\') ? '\\' : '/';
          const lastSlash = Math.max(doc.filePath!.lastIndexOf('/'), doc.filePath!.lastIndexOf('\\'));
          const paperDir = lastSlash >= 0 ? doc.filePath!.slice(0, lastSlash) : '.';
          const snapAbs = `${paperDir}${sep}.sideink${sep}local${sep}${a.annotatedImagePath.replace(/[\\/]/g, sep)}`;
          lines.push(`   - Annotated Visual Snapshot (inspect with read_file): \`${snapAbs}\``);
        }
      } else {
        lines.push(`   - Anchor quote: "${c.quote}"`);
      }
      lines.push(`   - Comment: ${c.body}`);
      for (const r of c.replies) {
        lines.push(`   - Prior reply (${r.author}): ${r.body}`);
      }
    });
    return { text: lines.join('\n'), count: targetComments.length };
  }

  const lines: string[] = [
    `请根据我在 Sideink 中留下的 ${targetComments.length} 条审阅批注修改论文文件：\`${doc.filePath}\``,
    '',
    '修改要求：',
    '1. 保持原 `.md` 文件干净，不要在正文里写入批注语法；',
    '2. 直接修改原 `.md` 文件并保留我已锁定的 Track Changes 基线（以便我在 Sideink 审阅器里逐条查看修订并接受/拒绝）；',
    '3. 修改后调用 `reply_review_comment` 简要回复对应批注说明改动要点；如需主动补充审稿意见，可调用 `add_review_comment` 以专属「AI 审稿人」角色添加页边批注（审阅界面会自动同步更新）。',
    '',
    '批注清单：',
  ];

  targetComments.forEach((c, idx) => {
    const cat = getCategoryMeta(safeCategory(c.category)).label;
    lines.push(`${idx + 1}. [${cat}] (ID: \`${c.id}\`, 章节: ${c.headingContext || '正文'}${c.lineHint ? `, 约第 ${c.lineHint} 行` : ''})`);
    if (c.imageAnchor?.src) {
      const a = c.imageAnchor;
      const region = describeImageRegionUi(a, 'zh-CN');
      const pct =
        a.kind === 'point' || (a.w <= 0.001 && a.h <= 0.001)
          ? `落点=(${(a.x * 100).toFixed(1)}%, ${(a.y * 100).toFixed(1)}%)`
          : `框选=[x=${(a.x * 100).toFixed(1)}%, y=${(a.y * 100).toFixed(1)}%, w=${(a.w * 100).toFixed(1)}%, h=${(a.h * 100).toFixed(1)}%]`;
      const pxInfo =
        a.naturalWidth && a.naturalHeight
          ? `（像素 ${Math.round(a.x * a.naturalWidth)}, ${Math.round(a.y * a.naturalHeight)}${
              a.kind === 'rect' ? `, ${Math.round(a.w * a.naturalWidth)}×${Math.round(a.h * a.naturalHeight)}px` : 'px'
            } / 原图 ${a.naturalWidth}×${a.naturalHeight}）`
          : '';
      lines.push(`   - 图片框选锚点：\`${a.src}\` — ${region}，${pct}${pxInfo}`);
      if (a.annotatedImagePath) {
        const sep = doc.filePath!.includes('\\') ? '\\' : '/';
        const lastSlash = Math.max(doc.filePath!.lastIndexOf('/'), doc.filePath!.lastIndexOf('\\'));
        const paperDir = lastSlash >= 0 ? doc.filePath!.slice(0, lastSlash) : '.';
        const snapAbs = `${paperDir}${sep}.sideink${sep}local${sep}${a.annotatedImagePath.replace(/[\\/]/g, sep)}`;
        lines.push(`   - 带框标注视觉快照（请先用 read_file 查看红框区域）：\`${snapAbs}\``);
      }
    } else {
      lines.push(`   - 原文锚点：“${c.quote}”`);
    }
    lines.push(`   - 批注意见：${c.body}`);
    for (const r of c.replies) {
      lines.push(`   - 已有回复 (${r.author})：${r.body}`);
    }
  });

  return { text: lines.join('\n'), count: targetComments.length };
}

async function ensureBaselineBeforeAiHandoff(): Promise<void> {
  const doc = state.doc;
  if (!doc?.filePath) return;
  if (!doc.revisions || doc.revisions.length === 0) {
    const bRes = await callTool<DocumentPayload>('review_save_baseline', {
      filePath: doc.filePath,
      label: '发送批注给 AI 前',
      workspaceRoot: doc.workspaceRoot,
    });
    if (bRes.sidecarMtimeMs) state.lastSidecarMtimeMs = bRes.sidecarMtimeMs;
    if (bRes.baseline) doc.baseline = bRes.baseline;
  }
}

function showPromptCopyModal(text: string) {
  const modal = $('promptCopyModal');
  const ta = $('promptCopyText') as HTMLTextAreaElement;
  ta.value = text;
  modal.classList.add('open');
  ta.focus();
  ta.select();
}

async function copyTextWithModalFallback(text: string, successMsg: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      showToast(successMsg, 3200);
      return true;
    }
  } catch {
    // Sandboxed iframe blocked clipboard API -> fall back to selectable modal
  }
  showPromptCopyModal(text);
  return false;
}

async function copyCommentsPromptForCli() {
  const doc = state.doc;
  if (!doc?.filePath) return;
  if (state.dirty) {
    const ok = await saveContentToDisk({ silent: true });
    if (!ok) return;
  }
  const prompt = buildAiFeedbackPrompt();
  if (!prompt) {
    showToast(bi('没有可复制的未解决批注', 'No open comments to copy'));
    return;
  }
  try {
    await ensureBaselineBeforeAiHandoff();
    await copyTextWithModalFallback(
      prompt.text,
      `已锁定基线并复制 ${prompt.count} 条批注指令，直接粘贴发给 AI 即可`,
    );
  } catch (err) {
    showToast(bi(`操作失败：${err instanceof Error ? err.message : String(err)}`, `Action failed: ${err instanceof Error ? err.message : String(err)}`), 3500);
  }
}

async function sendCommentsToAi() {
  const doc = state.doc;
  if (!doc?.filePath) return;
  if (state.dirty) {
    const ok = await saveContentToDisk({ silent: true });
    if (!ok) return;
  }
  const prompt = buildAiFeedbackPrompt();
  if (!prompt) {
    showToast(bi('没有可发送的未解决批注', 'No open comments to send'));
    return;
  }
  if (!app) {
    await copyCommentsPromptForCli();
    return;
  }

  try {
    await ensureBaselineBeforeAiHandoff();
    const res = await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: prompt.text }],
    });
    if (res && typeof res === 'object' && 'isError' in res && (res as { isError?: boolean }).isError) {
      await copyTextWithModalFallback(
        prompt.text,
        '宿主拒绝直接发送消息，已改为复制到剪贴板，请直接粘贴给 AI',
      );
      return;
    }
    state.selectedCommentIds.clear();
    renderHeaderState();
    renderReviewSidebar({ force: true });
    showToast(bi(`已将 ${prompt.count} 条批注发送给 AI 修改`, `Sent ${prompt.count} comment(s) to AI`));
  } catch {
    await copyTextWithModalFallback(
      prompt.text,
      '直发失败，已自动复制批注指令到剪贴板，请直接粘贴发给 AI',
    );
  }
}

async function attachCommentsToContext() {
  const prompt = buildAiFeedbackPrompt();
  if (!prompt) {
    showToast(bi('没有可附加的批注', 'No comments to attach'));
    return;
  }
  if (!app) {
    await copyCommentsPromptForCli();
    return;
  }
  try {
    await app.updateModelContext({
      content: [{ type: 'text', text: prompt.text }],
    });
    showToast(bi(`已将 ${prompt.count} 条批注附加到你的下一条对话输入`, `Attached ${prompt.count} comment(s) to your next prompt`));
  } catch (err) {
    showToast(bi(`附加失败：${err instanceof Error ? err.message : String(err)}`, `Attach failed: ${err instanceof Error ? err.message : String(err)}`), 3500);
  }
}

async function exportPaper(
  format: 'docx' | 'latex',
  options: { includeComments: boolean; includeTrackChanges?: boolean; latexCommentStyle?: 'percent' | 'todonotes' },
) {
  const doc = state.doc;
  if (!doc?.filePath) return;
  if (state.dirty) {
    const ok = await saveContentToDisk({ silent: true });
    if (!ok) return;
  }
  closeDropdowns();
  showToast(format === 'docx' ? 'Exporting Word (.docx)...' : 'Exporting LaTeX (.tex)...', 4000);
  try {
    const res = await callTool<{ outputPath: string; details: string }>('review_export', {
      filePath: doc.filePath,
      format,
      includeComments: options.includeComments,
      includeResolved: state.showResolved,
      includeTrackChanges: Boolean(options.includeTrackChanges),
      ...(options.latexCommentStyle ? { latexCommentStyle: options.latexCommentStyle } : {}),
      workspaceRoot: doc.workspaceRoot,
    });
    showToast(res.details || `Exported: ${res.outputPath}`, 4500);
  } catch (err) {
    showToast(`Export failed: ${err instanceof Error ? err.message : String(err)}`, 5000);
  }
}

async function checkExternalUpdates() {
  const doc = state.doc;
  if (!doc?.filePath || state.loading || state.saving) return;
  try {
    const imageSrcs = extractImageRefsClient(getEffectiveContent());
    const res = await callTool<{
      mtimeMs: number;
      sidecarMtimeMs: number;
      imageFingerprints?: Record<string, string>;
    }>('review_check_mtime', {
      filePath: doc.filePath,
      workspaceRoot: doc.workspaceRoot,
      ...(imageSrcs.length > 0 ? { imageSrcs } : {}),
    });

    // Independent figure change detection — runs silently EVEN when Markdown draft is dirty!
    const changedImages: string[] = [];
    if (res.imageFingerprints) {
      for (const [src, fp] of Object.entries(res.imageFingerprints)) {
        if (!fp) continue;
        const prevFp = state.imageVersions[src];
        if (!prevFp) {
          state.imageVersions[src] = fp;
        } else {
          // Strip optional manual-refresh suffix `:r<ts>` when comparing mtime:size
          const basePrev = prevFp.split(':r')[0];
          if (basePrev !== fp) {
            changedImages.push(src);
          }
        }
      }
    }

    const mdChanged = Boolean(res.mtimeMs && Math.abs(res.mtimeMs - state.lastMtimeMs) > 50);
    const scChanged = Boolean(res.sidecarMtimeMs && Math.abs(res.sidecarMtimeMs - state.lastSidecarMtimeMs) > 50);

    if (changedImages.length > 0) {
      for (const src of changedImages) {
        await refreshSingleImage(src, { silent: true });
      }
      if (!mdChanged && !scChanged) {
        showToast(t().figAutoRefreshedToast(changedImages.length), 2400);
      }
    }

    if (!mdChanged && !scChanged) return;

    if (state.dirty) {
      if (mdChanged) {
        state.staleOnDisk = true;
        renderHeaderState();
      }
      return;
    }

    await loadDocument(doc.filePath, doc.workspaceRoot, { preserveScroll: true, skipIfDirty: true });
    showToast(bi('检测到外部更新，已静默同步（保留阅读位置）', 'Synced external disk update (reading position preserved)'));
  } catch {
    // ignore transient poll errors
  }
}

async function acceptHunkAction(hunkId: string) {
  if (!state.doc?.filePath || state.hunkBusy) return;
  state.hunkBusy = true;
  try {
    if (state.dirty) {
      const ok = await saveContentToDisk({ silent: true });
      if (!ok) return;
    }
    const prevScroll = $('liveScroll').scrollTop;
    $('revPopover').classList.remove('open');
    const payload = await callTool<DocumentPayload>('review_accept_hunk', {
      filePath: state.doc.filePath,
      hunkId,
      workspaceRoot: state.doc.workspaceRoot,
    });
    if (state.dirty) {
      if (payload.baseline && state.doc) state.doc.baseline = payload.baseline;
      if (payload.mtimeMs) state.lastMtimeMs = payload.mtimeMs;
      if (payload.sidecarMtimeMs) state.lastSidecarMtimeMs = payload.sidecarMtimeMs;
      showToast(bi('已接受该处修订（检测到同时输入，保留了你的新编辑）', 'Accepted change (preserved concurrent edits)'), 3000);
      return;
    }
    applyFullDocumentPayload(payload, false);
    state.activeRevId = null;
    renderAll({ preserveSelection: true });
    window.requestAnimationFrame(() => { $('liveScroll').scrollTop = prevScroll; });
    showToast(bi('已接受该处修订', 'Change accepted'));
  } catch (err) {
    showToast(bi(`接受修订失败：${err instanceof Error ? err.message : String(err)}`, `Accept failed: ${err instanceof Error ? err.message : String(err)}`), 3600);
  } finally {
    state.hunkBusy = false;
  }
}

async function rejectHunkAction(hunkId: string) {
  if (!state.doc?.filePath || state.hunkBusy) return;
  state.hunkBusy = true;
  try {
    if (state.dirty) {
      const ok = await saveContentToDisk({ silent: true });
      if (!ok) return;
    }
    const prevScroll = $('liveScroll').scrollTop;
    $('revPopover').classList.remove('open');
    const payload = await callTool<DocumentPayload>('review_reject_hunk', {
      filePath: state.doc.filePath,
      hunkId,
      workspaceRoot: state.doc.workspaceRoot,
    });
    if (state.dirty) {
      if (payload.mtimeMs) state.lastMtimeMs = payload.mtimeMs;
      state.staleOnDisk = true;
      renderHeaderState();
      showToast(bi('修订已在磁盘还原，但编辑器有未保存新输入，请刷新确认', 'Reverted on disk; unsaved editor input detected — reload to confirm'), 3600);
      return;
    }
    applyFullDocumentPayload(payload, false);
    state.activeRevId = null;
    renderAll({ preserveSelection: true });
    window.requestAnimationFrame(() => { $('liveScroll').scrollTop = prevScroll; });
    showToast(bi('已拒绝并还原该处修订', 'Change rejected and reverted'));
  } catch (err) {
    showToast(bi(`拒绝修订失败：${err instanceof Error ? err.message : String(err)}`, `Reject failed: ${err instanceof Error ? err.message : String(err)}`), 3600);
  } finally {
    state.hunkBusy = false;
  }
}

function flushEagerSave() {
  if (state.dirty && !state.saving && !state.hasConflict && state.viewMode !== 'original') {
    saveContentToDisk({ silent: true });
  }
}

function wireEvents() {
  // Eager persistence on visibility hide / blur (Antigravity does not guarantee teardown!)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushEagerSave();
  });
  window.addEventListener('blur', flushEagerSave);

  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey) {
      const k = e.key.toLowerCase();
      if (k === 's') {
        if (state.doc && !state.doc.empty && state.viewMode !== 'original') {
          e.preventDefault();
          saveContentToDisk({ silent: false });
        }
      } else if (k === '=' || k === '+') {
        e.preventDefault();
        applyZoom(state.zoomPercent + 10, { toast: true });
      } else if (k === '-') {
        e.preventDefault();
        applyZoom(state.zoomPercent - 10, { toast: true });
      } else if (k === '0') {
        e.preventDefault();
        applyZoom(100, { toast: true });
      }
    }
  });

  // Ctrl/Cmd + Mouse Wheel proportional paper zoom
  $('centerStage').addEventListener(
    'wheel',
    (e) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const step = e.deltaY < 0 ? 10 : -10;
        applyZoom(state.zoomPercent + step);
      }
    },
    { passive: false },
  );

  // Word-style Bottom-Right Zoom Bar controls
  $('zoomOutBtn').addEventListener('click', () => applyZoom(state.zoomPercent - 10));
  $('zoomInBtn').addEventListener('click', () => applyZoom(state.zoomPercent + 10));
  $('zoomResetBtn').addEventListener('click', () => applyZoom(100, { toast: true }));
  $('zoomSlider').addEventListener('input', (e) => {
    applyZoom(Number((e.target as HTMLInputElement).value));
  });

  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    if (!target.closest('.dropdown-menu') && !target.closest('[data-dropdown]') && !target.closest('#citePickerBtn')) {
      closeDropdowns();
    }
    if (
      !target.closest('#reviewerColorPopover') &&
      !target.closest('[data-pick-author-color]') &&
      !target.closest('#composerColorDotBtn') &&
      !target.closest('#figColorDotBtn') &&
      !target.closest('#aiRoleColorBtn')
    ) {
      closeReviewerColorPicker();
    }
    if (
      !target.closest('#composerPopover') &&
      !target.closest('#selectionPill') &&
      !target.closest('#revPopover') &&
      !target.closest('.tc-del') &&
      !target.closest('.tc-ins')
    ) {
      $('revPopover').classList.remove('open');
    }
  });

  document.querySelectorAll<HTMLElement>('[data-dropdown]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleDropdown(btn.dataset.dropdown!);
    });
  });

  // Citation picker dropdown
  $('citePickerBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    if (state.viewMode === 'original') {
      showToast(bi('原始稿模式为只读', 'Original view is read-only'));
      return;
    }
    toggleDropdown('citeMenu');
    const inp = $('citeSearchInput') as HTMLInputElement;
    inp.value = '';
    renderCiteMenu('');
    inp.focus();
  });

  $('citeSearchInput').addEventListener('input', (e) => {
    renderCiteMenu((e.target as HTMLInputElement).value);
  });
  $('citeSearchInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const val = ($('citeSearchInput') as HTMLInputElement).value.trim().replace(/^@/, '');
      closeDropdowns();
      liveEditor?.insertAcademicSnippet('cite', val || undefined);
    }
  });
  $('citeListContainer').addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-insert-cite]');
    if (!btn) return;
    closeDropdowns();
    liveEditor?.insertAcademicSnippet('cite', btn.dataset.insertCite!);
  });

  // Editor Mode switcher (preserves exact top-visible Markdown source line -> zero jump!)
  document.querySelectorAll<HTMLButtonElement>('[data-editor-mode]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextMode = btn.dataset.editorMode as EditorMode;
      if (nextMode === state.editorMode) return;
      const anchor = captureViewportSourceAnchor();
      if (state.dirty && nextMode === 'review') {
        const ok = await saveContentToDisk({ silent: true });
        if (!ok) return;
      }
      state.editorMode = nextMode;
      renderAll({ preserveSelection: true });
      restoreViewportSourceAnchor(anchor, state.viewMode);
    });
  });

  $('saveDocBtn').addEventListener('click', () => saveContentToDisk({ silent: false }));

  $('trackChangesToggleBtn').addEventListener('click', () => {
    const pending = getEffectiveRevisions().length;
    if (state.trackChanges && pending > 0) {
      showToast(
        bi(
          `当前有 ${pending} 处待审修订；先「全收」或锁定新基线后关闭修订才会纯净无痕`,
          `${pending} pending change(s) remain — accept all or set a new baseline first for a clean draft`,
        ),
        3400,
      );
    }
    state.trackChanges = !state.trackChanges;
    liveEditor?.updateOverlay(buildOverlayConfig());
    renderHeaderState();
  });

  $('markupColorBtn').addEventListener('click', () => {
    state.markupTheme = state.markupTheme === 'word-red' ? 'red-blue' : 'word-red';
    renderHeaderState();
    scheduleSaveUiPrefs();
  });

  $('commentColorModeBtn').addEventListener('click', () => {
    state.commentColorMode = state.commentColorMode === 'author' ? 'category' : 'author';
    if (state.commentColorMode === 'category') state.authorFilter = null;
    renderHeaderState();
    syncCenterView({ preserveSelection: true });
    renderReviewSidebar({ force: true });
    scheduleSaveUiPrefs();
  });

  $('aiRoleColorBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const anchor = $('moreMenuBtn');
    closeDropdowns();
    openReviewerColorPicker(getAiRoleDisplayName(), anchor);
  });

  // Reviewer Legend Bar & Per-Reviewer 8-Swatch Color Picker
  $('reviewerBar').addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    const dotBtn = target.closest<HTMLElement>('[data-pick-author-color]');
    if (dotBtn) {
      e.stopPropagation();
      openReviewerColorPicker(dotBtn.dataset.pickAuthorColor!, dotBtn);
      return;
    }
    const filterBtn = target.closest<HTMLElement>('[data-filter-author]');
    if (filterBtn) {
      const name = filterBtn.dataset.filterAuthor!;
      state.authorFilter = state.authorFilter === name ? null : name;
      syncCenterView({ preserveSelection: true });
      renderReviewSidebar({ force: true });
    }
  });

  $('reviewerSwatchGrid').addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-pick-swatch]');
    if (!btn || !state.colorPickerAuthor) return;
    e.stopPropagation();
    const author = state.colorPickerAuthor;
    const colorKey = btn.dataset.pickSwatch as ReviewerColorKey;
    if (isAiReviewerName(author)) {
      state.aiReviewerColor = colorKey;
      // Keep all AI role variants unified under the chosen exclusive AI color
      const cleaned = { ...state.reviewerColors };
      for (const k of Object.keys(cleaned)) {
        if (isAiReviewerName(k)) delete cleaned[k];
      }
      state.reviewerColors = cleaned;
    } else {
      state.reviewerColors = { ...state.reviewerColors, [author]: colorKey };
    }
    if (state.commentColorMode !== 'author') {
      state.commentColorMode = 'author';
    }
    closeReviewerColorPicker();
    syncComposerAuthorDot();
    if (state.figModal.open) {
      syncFigModalAuthorDot();
      renderFigModalExistingOverlays();
    }
    renderHeaderState();
    syncCenterView({ preserveSelection: true });
    renderReviewSidebar({ force: true });
    scheduleSaveUiPrefs();
  });

  $('composerColorDotBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const inp = $('composerAuthorInput') as HTMLInputElement;
    openReviewerColorPicker(inp.value.trim() || getCurrentAuthorName(), $('composerColorDotBtn'));
  });
  $('composerAuthorInput').addEventListener('input', syncComposerAuthorDot);

  $('autoSaveToggleBtn').addEventListener('click', () => {
    state.autoSave = !state.autoSave;
    renderHeaderState();
    showToast(
      state.autoSave
        ? bi('已开启自动保存', 'Auto-save enabled')
        : bi('已关闭自动保存（Ctrl+S 手动保存）', 'Auto-save off (press Ctrl+S to save)'),
    );
  });

  // Prev / Next revision navigation
  $('prevRevBtn').addEventListener('click', () => stepRevision(-1));
  $('nextRevBtn').addEventListener('click', () => stepRevision(1));

  // Conflict banner
  $('conflictForceSaveBtn').addEventListener('click', () => saveContentToDisk({ force: true, silent: false }));
  $('conflictReloadBtn').addEventListener('click', () => {
    if (state.doc?.filePath) loadDocument(state.doc.filePath, state.doc.workspaceRoot, { preserveScroll: true });
  });

  // Formatting buttons
  document.querySelectorAll<HTMLButtonElement>('[data-fmt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (state.viewMode === 'original') {
        showToast(bi('原始稿模式为只读，请切换到「标记」或「最终」编辑', 'Original view is read-only — switch to Markup or Final to edit'));
        return;
      }
      liveEditor?.insertAcademicSnippet(btn.dataset.fmt!);
    });
  });

  // File picker menu (abort switch if save fails!)
  $('fileListContainer').addEventListener('click', async (e) => {
    const item = (e.target as HTMLElement).closest<HTMLElement>('[data-open-file]');
    if (!item) return;
    if (state.dirty) {
      const ok = await saveContentToDisk({ silent: true });
      if (!ok) return;
    }
    closeDropdowns();
    loadDocument(item.dataset.openFile!, state.doc?.workspaceRoot);
  });

  $('openPathBtn').addEventListener('click', async () => {
    const val = ($('manualPathInput') as HTMLInputElement).value.trim();
    if (!val) return;
    if (state.dirty) {
      const ok = await saveContentToDisk({ silent: true });
      if (!ok) return;
    }
    closeDropdowns();
    loadDocument(val, state.doc?.workspaceRoot);
  });

  $('manualPathInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('openPathBtn').click();
  });

  $('toggleTocBtn').addEventListener('click', () => {
    state.tocOpen = !state.tocOpen;
    if (state.tocOpen && window.innerWidth <= 920) state.reviewOpen = false;
    renderHeaderState();
    renderToc();
    renderReviewSidebar();
    window.requestAnimationFrame(() => {
      liveEditor?.requestMeasure();
      scheduleMarginSyncAndConnectors(true);
    });
  });

  $('closeTocPaneBtn').addEventListener('click', () => {
    state.tocOpen = false;
    renderHeaderState();
    renderToc();
    window.requestAnimationFrame(() => {
      liveEditor?.requestMeasure();
      scheduleMarginSyncAndConnectors(true);
    });
  });

  $('toggleReviewBtn').addEventListener('click', () => {
    state.reviewOpen = !state.reviewOpen;
    if (state.reviewOpen && window.innerWidth <= 920) state.tocOpen = false;
    renderHeaderState();
    renderToc();
    renderReviewSidebar();
    window.requestAnimationFrame(() => {
      liveEditor?.requestMeasure();
      scheduleMarginSyncAndConnectors(true);
    });
  });

  $('closeReviewPaneBtn').addEventListener('click', () => {
    state.reviewOpen = false;
    renderHeaderState();
    renderReviewSidebar();
    window.requestAnimationFrame(() => {
      liveEditor?.requestMeasure();
      scheduleMarginSyncAndConnectors(true);
    });
  });

  $('drawerBackdrop').addEventListener('click', () => {
    state.tocOpen = false;
    state.reviewOpen = false;
    renderHeaderState();
    renderToc();
    renderReviewSidebar();
    window.requestAnimationFrame(() => liveEditor?.requestMeasure());
  });

  // Close detached floating popovers & sync Word-style margin cards + SVG connectors + TOC scroll-spy
  let scrollSettleTimer: number | null = null;
  const onPaperScroll = () => {
    $('selectionPill').classList.remove('open');
    $('revPopover').classList.remove('open');
    scheduleMarginSyncAndConnectors(false);
    if (scrollSettleTimer) window.clearTimeout(scrollSettleTimer);
    scrollSettleTimer = window.setTimeout(() => {
      scrollSettleTimer = null;
      scheduleMarginSyncAndConnectors(true);
    }, 100);
  };
  $('liveScroll').addEventListener('scroll', onPaperScroll, { passive: true });
  $('paperScroll').addEventListener('scroll', onPaperScroll, { passive: true });

  // TOC filter input
  $('tocFilterInput').addEventListener('input', (e) => {
    state.tocFilter = (e.target as HTMLInputElement).value;
    renderToc();
  });

  // Find & Replace Bar controls
  $('openFindBtn').addEventListener('click', () => {
    if (state.findOpen) closeFindBar();
    else openFindBar(false);
  });
  $('toggleReplaceRowBtn').addEventListener('click', () => {
    state.replaceOpen = !state.replaceOpen;
    updateFindBarUi(false);
    if (state.replaceOpen) ($('replaceInput') as HTMLInputElement).focus();
  });
  $('closeFindBtn').addEventListener('click', closeFindBar);
  $('findInput').addEventListener('input', (e) => {
    state.findQuery = (e.target as HTMLInputElement).value;
    runFind({ scrollToActive: true, resetIndex: true });
  });
  $('findInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      stepFind(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeFindBar();
    }
  });
  $('replaceInput').addEventListener('input', (e) => {
    state.replaceQuery = (e.target as HTMLInputElement).value;
  });
  $('replaceInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) replaceAllMatches();
      else replaceCurrentMatch();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeFindBar();
    }
  });
  $('findCaseBtn').addEventListener('click', () => {
    state.findCase = !state.findCase;
    runFind({ scrollToActive: true, resetIndex: true });
  });
  $('findWordBtn').addEventListener('click', () => {
    state.findWord = !state.findWord;
    runFind({ scrollToActive: true, resetIndex: true });
  });
  $('findRegexBtn').addEventListener('click', () => {
    state.findRegex = !state.findRegex;
    runFind({ scrollToActive: true, resetIndex: true });
  });
  $('findPrevBtn').addEventListener('click', () => stepFind(-1));
  $('findNextBtn').addEventListener('click', () => stepFind(1));
  $('replaceOneBtn').addEventListener('click', replaceCurrentMatch);
  $('replaceAllBtn').addEventListener('click', replaceAllMatches);

  // Word-style Margin Sync toggle + manual wheel cooldown + hover connector emphasis
  $('marginSyncToggleBtn').addEventListener('click', () => {
    state.marginSync = !state.marginSync;
    renderReviewSidebar({ force: true });
  });
  $('reviewList').addEventListener(
    'wheel',
    () => {
      state.manualReviewScrollUntil = Date.now() + 2200;
    },
    { passive: true },
  );
  $('reviewList').addEventListener('scroll', () => drawMarginConnectors(), { passive: true });
  $('reviewList').addEventListener('mouseover', (e) => {
    const card = (e.target as HTMLElement).closest<HTMLElement>('.review-card');
    const nextKey = card?.dataset.commentCard
      ? `c:${card.dataset.commentCard}`
      : card?.dataset.revCard
        ? `r:${card.dataset.revCard}`
        : null;
    if (nextKey !== state.hoveredCardKey) {
      state.hoveredCardKey = nextKey;
      drawMarginConnectors();
    }
  });
  $('reviewList').addEventListener('mouseleave', () => {
    if (state.hoveredCardKey) {
      state.hoveredCardKey = null;
      drawMarginConnectors();
    }
  });

  // Global keyboard shortcuts (Ctrl+F, Ctrl+H, Ctrl+Shift+O, Esc)
  window.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.altKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      openFindBar(false);
    } else if (mod && !e.altKey && e.key.toLowerCase() === 'h') {
      e.preventDefault();
      openFindBar(true);
    } else if (mod && e.shiftKey && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      $('toggleTocBtn').click();
    } else if (e.altKey && !mod && e.key.toLowerCase() === 'l') {
      e.preventDefault();
      $('toggleLineNumbersBtn').click();
    } else if (e.key === 'Escape' && state.figModal.open) {
      e.preventDefault();
      closeFigureAnnotator();
    } else if (e.key === 'Escape' && state.findOpen) {
      closeFindBar();
    }
  });

  // Sync drawer backdrop, CM6 layout & margin connectors on resize
  window.addEventListener('resize', () => {
    syncDrawerBackdrop();
    liveEditor?.requestMeasure();
    renderReviewSidebar();
    scheduleMarginSyncAndConnectors(true);
  });

  // Fullscreen / Inline toggle (Cursor & MCP Apps hosts supporting fullscreen!)
  $('fullscreenToggleBtn').addEventListener('click', async () => {
    if (!app || !state.canFullscreen) return;
    const nextMode = state.displayMode === 'fullscreen' ? 'inline' : 'fullscreen';
    try {
      const res = await app.requestDisplayMode({ mode: nextMode });
      if (res?.mode) {
        state.displayMode = res.mode;
        renderHeaderState();
        window.requestAnimationFrame(() => liveEditor?.requestMeasure());
      }
    } catch {
      showToast(bi('当前宿主暂不支持切换全屏模式', 'Fullscreen mode is not supported by this host'));
    }
  });

  // Prompt Copy Fallback Modal controls
  const closeCopyModal = () => $('promptCopyModal').classList.remove('open');
  $('promptCopyCloseBtn').addEventListener('click', closeCopyModal);
  $('promptCopyDoneBtn').addEventListener('click', closeCopyModal);
  $('promptCopyModal').addEventListener('click', (e) => {
    if (e.target === $('promptCopyModal')) closeCopyModal();
  });
  $('promptCopySelectBtn').addEventListener('click', () => {
    const ta = $('promptCopyText') as HTMLTextAreaElement;
    ta.focus();
    ta.select();
  });

  $('langToggleBtn').addEventListener('click', () => {
    const next: LangPref = state.resolvedLang === 'zh-CN' ? 'en' : 'zh-CN';
    state.languagePref = next;
    state.resolvedLang = next;
    applyStaticI18n();
    renderHeaderState();
    renderToc();
    renderReviewSidebar({ force: true });
    renderStatusBar();
    scheduleSaveUiPrefs();
  });

  $('uiThemeToggleBtn').addEventListener('click', () => {
    state.uiTheme = state.uiTheme === 'auto' ? 'light' : state.uiTheme === 'light' ? 'dark' : 'auto';
    applyEffectiveTheme();
    renderHeaderState();
    scheduleSaveUiPrefs();
  });

  $('fontToggleBtn').addEventListener('click', () => {
    state.fontSerif = !state.fontSerif;
    renderHeaderState();
    $('livePaperSheet').classList.toggle('font-serif', state.fontSerif);
    const sheet = document.getElementById('paperSheet');
    if (sheet) sheet.classList.toggle('font-serif', state.fontSerif);
    scheduleSaveUiPrefs();
    window.requestAnimationFrame(() => liveEditor?.requestMeasure());
  });

  const toggleLineNumbers = () => {
    state.showLineNumbers = !state.showLineNumbers;
    renderHeaderState();
    $('livePaperSheet').classList.toggle('show-line-numbers', state.showLineNumbers);
    const sheet = document.getElementById('paperSheet');
    if (sheet) sheet.classList.toggle('show-line-numbers', state.showLineNumbers);
    liveEditor?.updateOverlay(buildOverlayConfig());
    scheduleSaveUiPrefs();
    window.requestAnimationFrame(() => {
      liveEditor?.requestMeasure();
      scheduleMarginSyncAndConnectors(true);
    });
  };
  $('toggleLineNumbersBtn').addEventListener('click', toggleLineNumbers);
  $('lineNumbersToggleBtn').addEventListener('click', toggleLineNumbers);

  // Clicking empty white margin below the editor on the paper sheet focuses the end of the paper (like Word/Obsidian)
  $('livePaperSheet').addEventListener('mousedown', (e) => {
    if (!liveEditor) return;
    const target = e.target as HTMLElement;
    if (target.closest('.cm-editor')) return;
    const rect = liveEditor.view.contentDOM.getBoundingClientRect();
    if (e.clientY >= rect.bottom) {
      e.preventDefault();
      const end = liveEditor.view.state.doc.length;
      liveEditor.view.dispatch({ selection: { anchor: end } });
      liveEditor.view.focus();
    }
  });

  $('refreshBtn').addEventListener('click', () => {
    closeDropdowns();
    if (state.doc?.filePath) {
      loadDocument(state.doc.filePath, state.doc.workspaceRoot, { preserveScroll: true, clearImageCache: true });
    } else {
      loadDocument();
    }
  });

  $('openSourceBtn').addEventListener('click', async () => {
    closeDropdowns();
    if (!state.doc?.filePath) return;
    if (!state.isAntigravityHost || !app) {
      await copyTextWithModalFallback(state.doc.filePath, `已复制路径：${state.doc.filePath}`);
      return;
    }
    try {
      await (app as unknown as {
        request: (req: { method: string; params?: Record<string, unknown> }, schema: unknown) => Promise<unknown>;
      }).request(
        {
          method: 'com.google.antigravity/toggle-aux-pane',
          params: { tabType: 'fileView', uri: toFileUri(state.doc.filePath) },
        },
        z.object({ isError: z.boolean().optional() }).passthrough(),
      );
    } catch {
      await copyTextWithModalFallback(state.doc.filePath, `已复制路径：${state.doc.filePath}`);
    }
  });

  // View Mode Segmented Control (preserves exact source line across Markup / Final / Original!)
  document.querySelectorAll<HTMLButtonElement>('[data-view-mode]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextView = btn.dataset.viewMode as ViewMode;
      if (nextView === state.viewMode) return;
      const anchor = captureViewportSourceAnchor();
      if (state.dirty && nextView === 'original') {
        const ok = await saveContentToDisk({ silent: true });
        if (!ok) return;
      }
      state.viewMode = nextView;
      renderAll({ preserveSelection: true });
      restoreViewportSourceAnchor(anchor, nextView);
    });
  });

  // Bulk Accept / Reject (two-click confirm on Reject All + automatic pre-reject backup!)
  $('acceptAllBtn').addEventListener('click', async () => {
    if (!state.doc?.filePath || state.hunkBusy) return;
    state.hunkBusy = true;
    try {
      if (state.dirty) {
        const ok = await saveContentToDisk({ silent: true });
        if (!ok) return;
      }
      const payload = await callTool<DocumentPayload>('review_accept_all', {
        filePath: state.doc.filePath,
        workspaceRoot: state.doc.workspaceRoot,
      });
      if (state.dirty) return;
      applyFullDocumentPayload(payload, false);
      state.activeRevId = null;
      closePopovers();
      renderAll({ preserveSelection: true });
      showToast(bi('已全部接受修订并更新基线', 'Accepted all changes and updated baseline'));
    } catch (err) {
      showToast(bi(`全部接受失败：${err instanceof Error ? err.message : String(err)}`, `Accept all failed: ${err instanceof Error ? err.message : String(err)}`), 3600);
    } finally {
      state.hunkBusy = false;
    }
  });

  $('rejectAllBtn').addEventListener('click', async () => {
    if (!state.doc?.filePath || state.hunkBusy) return;
    if (!state.rejectAllArmed) {
      state.rejectAllArmed = true;
      renderHeaderState();
      showToast(
        bi(
          '再次点击「⚠ 确认全拒」以还原全部修改（旧稿会自动备份到历史基线）',
          'Click "Confirm Reject" again to revert all changes (previous edits are auto-backed up)',
        ),
        4000,
      );
      if (rejectConfirmTimer) window.clearTimeout(rejectConfirmTimer);
      rejectConfirmTimer = window.setTimeout(() => {
        state.rejectAllArmed = false;
        renderHeaderState();
      }, 4000);
      return;
    }
    state.rejectAllArmed = false;
    if (rejectConfirmTimer) window.clearTimeout(rejectConfirmTimer);
    state.hunkBusy = true;
    try {
      const payload = await callTool<DocumentPayload>('review_reject_all', {
        filePath: state.doc.filePath,
        workspaceRoot: state.doc.workspaceRoot,
      });
      applyFullDocumentPayload(payload, false);
      state.activeRevId = null;
      closePopovers();
      renderAll({ preserveSelection: true });
      showToast(
        bi(
          '已全部拒绝修订并还原至基线（原改动已自动备份至「选项 → 修订基线快照」）',
          'Rejected all changes and reverted to baseline (prior draft backed up in Options -> Baseline Snapshots)',
        ),
        3800,
      );
    } catch (err) {
      showToast(bi(`全部拒绝失败：${err instanceof Error ? err.message : String(err)}`, `Reject all failed: ${err instanceof Error ? err.message : String(err)}`), 3600);
    } finally {
      state.hunkBusy = false;
      renderHeaderState();
    }
  });

  $('saveBaselineNowBtn').addEventListener('click', async () => {
    if (!state.doc?.filePath) return;
    try {
      if (state.dirty) {
        const ok = await saveContentToDisk({ silent: true });
        if (!ok) return;
      }
      closeDropdowns();
      const payload = await callTool<DocumentPayload>('review_save_baseline', {
        filePath: state.doc.filePath,
        label: '手动锁定基线',
        workspaceRoot: state.doc.workspaceRoot,
      });
      if (state.dirty) return;
      applyFullDocumentPayload(payload, false);
      renderAll({ preserveSelection: true });
      showToast(bi('已将当前文档保存为新的修订基线', 'Saved current manuscript as the new baseline'));
    } catch (err) {
      showToast(bi(`锁定基线失败：${err instanceof Error ? err.message : String(err)}`, `Failed to save baseline: ${err instanceof Error ? err.message : String(err)}`), 3600);
    }
  });

  $('baselineHistoryList').addEventListener('click', async (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-restore-history]');
    if (!btn || !state.doc?.filePath) return;
    try {
      if (state.dirty) {
        const ok = await saveContentToDisk({ silent: true });
        if (!ok) return;
      }
      closeDropdowns();
      const payload = await callTool<DocumentPayload>('review_restore_history', {
        filePath: state.doc.filePath,
        historyId: btn.dataset.restoreHistory!,
        workspaceRoot: state.doc.workspaceRoot,
      });
      if (state.dirty) return;
      applyFullDocumentPayload(payload, false);
      state.viewMode = 'all';
      renderAll({ preserveSelection: true });
      showToast(bi('已切换至历史基线进行修订对比', 'Switched to historical baseline for diffing'));
    } catch (err) {
      showToast(bi(`切换基线失败：${err instanceof Error ? err.message : String(err)}`, `Failed to switch baseline: ${err instanceof Error ? err.message : String(err)}`), 3600);
    }
  });

  $('exportDocxTrackCommentsBtn').addEventListener('click', () =>
    exportPaper('docx', { includeComments: true, includeTrackChanges: true }),
  );
  $('exportDocxCommentsBtn').addEventListener('click', () =>
    exportPaper('docx', { includeComments: true, includeTrackChanges: false }),
  );
  $('exportDocxCleanBtn').addEventListener('click', () =>
    exportPaper('docx', { includeComments: false, includeTrackChanges: false }),
  );
  $('exportLatexBtn').addEventListener('click', () =>
    exportPaper('latex', { includeComments: true, latexCommentStyle: 'percent' }),
  );
  $('exportLatexTodoBtn').addEventListener('click', () =>
    exportPaper('latex', { includeComments: true, latexCommentStyle: 'todonotes' }),
  );
  $('exportLatexCleanBtn').addEventListener('click', () =>
    exportPaper('latex', { includeComments: false }),
  );

  $('sendToAiBtn').addEventListener('click', sendCommentsToAi);
  $('attachCtxBtn').addEventListener('click', attachCommentsToContext);
  $('copyPromptBtn').addEventListener('click', copyCommentsPromptForCli);

  $('tocList').addEventListener('click', (e) => {
    const item = (e.target as HTMLElement).closest<HTMLElement>('[data-jump-sec]');
    if (!item) return;
    if (state.editorMode === 'live' || state.editorMode === 'source') {
      const pos = Number(item.dataset.jumpPos || 0);
      liveEditor?.scrollToPos(pos, false);
    } else {
      const sec = document.getElementById(item.dataset.jumpSec!);
      if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  });

  // Pure Review Mode selection & click handlers
  $('paperScroll').addEventListener('mouseup', () => {
    window.setTimeout(() => {
      const sel = capturePureReviewSelection();
      if (!sel) {
        if (!$('composerPopover').classList.contains('open')) {
          $('selectionPill').classList.remove('open');
        }
        return;
      }
      state.pendingSelection = sel;
      const pill = $('selectionPill');
      const { x, y } = clampPopoverPosition(sel.rect.left + sel.rect.width / 2 - 58, sel.rect.top - 38, 126, 34);
      pill.style.left = `${x}px`;
      pill.style.top = `${y}px`;
      pill.classList.add('open');
    }, 10);
  });

  $('paperScroll').addEventListener('click', (e) => {
    const target = e.target as HTMLElement;

    const figRefBtn = target.closest<HTMLElement>('[data-fig-refresh]');
    if (figRefBtn && figRefBtn.dataset.figRefresh) {
      e.preventDefault();
      e.stopPropagation();
      refreshSingleImage(figRefBtn.dataset.figRefresh, { triggerBtn: figRefBtn });
      return;
    }

    const figAnnBtn = target.closest<HTMLElement>('[data-fig-annotate]');
    if (figAnnBtn && figAnnBtn.dataset.figAnnotate) {
      e.preventDefault();
      e.stopPropagation();
      openFigureAnnotator(figAnnBtn.dataset.figAnnotate);
      return;
    }

    const figBox = target.closest<HTMLElement>('.mdr-fig-box, .mdr-fig-point');
    if (figBox && figBox.dataset.commentId) {
      e.stopPropagation();
      const cid = figBox.dataset.commentId;
      if ((e.ctrlKey || e.metaKey) && figBox.dataset.figSrc) {
        e.preventDefault();
        openFigureAnnotator(figBox.dataset.figSrc, cid);
        return;
      }
      state.activeCommentId = cid;
      state.activeRevId = null;
      if (!state.reviewOpen) state.reviewOpen = true;
      if (state.rightTab === 'revisions') state.rightTab = 'comments';
      renderHeaderState();
      renderReviewSidebar();
      scrollCardIntoView(cid);
      document
        .querySelectorAll('#paperBody mark.mdr-hl.is-active, #paperBody .mdr-del-pin.is-active, #paperBody .mdr-fig-box.is-active, #paperBody .mdr-fig-point.is-active')
        .forEach((el) => el.classList.remove('is-active'));
      document
        .querySelectorAll(`#paperBody [data-comment-id="${CSS.escape(cid)}"]`)
        .forEach((el) => el.classList.add('is-active'));
      drawMarginConnectors();
      return;
    }

    if (e.ctrlKey || e.metaKey) {
      const figStage = target.closest<HTMLElement>('.mdr-fig-stage[data-fig-src]');
      if (figStage && figStage.dataset.figSrc) {
        e.preventDefault();
        e.stopPropagation();
        openFigureAnnotator(figStage.dataset.figSrc);
        return;
      }
    }

    const mark = target.closest<HTMLElement>('mark.mdr-hl, .mdr-del-pin');
    if (mark && mark.dataset.commentId) {
      state.activeCommentId = mark.dataset.commentId;
      state.activeRevId = null;
      if (!state.reviewOpen) state.reviewOpen = true;
      if (state.rightTab === 'revisions') state.rightTab = 'comments';
      renderHeaderState();
      renderReviewSidebar();
      scrollCardIntoView(mark.dataset.commentId);
      document
        .querySelectorAll('#paperBody mark.mdr-hl.is-active, #paperBody .mdr-del-pin.is-active, #paperBody .mdr-fig-box.is-active, #paperBody .mdr-fig-point.is-active')
        .forEach((el) => el.classList.remove('is-active'));
      document
        .querySelectorAll(`#paperBody [data-comment-id="${CSS.escape(mark.dataset.commentId)}"]`)
        .forEach((el) => el.classList.add('is-active'));
      drawMarginConnectors();
      return;
    }
    const revEl = target.closest<HTMLElement>('.tc-del, .tc-ins');
    if (revEl && revEl.dataset.revId) {
      e.stopPropagation();
      const revId = revEl.dataset.revId;
      state.activeRevId = revId;
      state.activeCommentId = null;
      renderPureReviewPaper();
      renderReviewSidebar();
      const rect = revEl.getBoundingClientRect();
      const pop = $('revPopover');
      pop.dataset.revId = revId;
      const { x, y } = clampPopoverPosition(rect.left, rect.bottom + 6, 175, 36);
      pop.style.left = `${x}px`;
      pop.style.top = `${y}px`;
      pop.classList.add('open');
    }
  });

  $('openComposerBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    openCommentComposer();
  });

  document.querySelectorAll<HTMLButtonElement>('#composerPopover .cat-pill').forEach((p) => {
    p.addEventListener('click', () => {
      state.composerCategory = safeCategory(p.dataset.cat || 'revision');
      document.querySelectorAll('#composerPopover .cat-pill').forEach((x) => x.classList.remove('active'));
      p.classList.add('active');
    });
  });

  // Zoomed Figure Region Annotation Lightbox Controls & Drag/Click Canvas
  $('figModalCloseBtn').addEventListener('click', closeFigureAnnotator);
  $('figModalCancelBtn').addEventListener('click', closeFigureAnnotator);
  $('figureAnnotateModal').addEventListener('click', (e) => {
    if (e.target === $('figureAnnotateModal')) closeFigureAnnotator();
  });
  $('figModalRefreshBtn').addEventListener('click', () => {
    if (state.figModal.rawSrc) {
      refreshSingleImage(state.figModal.rawSrc, { triggerBtn: $('figModalRefreshBtn') });
    }
  });
  document.querySelectorAll<HTMLButtonElement>('[data-fig-tool]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tool = btn.dataset.figTool === 'point' ? 'point' : 'rect';
      state.figModal.tool = tool;
      document.querySelectorAll<HTMLButtonElement>('[data-fig-tool]').forEach((b) => {
        b.classList.toggle('active', b.dataset.figTool === tool);
      });
      updateFigDraftUi();
    });
  });
  document.querySelectorAll<HTMLButtonElement>('#figCatPills [data-fig-cat]').forEach((p) => {
    p.addEventListener('click', () => {
      state.figModal.category = safeCategory(p.dataset.figCat || 'revision');
      document.querySelectorAll('#figCatPills [data-fig-cat]').forEach((x) => x.classList.remove('active'));
      p.classList.add('active');
      updateFigDraftUi();
    });
  });
  $('figColorDotBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const inp = $('figAuthorInput') as HTMLInputElement;
    openReviewerColorPicker(inp.value.trim() || getCurrentAuthorName(), $('figColorDotBtn'));
  });
  $('figAuthorInput').addEventListener('input', syncFigModalAuthorDot);
  $('figModalSubmitBtn').addEventListener('click', submitFigureAnnotation);
  $('figModalInput').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      submitFigureAnnotation();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeFigureAnnotator();
    }
  });

  const getFigRelCoords = (e: MouseEvent) => {
    const imgEl = $('figModalImg') as HTMLImageElement;
    const rect = imgEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    return { x, y };
  };

  $('figAnnotWrap').addEventListener('mousedown', (e) => {
    if (!state.figModal.open || e.button !== 0) return;
    const target = e.target as HTMLElement;
    const existing = target.closest<HTMLElement>('[data-fig-existing-id]');
    if (existing && existing.dataset.figExistingId) {
      state.figModal.focusCommentId = existing.dataset.figExistingId;
      renderFigModalExistingOverlays();
      return;
    }
    const pt = getFigRelCoords(e);
    if (!pt) return;
    e.preventDefault();
    if (state.figModal.tool === 'point') {
      state.figModal.draft = { kind: 'point', x: pt.x, y: pt.y, w: 0, h: 0 };
      updateFigDraftUi();
      ($('figModalInput') as HTMLTextAreaElement).focus();
      return;
    }
    state.figModal.dragging = true;
    state.figModal.startX = pt.x;
    state.figModal.startY = pt.y;
    state.figModal.draft = { kind: 'rect', x: pt.x, y: pt.y, w: 0, h: 0 };
    updateFigDraftUi();
  });

  window.addEventListener('mousemove', (e) => {
    if (!state.figModal.open || !state.figModal.dragging) return;
    const pt = getFigRelCoords(e);
    if (!pt) return;
    const x = Math.min(state.figModal.startX, pt.x);
    const y = Math.min(state.figModal.startY, pt.y);
    const w = Math.abs(pt.x - state.figModal.startX);
    const h = Math.abs(pt.y - state.figModal.startY);
    state.figModal.draft = { kind: 'rect', x, y, w, h };
    updateFigDraftUi();
  });

  window.addEventListener('mouseup', () => {
    if (!state.figModal.dragging) return;
    state.figModal.dragging = false;
    const d = state.figModal.draft;
    if (d && d.kind === 'rect' && d.w < 0.015 && d.h < 0.015) {
      state.figModal.draft = { kind: 'point', x: d.x, y: d.y, w: 0, h: 0 };
    }
    updateFigDraftUi();
    ($('figModalInput') as HTMLTextAreaElement).focus();
  });

  $('composerCancelBtn').addEventListener('click', closePopovers);
  $('composerSubmitBtn').addEventListener('click', submitNewComment);
  $('composerInput').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      submitNewComment();
    } else if (e.key === 'Escape') {
      closePopovers();
    }
  });

  $('revPopAccept').addEventListener('click', () => {
    const revId = $('revPopover').dataset.revId;
    if (revId) acceptHunkAction(revId);
  });
  $('revPopReject').addEventListener('click', () => {
    const revId = $('revPopover').dataset.revId;
    if (revId) rejectHunkAction(revId);
  });

  document.querySelectorAll<HTMLButtonElement>('.review-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      state.rightTab = tab.dataset.rightTab as RightTab;
      renderReviewSidebar();
    });
  });

  $('showResolvedToggle').addEventListener('change', (e) => {
    state.showResolved = (e.target as HTMLInputElement).checked;
    syncCenterView({ preserveSelection: true });
    renderReviewSidebar();
  });

  // Right Review Sidebar Card Actions (ALL comment mutations update lastSidecarMtimeMs!)
  $('reviewList').addEventListener('click', async (e) => {
    const target = e.target as HTMLElement;
    const doc = state.doc;
    if (!doc?.filePath) return;

    const inspectFig = target.closest<HTMLElement>('[data-inspect-figure]');
    if (inspectFig) {
      e.stopPropagation();
      const cid = inspectFig.dataset.inspectFigure!;
      const cObj = doc.comments?.find((x) => x.id === cid);
      if (cObj?.imageAnchor?.src) {
        openFigureAnnotator(cObj.imageAnchor.src, cid);
      }
      return;
    }

    const pickAvatar = target.closest<HTMLElement>('[data-pick-author-color]');
    if (pickAvatar) {
      e.stopPropagation();
      openReviewerColorPicker(pickAvatar.dataset.pickAuthorColor!, pickAvatar);
      return;
    }

    if (target.matches('input[data-select-comment]')) {
      e.stopPropagation();
      const cid = target.getAttribute('data-select-comment')!;
      if ((target as HTMLInputElement).checked) state.selectedCommentIds.add(cid);
      else state.selectedCommentIds.delete(cid);
      renderHeaderState();
      return;
    }

    const accBtn = target.closest<HTMLElement>('[data-accept-hunk]');
    if (accBtn) {
      e.stopPropagation();
      await acceptHunkAction(accBtn.dataset.acceptHunk!);
      return;
    }

    const rejBtn = target.closest<HTMLElement>('[data-reject-hunk]');
    if (rejBtn) {
      e.stopPropagation();
      await rejectHunkAction(rejBtn.dataset.rejectHunk!);
      return;
    }

    const replyOpen = target.closest<HTMLElement>('[data-open-reply]');
    if (replyOpen) {
      e.stopPropagation();
      state.replyingCommentId = replyOpen.dataset.openReply!;
      state.editingCommentId = null;
      renderReviewSidebar();
      document.getElementById(`replyInput_${state.replyingCommentId}`)?.focus();
      return;
    }

    if (target.closest('[data-cancel-reply]')) {
      e.stopPropagation();
      state.replyingCommentId = null;
      renderReviewSidebar();
      return;
    }

    const submitReply = target.closest<HTMLElement>('[data-submit-reply]');
    if (submitReply) {
      e.stopPropagation();
      const cid = submitReply.dataset.submitReply!;
      const ta = document.getElementById(`replyInput_${cid}`) as HTMLTextAreaElement | null;
      const body = ta?.value.trim();
      if (!body) return;
      try {
        const res = await callTool<{ comment: ReviewCommentUI; sidecarMtimeMs?: number }>('review_add_reply', {
          filePath: doc.filePath,
          commentId: cid,
          body,
          author: getCurrentAuthorName(),
        });
        doc.comments = (doc.comments || []).map((c) => (c.id === cid ? res.comment : c));
        if (res.sidecarMtimeMs) state.lastSidecarMtimeMs = res.sidecarMtimeMs;
        state.replyingCommentId = null;
        renderReviewSidebar({ force: true });
      } catch (err) {
        showToast(bi(`回复失败：${err instanceof Error ? err.message : String(err)}`, `Reply failed: ${err instanceof Error ? err.message : String(err)}`), 3500);
      }
      return;
    }

    const startEdit = target.closest<HTMLElement>('[data-start-edit]');
    if (startEdit) {
      e.stopPropagation();
      state.editingCommentId = startEdit.dataset.startEdit!;
      state.replyingCommentId = null;
      renderReviewSidebar({ force: true });
      document.getElementById(`editInput_${state.editingCommentId}`)?.focus();
      return;
    }

    if (target.closest('[data-cancel-edit]')) {
      e.stopPropagation();
      state.editingCommentId = null;
      renderReviewSidebar({ force: true });
      return;
    }

    const saveEdit = target.closest<HTMLElement>('[data-save-edit]');
    if (saveEdit) {
      e.stopPropagation();
      const cid = saveEdit.dataset.saveEdit!;
      const ta = document.getElementById(`editInput_${cid}`) as HTMLTextAreaElement | null;
      const body = ta?.value.trim();
      if (!body) return;
      try {
        const res = await callTool<{ comments: ReviewCommentUI[]; sidecarMtimeMs?: number }>('review_update_comment', {
          filePath: doc.filePath,
          commentId: cid,
          body,
        });
        doc.comments = res.comments;
        if (res.sidecarMtimeMs) state.lastSidecarMtimeMs = res.sidecarMtimeMs;
        state.editingCommentId = null;
        renderAll({ preserveSelection: true });
      } catch (err) {
        showToast(bi(`更新批注失败：${err instanceof Error ? err.message : String(err)}`, `Update failed: ${err instanceof Error ? err.message : String(err)}`), 3500);
      }
      return;
    }

    const toggleResolve = target.closest<HTMLElement>('[data-toggle-resolve]');
    if (toggleResolve) {
      e.stopPropagation();
      const cid = toggleResolve.dataset.toggleResolve!;
      const nextStatus = toggleResolve.dataset.nextStatus as 'open' | 'resolved';
      try {
        const res = await callTool<{ comments: ReviewCommentUI[]; sidecarMtimeMs?: number }>('review_update_comment', {
          filePath: doc.filePath,
          commentId: cid,
          status: nextStatus,
        });
        doc.comments = res.comments;
        if (res.sidecarMtimeMs) state.lastSidecarMtimeMs = res.sidecarMtimeMs;
        if (nextStatus === 'resolved') state.selectedCommentIds.delete(cid);
        renderAll({ preserveSelection: true });
        showToast(nextStatus === 'resolved' ? bi('已标记为已解决', 'Marked as resolved') : bi('已重新打开批注', 'Comment reopened'));
      } catch (err) {
        showToast(bi(`切换批注状态失败：${err instanceof Error ? err.message : String(err)}`, `Status update failed: ${err instanceof Error ? err.message : String(err)}`), 3500);
      }
      return;
    }

    const delBtn = target.closest<HTMLElement>('[data-delete-comment]');
    if (delBtn) {
      e.stopPropagation();
      const cid = delBtn.dataset.deleteComment!;
      // Flush any earlier pending delete immediately before queuing a new one
      if (pendingCommentDelete) {
        await commitPendingCommentDelete(pendingCommentDelete);
      }
      const comments = doc.comments || [];
      const idx = comments.findIndex((c) => c.id === cid);
      if (idx >= 0) {
        const removed = comments[idx];
        comments.splice(idx, 1);
        state.selectedCommentIds.delete(cid);
        if (state.activeCommentId === cid) state.activeCommentId = null;
        renderAll({ preserveSelection: true });
        const entry: PendingDeleteEntry = {
          filePath: doc.filePath,
          comment: removed,
          index: idx,
          timer: 0,
        };
        entry.timer = window.setTimeout(() => {
          void commitPendingCommentDelete(entry);
        }, 5000);
        pendingCommentDelete = entry;
        showToast(t().commentDeletedUndo, 5200, {
          label: t().btnUndo,
          onClick: () => {
            if (pendingCommentDelete === entry) {
              window.clearTimeout(entry.timer);
              pendingCommentDelete = null;
              if (state.doc && state.doc.filePath === entry.filePath && state.doc.comments) {
                state.doc.comments.splice(Math.min(entry.index, state.doc.comments.length), 0, entry.comment);
                renderAll({ preserveSelection: true });
              }
              showToast(t().commentRestoredToast, 1800);
            }
          },
        });
      }
      return;
    }

    if (target.closest('[data-stop-card]')) return;

    const commentCard = target.closest<HTMLElement>('[data-comment-card]');
    if (commentCard) {
      const cid = commentCard.dataset.commentCard!;
      state.activeCommentId = cid;
      state.activeRevId = null;
      state.manualReviewScrollUntil = 0;
      renderAll({ preserveSelection: true });
      if (state.editorMode === 'review') {
        document.querySelector<HTMLElement>(`#paperBody [data-comment-id="${CSS.escape(cid)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } else {
        const c = doc.comments?.find((x) => x.id === cid);
        if (c) liveEditor?.scrollToComment(c);
      }
      window.requestAnimationFrame(() => scheduleMarginSyncAndConnectors(true));
      window.setTimeout(() => scrollCardIntoView(cid), 200);
      return;
    }

    const revCard = target.closest<HTMLElement>('[data-rev-card]');
    if (revCard) {
      const rid = revCard.dataset.revCard!;
      state.activeRevId = rid;
      state.activeCommentId = null;
      state.manualReviewScrollUntil = 0;
      if (state.viewMode !== 'all') state.viewMode = 'all';
      renderAll({ preserveSelection: true });
      if (state.editorMode === 'review') {
        document.querySelector<HTMLElement>(`#paperBody [data-rev-id="${CSS.escape(rid)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } else {
        liveEditor?.scrollToRevision(rid);
      }
      window.requestAnimationFrame(() => scheduleMarginSyncAndConnectors(true));
      window.setTimeout(() => scheduleMarginSyncAndConnectors(true), 200);
    }
  });

  $('reviewList').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      const target = e.target as HTMLElement;
      if (target.id.startsWith('replyInput_')) {
        const cid = target.id.slice('replyInput_'.length);
        document.querySelector<HTMLButtonElement>(`[data-submit-reply="${CSS.escape(cid)}"]`)?.click();
      } else if (target.id.startsWith('editInput_')) {
        const cid = target.id.slice('editInput_'.length);
        document.querySelector<HTMLButtonElement>(`[data-save-edit="${CSS.escape(cid)}"]`)?.click();
      }
    }
  });

  window.addEventListener('focus', checkExternalUpdates);
  pollIntervalId = window.setInterval(checkExternalUpdates, 5000);
}

// ==================== Dual-Transport Lifecycle (MCP Apps + Local Edge Bridge) ====================
let initialLoadTriggered = false;

function requestOpenDedup(filePath?: string | null, workspaceRoot?: string, viewMode?: ViewMode) {
  if (viewMode) state.viewMode = viewMode;
  const key = `${filePath || ''}|${workspaceRoot || ''}`;
  if (state.loading && key === state.lastRequestedOpenKey) return;
  state.lastRequestedOpenKey = key;
  initialLoadTriggered = true;
  loadDocument(filePath || undefined, workspaceRoot || undefined, { preserveScroll: Boolean(filePath && filePath === state.loadedFilePath) });
}

function applyHostContextLayout(ctx: Record<string, any> | null | undefined) {
  if (!ctx) return;
  if (ctx.theme === 'dark' || ctx.theme === 'light') {
    state.hostTheme = ctx.theme;
    applyEffectiveTheme();
  }
  if (ctx.styles?.variables && state.uiTheme === 'auto') {
    applyHostStyleVariables(ctx.styles.variables);
  }
  if (ctx.displayMode === 'inline' || ctx.displayMode === 'fullscreen' || ctx.displayMode === 'pip') {
    state.displayMode = ctx.displayMode;
  }
  if (Array.isArray(ctx.availableDisplayModes)) {
    state.canFullscreen = ctx.availableDisplayModes.includes('fullscreen');
  }
  // Prevent inline iframe height collapse (e.g. Cursor ~649x800px inline frame!) when autoResize is off
  if (app && ctx.displayMode === 'inline' && ctx.containerDimensions) {
    const dims = ctx.containerDimensions as { height?: number; maxHeight?: number };
    if (typeof dims.height !== 'number') {
      const targetHeight = Math.max(480, Math.min(dims.maxHeight ?? 760, 780));
      document.documentElement.style.height = `${targetHeight}px`;
      document.body.style.height = `${targetHeight}px`;
      app.sendSizeChanged({ height: targetHeight }).catch(() => {});
    } else {
      document.documentElement.style.height = '100%';
      document.body.style.height = '100%';
    }
  } else if (ctx.displayMode === 'fullscreen') {
    document.documentElement.style.height = '100%';
    document.body.style.height = '100%';
  }
  renderHeaderState();
  window.requestAnimationFrame(() => liveEditor?.requestMeasure());
}

function cleanupResources() {
  flushEagerSave();
  if (pollIntervalId) window.clearInterval(pollIntervalId);
  if (autoSaveTimer) window.clearTimeout(autoSaveTimer);
  if (sidebarSyncTimer) window.clearTimeout(sidebarSyncTimer);
  if (prefsSaveTimer) window.clearTimeout(prefsSaveTimer);
  if (toastTimer) window.clearTimeout(toastTimer);
  if (rejectConfirmTimer) window.clearTimeout(rejectConfirmTimer);
  if (bridgeEventSource) {
    bridgeEventSource.close();
    bridgeEventSource = null;
  }
  liveEditor?.destroy();
  liveEditor = null;
}

if (app) {
  app.ontoolinput = ({ arguments: args }) => {
    const a = (args || {}) as { filePath?: string; workspaceRoot?: string; viewMode?: ViewMode };
    if (a.filePath || a.workspaceRoot) {
      requestOpenDedup(a.filePath, a.workspaceRoot, a.viewMode);
    }
  };

  app.ontoolresult = (result) => {
    const sc = (result?.structuredContent || {}) as {
      filePath?: string | null;
      workspaceRoot?: string;
      viewMode?: ViewMode;
    };
    requestOpenDedup(sc.filePath, sc.workspaceRoot, sc.viewMode);
  };

  app.onteardown = async () => {
    cleanupResources();
    return {};
  };

  app.onhostcontextchanged = (ctx) => {
    applyHostContextLayout(ctx as Record<string, any>);
  };
}

async function bootstrap() {
  applyStaticI18n();
  wireEvents();

  if (isStandaloneBrowserMode && bridgeConfig) {
    // Strip session token from browser address bar for cleanliness
    try {
      if (window.location.search.includes('token=')) {
        window.history.replaceState({}, document.title, window.location.pathname);
      }
    } catch {
      // ignore
    }

    // Match OS dark/light preference cleanly in standalone browser mode (respecting saved uiTheme override)
    applyEffectiveTheme();

    state.canMessage = false;
    state.canUpdateContext = false;
    state.isAntigravityHost = false;
    state.canFullscreen = false;
    renderHeaderState();

    // Live SSE channel so subsequent `open_md_review` calls from Codex/DSH reuse this tab!
    bridgeEventSource = new EventSource(`/api/events?token=${encodeURIComponent(bridgeConfig.token)}`);
    bridgeEventSource.addEventListener('open', (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as {
          filePath?: string | null;
          workspaceRoot?: string;
          viewMode?: ViewMode;
        };
        requestOpenDedup(data.filePath, data.workspaceRoot, data.viewMode);
      } catch {
        // ignore malformed SSE event
      }
    });

    window.addEventListener('beforeunload', flushEagerSave);

    const init = bridgeConfig.initialOpen;
    if (init && (init.filePath || init.workspaceRoot)) {
      requestOpenDedup(init.filePath, init.workspaceRoot, init.viewMode);
    } else {
      loadDocument();
    }
    return;
  }

  if (!app) return;
  await app.connect();

  const hostInfo = app.getHostVersion?.();
  state.isAntigravityHost = /antigravity/i.test(hostInfo?.name || '');

  const ctx = app.getHostContext();
  applyHostContextLayout(ctx as Record<string, any>);

  const caps = app.getHostCapabilities();
  state.canMessage = Boolean(caps?.message);
  state.canUpdateContext = Boolean(caps?.updateModelContext);
  renderHeaderState();

  window.setTimeout(() => {
    if (!initialLoadTriggered && !state.doc) {
      loadDocument();
    }
  }, 180);
}

bootstrap().catch((err) => {
  console.error('[md-review UI] bootstrap error:', err);
  showToast(bi(`初始化连接失败：${String(err)}`, `Initialization failed: ${String(err)}`), 5000);
});
