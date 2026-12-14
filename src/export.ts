import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import {
  computeRevisions,
  describeImageRegion,
  isPathWithinRoots,
  isUncOrNetworkPath,
  loadBibliography,
  loadOrInitSidecar,
  parseFrontmatter,
  readMarkdownFile,
  type LatexCommentStyle,
  type ReviewComment,
  type RevisionHunk,
} from './review-store.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface ExportResult {
  format: 'docx' | 'latex';
  outputPath: string;
  details: string;
  anchoredComments?: number;
  totalComments?: number;
  appendixComments?: number;
  trackChangesCount?: number;
}

export interface ExportOptions {
  outputPath?: string;
  includeComments?: boolean;
  includeResolved?: boolean;
  includeTrackChanges?: boolean;
  latexCommentStyle?: LatexCommentStyle;
  workspaceRoot?: string;
}

export interface PythonDocxEnvInfo {
  available: boolean;
  command?: string;
  installHint: string;
}

let cachedPythonEnv: PythonDocxEnvInfo | null = null;

function getExportScriptPath(): string {
  const candidate1 = path.resolve(__dirname, '..', 'scripts', 'export_docx.py');
  if (fs.existsSync(candidate1)) return candidate1;
  return path.resolve(__dirname, 'export_docx.py');
}

function assertSafeOutputPath(
  mdAbsPath: string,
  format: 'docx' | 'latex',
  outputPath?: string,
  workspaceRoot?: string,
): string {
  const baseDir = path.dirname(mdAbsPath);
  const baseName = path.basename(mdAbsPath, path.extname(mdAbsPath));
  const ext = format === 'docx' ? '.docx' : '.tex';
  if (!outputPath) {
    return path.join(baseDir, `${baseName}${ext}`);
  }
  if (isUncOrNetworkPath(outputPath)) {
    throw new Error('Export output path cannot be a network/UNC path.');
  }
  const resolved = path.resolve(baseDir, outputPath);
  if (!resolved.toLowerCase().endsWith(ext)) {
    throw new Error(`Export output path must end with ${ext}`);
  }
  const allowedRoots = [baseDir, ...(workspaceRoot && fs.existsSync(workspaceRoot) ? [path.resolve(workspaceRoot)] : [])];
  if (!isPathWithinRoots(path.dirname(resolved), allowedRoots)) {
    throw new Error('Export output path must remain inside the paper directory or workspace.');
  }
  return resolved;
}

function runPythonJsonAsync(cmd: string, args: string[], inputJson: string, timeoutMs = 30000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error(`Python export timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    child.stdout.on('data', (chunk) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk) => (stderr += chunk.toString('utf8')));
    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    child.on('close', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (code === 0) resolve(stdout);
        else reject(new Error(stderr.trim() || `${cmd} exited with code ${code}`));
      }
    });
    child.stdin.end(inputJson, 'utf8');
  });
}

export async function detectPythonDocxEnv(forceRefresh = false): Promise<PythonDocxEnvInfo> {
  if (cachedPythonEnv && !forceRefresh) return cachedPythonEnv;
  const probeCode = 'import docx, sys; print(getattr(docx, "__version__", "ok"))';
  const candidates: Array<{ cmd: string; args: string[]; label: string }> =
    process.platform === 'win32'
      ? [
          { cmd: 'py', args: ['-3.11', '-c', probeCode], label: 'py -3.11' },
          { cmd: 'py', args: ['-3', '-c', probeCode], label: 'py -3' },
          { cmd: 'python', args: ['-c', probeCode], label: 'python' },
          { cmd: 'python3', args: ['-c', probeCode], label: 'python3' },
        ]
      : [
          { cmd: 'python3', args: ['-c', probeCode], label: 'python3' },
          { cmd: 'python', args: ['-c', probeCode], label: 'python' },
        ];

  for (const c of candidates) {
    try {
      const out = await runPythonJsonAsync(c.cmd, c.args, '', 4000);
      if (out.trim()) {
        cachedPythonEnv = {
          available: true,
          command: `${c.label} (python-docx ${out.trim()})`,
          installHint: 'pip install python-docx',
        };
        return cachedPythonEnv;
      }
    } catch {
      // try next interpreter
    }
  }

  cachedPythonEnv = {
    available: false,
    installHint:
      process.platform === 'win32'
        ? 'py -3 -m pip install --user python-docx'
        : 'uv pip install python-docx  (or python3 -m venv ~/.markreview-venv && ~/.markreview-venv/bin/pip install python-docx)',
  };
  return cachedPythonEnv;
}

const TC_DEL_OPEN = '\uE010DEL\uE011';
const TC_INS_OPEN = '\uE010INS\uE011';
const TC_CLOSE = '\uE012';

function wrapExportTrackSegment(text: string, kind: 'del' | 'ins'): string {
  if (!text) return '';
  const open = kind === 'del' ? TC_DEL_OPEN : TC_INS_OPEN;
  if (!text.includes('\n') && !text.includes('|')) {
    return `${open}${text}${TC_CLOSE}`;
  }
  return text
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('```') || trimmed.startsWith('~~~') || trimmed === '$$' || trimmed === '\\[' || trimmed === '\\]') {
        return line;
      }
      if (/^\|?[\s:|-]+\|?$/.test(trimmed) && trimmed.includes('|') && trimmed.includes('-')) {
        return kind === 'del' ? '' : line;
      }
      if (trimmed.includes('|') && !trimmed.startsWith('>') && !trimmed.startsWith('#')) {
        const hasOuter = trimmed.startsWith('|') && trimmed.endsWith('|');
        const cells = (hasOuter ? trimmed.slice(1, -1) : trimmed).split('|').map((c) => {
          const ct = c.trim();
          return ct ? ` ${open}${ct}${TC_CLOSE} ` : c;
        });
        return hasOuter ? `|${cells.join('|')}|` : cells.join('|');
      }
      const prefixM = line.match(/^(\s*(?:#{1,6}\s+|>\s+|[-*+]\s+|\d+\.\s+))(.*)$/);
      if (prefixM) {
        return prefixM[2].trim() ? `${prefixM[1]}${open}${prefixM[2]}${TC_CLOSE}` : line;
      }
      return `${open}${line}${TC_CLOSE}`;
    })
    .join('\n');
}

function injectExportTrackMarkers(currentFull: string, revisions: RevisionHunk[]): string {
  if (!revisions.length) return currentFull;
  const fmMatch = currentFull.match(/^---\n([\s\S]*?)\n---\n?/);
  const fmEnd = fmMatch && /^[A-Za-z0-9_-]+\s*:/m.test(fmMatch[1]) ? fmMatch[0].length : 0;

  let out = '';
  let cursor = 0;
  for (const h of revisions) {
    if (h.newEnd <= fmEnd) continue;
    const start = Math.max(h.newStart, cursor);
    if (start > cursor) out += currentFull.slice(cursor, start);
    if (h.oldText) out += wrapExportTrackSegment(h.oldText, 'del');
    if (h.newText) out += wrapExportTrackSegment(h.newText, 'ins');
    cursor = Math.max(cursor, h.newEnd);
  }
  if (cursor < currentFull.length) out += currentFull.slice(cursor);
  return out;
}

export async function exportPaperToDocx(
  mdFilePath: string,
  optionsOrOut?: string | ExportOptions,
  includeCommentsLegacy = true,
  includeResolvedLegacy = false,
  workspaceRootLegacy?: string,
): Promise<ExportResult> {
  const opts: ExportOptions =
    typeof optionsOrOut === 'object' && optionsOrOut !== null
      ? optionsOrOut
      : {
          outputPath: optionsOrOut,
          includeComments: includeCommentsLegacy,
          includeResolved: includeResolvedLegacy,
          workspaceRoot: workspaceRootLegacy,
        };

  const includeComments = opts.includeComments !== false;
  const includeResolved = Boolean(opts.includeResolved);
  const includeTrackChanges = Boolean(opts.includeTrackChanges);
  const workspaceRoot = opts.workspaceRoot;

  const { absPath, content } = readMarkdownFile(mdFilePath);
  const sidecar = loadOrInitSidecar(absPath, content);
  const { frontmatter } = parseFrontmatter(content);
  const bibliography = loadBibliography(absPath, frontmatter, workspaceRoot);
  const outPath = assertSafeOutputPath(absPath, 'docx', opts.outputPath, workspaceRoot);

  const revisions = includeTrackChanges ? computeRevisions(sidecar.baseline.content, content) : [];
  const exportContent = revisions.length > 0 ? injectExportTrackMarkers(content, revisions) : content;

  const scriptPath = getExportScriptPath();
  const payload = JSON.stringify({
    mdPath: absPath,
    workspaceRoot: workspaceRoot ? path.resolve(workspaceRoot) : path.dirname(absPath),
    outputPath: outPath,
    content: exportContent,
    frontmatter,
    bibliography,
    comments: sidecar.comments,
    includeComments,
    includeResolved,
    includeTrackChanges: revisions.length > 0,
    trackAuthor: 'MarkReview',
    trackDateIso: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  });

  const candidates: Array<{ cmd: string; args: string[] }> =
    process.platform === 'win32'
      ? [
          { cmd: 'py', args: ['-3.11', scriptPath] },
          { cmd: 'py', args: ['-3', scriptPath] },
          { cmd: 'python', args: [scriptPath] },
          { cmd: 'python3', args: [scriptPath] },
        ]
      : [
          { cmd: 'python3', args: [scriptPath] },
          { cmd: 'python', args: [scriptPath] },
        ];

  const errors: string[] = [];
  for (const c of candidates) {
    try {
      const stdout = await runPythonJsonAsync(c.cmd, c.args, payload, 30000);
      const parsed = JSON.parse(stdout);
      const commentInfo = includeComments
        ? `已写入 ${parsed.anchoredComments}/${parsed.totalComments} 条 Word 原生批注` +
          (parsed.appendixComments > 0 ? `（另有 ${parsed.appendixComments} 条附于文末）` : '')
        : '不含批注';
      const tcInfo = revisions.length > 0 ? `，含 ${revisions.length} 处 Word 原生修订留痕` : '';
      return {
        format: 'docx',
        outputPath: parsed.outputPath,
        details: `已导出 Word 文档：${parsed.outputPath}（${commentInfo}${tcInfo}）`,
        anchoredComments: parsed.anchoredComments,
        totalComments: parsed.totalComments,
        appendixComments: parsed.appendixComments,
        trackChangesCount: revisions.length,
      };
    } catch (err) {
      const msg = String(err);
      if (/PermissionError|Permission denied|Errno 13/i.test(msg)) {
        throw new Error(`导出 Word (.docx) 失败：目标文件可能正在被 Microsoft Word 占用，请先关闭后重试。(${outPath})`);
      }
      errors.push(`${c.cmd}: ${msg}`);
    }
  }
  const envInfo = await detectPythonDocxEnv(true);
  const meaningfulErr = errors.find((e) => !/ENOENT|exited with code 9009/i.test(e)) || errors[errors.length - 1] || 'unknown error';
  throw new Error(
    `导出 Word (.docx) 失败：需要安装 python-docx（请运行 \`${envInfo.installHint}\`）。原始错误：${meaningfulErr}`,
  );
}

function escapeLatexText(text: string): string {
  return text
    .replace(/\\/g, '\\textbackslash{}')
    .replace(/([&%$#_{}])/g, '\\$1')
    .replace(/~/g, '\\textasciitilde{}')
    .replace(/\^/g, '\\textasciicircum{}');
}

function escapeLatexUrl(url: string): string {
  return url.replace(/([%#{}])/g, '\\$1');
}

function stripMdForAnchorMatch(text: string): string {
  return text
    .replace(/\uE010(?:DEL|INS)\uE011|\uE012/g, '')
    .replace(/\*{1,3}|`|(?<!\w)_{1,2}(?!\w)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchBlockComments(
  rawBlock: string,
  activeComments: ReviewComment[],
  attachedIds: Set<string>,
): ReviewComment[] {
  if (!activeComments.length) return [];
  const plain = stripMdForAnchorMatch(rawBlock);
  const rawClean = rawBlock.replace(/\uE010(?:DEL|INS)\uE011|\uE012/g, '');
  const matched: ReviewComment[] = [];

  for (const c of activeComments) {
    if (attachedIds.has(c.id)) continue;
    const q = (c.quote || '').trim();
    if (!q) continue;
    const strippedQ = stripMdForAnchorMatch(q);
    if (rawClean.includes(q) || (strippedQ && plain.includes(strippedQ))) {
      attachedIds.add(c.id);
      matched.push(c);
    }
  }
  return matched;
}

const TODO_COLORS: Record<string, string> = {
  revision: 'yellow!35',
  polish: 'orange!30',
  citation: 'cyan!25',
  question: 'violet!20',
  praise: 'green!25',
};

function formatLatexAnchoredComments(comments: ReviewComment[], style: LatexCommentStyle): string[] {
  const lines: string[] = [];
  for (const c of comments) {
    const quoteClean = (c.quote || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const bodyClean = (c.body || '').replace(/\s+/g, ' ').trim();
    if (style === 'todonotes') {
      const color = TODO_COLORS[c.category] || 'yellow!35';
      const replyParts = c.replies.map((r) => ` | ${r.author}: ${r.body.replace(/\s+/g, ' ').trim()}`).join('');
      const todoBody = `[${c.category}/${c.status}] ${c.author}: ${bodyClean}${replyParts}${quoteClean ? ` (Ref: "${quoteClean}")` : ''}`;
      lines.push(`\\todo[inline,color=${color}]{${escapeLatexText(todoBody)}}`);
    } else {
      lines.push(`% [MD-REVIEW | ${c.category}/${c.status}] "${quoteClean}"`);
      lines.push(`%   ${c.author}: ${bodyClean}`);
      for (const r of c.replies) {
        lines.push(`%   -> ${r.author}: ${r.body.replace(/\s+/g, ' ').trim()}`);
      }
    }
  }
  return lines;
}

function convertInlineMarkdownToLatex(line: string, footnoteDefs: Map<string, string>): string {
  const tokens: string[] = [];
  const stash = (s: string) => {
    const idx = tokens.length;
    tokens.push(s);
    return `\uE000TOK${idx}\uE001`;
  };

  let s = line;

  // 0. Handle Track Changes sentinels recursively before normal escaping
  s = s.replace(/\uE010(DEL|INS)\uE011([\s\S]*?)\uE012/g, (_, kind, inner) => {
    const renderedInner = convertInlineMarkdownToLatex(inner, footnoteDefs);
    if (kind === 'DEL') {
      return stash(`\\textcolor{red!75!black}{\\sout{${renderedInner}}}`);
    }
    return stash(`\\textcolor{blue!75!black}{\\underline{${renderedInner}}}`);
  });

  // 1. Stash inline math $...$ (skipping currency like $50-$100) and \(...\) and code spans first
  s = s.replace(/(?<!\\)\$(?!\s)([^\n$]+?)(?<!\s)\$(?!\d)/g, (m, expr) => {
    if (/^\d+(?:[.,]\d+)?$/.test(String(expr).trim())) return m;
    return stash(m);
  });
  s = s.replace(/\\\([^\n]+?\\\)/g, (m) => stash(m));
  s = s.replace(/`([^`\n]+)`/g, (_, code) => stash(`\\texttt{${escapeLatexText(code)}}`));

  // 2. Pandoc citations [@key1; @key2] -> \cite{key1,key2}
  s = s.replace(/\[((?:@[A-Za-z0-9_.:-]+(?:\s*;\s*)?)+)\]/g, (_, inner) => {
    const keys = inner
      .split(';')
      .map((k: string) => k.trim().replace(/^@/, ''))
      .filter(Boolean)
      .join(',');
    return stash(`\\cite{${keys}}`);
  });

  // 3. Footnotes [^id] -> \footnote{...}
  s = s.replace(/\[\^([^\]]+)\]/g, (_, rawId) => {
    const def = footnoteDefs.get(rawId.trim());
    return stash(`\\footnote{${escapeLatexText(def || rawId.trim())}}`);
  });

  // 4. Links [text](url)
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, url) =>
    stash(`\\href{${escapeLatexUrl(url)}}{${escapeLatexText(label)}}`),
  );

  // 5. Bold+Italic ***...***, Bold **...**, Italic *...*
  s = s.replace(/\*\*\*([^*\n]+?)\*\*\*/g, (_, inner) => stash(`\\textbf{\\emph{${escapeLatexText(inner)}}}`));
  s = s.replace(/\*\*([^*\n]+?)\*\*/g, (_, inner) => stash(`\\textbf{${escapeLatexText(inner)}}`));
  s = s.replace(/(?<!\*)\*(?!\*)([^*\n]+?)(?<!\*)\*(?!\*)/g, (_, inner) => stash(`\\emph{${escapeLatexText(inner)}}`));

  s = escapeLatexText(s);

  // Multi-pass restoration so nested tokens fully unwind
  let guard = 0;
  while (/\uE000TOK\d+\uE001/.test(s) && guard++ < 12) {
    s = s.replace(/\uE000TOK(\d+)\uE001/g, (_, idx) => tokens[Number(idx)] ?? '');
  }
  return s;
}

export function exportPaperToLatex(
  mdFilePath: string,
  optionsOrOut?: string | ExportOptions,
  includeCommentsLegacy = true,
  includeResolvedLegacy = false,
  workspaceRootLegacy?: string,
): ExportResult {
  const opts: ExportOptions =
    typeof optionsOrOut === 'object' && optionsOrOut !== null
      ? optionsOrOut
      : {
          outputPath: optionsOrOut,
          includeComments: includeCommentsLegacy,
          includeResolved: includeResolvedLegacy,
          workspaceRoot: workspaceRootLegacy,
        };

  const includeComments = opts.includeComments !== false;
  const includeResolved = Boolean(opts.includeResolved);
  const includeTrackChanges = Boolean(opts.includeTrackChanges);
  const latexCommentStyle: LatexCommentStyle = opts.latexCommentStyle === 'todonotes' ? 'todonotes' : 'percent';
  const workspaceRoot = opts.workspaceRoot;

  const { absPath, content } = readMarkdownFile(mdFilePath);
  const sidecar = loadOrInitSidecar(absPath, content);
  const revisions = includeTrackChanges ? computeRevisions(sidecar.baseline.content, content) : [];
  const sourceForTex = revisions.length > 0 ? injectExportTrackMarkers(content, revisions) : content;

  const { frontmatter, body } = parseFrontmatter(sourceForTex);
  const outPath = assertSafeOutputPath(absPath, 'latex', opts.outputPath, workspaceRoot);

  // Extract footnote definitions first
  const footnoteDefs = new Map<string, string>();
  const cleanBody = body.replace(/^\[\^([^\]]+)\]:\s*(.+)$/gm, (_, id, def) => {
    footnoteDefs.set(id.trim(), def.trim());
    return '';
  });

  const hasCJK = /[\u4e00-\u9fff]/.test(content);
  const activeComments: ReviewComment[] = includeComments
    ? sidecar.comments.filter((c) => includeResolved || c.status !== 'resolved')
    : [];
  const attachedIds = new Set<string>();

  const emitBlockWithComments = (out: string[], rawBlock: string, emitLatex: () => void) => {
    const matched = matchBlockComments(rawBlock, activeComments, attachedIds);
    if (matched.length > 0 && latexCommentStyle === 'percent') {
      out.push(...formatLatexAnchoredComments(matched, 'percent'));
    }
    emitLatex();
    if (matched.length > 0 && latexCommentStyle === 'todonotes') {
      out.push(...formatLatexAnchoredComments(matched, 'todonotes'));
    }
  };

  const out: string[] = [];
  out.push(hasCJK ? '\\documentclass[11pt,a4paper]{ctexart}' : '\\documentclass[11pt,a4paper]{article}');
  out.push('\\usepackage{amsmath,amssymb,amsthm}');
  out.push('\\usepackage{graphicx}');
  out.push('\\usepackage{booktabs}');
  out.push('\\usepackage{hyperref}');
  out.push('\\usepackage[margin=1in]{geometry}');
  if (revisions.length > 0) {
    out.push('\\usepackage{xcolor}');
    out.push('\\usepackage[normalem]{ulem}');
  } else if (activeComments.length > 0 && latexCommentStyle === 'todonotes') {
    out.push('\\usepackage{xcolor}');
  }
  if (activeComments.length > 0 && latexCommentStyle === 'todonotes') {
    out.push('\\usepackage[colorinlistoftodos,textsize=footnotesize]{todonotes}');
  }
  out.push('');
  if (frontmatter.title) out.push(`\\title{${escapeLatexText(frontmatter.title)}}`);
  if (frontmatter.author) out.push(`\\author{${escapeLatexText(frontmatter.author)}}`);
  if (frontmatter.date) out.push(`\\date{${escapeLatexText(frontmatter.date)}}`);
  out.push('');
  out.push('\\begin{document}');
  if (frontmatter.title) out.push('\\maketitle');
  if (frontmatter.abstract) {
    emitBlockWithComments(out, frontmatter.abstract, () => {
      out.push('\\begin{abstract}');
      out.push(convertInlineMarkdownToLatex(frontmatter.abstract, footnoteDefs));
      out.push('\\end{abstract}');
    });
  }
  out.push('');

  const lines = cleanBody.split('\n');
  let i = 0;
  let inItemize = false;
  let inEnumerate = false;

  const closeLists = () => {
    if (inItemize) {
      out.push('\\end{itemize}');
      inItemize = false;
    }
    if (inEnumerate) {
      out.push('\\end{enumerate}');
      inEnumerate = false;
    }
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      closeLists();
      out.push('');
      i++;
      continue;
    }

    // Fenced code
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      closeLists();
      const fenceChar = trimmed[0];
      out.push('\\begin{verbatim}');
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fenceChar.repeat(3))) {
        out.push(lines[i].replace(/\uE010(?:DEL|INS)\uE011|\uE012/g, ''));
        i++;
      }
      out.push('\\end{verbatim}');
      i++;
      continue;
    }

    // Display math $$...$$
    if (trimmed.startsWith('$$')) {
      closeLists();
      const stripTc = (t: string) => t.replace(/\uE010(?:DEL|INS)\uE011|\uE012/g, '');
      if (trimmed.endsWith('$$') && trimmed.length > 4) {
        out.push('\\[');
        out.push(stripTc(trimmed.slice(2, -2).trim()));
        out.push('\\]');
        i++;
      } else {
        out.push('\\[');
        if (trimmed.length > 2) out.push(stripTc(trimmed.slice(2)));
        i++;
        while (i < lines.length && !lines[i].trim().endsWith('$$')) {
          out.push(stripTc(lines[i]));
          i++;
        }
        if (i < lines.length) {
          const tail = stripTc(lines[i].trim().slice(0, -2));
          if (tail) out.push(tail);
          i++;
        }
        out.push('\\]');
      }
      continue;
    }

    // Display math \[...\]
    if (trimmed.startsWith('\\[')) {
      closeLists();
      out.push(lines[i].replace(/\uE010(?:DEL|INS)\uE011|\uE012/g, ''));
      if (!trimmed.endsWith('\\]')) {
        i++;
        while (i < lines.length) {
          out.push(lines[i].replace(/\uE010(?:DEL|INS)\uE011|\uE012/g, ''));
          if (lines[i].trim().endsWith('\\]')) break;
          i++;
        }
      }
      i++;
      continue;
    }

    // LaTeX Math environments \begin{equation|align|gather|multline}...
    const envStart = trimmed.match(/^\\begin\{(equation\*?|align\*?|gather\*?|multline\*?|eqnarray\*?)\}/);
    if (envStart) {
      closeLists();
      const endTag = `\\end{${envStart[1]}}`;
      out.push(lines[i].replace(/\uE010(?:DEL|INS)\uE011|\uE012/g, ''));
      if (!trimmed.includes(endTag)) {
        i++;
        while (i < lines.length) {
          out.push(lines[i].replace(/\uE010(?:DEL|INS)\uE011|\uE012/g, ''));
          if (lines[i].includes(endTag)) break;
          i++;
        }
      }
      i++;
      continue;
    }

    // Headings (supports h1-h6)
    const hm = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (hm) {
      closeLists();
      const cmd = ['', 'section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph', 'subparagraph'][hm[1].length];
      emitBlockWithComments(out, hm[2], () => {
        out.push(`\\${cmd}{${convertInlineMarkdownToLatex(hm[2], footnoteDefs)}}`);
      });
      i++;
      continue;
    }

    // GFM Table -> booktabs three-line table
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      /^\|?[\s:|-]+\|?$/.test(lines[i + 1].trim()) &&
      lines[i + 1].includes('-')
    ) {
      closeLists();
      const rawTableLines: string[] = [];
      const rows: string[][] = [];
      let rowIdx = 0;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rawTableLines.push(lines[i]);
        const cells = lines[i].trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
        if (rowIdx !== 1) rows.push(cells);
        rowIdx++;
        i++;
      }
      if (rows.length > 0) {
        const cols = Math.max(...rows.map((r) => r.length));
        emitBlockWithComments(out, rawTableLines.join('\n'), () => {
          out.push('\\begin{table}[htbp]');
          out.push('\\centering');
          out.push(`\\begin{tabular}{${'l'.repeat(cols)}}`);
          out.push('\\toprule');
          rows.forEach((r, idx) => {
            const padded = Array.from({ length: cols }, (_, c) => convertInlineMarkdownToLatex(r[c] || '', footnoteDefs));
            out.push(padded.join(' & ') + ' \\\\');
            if (idx === 0) out.push('\\midrule');
          });
          out.push('\\bottomrule');
          out.push('\\end{tabular}');
          out.push('\\end{table}');
        });
      }
      continue;
    }

    // Bullet list
    const bm = trimmed.match(/^[-*+]\s+(.*)$/);
    if (bm) {
      if (inEnumerate) {
        out.push('\\end{enumerate}');
        inEnumerate = false;
      }
      if (!inItemize) {
        out.push('\\begin{itemize}');
        inItemize = true;
      }
      emitBlockWithComments(out, bm[1], () => {
        out.push(`  \\item ${convertInlineMarkdownToLatex(bm[1], footnoteDefs)}`);
      });
      i++;
      continue;
    }

    // Ordered list
    const nm = trimmed.match(/^\d+\.\s+(.*)$/);
    if (nm) {
      if (inItemize) {
        out.push('\\end{itemize}');
        inItemize = false;
      }
      if (!inEnumerate) {
        out.push('\\begin{enumerate}');
        inEnumerate = true;
      }
      emitBlockWithComments(out, nm[1], () => {
        out.push(`  \\item ${convertInlineMarkdownToLatex(nm[1], footnoteDefs)}`);
      });
      i++;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      closeLists();
      const qLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      emitBlockWithComments(out, qLines.join(' '), () => {
        out.push('\\begin{quote}');
        for (const ql of qLines) out.push(convertInlineMarkdownToLatex(ql, footnoteDefs));
        out.push('\\end{quote}');
      });
      continue;
    }

    // Figure (standard Markdown, <path with spaces>, Obsidian ![[...]], or standalone <img>)
    let figAlt = '';
    let figSrc = '';
    const im = trimmed.match(/^!\[([^\]]*)\]\((?:<([^>\n]+)>|([^\n)]+?))(?:\s+["'][^"']*["'])?\)/);
    if (im) {
      figAlt = im[1];
      figSrc = (im[2] || im[3] || '').trim();
    } else {
      const wm = trimmed.match(/^!\[\[([^\]|\n]+?)(?:\|([^\]]*))?\]\]$/);
      if (wm) {
        figSrc = wm[1].trim();
        const extra = (wm[2] || '').trim();
        figAlt = extra && !/^\d+(?:px|%)?$/i.test(extra) ? extra : '';
      } else {
        const hmImg = trimmed.match(/^(?:<(?:p|div|center)[^>]*>\s*)?<img\b([^>]*)\bsrc\s*=\s*["']([^"']+)["']([^>]*)\/?>(?:\s*<\/(?:p|div|center)>)?$/i);
        if (hmImg) {
          figSrc = hmImg[2].trim();
          const altM = `${hmImg[1]} ${hmImg[3]}`.match(/\balt\s*=\s*["']([^"']*)["']/i);
          figAlt = altM ? altM[1] : '';
        }
      }
    }
    if (figSrc) {
      closeLists();
      const normRef = (s: string) =>
        s
          .trim()
          .replace(/^<|>$/g, '')
          .replace(/\\/g, '/')
          .split(/[?#]/)[0]
          .replace(/^\.\//, '')
          .toLowerCase();
      const figNorm = normRef(figSrc);
      const figBase = path.basename(figNorm);
      const figMatched = activeComments.filter((c) => {
        if (attachedIds.has(c.id) || !c.imageAnchor?.src) return false;
        const cNorm = normRef(c.imageAnchor.src);
        if (cNorm === figNorm) return true;
        // Only fall back to basename when at least one side is a bare filename (e.g. Obsidian ![[fig.png]])
        if (!figNorm.includes('/') || !cNorm.includes('/')) {
          return Boolean(figBase && path.basename(cNorm) === figBase);
        }
        return false;
      });
      const figCommentLines: string[] = [];
      if (figMatched.length > 0) {
        for (const c of figMatched) attachedIds.add(c.id);
        const enriched = figMatched.map((c) => {
          const a = c.imageAnchor!;
          const reg = describeImageRegion(a, 'zh-CN');
          const coord =
            a.kind === 'point'
              ? `point(${(a.x * 100).toFixed(0)}%, ${(a.y * 100).toFixed(0)}%)`
              : `x=${(a.x * 100).toFixed(0)}%, y=${(a.y * 100).toFixed(0)}%, ${(a.w * 100).toFixed(0)}%×${(a.h * 100).toFixed(0)}%`;
          return { ...c, quote: `[图 ${path.basename(a.src)} · ${reg} (${coord})]` };
        });
        figCommentLines.push(...formatLatexAnchoredComments(enriched, latexCommentStyle));
      }
      if (latexCommentStyle === 'percent' && figCommentLines.length > 0) {
        out.push(...figCommentLines);
      }
      out.push('\\begin{figure}[htbp]');
      out.push('\\centering');
      out.push(`\\includegraphics[width=0.85\\linewidth]{\\detokenize{${figSrc.replace(/[{}]/g, '')}}}`);
      if (figAlt) out.push(`\\caption{${convertInlineMarkdownToLatex(figAlt, footnoteDefs)}}`);
      out.push('\\end{figure}');
      // todonotes MUST sit outside the float environment to avoid LaTeX compilation errors
      if (latexCommentStyle === 'todonotes' && figCommentLines.length > 0) {
        out.push(...figCommentLines);
      }
      i++;
      continue;
    }

    closeLists();
    emitBlockWithComments(out, trimmed, () => {
      out.push(convertInlineMarkdownToLatex(trimmed, footnoteDefs));
    });
    i++;
  }

  closeLists();

  // Only append comments that could not be anchored inline beside a block
  const unattached = activeComments.filter((c) => !attachedIds.has(c.id));
  if (unattached.length > 0) {
    out.push('');
    out.push('% ============================================================');
    out.push(`% MarkReview 未定位批注汇总 (${unattached.length} 条)`);
    out.push('% ============================================================');
    out.push(...formatLatexAnchoredComments(unattached, latexCommentStyle));
  }

  if (frontmatter.bibliography) {
    const bibBase = frontmatter.bibliography.replace(/\.bib$/i, '').replace(/[\\{}%$&#_^~]/g, '').trim();
    if (bibBase) {
      out.push('');
      out.push('\\bibliographystyle{plain}');
      out.push(`\\bibliography{${bibBase}}`);
    }
  }

  out.push('');
  out.push('\\end{document}');

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, out.join('\n') + '\n', 'utf8');

  const commentSummary = includeComments
    ? `已行内定位 ${attachedIds.size}/${activeComments.length} 条批注（${latexCommentStyle === 'todonotes' ? '\\todo PDF 批注' : '行内 % 注释'}）` +
      (unattached.length > 0 ? `，另有 ${unattached.length} 条附于文末` : '')
    : '不含批注';
  const tcSummary = revisions.length > 0 ? `，含 ${revisions.length} 处修订标记` : '';
  return {
    format: 'latex',
    outputPath: outPath,
    details: `已导出 LaTeX 论文源文件：${outPath}（${hasCJK ? 'ctexart' : 'article'}，${commentSummary}${tcSummary}）`,
    anchoredComments: attachedIds.size,
    totalComments: activeComments.length,
    appendixComments: unattached.length,
    trackChangesCount: revisions.length,
  };
}
