import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  SideinkProtocolStore,
  buildTexProjectGraph,
  computeRevisionsV3,
  detectDocumentFormat,
  extractSectionHeadingAtLine,
  extractTexFigures,
  parseBibFileContent,
  resolveThreadAnchor,
  type BibCitationEntry,
  type DocumentBaselineV2,
  type DocumentFormat,
  type EditProposalV2,
  type ResolvedAnchorResult,
  type ReviewThreadV2,
  type RevisionHunkV3,
  type SidecarDirName,
  type TexFigureRef,
  type TexProjectGraph,
} from '../../core/src/index.js';

export interface DocumentReviewSnapshot {
  absPath: string;
  workspaceRoot: string;
  format: DocumentFormat;
  docVersion: number;
  content: string;
  baseline: DocumentBaselineV2;
  hunks: RevisionHunkV3[];
  threads: ReviewThreadV2[];
  resolvedAnchors: Map<string, ResolvedAnchorResult>;
  proposals: EditProposalV2[];
  texGraph: TexProjectGraph | null;
  texFigures: TexFigureRef[];
  bibliography: Record<string, BibCitationEntry>;
  conflictBothDirs: boolean;
}

const IMAGE_LINE_MD_RE = /!\[[^\]]*\]\((?:<([^>\n]+)>|([^\n)]+?))(?:\s+["'][^"']*["'])?\)|!\[\[([^\]|\n]+?)(?:\|[^\]]*)?\]\]|<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/i;

export class VsCodeReviewEngine {
  private stores = new Map<string, SideinkProtocolStore>();
  private texGraphCache = new Map<string, { at: number; graph: TexProjectGraph }>();
  private bibCache = new Map<string, { at: number; bib: Record<string, BibCitationEntry> }>();

  getPreferredSidecarDirName(): SidecarDirName {
    const cfg = vscode.workspace.getConfiguration('sideink');
    const val = cfg.get<string>('sidecarDir', '.sideink');
    return val === '_sideink' ? '_sideink' : '.sideink';
  }

  getSoftWrapEnabled(format: DocumentFormat): boolean {
    const cfg = vscode.workspace.getConfiguration('sideink');
    return cfg.get<boolean>('softWrapDiff', format === 'latex');
  }

  getDefaultAuthor(): string {
    const cfg = vscode.workspace.getConfiguration('sideink');
    return (cfg.get<string>('authorName', 'Author') || 'Author').trim();
  }

  resolveWorkspaceRoot(absFilePath: string): string {
    const uri = vscode.Uri.file(absFilePath);
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (folder) return folder.uri.fsPath;
    return path.dirname(path.resolve(absFilePath));
  }

  getStoreForFile(workspaceRoot: string, absFilePath?: string): { store: SideinkProtocolStore; conflictBothDirs: boolean } {
    const preferred = this.getPreferredSidecarDirName();
    const { store: fresh, resolved } = SideinkProtocolStore.forFile(workspaceRoot, absFilePath, preferred);
    const key = `${resolved.workspaceRoot.toLowerCase()}::${resolved.sidecarDirName}`;
    let cached = this.stores.get(key);
    if (!cached) {
      cached = fresh;
      this.stores.set(key, cached);
    }
    return { store: cached, conflictBothDirs: resolved.conflictBothDirs };
  }

  invalidateCaches(workspaceRoot?: string): void {
    for (const s of this.stores.values()) s.invalidateMemoryCache();
    if (!workspaceRoot) {
      this.texGraphCache.clear();
      this.bibCache.clear();
      return;
    }
    const key = path.resolve(workspaceRoot).toLowerCase();
    for (const k of this.texGraphCache.keys()) {
      if (k.startsWith(key)) this.texGraphCache.delete(k);
    }
    this.bibCache.delete(key);
  }

  getTexProjectGraph(workspaceRoot: string, activeTexAbsPath?: string): TexProjectGraph {
    const key = `${path.resolve(workspaceRoot).toLowerCase()}::${(activeTexAbsPath || '').toLowerCase()}`;
    const hit = this.texGraphCache.get(key);
    if (hit && Date.now() - hit.at < 12_000) return hit.graph;
    const graph = buildTexProjectGraph(workspaceRoot, activeTexAbsPath);
    this.texGraphCache.set(key, { at: Date.now(), graph });
    return graph;
  }

  loadWorkspaceBibliography(workspaceRoot: string, activeFileAbs: string, texGraph: TexProjectGraph | null): Record<string, BibCitationEntry> {
    if (texGraph && Object.keys(texGraph.bibliography).length > 0) {
      return texGraph.bibliography;
    }
    const dir = path.dirname(activeFileAbs);
    const key = dir.toLowerCase();
    const hit = this.bibCache.get(key);
    if (hit && Date.now() - hit.at < 15_000) return hit.bib;

    const bib: Record<string, BibCitationEntry> = {};
    for (const d of [dir, workspaceRoot]) {
      try {
        for (const name of fs.readdirSync(d)) {
          if (!name.toLowerCase().endsWith('.bib')) continue;
          const full = path.join(d, name);
          Object.assign(bib, parseBibFileContent(fs.readFileSync(full, 'utf8'), name));
        }
      } catch {
        // ignore unreadable dir
      }
    }
    this.bibCache.set(key, { at: Date.now(), bib });
    return bib;
  }

  resolveFigureAbsPath(
    absDocPath: string,
    workspaceRoot: string,
    rawSrc: string,
    texGraph?: TexProjectGraph | null,
  ): string | null {
    const cleaned = rawSrc.trim().replace(/^<|>$/g, '').replace(/^["']|["']$/g, '').split(/[?#]/)[0];
    if (!cleaned || /^(https?:|data:|blob:|\\\\|\/\/)/i.test(cleaned)) return null;
    const docDir = path.dirname(absDocPath);
    const rootDir = texGraph?.rootTexRelPath
      ? path.dirname(path.resolve(workspaceRoot, texGraph.rootTexRelPath))
      : workspaceRoot;

    const exts = path.extname(cleaned) ? [''] : ['.pdf', '.png', '.jpg', '.jpeg', '.svg', '.webp', '.eps'];
    const baseDirs = [
      docDir,
      rootDir,
      workspaceRoot,
      ...(texGraph?.graphicsPaths || []).map((gp) => path.resolve(rootDir, gp)),
      ...(texGraph?.graphicsPaths || []).map((gp) => path.resolve(docDir, gp)),
      path.join(docDir, 'figures'),
      path.join(docDir, 'figs'),
      path.join(docDir, 'images'),
      path.join(docDir, 'assets'),
      path.join(workspaceRoot, 'figures'),
      path.join(workspaceRoot, 'images'),
    ];

    const realWs = path.resolve(workspaceRoot).toLowerCase();
    for (const dir of baseDirs) {
      for (const ext of exts) {
        const cand = path.resolve(dir, cleaned + ext);
        if (!cand.toLowerCase().startsWith(realWs)) continue;
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
      }
    }
    return null;
  }

  extractMarkdownFigures(content: string): Array<{ rawSrc: string; line: number; startOffset: number; endOffset: number }> {
    const out: Array<{ rawSrc: string; line: number; startOffset: number; endOffset: number }> = [];
    const lines = content.split(/\r?\n/);
    let offset = 0;
    for (let i = 0; i < lines.length; i++) {
      const m = IMAGE_LINE_MD_RE.exec(lines[i]);
      if (m) {
        const rawSrc = (m[1] || m[2] || m[3] || m[4] || '').trim();
        if (rawSrc && !/^(https?:|data:)/i.test(rawSrc)) {
          out.push({
            rawSrc,
            line: i + 1,
            startOffset: offset + m.index,
            endOffset: offset + m.index + m[0].length,
          });
        }
      }
      offset += lines[i].length + 1;
    }
    return out;
  }

  /**
   * Keystroke-safe snapshot builder (P0-2):
   * - `refreshFigures` defaults to `false` on typing debounce (ZERO figure stat/hash disk I/O while typing!)
   * - `store.listThreads()` uses in-memory cache keyed by directory mtimeMs (ZERO per-file JSON reads while typing!)
   */
  computeDocumentSnapshot(
    doc: vscode.TextDocument,
    options?: { refreshFigures?: boolean; forceDisk?: boolean },
  ): DocumentReviewSnapshot | null {
    if (doc.uri.scheme !== 'file') return null;
    const absPath = doc.uri.fsPath;
    const ext = path.extname(absPath).toLowerCase();
    if (!['.md', '.markdown', '.mdx', '.tex', '.ltx'].includes(ext)) return null;

    const workspaceRoot = this.resolveWorkspaceRoot(absPath);
    const { store, conflictBothDirs } = this.getStoreForFile(workspaceRoot, absPath);
    const format = detectDocumentFormat(absPath);
    const content = doc.getText();
    const baseline = store.loadOrInitBaseline(absPath, content);
    const softWrap = this.getSoftWrapEnabled(format);
    const hunks = computeRevisionsV3(baseline.baselineContent, content, { format, softWrap });

    const texGraph = format === 'latex' ? this.getTexProjectGraph(workspaceRoot, absPath) : null;
    const texRootAbs = texGraph?.rootTexRelPath ? path.resolve(workspaceRoot, texGraph.rootTexRelPath) : undefined;
    const texFigures =
      format === 'latex'
        ? extractTexFigures(content, absPath, workspaceRoot, texGraph?.graphicsPaths || [], texRootAbs)
        : [];
    const bibliography = this.loadWorkspaceBibliography(workspaceRoot, absPath, texGraph);

    if (options?.refreshFigures) {
      store.refreshFigureStaleness(absPath, (src) => this.resolveFigureAbsPath(absPath, workspaceRoot, src, texGraph));
    }

    const threads = store.listThreads(absPath, { forceDisk: Boolean(options?.forceDisk) });
    const resolvedAnchors = new Map<string, ResolvedAnchorResult>();
    for (const thr of threads) {
      resolvedAnchors.set(thr.id, resolveThreadAnchor(content, thr, hunks));
    }
    const proposals = store.listProposals(absPath, 'pending');

    return {
      absPath,
      workspaceRoot: store.workspaceRoot,
      format,
      docVersion: doc.version,
      content,
      baseline,
      hunks,
      threads,
      resolvedAnchors,
      proposals,
      texGraph,
      texFigures,
      bibliography,
      conflictBothDirs,
    };
  }

  extractQuoteContext(doc: vscode.TextDocument, range: vscode.Range): {
    quote: string;
    prefix: string;
    suffix: string;
    sectionPath: string;
    lineHint: number;
    startOffset: number;
    endOffset: number;
  } {
    const content = doc.getText();
    let startOffset = doc.offsetAt(range.start);
    let endOffset = doc.offsetAt(range.end);
    let quote = content.slice(startOffset, endOffset).trim();
    if (!quote) {
      const lineObj = doc.lineAt(range.start.line);
      const rawLine = lineObj.text;
      const trimmed = rawLine.trim();
      const leadSpaces = rawLine.indexOf(trimmed);
      const lineStartOff = doc.offsetAt(new vscode.Position(range.start.line, Math.max(0, leadSpaces)));
      quote = trimmed;
      startOffset = lineStartOff;
      endOffset = lineStartOff + trimmed.length;
    }
    const prefix = content.slice(Math.max(0, startOffset - 40), startOffset);
    const suffix = content.slice(endOffset, Math.min(content.length, endOffset + 40));
    const lineHint = range.start.line + 1;
    const format = detectDocumentFormat(doc.uri.fsPath);
    const sectionPath = extractSectionHeadingAtLine(content, lineHint, format);
    return { quote, prefix, suffix, sectionPath, lineHint, startOffset, endOffset };
  }

  buildAiPromptFromWorkspace(workspaceRoot: string, focusAbsPath?: string): { count: number; text: string } {
    const { store } = this.getStoreForFile(workspaceRoot, focusAbsPath);
    const allOpen = store.listThreads(focusAbsPath).filter((t) => t.status === 'open');
    if (allOpen.length === 0) return { count: 0, text: '' };

    const lines: string[] = [
      `Please revise the manuscript based on the following Sideink review comments (${store.sidecarDirName}/):`,
      '',
    ];
    allOpen.forEach((t, idx) => {
      lines.push(`${idx + 1}. [${t.id}] (${t.category}) ${t.docRelPath} @ ${t.sectionPath || 'body'} (line ${t.lineHint})`);
      if (t.anchor.kind === 'figure') {
        const a = t.anchor;
        const coord =
          a.shape === 'point'
            ? `point(${(a.x * 100).toFixed(1)}%, ${(a.y * 100).toFixed(1)}%)`
            : `rect(x=${(a.x * 100).toFixed(1)}%, y=${(a.y * 100).toFixed(1)}%, w=${(a.w * 100).toFixed(1)}%, h=${(a.h * 100).toFixed(1)}%)`;
        lines.push(`   Figure: "${a.src}"${a.page ? ` (page ${a.page})` : ''} | ${coord}${a.stale ? ' [STALE]' : ''}`);
        if (a.annotatedSnapshotRelPath) {
          lines.push(`   Boxed Snapshot: ${path.resolve(store.workspaceRoot, a.annotatedSnapshotRelPath)}`);
        }
      } else {
        lines.push(`   Quote: "${t.quote.slice(0, 180)}"`);
      }
      lines.push(`   ${t.author}: ${t.body}`);
      for (const r of t.replies) {
        lines.push(`     -> ${r.author}: ${r.body}`);
      }
      lines.push('');
    });
    lines.push('After editing, reply via `reply_review_comment` (or leave new notes via `add_review_comment` as AI Commenter).');
    return { count: allOpen.length, text: lines.join('\n') };
  }
}
