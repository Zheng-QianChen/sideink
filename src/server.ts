import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer, type RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  getUiCapability,
  registerAppTool,
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import {
  acceptAllRevisions,
  acceptSingleRevision,
  assertMarkdownPath,
  computeRevisions,
  deleteAnnotatedImageSnapshot,
  describeImageRegion,
  extractImageSourcesFromMarkdown,
  getImageFingerprints,
  getSidecarMtimeMs,
  getSidecarPath,
  listWorkspaceMarkdownFiles,
  loadBibliography,
  loadLocalImageDataUri,
  loadOrInitSidecar,
  makeId,
  parseFrontmatter,
  readGlobalState,
  readMarkdownFile,
  recordOpenedFile,
  rejectAllRevisions,
  rejectSingleRevision,
  resolveAnnotatedImageAbsPath,
  resolveLocalImageFilePath,
  resolveLocalImages,
  sanitizeCategory,
  sanitizeImageAnchor,
  saveAnnotatedImageSnapshot,
  saveBaselineSnapshot,
  saveDocumentContent,
  saveSidecar,
  saveUiPrefs,
  setDataDir,
} from './review-store.js';
import { detectPythonDocxEnv, exportPaperToDocx, exportPaperToLatex } from './export.js';
import { LocalBrowserBridge, type BridgeToolResult } from './browser-bridge.js';
import { createDemoWorkspace } from './demo-workspace.js';
import {
  MarkReviewProtocolStore,
  computeRevisionsV3,
  detectDocumentFormat,
  extractSectionHeadingAtLine,
  sha256Text,
  type SidecarDirName,
} from '../packages/core/src/index.js';

function detectProtocolV2Store(
  absFilePath: string,
  workspaceRoot?: string,
  createForTex = false,
): MarkReviewProtocolStore | null {
  const rootsToCheck: string[] = [];
  if (workspaceRoot && fs.existsSync(workspaceRoot)) {
    rootsToCheck.push(path.resolve(workspaceRoot));
  }
  let cur = path.dirname(path.resolve(absFilePath));
  for (let depth = 0; depth < 6; depth++) {
    if (!rootsToCheck.includes(cur)) rootsToCheck.push(cur);
    if (fs.existsSync(path.join(cur, '.git'))) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const r of rootsToCheck) {
    for (const dirName of ['.markreview', '_markreview'] as SidecarDirName[]) {
      if (fs.existsSync(path.join(r, dirName, 'project.json')) || fs.existsSync(path.join(r, dirName, 'threads'))) {
        return new MarkReviewProtocolStore(r, dirName);
      }
    }
  }
  if (createForTex && detectDocumentFormat(absFilePath) === 'latex') {
    const baseRoot = workspaceRoot && fs.existsSync(workspaceRoot) ? path.resolve(workspaceRoot) : path.dirname(absFilePath);
    const store = new MarkReviewProtocolStore(baseRoot, '.markreview');
    store.ensureInitialized('latex');
    return store;
  }
  return null;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_VERSION = '0.8.0';

function printCliHelp(): void {
  console.log(`MarkReview v${SERVER_VERSION} — Word-style plain-text reviewer & Track Changes for Human <-> AI co-editing

Usage:
  markreview --demo                 Launch a zero-config interactive demo paper in your browser
  markreview <file.md>              Open a Markdown manuscript in the local standalone reviewer
  markreview --serve [file.md]      Start local standalone reviewer server (use --no-open to skip browser)
  markreview --stdio                Start MCP server over stdio (default when stdin is piped by an MCP host)

Options:
  --demo                            Generate a sample academic paper with Track Changes, comments & figure box
  --serve [file.md]                 Run local browser UI server without requiring an MCP host
  --stdio                           Force MCP stdio server mode even in an interactive terminal
  --mode <auto|mcp-app|browser>     Select MCP UI host transport mode (default: auto)
  --data-dir <path>                 Custom directory for global preferences & history state
  --no-open                         Do not auto-open browser in --serve / --demo / browser mode
  -v, --version                     Print version and exit
  -h, --help                        Show this help message

MCP Host Examples:
  Claude Code:  claude mcp add markreview -- npx -y markreview
  Codex / IDE:  command = "npx", args = ["-y", "markreview"]
`);
}

type RunMode = 'auto' | 'mcp-app' | 'browser';
let cliMode: RunMode = (process.env.MD_REVIEW_MODE as RunMode) || 'auto';
if (!['auto', 'mcp-app', 'browser'].includes(cliMode)) cliMode = 'auto';
let cliNoOpen = process.env.MD_REVIEW_NO_OPEN === '1';
let cliServeMode = false;
let cliServeFile: string | undefined;
let cliDemoMode = false;
let cliForceStdio = false;

for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (arg === '--help' || arg === '-h') {
    printCliHelp();
    process.exit(0);
  } else if (arg === '--version' || arg === '-v') {
    console.log(SERVER_VERSION);
    process.exit(0);
  } else if (arg === '--demo') {
    cliDemoMode = true;
    cliServeMode = true;
  } else if (arg === '--stdio') {
    cliForceStdio = true;
  } else if (arg === '--data-dir' && process.argv[i + 1]) {
    setDataDir(process.argv[++i]);
  } else if (arg.startsWith('--data-dir=')) {
    setDataDir(arg.slice('--data-dir='.length));
  } else if (arg === '--mode' && process.argv[i + 1]) {
    const m = process.argv[++i] as RunMode;
    if (['auto', 'mcp-app', 'browser'].includes(m)) cliMode = m;
  } else if (arg.startsWith('--mode=')) {
    const m = arg.slice('--mode='.length) as RunMode;
    if (['auto', 'mcp-app', 'browser'].includes(m)) cliMode = m;
  } else if (arg === '--no-open') {
    cliNoOpen = true;
  } else if (arg === '--serve') {
    cliServeMode = true;
    const next = process.argv[i + 1];
    if (next && !next.startsWith('-')) {
      cliServeFile = process.argv[++i];
    }
  } else if (!arg.startsWith('-') && !cliServeFile) {
    // Positional file path: `npx markreview ./paper.md` launches standalone reviewer immediately!
    cliServeMode = true;
    cliServeFile = arg;
  }
}

const APP_URI = 'ui://md-review/app.html';
const KNOWN_EMBEDDED_UI_HOSTS_RE = /antigravity|cursor|zcode|claude/i;

function readAppHtml(): string {
  const envPath = process.env.MD_REVIEW_APP_HTML;
  const candidate = envPath && fs.existsSync(envPath)
    ? envPath
    : path.resolve(__dirname, 'app.html');
  if (!fs.existsSync(candidate)) {
    return `<!doctype html><html><body><p>MarkReview UI bundle missing at ${candidate}. Run npm run build.</p></body></html>`;
  }
  return fs.readFileSync(candidate, 'utf8');
}

function resolveDefaultFileAndRoot(filePath?: string, workspaceRoot?: string): {
  filePath: string | null;
  workspaceRoot: string;
} {
  const globalState = readGlobalState();
  let resolvedFile: string | null = null;
  if (filePath && filePath.trim()) {
    const candidate = path.resolve(filePath.trim());
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      resolvedFile = candidate;
    } else if (workspaceRoot) {
      const joined = path.resolve(workspaceRoot, filePath.trim());
      if (fs.existsSync(joined) && fs.statSync(joined).isFile()) {
        resolvedFile = joined;
      }
    }
  }

  let resolvedRoot = workspaceRoot && fs.existsSync(workspaceRoot)
    ? path.resolve(workspaceRoot)
    : resolvedFile
      ? path.dirname(resolvedFile)
      : globalState.recentRoots.find((r) => fs.existsSync(r)) || process.cwd();

  if (!resolvedFile) {
    if (globalState.lastOpenedFile && fs.existsSync(globalState.lastOpenedFile)) {
      resolvedFile = globalState.lastOpenedFile;
      if (!workspaceRoot) resolvedRoot = path.dirname(resolvedFile);
    } else {
      const found = listWorkspaceMarkdownFiles(resolvedRoot, 20);
      if (found.length > 0) {
        resolvedFile = found[0].path;
      }
    }
  }

  return { filePath: resolvedFile, workspaceRoot: resolvedRoot };
}

function buildDocumentPayload(
  filePath?: string,
  workspaceRoot?: string,
  options?: { includeFiles?: boolean; includeImages?: boolean },
) {
  const includeFiles = options?.includeFiles !== false;
  const includeImages = options?.includeImages !== false;
  const resolved = resolveDefaultFileAndRoot(filePath, workspaceRoot);
  const globalState = readGlobalState();

  if (!resolved.filePath) {
    const files = includeFiles ? listWorkspaceMarkdownFiles(resolved.workspaceRoot, 120) : undefined;
    return {
      empty: true,
      filePath: null,
      fileName: null,
      workspaceRoot: resolved.workspaceRoot,
      ...(files !== undefined ? { files } : {}),
      recentFiles: globalState.recentFiles.filter((f) => fs.existsSync(f)),
      uiPrefs: globalState.uiPrefs,
    };
  }

  const { absPath, content, mtimeMs } = readMarkdownFile(resolved.filePath);
  recordOpenedFile(absPath, resolved.workspaceRoot);
  const sidecar = loadOrInitSidecar(absPath, content);
  const { frontmatter } = parseFrontmatter(content);
  const revisions = computeRevisions(sidecar.baseline.content, content);
  const bibliography = loadBibliography(absPath, frontmatter, resolved.workspaceRoot);
  const images = includeImages ? resolveLocalImages(absPath, content, resolved.workspaceRoot) : undefined;
  const imageVersions = getImageFingerprints(
    absPath,
    extractImageSourcesFromMarkdown(content),
    resolved.workspaceRoot,
  );
  const files = includeFiles ? listWorkspaceMarkdownFiles(resolved.workspaceRoot, 120) : undefined;
  const updatedGlobal = readGlobalState();
  const sidecarMtimeMs = getSidecarMtimeMs(absPath);

  return {
    empty: false,
    filePath: absPath,
    fileName: path.basename(absPath),
    workspaceRoot: resolved.workspaceRoot,
    mtimeMs,
    sidecarMtimeMs,
    content,
    baseline: sidecar.baseline,
    history: sidecar.history.map((h) => ({
      id: h.id,
      createdAt: h.createdAt,
      label: h.label,
      length: h.content.length,
    })),
    frontmatter,
    revisions,
    comments: sidecar.comments,
    bibliography,
    ...(images !== undefined ? { images } : {}),
    imageVersions,
    ...(files !== undefined ? { files } : {}),
    recentFiles: updatedGlobal.recentFiles.filter((f) => fs.existsSync(f)),
    uiPrefs: updatedGlobal.uiPrefs,
  };
}

// ==================== Shared UI RPC Handlers (Used by BOTH MCP Apps & Local Edge Bridge!) ====================

type UiHandlerFn = (args: Record<string, unknown>) => Promise<BridgeToolResult>;

const uiHandlers: Record<string, UiHandlerFn> = {
  async review_load_document(args) {
    const data = buildDocumentPayload(
      typeof args.filePath === 'string' ? args.filePath : undefined,
      typeof args.workspaceRoot === 'string' ? args.workspaceRoot : undefined,
    );
    return { content: [{ type: 'text', text: 'ok' }], structuredContent: data };
  },

  async review_save_document(args) {
    const filePath = String(args.filePath || '');
    const content = String(args.content ?? '');
    const saveRes = saveDocumentContent(filePath, content, {
      expectedMtimeMs: typeof args.expectedMtimeMs === 'number' ? args.expectedMtimeMs : undefined,
      force: Boolean(args.force),
      trackChanges: args.trackChanges !== false,
    });
    if (saveRes.conflict) {
      return {
        content: [{ type: 'text', text: 'conflict' }],
        structuredContent: {
          conflict: true,
          currentMtimeMs: saveRes.currentMtimeMs,
          sidecarMtimeMs: saveRes.sidecarMtimeMs,
        },
      };
    }
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        conflict: false,
        mtimeMs: saveRes.currentMtimeMs,
        sidecarMtimeMs: saveRes.sidecarMtimeMs,
        baseline: saveRes.baseline,
        revisions: saveRes.revisions,
        preservedPriorBaseline: saveRes.preservedPriorBaseline,
      },
    };
  },

  async review_check_mtime(args) {
    // Validate Markdown extension & block UNC BEFORE touching fs.statSync!
    const abs = assertMarkdownPath(String(args.filePath || ''));
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(abs).mtimeMs;
    } catch {
      // ignore missing file
    }
    const sidecarMtimeMs = getSidecarMtimeMs(abs);
    const workspaceRoot = typeof args.workspaceRoot === 'string' ? args.workspaceRoot : undefined;
    const rawSrcs = Array.isArray(args.imageSrcs)
      ? args.imageSrcs.filter((x): x is string => typeof x === 'string')
      : [];
    const imageFingerprints = rawSrcs.length > 0 ? getImageFingerprints(abs, rawSrcs, workspaceRoot) : {};
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { mtimeMs, sidecarMtimeMs, imageFingerprints },
    };
  },

  async review_list_files(args) {
    const rootDir = String(args.rootDir || process.cwd());
    const files = listWorkspaceMarkdownFiles(rootDir, 150);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { rootDir: path.resolve(rootDir), files },
    };
  },

  async review_add_comment(args) {
    const { absPath, content } = readMarkdownFile(String(args.filePath || ''));
    const sidecar = loadOrInitSidecar(absPath, content);
    const now = new Date().toISOString();
    const id = makeId('c');
    const cleanAnchor = sanitizeImageAnchor(args.imageAnchor);
    if (cleanAnchor && typeof args.annotatedImageDataUri === 'string' && args.annotatedImageDataUri) {
      const savedRel = saveAnnotatedImageSnapshot(absPath, id, args.annotatedImageDataUri);
      if (savedRel) cleanAnchor.annotatedImagePath = savedRel;
    }
    const comment = {
      id,
      quote: String(args.quote || '').trim(),
      prefix: typeof args.prefix === 'string' ? args.prefix : '',
      suffix: typeof args.suffix === 'string' ? args.suffix : '',
      headingContext: typeof args.headingContext === 'string' ? args.headingContext : '',
      lineHint: typeof args.lineHint === 'number' ? args.lineHint : 0,
      body: String(args.body || '').trim(),
      author: typeof args.author === 'string' && args.author.trim() ? args.author.trim() : '作者',
      category: sanitizeCategory(args.category),
      status: 'open' as const,
      createdAt: now,
      updatedAt: now,
      replies: [],
      ...(cleanAnchor ? { imageAnchor: cleanAnchor } : {}),
    };
    sidecar.comments.push(comment);
    const sidecarMtimeMs = saveSidecar(absPath, sidecar);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { comment, comments: sidecar.comments, sidecarMtimeMs },
    };
  },

  async review_update_comment(args) {
    const { absPath, content } = readMarkdownFile(String(args.filePath || ''));
    const sidecar = loadOrInitSidecar(absPath, content);
    const target = sidecar.comments.find((c) => c.id === args.commentId);
    if (!target) {
      return { isError: true, content: [{ type: 'text', text: '批注不存在或已被删除' }] };
    }
    if (typeof args.body === 'string') target.body = args.body.trim();
    if (args.status === 'open' || args.status === 'resolved') target.status = args.status;
    if (args.category !== undefined) target.category = sanitizeCategory(args.category);
    target.updatedAt = new Date().toISOString();
    const sidecarMtimeMs = saveSidecar(absPath, sidecar);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { comment: target, comments: sidecar.comments, sidecarMtimeMs },
    };
  },

  async review_delete_comment(args) {
    const { absPath, content } = readMarkdownFile(String(args.filePath || ''));
    const sidecar = loadOrInitSidecar(absPath, content);
    const removed = sidecar.comments.find((c) => c.id === args.commentId);
    if (removed?.imageAnchor?.annotatedImagePath) {
      deleteAnnotatedImageSnapshot(absPath, removed.imageAnchor.annotatedImagePath);
    }
    sidecar.comments = sidecar.comments.filter((c) => c.id !== args.commentId);
    const sidecarMtimeMs = saveSidecar(absPath, sidecar);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { comments: sidecar.comments, sidecarMtimeMs },
    };
  },

  async review_add_reply(args) {
    const { absPath, content } = readMarkdownFile(String(args.filePath || ''));
    const sidecar = loadOrInitSidecar(absPath, content);
    const target = sidecar.comments.find((c) => c.id === args.commentId);
    if (!target) {
      return { isError: true, content: [{ type: 'text', text: '批注不存在或已被删除' }] };
    }
    const now = new Date().toISOString();
    target.replies.push({
      id: makeId('rep'),
      author: typeof args.author === 'string' && args.author.trim() ? args.author.trim() : '作者',
      body: String(args.body || '').trim(),
      createdAt: now,
    });
    target.updatedAt = now;
    const sidecarMtimeMs = saveSidecar(absPath, sidecar);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { comment: target, comments: sidecar.comments, sidecarMtimeMs },
    };
  },

  async review_accept_hunk(args) {
    const filePath = String(args.filePath || '');
    const hunkId = String(args.hunkId || '');
    const workspaceRoot = typeof args.workspaceRoot === 'string' ? args.workspaceRoot : undefined;
    const res = acceptSingleRevision(filePath, hunkId);
    if (!res.accepted) {
      return {
        isError: true,
        content: [{ type: 'text', text: '该修订已失效或已被处理，请刷新文档后重试' }],
      };
    }
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: buildDocumentPayload(filePath, workspaceRoot, { includeFiles: false, includeImages: false }),
    };
  },

  async review_reject_hunk(args) {
    const filePath = String(args.filePath || '');
    const hunkId = String(args.hunkId || '');
    const workspaceRoot = typeof args.workspaceRoot === 'string' ? args.workspaceRoot : undefined;
    const res = rejectSingleRevision(filePath, hunkId);
    if (!res.rejected) {
      return {
        isError: true,
        content: [{ type: 'text', text: '该修订已失效或已被处理，请刷新文档后重试' }],
      };
    }
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: buildDocumentPayload(filePath, workspaceRoot, { includeFiles: false, includeImages: false }),
    };
  },

  async review_accept_all(args) {
    const filePath = String(args.filePath || '');
    const workspaceRoot = typeof args.workspaceRoot === 'string' ? args.workspaceRoot : undefined;
    acceptAllRevisions(filePath);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: buildDocumentPayload(filePath, workspaceRoot, { includeFiles: false, includeImages: false }),
    };
  },

  async review_reject_all(args) {
    const filePath = String(args.filePath || '');
    const workspaceRoot = typeof args.workspaceRoot === 'string' ? args.workspaceRoot : undefined;
    rejectAllRevisions(filePath);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: buildDocumentPayload(filePath, workspaceRoot, { includeFiles: false, includeImages: false }),
    };
  },

  async review_save_baseline(args) {
    const filePath = String(args.filePath || '');
    const label = typeof args.label === 'string' && args.label.trim() ? args.label.trim() : '手动锁定基线';
    const workspaceRoot = typeof args.workspaceRoot === 'string' ? args.workspaceRoot : undefined;
    saveBaselineSnapshot(filePath, label);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: buildDocumentPayload(filePath, workspaceRoot, { includeFiles: false, includeImages: false }),
    };
  },

  async review_restore_history(args) {
    const { absPath, content } = readMarkdownFile(String(args.filePath || ''));
    const workspaceRoot = typeof args.workspaceRoot === 'string' ? args.workspaceRoot : undefined;
    const sidecar = loadOrInitSidecar(absPath, content);
    const snap = sidecar.history.find((h) => h.id === args.historyId);
    if (!snap) {
      return { isError: true, content: [{ type: 'text', text: '未找到对应的历史基线快照' }] };
    }
    sidecar.baseline = {
      content: snap.content,
      updatedAt: snap.createdAt,
      label: snap.label,
    };
    saveSidecar(absPath, sidecar);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: buildDocumentPayload(absPath, workspaceRoot, { includeFiles: false, includeImages: false }),
    };
  },

  async review_load_image(args) {
    const res = loadLocalImageDataUri(
      String(args.filePath || ''),
      String(args.imageSrc || ''),
      typeof args.workspaceRoot === 'string' ? args.workspaceRoot : undefined,
    );
    return {
      content: [{ type: 'text', text: res.ok ? 'ok' : res.reason }],
      structuredContent: res as unknown as Record<string, unknown>,
    };
  },

  async review_save_prefs(args) {
    const saved = saveUiPrefs({
      ...(typeof args.zoomPercent === 'number' ? { zoomPercent: args.zoomPercent } : {}),
      ...(typeof args.fontSerif === 'boolean' ? { fontSerif: args.fontSerif } : {}),
      ...(typeof args.showLineNumbers === 'boolean' ? { showLineNumbers: args.showLineNumbers } : {}),
      ...(args.commentColorMode === 'author' || args.commentColorMode === 'category'
        ? { commentColorMode: args.commentColorMode }
        : {}),
      ...(args.reviewerColors && typeof args.reviewerColors === 'object'
        ? { reviewerColors: args.reviewerColors as Record<string, string> }
        : {}),
      ...(typeof args.currentAuthor === 'string' ? { currentAuthor: args.currentAuthor } : {}),
      ...(typeof args.aiAuthorName === 'string' ? { aiAuthorName: args.aiAuthorName } : {}),
      ...(typeof args.aiReviewerColor === 'string' ? { aiReviewerColor: args.aiReviewerColor } : {}),
      ...(args.markupTheme === 'word-red' || args.markupTheme === 'red-blue' ? { markupTheme: args.markupTheme } : {}),
      ...(args.uiTheme === 'auto' || args.uiTheme === 'light' || args.uiTheme === 'dark' ? { uiTheme: args.uiTheme } : {}),
      ...(args.language === 'auto' || args.language === 'zh-CN' || args.language === 'en' ? { language: args.language } : {}),
      ...(args.latexCommentStyle === 'percent' || args.latexCommentStyle === 'todonotes'
        ? { latexCommentStyle: args.latexCommentStyle }
        : {}),
      ...(typeof args.defaultExportComments === 'boolean' ? { defaultExportComments: args.defaultExportComments } : {}),
      ...(typeof args.defaultExportTrackChanges === 'boolean'
        ? { defaultExportTrackChanges: args.defaultExportTrackChanges }
        : {}),
    });
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { uiPrefs: saved.uiPrefs },
    };
  },

  async review_export(args) {
    const filePath = String(args.filePath || '');
    const format = args.format === 'latex' ? 'latex' : 'docx';
    const prefs = readGlobalState().uiPrefs;
    const includeComments =
      typeof args.includeComments === 'boolean' ? args.includeComments : prefs.defaultExportComments;
    const includeResolved = Boolean(args.includeResolved);
    const includeTrackChanges =
      typeof args.includeTrackChanges === 'boolean' ? args.includeTrackChanges : prefs.defaultExportTrackChanges;
    const latexCommentStyle =
      args.latexCommentStyle === 'todonotes' || args.latexCommentStyle === 'percent'
        ? args.latexCommentStyle
        : prefs.latexCommentStyle;
    const workspaceRoot = typeof args.workspaceRoot === 'string' ? args.workspaceRoot : undefined;
    const res =
      format === 'docx'
        ? await exportPaperToDocx(filePath, {
            includeComments,
            includeResolved,
            includeTrackChanges,
            workspaceRoot,
          })
        : exportPaperToLatex(filePath, {
            includeComments,
            includeResolved,
            includeTrackChanges,
            latexCommentStyle,
            workspaceRoot,
          });
    return {
      content: [{ type: 'text', text: res.details }],
      structuredContent: res as unknown as Record<string, unknown>,
    };
  },
};

async function dispatchUiTool(name: string, args: Record<string, unknown>): Promise<BridgeToolResult> {
  const fn = uiHandlers[name];
  if (!fn) {
    return { isError: true, content: [{ type: 'text', text: `Unknown MD Review UI tool: ${name}` }] };
  }
  try {
    return await fn(args);
  } catch (err) {
    return {
      isError: true,
      content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
    };
  }
}

const browserBridge = new LocalBrowserBridge(readAppHtml, dispatchUiTool);

process.on('exit', () => browserBridge.close());
process.on('SIGINT', () => {
  browserBridge.close();
  process.exit(0);
});
process.on('SIGTERM', () => {
  browserBridge.close();
  process.exit(0);
});

// ==================== MCP Server Setup (Multi-Host: Antigravity / Cursor / ZCode / DSH / Codex) ====================

const server = new McpServer({
  name: 'markreview',
  version: SERVER_VERSION,
});

async function buildFirstRunOnboardingHint(): Promise<{
  needsOnboarding: boolean;
  hintText: string;
  pythonDocxAvailable?: boolean;
}> {
  const gs = readGlobalState();
  if (gs.onboarding.completed) {
    return { needsOnboarding: false, hintText: '' };
  }
  const pyEnv = await detectPythonDocxEnv();
  const pyLine = pyEnv.available
    ? `Word export environment detected: ${pyEnv.command}.`
    : `Word (.docx) export dependency missing — suggest installing via \`${pyEnv.installHint}\` if the user needs Word export.`;
  const hintText = [
    '',
    '[MarkReview First-Run Onboarding]',
    'This is the user\'s first time using MarkReview. Proactively ask 4 concise setup questions once (prefer multiple-choice if supported), then save via `configure_md_review(..., markOnboarded: true)`:',
    '1. UI language: Chinese (`zh-CN`), English (`en`), or Auto (`auto`).',
    '2. Reading & Track Changes style: Word Classic Red (`word-red`) vs Red-Delete/Blue-Insert (`red-blue`), Serif vs Sans-Serif, Light/Dark/Auto theme.',
    '3. Export annotation defaults: Word (`.docx`) include native comments & optional Track Changes? LaTeX (`.tex`) inline `% [MD-REVIEW]` comments (`percent`) vs visible PDF `\\todo{}` notes (`todonotes`)?',
    '4. AI revision habit: after editing from comments, keep comments `open` for human review (`aiResolveAfterEdit: false`, recommended) or auto-`resolve`?',
    pyLine,
  ].join('\n');
  return { needsOnboarding: true, hintText, pythonDocxAvailable: pyEnv.available };
}

let useEmbeddedUi = cliMode !== 'browser';
const appOnlyToolHandles: RegisteredTool[] = [];

const STRICT_UI_META = {
  ui: {
    prefersBorder: false,
    csp: {
      connectDomains: [],
      resourceDomains: [],
    },
  },
};

registerAppResource(
  server,
  'MarkReview App',
  APP_URI,
  {
    description:
      'Word-style academic Markdown live reviewer with Obsidian Live Preview, Track Changes, margin comments, and offline KaTeX.',
    mimeType: RESOURCE_MIME_TYPE,
    _meta: STRICT_UI_META,
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: RESOURCE_MIME_TYPE,
        text: readAppHtml(),
        _meta: STRICT_UI_META,
      },
    ],
  }),
);

// Main Entrypoint Tool (works on MCP Apps hosts AND auto-opens local Edge reviewer on CLI/non-UI hosts!)
registerAppTool(
  server,
  'open_md_review',
  {
    title: 'MarkReview',
    description:
      'Open or refresh a Markdown paper in MarkReview (renders in the host UI pane on Antigravity/Cursor/ZCode/DSH-Apps, or opens a local browser reviewer on Codex/CLI hosts). All arguments are optional.',
    inputSchema: {
      filePath: z.string().optional().describe('Absolute path to the .md file to open in MarkReview'),
      workspaceRoot: z.string().optional().describe('Workspace root directory for listing sibling .md files'),
      viewMode: z.enum(['all', 'final', 'original']).optional().describe('Initial Track Changes view mode'),
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'MarkReview' },
          { type: 'global', title: 'MarkReview' },
        ],
      },
    },
  },
  async (args) => {
    const resolved = resolveDefaultFileAndRoot(args.filePath, args.workspaceRoot);
    const viewMode = args.viewMode || 'all';

    let fileName: string | null = null;
    let mtimeMs = 0;
    let openComments = 0;
    let totalComments = 0;
    let pendingChanges = 0;

    if (resolved.filePath) {
      const { absPath, content, mtimeMs: m } = readMarkdownFile(resolved.filePath);
      fileName = path.basename(absPath);
      mtimeMs = m;
      recordOpenedFile(absPath, resolved.workspaceRoot);
      const sidecar = loadOrInitSidecar(absPath, content);
      const revisions = computeRevisions(sidecar.baseline.content, content);
      openComments = sidecar.comments.filter((c) => c.status === 'open').length;
      totalComments = sidecar.comments.length;
      pendingChanges = revisions.length;
    }

    const onboarding = await buildFirstRunOnboardingHint();

    if (!useEmbeddedUi) {
      const bridgeRes = await browserBridge.openOrNotify(
        {
          filePath: resolved.filePath,
          workspaceRoot: resolved.workspaceRoot,
          viewMode,
        },
        { autoOpenBrowser: !cliNoOpen },
      );

      const actionDesc = bridgeRes.reusedExistingTab
        ? 'Refreshed open MarkReview browser tab'
        : bridgeRes.openedBrowser
          ? 'Opened MarkReview in local browser'
          : 'Started local MarkReview browser server';

      const fileDesc = fileName
        ? `"${fileName}" (${openComments} open comments, ${pendingChanges} pending Track Changes hunks)`
        : `workspace ${resolved.workspaceRoot}`;

      return {
        content: [
          {
            type: 'text',
            text: `${actionDesc} for ${fileDesc}.\nLocal URL: ${bridgeRes.url}${onboarding.hintText}`,
          },
        ],
        structuredContent: {
          filePath: resolved.filePath,
          fileName,
          workspaceRoot: resolved.workspaceRoot,
          mtimeMs,
          openCommentsCount: openComments,
          totalCommentsCount: totalComments,
          pendingChangesCount: pendingChanges,
          viewMode,
          transport: 'local-browser',
          localUrl: bridgeRes.url,
          reusedExistingTab: bridgeRes.reusedExistingTab,
          needsOnboarding: onboarding.needsOnboarding,
          ...(onboarding.pythonDocxAvailable !== undefined
            ? { pythonDocxAvailable: onboarding.pythonDocxAvailable }
            : {}),
        },
      };
    }

    if (!resolved.filePath) {
      return {
        content: [
          {
            type: 'text',
            text: `Opened MarkReview (workspace: ${resolved.workspaceRoot}). No Markdown file specified yet.${onboarding.hintText}`,
          },
        ],
        structuredContent: {
          filePath: null,
          workspaceRoot: resolved.workspaceRoot,
          viewMode,
          needsOnboarding: onboarding.needsOnboarding,
          ...(onboarding.pythonDocxAvailable !== undefined
            ? { pythonDocxAvailable: onboarding.pythonDocxAvailable }
            : {}),
        },
      };
    }

    return {
      content: [
        {
          type: 'text',
          text: `Opened "${fileName}" in MarkReview (${openComments} open comments, ${pendingChanges} pending Track Changes hunks).${onboarding.hintText}`,
        },
      ],
      structuredContent: {
        filePath: resolved.filePath,
        fileName,
        workspaceRoot: resolved.workspaceRoot,
        mtimeMs,
        openCommentsCount: openComments,
        totalCommentsCount: totalComments,
        pendingChangesCount: pendingChanges,
        viewMode,
        needsOnboarding: onboarding.needsOnboarding,
        ...(onboarding.pythonDocxAvailable !== undefined
          ? { pythonDocxAvailable: onboarding.pythonDocxAvailable }
          : {}),
      },
    };
  },
);

// Model Tools (always exposed on all 5 hosts!)
server.registerTool(
  'get_review_comments',
  {
    title: 'Get MD Review Comments',
    description:
      'Read sidecar review comments and pending Track Changes summary for a Markdown file without modifying the source .md file.',
    inputSchema: {
      filePath: z.string().describe('Absolute path to the Markdown file'),
      status: z.enum(['open', 'resolved', 'all']).optional().describe('Filter comments by status (default: open)'),
      limit: z.number().optional().describe('Max comments to return (default: 50)'),
    },
  },
  async ({ filePath, status = 'open', limit = 50 }) => {
    const { absPath, content } = readMarkdownFile(filePath);
    const v2Store = detectProtocolV2Store(absPath, undefined, true);
    if (v2Store) {
      const format = detectDocumentFormat(absPath);
      const bl = v2Store.loadOrInitBaseline(absPath, content);
      const revisions = computeRevisionsV3(bl.baselineContent, content, { format, softWrap: format === 'latex' });
      const allThreads = v2Store.listThreads(absPath);
      const filteredAll = allThreads.filter((c) => status === 'all' || c.status === status);
      const capped = filteredAll.slice(0, Math.max(1, Math.min(limit, 100)));
      const pendingProposals = v2Store.listProposals(absPath, 'pending');
      const lines: string[] = [
        `File: ${absPath}`,
        `Protocol: .markreview/ v2 (${v2Store.storeRoot})`,
        `Pending Track Changes: ${revisions.length} hunk(s) since baseline "${bl.label}" (${bl.updatedAt})`,
        `Pending Edit Proposals: ${pendingProposals.length}`,
        `Comments (${status}): showing ${capped.length} of ${filteredAll.length} (${allThreads.length} total)`,
        '',
      ];
      for (const c of capped) {
        lines.push(`- [${c.id}] (${c.category} | ${c.status}) @ ${c.sectionPath || 'body'} (line ${c.lineHint || '?'})`);
        if (c.anchor.kind === 'figure') {
          const a = c.anchor;
          const pct =
            a.shape === 'point'
              ? `point(${(a.x * 100).toFixed(1)}%, ${(a.y * 100).toFixed(1)}%)`
              : `rect(x=${(a.x * 100).toFixed(1)}%, y=${(a.y * 100).toFixed(1)}%, w=${(a.w * 100).toFixed(1)}%, h=${(a.h * 100).toFixed(1)}%)`;
          lines.push(`  Figure anchor: "${a.src}" | ${pct}${a.stale ? ' [STALE: figure updated on disk]' : ''}`);
          if (a.annotatedSnapshotRelPath) {
            const snapAbs = path.resolve(v2Store.workspaceRoot, a.annotatedSnapshotRelPath);
            if (fs.existsSync(snapAbs)) lines.push(`  Annotated snapshot: ${snapAbs}`);
          }
        } else {
          lines.push(`  Quote: "${c.quote.slice(0, 200)}"`);
        }
        lines.push(`  ${c.author}: ${c.body.slice(0, 600)}`);
        for (const r of c.replies) {
          lines.push(`    -> ${r.author}: ${r.body.slice(0, 400)}`);
        }
      }
      return {
        content: [{ type: 'text', text: lines.join('\n') }],
        structuredContent: {
          filePath: absPath,
          protocolVersion: 2,
          pendingChangesCount: revisions.length,
          pendingProposalsCount: pendingProposals.length,
          totalMatched: filteredAll.length,
          returnedCount: capped.length,
        },
      };
    }

    const sidecar = loadOrInitSidecar(absPath, content);
    const revisions = computeRevisions(sidecar.baseline.content, content);
    const filteredAll = sidecar.comments.filter((c) => status === 'all' || c.status === status);
    const capped = filteredAll.slice(0, Math.max(1, Math.min(limit, 100)));

    const lines: string[] = [
      `File: ${absPath}`,
      `Sidecar: ${getSidecarPath(absPath)}`,
      `Pending Track Changes: ${revisions.length} hunk(s) since baseline "${sidecar.baseline.label}" (${sidecar.baseline.updatedAt})`,
      `Comments (${status}): showing ${capped.length} of ${filteredAll.length} (${sidecar.comments.length} total)`,
      '',
    ];

    for (const c of capped) {
      lines.push(`- [${c.id}] (${c.category} | ${c.status}) @ ${c.headingContext || '正文'} (约第 ${c.lineHint || '?'} 行)`);
      if (c.imageAnchor) {
        const a = c.imageAnchor;
        const resolvedImg = resolveLocalImageFilePath(absPath, a.src);
        const regionZh = describeImageRegion(a, 'zh-CN');
        const regionEn = describeImageRegion(a, 'en');
        const pct =
          a.kind === 'point'
            ? `point(${(a.x * 100).toFixed(1)}%, ${(a.y * 100).toFixed(1)}%)`
            : `rect(x=${(a.x * 100).toFixed(1)}%, y=${(a.y * 100).toFixed(1)}%, w=${(a.w * 100).toFixed(1)}%, h=${(a.h * 100).toFixed(1)}%)`;
        const pxStr =
          a.naturalWidth && a.naturalHeight
            ? a.kind === 'point'
              ? ` | px(${Math.round(a.x * a.naturalWidth)}, ${Math.round(a.y * a.naturalHeight)}) of ${a.naturalWidth}x${a.naturalHeight}`
              : ` | px[${Math.round(a.x * a.naturalWidth)}, ${Math.round(a.y * a.naturalHeight)}, ${Math.round((a.x + a.w) * a.naturalWidth)}, ${Math.round((a.y + a.h) * a.naturalHeight)}] of ${a.naturalWidth}x${a.naturalHeight}`
            : '';
        lines.push(`  图片锚点: "${a.src}"${resolvedImg.foundPath ? ` (${resolvedImg.foundPath})` : ''} — ${regionZh} (${regionEn}) | ${pct}${pxStr}`);
        const snapAbs = resolveAnnotatedImageAbsPath(absPath, a.annotatedImagePath);
        if (snapAbs && fs.existsSync(snapAbs)) {
          lines.push(`  标注红框快照 (请用 read_file 查看精确框选位置): ${snapAbs}`);
        }
      } else {
        lines.push(`  锚点原文: "${c.quote.slice(0, 200)}"`);
      }
      lines.push(`  ${c.author}: ${c.body.slice(0, 600)}`);
      for (const r of c.replies.slice(-5)) {
        lines.push(`    ↳ ${r.author}: ${r.body.slice(0, 400)}`);
      }
    }

    const onboarding = await buildFirstRunOnboardingHint();
    return {
      content: [{ type: 'text', text: lines.join('\n') + onboarding.hintText }],
      structuredContent: {
        filePath: absPath,
        pendingChangesCount: revisions.length,
        totalMatched: filteredAll.length,
        returnedCount: capped.length,
        needsOnboarding: onboarding.needsOnboarding,
      },
    };
  },
);

server.registerTool(
  'save_review_baseline',
  {
    title: 'Save Track Changes Baseline',
    description:
      'Save the current state of a Markdown file as its Track Changes baseline before making AI revisions so red deletions and underline insertions render cleanly in MD Review.',
    inputSchema: {
      filePath: z.string().describe('Absolute path to the Markdown file'),
      label: z.string().optional().describe('Human-readable label for this baseline snapshot'),
    },
  },
  async ({ filePath, label }) => {
    const { absPath, content } = readMarkdownFile(filePath);
    const v2Store = detectProtocolV2Store(absPath, undefined, true);
    if (v2Store) {
      const bl = v2Store.setBaseline(absPath, content, label || 'Baseline before AI revision');
      return {
        content: [
          {
            type: 'text',
            text: `Saved Protocol v2 Track Changes baseline for "${path.basename(absPath)}" (${bl.label} at ${bl.updatedAt}).`,
          },
        ],
      };
    }
    const sidecar = saveBaselineSnapshot(filePath, label || 'AI 修改前基线');
    return {
      content: [
        {
          type: 'text',
          text: `Saved Track Changes baseline for "${path.basename(sidecar.filePath)}" (${sidecar.baseline.label} at ${sidecar.baseline.updatedAt}).`,
        },
      ],
    };
  },
);

function resolveDefaultAiAuthor(): string {
  const prefs = readGlobalState().uiPrefs;
  if (prefs.aiAuthorName && prefs.aiAuthorName.trim()) {
    return prefs.aiAuthorName.trim();
  }
  return prefs.language === 'en' ? 'AI Commenter' : 'AI 审稿人';
}

function locateQuoteContextInMarkdown(
  content: string,
  quote: string,
  lineHint?: number,
): { prefix: string; suffix: string; headingContext: string; lineHint: number } {
  const q = quote.trim();
  let matchIdx = -1;
  let matchLen = q.length;

  if (q) {
    const hits: number[] = [];
    let from = 0;
    while (from < content.length) {
      const idx = content.indexOf(q, from);
      if (idx === -1) break;
      hits.push(idx);
      from = idx + 1;
    }
    if (hits.length === 1) {
      matchIdx = hits[0];
    } else if (hits.length > 1) {
      if (lineHint && lineHint > 0) {
        let best = hits[0];
        let bestDist = Infinity;
        for (const h of hits) {
          const ln = content.slice(0, h).split('\n').length;
          const dist = Math.abs(ln - lineHint);
          if (dist < bestDist) {
            bestDist = dist;
            best = h;
          }
        }
        matchIdx = best;
      } else {
        matchIdx = hits[0];
      }
    }
  }

  if (matchIdx === -1) {
    return {
      prefix: '',
      suffix: '',
      headingContext: '',
      lineHint: lineHint && lineHint > 0 ? lineHint : 1,
    };
  }

  const prefix = content.slice(Math.max(0, matchIdx - 36), matchIdx);
  const suffix = content.slice(matchIdx + matchLen, Math.min(content.length, matchIdx + matchLen + 36));
  const beforeLines = content.slice(0, matchIdx).split('\n');
  const computedLine = beforeLines.length;
  let headingContext = '';
  for (let i = beforeLines.length - 1; i >= 0; i--) {
    const hm = beforeLines[i].match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*$/);
    if (hm) {
      headingContext = hm[1].replace(/[*_`]/g, '').trim();
      break;
    }
  }
  return { prefix, suffix, headingContext, lineHint: computedLine };
}

server.registerTool(
  'add_review_comment',
  {
    title: 'Add AI Review Comment',
    description:
      'Add a clean sidecar review comment anchored to a text quote OR a figure region (via optional imageAnchor) in the Markdown file under the dedicated AI Commenter role (without modifying the source .md file). Automatically computes prefix/suffix/heading/line context.',
    inputSchema: {
      filePath: z.string().describe('Absolute path to the Markdown file'),
      quote: z.string().optional().describe('Exact text excerpt in the Markdown file to anchor this comment on (optional when imageAnchor is provided)'),
      body: z.string().describe('Review comment text explaining the issue, suggestion, or praise'),
      category: z
        .enum(['revision', 'question', 'citation', 'polish', 'praise'])
        .optional()
        .describe('Comment category (default: revision)'),
      author: z
        .string()
        .optional()
        .describe('Reviewer name (defaults to the dedicated AI role, e.g. "AI 审稿人" / "AI Commenter")'),
      prefix: z.string().optional().describe('Optional preceding text context (auto-detected if omitted)'),
      suffix: z.string().optional().describe('Optional following text context (auto-detected if omitted)'),
      headingContext: z.string().optional().describe('Optional section heading (auto-detected if omitted)'),
      lineHint: z.number().optional().describe('Optional 1-based line hint to disambiguate repeated quotes'),
      imageAnchor: z
        .object({
          src: z.string().describe('Image src string as referenced in Markdown (e.g. "figures/fig1.png")'),
          kind: z.enum(['rect', 'point']).optional().describe('Annotation shape: rect (default) or point'),
          x: z.number().min(0).max(1).describe('Normalized left/center X in 0..1'),
          y: z.number().min(0).max(1).describe('Normalized top/center Y in 0..1'),
          w: z.number().min(0).max(1).optional().describe('Normalized width in 0..1 (for rect)'),
          h: z.number().min(0).max(1).optional().describe('Normalized height in 0..1 (for rect)'),
        })
        .optional()
        .describe('Optional figure region anchor to attach this comment directly onto a Markdown image'),
    },
  },
  async ({ filePath, quote, body, category = 'revision', author, prefix, suffix, headingContext, lineHint, imageAnchor }) => {
    const { absPath, content } = readMarkdownFile(filePath);
    const v2Store = detectProtocolV2Store(absPath, undefined, true);
    if (v2Store) {
      const cleanAnchor = sanitizeImageAnchor(imageAnchor);
      const searchNeedle = (quote || '').trim() || (cleanAnchor ? cleanAnchor.src : '');
      const autoCtx = locateQuoteContextInMarkdown(content, searchNeedle, lineHint);
      const resolvedAuthor = (author || '').trim() || resolveDefaultAiAuthor();
      const format = detectDocumentFormat(absPath);
      const finalLine = typeof lineHint === 'number' && lineHint > 0 ? lineHint : autoCtx.lineHint;
      const finalSection =
        typeof headingContext === 'string' && headingContext
          ? headingContext
          : autoCtx.headingContext || extractSectionHeadingAtLine(content, finalLine, format);
      const thr = v2Store.createThread(absPath, {
        anchor: cleanAnchor
          ? {
              kind: 'figure',
              src: cleanAnchor.src,
              shape: cleanAnchor.kind,
              x: cleanAnchor.x,
              y: cleanAnchor.y,
              w: cleanAnchor.w,
              h: cleanAnchor.h,
            }
          : {
              kind: 'text',
              quote: (quote || '').trim(),
              prefix: typeof prefix === 'string' && prefix ? prefix : autoCtx.prefix,
              suffix: typeof suffix === 'string' && suffix ? suffix : autoCtx.suffix,
              sectionPath: finalSection,
              lineHint: finalLine,
            },
        quote: (quote || '').trim() || (cleanAnchor ? `[Fig] ${path.basename(cleanAnchor.src)}` : ''),
        sectionPath: finalSection,
        lineHint: finalLine,
        body: body.trim(),
        author: resolvedAuthor,
        category: sanitizeCategory(category),
      });
      return {
        content: [
          {
            type: 'text',
            text: `Added Protocol v2 review thread [${thr.id}] as "${resolvedAuthor}" at ${thr.sectionPath || 'body'} (line ${thr.lineHint}).`,
          },
        ],
        structuredContent: {
          filePath: absPath,
          protocolVersion: 2,
          commentId: thr.id,
          author: resolvedAuthor,
          lineHint: thr.lineHint,
          headingContext: thr.sectionPath,
          totalCommentsCount: v2Store.listThreads(absPath).length,
        },
      };
    }

    const sidecar = loadOrInitSidecar(absPath, content);
    const cleanAnchor = sanitizeImageAnchor(imageAnchor);
    const searchNeedle = (quote || '').trim() || (cleanAnchor ? cleanAnchor.src : '');
    const autoCtx = locateQuoteContextInMarkdown(content, searchNeedle, lineHint);
    const resolvedAuthor = (author || '').trim() || resolveDefaultAiAuthor();
    const now = new Date().toISOString();
    const fallbackQuote = cleanAnchor
      ? `[图] ${path.basename(cleanAnchor.src)} · ${describeImageRegion(cleanAnchor, 'zh-CN')}`
      : '';
    const comment = {
      id: makeId('cmt'),
      quote: (quote || '').trim() || fallbackQuote,
      prefix: typeof prefix === 'string' && prefix ? prefix : autoCtx.prefix,
      suffix: typeof suffix === 'string' && suffix ? suffix : autoCtx.suffix,
      headingContext: typeof headingContext === 'string' && headingContext ? headingContext : autoCtx.headingContext,
      lineHint: typeof lineHint === 'number' && lineHint > 0 ? lineHint : autoCtx.lineHint,
      body: body.trim(),
      author: resolvedAuthor,
      category: sanitizeCategory(category),
      status: 'open' as const,
      createdAt: now,
      updatedAt: now,
      replies: [],
      ...(cleanAnchor ? { imageAnchor: cleanAnchor } : {}),
    };
    sidecar.comments.push(comment);
    saveSidecar(absPath, sidecar);
    return {
      content: [
        {
          type: 'text',
          text: `Added review comment [${comment.id}] as "${resolvedAuthor}" at ${comment.headingContext || 'body'} (line ${comment.lineHint})${cleanAnchor ? ` [figure: ${cleanAnchor.src}]` : ''}.`,
        },
      ],
      structuredContent: {
        filePath: absPath,
        commentId: comment.id,
        author: resolvedAuthor,
        lineHint: comment.lineHint,
        headingContext: comment.headingContext,
        totalCommentsCount: sidecar.comments.length,
        ...(cleanAnchor ? { imageAnchor: cleanAnchor } : {}),
      },
    };
  },
);

server.registerTool(
  'reply_review_comment',
  {
    title: 'Reply to Review Comment',
    description:
      'Add an AI reply to an existing review comment thread in the sidecar file, optionally marking the comment resolved.',
    inputSchema: {
      filePath: z.string().describe('Absolute path to the Markdown file'),
      commentId: z.string().describe('ID of the comment to reply to'),
      body: z.string().describe('Reply text explaining the revision or answering the question'),
      author: z
        .string()
        .optional()
        .describe('Author name (defaults to the dedicated AI role, e.g. "AI 审稿人" / "AI Commenter")'),
      resolve: z.boolean().optional().describe('Whether to mark the comment resolved (default: false)'),
    },
  },
  async ({ filePath, commentId, body, author, resolve = false }) => {
    const { absPath, content } = readMarkdownFile(filePath);
    const v2Store = detectProtocolV2Store(absPath, undefined, true);
    if (v2Store) {
      const existing = v2Store.getThread(absPath, commentId);
      if (!existing) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Thread ID not found in .markreview/: ${commentId}` }],
        };
      }
      const resolvedAuthor = (author || '').trim() || resolveDefaultAiAuthor();
      v2Store.replyToThread(absPath, commentId, { author: resolvedAuthor, body: body.trim(), resolve });
      return {
        content: [
          {
            type: 'text',
            text: `Replied to Protocol v2 thread ${commentId} as "${resolvedAuthor}"${resolve ? ' and marked resolved' : ''}.`,
          },
        ],
      };
    }

    const sidecar = loadOrInitSidecar(absPath, content);
    const target = sidecar.comments.find((c) => c.id === commentId);
    if (!target) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Comment ID not found: ${commentId}` }],
      };
    }
    const resolvedAuthor = (author || '').trim() || resolveDefaultAiAuthor();
    const now = new Date().toISOString();
    target.replies.push({ id: makeId('rep'), author: resolvedAuthor, body: body.trim(), createdAt: now });
    if (resolve) target.status = 'resolved';
    target.updatedAt = now;
    saveSidecar(absPath, sidecar);
    return {
      content: [
        {
          type: 'text',
          text: `Replied to comment ${commentId} as "${resolvedAuthor}"${resolve ? ' and marked resolved' : ''}.`,
        },
      ],
    };
  },
);

server.registerTool(
  'propose_edit',
  {
    title: 'Propose Non-Destructive Edit (Option C)',
    description:
      'Optional non-destructive edit proposal for Markdown or LaTeX manuscripts: stores a structured proposed change in .markreview/proposals/ without modifying the source file until the author accepts it in VS Code, Obsidian, or MarkReview.',
    inputSchema: {
      filePath: z.string().describe('Absolute path to the .md or .tex manuscript file'),
      oldText: z.string().describe('Exact original text excerpt to replace (can be empty for pure insertion)'),
      newText: z.string().describe('Proposed replacement text'),
      rationale: z.string().describe('Concise explanation of why this edit improves the manuscript'),
      lineHint: z.number().optional().describe('Optional 1-based line number'),
      author: z.string().optional().describe('Author name (defaults to AI Commenter)'),
      workspaceRoot: z.string().optional().describe('Optional workspace root containing .markreview/'),
    },
  },
  async ({ filePath, oldText, newText, rationale, lineHint, author, workspaceRoot }) => {
    const { absPath, content } = readMarkdownFile(filePath);
    const resolvedRoot = workspaceRoot && fs.existsSync(workspaceRoot) ? path.resolve(workspaceRoot) : path.dirname(absPath);
    const store = detectProtocolV2Store(absPath, resolvedRoot, false) || new MarkReviewProtocolStore(resolvedRoot, '.markreview');
    store.ensureInitialized(detectDocumentFormat(absPath));
    const resolvedAuthor = (author || '').trim() || resolveDefaultAiAuthor();
    const autoLoc = oldText ? locateQuoteContextInMarkdown(content, oldText, lineHint) : { lineHint: lineHint || 1 };
    const proposal = store.createProposal(absPath, {
      baseSha256: sha256Text(content),
      oldText,
      newText,
      lineHint: typeof lineHint === 'number' && lineHint > 0 ? lineHint : autoLoc.lineHint,
      rationale,
      author: resolvedAuthor,
    });
    return {
      content: [
        {
          type: 'text',
          text: `Created non-destructive edit proposal [${proposal.id}] for "${path.basename(absPath)}" at line ${proposal.lineHint} (source file untouched).`,
        },
      ],
      structuredContent: {
        filePath: absPath,
        proposalId: proposal.id,
        lineHint: proposal.lineHint,
        status: proposal.status,
      },
    };
  },
);

server.registerTool(
  'configure_md_review',
  {
    title: 'Configure MarkReview Preferences & Onboarding',
    description:
      'Inspect or update persistent MarkReview user preferences (UI language, appearance theme, Track Changes color, serif font, export comment/Track Changes defaults, LaTeX annotation style, AI resolve habit), check python-docx availability, and mark first-run onboarding complete.',
    inputSchema: {
      language: z.enum(['auto', 'zh-CN', 'en']).optional().describe('UI language preference'),
      uiTheme: z.enum(['auto', 'light', 'dark']).optional().describe('UI light/dark appearance preference'),
      markupTheme: z.enum(['word-red', 'red-blue']).optional().describe('Track Changes color theme'),
      fontSerif: z.boolean().optional().describe('Use academic serif font'),
      showLineNumbers: z.boolean().optional().describe('Show subtle line numbers in the left paper margin'),
      commentColorMode: z.enum(['author', 'category']).optional().describe('Color comments by reviewer (Word-style) or by category'),
      reviewerColors: z.record(z.string(), z.string()).optional().describe('Custom color key per reviewer name'),
      currentAuthor: z.string().optional().describe('Default reviewer name for human comments and replies'),
      aiAuthorName: z.string().optional().describe('Dedicated AI role display name (default: "AI 审稿人" / "AI Commenter")'),
      aiReviewerColor: z
        .enum(['blue', 'amber', 'purple', 'emerald', 'rose', 'orange', 'teal', 'indigo'])
        .optional()
        .describe('Dedicated signature color for the AI reviewer role (default: teal)'),
      zoomPercent: z.number().min(60).max(200).optional().describe('Default page zoom (60-200)'),
      workflowFocus: z.enum(['academic', 'specs', 'general']).optional().describe('Primary writing workflow'),
      defaultExportComments: z.boolean().optional().describe('Include comments by default on export'),
      defaultExportTrackChanges: z.boolean().optional().describe('Include Track Changes by default on export'),
      latexCommentStyle: z.enum(['percent', 'todonotes']).optional().describe('LaTeX inline comment style (% vs \\todo)'),
      aiResolveAfterEdit: z.boolean().optional().describe('Whether AI should auto-resolve comments after editing'),
      markOnboarded: z.boolean().optional().describe('Mark first-run onboarding as completed'),
      checkEnvironment: z.boolean().optional().describe('Also probe local Python / python-docx availability'),
    },
  },
  async (args) => {
    const saved = saveUiPrefs(
      {
        ...(args.language !== undefined ? { language: args.language } : {}),
        ...(args.uiTheme !== undefined ? { uiTheme: args.uiTheme } : {}),
        ...(args.markupTheme !== undefined ? { markupTheme: args.markupTheme } : {}),
        ...(args.fontSerif !== undefined ? { fontSerif: args.fontSerif } : {}),
        ...(args.showLineNumbers !== undefined ? { showLineNumbers: args.showLineNumbers } : {}),
        ...(args.commentColorMode !== undefined ? { commentColorMode: args.commentColorMode } : {}),
        ...(args.reviewerColors !== undefined ? { reviewerColors: args.reviewerColors } : {}),
        ...(args.currentAuthor !== undefined ? { currentAuthor: args.currentAuthor } : {}),
        ...(args.aiAuthorName !== undefined ? { aiAuthorName: args.aiAuthorName } : {}),
        ...(args.aiReviewerColor !== undefined ? { aiReviewerColor: args.aiReviewerColor } : {}),
        ...(args.zoomPercent !== undefined ? { zoomPercent: args.zoomPercent } : {}),
        ...(args.workflowFocus !== undefined ? { workflowFocus: args.workflowFocus } : {}),
        ...(args.defaultExportComments !== undefined ? { defaultExportComments: args.defaultExportComments } : {}),
        ...(args.defaultExportTrackChanges !== undefined
          ? { defaultExportTrackChanges: args.defaultExportTrackChanges }
          : {}),
        ...(args.latexCommentStyle !== undefined ? { latexCommentStyle: args.latexCommentStyle } : {}),
        ...(args.aiResolveAfterEdit !== undefined ? { aiResolveAfterEdit: args.aiResolveAfterEdit } : {}),
      },
      { markOnboarded: Boolean(args.markOnboarded) },
    );

    const pyEnv = args.checkEnvironment !== false ? await detectPythonDocxEnv(Boolean(args.checkEnvironment)) : null;
    const summary = [
      `MarkReview preferences updated (onboarded: ${saved.onboarding.completed}).`,
      `- language: ${saved.uiPrefs.language}, appearance: ${saved.uiPrefs.uiTheme}, markup: ${saved.uiPrefs.markupTheme}, serif: ${saved.uiPrefs.fontSerif}, lineNumbers: ${saved.uiPrefs.showLineNumbers}, zoom: ${saved.uiPrefs.zoomPercent}%`,
      `- export defaults: comments=${saved.uiPrefs.defaultExportComments}, trackChanges=${saved.uiPrefs.defaultExportTrackChanges}, latexStyle=${saved.uiPrefs.latexCommentStyle}`,
      `- aiResolveAfterEdit: ${saved.uiPrefs.aiResolveAfterEdit}`,
      ...(pyEnv
        ? [
            pyEnv.available
              ? `- python-docx: ready (${pyEnv.command})`
              : `- python-docx: missing (install with \`${pyEnv.installHint}\`)`,
          ]
        : []),
    ].join('\n');

    return {
      content: [{ type: 'text', text: summary }],
      structuredContent: {
        uiPrefs: saved.uiPrefs,
        onboarding: saved.onboarding,
        ...(pyEnv ? { pythonDocx: pyEnv } : {}),
      },
    };
  },
);

server.registerTool(
  'export_reviewed_paper',
  {
    title: 'Export Reviewed Paper',
    description:
      'Export a Markdown academic paper to Microsoft Word (.docx, with native Word comments & optional native Track Changes) or LaTeX (.tex, with inline anchored % or \\todo annotations & optional Track Changes).',
    inputSchema: {
      filePath: z.string().describe('Absolute path to the Markdown file'),
      format: z.enum(['docx', 'latex']).describe('Target export format'),
      outputPath: z.string().optional().describe('Optional custom output path inside the paper directory/workspace'),
      includeComments: z.boolean().optional().describe('Include review comments in export (defaults to user preference, true)'),
      includeResolved: z.boolean().optional().describe('Include resolved comments too (default: false)'),
      includeTrackChanges: z.boolean().optional().describe('Include Track Changes vs baseline in exported .docx (native Word revisions) or .tex'),
      latexCommentStyle: z.enum(['percent', 'todonotes']).optional().describe('LaTeX inline annotation format: percent (% [MD-REVIEW]) or todonotes (\\todo[inline])'),
      workspaceRoot: z.string().optional().describe('Workspace root directory for resolving figures'),
    },
  },
  async ({
    filePath,
    format,
    outputPath,
    includeComments,
    includeResolved = false,
    includeTrackChanges,
    latexCommentStyle,
    workspaceRoot,
  }) => {
    const prefs = readGlobalState().uiPrefs;
    const useComments = includeComments !== undefined ? includeComments : prefs.defaultExportComments;
    const useTc = includeTrackChanges !== undefined ? includeTrackChanges : prefs.defaultExportTrackChanges;
    const texStyle = latexCommentStyle || prefs.latexCommentStyle;
    const res =
      format === 'docx'
        ? await exportPaperToDocx(filePath, {
            outputPath,
            includeComments: useComments,
            includeResolved,
            includeTrackChanges: useTc,
            workspaceRoot,
          })
        : exportPaperToLatex(filePath, {
            outputPath,
            includeComments: useComments,
            includeResolved,
            includeTrackChanges: useTc,
            latexCommentStyle: texStyle,
            workspaceRoot,
          });
    const onboarding = await buildFirstRunOnboardingHint();
    return {
      content: [{ type: 'text', text: res.details + onboarding.hintText }],
      structuredContent: {
        ...(res as unknown as Record<string, unknown>),
        needsOnboarding: onboarding.needsOnboarding,
      },
    };
  },
);

// App-Only Tools (automatically disabled on non-MCP-Apps hosts like Codex & bare DSH so LLMs never see them!)
const APP_ONLY_META = { ui: { visibility: ['app'] as ('app' | 'model')[] } };

function registerInternalUiTool(
  name: keyof typeof uiHandlers,
  title: string,
  description: string,
  inputSchema: Record<string, z.ZodTypeAny>,
) {
  const handle = registerAppTool(
    server,
    name,
    { title, description, inputSchema, _meta: APP_ONLY_META },
    async (args) => {
      const res = await dispatchUiTool(name, args as Record<string, unknown>);
      return {
        isError: res.isError,
        content: (res.content || [{ type: 'text', text: 'ok' }]).map((c) => ({
          type: 'text' as const,
          text: c.text || '',
        })),
        ...(res.structuredContent ? { structuredContent: res.structuredContent } : {}),
      };
    },
  );
  appOnlyToolHandles.push(handle);
}

registerInternalUiTool('review_load_document', 'Load Review Document', 'App-only: loads full Markdown document, Track Changes, comments, bibliography, and workspace files.', {
  filePath: z.string().optional(),
  workspaceRoot: z.string().optional(),
});
registerInternalUiTool('review_save_document', 'Save Edited Markdown Document', 'App-only: atomically saves direct user edits back to the .md file with conflict protection.', {
  filePath: z.string(),
  content: z.string(),
  expectedMtimeMs: z.number().optional(),
  force: z.boolean().optional(),
  trackChanges: z.boolean().optional(),
});
registerInternalUiTool('review_check_mtime', 'Check File Modified Time', 'App-only: lightweight check whether Markdown, sidecar, or referenced local images changed on disk.', {
  filePath: z.string(),
  workspaceRoot: z.string().optional(),
  imageSrcs: z.array(z.string()).optional(),
});
registerInternalUiTool('review_list_files', 'List Workspace Markdown Files', 'App-only: lists Markdown files under a directory.', {
  rootDir: z.string(),
});
registerInternalUiTool('review_add_comment', 'Add Review Comment', 'App-only: adds a new sidecar review comment (text or figure region annotation).', {
  filePath: z.string(),
  quote: z.string(),
  prefix: z.string().optional(),
  suffix: z.string().optional(),
  headingContext: z.string().optional(),
  lineHint: z.number().optional(),
  body: z.string(),
  category: z.enum(['revision', 'question', 'citation', 'polish', 'praise']).optional(),
  author: z.string().optional(),
  imageAnchor: z
    .object({
      src: z.string(),
      kind: z.enum(['rect', 'point']).optional(),
      x: z.number().min(0).max(1),
      y: z.number().min(0).max(1),
      w: z.number().min(0).max(1).optional(),
      h: z.number().min(0).max(1).optional(),
      naturalWidth: z.number().optional(),
      naturalHeight: z.number().optional(),
      imageMtimeMs: z.number().optional(),
    })
    .optional(),
  annotatedImageDataUri: z.string().optional(),
});
registerInternalUiTool('review_update_comment', 'Update Review Comment', 'App-only: edits comment text, status, or category.', {
  filePath: z.string(),
  commentId: z.string(),
  body: z.string().optional(),
  status: z.enum(['open', 'resolved']).optional(),
  category: z.enum(['revision', 'question', 'citation', 'polish', 'praise']).optional(),
});
registerInternalUiTool('review_delete_comment', 'Delete Review Comment', 'App-only: removes a comment from the sidecar file.', {
  filePath: z.string(),
  commentId: z.string(),
});
registerInternalUiTool('review_add_reply', 'Add Comment Reply', 'App-only: appends a reply to a comment thread.', {
  filePath: z.string(),
  commentId: z.string(),
  body: z.string(),
  author: z.string().optional(),
});
registerInternalUiTool('review_accept_hunk', 'Accept Revision Hunk', 'App-only: accepts a single Track Changes hunk into the baseline.', {
  filePath: z.string(),
  hunkId: z.string(),
  workspaceRoot: z.string().optional(),
});
registerInternalUiTool('review_reject_hunk', 'Reject Revision Hunk', 'App-only: reverts a single Track Changes hunk in the Markdown file.', {
  filePath: z.string(),
  hunkId: z.string(),
  workspaceRoot: z.string().optional(),
});
registerInternalUiTool('review_accept_all', 'Accept All Revisions', 'App-only: accepts all pending Track Changes hunks.', {
  filePath: z.string(),
  workspaceRoot: z.string().optional(),
});
registerInternalUiTool('review_reject_all', 'Reject All Revisions', 'App-only: reverts the Markdown file back to the baseline snapshot (auto-backing up prior edits to history).', {
  filePath: z.string(),
  workspaceRoot: z.string().optional(),
});
registerInternalUiTool('review_save_baseline', 'Lock Baseline Snapshot', 'App-only: snapshots current Markdown as the new Track Changes baseline.', {
  filePath: z.string(),
  label: z.string().optional(),
  workspaceRoot: z.string().optional(),
});
registerInternalUiTool('review_restore_history', 'Restore Historical Baseline', 'App-only: switches Track Changes baseline to an earlier saved snapshot.', {
  filePath: z.string(),
  historyId: z.string(),
  workspaceRoot: z.string().optional(),
});
registerInternalUiTool('review_load_image', 'Load Local Paper Image On Demand', 'App-only: resolves and returns a base64 data URI for a local figure referenced in the Markdown paper.', {
  filePath: z.string(),
  imageSrc: z.string(),
  workspaceRoot: z.string().optional(),
});
registerInternalUiTool('review_save_prefs', 'Save UI Preferences', 'App-only: persists paper zoom level, font, line numbers, reviewer colors, language, and Track Changes color preferences.', {
  zoomPercent: z.number().min(60).max(200).optional(),
  fontSerif: z.boolean().optional(),
  showLineNumbers: z.boolean().optional(),
  commentColorMode: z.enum(['author', 'category']).optional(),
  reviewerColors: z.record(z.string(), z.string()).optional(),
  currentAuthor: z.string().optional(),
  aiAuthorName: z.string().optional(),
  aiReviewerColor: z.enum(['blue', 'amber', 'purple', 'emerald', 'rose', 'orange', 'teal', 'indigo']).optional(),
  markupTheme: z.enum(['word-red', 'red-blue']).optional(),
  uiTheme: z.enum(['auto', 'light', 'dark']).optional(),
  language: z.enum(['auto', 'zh-CN', 'en']).optional(),
  latexCommentStyle: z.enum(['percent', 'todonotes']).optional(),
  defaultExportComments: z.boolean().optional(),
  defaultExportTrackChanges: z.boolean().optional(),
});
registerInternalUiTool('review_export', 'Export Reviewed Paper (App)', 'App-only: exports current Markdown paper to .docx or .tex with optional comments & Track Changes.', {
  filePath: z.string(),
  format: z.enum(['docx', 'latex']),
  includeComments: z.boolean().optional(),
  includeResolved: z.boolean().optional(),
  includeTrackChanges: z.boolean().optional(),
  latexCommentStyle: z.enum(['percent', 'todonotes']).optional(),
  workspaceRoot: z.string().optional(),
});

// Capability negotiation after MCP initialize:
// Disable all 17 app-only tools on non-UI hosts (Codex, bare DSH, generic CLIs) to avoid LLM context pollution!
server.server.oninitialized = () => {
  const clientCaps = server.server.getClientCapabilities();
  const uiCap = getUiCapability(clientCaps);
  const clientName = server.server.getClientVersion()?.name || '';

  if (cliMode === 'mcp-app') {
    useEmbeddedUi = true;
  } else if (cliMode === 'browser') {
    useEmbeddedUi = false;
  } else {
    useEmbeddedUi = Boolean(
      uiCap?.mimeTypes?.includes(RESOURCE_MIME_TYPE) ||
        KNOWN_EMBEDDED_UI_HOSTS_RE.test(clientName),
    );
  }

  if (!useEmbeddedUi) {
    for (const handle of appOnlyToolHandles) {
      handle.disable();
    }
  }
};

async function main() {
  if (cliDemoMode) {
    const demo = createDemoWorkspace();
    const res = await browserBridge.openOrNotify(
      {
        filePath: demo.filePath,
        workspaceRoot: demo.workspaceRoot,
        viewMode: 'all',
      },
      { autoOpenBrowser: !cliNoOpen },
    );
    console.log(`[markreview] Interactive demo running at: ${res.url}`);
    console.log(`[markreview] Sample paper: ${demo.filePath}`);
    console.log('[markreview] Press Ctrl+C to stop.');
    return;
  }

  if (cliServeMode) {
    const resolved = resolveDefaultFileAndRoot(cliServeFile, process.cwd());
    const res = await browserBridge.openOrNotify(
      {
        filePath: resolved.filePath,
        workspaceRoot: resolved.workspaceRoot,
        viewMode: 'all',
      },
      { autoOpenBrowser: !cliNoOpen },
    );
    console.log(`[markreview] Standalone reviewer running at: ${res.url}`);
    if (resolved.filePath) {
      console.log(`[markreview] Target file: ${resolved.filePath}`);
    }
    return;
  }

  // Prevent bare interactive CLI runs (`npx markreview`) from silently hanging on stdio!
  if (process.stdin.isTTY && !cliForceStdio) {
    console.log(`MarkReview v${SERVER_VERSION} — Interactive terminal detected (MCP stdio server expects a piped host).\n`);
    console.log('Quick start:');
    console.log('  npx -y markreview --demo           Try an interactive sample paper right now');
    console.log('  npx -y markreview ./paper.md       Open a local Markdown file in your browser');
    console.log('  npx -y markreview --help           See all CLI & MCP host setup commands');
    console.log('  npx -y markreview --stdio          Force MCP stdio mode manually');
    process.exit(0);
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[md-review] Fatal server error:', err);
  process.exit(1);
});
