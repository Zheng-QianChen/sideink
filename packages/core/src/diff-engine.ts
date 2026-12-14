import { diffArrays, diffLines } from 'diff';
import type {
  DocumentFormat,
  ResolvedAnchorResult,
  ReviewThreadV2,
  RevisionHunkV3,
} from './types.js';

export interface DiffOptions {
  format?: DocumentFormat;
  /** Normalize soft-wrapped paragraph line breaks (eliminates noisy reflow diffs in .tex / wrapped .md). */
  softWrap?: boolean;
}

export interface RejectMergeResult {
  ok: boolean;
  conflict: boolean;
  newDoc: string;
  reason?: string;
  humanEditedSlice?: string;
}

const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/;
const DELIM_RE = /^[\s\u3000，。！？；：、（）【】《》“”‘’,.!?;:()\[\]{}"'<>\/\\|+-=*_~`^@#$%&]+$/;

function countLinesUpTo(text: string, offset: number): number {
  let line = 1;
  const end = Math.min(offset, text.length);
  for (let i = 0; i < end; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function stableShortHash(str: string): string {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

/**
 * Academic Markdown + LaTeX tokenizer:
 * - Preserves LaTeX citations/refs/labels (`\cite{...}`, `\citep[...]{...}`, `\ref{...}`, `\eqref{...}`, `\label{...}`) as atomic tokens
 * - Preserves LaTeX commands (`\alpha`, `\textbf`, `\\`) as atomic tokens
 * - Preserves Pandoc citations (`[@key]`), inline `$...$` short formulas, currency (`$50-$100`), decimals (`3.14`), and ASCII words
 * - Splits CJK characters individually while keeping runs clean for boundary alignment
 */
export function tokenizeAcademicV3(text: string, format: DocumentFormat = 'markdown'): string[] {
  const tokens: string[] = [];
  let i = 0;
  const n = text.length;

  while (i < n) {
    const ch = text[i];

    // Newlines as distinct tokens
    if (ch === '\r') {
      if (text[i + 1] === '\n') {
        tokens.push('\r\n');
        i += 2;
      } else {
        tokens.push('\r');
        i++;
      }
      continue;
    }
    if (ch === '\n') {
      tokens.push('\n');
      i++;
      continue;
    }

    // Horizontal whitespace run
    if (ch === ' ' || ch === '\t' || ch === '\u3000') {
      let j = i + 1;
      while (j < n && (text[j] === ' ' || text[j] === '\t' || text[j] === '\u3000')) j++;
      tokens.push(text.slice(i, j));
      i = j;
      continue;
    }

    // LaTeX atomic commands: \cite[...]{...}, \ref{...}, \eqref{...}, \label{...}, \cmd
    if (ch === '\\') {
      const atomicRef = text
        .slice(i)
        .match(/^\\(?:cite[a-z*]*|parencite|textcite|autocite|ref|eqref|autoref|cref|Cref|pageref|label)\*?(?:\[[^\]]*\]){0,2}\{[^}\n]*\}/);
      if (atomicRef) {
        tokens.push(atomicRef[0]);
        i += atomicRef[0].length;
        continue;
      }
      const cmdMatch = text.slice(i).match(/^\\(?:[A-Za-z@]+\*?|[^A-Za-z@\s])/);
      if (cmdMatch) {
        tokens.push(cmdMatch[0]);
        i += cmdMatch[0].length;
        continue;
      }
    }

    // LaTeX comment line prefix `%` stays atomic with its marker
    if (format === 'latex' && ch === '%') {
      tokens.push('%');
      i++;
      continue;
    }

    // Currency like $50 or $50-$100
    if (ch === '$') {
      const curr = text.slice(i).match(/^\$\d+(?:[.,]\d+)?(?:\s*[-–—]\s*\$\d+(?:[.,]\d+)?)?/);
      if (curr) {
        tokens.push(curr[0]);
        i += curr[0].length;
        continue;
      }
      // Short atomic inline math `$x_i$` (up to 64 chars without newline)
      if (text[i + 1] && text[i + 1] !== '$' && text[i + 1] !== ' ' && text[i + 1] !== '\n') {
        let j = i + 1;
        while (j < n && j - i <= 64 && text[j] !== '\n') {
          if (text[j] === '$' && text[j - 1] !== '\\') {
            if (text[j - 1] !== ' ') {
              tokens.push(text.slice(i, j + 1));
              i = j + 1;
              j = -1;
            }
            break;
          }
          j++;
        }
        if (j === -1) continue;
      }
    }

    // Pandoc citation [@key1; @key2]
    if (ch === '[' && text[i + 1] === '@') {
      const end = text.indexOf(']', i + 2);
      if (end !== -1 && end - i <= 96 && !text.slice(i, end).includes('\n')) {
        tokens.push(text.slice(i, end + 1));
        i = end + 1;
        continue;
      }
    }

    // Alphanumeric words / decimals / hyphenated identifiers
    if (/[A-Za-z0-9]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_.\-']/.test(text[j])) {
        // Don't swallow trailing punctuation like `end.`
        if ((text[j] === '.' || text[j] === '-' || text[j] === "'") && (j + 1 >= n || !/[A-Za-z0-9]/.test(text[j + 1]))) {
          break;
        }
        j++;
      }
      tokens.push(text.slice(i, j));
      i = j;
      continue;
    }

    // Single CJK character or punctuation symbol
    tokens.push(ch);
    i++;
  }

  return tokens;
}

interface NormalizedWrapView {
  text: string;
  /** Maps each char index k in normalized `text` to original raw offset `rawOffsets[k]`, plus sentinel `rawOffsets[text.length] = raw.length`. */
  rawOffsets: number[];
}

function isHardLineBoundary(line: string, format: DocumentFormat): boolean {
  const s = line.trim();
  if (!s) return true;
  if (format === 'latex') {
    if (s.startsWith('%')) return true;
    if (/^\\(?:section|subsection|subsubsection|paragraph|chapter|part|begin|end|item|caption|label|includegraphics|documentclass|usepackage|title|author|date|maketitle|bibliography|addbibresource|input|include|subfile|\[|\])/.test(s)) {
      return true;
    }
    if (/\\\\\s*$/.test(s)) return true;
    return false;
  }
  // Markdown structural lines
  if (/^(?:#{1,6}\s|[-*+]\s|\d+\.\s|>\s?|```|~~~|\$\$|\||---\s*$|\*\*\*\s*$)/.test(s)) {
    return true;
  }
  return false;
}

/**
 * Normalizes soft-wrapped intra-paragraph line breaks (`\n` -> ` `) while tracking exact raw character offsets.
 * Preserves blank lines, headings, list items, tables, LaTeX commands, comments, and `\\` line breaks verbatim!
 */
export function buildSoftWrapView(raw: string, format: DocumentFormat): NormalizedWrapView {
  const lines = raw.split('\n');
  const outChars: string[] = [];
  const rawOffsets: number[] = [];

  let cursor = 0;
  let inFencedCode = false;
  let inLatexVerbatim = false;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const trimmed = line.trim();

    if (format === 'markdown' && /^(?:```|~~~)/.test(trimmed)) {
      inFencedCode = !inFencedCode;
    }
    if (format === 'latex' && /\\begin\{(?:verbatim|lstlisting|minted|equation\*?|align\*?|gather\*?)\}/.test(trimmed)) {
      inLatexVerbatim = true;
    }

    for (let k = 0; k < line.length; k++) {
      outChars.push(line[k]);
      rawOffsets.push(cursor + k);
    }
    cursor += line.length;

    if (idx < lines.length - 1) {
      const nextLine = lines[idx + 1];
      const nextTrim = nextLine.trim();
      const canSoftJoin =
        !inFencedCode &&
        !inLatexVerbatim &&
        trimmed.length > 0 &&
        nextTrim.length > 0 &&
        !isHardLineBoundary(line, format) &&
        !isHardLineBoundary(nextLine, format);

      if (canSoftJoin) {
        // CJK-to-CJK wrap joins without adding a spurious space; Latin/mixed wrap folds `\n` -> `' '`
        const prevLast = trimmed[trimmed.length - 1];
        const nextFirst = nextTrim[0];
        if (CJK_RE.test(prevLast) && CJK_RE.test(nextFirst)) {
          // Skip emitting newline char (preserve exact offset jump)
        } else {
          outChars.push(' ');
          rawOffsets.push(cursor);
        }
      } else {
        outChars.push('\n');
        rawOffsets.push(cursor);
      }
      cursor += 1; // '\n'
    }

    if (format === 'latex' && /\\end\{(?:verbatim|lstlisting|minted|equation\*?|align\*?|gather\*?)\}/.test(trimmed)) {
      inLatexVerbatim = false;
    }
  }

  rawOffsets.push(raw.length);
  return { text: outChars.join(''), rawOffsets };
}

interface TokenOp {
  kind: 'eq' | 'del' | 'ins';
  tokens: string[];
}

function slideSpuriousMatches(ops: TokenOp[]): TokenOp[] {
  const out = ops.map((o) => ({ kind: o.kind, tokens: [...o.tokens] }));
  let changed = true;
  let guard = 0;
  while (changed && guard++ < 64) {
    changed = false;
    for (let i = 1; i + 1 < out.length; i++) {
      const prev = out[i - 1];
      const cur = out[i];
      const next = out[i + 1];
      if (cur.kind !== 'eq' || prev.kind === 'eq' || next.kind === 'eq') continue;
      const curStr = cur.tokens.join('');
      // Tiny accidental 1-2 char CJK/punctuation match stuck inside a single substitution
      if (curStr.length <= 2 && prev.kind !== next.kind && (CJK_RE.test(curStr) || DELIM_RE.test(curStr))) {
        const prevLen = prev.tokens.join('').length;
        const nextLen = next.tokens.join('').length;
        if (prevLen >= 4 && nextLen >= 4) {
          out.splice(i, 1, { kind: 'del', tokens: [...cur.tokens] }, { kind: 'ins', tokens: [...cur.tokens] });
          changed = true;
          break;
        }
      }
    }
    // Merge adjacent identical kinds
    for (let i = 0; i + 1 < out.length; ) {
      if (out[i].kind === out[i + 1].kind) {
        out[i].tokens.push(...out[i + 1].tokens);
        out.splice(i + 1, 1);
      } else {
        i++;
      }
    }
  }
  return out;
}

function alignEditsToBoundaries(ops: TokenOp[]): TokenOp[] {
  const out = ops.map((o) => ({ kind: o.kind, tokens: [...o.tokens] }));
  for (let i = 1; i + 1 < out.length; i++) {
    const prev = out[i - 1];
    const cur = out[i];
    const next = out[i + 1];
    if (cur.kind === 'eq' || prev.kind !== 'eq' || next.kind !== 'eq') continue;
    // Slide edit rightward when `cur` starts with the same token as `next` starts with (cleaner word/clause boundaries!)
    while (cur.tokens.length > 0 && next.tokens.length > 0 && cur.tokens[0] === next.tokens[0]) {
      const tok = cur.tokens.shift()!;
      prev.tokens.push(tok);
      cur.tokens.push(next.tokens.shift()!);
    }
  }
  return out.filter((o) => o.tokens.length > 0);
}

/**
 * Academic Diff Engine v3:
 * Supports both `.md` and `.tex`, optional soft-wrap normalization (mapped back to exact raw offsets!),
 * atomic LaTeX `\cite`/`\ref`/`\label` & `$...$` protection, and deterministic content-based hunk IDs.
 */
export function computeRevisionsV3(
  rawOld: string,
  rawNew: string,
  options?: DiffOptions,
): RevisionHunkV3[] {
  if (rawOld === rawNew) return [];
  const format: DocumentFormat = options?.format || 'markdown';
  const useSoftWrap = options?.softWrap ?? (format === 'latex');

  const oldView: NormalizedWrapView = useSoftWrap
    ? buildSoftWrapView(rawOld, format)
    : { text: rawOld, rawOffsets: Array.from({ length: rawOld.length + 1 }, (_, i) => i) };
  const newView: NormalizedWrapView = useSoftWrap
    ? buildSoftWrapView(rawNew, format)
    : { text: rawNew, rawOffsets: Array.from({ length: rawNew.length + 1 }, (_, i) => i) };

  if (oldView.text === newView.text) return [];

  const lineParts = diffLines(oldView.text, newView.text);
  const rawHunks: Array<{ oldStart: number; oldEnd: number; newStart: number; newEnd: number }> = [];

  let oldCursor = 0;
  let newCursor = 0;
  let i = 0;

  while (i < lineParts.length) {
    const part = lineParts[i];
    if (!part.added && !part.removed) {
      oldCursor += part.value.length;
      newCursor += part.value.length;
      i++;
      continue;
    }

    let blockOld = '';
    let blockNew = '';
    const blockOldStart = oldCursor;
    const blockNewStart = newCursor;

    while (i < lineParts.length && (lineParts[i].added || lineParts[i].removed)) {
      if (lineParts[i].removed) {
        blockOld += lineParts[i].value;
        oldCursor += lineParts[i].value.length;
      } else if (lineParts[i].added) {
        blockNew += lineParts[i].value;
        newCursor += lineParts[i].value.length;
      }
      i++;
    }

    if (blockOld && blockNew && blockOld.length + blockNew.length <= 40000) {
      const oldTokens = tokenizeAcademicV3(blockOld, format);
      const newTokens = tokenizeAcademicV3(blockNew, format);
      const rawOps: TokenOp[] = diffArrays(oldTokens, newTokens).map((tp) => ({
        kind: tp.removed ? 'del' : tp.added ? 'ins' : 'eq',
        tokens: tp.value,
      }));
      const cleanOps = alignEditsToBoundaries(slideSpuriousMatches(rawOps));

      let subOld = blockOldStart;
      let subNew = blockNewStart;
      let j = 0;
      while (j < cleanOps.length) {
        const op = cleanOps[j];
        if (op.kind === 'eq') {
          const len = op.tokens.join('').length;
          subOld += len;
          subNew += len;
          j++;
          continue;
        }
        const hOldStart = subOld;
        const hNewStart = subNew;
        while (j < cleanOps.length && cleanOps[j].kind !== 'eq') {
          const len = cleanOps[j].tokens.join('').length;
          if (cleanOps[j].kind === 'del') subOld += len;
          else subNew += len;
          j++;
        }
        // Bridge 1-token whitespace gap inside a replacement
        while (
          j + 1 < cleanOps.length &&
          cleanOps[j].kind === 'eq' &&
          subOld > hOldStart &&
          subNew > hNewStart &&
          cleanOps[j].tokens.join('').length <= 2 &&
          !/\n/.test(cleanOps[j].tokens.join(''))
        ) {
          const gapLen = cleanOps[j].tokens.join('').length;
          subOld += gapLen;
          subNew += gapLen;
          j++;
          while (j < cleanOps.length && cleanOps[j].kind !== 'eq') {
            const len = cleanOps[j].tokens.join('').length;
            if (cleanOps[j].kind === 'del') subOld += len;
            else subNew += len;
            j++;
          }
        }
        rawHunks.push({ oldStart: hOldStart, oldEnd: subOld, newStart: hNewStart, newEnd: subNew });
      }
    } else {
      rawHunks.push({
        oldStart: blockOldStart,
        oldEnd: blockOldStart + blockOld.length,
        newStart: blockNewStart,
        newEnd: blockNewStart + blockNew.length,
      });
    }
  }

  // Map normalized offsets back to exact raw source offsets and build RevisionHunkV3 list
  const hunks: RevisionHunkV3[] = [];
  const seenIds = new Map<string, number>();

  for (const rh of rawHunks) {
    const rawOldStart = oldView.rawOffsets[Math.min(rh.oldStart, oldView.rawOffsets.length - 1)];
    const rawOldEnd = oldView.rawOffsets[Math.min(rh.oldEnd, oldView.rawOffsets.length - 1)];
    const rawNewStart = newView.rawOffsets[Math.min(rh.newStart, newView.rawOffsets.length - 1)];
    const rawNewEnd = newView.rawOffsets[Math.min(rh.newEnd, newView.rawOffsets.length - 1)];

    const oldText = rawOld.slice(rawOldStart, rawOldEnd);
    const newText = rawNew.slice(rawNewStart, rawNewEnd);
    if (oldText === newText) continue;

    const type: RevisionHunkV3['type'] = !oldText ? 'insert' : !newText ? 'delete' : 'replace';
    const baseSig = `rev_${stableShortHash(`${type}|${oldText}|${newText}|${rawNew.slice(Math.max(0, rawNewStart - 20), rawNewStart)}`)}`;
    const occ = seenIds.get(baseSig) || 0;
    seenIds.set(baseSig, occ + 1);
    const id = occ === 0 ? baseSig : `${baseSig}_${occ}`;

    hunks.push({
      id,
      type,
      oldStart: rawOldStart,
      oldEnd: rawOldEnd,
      newStart: rawNewStart,
      newEnd: rawNewEnd,
      oldText,
      newText,
      oldLine: countLinesUpTo(rawOld, rawOldStart),
      newLine: countLinesUpTo(rawNew, rawNewStart),
      contextBefore: rawNew.slice(Math.max(0, rawNewStart - 32), rawNewStart),
      contextAfter: rawNew.slice(rawNewEnd, Math.min(rawNew.length, rawNewEnd + 32)),
    });
  }

  return hunks;
}

/**
 * Accept a single hunk: updates ONLY the baseline snapshot so this hunk disappears cleanly.
 */
export function acceptHunkOnBaseline(baseline: string, hunk: RevisionHunkV3): string {
  return baseline.slice(0, hunk.oldStart) + hunk.newText + baseline.slice(hunk.oldEnd);
}

/**
 * Option C `diff3` Human-Edit-Preserving Hunk Reject:
 * Given:
 *   - `baseline` (B): original draft before AI edits
 *   - `aiCheckpoint` (A): snapshot right after AI wrote its edit (if null, uses `currentDoc`)
 *   - `currentDoc` (C): live document that may contain subsequent human edits
 *   - `hunk`: the target hunk computed between B and A (or B and C)
 *
 * Behavior:
 *   1. Fast path: if `currentDoc` still matches `hunk.newText` at `hunk.newStart..hunk.newEnd`, reverts cleanly.
 *   2. Shifted path: if human edited text *elsewhere* in the document (above/below/neighboring words),
 *      computes `diff(A, C)` to relocate `hunk.newStart..hunk.newEnd` accurately in `C` and checks whether
 *      human touched the interior of the hunk:
 *      - If untouched by human -> cleanly reverts ONLY the AI hunk while preserving 100% of human edits!
 *      - If human directly modified words inside this hunk -> returns `{ ok: false, conflict: true }` instead
 *        of silently clobbering the user's manual edits!
 */
export function rejectHunkWithMerge(
  baseline: string,
  aiCheckpoint: string | null,
  currentDoc: string,
  hunk: RevisionHunkV3,
): RejectMergeResult {
  const refAfter = aiCheckpoint ?? currentDoc;

  // Fast path: currentDoc === refAfter or exact slice matches with matching surrounding context
  if (
    currentDoc.slice(hunk.newStart, hunk.newEnd) === hunk.newText &&
    (hunk.contextBefore.length === 0 ||
      currentDoc.slice(Math.max(0, hunk.newStart - hunk.contextBefore.length), hunk.newStart) === hunk.contextBefore)
  ) {
    return {
      ok: true,
      conflict: false,
      newDoc: currentDoc.slice(0, hunk.newStart) + hunk.oldText + currentDoc.slice(hunk.newEnd),
    };
  }

  // 3-way offset projection from aiCheckpoint (A) -> currentDoc (C)
  const humanHunks = computeRevisionsV3(refAfter, currentDoc, { softWrap: false });

  // Detect overlap between human edits (A -> C) and the target AI hunk range [hunk.newStart, hunk.newEnd]
  let delta = 0;
  for (const hh of humanHunks) {
    // Purely before target hunk -> shift target offset
    if (hh.oldEnd <= hunk.newStart && (hh.oldEnd < hunk.newStart || hh.oldStart < hunk.newStart)) {
      delta += hh.newText.length - hh.oldText.length;
      continue;
    }
    // Purely after target hunk -> no effect on target range
    if (hh.oldStart >= hunk.newEnd && (hh.oldStart > hunk.newEnd || hh.oldEnd > hunk.newEnd)) {
      continue;
    }
    // Overlap detected! Human directly edited inside or immediately across this AI hunk.
    const mappedStart = Math.max(0, Math.min(currentDoc.length, hunk.newStart + delta));
    const mappedEnd = Math.max(mappedStart, Math.min(currentDoc.length, hunk.newEnd + delta + (hh.newText.length - hh.oldText.length)));
    return {
      ok: false,
      conflict: true,
      newDoc: currentDoc,
      reason: 'Human edited text overlapping this AI revision hunk; refusing to overwrite manual edits.',
      humanEditedSlice: currentDoc.slice(mappedStart, mappedEnd),
    };
  }

  const shiftedStart = hunk.newStart + delta;
  const shiftedEnd = hunk.newEnd + delta;
  if (
    shiftedStart >= 0 &&
    shiftedEnd <= currentDoc.length &&
    currentDoc.slice(shiftedStart, shiftedEnd) === hunk.newText
  ) {
    return {
      ok: true,
      conflict: false,
      newDoc: currentDoc.slice(0, shiftedStart) + hunk.oldText + currentDoc.slice(shiftedEnd),
    };
  }

  // Fallback check: baseline sanity if refAfter drifted
  if (baseline === currentDoc) {
    return { ok: true, conflict: false, newDoc: currentDoc };
  }

  return {
    ok: false,
    conflict: true,
    newDoc: currentDoc,
    reason: 'Target hunk could not be safely located without risking concurrent human edits.',
  };
}

function normalizeImageRef(src: string): string {
  return src
    .trim()
    .replace(/^<|>$/g, '')
    .replace(/\\/g, '/')
    .replace(/[?#].*$/, '')
    .replace(/^(?:\.\/)+/, '')
    .toLowerCase();
}

export function imageRefsMatchSafe(a: string, b: string): boolean {
  const na = normalizeImageRef(a);
  const nb = normalizeImageRef(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  // Also match LaTeX omitted extension (`figures/fig1` === `figures/fig1.pdf`)
  const stripExt = (s: string) => s.replace(/\.(?:png|jpe?g|gif|webp|svg|pdf|eps|bmp)$/i, '');
  if (stripExt(na) === stripExt(nb)) return true;
  if (!na.includes('/') || !nb.includes('/')) {
    const ba = na.split('/').pop() || '';
    const bb = nb.split('/').pop() || '';
    return Boolean(ba && (ba === bb || stripExt(ba) === stripExt(bb)));
  }
  return false;
}

function lineOffset(text: string, oneBasedLine: number): number {
  if (oneBasedLine <= 1) return 0;
  let line = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      if (line === oneBasedLine) return i + 1;
    }
  }
  return text.length;
}

/**
 * 4-Tier Anti-Drift Anchor Resolver for BOTH Markdown (.md) and LaTeX (.tex):
 * - Tier 0: Figure line matching `![...](src)`, `![[src]]`, `<img src=...>`, OR `\includegraphics[...]{src}`
 * - Tier 1: Exact quote + prefix/suffix context scoring
 * - Tier 2: Whitespace/soft-wrap normalized quote match
 * - Tier 3: Deleted-text tombstone pinning via prefix/suffix recovery & baseline-to-current hunk projection
 * - Tier 4: Line-hint fallback
 */
export function resolveThreadAnchor(
  docText: string,
  thread: Pick<ReviewThreadV2, 'anchor' | 'quote' | 'lineHint'>,
  revisions: RevisionHunkV3[] = [],
): ResolvedAnchorResult {
  // Tier 0: Figure anchor
  if (thread.anchor.kind === 'figure') {
    const targetSrc = thread.anchor.src;
    const lines = docText.split('\n');
    let offset = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const matches = [
        line.match(/!\[[^\]]*\]\((?:<([^>\n]+)>|([^\n)]+?))(?:\s+["'][^"']*["'])?\)/),
        line.match(/!\[\[([^\]|\n]+?)(?:\|[^\]]*)?\]\]/),
        line.match(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/i),
        line.match(/\\includegraphics(?:\[[^\]]*\])?\{([^}\n]+)\}/),
      ];
      for (const m of matches) {
        const candidate = (m?.[1] || m?.[2] || '').trim();
        if (candidate && imageRefsMatchSafe(candidate, targetSrc)) {
          return {
            from: offset,
            to: offset + line.length,
            line: i + 1,
            tier: 'figure-line',
            deleted: false,
            stale: thread.anchor.stale,
          };
        }
      }
      offset += line.length + 1;
    }
    const fbOff = lineOffset(docText, Math.max(1, thread.lineHint || 1));
    return {
      from: fbOff,
      to: fbOff,
      line: countLinesUpTo(docText, fbOff),
      tier: 'line-fallback',
      deleted: true,
      stale: thread.anchor.stale,
    };
  }

  const quote = (thread.anchor.quote || thread.quote || '').trim();
  const prefix = thread.anchor.prefix || '';
  const suffix = thread.anchor.suffix || '';
  const hint = Math.max(1, thread.anchor.lineHint || thread.lineHint || 1);

  if (quote) {
    // Tier 1: Exact occurrences scored by prefix/suffix + line distance
    const hits: number[] = [];
    let from = 0;
    while (from < docText.length) {
      const idx = docText.indexOf(quote, from);
      if (idx === -1) break;
      hits.push(idx);
      from = idx + Math.max(1, quote.length);
    }
    if (hits.length > 0) {
      let bestIdx = hits[0];
      let bestScore = -Infinity;
      for (const idx of hits) {
        let score = 0;
        if (prefix) {
          const before = docText.slice(Math.max(0, idx - prefix.length), idx);
          if (before === prefix) score += 100;
          else if (before.endsWith(prefix.slice(-12))) score += 40;
        }
        if (suffix) {
          const after = docText.slice(idx + quote.length, idx + quote.length + suffix.length);
          if (after === suffix) score += 100;
          else if (after.startsWith(suffix.slice(0, 12))) score += 40;
        }
        const ln = countLinesUpTo(docText, idx);
        score -= Math.abs(ln - hint) * 0.5;
        if (score > bestScore) {
          bestScore = score;
          bestIdx = idx;
        }
      }
      return {
        from: bestIdx,
        to: bestIdx + quote.length,
        line: countLinesUpTo(docText, bestIdx),
        tier: bestScore >= 40 ? 'exact-context' : 'exact-quote',
        deleted: false,
      };
    }

    // Tier 2: Soft-wrap / collapsed whitespace match
    const normQuote = quote.replace(/\s+/g, ' ');
    if (normQuote.length >= 4) {
      const escaped = normQuote.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
      const re = new RegExp(escaped, 'g');
      const m = re.exec(docText);
      if (m) {
        return {
          from: m.index,
          to: m.index + m[0].length,
          line: countLinesUpTo(docText, m.index),
          tier: 'normalized-whitespace',
          deleted: false,
        };
      }
    }

    // Tier 3: Deleted-text tombstone pinning via deletion hunk OR prefix/suffix surrounding anchor
    for (const h of revisions) {
      if (h.oldText && h.oldText.includes(quote)) {
        const pinPos = Math.max(0, Math.min(docText.length, h.newStart));
        return {
          from: pinPos,
          to: pinPos,
          line: countLinesUpTo(docText, pinPos),
          tier: 'deleted-tombstone',
          deleted: true,
        };
      }
    }
    if (prefix.trim().length >= 8) {
      const tail = prefix.trim().slice(-24);
      const pIdx = docText.indexOf(tail);
      if (pIdx !== -1) {
        const pinPos = pIdx + tail.length;
        return {
          from: pinPos,
          to: pinPos,
          line: countLinesUpTo(docText, pinPos),
          tier: 'deleted-tombstone',
          deleted: true,
        };
      }
    }
    if (suffix.trim().length >= 8) {
      const head = suffix.trim().slice(0, 24);
      const sIdx = docText.indexOf(head);
      if (sIdx !== -1) {
        return {
          from: sIdx,
          to: sIdx,
          line: countLinesUpTo(docText, sIdx),
          tier: 'deleted-tombstone',
          deleted: true,
        };
      }
    }
  }

  // Tier 4: Line-hint fallback
  const fbOff = lineOffset(docText, hint);
  return {
    from: fbOff,
    to: fbOff,
    line: countLinesUpTo(docText, fbOff),
    tier: 'line-fallback',
    deleted: Boolean(quote),
  };
}
