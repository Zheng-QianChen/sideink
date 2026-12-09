import { diffLines, diffArrays } from 'diff';

export interface RevisionHunk {
  id: string;
  type: 'insert' | 'delete' | 'replace';
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
  oldText: string;
  newText: string;
  lineNumber: number;
  headingContext: string;
  previewOld: string;
  previewNew: string;
}

/**
 * Academic-aware tokenizer for inline Track Changes:
 * Keeps LaTeX math ($...$, $$...$$, \[...\], \(...\)), Pandoc citations ([@...]),
 * and English words intact while tokenizing CJK characters individually so Chinese
 * prose diffs show exact character-level Word-style changes.
 * Avoids mis-grouping currency like `$50-$100` as a single math token.
 */
const ACADEMIC_TOKEN_RE =
  /(\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\\([^\n]*?\\\)|(?<!\\)\$(?!\s)[^\n$]+?(?<!\s)\$(?!\d)|\[@[^\]]+\]|[A-Za-z0-9_'-]+|[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]|[ \t]+|\n|[^\sA-Za-z0-9_'\-\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff])/g;

export function tokenizeAcademic(text: string): string[] {
  if (!text) return [];
  return text.match(ACADEMIC_TOKEN_RE) || [text];
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function hunkContentSignature(oldText: string, newText: string): string {
  return fnv1aHex(`${oldText}\u0000${newText}`);
}

/**
 * Finds a hunk by exact ID first, then falls back cleanly to content signature
 * when unique (survives minor index/offset shifts caused by upstream edits).
 */
export function matchRevisionHunk(hunks: RevisionHunk[], hunkId: string): RevisionHunk | undefined {
  const exact = hunks.find((h) => h.id === hunkId);
  if (exact) return exact;
  const parts = hunkId.split('_');
  const contentSig = parts.length >= 4 ? parts[3] : null;
  if (!contentSig) return undefined;
  const byContent = hunks.filter((h) => hunkContentSignature(h.oldText, h.newText) === contentSig);
  return byContent.length === 1 ? byContent[0] : undefined;
}

interface LineIndex {
  starts: number[];
  headings: Array<{ line: number; title: string }>;
}

function buildLineIndex(text: string): LineIndex {
  const starts: number[] = [0];
  const headings: Array<{ line: number; title: string }> = [];
  const lines = text.split('\n');
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) starts.push(offset);
    const hm = lines[i].match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*$/);
    if (hm) {
      headings.push({ line: i + 1, title: hm[1].trim() });
    }
    offset += lines[i].length + 1;
  }
  return { starts, headings };
}

function lookupLineAndHeading(index: LineIndex, offset: number): { lineNumber: number; headingContext: string } {
  const target = Math.max(0, offset);
  let lo = 0;
  let hi = index.starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (index.starts[mid] <= target) lo = mid;
    else hi = mid - 1;
  }
  const lineNumber = lo + 1;

  let headingContext = '';
  for (let i = index.headings.length - 1; i >= 0; i--) {
    if (index.headings[i].line <= lineNumber) {
      headingContext = index.headings[i].title;
      break;
    }
  }
  return { lineNumber, headingContext };
}

function makePreview(text: string, maxLen = 90): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen - 1) + '…';
}

const DELIMITER_BRIDGE_RE = /[\n|$*`[\]()\\。！？.!?；;]/;
const SHIFT_FORBIDDEN_RE = /[\n|$*`\\]/;

interface TokenOp {
  kind: 'eq' | 'del' | 'ins';
  tokens: string[];
}

function tokensEqualSlice(a: string[], aStart: number, b: string[], bStart: number, len: number): boolean {
  if (aStart < 0 || bStart < 0 || aStart + len > a.length || bStart + len > b.length) return false;
  for (let k = 0; k < len; k++) {
    if (a[aStart + k] !== b[bStart + k]) return false;
  }
  return true;
}

function normalizeTokenOps(ops: TokenOp[]): TokenOp[] {
  const out: TokenOp[] = [];
  for (const op of ops) {
    if (op.tokens.length === 0) continue;
    const prev = out[out.length - 1];
    if (prev && prev.kind === op.kind) {
      prev.tokens.push(...op.tokens);
    } else {
      out.push({ kind: op.kind, tokens: op.tokens.slice() });
    }
  }
  // Canonicalize adjacent ins+del -> del+ins inside each edit cluster
  for (let i = 0; i + 1 < out.length; i++) {
    if (out[i].kind === 'ins' && out[i + 1].kind === 'del') {
      const tmp = out[i];
      out[i] = out[i + 1];
      out[i + 1] = tmp;
      if (i > 0 && out[i - 1].kind === 'del') {
        out[i - 1].tokens.push(...out[i].tokens);
        out.splice(i, 1);
        i--;
      }
      if (i + 2 < out.length && out[i + 1].kind === 'ins' && out[i + 2].kind === 'ins') {
        out[i + 1].tokens.push(...out[i + 2].tokens);
        out.splice(i + 2, 1);
      }
    }
  }
  return out;
}

/**
 * Eliminates spurious Myers LCS matches inside pure insertions or pure deletions in O(N) passes
 * (no arbitrary cap and no full-array re-cloning per slide).
 * By induction: sliding right-to-left resolves arbitrarily long suffix chains (e.g. "在", "单"),
 * and sliding left-to-right resolves arbitrarily long prefix chains.
 */
function slideSpuriousMatches(input: TokenOp[]): TokenOp[] {
  let ops = normalizeTokenOps(input);
  let anyChanged = true;
  let pass = 0;

  while (anyChanged && pass++ < 8) {
    anyChanged = false;

    // Pass 1 (right-to-left): consolidate suffix-matching chains `op(A), eq(E), op(B' + E)` -> `op(A + E + B'), eq(E)`
    for (let i = ops.length - 3; i >= 0; i--) {
      const a = ops[i];
      const eq = ops[i + 1];
      const b = ops[i + 2];
      if (eq.kind !== 'eq' || a.kind !== b.kind || (a.kind !== 'ins' && a.kind !== 'del')) continue;
      const eLen = eq.tokens.length;
      if (b.tokens.length >= eLen && tokensEqualSlice(b.tokens, b.tokens.length - eLen, eq.tokens, 0, eLen)) {
        // Mutate in place: a absorbs eq + b_prefix; eq stays at i+1 (merged with i+3 if eq); b removed
        a.tokens.push(...eq.tokens);
        for (let k = 0; k < b.tokens.length - eLen; k++) a.tokens.push(b.tokens[k]);
        if (i + 3 < ops.length && ops[i + 3].kind === 'eq') {
          ops[i + 3].tokens = eq.tokens.concat(ops[i + 3].tokens);
          ops.splice(i + 1, 2);
        } else {
          ops.splice(i + 2, 1);
        }
        anyChanged = true;
      }
    }

    // Pass 2 (left-to-right): consolidate prefix-matching chains `op(E + A'), eq(E), op(B)` -> `eq(E), op(A' + E + B)`
    for (let i = 0; i <= ops.length - 3; i++) {
      const a = ops[i];
      const eq = ops[i + 1];
      const b = ops[i + 2];
      if (eq.kind !== 'eq' || a.kind !== b.kind || (a.kind !== 'ins' && a.kind !== 'del')) continue;
      const eLen = eq.tokens.length;
      if (a.tokens.length >= eLen && tokensEqualSlice(a.tokens, 0, eq.tokens, 0, eLen)) {
        const merged = a.tokens.slice(eLen);
        merged.push(...eq.tokens, ...b.tokens);
        b.tokens = merged;
        if (i > 0 && ops[i - 1].kind === 'eq') {
          ops[i - 1].tokens.push(...eq.tokens);
          ops.splice(i, 2);
          i = Math.max(-1, i - 2);
        } else {
          ops.splice(i, 1);
          i = Math.max(-1, i - 1);
        }
        anyChanged = true;
      }
    }

    if (anyChanged) {
      ops = normalizeTokenOps(ops);
    }
  }

  return ops;
}

function boundaryScore(leftTok: string | undefined, rightTok: string | undefined): number {
  if (leftTok === '\n' || rightTok === '\n') return 6;
  if (!leftTok || !rightTok) return 5;
  if (/^[。！？.!?;；:：]$/.test(leftTok)) return 4;
  if (/^[，、,）)】》」』”’]$/.test(leftTok) || /^[（(【《「『“‘]$/.test(rightTok)) return 3;
  if (/^\s+$/.test(leftTok) || /^\s+$/.test(rightTok)) return 2;
  if (/^[^\u4e00-\u9fffA-Za-z0-9]$/.test(leftTok) || /^[^\u4e00-\u9fffA-Za-z0-9]$/.test(rightTok)) return 1;
  return 0;
}

/**
 * Losslessly shifts standalone insertions/deletions to natural sentence/punctuation boundaries
 * using O(K) index arithmetic without crossing newlines or Markdown/math delimiters.
 */
function alignEditsToBoundaries(input: TokenOp[]): TokenOp[] {
  const ops = normalizeTokenOps(input);
  for (let i = 1; i + 1 < ops.length; i++) {
    const prev = ops[i - 1];
    const cur = ops[i];
    const next = ops[i + 1];
    if (prev.kind !== 'eq' || next.kind !== 'eq' || cur.kind === 'eq') continue;
    if (prev.tokens.length === 0 || cur.tokens.length === 0 || next.tokens.length === 0) continue;

    const pLen = prev.tokens.length;
    const eLen = cur.tokens.length;
    const nLen = next.tokens.length;

    const tokenAtEdit = (idx: number): string => cur.tokens[((idx % eLen) + eLen) % eLen];

    let bestShift = 0;
    let bestScore =
      boundaryScore(prev.tokens[pLen - 1], cur.tokens[0]) +
      boundaryScore(cur.tokens[eLen - 1], next.tokens[0]);

    // Explore left shifts (negative): move matching tokens from end of prev+edit to start of edit+next
    let maxLeft = 0;
    while (maxLeft < pLen) {
      const pTok = prev.tokens[pLen - 1 - maxLeft];
      const eTok = tokenAtEdit(eLen - 1 - maxLeft);
      if (pTok !== eTok || SHIFT_FORBIDDEN_RE.test(pTok)) break;
      maxLeft++;
      const leftPrev = pLen - maxLeft > 0 ? prev.tokens[pLen - 1 - maxLeft] : undefined;
      const editFirst = tokenAtEdit(-maxLeft);
      const editLast = tokenAtEdit(eLen - 1 - maxLeft);
      const rightNext = pTok;
      const score = boundaryScore(leftPrev, editFirst) + boundaryScore(editLast, rightNext);
      if (score > bestScore) {
        bestScore = score;
        bestShift = -maxLeft;
      }
    }

    // Explore right shifts (positive): move matching tokens from start of next+edit to end of prev+edit
    let maxRight = 0;
    while (maxRight < nLen) {
      const nTok = next.tokens[maxRight];
      const eTok = tokenAtEdit(maxRight);
      if (nTok !== eTok || SHIFT_FORBIDDEN_RE.test(nTok)) break;
      maxRight++;
      const leftPrev = nTok;
      const editFirst = tokenAtEdit(maxRight);
      const editLast = tokenAtEdit(eLen - 1 + maxRight);
      const rightNext = maxRight < nLen ? next.tokens[maxRight] : undefined;
      const score = boundaryScore(leftPrev, editFirst) + boundaryScore(editLast, rightNext);
      if (score > bestScore) {
        bestScore = score;
        bestShift = maxRight;
      }
    }

    if (bestShift < 0) {
      const k = -bestShift;
      const moved = prev.tokens.splice(pLen - k, k);
      const rotated = cur.tokens.slice(0, eLen - (k % eLen));
      const rotatedPrefix = cur.tokens.slice(eLen - (k % eLen));
      cur.tokens = rotatedPrefix.concat(rotated);
      next.tokens = moved.concat(next.tokens);
    } else if (bestShift > 0) {
      const k = bestShift;
      const moved = next.tokens.splice(0, k);
      const rot = k % eLen;
      cur.tokens = cur.tokens.slice(rot).concat(cur.tokens.slice(0, rot));
      prev.tokens.push(...moved);
    }
  }
  return normalizeTokenOps(ops);
}

function trimCommonRawBoundaries(h: {
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
  oldText: string;
  newText: string;
}): typeof h | null {
  if (!h.oldText || !h.newText) return h.oldText || h.newText ? h : null;
  const oldToks = tokenizeAcademic(h.oldText);
  const newToks = tokenizeAcademic(h.newText);
  let oldStart = h.oldStart;
  let oldEnd = h.oldEnd;
  let newStart = h.newStart;
  let newEnd = h.newEnd;

  let start = 0;
  while (start < oldToks.length && start < newToks.length && oldToks[start] === newToks[start]) {
    const len = oldToks[start].length;
    oldStart += len;
    newStart += len;
    start++;
  }
  let oEnd = oldToks.length;
  let nEnd = newToks.length;
  while (oEnd > start && nEnd > start && oldToks[oEnd - 1] === newToks[nEnd - 1]) {
    const len = oldToks[oEnd - 1].length;
    oldEnd -= len;
    newEnd -= len;
    oEnd--;
    nEnd--;
  }
  const oldText = oldToks.slice(start, oEnd).join('');
  const newText = newToks.slice(start, nEnd).join('');
  if (!oldText && !newText) return null;
  return { oldStart, oldEnd, newStart, newEnd, oldText, newText };
}

/**
 * Computes exact, lossless RevisionHunks between `baseline` and `current`.
 * Normalizes both CRLF (\r\n) and bare CR (\r) to LF so Windows files and CM6 docs never drift.
 */
export function computeRevisions(rawBaseline: string, rawCurrent: string): RevisionHunk[] {
  const baseline = rawBaseline.replace(/\r\n?/g, '\n');
  const current = rawCurrent.replace(/\r\n?/g, '\n');
  if (baseline === current) return [];

  const lineParts = diffLines(baseline, current);
  const rawHunks: Array<{
    oldStart: number;
    oldEnd: number;
    newStart: number;
    newEnd: number;
    oldText: string;
    newText: string;
  }> = [];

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
      const oldTokens = tokenizeAcademic(blockOld);
      const newTokens = tokenizeAcademic(blockNew);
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

        const hOldTokens: string[] = [];
        const hNewTokens: string[] = [];
        let hOldStart = subOld;
        let hNewStart = subNew;

        while (j < cleanOps.length && cleanOps[j].kind !== 'eq') {
          const cur = cleanOps[j];
          const len = cur.tokens.join('').length;
          if (cur.kind === 'del') {
            hOldTokens.push(...cur.tokens);
            subOld += len;
          } else {
            hNewTokens.push(...cur.tokens);
            subNew += len;
          }
          j++;
        }

        // Only bridge tiny non-delimiter gaps when at least ONE side is already a substitution (del+ins).
        // Prevents turning `del("A") + eq("的") + ins("B")` into `replace("A的", "的B")` or bridging pure inserts!
        while (
          j + 1 < cleanOps.length &&
          cleanOps[j].kind === 'eq' &&
          cleanOps[j + 1].kind !== 'eq'
        ) {
          const bridgeTokens = cleanOps[j].tokens;
          const bridge = bridgeTokens.join('');
          if (bridge.length > 2 || DELIMITER_BRIDGE_RE.test(bridge)) break;

          let nextHasDel = false;
          let nextHasIns = false;
          let k = j + 1;
          while (k < cleanOps.length && cleanOps[k].kind !== 'eq') {
            if (cleanOps[k].kind === 'del') nextHasDel = true;
            else nextHasIns = true;
            k++;
          }
          const leftIsReplace = hOldTokens.length > 0 && hNewTokens.length > 0;
          const rightIsReplace = nextHasDel && nextHasIns;
          if (!leftIsReplace && !rightIsReplace) break;

          hOldTokens.push(...bridgeTokens);
          hNewTokens.push(...bridgeTokens);
          subOld += bridge.length;
          subNew += bridge.length;
          j++;
          while (j < cleanOps.length && cleanOps[j].kind !== 'eq') {
            const cur = cleanOps[j];
            const len = cur.tokens.join('').length;
            if (cur.kind === 'del') {
              hOldTokens.push(...cur.tokens);
              subOld += len;
            } else {
              hNewTokens.push(...cur.tokens);
              subNew += len;
            }
            j++;
          }
        }

        // Mandatory lossless common-prefix & common-suffix trim
        let hOldEnd = subOld;
        let hNewEnd = subNew;
        let trimStart = 0;
        while (
          trimStart < hOldTokens.length &&
          trimStart < hNewTokens.length &&
          hOldTokens[trimStart] === hNewTokens[trimStart]
        ) {
          const len = hOldTokens[trimStart].length;
          hOldStart += len;
          hNewStart += len;
          trimStart++;
        }
        let oldTrimEnd = hOldTokens.length;
        let newTrimEnd = hNewTokens.length;
        while (
          oldTrimEnd > trimStart &&
          newTrimEnd > trimStart &&
          hOldTokens[oldTrimEnd - 1] === hNewTokens[newTrimEnd - 1]
        ) {
          const len = hOldTokens[oldTrimEnd - 1].length;
          hOldEnd -= len;
          hNewEnd -= len;
          oldTrimEnd--;
          newTrimEnd--;
        }

        const hOld = hOldTokens.slice(trimStart, oldTrimEnd).join('');
        const hNew = hNewTokens.slice(trimStart, newTrimEnd).join('');
        if (hOld || hNew) {
          rawHunks.push({
            oldStart: hOldStart,
            oldEnd: hOldEnd,
            newStart: hNewStart,
            newEnd: hNewEnd,
            oldText: hOld,
            newText: hNew,
          });
        }
      }
    } else {
      const trimmed = trimCommonRawBoundaries({
        oldStart: blockOldStart,
        oldEnd: oldCursor,
        newStart: blockNewStart,
        newEnd: newCursor,
        oldText: blockOld,
        newText: blockNew,
      });
      if (trimmed) rawHunks.push(trimmed);
    }
  }

  const lineIndex = buildLineIndex(current);
  return rawHunks.map((h, idx) => {
    const type: RevisionHunk['type'] = h.oldText && h.newText ? 'replace' : h.newText ? 'insert' : 'delete';
    const meta = lookupLineAndHeading(lineIndex, h.newStart);
    const posSig = fnv1aHex(`${idx}:${h.oldStart}:${h.newStart}`);
    const contentSig = hunkContentSignature(h.oldText, h.newText);
    return {
      id: `rev_${idx + 1}_${posSig}_${contentSig}`,
      type,
      ...h,
      lineNumber: meta.lineNumber,
      headingContext: meta.headingContext,
      previewOld: makePreview(h.oldText),
      previewNew: makePreview(h.newText),
    };
  });
}
