import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { computeRevisions, matchRevisionHunk, tokenizeAcademic, type RevisionHunk } from './shared/diff-engine.js';
import {
  SideinkProtocolStore,
  inferAuthorRole,
  normalizeRelPath,
  type ReviewThreadV2,
  type ThreadAnchorV2,
} from '../packages/core/src/index.js';

export { computeRevisions, matchRevisionHunk, tokenizeAcademic, type RevisionHunk };

export type CommentCategory = 'revision' | 'question' | 'citation' | 'polish' | 'praise';
export type CommentStatus = 'open' | 'resolved';

export interface CommentReply {
  id: string;
  author: string;
  body: string;
  createdAt: string;
}

export interface ImageAnchor {
  src: string;
  kind: 'rect' | 'point';
  x: number;
  y: number;
  w: number;
  h: number;
  naturalWidth?: number;
  naturalHeight?: number;
  annotatedImagePath?: string;
  imageMtimeMs?: number;
}

export interface ReviewComment {
  id: string;
  quote: string;
  prefix: string;
  suffix: string;
  headingContext: string;
  lineHint: number;
  body: string;
  author: string;
  category: CommentCategory;
  status: CommentStatus;
  createdAt: string;
  updatedAt: string;
  replies: CommentReply[];
  imageAnchor?: ImageAnchor;
}

export interface BaselineSnapshot {
  content: string;
  updatedAt: string;
  label: string;
}

export interface HistorySnapshot {
  id: string;
  content: string;
  createdAt: string;
  label: string;
}

export interface ReviewSidecarData {
  version: 1;
  filePath: string;
  baseline: BaselineSnapshot;
  history: HistorySnapshot[];
  comments: ReviewComment[];
}

export interface BibEntry {
  key: string;
  type: string;
  author: string;
  shortAuthor: string;
  title: string;
  year: string;
  venue: string;
}

export type UiLanguage = 'auto' | 'zh-CN' | 'en';
export type UiTheme = 'auto' | 'light' | 'dark';
export type LatexCommentStyle = 'percent' | 'todonotes';
export type WorkflowFocus = 'academic' | 'specs' | 'general';

export type CommentColorMode = 'author' | 'category';

export interface UiPrefs {
  zoomPercent: number;
  fontSerif: boolean;
  showLineNumbers: boolean;
  commentColorMode: CommentColorMode;
  reviewerColors: Record<string, string>;
  currentAuthor: string;
  aiAuthorName: string;
  aiReviewerColor: string;
  markupTheme: 'word-red' | 'red-blue';
  uiTheme: UiTheme;
  language: UiLanguage;
  workflowFocus: WorkflowFocus;
  defaultExportComments: boolean;
  defaultExportTrackChanges: boolean;
  latexCommentStyle: LatexCommentStyle;
  aiResolveAfterEdit: boolean;
}

export interface OnboardingState {
  completed: boolean;
  completedAt?: string;
}

export interface GlobalPluginState {
  lastOpenedFile: string | null;
  recentFiles: string[];
  recentRoots: string[];
  uiPrefs: UiPrefs;
  onboarding: OnboardingState;
}

export interface MarkdownFileItem {
  path: string;
  name: string;
  relPath: string;
  mtimeMs: number;
  openComments: number;
  hasPendingChanges: boolean;
}

const ALLOWED_MD_EXTS = new Set(['.md', '.markdown', '.mdx', '.tex', '.ltx']);
const VALID_CATEGORIES = new Set<CommentCategory>(['revision', 'question', 'citation', 'polish', 'praise']);
const SLEEP_SAB = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(SLEEP_SAB, 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      // fallback only if Atomics.wait unavailable
    }
  }
}

const HOME_DIR = process.env.USERPROFILE || process.env.HOME || process.cwd();
const LEGACY_GEMINI_DATA_DIR = path.join(HOME_DIR, '.gemini', 'config', 'plugins', 'md-review', '.data');
let globalDataDir =
  process.env.MD_REVIEW_DATA_DIR && process.env.MD_REVIEW_DATA_DIR.trim() && !/\$\{[^}]+\}/.test(process.env.MD_REVIEW_DATA_DIR)
    ? path.resolve(process.env.MD_REVIEW_DATA_DIR.trim())
    : path.join(HOME_DIR, '.md-review');

export function setDataDir(dir: string) {
  const cleaned = (dir || '').trim();
  // Reject unexpanded template placeholders like `${PLUGIN_DATA}` passed by non-Antigravity hosts
  if (cleaned && !/\$\{[^}]+\}/.test(cleaned)) {
    globalDataDir = path.resolve(cleaned);
  }
}

export function isUncOrNetworkPath(rawPath: string): boolean {
  const s = rawPath.trim();
  if (/^(\\\\|\/\/)/.test(s)) return true;
  const fileHost = s.match(/^file:\/\/([^/]+)\//i);
  if (fileHost && fileHost[1] && fileHost[1].toLowerCase() !== 'localhost') return true;
  return false;
}

export function isPathWithinRoots(candidatePath: string, allowedRoots: string[]): boolean {
  if (isUncOrNetworkPath(candidatePath)) return false;
  let realCand: string;
  try {
    realCand = fs.realpathSync(candidatePath);
  } catch {
    realCand = path.resolve(candidatePath);
  }
  const candNorm = process.platform === 'win32' ? realCand.toLowerCase() : realCand;
  for (const root of allowedRoots) {
    if (!root) continue;
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(root);
    } catch {
      realRoot = path.resolve(root);
    }
    const rootNorm = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
    const withSep = rootNorm.endsWith(path.sep) ? rootNorm : rootNorm + path.sep;
    if (candNorm === rootNorm || candNorm.startsWith(withSep)) {
      return true;
    }
  }
  return false;
}

export function sanitizeCategory(cat: unknown): CommentCategory {
  if (typeof cat === 'string' && VALID_CATEGORIES.has(cat as CommentCategory)) {
    return cat as CommentCategory;
  }
  return 'revision';
}

export function assertMarkdownPath(mdFilePath: string): string {
  if (isUncOrNetworkPath(mdFilePath)) {
    throw new Error('MD Review does not allow network/UNC paths.');
  }
  const absPath = path.resolve(mdFilePath);
  const ext = path.extname(absPath).toLowerCase();
  if (!ALLOWED_MD_EXTS.has(ext)) {
    throw new Error(`Sideink only supports Markdown/LaTeX files (.md, .markdown, .mdx, .tex, .ltx); got: ${path.basename(absPath)}`);
  }
  return absPath;
}

/**
 * Windows-safe atomic file writer:
 * Uses a PID + random suffix temp file, OS sleep backoff (0% CPU), and guaranteed tmp cleanup.
 */
function writeFileAtomicSync(targetPath: string, data: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const rand = crypto.randomBytes(4).toString('hex');
  const tmpPath = `${targetPath}.${process.pid}.${rand}.tmp`;

  const retryCodes = new Set(['EPERM', 'EBUSY', 'EACCES']);
  let lastErr: unknown = null;
  try {
    fs.writeFileSync(tmpPath, data, 'utf8');
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.renameSync(tmpPath, targetPath);
        return;
      } catch (err: unknown) {
        lastErr = err;
        const code = (err as NodeJS.ErrnoException)?.code;
        if (!code || !retryCodes.has(code) || attempt === 4) break;
        sleepSync(15 * (attempt + 1));
      }
    }
    throw lastErr;
  } finally {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
    }
  }
}

function readTextWithRetrySync(filePath: string): string {
  const retryCodes = new Set(['EPERM', 'EBUSY', 'EACCES']);
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return fs.readFileSync(filePath, 'utf8');
    } catch (err: unknown) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (!code || !retryCodes.has(code) || attempt === 3) break;
      sleepSync(15 * (attempt + 1));
    }
  }
  throw lastErr;
}

function getGlobalStatePath(): string {
  return path.join(globalDataDir, 'state.json');
}

const DEFAULT_UI_PREFS: UiPrefs = {
  zoomPercent: 100,
  fontSerif: true,
  showLineNumbers: true,
  commentColorMode: 'author',
  reviewerColors: {},
  currentAuthor: '',
  aiAuthorName: '',
  aiReviewerColor: 'teal',
  markupTheme: 'word-red',
  uiTheme: 'auto',
  language: 'auto',
  workflowFocus: 'academic',
  defaultExportComments: true,
  defaultExportTrackChanges: false,
  latexCommentStyle: 'percent',
  aiResolveAfterEdit: false,
};

function sanitizeUiPrefs(raw: unknown): UiPrefs {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Partial<UiPrefs>;
  const z = typeof obj.zoomPercent === 'number' && Number.isFinite(obj.zoomPercent)
    ? Math.max(60, Math.min(200, Math.round(obj.zoomPercent)))
    : 100;
  const language: UiLanguage = obj.language === 'zh-CN' || obj.language === 'en' ? obj.language : 'auto';
  const uiTheme: UiTheme = obj.uiTheme === 'light' || obj.uiTheme === 'dark' ? obj.uiTheme : 'auto';
  const workflowFocus: WorkflowFocus =
    obj.workflowFocus === 'specs' || obj.workflowFocus === 'general' ? obj.workflowFocus : 'academic';
  const latexCommentStyle: LatexCommentStyle = obj.latexCommentStyle === 'todonotes' ? 'todonotes' : 'percent';
  const commentColorMode: CommentColorMode = obj.commentColorMode === 'category' ? 'category' : 'author';
  const validColorKeys = new Set(['blue', 'amber', 'purple', 'emerald', 'rose', 'orange', 'teal', 'indigo']);
  const reviewerColors: Record<string, string> = {};
  if (obj.reviewerColors && typeof obj.reviewerColors === 'object') {
    for (const [k, v] of Object.entries(obj.reviewerColors)) {
      const cleanAuthor = String(k || '').trim().slice(0, 40);
      if (cleanAuthor && typeof v === 'string' && validColorKeys.has(v)) {
        reviewerColors[cleanAuthor] = v;
      }
    }
  }
  const currentAuthor = typeof obj.currentAuthor === 'string' ? obj.currentAuthor.trim().slice(0, 40) : '';
  const aiAuthorName = typeof obj.aiAuthorName === 'string' ? obj.aiAuthorName.trim().slice(0, 40) : '';
  const aiReviewerColor =
    typeof obj.aiReviewerColor === 'string' && validColorKeys.has(obj.aiReviewerColor) ? obj.aiReviewerColor : 'teal';
  return {
    zoomPercent: z,
    fontSerif: typeof obj.fontSerif === 'boolean' ? obj.fontSerif : true,
    showLineNumbers: typeof obj.showLineNumbers === 'boolean' ? obj.showLineNumbers : true,
    commentColorMode,
    reviewerColors,
    currentAuthor,
    aiAuthorName,
    aiReviewerColor,
    markupTheme: obj.markupTheme === 'red-blue' ? 'red-blue' : 'word-red',
    uiTheme,
    language,
    workflowFocus,
    defaultExportComments: typeof obj.defaultExportComments === 'boolean' ? obj.defaultExportComments : true,
    defaultExportTrackChanges: typeof obj.defaultExportTrackChanges === 'boolean' ? obj.defaultExportTrackChanges : false,
    latexCommentStyle,
    aiResolveAfterEdit: typeof obj.aiResolveAfterEdit === 'boolean' ? obj.aiResolveAfterEdit : false,
  };
}

function sanitizeOnboarding(raw: unknown): OnboardingState {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Partial<OnboardingState>;
  return {
    completed: Boolean(obj.completed),
    ...(typeof obj.completedAt === 'string' ? { completedAt: obj.completedAt } : {}),
  };
}

export function readGlobalState(): GlobalPluginState {
  const primary = getGlobalStatePath();
  const legacy = path.join(LEGACY_GEMINI_DATA_DIR, 'state.json');
  const target = fs.existsSync(primary) ? primary : fs.existsSync(legacy) ? legacy : primary;
  try {
    const raw = readTextWithRetrySync(target);
    const parsed = JSON.parse(raw);
    return {
      lastOpenedFile: typeof parsed.lastOpenedFile === 'string' ? parsed.lastOpenedFile : null,
      recentFiles: Array.isArray(parsed.recentFiles)
        ? parsed.recentFiles.filter((x: unknown) => typeof x === 'string')
        : [],
      recentRoots: Array.isArray(parsed.recentRoots)
        ? parsed.recentRoots.filter((x: unknown) => typeof x === 'string')
        : [],
      uiPrefs: sanitizeUiPrefs(parsed.uiPrefs),
      onboarding: sanitizeOnboarding(parsed.onboarding),
    };
  } catch {
    return {
      lastOpenedFile: null,
      recentFiles: [],
      recentRoots: [],
      uiPrefs: { ...DEFAULT_UI_PREFS },
      onboarding: { completed: false },
    };
  }
}

export function saveUiPrefs(partial: Partial<UiPrefs>, options?: { markOnboarded?: boolean }): GlobalPluginState {
  const state = readGlobalState();
  state.uiPrefs = sanitizeUiPrefs({ ...state.uiPrefs, ...partial });
  if (options?.markOnboarded) {
    state.onboarding = {
      completed: true,
      completedAt: state.onboarding.completedAt || new Date().toISOString(),
    };
  }
  writeGlobalState(state);
  return state;
}

export function writeGlobalState(state: GlobalPluginState): void {
  writeFileAtomicSync(getGlobalStatePath(), JSON.stringify(state, null, 2));
}

export function recordOpenedFile(filePath: string, workspaceRoot?: string): void {
  const abs = assertMarkdownPath(filePath);
  const state = readGlobalState();
  state.lastOpenedFile = abs;
  state.recentFiles = [abs, ...state.recentFiles.filter((f) => f.toLowerCase() !== abs.toLowerCase())].slice(0, 25);
  const rootToAdd = workspaceRoot ? path.resolve(workspaceRoot) : path.dirname(abs);
  state.recentRoots = [rootToAdd, ...state.recentRoots.filter((r) => r.toLowerCase() !== rootToAdd.toLowerCase())].slice(0, 10);
  writeGlobalState(state);
}

function resolveUnifiedStore(mdFilePath: string): SideinkProtocolStore {
  const abs = assertMarkdownPath(mdFilePath);
  const { store } = SideinkProtocolStore.forFile(path.dirname(abs), abs, '.sideink');
  return store;
}

function threadV2ToReviewComment(thr: ReviewThreadV2, store: SideinkProtocolStore): ReviewComment {
  const imgAnchor: ImageAnchor | undefined =
    thr.anchor.kind === 'figure'
      ? {
          src: thr.anchor.src,
          kind: thr.anchor.shape === 'point' ? 'point' : 'rect',
          x: thr.anchor.x,
          y: thr.anchor.y,
          w: thr.anchor.w,
          h: thr.anchor.h,
          ...(thr.anchor.naturalWidth ? { naturalWidth: thr.anchor.naturalWidth } : {}),
          ...(thr.anchor.naturalHeight ? { naturalHeight: thr.anchor.naturalHeight } : {}),
          ...(thr.anchor.imageMtimeMs ? { imageMtimeMs: thr.anchor.imageMtimeMs } : {}),
          ...(thr.anchor.annotatedSnapshotRelPath
            ? {
                annotatedImagePath: thr.anchor.annotatedSnapshotRelPath.startsWith(`${store.sidecarDirName}/local/`)
                  ? thr.anchor.annotatedSnapshotRelPath.slice(`${store.sidecarDirName}/local/`.length)
                  : `annotated/${path.basename(thr.anchor.annotatedSnapshotRelPath)}`,
              }
            : {}),
        }
      : undefined;

  return {
    id: thr.id,
    quote: thr.anchor.kind === 'text' ? thr.anchor.quote || thr.quote : thr.quote,
    prefix: thr.anchor.kind === 'text' ? thr.anchor.prefix || '' : '',
    suffix: thr.anchor.kind === 'text' ? thr.anchor.suffix || '' : '',
    headingContext: thr.sectionPath || (thr.anchor.kind === 'text' ? thr.anchor.sectionPath : ''),
    lineHint: thr.lineHint || (thr.anchor.kind === 'text' ? thr.anchor.lineHint : 1),
    body: thr.body,
    author: thr.author,
    category: sanitizeCategory(thr.category),
    status: thr.status === 'resolved' ? 'resolved' : 'open',
    createdAt: thr.createdAt,
    updatedAt: thr.updatedAt,
    replies: (thr.replies || []).map((r) => ({
      id: r.id,
      author: r.author,
      body: r.body,
      createdAt: r.createdAt,
    })),
    ...(imgAnchor ? { imageAnchor: imgAnchor } : {}),
  };
}

function reviewCommentToAnchorV2(c: ReviewComment, store: SideinkProtocolStore): ThreadAnchorV2 {
  const cleanImg = sanitizeImageAnchor(c.imageAnchor);
  if (cleanImg) {
    let snapRel: string | undefined;
    if (cleanImg.annotatedImagePath) {
      const base = path.basename(cleanImg.annotatedImagePath);
      const absCandidate = path.join(store.annotatedDir, base);
      snapRel = normalizeRelPath(store.workspaceRoot, absCandidate);
    }
    return {
      kind: 'figure',
      src: cleanImg.src,
      shape: cleanImg.kind,
      x: cleanImg.x,
      y: cleanImg.y,
      w: cleanImg.w,
      h: cleanImg.h,
      ...(cleanImg.naturalWidth ? { naturalWidth: cleanImg.naturalWidth } : {}),
      ...(cleanImg.naturalHeight ? { naturalHeight: cleanImg.naturalHeight } : {}),
      ...(cleanImg.imageMtimeMs ? { imageMtimeMs: cleanImg.imageMtimeMs } : {}),
      ...(snapRel ? { annotatedSnapshotRelPath: snapRel } : {}),
    };
  }
  return {
    kind: 'text',
    quote: c.quote,
    prefix: c.prefix || '',
    suffix: c.suffix || '',
    sectionPath: c.headingContext || '',
    lineHint: c.lineHint || 1,
  };
}

export function getSidecarPath(mdFilePath: string): string {
  const store = resolveUnifiedStore(mdFilePath);
  return store.storeRoot;
}

export function getSidecarMtimeMs(mdFilePath: string): number {
  const abs = assertMarkdownPath(mdFilePath);
  const store = resolveUnifiedStore(abs);
  const { docKey } = store.getDocIdentity(abs);
  const probes = [
    store.threadsDir,
    store.proposalsDir,
    path.join(store.baselinesDir, `${docKey}.base.json`),
  ];
  let maxMs = 0;
  for (const p of probes) {
    try {
      const st = fs.statSync(p);
      if (st.mtimeMs > maxMs) maxMs = st.mtimeMs;
    } catch {
      // ignore missing probe
    }
  }
  return maxMs;
}

export function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

export function readMarkdownFile(mdFilePath: string): { absPath: string; content: string; mtimeMs: number } {
  const absPath = assertMarkdownPath(mdFilePath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Markdown file not found: ${absPath}`);
  }
  const stat = fs.statSync(absPath);
  if (!stat.isFile()) {
    throw new Error(`Path is not a file: ${absPath}`);
  }
  const content = readTextWithRetrySync(absPath).replace(/\r\n?/g, '\n');
  return { absPath, content, mtimeMs: stat.mtimeMs };
}

export function writeMarkdownFileAtomic(mdFilePath: string, content: string): void {
  const absPath = assertMarkdownPath(mdFilePath);
  let out = content;
  try {
    const existing = readTextWithRetrySync(absPath);
    if (existing.includes('\r\n') && !content.includes('\r\n')) {
      out = content.replace(/\n/g, '\r\n');
    }
  } catch {
    // ignore
  }
  writeFileAtomicSync(absPath, out);
}

/**
 * P0-1 Single Unified Store Adapter:
 * Reads/writes `.sideink/` (or `_sideink/` if already present in workspace) via `@sideink/core`.
 * Idempotently migrates legacy `.md-review/` & `.markreview/` once on first open; never writes legacy `.md-review/`.
 */
export function loadOrInitSidecar(mdFilePath: string, currentContent?: string): ReviewSidecarData {
  const absPath = assertMarkdownPath(mdFilePath);
  const content = currentContent !== undefined ? currentContent : readMarkdownFile(absPath).content;
  const store = resolveUnifiedStore(absPath);

  // Auto-migrate legacy v1 `.md-review/` or v2 alpha `.markreview/` once idempotently when `.sideink/` has no threads/baseline yet
  const { docKey } = store.getDocIdentity(absPath);
  const baseExists = fs.existsSync(path.join(store.baselinesDir, `${docKey}.base.json`));
  if (!baseExists || store.listThreads(absPath, { forceDisk: true }).length === 0) {
    store.migrateLegacyMdReview(absPath);
  }

  const bl = store.loadOrInitBaseline(absPath, content, '初始基线');
  const threads = store.listThreads(absPath, { forceDisk: true });
  const historyRecords = store.listCheckpointsWithContent(absPath, 15);

  return {
    version: 1,
    filePath: absPath,
    baseline: {
      content: bl.baselineContent.replace(/\r\n?/g, '\n'),
      updatedAt: bl.updatedAt,
      label: bl.label || '修订基线',
    },
    history: historyRecords.map((h) => ({
      id: h.id,
      content: h.content.replace(/\r\n?/g, '\n'),
      createdAt: h.createdAt,
      label: h.label,
    })),
    comments: threads.map((t) => threadV2ToReviewComment(t, store)),
  };
}

export function saveSidecar(mdFilePath: string, data: ReviewSidecarData): number {
  const absPath = assertMarkdownPath(mdFilePath);
  const store = resolveUnifiedStore(absPath);
  store.ensureInitialized();

  // Sync baseline cleanly (single constant-size base file!)
  const curBl = store.loadOrInitBaseline(absPath, data.baseline.content, data.baseline.label);
  if (
    curBl.baselineContent.replace(/\r\n?/g, '\n') !== data.baseline.content.replace(/\r\n?/g, '\n') ||
    curBl.label !== data.baseline.label
  ) {
    store.setBaseline(absPath, data.baseline.content, data.baseline.label || '修订基线');
  }

  // Persist any explicit new history snapshots (e.g. backup before reject-all) into gzipped checkpoints
  for (const h of data.history || []) {
    if (h.content !== undefined && h.label) {
      store.recordCheckpoint(absPath, h.content, 'baseline', h.label);
    }
  }

  // Reconcile single-thread files against `data.comments` (create new, update modified, delete removed)
  const existing = store.listThreads(absPath, { forceDisk: true });
  const existingMap = new Map(existing.map((t) => [t.id, t]));
  const nextIds = new Set<string>();

  for (const c of data.comments) {
    nextIds.add(c.id);
    const prev = existingMap.get(c.id);
    const anchorV2 = reviewCommentToAnchorV2(c, store);
    const repliesV2 = (c.replies || []).map((r) => ({
      id: r.id,
      author: r.author,
      authorRole: inferAuthorRole(r.author),
      body: r.body,
      createdAt: r.createdAt,
    }));

    if (!prev) {
      store.createThread(absPath, {
        id: c.id,
        anchor: anchorV2,
        quote: c.quote,
        sectionPath: c.headingContext,
        lineHint: c.lineHint,
        body: c.body,
        author: c.author,
        category: sanitizeCategory(c.category),
        status: c.status,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        replies: repliesV2,
      });
    } else {
      const changed =
        prev.body !== c.body.trim() ||
        prev.status !== c.status ||
        prev.category !== sanitizeCategory(c.category) ||
        prev.author !== (c.author.trim() || 'Author') ||
        prev.replies.length !== repliesV2.length ||
        JSON.stringify(prev.anchor) !== JSON.stringify(anchorV2);
      if (changed) {
        store.updateThread(absPath, c.id, (cur) => ({
          ...cur,
          anchor: anchorV2,
          quote: c.quote,
          sectionPath: c.headingContext,
          lineHint: c.lineHint,
          body: c.body.trim(),
          author: c.author.trim() || 'Author',
          authorRole: inferAuthorRole(c.author),
          category: sanitizeCategory(c.category),
          status: c.status,
          replies: repliesV2,
        }));
      }
    }
  }

  for (const prev of existing) {
    if (!nextIds.has(prev.id)) {
      store.deleteThread(absPath, prev.id);
    }
  }

  return getSidecarMtimeMs(absPath);
}

export function saveBaselineSnapshot(mdFilePath: string, label = '手动保存基线'): ReviewSidecarData {
  const { absPath, content } = readMarkdownFile(mdFilePath);
  const sidecar = loadOrInitSidecar(absPath, content);
  const now = new Date().toISOString();
  if (sidecar.baseline.content !== content) {
    sidecar.history.unshift({
      id: makeId('snap'),
      content: sidecar.baseline.content,
      createdAt: sidecar.baseline.updatedAt,
      label: sidecar.baseline.label,
    });
    sidecar.history = sidecar.history.slice(0, 15);
  }
  sidecar.baseline = { content, updatedAt: now, label };
  saveSidecar(absPath, sidecar);
  return sidecar;
}

export function saveDocumentContent(
  mdFilePath: string,
  newContent: string,
  options?: {
    expectedMtimeMs?: number;
    force?: boolean;
    trackChanges?: boolean;
  },
): {
  conflict: boolean;
  currentMtimeMs: number;
  sidecarMtimeMs: number;
  baseline?: BaselineSnapshot;
  revisions?: RevisionHunk[];
  preservedPriorBaseline?: boolean;
} {
  const { absPath, content: diskContent, mtimeMs } = readMarkdownFile(mdFilePath);
  const normalizedNew = newContent.replace(/\r\n?/g, '\n');

  if (
    options?.expectedMtimeMs &&
    !options?.force &&
    Math.abs(mtimeMs - options.expectedMtimeMs) > 1 &&
    diskContent !== normalizedNew
  ) {
    return {
      conflict: true,
      currentMtimeMs: mtimeMs,
      sidecarMtimeMs: getSidecarMtimeMs(absPath),
    };
  }

  const sidecar = loadOrInitSidecar(absPath, diskContent);
  const hadPendingRevisions = sidecar.baseline.content !== diskContent;

  writeMarkdownFileAtomic(absPath, normalizedNew);

  let preservedPriorBaseline = false;
  if (options?.trackChanges === false) {
    if (!hadPendingRevisions) {
      sidecar.baseline = {
        content: normalizedNew,
        updatedAt: new Date().toISOString(),
        label: sidecar.baseline.label || '直接编辑同步',
      };
      saveSidecar(absPath, sidecar);
    } else {
      preservedPriorBaseline = true;
    }
  }

  const updatedStat = fs.statSync(absPath);
  return {
    conflict: false,
    currentMtimeMs: updatedStat.mtimeMs,
    sidecarMtimeMs: getSidecarMtimeMs(absPath),
    baseline: sidecar.baseline,
    revisions: computeRevisions(sidecar.baseline.content, normalizedNew),
    preservedPriorBaseline,
  };
}

export function acceptSingleRevision(mdFilePath: string, hunkId: string): { accepted: boolean; remaining: number } {
  const { absPath, content } = readMarkdownFile(mdFilePath);
  const sidecar = loadOrInitSidecar(absPath, content);
  const hunks = computeRevisions(sidecar.baseline.content, content);
  const target = matchRevisionHunk(hunks, hunkId);
  if (!target) {
    return { accepted: false, remaining: hunks.length };
  }
  const updatedBaseline =
    sidecar.baseline.content.slice(0, target.oldStart) +
    target.newText +
    sidecar.baseline.content.slice(target.oldEnd);
  sidecar.baseline = {
    ...sidecar.baseline,
    content: updatedBaseline,
    updatedAt: new Date().toISOString(),
  };
  saveSidecar(absPath, sidecar);
  const remaining = computeRevisions(updatedBaseline, content).length;
  return { accepted: true, remaining };
}

export function rejectSingleRevision(mdFilePath: string, hunkId: string): { rejected: boolean; remaining: number } {
  const { absPath, content } = readMarkdownFile(mdFilePath);
  const sidecar = loadOrInitSidecar(absPath, content);
  const hunks = computeRevisions(sidecar.baseline.content, content);
  const target = matchRevisionHunk(hunks, hunkId);
  if (!target) {
    return { rejected: false, remaining: hunks.length };
  }
  const updatedCurrent =
    content.slice(0, target.newStart) +
    target.oldText +
    content.slice(target.newEnd);
  writeMarkdownFileAtomic(absPath, updatedCurrent);
  const remaining = computeRevisions(sidecar.baseline.content, updatedCurrent).length;
  return { rejected: true, remaining };
}

export function acceptAllRevisions(mdFilePath: string): void {
  saveBaselineSnapshot(mdFilePath, '已全部接受修订');
}

export function rejectAllRevisions(mdFilePath: string): void {
  const { absPath, content } = readMarkdownFile(mdFilePath);
  const sidecar = loadOrInitSidecar(absPath, content);
  // Auto-backup pre-reject content into sidecar.history so accidental clicks are always recoverable!
  if (content !== sidecar.baseline.content) {
    sidecar.history.unshift({
      id: makeId('snap'),
      content,
      createdAt: new Date().toISOString(),
      label: '全拒修订前自动备份',
    });
    sidecar.history = sidecar.history.slice(0, 15);
    saveSidecar(absPath, sidecar);
  }
  writeMarkdownFileAtomic(absPath, sidecar.baseline.content);
}

export function parseFrontmatter(content: string): {
  frontmatter: Record<string, string>;
  body: string;
  frontmatterLineCount: number;
} {
  const m = content.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m || !/^[A-Za-z0-9_-]+\s*:/m.test(m[1])) {
    return { frontmatter: {}, body: content, frontmatterLineCount: 0 };
  }
  const rawYaml = m[1];
  const frontmatter: Record<string, string> = {};
  let currentKey = '';
  for (const line of rawYaml.split('\n')) {
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (kv) {
      currentKey = kv[1].trim().toLowerCase();
      let val = kv[2].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      frontmatter[currentKey] = val;
    } else if (currentKey && /^\s+/.test(line)) {
      frontmatter[currentKey] = (frontmatter[currentKey] ? frontmatter[currentKey] + ' ' : '') + line.trim().replace(/^-\s*/, '');
    }
  }
  const frontmatterLineCount = m[0].split('\n').length - 1;
  return { frontmatter, body: content.slice(m[0].length), frontmatterLineCount };
}

export function loadBibliography(
  mdFilePath: string,
  frontmatter: Record<string, string>,
  workspaceRoot?: string,
): Record<string, BibEntry> {
  const dir = path.dirname(assertMarkdownPath(mdFilePath));
  const allowedRoots = [dir, ...(workspaceRoot && fs.existsSync(workspaceRoot) ? [path.resolve(workspaceRoot)] : [])];
  const candidateBibs: string[] = [];

  if (frontmatter.bibliography) {
    const bibRel = frontmatter.bibliography.replace(/^["']|["']$/g, '').trim();
    if (!isUncOrNetworkPath(bibRel)) {
      const resolved = path.isAbsolute(bibRel) ? path.resolve(bibRel) : path.resolve(dir, bibRel);
      if (
        resolved.toLowerCase().endsWith('.bib') &&
        fs.existsSync(resolved) &&
        isPathWithinRoots(resolved, allowedRoots)
      ) {
        candidateBibs.push(resolved);
      }
    }
  }

  try {
    for (const entry of fs.readdirSync(dir)) {
      if (entry.toLowerCase().endsWith('.bib')) {
        const full = path.join(dir, entry);
        if (!candidateBibs.includes(full)) candidateBibs.push(full);
      }
    }
  } catch {
    // ignore
  }

  const entries: Record<string, BibEntry> = {};
  for (const bibPath of candidateBibs.slice(0, 3)) {
    try {
      const raw = readTextWithRetrySync(bibPath);
      parseBibtexInto(raw, entries);
    } catch {
      // ignore
    }
  }
  return entries;
}

function parseBibtexInto(raw: string, out: Record<string, BibEntry>): void {
  const entryRe = /@(\w+)\s*\{\s*([^,\s]+)\s*,/g;
  let match: RegExpExecArray | null;
  while ((match = entryRe.exec(raw)) !== null) {
    const type = match[1].toLowerCase();
    if (type === 'comment' || type === 'preamble' || type === 'string') continue;
    const key = match[2].trim();
    let depth = 1;
    let pos = match.index + match[0].length;
    const start = pos;
    while (pos < raw.length && depth > 0) {
      if (raw[pos] === '{') depth++;
      else if (raw[pos] === '}') depth--;
      pos++;
    }
    const body = raw.slice(start, Math.max(start, pos - 1));
    const fields = extractBibFields(body);
    const author = cleanBibValue(fields.author || fields.editor || '');
    const title = cleanBibValue(fields.title || '');
    const year = cleanBibValue(fields.year || '');
    const venue = cleanBibValue(fields.journal || fields.booktitle || fields.publisher || '');
    out[key] = {
      key,
      type,
      author,
      shortAuthor: formatShortAuthor(author, key),
      title,
      year,
      venue,
    };
  }
}

function extractBibFields(body: string): Record<string, string> {
  const fields: Record<string, string> = {};
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /[\s,]/.test(body[i])) i++;
    const nameStart = i;
    while (i < body.length && /[A-Za-z0-9_-]/.test(body[i])) i++;
    const name = body.slice(nameStart, i).toLowerCase();
    while (i < body.length && /\s/.test(body[i])) i++;
    if (!name || body[i] !== '=') {
      while (i < body.length && body[i] !== ',') i++;
      continue;
    }
    i++;
    while (i < body.length && /\s/.test(body[i])) i++;
    let val = '';
    if (body[i] === '{') {
      let depth = 1;
      i++;
      const vs = i;
      while (i < body.length && depth > 0) {
        if (body[i] === '{') depth++;
        else if (body[i] === '}') depth--;
        i++;
      }
      val = body.slice(vs, Math.max(vs, i - 1));
    } else if (body[i] === '"') {
      i++;
      const vs = i;
      while (i < body.length && body[i] !== '"') {
        if (body[i] === '\\' && i + 1 < body.length) i++;
        i++;
      }
      val = body.slice(vs, i);
      if (body[i] === '"') i++;
    } else {
      const vs = i;
      while (i < body.length && body[i] !== ',' && body[i] !== '\n') i++;
      val = body.slice(vs, i).trim();
    }
    fields[name] = val;
  }
  return fields;
}

function cleanBibValue(v: string): string {
  return v.replace(/[{}]/g, '').replace(/\s+/g, ' ').trim();
}

function formatShortAuthor(author: string, fallback: string): string {
  if (!author) return fallback;
  const authors = author.split(/\s+and\s+/i).map((a) => a.trim()).filter(Boolean);
  const surname = (a: string) => {
    if (a.includes(',')) return a.split(',')[0].trim();
    const parts = a.split(/\s+/);
    return parts[parts.length - 1];
  };
  if (authors.length === 1) return surname(authors[0]);
  if (authors.length === 2) return `${surname(authors[0])} & ${surname(authors[1])}`;
  return `${surname(authors[0])} et al.`;
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
};

function findImageRecursively(rootDir: string, fileName: string, maxDepth = 4): string | null {
  const targetLower = fileName.toLowerCase();
  const skipDirs = new Set(['node_modules', '.git', '.md-review', 'dist', 'build', '.venv', '__pycache__']);
  function walk(dir: string, depth: number): string | null {
    if (depth > maxDepth) return null;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const ent of entries) {
      if (ent.isFile() && ent.name.toLowerCase() === targetLower) {
        return path.join(dir, ent.name);
      }
    }
    for (const ent of entries) {
      if (ent.isDirectory() && !skipDirs.has(ent.name) && !ent.name.startsWith('.')) {
        const hit = walk(path.join(dir, ent.name), depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  }
  return walk(rootDir, 0);
}

const MAX_ON_DEMAND_IMAGE_BYTES = 10 * 1024 * 1024;

export function sanitizeImageAnchor(raw: unknown): ImageAnchor | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const src = typeof obj.src === 'string' ? obj.src.trim() : '';
  if (!src) return undefined;
  const clamp01 = (v: unknown, fallback: number) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : fallback;
  const kind: 'rect' | 'point' = obj.kind === 'point' ? 'point' : 'rect';
  const x = clamp01(obj.x, 0);
  const y = clamp01(obj.y, 0);
  const w = kind === 'point' ? 0 : Math.min(1 - x, clamp01(obj.w, 0));
  const h = kind === 'point' ? 0 : Math.min(1 - y, clamp01(obj.h, 0));
  const naturalWidth =
    typeof obj.naturalWidth === 'number' && Number.isFinite(obj.naturalWidth) && obj.naturalWidth > 0
      ? Math.round(obj.naturalWidth)
      : undefined;
  const naturalHeight =
    typeof obj.naturalHeight === 'number' && Number.isFinite(obj.naturalHeight) && obj.naturalHeight > 0
      ? Math.round(obj.naturalHeight)
      : undefined;
  const imageMtimeMs =
    typeof obj.imageMtimeMs === 'number' && Number.isFinite(obj.imageMtimeMs) && obj.imageMtimeMs > 0
      ? Math.round(obj.imageMtimeMs)
      : undefined;
  let annotatedImagePath: string | undefined;
  if (typeof obj.annotatedImagePath === 'string') {
    const cleanRel = obj.annotatedImagePath.replace(/\\/g, '/').trim();
    if (/^annotated\/[A-Za-z0-9_-]+\.png$/i.test(cleanRel)) {
      annotatedImagePath = cleanRel;
    }
  }
  return {
    src,
    kind,
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    w: Number(w.toFixed(4)),
    h: Number(h.toFixed(4)),
    ...(naturalWidth ? { naturalWidth } : {}),
    ...(naturalHeight ? { naturalHeight } : {}),
    ...(annotatedImagePath ? { annotatedImagePath } : {}),
    ...(imageMtimeMs ? { imageMtimeMs } : {}),
  };
}

export function describeImageRegion(anchor: ImageAnchor, lang: 'zh-CN' | 'en' = 'zh-CN'): string {
  if (anchor.kind === 'rect' && anchor.w <= 0.001 && anchor.h <= 0.001) {
    return lang === 'en' ? 'Full figure' : '整图';
  }
  const cx = anchor.kind === 'point' ? anchor.x : anchor.x + anchor.w / 2;
  const cy = anchor.kind === 'point' ? anchor.y : anchor.y + anchor.h / 2;
  const col = cx < 0.33 ? 0 : cx > 0.67 ? 2 : 1;
  const row = cy < 0.33 ? 0 : cy > 0.67 ? 2 : 1;
  if (lang === 'en') {
    const grid = [
      ['top-left', 'top-center', 'top-right'],
      ['middle-left', 'center', 'middle-right'],
      ['bottom-left', 'bottom-center', 'bottom-right'],
    ];
    return grid[row][col];
  }
  const grid = [
    ['左上区域', '中上区域', '右上区域'],
    ['左侧区域', '中央区域', '右侧区域'],
    ['左下区域', '中下区域', '右下区域'],
  ];
  return grid[row][col];
}

export function resolveAnnotatedImageAbsPath(mdFilePath: string, relPath: string | undefined): string | null {
  if (!relPath) return null;
  const cleanRel = relPath.replace(/\\/g, '/').trim();
  if (!/^annotated\/[A-Za-z0-9_-]+\.png$/i.test(cleanRel)) return null;
  const absDoc = path.resolve(mdFilePath);
  const store = resolveUnifiedStore(absDoc);
  const baseName = path.basename(cleanRel);
  // Primary: `.sideink/local/annotated/<id>.png`
  const v2Path = path.resolve(store.annotatedDir, baseName);
  if (isPathWithinRoots(v2Path, [store.annotatedDir]) && fs.existsSync(v2Path)) {
    return v2Path;
  }
  // Fallback: legacy `.md-review/annotated/<id>.png`
  const legacyReviewDir = path.join(path.dirname(absDoc), '.md-review');
  const legacyPath = path.resolve(legacyReviewDir, cleanRel);
  if (isPathWithinRoots(legacyPath, [legacyReviewDir]) && fs.existsSync(legacyPath)) {
    return legacyPath;
  }
  return isPathWithinRoots(v2Path, [store.annotatedDir]) ? v2Path : null;
}

export function saveAnnotatedImageSnapshot(
  mdFilePath: string,
  commentId: string,
  dataUri: string,
): string | null {
  const m = dataUri.match(/^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/);
  if (!m) return null;
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length === 0 || buf.length > 4 * 1024 * 1024) return null;
  if (!isCompleteImageBuffer(buf, '.png')) return null;
  const safeId = commentId.replace(/[^A-Za-z0-9_-]/g, '');
  if (!safeId) return null;
  const store = resolveUnifiedStore(mdFilePath);
  const savedRel = store.saveAnnotatedSnapshotPng(safeId, `data:image/png;base64,${buf.toString('base64')}`);
  return savedRel ? `annotated/${safeId}.png` : null;
}

export function deleteAnnotatedImageSnapshot(mdFilePath: string, relPath: string | undefined): void {
  const abs = resolveAnnotatedImageAbsPath(mdFilePath, relPath);
  if (abs && fs.existsSync(abs)) {
    try {
      fs.unlinkSync(abs);
    } catch {
      // ignore cleanup failure
    }
  }
}

function readBufferWithRetrySync(filePath: string): Buffer {
  const retryCodes = new Set(['EPERM', 'EBUSY', 'EACCES']);
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return fs.readFileSync(filePath);
    } catch (err: unknown) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (!code || !retryCodes.has(code) || attempt === 3) break;
      sleepSync(25 * (attempt + 1));
    }
  }
  throw lastErr;
}

export function isCompleteImageBuffer(buf: Buffer, ext: string): boolean {
  if (!buf || buf.length === 0) return false;
  const e = ext.toLowerCase();
  if (e === '.png') {
    if (buf.length < 24) return false;
    // PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
    if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return false;
    const tail = buf.subarray(Math.max(0, buf.length - 32));
    return tail.includes(Buffer.from('IEND', 'ascii'));
  }
  if (e === '.jpg' || e === '.jpeg') {
    if (buf.length < 16) return false;
    if (buf[0] !== 0xff || buf[1] !== 0xd8) return false;
    const tail = buf.subarray(Math.max(0, buf.length - 64));
    for (let i = tail.length - 2; i >= 0; i--) {
      if (tail[i] === 0xff && tail[i + 1] === 0xd9) return true;
    }
    return false;
  }
  if (e === '.svg') {
    const tailStr = buf.subarray(Math.max(0, buf.length - 512)).toString('utf8');
    return /<\/svg\s*>/i.test(tailStr);
  }
  if (e === '.webp') {
    return buf.length >= 16 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  if (e === '.gif') {
    return buf.length >= 14 && buf.subarray(0, 4).toString('ascii') === 'GIF8' && buf[buf.length - 1] === 0x3b;
  }
  return true;
}

export function extractImageSourcesFromMarkdown(content: string): string[] {
  const foundSources = new Set<string>();
  for (const m of content.matchAll(/!\[[^\]]*\]\((?:<([^>\n]+)>|([^\n)]+?))(?:\s+["'][^"']*["'])?\)/g)) {
    const src = (m[1] || m[2] || '').trim();
    if (src) foundSources.add(src);
  }
  for (const m of content.matchAll(/!\[\[([^\]|\n]+)(?:\|[^\]]*)?\]\]/g)) {
    const src = m[1].trim();
    if (src) foundSources.add(src);
  }
  for (const m of content.matchAll(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
    const src = m[1].trim();
    if (src) foundSources.add(src);
  }
  return Array.from(foundSources);
}

export function getImageFingerprints(
  mdFilePath: string,
  rawSources: string[],
  workspaceRoot?: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  const seen = new Set<string>();
  for (const rawSrc of rawSources) {
    if (!rawSrc || seen.has(rawSrc) || /^(https?:|data:|blob:)/i.test(rawSrc)) continue;
    seen.add(rawSrc);
    const resolved = resolveLocalImageFilePath(mdFilePath, rawSrc, workspaceRoot);
    if (!resolved.foundPath) continue;
    try {
      const stat = fs.statSync(resolved.foundPath);
      if (stat.size > 0) {
        out[rawSrc] = `${Math.round(stat.mtimeMs)}:${stat.size}`;
      }
    } catch {
      // ignore transient stat error while script is rewriting
    }
  }
  return out;
}

export function resolveLocalImageFilePath(
  mdFilePath: string,
  rawImageSrc: string,
  workspaceRoot?: string,
): {
  foundPath: string | null;
  blockedOutsideWorkspace: boolean;
  errorReason?: string;
  inlineDataUri?: string;
  cleaned: string;
  firstCandidate: string;
} {
  const cleaned = rawImageSrc
    .trim()
    .replace(/^<|>$/g, '')
    .replace(/^["']|["']$/g, '')
    .split('#')[0]
    .split('?')[0]
    .trim();

  if (!cleaned) return { foundPath: null, blockedOutsideWorkspace: false, errorReason: '图片路径为空', cleaned, firstCandidate: '' };
  if (/^data:image\//i.test(cleaned)) {
    return { foundPath: null, blockedOutsideWorkspace: false, inlineDataUri: cleaned, cleaned, firstCandidate: 'data:' };
  }
  if (/^https?:\/\//i.test(cleaned)) {
    return { foundPath: null, blockedOutsideWorkspace: false, errorReason: `离线安全策略不支持加载远程图片：${cleaned}`, cleaned, firstCandidate: cleaned };
  }
  if (isUncOrNetworkPath(cleaned)) {
    return { foundPath: null, blockedOutsideWorkspace: false, errorReason: '安全策略禁止加载网络/UNC 路径图片', cleaned, firstCandidate: cleaned };
  }

  let decoded = cleaned;
  try {
    decoded = decodeURIComponent(cleaned);
  } catch {
    decoded = cleaned;
  }
  if (isUncOrNetworkPath(decoded)) {
    return { foundPath: null, blockedOutsideWorkspace: false, errorReason: '安全策略禁止加载网络/UNC 路径图片', cleaned, firstCandidate: cleaned };
  }

  if (/^file:\/\/\//i.test(decoded)) {
    decoded = decoded.replace(/^file:\/\/\//i, '');
    if (!/^[A-Za-z]:/.test(decoded)) decoded = '/' + decoded;
  } else if (/^file:\/\/localhost\//i.test(decoded)) {
    decoded = decoded.replace(/^file:\/\/localhost\//i, '');
    if (!/^[A-Za-z]:/.test(decoded)) decoded = '/' + decoded;
  } else if (/^file:\/\//i.test(decoded)) {
    return { foundPath: null, blockedOutsideWorkspace: false, errorReason: '安全策略禁止加载远程 file:// 主机图片', cleaned, firstCandidate: cleaned };
  }

  const normalizedRel = decoded.replace(/\//g, path.sep).replace(/\\/g, path.sep);
  const paperDir = path.dirname(assertMarkdownPath(mdFilePath));
  const wsDir = workspaceRoot && fs.existsSync(workspaceRoot) ? path.resolve(workspaceRoot) : paperDir;
  const allowedRoots = Array.from(new Set([paperDir, wsDir]));

  const candidates: string[] = [];
  if (path.isAbsolute(normalizedRel)) {
    candidates.push(path.resolve(normalizedRel));
  } else {
    candidates.push(path.resolve(paperDir, normalizedRel));
    if (wsDir !== paperDir) {
      candidates.push(path.resolve(wsDir, normalizedRel));
    }
    for (const sub of ['assets', 'images', 'figures', 'figs', 'img', 'media', 'attachments']) {
      candidates.push(path.resolve(paperDir, sub, normalizedRel));
      if (wsDir !== paperDir) {
        candidates.push(path.resolve(wsDir, sub, normalizedRel));
      }
    }
  }

  let foundPath: string | null = null;
  let blockedOutsideWorkspace = false;
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        if (!isPathWithinRoots(cand, allowedRoots)) {
          blockedOutsideWorkspace = true;
          continue;
        }
        foundPath = cand;
        break;
      }
    } catch {
      // ignore
    }
  }

  if (!foundPath && !path.isAbsolute(normalizedRel)) {
    const baseName = path.basename(normalizedRel);
    const hit =
      findImageRecursively(paperDir, baseName, 3) ||
      (wsDir !== paperDir ? findImageRecursively(wsDir, baseName, 4) : null);
    if (hit && isPathWithinRoots(hit, allowedRoots)) {
      foundPath = hit;
    }
  }

  return { foundPath, blockedOutsideWorkspace, cleaned, firstCandidate: candidates[0] || cleaned };
}

export function loadLocalImageDataUri(
  mdFilePath: string,
  rawSrc: string,
  workspaceRoot?: string,
  maxBytesLimit = MAX_ON_DEMAND_IMAGE_BYTES,
): { ok: true; dataUri: string; resolvedPath: string; sizeBytes: number; mtimeMs: number } | { ok: false; reason: string; incomplete?: boolean } {
  const { foundPath, blockedOutsideWorkspace, errorReason, inlineDataUri, cleaned, firstCandidate } =
    resolveLocalImageFilePath(mdFilePath, rawSrc, workspaceRoot);
  if (inlineDataUri) {
    return { ok: true, dataUri: inlineDataUri, resolvedPath: 'data:', sizeBytes: inlineDataUri.length, mtimeMs: 0 };
  }
  if (errorReason) {
    return { ok: false, reason: errorReason };
  }
  if (!foundPath) {
    if (blockedOutsideWorkspace) {
      return { ok: false, reason: `安全策略阻止访问工作区目录之外的图片：${cleaned}` };
    }
    return { ok: false, reason: `找不到本地图片文件（已查找：${firstCandidate}）` };
  }

  const ext = path.extname(foundPath).toLowerCase();
  const mime = IMAGE_MIME_BY_EXT[ext];
  if (!mime) {
    return { ok: false, reason: `不支持的图片格式：${ext || '(无扩展名)'}` };
  }

  // Retry cleanly if an external plotting script (e.g. matplotlib plt.savefig) is mid-write on Windows!
  let buf: Buffer | null = null;
  let mtimeMs = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(foundPath);
    } catch (err) {
      if (attempt < 2) {
        sleepSync(40 * (attempt + 1));
        continue;
      }
      return { ok: false, reason: `读取图片状态失败：${String(err)}` };
    }
    if (stat.size > maxBytesLimit) {
      return { ok: false, reason: `图片过大（${(stat.size / 1024 / 1024).toFixed(1)} MiB，上限 ${(maxBytesLimit / 1024 / 1024).toFixed(1)} MiB）` };
    }
    try {
      const candidate = readBufferWithRetrySync(foundPath);
      if (isCompleteImageBuffer(candidate, ext)) {
        buf = candidate;
        mtimeMs = Math.round(stat.mtimeMs);
        break;
      }
    } catch (err) {
      if (attempt === 2) {
        return { ok: false, reason: `读取图片失败（可能正被外部程序写入）：${String(err)}`, incomplete: true };
      }
    }
    if (attempt < 2) sleepSync(60 * (attempt + 1));
  }

  if (!buf) {
    return { ok: false, reason: `图片文件正在写入或内容不完整，请稍后刷新：${path.basename(foundPath)}`, incomplete: true };
  }

  return {
    ok: true,
    dataUri: `data:${mime};base64,${buf.toString('base64')}`,
    resolvedPath: foundPath,
    sizeBytes: buf.length,
    mtimeMs,
  };
}

/**
 * Eagerly inlines small local images (<= 150 KiB each, <= 450 KiB total) for instant first paint;
 * larger high-DPI figures are fetched lazily on demand via `review_load_image` (never read eagerly!).
 */
export function resolveLocalImages(mdFilePath: string, content: string, workspaceRoot?: string): Record<string, string> {
  const imgMap: Record<string, string> = {};
  const foundSources = extractImageSourcesFromMarkdown(content);

  let totalBytes = 0;
  for (const rawSrc of foundSources) {
    if (imgMap[rawSrc] || /^(https?:|data:|blob:)/i.test(rawSrc)) continue;
    const loaded = loadLocalImageDataUri(mdFilePath, rawSrc, workspaceRoot, 150 * 1024);
    if (!loaded.ok) continue;
    if (totalBytes + loaded.sizeBytes > 450 * 1024) continue;
    totalBytes += loaded.sizeBytes;
    imgMap[rawSrc] = loaded.dataUri;
  }
  return imgMap;
}

export function listWorkspaceMarkdownFiles(rootDir: string, maxFiles = 120): MarkdownFileItem[] {
  const absRoot = path.resolve(rootDir);
  if (!fs.existsSync(absRoot) || !fs.statSync(absRoot).isDirectory()) return [];
  const results: MarkdownFileItem[] = [];
  const skipDirs = new Set(['node_modules', '.git', '.sideink', '_sideink', '.markreview', '_markreview', '.md-review', 'dist', 'build', '.venv', '__pycache__', '.next']);

  function walk(dir: string, depth: number) {
    if (depth > 4 || results.length >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (results.length >= maxFiles) break;
      if (ent.isDirectory()) {
        if (!skipDirs.has(ent.name) && !ent.name.startsWith('.')) {
          walk(path.join(dir, ent.name), depth + 1);
        }
      } else if (ent.isFile() && /\.(md|markdown|mdx)$/i.test(ent.name)) {
        const full = path.join(dir, ent.name);
        try {
          const stat = fs.statSync(full);
          let openComments = 0;
          let hasPendingChanges = false;
          try {
            const { store, resolved } = SideinkProtocolStore.forFile(absRoot, full, '.sideink');
            if (resolved.existed) {
              const threads = store.listThreads(full);
              openComments = threads.filter((c) => c.status === 'open').length;
              const { docKey } = store.getDocIdentity(full);
              const baseFile = path.join(store.baselinesDir, `${docKey}.base.json`);
              if (fs.existsSync(baseFile)) {
                const bl = JSON.parse(fs.readFileSync(baseFile, 'utf8')) as { baselineContent?: string };
                if (typeof bl.baselineContent === 'string') {
                  const cur = fs.readFileSync(full, 'utf8').replace(/\r\n?/g, '\n');
                  hasPendingChanges = bl.baselineContent.replace(/\r\n?/g, '\n') !== cur;
                }
              }
            }
          } catch {
            // ignore
          }
          results.push({
            path: full,
            name: ent.name,
            relPath: path.relative(absRoot, full).replace(/\\/g, '/'),
            mtimeMs: stat.mtimeMs,
            openComments,
            hasPendingChanges,
          });
        } catch {
          // ignore
        }
      }
    }
  }

  walk(absRoot, 0);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}
