import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AuthorRole,
  CheckpointRecord,
  CommentCategory,
  DocumentBaselineV2,
  DocumentFormat,
  EditProposalV2,
  ImageHashCacheEntry,
  MarkReviewProjectMeta,
  ReviewThreadV2,
  SidecarDirName,
  ThreadAnchorV2,
  ThreadReplyV2,
  ThreadStatus,
} from './types.js';

const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const SLEEP_SAB = new Int32Array(new SharedArrayBuffer(4));
const MAX_CHECKPOINTS = 32;
const LOCK_STALE_MS = 5000;
const LOCK_RETRY_TIMEOUT_MS = 1200;

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(SLEEP_SAB, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback
    }
  }
}

/**
 * Lexicographically sortable ULID generator with zero third-party dependencies.
 */
export function generateUlid(nowMs = Date.now()): string {
  let time = nowMs;
  let timePart = '';
  for (let i = 0; i < 10; i++) {
    timePart = ULID_ALPHABET[time % 32] + timePart;
    time = Math.floor(time / 32);
  }
  const bytes = crypto.randomBytes(16);
  let randPart = '';
  for (let i = 0; i < 16; i++) {
    randPart += ULID_ALPHABET[bytes[i] % 32];
  }
  return timePart + randPart;
}

export function sha256Text(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function detectDocumentFormat(filePath: string): DocumentFormat {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.tex' || ext === '.ltx' || ext === '.sty' || ext === '.cls' || ext === '.bib') {
    return 'latex';
  }
  return 'markdown';
}

export function normalizeRelPath(workspaceRoot: string, absFilePath: string): string {
  const rel = path.relative(path.resolve(workspaceRoot), path.resolve(absFilePath));
  return rel.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Deterministic cross-platform safe document key from normalized relative path:
 * e.g. `chapters/intro.tex` -> `chapters_intro_tex__a1b2c3d4`
 */
export function makeDocKey(docRelPath: string): string {
  const norm = docRelPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const hash = sha256Text(norm.toLowerCase()).slice(0, 8);
  const slug = norm
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/\.+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48) || 'doc';
  return `${slug}__${hash}`;
}

/**
 * Atomic file write (`write tmp -> rename`) to prevent partial/corrupted JSON under concurrent edits.
 */
export function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const payload = JSON.stringify(data, null, 2) + '\n';
  fs.writeFileSync(tmpPath, payload, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    // Windows fallback when antivirus/indexer briefly holds destination handle
    sleepSync(25);
    try {
      fs.renameSync(tmpPath, filePath);
    } catch {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
      throw err;
    }
  }
}

/**
 * Short-TTL directory lock (`mkdir`) with automatic stale-lock reaping (>5s).
 * Zero resident daemons, zero open sockets, zero native C++ bindings.
 */
export function withShortDirLock<T>(lockDirPath: string, fn: () => T): T {
  fs.mkdirSync(path.dirname(lockDirPath), { recursive: true });
  const deadline = Date.now() + LOCK_RETRY_TIMEOUT_MS;
  let acquired = false;

  while (!acquired) {
    try {
      fs.mkdirSync(lockDirPath);
      acquired = true;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockDirPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lockDirPath, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`MarkReview short lock timeout: ${lockDirPath}`);
      }
      sleepSync(15 + Math.floor(Math.random() * 20));
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.rmSync(lockDirPath, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export interface LegacyMdReviewComment {
  id: string;
  quote: string;
  prefix: string;
  suffix: string;
  headingContext: string;
  lineHint: number;
  body: string;
  author: string;
  category: CommentCategory;
  status: 'open' | 'resolved';
  createdAt: string;
  updatedAt: string;
  replies: Array<{ id: string; author: string; body: string; createdAt: string }>;
  imageAnchor?: {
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
  };
}

export interface LegacyMdReviewSidecar {
  version: 1;
  filePath: string;
  baseline: { content: string; updatedAt: string; label: string };
  history: Array<{ id: string; content: string; createdAt: string; label: string }>;
  comments: LegacyMdReviewComment[];
}

const AI_NAME_RE =
  /^(?:ai(?:\b|[\s_-]*(?:审稿|助手|评论|编辑|评审|reviewer|commenter|assistant|agent|editor))|claude\b|gpt\b|gemini\b|codex\b|cursor\b|antigravity\b|deepseek\b|copilot\b|assistant\b)/i;

export function inferAuthorRole(author: string): AuthorRole {
  return AI_NAME_RE.test((author || '').trim()) ? 'ai' : 'human';
}

export class MarkReviewProtocolStore {
  readonly workspaceRoot: string;
  readonly sidecarDirName: SidecarDirName;
  readonly storeRoot: string;
  readonly threadsDir: string;
  readonly proposalsDir: string;
  readonly localDir: string;
  readonly baselinesDir: string;
  readonly annotatedDir: string;
  readonly locksDir: string;

  constructor(workspaceRoot: string, sidecarDirName: SidecarDirName = '.markreview') {
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.sidecarDirName = sidecarDirName;
    this.storeRoot = path.join(this.workspaceRoot, sidecarDirName);
    this.threadsDir = path.join(this.storeRoot, 'threads');
    this.proposalsDir = path.join(this.storeRoot, 'proposals');
    this.localDir = path.join(this.storeRoot, 'local');
    this.baselinesDir = path.join(this.localDir, 'baselines');
    this.annotatedDir = path.join(this.localDir, 'annotated');
    this.locksDir = path.join(this.localDir, 'locks');
  }

  /**
   * Ensure `.markreview/` skeleton + `.gitignore` (ignoring `local/`, temp files, and short locks).
   */
  ensureInitialized(rootKind: MarkReviewProjectMeta['rootKind'] = 'markdown'): MarkReviewProjectMeta {
    fs.mkdirSync(this.threadsDir, { recursive: true });
    fs.mkdirSync(this.proposalsDir, { recursive: true });
    fs.mkdirSync(this.baselinesDir, { recursive: true });
    fs.mkdirSync(this.annotatedDir, { recursive: true });

    const giPath = path.join(this.storeRoot, '.gitignore');
    if (!fs.existsSync(giPath)) {
      fs.writeFileSync(
        giPath,
        '# MarkReview local ephemeral state (baselines, checkpoints, image hash cache, annotated PNGs)\nlocal/\n*.tmp\n*.lock/\n',
        'utf8',
      );
    }

    const metaPath = path.join(this.storeRoot, 'project.json');
    if (fs.existsSync(metaPath)) {
      try {
        return JSON.parse(fs.readFileSync(metaPath, 'utf8')) as MarkReviewProjectMeta;
      } catch {
        // recreate cleanly below
      }
    }

    const now = new Date().toISOString();
    const meta: MarkReviewProjectMeta = {
      schemaVersion: 2,
      rootKind,
      sidecarDirName: this.sidecarDirName,
      createdAt: now,
      updatedAt: now,
    };
    writeJsonAtomic(metaPath, meta);
    return meta;
  }

  readProjectMeta(): MarkReviewProjectMeta | null {
    const metaPath = path.join(this.storeRoot, 'project.json');
    if (!fs.existsSync(metaPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(metaPath, 'utf8')) as MarkReviewProjectMeta;
    } catch {
      return null;
    }
  }

  saveProjectMeta(patch: Partial<MarkReviewProjectMeta>): MarkReviewProjectMeta {
    const cur = this.ensureInitialized(patch.rootKind || 'markdown');
    const next: MarkReviewProjectMeta = {
      ...cur,
      ...patch,
      schemaVersion: 2,
      sidecarDirName: this.sidecarDirName,
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(path.join(this.storeRoot, 'project.json'), next);
    return next;
  }

  private assertInsideWorkspace(absPath: string): string {
    const resolved = path.resolve(absPath);
    const rel = path.relative(this.workspaceRoot, resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Path escapes workspace root: ${absPath}`);
    }
    return resolved;
  }

  getDocIdentity(absFilePath: string): { absPath: string; docRelPath: string; docKey: string; format: DocumentFormat } {
    const absPath = this.assertInsideWorkspace(absFilePath);
    const docRelPath = normalizeRelPath(this.workspaceRoot, absPath);
    const docKey = makeDocKey(docRelPath);
    const format = detectDocumentFormat(absPath);
    return { absPath, docRelPath, docKey, format };
  }

  // ==================== Single-Thread Files (Conflict-Free Across Git / Obsidian Sync / iCloud) ====================

  private threadFilePath(docKey: string, threadId: string): string {
    return path.join(this.threadsDir, `${docKey}__${threadId}.json`);
  }

  listThreads(absFilePath?: string): ReviewThreadV2[] {
    if (!fs.existsSync(this.threadsDir)) return [];
    let prefixFilter: string | null = null;
    if (absFilePath) {
      const { docKey } = this.getDocIdentity(absFilePath);
      prefixFilter = `${docKey}__`;
    }
    const entries = fs.readdirSync(this.threadsDir);
    const threads: ReviewThreadV2[] = [];
    for (const name of entries) {
      if (!name.endsWith('.json')) continue;
      if (prefixFilter && !name.startsWith(prefixFilter)) continue;
      try {
        const raw = fs.readFileSync(path.join(this.threadsDir, name), 'utf8');
        const parsed = JSON.parse(raw) as ReviewThreadV2;
        if (parsed && parsed.schemaVersion === 2 && parsed.id) {
          threads.push(parsed);
        }
      } catch {
        // skip unreadable/corrupted file
      }
    }
    threads.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return threads;
  }

  getThread(absFilePath: string, threadId: string): ReviewThreadV2 | null {
    const { docKey } = this.getDocIdentity(absFilePath);
    const fp = this.threadFilePath(docKey, threadId);
    if (!fs.existsSync(fp)) return null;
    try {
      return JSON.parse(fs.readFileSync(fp, 'utf8')) as ReviewThreadV2;
    } catch {
      return null;
    }
  }

  createThread(
    absFilePath: string,
    input: {
      id?: string;
      anchor: ThreadAnchorV2;
      quote: string;
      sectionPath?: string;
      lineHint?: number;
      body: string;
      author: string;
      authorRole?: AuthorRole;
      category?: CommentCategory;
      status?: ThreadStatus;
    },
  ): ReviewThreadV2 {
    const { docRelPath, docKey, format } = this.getDocIdentity(absFilePath);
    this.ensureInitialized(format);
    const now = new Date().toISOString();
    const id = input.id || `thr_${generateUlid()}`;
    const thread: ReviewThreadV2 = {
      schemaVersion: 2,
      id,
      rev: 1,
      docRelPath,
      docKey,
      format,
      anchor: input.anchor,
      quote: input.quote,
      sectionPath: input.sectionPath || (input.anchor.kind === 'text' ? input.anchor.sectionPath : ''),
      lineHint: input.lineHint || (input.anchor.kind === 'text' ? input.anchor.lineHint : 1),
      body: input.body.trim(),
      author: input.author.trim() || 'Author',
      authorRole: input.authorRole || inferAuthorRole(input.author),
      category: input.category || 'revision',
      status: input.status || 'open',
      createdAt: now,
      updatedAt: now,
      replies: [],
    };
    const fp = this.threadFilePath(docKey, id);
    const lockPath = path.join(this.locksDir, `${docKey}_${id}.lock`);
    withShortDirLock(lockPath, () => {
      writeJsonAtomic(fp, thread);
    });
    return thread;
  }

  /**
   * Optimistic CAS update on a single thread file (`expectedRev` prevents silent lost updates).
   */
  updateThread(
    absFilePath: string,
    threadId: string,
    updater: (cur: ReviewThreadV2) => ReviewThreadV2,
    expectedRev?: number,
  ): ReviewThreadV2 {
    const { docKey } = this.getDocIdentity(absFilePath);
    const fp = this.threadFilePath(docKey, threadId);
    const lockPath = path.join(this.locksDir, `${docKey}_${threadId}.lock`);
    return withShortDirLock(lockPath, () => {
      if (!fs.existsSync(fp)) {
        throw new Error(`Thread not found: ${threadId}`);
      }
      const cur = JSON.parse(fs.readFileSync(fp, 'utf8')) as ReviewThreadV2;
      if (expectedRev !== undefined && cur.rev !== expectedRev) {
        throw new Error(`CAS revision conflict on thread ${threadId}: expected rev ${expectedRev}, found rev ${cur.rev}`);
      }
      const next = updater(cur);
      next.rev = cur.rev + 1;
      next.updatedAt = new Date().toISOString();
      writeJsonAtomic(fp, next);
      return next;
    });
  }

  replyToThread(
    absFilePath: string,
    threadId: string,
    reply: { author: string; authorRole?: AuthorRole; body: string; resolve?: boolean },
  ): ReviewThreadV2 {
    return this.updateThread(absFilePath, threadId, (cur) => {
      const nextReply: ThreadReplyV2 = {
        id: `rep_${generateUlid()}`,
        author: reply.author.trim() || 'Author',
        authorRole: reply.authorRole || inferAuthorRole(reply.author),
        body: reply.body.trim(),
        createdAt: new Date().toISOString(),
      };
      return {
        ...cur,
        status: reply.resolve ? 'resolved' : cur.status,
        replies: [...cur.replies, nextReply],
      };
    });
  }

  deleteThread(absFilePath: string, threadId: string): boolean {
    const { docKey } = this.getDocIdentity(absFilePath);
    const fp = this.threadFilePath(docKey, threadId);
    const lockPath = path.join(this.locksDir, `${docKey}_${threadId}.lock`);
    return withShortDirLock(lockPath, () => {
      if (!fs.existsSync(fp)) return false;
      try {
        const cur = JSON.parse(fs.readFileSync(fp, 'utf8')) as ReviewThreadV2;
        if (cur.anchor.kind === 'figure' && cur.anchor.annotatedSnapshotRelPath) {
          const snapAbs = path.resolve(this.workspaceRoot, cur.anchor.annotatedSnapshotRelPath);
          if (snapAbs.startsWith(this.annotatedDir) && fs.existsSync(snapAbs)) {
            fs.unlinkSync(snapAbs);
          }
        }
      } catch {
        // ignore snapshot cleanup errors
      }
      fs.unlinkSync(fp);
      return true;
    });
  }

  // ==================== Optional Option C Proposals (`.markreview/proposals/`) ====================

  private proposalFilePath(docKey: string, proposalId: string): string {
    return path.join(this.proposalsDir, `${docKey}__${proposalId}.json`);
  }

  createProposal(
    absFilePath: string,
    input: {
      baseSha256: string;
      oldText: string;
      newText: string;
      lineHint?: number;
      rationale: string;
      author: string;
      authorRole?: AuthorRole;
    },
  ): EditProposalV2 {
    const { docRelPath, docKey, format } = this.getDocIdentity(absFilePath);
    this.ensureInitialized(format);
    const now = new Date().toISOString();
    const id = `prp_${generateUlid()}`;
    const proposal: EditProposalV2 = {
      schemaVersion: 2,
      id,
      rev: 1,
      docRelPath,
      docKey,
      baseSha256: input.baseSha256,
      oldText: input.oldText,
      newText: input.newText,
      lineHint: input.lineHint || 1,
      rationale: input.rationale.trim(),
      author: input.author.trim() || 'AI Commenter',
      authorRole: input.authorRole || inferAuthorRole(input.author),
      status: 'pending',
      createdAt: now,
      updatedAt: now,
    };
    const fp = this.proposalFilePath(docKey, id);
    writeJsonAtomic(fp, proposal);
    return proposal;
  }

  listProposals(absFilePath?: string, statusFilter?: EditProposalV2['status']): EditProposalV2[] {
    if (!fs.existsSync(this.proposalsDir)) return [];
    let prefixFilter: string | null = null;
    if (absFilePath) {
      const { docKey } = this.getDocIdentity(absFilePath);
      prefixFilter = `${docKey}__`;
    }
    const proposals: EditProposalV2[] = [];
    for (const name of fs.readdirSync(this.proposalsDir)) {
      if (!name.endsWith('.json')) continue;
      if (prefixFilter && !name.startsWith(prefixFilter)) continue;
      try {
        const p = JSON.parse(fs.readFileSync(path.join(this.proposalsDir, name), 'utf8')) as EditProposalV2;
        if (p && p.schemaVersion === 2 && (!statusFilter || p.status === statusFilter)) {
          proposals.push(p);
        }
      } catch {
        // skip
      }
    }
    proposals.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return proposals;
  }

  updateProposalStatus(absFilePath: string, proposalId: string, status: EditProposalV2['status']): EditProposalV2 {
    const { docKey } = this.getDocIdentity(absFilePath);
    const fp = this.proposalFilePath(docKey, proposalId);
    const lockPath = path.join(this.locksDir, `${docKey}_${proposalId}.lock`);
    return withShortDirLock(lockPath, () => {
      const cur = JSON.parse(fs.readFileSync(fp, 'utf8')) as EditProposalV2;
      const next: EditProposalV2 = {
        ...cur,
        status,
        rev: cur.rev + 1,
        updatedAt: new Date().toISOString(),
      };
      writeJsonAtomic(fp, next);
      return next;
    });
  }

  // ==================== Local Baselines & 32-Step Passive Checkpoints ====================

  private baselineFilePath(docKey: string): string {
    return path.join(this.baselinesDir, `${docKey}.json`);
  }

  loadOrInitBaseline(absFilePath: string, currentContent: string, label = 'Initial Baseline'): DocumentBaselineV2 {
    const { docRelPath, docKey, format } = this.getDocIdentity(absFilePath);
    this.ensureInitialized(format);
    const fp = this.baselineFilePath(docKey);
    if (fs.existsSync(fp)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(fp, 'utf8')) as DocumentBaselineV2;
        if (parsed && parsed.schemaVersion === 2 && typeof parsed.baselineContent === 'string') {
          return parsed;
        }
      } catch {
        // reinitialize cleanly below
      }
    }
    const now = new Date().toISOString();
    const hash = sha256Text(currentContent);
    const data: DocumentBaselineV2 = {
      schemaVersion: 2,
      docRelPath,
      docKey,
      baselineContent: currentContent,
      baselineSha256: hash,
      updatedAt: now,
      label,
      checkpoints: [
        {
          id: `chk_${generateUlid()}`,
          sha256: hash,
          content: currentContent,
          actor: 'baseline',
          createdAt: now,
          label,
        },
      ],
    };
    writeJsonAtomic(fp, data);
    return data;
  }

  setBaseline(absFilePath: string, content: string, label = 'Locked Baseline'): DocumentBaselineV2 {
    const { docKey } = this.getDocIdentity(absFilePath);
    const lockPath = path.join(this.locksDir, `baseline_${docKey}.lock`);
    return withShortDirLock(lockPath, () => {
      const cur = this.loadOrInitBaseline(absFilePath, content, label);
      const now = new Date().toISOString();
      const hash = sha256Text(content);
      const nextCheckpoints = this.appendCheckpointRecord(cur.checkpoints, {
        id: `chk_${generateUlid()}`,
        sha256: hash,
        content,
        actor: 'baseline',
        createdAt: now,
        label,
      });
      const next: DocumentBaselineV2 = {
        ...cur,
        baselineContent: content,
        baselineSha256: hash,
        updatedAt: now,
        label,
        checkpoints: nextCheckpoints,
      };
      writeJsonAtomic(this.baselineFilePath(docKey), next);
      return next;
    });
  }

  /**
   * Append passive 32-step checkpoint ring buffer (deduplicated by trailing sha256).
   */
  recordCheckpoint(
    absFilePath: string,
    content: string,
    actor: CheckpointRecord['actor'],
    label = '',
  ): DocumentBaselineV2 {
    const { docKey } = this.getDocIdentity(absFilePath);
    const lockPath = path.join(this.locksDir, `baseline_${docKey}.lock`);
    return withShortDirLock(lockPath, () => {
      const cur = this.loadOrInitBaseline(absFilePath, content);
      const hash = sha256Text(content);
      const last = cur.checkpoints[cur.checkpoints.length - 1];
      if (last && last.sha256 === hash) return cur;
      const next: DocumentBaselineV2 = {
        ...cur,
        checkpoints: this.appendCheckpointRecord(cur.checkpoints, {
          id: `chk_${generateUlid()}`,
          sha256: hash,
          content,
          actor,
          createdAt: new Date().toISOString(),
          label: label || `${actor} checkpoint`,
        }),
      };
      writeJsonAtomic(this.baselineFilePath(docKey), next);
      return next;
    });
  }

  private appendCheckpointRecord(list: CheckpointRecord[], rec: CheckpointRecord): CheckpointRecord[] {
    const next = [...list, rec];
    if (next.length > MAX_CHECKPOINTS) {
      return next.slice(next.length - MAX_CHECKPOINTS);
    }
    return next;
  }

  // ==================== Image SHA-256 with (path, mtimeMs, size) Fast-Path Cache ====================

  private imageCachePath(): string {
    return path.join(this.localDir, 'image-cache.json');
  }

  computeImageHashFast(absImagePath: string): { sha256: string; mtimeMs: number; size: number; cacheHit: boolean } | null {
    const resolved = path.resolve(absImagePath);
    if (!fs.existsSync(resolved)) return null;
    const st = fs.statSync(resolved);
    if (!st.isFile()) return null;

    const relKey = normalizeRelPath(this.workspaceRoot, resolved).toLowerCase();
    const cachePath = this.imageCachePath();
    let cache: Record<string, ImageHashCacheEntry> = {};
    if (fs.existsSync(cachePath)) {
      try {
        cache = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as Record<string, ImageHashCacheEntry>;
      } catch {
        cache = {};
      }
    }

    const hit = cache[relKey];
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.sha256) {
      return { sha256: hit.sha256, mtimeMs: st.mtimeMs, size: st.size, cacheHit: true };
    }

    const sha256 = sha256Buffer(fs.readFileSync(resolved));
    cache[relKey] = {
      mtimeMs: st.mtimeMs,
      size: st.size,
      sha256,
      updatedAt: new Date().toISOString(),
    };
    this.ensureInitialized();
    writeJsonAtomic(cachePath, cache);
    return { sha256, mtimeMs: st.mtimeMs, size: st.size, cacheHit: false };
  }

  /**
   * Checks all figure threads for a document and flags `stale = true` whenever the figure's SHA-256 changed.
   */
  refreshFigureStaleness(
    absFilePath: string,
    resolveImageAbs: (rawSrc: string) => string | null,
  ): { totalFigures: number; staleIds: string[] } {
    const threads = this.listThreads(absFilePath);
    let totalFigures = 0;
    const staleIds: string[] = [];

    for (const thr of threads) {
      if (thr.anchor.kind !== 'figure') continue;
      totalFigures++;
      const imgAbs = resolveImageAbs(thr.anchor.src);
      if (!imgAbs) continue;
      const hashInfo = this.computeImageHashFast(imgAbs);
      if (!hashInfo) continue;

      if (!thr.anchor.imageSha256) {
        // Backfill hash on first check without marking stale
        this.updateThread(absFilePath, thr.id, (cur) => ({
          ...cur,
          anchor: cur.anchor.kind === 'figure'
            ? {
                ...cur.anchor,
                imageSha256: hashInfo.sha256,
                imageMtimeMs: hashInfo.mtimeMs,
                imageSize: hashInfo.size,
                stale: false,
              }
            : cur.anchor,
        }));
      } else {
        const isStale = thr.anchor.imageSha256 !== hashInfo.sha256;
        if (isStale) staleIds.push(thr.id);
        if (Boolean(thr.anchor.stale) !== isStale) {
          this.updateThread(absFilePath, thr.id, (cur) => ({
            ...cur,
            anchor: cur.anchor.kind === 'figure' ? { ...cur.anchor, stale: isStale } : cur.anchor,
          }));
        }
      }
    }

    return { totalFigures, staleIds };
  }

  // ==================== Annotated PNG Snapshot Storage (in gitignored `local/annotated/`) ====================

  saveAnnotatedSnapshotPng(threadId: string, base64PngDataUri: string): string | null {
    const m = base64PngDataUri.match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/);
    if (!m) return null;
    const buf = Buffer.from(m[1], 'base64');
    if (buf.length < 32 || buf.length > 8 * 1024 * 1024) return null;
    fs.mkdirSync(this.annotatedDir, { recursive: true });
    const safeId = threadId.replace(/[^A-Za-z0-9_-]/g, '_');
    const outAbs = path.join(this.annotatedDir, `${safeId}.png`);
    const tmp = `${outAbs}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, outAbs);
    return normalizeRelPath(this.workspaceRoot, outAbs);
  }

  // ==================== Legacy `.md-review/` Read-Only Compat & 1-Click Migration ====================

  static getLegacySidecarPath(absFilePath: string): string {
    const resolved = path.resolve(absFilePath);
    return path.join(path.dirname(resolved), '.md-review', `${path.basename(resolved)}.review.json`);
  }

  static readLegacyMdReviewSidecar(absFilePath: string): LegacyMdReviewSidecar | null {
    const legacyPath = MarkReviewProtocolStore.getLegacySidecarPath(absFilePath);
    if (!fs.existsSync(legacyPath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(legacyPath, 'utf8')) as LegacyMdReviewSidecar;
      if (parsed && parsed.version === 1 && Array.isArray(parsed.comments)) {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * 1-click lossless migration from legacy `.md-review/<file>.review.json` into `.markreview/` Protocol v2.
   * Preserves legacy files untouched unless `removeLegacy: true` is explicitly passed.
   */
  migrateLegacyMdReview(
    absFilePath: string,
    options?: { removeLegacy?: boolean },
  ): { migratedThreads: number; migratedBaseline: boolean; alreadyMigrated: boolean } {
    const legacy = MarkReviewProtocolStore.readLegacyMdReviewSidecar(absFilePath);
    if (!legacy) {
      return { migratedThreads: 0, migratedBaseline: false, alreadyMigrated: false };
    }
    const existingIds = new Set(this.listThreads(absFilePath).map((t) => t.id));
    let migratedThreads = 0;

    for (const c of legacy.comments) {
      if (existingIds.has(c.id)) continue;
      const anchor: ThreadAnchorV2 = c.imageAnchor?.src
        ? {
            kind: 'figure',
            src: c.imageAnchor.src,
            shape: c.imageAnchor.kind === 'point' ? 'point' : 'rect',
            x: c.imageAnchor.x,
            y: c.imageAnchor.y,
            w: c.imageAnchor.w,
            h: c.imageAnchor.h,
            naturalWidth: c.imageAnchor.naturalWidth,
            naturalHeight: c.imageAnchor.naturalHeight,
            imageMtimeMs: c.imageAnchor.imageMtimeMs,
            annotatedSnapshotRelPath: c.imageAnchor.annotatedImagePath
              ? normalizeRelPath(this.workspaceRoot, c.imageAnchor.annotatedImagePath)
              : undefined,
          }
        : {
            kind: 'text',
            quote: c.quote,
            prefix: c.prefix,
            suffix: c.suffix,
            sectionPath: c.headingContext,
            lineHint: c.lineHint,
          };

      const thr = this.createThread(absFilePath, {
        id: c.id,
        anchor,
        quote: c.quote,
        sectionPath: c.headingContext,
        lineHint: c.lineHint,
        body: c.body,
        author: c.author,
        category: c.category,
        status: c.status,
      });

      if (c.replies && c.replies.length > 0) {
        this.updateThread(absFilePath, thr.id, (cur) => ({
          ...cur,
          createdAt: c.createdAt || cur.createdAt,
          replies: c.replies.map((r) => ({
            id: r.id,
            author: r.author,
            authorRole: inferAuthorRole(r.author),
            body: r.body,
            createdAt: r.createdAt,
          })),
        }));
      }
      migratedThreads++;
    }

    let migratedBaseline = false;
    const { docKey } = this.getDocIdentity(absFilePath);
    if (!fs.existsSync(this.baselineFilePath(docKey)) && legacy.baseline?.content !== undefined) {
      this.setBaseline(absFilePath, legacy.baseline.content, legacy.baseline.label || 'Migrated v1 Baseline');
      for (const h of legacy.history || []) {
        this.recordCheckpoint(absFilePath, h.content, 'baseline', h.label || 'Migrated History');
      }
      migratedBaseline = true;
    }

    if (options?.removeLegacy) {
      try {
        fs.unlinkSync(MarkReviewProtocolStore.getLegacySidecarPath(absFilePath));
      } catch {
        // ignore
      }
    }

    return {
      migratedThreads,
      migratedBaseline,
      alreadyMigrated: migratedThreads === 0 && !migratedBaseline,
    };
  }
}
