import { marked } from 'marked';
import katex from 'katex';
import type { RevisionHunk } from '../shared/diff-engine.js';
import {
  AI_DEFAULT_COLOR,
  buildAuthorColorMap,
  normalizeAuthorName,
  resolveCommentColorKey,
  type CommentColorMode,
  type ReviewerColorKey,
} from './reviewer-colors.js';

export type RevisionHunkUI = RevisionHunk;

export interface CommentReplyUI {
  id: string;
  author: string;
  body: string;
  createdAt: string;
}

export interface ImageAnchorUI {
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

export interface ReviewCommentUI {
  id: string;
  quote: string;
  prefix: string;
  suffix: string;
  headingContext: string;
  lineHint: number;
  body: string;
  author: string;
  category: 'revision' | 'question' | 'citation' | 'polish' | 'praise';
  status: 'open' | 'resolved';
  createdAt: string;
  updatedAt: string;
  replies: CommentReplyUI[];
  imageAnchor?: ImageAnchorUI;
}

export function normalizeImageRef(src: string | undefined | null): string {
  const s = (src || '')
    .trim()
    .replace(/^<|>$/g, '')
    .replace(/\\/g, '/')
    .split(/[?#]/)[0]
    .replace(/^\.\//, '');
  try {
    return decodeURIComponent(s).toLowerCase();
  } catch {
    return s.toLowerCase();
  }
}

export function imageRefsMatch(a: string | undefined | null, b: string | undefined | null): boolean {
  const na = normalizeImageRef(a);
  const nb = normalizeImageRef(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  // Only fall back to basename when at least one side is a bare filename (e.g. Obsidian ![[fig.png]])
  // so exp1/loss.png NEVER cross-contaminates exp2/loss.png!
  if (!na.includes('/') || !nb.includes('/')) {
    const ba = na.split('/').pop() || '';
    const bb = nb.split('/').pop() || '';
    return Boolean(ba && ba === bb);
  }
  return false;
}

export function describeImageRegionUi(anchor: ImageAnchorUI, lang: 'zh-CN' | 'en' = 'zh-CN'): string {
  if (anchor.kind === 'rect' && anchor.w <= 0.001 && anchor.h <= 0.001) {
    return lang === 'en' ? 'Full figure' : '整图';
  }
  const cx = anchor.kind === 'point' ? anchor.x : anchor.x + anchor.w / 2;
  const cy = anchor.kind === 'point' ? anchor.y : anchor.y + anchor.h / 2;
  const col = cx < 0.33 ? 0 : cx > 0.67 ? 2 : 1;
  const row = cy < 0.33 ? 0 : cy > 0.67 ? 2 : 1;
  if (lang === 'en') {
    return [
      ['Top-Left', 'Top-Center', 'Top-Right'],
      ['Mid-Left', 'Center', 'Mid-Right'],
      ['Bottom-Left', 'Bottom-Center', 'Bottom-Right'],
    ][row][col];
  }
  return [
    ['左上区域', '中上区域', '右上区域'],
    ['左侧区域', '中央区域', '右侧区域'],
    ['左下区域', '中下区域', '右下区域'],
  ][row][col];
}

export interface BibEntryUI {
  key: string;
  type: string;
  author: string;
  shortAuthor: string;
  title: string;
  year: string;
  venue: string;
}

export interface TocHeading {
  id: string;
  level: number;
  text: string;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const FORBIDDEN_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'IFRAME',
  'OBJECT',
  'EMBED',
  'FORM',
  'INPUT',
  'TEXTAREA',
  'BUTTON',
  'SELECT',
  'META',
  'LINK',
  'BASE',
  'AUDIO',
  'VIDEO',
  'SOURCE',
  'TEMPLATE',
]);

/**
 * Strict DOM sanitizer for rendered Markdown HTML (defense-in-depth against raw HTML XSS,
 * inline event handlers, javascript: URLs, <style> hijacking, and DOM clobbering).
 * Preserves academic HTML, KaTeX spans/MathML/SVG, safe data:image URIs, and Track Changes tags.
 */
export function sanitizeRenderedHtml(rawHtml: string): string {
  if (typeof document === 'undefined') return rawHtml;
  const tpl = document.createElement('template');
  tpl.innerHTML = rawHtml;

  const walk = (root: Node) => {
    const children = Array.from(root.childNodes);
    for (const node of children) {
      if (node.nodeType === Node.COMMENT_NODE) {
        node.parentNode?.removeChild(node);
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const el = node as Element;
      const tag = el.tagName.toUpperCase();
      if (FORBIDDEN_TAGS.has(tag)) {
        el.parentNode?.removeChild(el);
        continue;
      }

      // Scrub dangerous attributes
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        const val = attr.value.trim();
        if (name.startsWith('on') || name === 'srcdoc' || name === 'formaction') {
          el.removeAttribute(attr.name);
          continue;
        }
        if (name === 'href' || name === 'xlink:href') {
          if (!/^(https?:|mailto:|#)/i.test(val)) {
            el.removeAttribute(attr.name);
          }
          continue;
        }
        if (name === 'src') {
          if (!/^data:image\/(png|jpeg|jpg|gif|webp|svg\+xml|bmp);base64,/i.test(val) && !/^blob:/i.test(val)) {
            el.removeAttribute(attr.name);
          }
          continue;
        }
        // Allow data-pending-src / data-img-width for lazy local image hydration
        if (name === 'data-pending-src' || name === 'data-img-width') {
          continue;
        }
        // Prevent DOM clobbering of host UI element IDs: only allow our own sec-* / mdr-fn-* IDs
        if (name === 'id' && !/^(sec-\d+|mdr-fn-[A-Za-z0-9_-]+)$/.test(val)) {
          el.removeAttribute(attr.name);
        }
        if (name === 'name') {
          el.removeAttribute(attr.name);
        }
      }

      walk(el);
    }
  };

  walk(tpl.content);
  return tpl.innerHTML;
}

function wrapSegmentLines(text: string, tag: 'del' | 'ins', revId: string): string {
  if (!text) return '';
  const cls = tag === 'del' ? 'tc-del' : 'tc-ins';

  if (!text.includes('\n') && !text.includes('|')) {
    return `<${tag} class="${cls}" data-rev-id="${revId}">${text}</${tag}>`;
  }

  const lines = text.split('\n');
  let insideFence = false;
  return lines
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
        insideFence = !insideFence;
        return line;
      }
      if (insideFence) return line;
      if (trimmed === '$$' || trimmed === '\\[' || trimmed === '\\]') return line;
      if (/^\|?[\s:|-]+\|?$/.test(trimmed) && trimmed.includes('|') && trimmed.includes('-')) {
        return tag === 'del' ? '' : line;
      }
      if (trimmed.includes('|') && !trimmed.startsWith('>') && !trimmed.startsWith('#')) {
        const hasOuter = trimmed.startsWith('|') && trimmed.endsWith('|');
        const inner = (hasOuter ? trimmed.slice(1, -1) : trimmed).split('|');
        const wrappedCells = inner.map((cell) => {
          const ct = cell.trim();
          if (!ct) return cell;
          return ` <${tag} class="${cls}" data-rev-id="${revId}">${ct}</${tag}> `;
        });
        return hasOuter ? `|${wrappedCells.join('|')}|` : wrappedCells.join('|');
      }
      const blockPrefix = line.match(/^(\s*(?:#{1,6}\s+|>\s+|[-*+]\s+|\d+\.\s+))(.*)$/);
      if (blockPrefix) {
        const [, prefix, rest] = blockPrefix;
        if (!rest.trim()) return line;
        return `${prefix}<${tag} class="${cls}" data-rev-id="${revId}">${rest}</${tag}>`;
      }
      return `<${tag} class="${cls}" data-rev-id="${revId}">${line}</${tag}>`;
    })
    .join('\n');
}

export function buildTrackChangesMarkdown(currentFull: string, revisions: RevisionHunkUI[]): string {
  if (!revisions.length) return currentFull;

  const fmMatch = currentFull.match(/^---\n([\s\S]*?)\n---\n?/);
  const fmEnd = fmMatch && /^[A-Za-z0-9_-]+\s*:/m.test(fmMatch[1]) ? fmMatch[0].length : 0;

  let result = '';
  let cursor = 0;

  for (const h of revisions) {
    if (h.newEnd <= fmEnd) continue;
    const start = Math.max(h.newStart, cursor);
    if (start > cursor) {
      result += currentFull.slice(cursor, start);
    }
    if (h.oldText) {
      result += wrapSegmentLines(h.oldText, 'del', h.id);
    }
    if (h.newText) {
      result += wrapSegmentLines(h.newText, 'ins', h.id);
    }
    cursor = Math.max(cursor, h.newEnd);
  }
  if (cursor < currentFull.length) {
    result += currentFull.slice(cursor);
  }
  return result;
}

export function stripFrontmatter(md: string): string {
  const m = md.match(/^---\n([\s\S]*?)\n---\n?/);
  if (m && /^[A-Za-z0-9_-]+\s*:/m.test(m[1])) {
    return md.slice(m[0].length);
  }
  return md;
}

export function renderAcademicMarkdown(
  rawMd: string,
  bibliography: Record<string, BibEntryUI>,
  images: Record<string, string>,
): { html: string; toc: TocHeading[] } {
  const fmMatch = rawMd.match(/^---\n([\s\S]*?)\n---\n?/);
  const hasFm = Boolean(fmMatch && /^[A-Za-z0-9_-]+\s*:/m.test(fmMatch[1]));
  const body = hasFm ? rawMd.slice(fmMatch![0].length) : rawMd;
  const startLine = hasFm ? 1 + (fmMatch![0].match(/\n/g)?.length ?? 0) : 1;

  // 1. Stash fenced code blocks FIRST (supports 3+ backticks/tildes with matching length) so code samples are never mangled!
  const codePlaceholders: string[] = [];
  let text = body.replace(/^([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\2[ \t]*$/gm, (m) => {
    const idx = codePlaceholders.length;
    codePlaceholders.push(m);
    return `@@MDRCODEBLOCK_${idx}@@`;
  });

  // 2. Stash inline code spans before image/footnote/math transforms
  const inlineCodePlaceholders: string[] = [];
  text = text.replace(/`[^`\n]+`/g, (m) => {
    const idx = inlineCodePlaceholders.length;
    inlineCodePlaceholders.push(m);
    return `@@MDRINLINECODE_${idx}@@`;
  });

  // 3. Normalize Obsidian wikilink images ![[file.png]] and HTML <img> outside code blocks
  text = text
    .replace(/!\[\[([^\]|\n]+?)(?:\|([^\]]*))?\]\]/g, (_, target, extra) => {
      const cleanSrc = target.trim();
      const alt = extra && !/^\d+(?:px|%)?$/.test(extra.trim()) ? extra.trim() : '';
      return `![${alt}](<${cleanSrc}>)`;
    })
    .replace(/(!\[[^\]]*\]\((?:<[^>\n]+>|[^\n)]+?)\))\{[^}\n]*\}/g, '$1')
    .replace(/<img\b([^>]*)\bsrc\s*=\s*["']([^"']+)["']([^>]*)\/?>/gi, (full, pre, rawSrc, post) => {
      const src = rawSrc.trim();
      if (/^(data:image\/|blob:)/i.test(src)) return full;
      const attrs = `${pre} ${post}`;
      const altM = attrs.match(/\balt\s*=\s*["']([^"']*)["']/i);
      const widthM = attrs.match(/\bwidth\s*=\s*["']?([^"'\s>]+)["']?/i);
      const alt = altM ? altM[1] : '';
      const widthAttr = widthM ? ` data-img-width="${escapeHtml(widthM[1])}"` : '';
      const cached = images[src];
      if (cached) {
        return `<figure class="mdr-figure" data-fig-src="${escapeHtml(src)}"><div class="mdr-fig-stage" data-fig-src="${escapeHtml(src)}"><img src="${escapeHtml(cached)}" data-raw-src="${escapeHtml(src)}" alt="${escapeHtml(alt)}"${widthAttr} /><div class="mdr-fig-overlays" data-fig-overlays="${escapeHtml(src)}"></div></div>${alt ? `<figcaption>${escapeHtml(alt)}</figcaption>` : ''}</figure>`;
      }
      return `<figure class="mdr-figure mdr-figure-loading" data-fig-src="${escapeHtml(src)}"><div class="mdr-fig-stage" data-fig-src="${escapeHtml(src)}"><img data-pending-src="${escapeHtml(src)}" data-raw-src="${escapeHtml(src)}" alt="${escapeHtml(alt)}"${widthAttr} /><div class="mdr-fig-overlays" data-fig-overlays="${escapeHtml(src)}"></div></div><div class="mdr-figure-placeholder">正在加载图片：${escapeHtml(alt || src)}</div>${alt ? `<figcaption>${escapeHtml(alt)}</figcaption>` : ''}</figure>`;
    });

  // 4. Extract footnote definitions outside code blocks
  const footnoteDefs = new Map<string, string>();
  text = text.replace(/^\[\^([^\]]+)\]:\s*(.+)$/gm, (_, id, defText) => {
    footnoteDefs.set(id.trim(), defText.trim());
    return '';
  });

  const mathPlaceholders: string[] = [];
  const mathExtraLines: number[] = [];
  const stashMath = (expr: string, displayMode: boolean, rawMatch?: string): string => {
    const idx = mathPlaceholders.length;
    let rendered = '';
    try {
      rendered = katex.renderToString(expr.trim(), {
        displayMode,
        throwOnError: false,
        strict: 'ignore',
        trust: false,
      });
    } catch {
      rendered = `<code class="mdr-math-err">${escapeHtml(expr)}</code>`;
    }
    const wrapper = displayMode
      ? `<div class="mdr-math-display">${rendered}</div>`
      : `<span class="mdr-math-inline">${rendered}</span>`;
    mathPlaceholders.push(wrapper);
    mathExtraLines.push(rawMatch ? (rawMatch.match(/\n/g)?.length ?? 0) : 0);
    return `@@MDRMATH_${idx}@@`;
  };

  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (full, expr) => stashMath(expr, true, full));
  text = text.replace(/\\\[([\s\S]+?)\\\]/g, (full, expr) => stashMath(expr, true, full));
  text = text.replace(
    /\\begin\{(equation\*?|align\*?|gather\*?|multline\*?|eqnarray\*?)\}([\s\S]+?)\\end\{\1\}/g,
    (full) => stashMath(full, true, full),
  );
  text = text.replace(/\\\(([^\n]+?)\\\)/g, (full, expr) => stashMath(expr, false, full));
  // Inline math $...$ (avoid currency like $500万 or $50-$100)
  text = text.replace(/(?<!\\)\$(?!\s)([^\n$]+?)(?<!\s)\$(?!\d)/g, (full, expr) => {
    if (/^\d+(?:[.,]\d+)?$/.test(expr.trim())) return full;
    return stashMath(expr, false, full);
  });

  const citePlaceholders: string[] = [];
  text = text.replace(/\[((?:@[A-Za-z0-9_.:-]+(?:\s*;\s*)?)+)\]/g, (_, inner) => {
    const keys = inner
      .split(';')
      .map((s: string) => s.trim().replace(/^@/, ''))
      .filter(Boolean);
    const chips = keys.map((k: string) => {
      const entry = bibliography[k];
      if (entry) {
        const label = `${entry.shortAuthor}${entry.year ? ', ' + entry.year : ''}`;
        const tip = [entry.author, entry.title, entry.venue, entry.year].filter(Boolean).join(' · ');
        return `<span class="mdr-cite" data-cite-key="${escapeHtml(k)}" title="${escapeHtml(tip)}">${escapeHtml(label)}</span>`;
      }
      return `<span class="mdr-cite mdr-cite-raw" data-cite-key="${escapeHtml(k)}" title="Citation key: @${escapeHtml(k)}">${escapeHtml(k)}</span>`;
    });
    const idx = citePlaceholders.length;
    citePlaceholders.push(`<span class="mdr-cite-group">(${chips.join('; ')})</span>`);
    return `@@MDRCITE_${idx}@@`;
  });

  const usedFootnotes: string[] = [];
  text = text.replace(/\[\^([^\]]+)\]/g, (_, rawId) => {
    const id = rawId.trim();
    if (!usedFootnotes.includes(id)) usedFootnotes.push(id);
    const num = usedFootnotes.indexOf(id) + 1;
    return `<sup class="mdr-fn-ref"><a href="#mdr-fn-${escapeHtml(id)}" data-fn-id="${escapeHtml(id)}">[${num}]</a></sup>`;
  });

  text = text.replace(/@@MDRINLINECODE_(\d+)@@/g, (_, idx) => inlineCodePlaceholders[Number(idx)] ?? '');
  text = text.replace(/@@MDRCODEBLOCK_(\d+)@@/g, (_, idx) => codePlaceholders[Number(idx)] ?? '');

  const toc: TocHeading[] = [];
  const renderer = new marked.Renderer();
  let headingCounter = 0;

  const lineAttr = (tok: unknown): string => {
    const ln = (tok as { _srcLine?: number } | null)?._srcLine;
    return typeof ln === 'number' && ln > 0 ? ` data-src-line="${ln}"` : '';
  };

  renderer.heading = function (tok) {
    const rendered = this.parser.parseInline(tok.tokens);
    const plain = rendered.replace(/<[^>]+>/g, '').replace(/@@MDR\w+_\d+@@/g, '').trim();
    const id = `sec-${++headingCounter}`;
    toc.push({ id, level: tok.depth, text: plain });
    return `<h${tok.depth} id="${id}" class="mdr-heading"${lineAttr(tok)}>${rendered}</h${tok.depth}>\n`;
  };

  renderer.paragraph = function (tok) {
    return `<p${lineAttr(tok)}>${this.parser.parseInline(tok.tokens)}</p>\n`;
  };

  renderer.blockquote = function (tok) {
    const bodyHtml = this.parser.parse(tok.tokens);
    return `<blockquote${lineAttr(tok)}>\n${bodyHtml}</blockquote>\n`;
  };

  renderer.code = function (tok) {
    const base = marked.Renderer.prototype.code.call(this, tok);
    const attr = lineAttr(tok);
    return attr ? `<div class="mdr-block-line"${attr}>${base}</div>\n` : base;
  };

  renderer.table = function (tok) {
    const base = marked.Renderer.prototype.table.call(this, tok);
    const attr = lineAttr(tok);
    return `<div class="mdr-block-line"${attr}><div class="mdr-table-scroll">${base}</div></div>\n`;
  };

  renderer.listitem = function (item) {
    const base = marked.Renderer.prototype.listitem.call(this, item);
    const attr = lineAttr(item);
    return attr ? base.replace(/^<li\b/, `<li${attr}`) : base;
  };

  renderer.image = function ({ href, title, text: alt }) {
    const rawHref = (href || '').trim();
    const resolved = (rawHref && (images[rawHref] || images[decodeURIComponentSafe(rawHref)])) || rawHref;
    const isSafe = /^(data:image\/|blob:)/i.test(resolved);
    if (!isSafe) {
      if (!rawHref || /^https?:\/\//i.test(rawHref)) {
        return `<figure class="mdr-figure mdr-figure-missing"><div class="mdr-figure-placeholder">离线策略未加载远程图片：${escapeHtml(alt || rawHref)}</div>${alt ? `<figcaption>${escapeHtml(alt)}</figcaption>` : ''}</figure>`;
      }
      return `<figure class="mdr-figure mdr-figure-loading" data-fig-src="${escapeHtml(rawHref)}"><div class="mdr-fig-stage" data-fig-src="${escapeHtml(rawHref)}"><img data-pending-src="${escapeHtml(rawHref)}" data-raw-src="${escapeHtml(rawHref)}" alt="${escapeHtml(alt || '')}" ${title ? `title="${escapeHtml(title)}"` : ''} /><div class="mdr-fig-overlays" data-fig-overlays="${escapeHtml(rawHref)}"></div></div><div class="mdr-figure-placeholder">正在加载图片：${escapeHtml(alt || rawHref)}</div>${alt ? `<figcaption>${escapeHtml(alt)}</figcaption>` : ''}</figure>`;
    }
    return `<figure class="mdr-figure" data-fig-src="${escapeHtml(rawHref)}"><div class="mdr-fig-stage" data-fig-src="${escapeHtml(rawHref)}"><img src="${escapeHtml(resolved)}" data-raw-src="${escapeHtml(rawHref)}" alt="${escapeHtml(alt || '')}" ${title ? `title="${escapeHtml(title)}"` : ''} /><div class="mdr-fig-overlays" data-fig-overlays="${escapeHtml(rawHref)}"></div></div>${alt ? `<figcaption>${escapeHtml(alt)}</figcaption>` : ''}</figure>`;
  };

  // Compute exact 1-based Markdown source line numbers for each top-level block and list item
  const countSourceLines = (raw: string): number => {
    let n = 0;
    for (let i = 0; i < raw.length; i++) if (raw.charCodeAt(i) === 10) n++;
    raw.replace(/@@MDRMATH_(\d+)@@/g, (_, idx) => {
      n += mathExtraLines[Number(idx)] || 0;
      return '';
    });
    return n;
  };

  const tokens = marked.lexer(text, { gfm: true, breaks: false });
  let curLine = startLine;
  for (const tok of tokens) {
    const raw = (tok as { raw?: string }).raw || '';
    if (tok.type === 'space') {
      curLine += countSourceLines(raw);
      continue;
    }
    const leadNl = raw.match(/^\n+/)?.[0].length ?? 0;
    (tok as unknown as { _srcLine?: number })._srcLine = curLine + leadNl;
    if (tok.type === 'list' && Array.isArray((tok as { items?: Array<{ raw?: string }> }).items)) {
      let itemLine = curLine + leadNl;
      for (const item of (tok as { items: Array<{ raw?: string; _srcLine?: number }> }).items) {
        item._srcLine = itemLine;
        itemLine += countSourceLines(item.raw || '');
      }
    }
    curLine += countSourceLines(raw);
  }

  let html = marked.parser(tokens, {
    gfm: true,
    breaks: false,
    renderer,
  });

  html = html.replace(/@@MDRMATH_(\d+)@@/g, (_, idx) => mathPlaceholders[Number(idx)] ?? '');
  html = html.replace(/@@MDRCITE_(\d+)@@/g, (_, idx) => citePlaceholders[Number(idx)] ?? '');
  // Contain any raw HTML <table> not produced by renderer.table in a horizontal scroller
  html = html.replace(/(?<!<div class="mdr-table-scroll">)<table\b[\s\S]*?<\/table>/gi, (tbl) => `<div class="mdr-table-scroll">${tbl}</div>`);

  if (usedFootnotes.length > 0 && footnoteDefs.size > 0) {
    const items = usedFootnotes
      .map((id, idx) => {
        const rawDef = footnoteDefs.get(id) || '(未找到脚注定义)';
        // Render inline math and Markdown formatting inside footnote definitions
        const fnWithMath = rawDef
          .replace(/\\\(([^\n]+?)\\\)/g, (_, expr) => stashMath(expr, false))
          .replace(/(?<!\\)\$(?!\s)([^\n$]+?)(?<!\s)\$(?!\d)/g, (full, expr) =>
            /^\d+(?:[.,]\d+)?$/.test(expr.trim()) ? full : stashMath(expr, false),
          );
        const defHtml = (marked.parseInline(fnWithMath, { gfm: true }) as string).replace(
          /@@MDRMATH_(\d+)@@/g,
          (_, mIdx) => mathPlaceholders[Number(mIdx)] ?? '',
        );
        return `<li id="mdr-fn-${escapeHtml(id)}"><span class="mdr-fn-num">[${idx + 1}]</span> ${defHtml}</li>`;
      })
      .join('');
    html += `<section class="mdr-footnotes"><h4>注释 / Footnotes</h4><ol>${items}</ol></section>`;
  }

  return { html: sanitizeRenderedHtml(html), toc };
}

interface TextRun {
  node: Text;
  start: number;
  end: number;
}

function collectTextRuns(root: HTMLElement, skipDeleted: boolean): { fullText: string; runs: TextRun[] } {
  const runs: TextRun[] = [];
  let fullText = '';
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (skipDeleted && parent.closest('.tc-del')) return NodeFilter.FILTER_REJECT;
      if (parent.closest('.katex-mathml')) return NodeFilter.FILTER_REJECT;
      if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let current: Node | null;
  while ((current = walker.nextNode())) {
    const textNode = current as Text;
    const len = textNode.nodeValue?.length || 0;
    if (len === 0) continue;
    runs.push({ node: textNode, start: fullText.length, end: fullText.length + len });
    fullText += textNode.nodeValue || '';
  }
  return { fullText, runs };
}

function findBestQuoteSpan(
  fullText: string,
  quote: string,
  prefix: string,
  suffix: string,
): { start: number; end: number } | null {
  const candidates = [quote.trim(), quote.replace(/\*{1,3}|`|(?<!\w)_{1,2}(?!\w)/g, '').trim()].filter(Boolean);

  for (const q of candidates) {
    const positions: number[] = [];
    let searchFrom = 0;
    while (searchFrom < fullText.length) {
      const idx = fullText.indexOf(q, searchFrom);
      if (idx === -1) break;
      positions.push(idx);
      searchFrom = idx + 1;
    }

    if (positions.length === 1) {
      return { start: positions[0], end: positions[0] + q.length };
    }

    if (positions.length > 1) {
      let bestPos = positions[0];
      let bestScore = -1;
      const cleanPre = (prefix || '').slice(-24);
      const cleanSuf = (suffix || '').slice(0, 24);
      for (const pos of positions) {
        let score = 0;
        const before = fullText.slice(Math.max(0, pos - 30), pos);
        const after = fullText.slice(pos + q.length, pos + q.length + 30);
        if (cleanPre && before.includes(cleanPre.slice(-12))) score += 2;
        if (cleanSuf && after.includes(cleanSuf.slice(0, 12))) score += 2;
        if (score > bestScore) {
          bestScore = score;
          bestPos = pos;
        }
      }
      return { start: bestPos, end: bestPos + q.length };
    }
  }

  return null;
}

function findDeletedAnchorOffsetInPlainText(
  fullText: string,
  prefix: string,
  suffix: string,
): number | null {
  const cleanPre = (prefix || '').replace(/\*{1,3}|`|(?<!\w)_{1,2}(?!\w)/g, '').trim();
  const cleanSuf = (suffix || '').replace(/\*{1,3}|`|(?<!\w)_{1,2}(?!\w)/g, '').trim();

  const preLens = [24, 16, 10, 6];
  const sufLens = [24, 16, 10, 6];

  let bestPreEnd: number | null = null;
  let bestSufStart: number | null = null;

  for (const pl of preLens) {
    if (cleanPre.length < Math.min(pl, 5)) continue;
    const needle = cleanPre.slice(-pl);
    const idx = fullText.indexOf(needle);
    if (idx !== -1) {
      bestPreEnd = idx + needle.length;
      for (const sl of sufLens) {
        if (cleanSuf.length < Math.min(sl, 5)) continue;
        const sNeedle = cleanSuf.slice(0, sl);
        const sIdx = fullText.indexOf(sNeedle, Math.max(0, bestPreEnd - 4));
        if (sIdx !== -1 && sIdx - bestPreEnd <= 280) {
          return bestPreEnd;
        }
      }
      break;
    }
  }

  for (const sl of sufLens) {
    if (cleanSuf.length < Math.min(sl, 5)) continue;
    const sNeedle = cleanSuf.slice(0, sl);
    const sIdx = fullText.indexOf(sNeedle);
    if (sIdx !== -1) {
      bestSufStart = sIdx;
      break;
    }
  }

  if (bestPreEnd !== null) return bestPreEnd;
  if (bestSufStart !== null) return bestSufStart;
  return null;
}

const DEL_PIN_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><line x1="9" y1="9" x2="15" y2="15"/><line x1="15" y1="9" x2="9" y2="15"/></svg>';

export interface ApplyCommentsResult {
  anchoredIds: Set<string>;
  deletedPinIds: Set<string>;
  anchorOrder: Map<string, number>;
}

export const FIG_REFRESH_SVG =
  '<svg class="ico ico-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>';
export const FIG_ANNOTATE_SVG =
  '<svg class="ico ico-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" stroke-dasharray="4 2"/><path d="M12 8v8"/><path d="M8 12h8"/></svg>';
export const FIG_SOURCE_SVG =
  '<svg class="ico ico-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>';

export function enhanceReadModeFigures(
  container: HTMLElement,
  labels: { refreshTitle: string; annotateLabel: string; annotateTitle: string },
) {
  const stages = Array.from(container.querySelectorAll<HTMLElement>('.mdr-fig-stage[data-fig-src]'));
  for (const stage of stages) {
    if (stage.querySelector('.mdr-fig-actions')) continue;
    const rawSrc = stage.dataset.figSrc || '';
    if (!rawSrc) continue;
    const bar = document.createElement('div');
    bar.className = 'mdr-fig-actions';
    bar.innerHTML = `
      <button type="button" class="mdr-fig-btn" data-fig-refresh="${escapeHtml(rawSrc)}" title="${escapeHtml(labels.refreshTitle)}">${FIG_REFRESH_SVG}</button>
      <button type="button" class="mdr-fig-btn" data-fig-annotate="${escapeHtml(rawSrc)}" title="${escapeHtml(labels.annotateTitle)}">${FIG_ANNOTATE_SVG}<span>${escapeHtml(labels.annotateLabel)}</span></button>
    `;
    stage.appendChild(bar);
  }
}

export function applyCommentHighlights(
  container: HTMLElement,
  comments: ReviewCommentUI[],
  showResolved: boolean,
  activeCommentId: string | null,
  colorOptions?: {
    mode?: CommentColorMode;
    reviewerColors?: Record<string, string>;
    aiReviewerColor?: ReviewerColorKey;
    authorFilter?: string | null;
  },
): ApplyCommentsResult {
  const anchoredIds = new Set<string>();
  const deletedPinIds = new Set<string>();
  const anchorOrder = new Map<string, number>();
  const mode = colorOptions?.mode || 'author';
  const customColors = colorOptions?.reviewerColors || {};
  const aiColor = colorOptions?.aiReviewerColor || AI_DEFAULT_COLOR;
  const authorFilter = colorOptions?.authorFilter || null;
  const authorColorMap = buildAuthorColorMap(
    comments.map((c) => c.author),
    customColors,
    aiColor,
  );
  const visible = comments.filter(
    (c) =>
      (showResolved || c.status === 'open') &&
      (!authorFilter || normalizeAuthorName(c.author) === authorFilter),
  );

  const getColorKey = (comment: ReviewCommentUI) =>
    resolveCommentColorKey(comment, mode, authorColorMap, customColors, aiColor);

  const createDeletedPin = (comment: ReviewCommentUI): HTMLSpanElement => {
    const colorKey = getColorKey(comment);
    const pin = document.createElement('span');
    pin.className =
      `mdr-del-pin mdr-del-rc-${colorKey}` +
      (activeCommentId === comment.id ? ' is-active' : '');
    pin.dataset.commentId = comment.id;
    pin.title = `原批注文字已删除：“${(comment.quote || '').slice(0, 80)}”`;
    pin.innerHTML = DEL_PIN_SVG;
    return pin;
  };

  // Clear any prior figure overlays in Read mode
  container.querySelectorAll('.mdr-fig-overlays').forEach((el) => {
    el.innerHTML = '';
  });
  const figOverlayCounts = new Map<HTMLElement, number>();
  const figStages = Array.from(container.querySelectorAll<HTMLElement>('.mdr-fig-stage[data-fig-src]'));

  for (const comment of visible) {
    // Handle Figure Region / Point Annotations directly on their .mdr-fig-stage!
    if (comment.imageAnchor?.src) {
      const stage = figStages.find((st) => imageRefsMatch(st.dataset.figSrc, comment.imageAnchor!.src));
      if (stage) {
        const overlayHost = stage.querySelector<HTMLElement>('.mdr-fig-overlays') || stage;
        const idx = (figOverlayCounts.get(stage) || 0) + 1;
        figOverlayCounts.set(stage, idx);
        const a = comment.imageAnchor;
        const colorKey = getColorKey(comment);
        const el = document.createElement('div');
        const isActive = activeCommentId === comment.id;
        if (a.kind === 'point' || (a.w <= 0.001 && a.h <= 0.001)) {
          el.className = `mdr-fig-point mdr-fig-rc-${colorKey}${isActive ? ' is-active' : ''}${comment.status === 'resolved' ? ' is-resolved' : ''}`;
          el.style.left = `${(a.x * 100).toFixed(2)}%`;
          el.style.top = `${(a.y * 100).toFixed(2)}%`;
          el.innerHTML = `<span class="mdr-fig-badge">${idx}</span>`;
        } else {
          el.className = `mdr-fig-box mdr-fig-rc-${colorKey}${isActive ? ' is-active' : ''}${comment.status === 'resolved' ? ' is-resolved' : ''}`;
          el.style.left = `${(a.x * 100).toFixed(2)}%`;
          el.style.top = `${(a.y * 100).toFixed(2)}%`;
          el.style.width = `${(a.w * 100).toFixed(2)}%`;
          el.style.height = `${(a.h * 100).toFixed(2)}%`;
          el.innerHTML = `<span class="mdr-fig-badge">${idx}</span>`;
        }
        el.dataset.commentId = comment.id;
        el.dataset.figSrc = a.src;
        el.title = `${comment.author}: ${comment.body.slice(0, 120)}`;
        overlayHost.appendChild(el);
        anchoredIds.add(comment.id);
        anchorOrder.set(comment.id, Math.max(1, (comment.lineHint || 1) * 40 + idx));
        continue;
      }
    }
    let { fullText, runs } = collectTextRuns(container, true);
    let span = findBestQuoteSpan(fullText, comment.quote, comment.prefix, comment.suffix);
    if (!span) {
      ({ fullText, runs } = collectTextRuns(container, false));
      span = findBestQuoteSpan(fullText, comment.quote, comment.prefix, comment.suffix);
    }

    if (span) {
      anchoredIds.add(comment.id);
      anchorOrder.set(comment.id, span.start);

      const intersecting = runs.filter((r) => r.end > span!.start && r.start < span!.end);
      for (let i = intersecting.length - 1; i >= 0; i--) {
        const run = intersecting[i];
        const localStart = Math.max(0, span.start - run.start);
        const localEnd = Math.min(run.end - run.start, span.end - run.start);
        if (localStart >= localEnd) continue;

        const textNode = run.node;
        if (!textNode.parentNode) continue;

        const fullVal = textNode.nodeValue || '';
        const beforeText = fullVal.slice(0, localStart);
        const matchText = fullVal.slice(localStart, localEnd);
        const afterText = fullVal.slice(localEnd);

        const frag = document.createDocumentFragment();
        if (beforeText) frag.appendChild(document.createTextNode(beforeText));

        const mark = document.createElement('mark');
        const colorKey = getColorKey(comment);
        mark.className =
          `mdr-hl mdr-rc-${colorKey}` +
          (comment.status === 'resolved' ? ' mdr-hl-resolved' : '') +
          (activeCommentId === comment.id ? ' is-active' : '');
        mark.dataset.commentId = comment.id;
        mark.textContent = matchText;
        frag.appendChild(mark);

        if (afterText) frag.appendChild(document.createTextNode(afterText));
        textNode.parentNode.replaceChild(frag, textNode);
      }
      continue;
    }

    // Deleted-text anchor recovery: stitch prefix/suffix -> heading -> fallback block so connector NEVER breaks!
    ({ fullText, runs } = collectTextRuns(container, true));
    const delOff = findDeletedAnchorOffsetInPlainText(fullText, comment.prefix, comment.suffix);
    let inserted = false;
    if (delOff !== null && runs.length > 0) {
      const targetRun = runs.find((r) => delOff >= r.start && delOff <= r.end) || runs[runs.length - 1];
      if (targetRun?.node.parentNode) {
        const localOff = Math.max(0, Math.min((targetRun.node.nodeValue || '').length, delOff - targetRun.start));
        const val = targetRun.node.nodeValue || '';
        const frag = document.createDocumentFragment();
        if (localOff > 0) frag.appendChild(document.createTextNode(val.slice(0, localOff)));
        frag.appendChild(createDeletedPin(comment));
        if (localOff < val.length) frag.appendChild(document.createTextNode(val.slice(localOff)));
        targetRun.node.parentNode.replaceChild(frag, targetRun.node);
        anchoredIds.add(comment.id);
        deletedPinIds.add(comment.id);
        anchorOrder.set(comment.id, delOff);
        inserted = true;
      }
    }

    if (!inserted) {
      let targetEl: HTMLElement | null = null;
      if (comment.headingContext) {
        const headings = Array.from(container.querySelectorAll<HTMLElement>('.mdr-heading'));
        targetEl = headings.find((h) => (h.textContent || '').trim() === comment.headingContext.trim()) || null;
      }
      if (!targetEl) {
        const blocks = Array.from(container.querySelectorAll<HTMLElement>('p, li, blockquote, h1, h2, h3, h4'));
        if (blocks.length > 0) {
          const idx = Math.max(0, Math.min(blocks.length - 1, Math.floor((comment.lineHint || 1) / 3)));
          targetEl = blocks[idx];
        }
      }
      if (targetEl) {
        targetEl.appendChild(createDeletedPin(comment));
        anchoredIds.add(comment.id);
        deletedPinIds.add(comment.id);
        anchorOrder.set(comment.id, Math.max(0, (comment.lineHint || 1) * 40));
      }
    }
  }

  return { anchoredIds, deletedPinIds, anchorOrder };
}

export function clearSearchHighlightsInContainer(container: HTMLElement): void {
  const marks = Array.from(container.querySelectorAll<HTMLElement>('mark.mdr-search-hl'));
  for (const m of marks) {
    const parent = m.parentNode;
    if (!parent) continue;
    parent.replaceChild(document.createTextNode(m.textContent || ''), m);
    parent.normalize();
  }
}

export function applySearchHighlightsInContainer(
  container: HTMLElement,
  regex: RegExp | null,
  activeIndex: number,
): HTMLElement[] {
  clearSearchHighlightsInContainer(container);
  if (!regex) return [];

  const { fullText, runs } = collectTextRuns(container, true);
  const matches: Array<{ start: number; end: number }> = [];
  const re = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : regex.flags + 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(fullText)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex++;
      continue;
    }
    matches.push({ start: m.index, end: m.index + m[0].length });
    if (matches.length >= 2000) break;
  }
  if (matches.length === 0) return [];

  const createdByMatch: Array<HTMLElement | null> = new Array(matches.length).fill(null);

  for (let mi = matches.length - 1; mi >= 0; mi--) {
    const sp = matches[mi];
    const intersecting = runs.filter((r) => r.end > sp.start && r.start < sp.end);
    for (let ri = intersecting.length - 1; ri >= 0; ri--) {
      const run = intersecting[ri];
      const localStart = Math.max(0, sp.start - run.start);
      const localEnd = Math.min(run.end - run.start, sp.end - run.start);
      if (localStart >= localEnd || !run.node.parentNode) continue;
      const val = run.node.nodeValue || '';
      const frag = document.createDocumentFragment();
      if (localStart > 0) frag.appendChild(document.createTextNode(val.slice(0, localStart)));
      const mark = document.createElement('mark');
      mark.className = `mdr-search-hl${mi === activeIndex ? ' is-active' : ''}`;
      mark.textContent = val.slice(localStart, localEnd);
      if (!createdByMatch[mi]) createdByMatch[mi] = mark;
      frag.appendChild(mark);
      if (localEnd < val.length) frag.appendChild(document.createTextNode(val.slice(localEnd)));
      run.node.parentNode.replaceChild(frag, run.node);
    }
  }

  return createdByMatch.filter((el): el is HTMLElement => Boolean(el));
}

export function annotateRevisionBlocks(container: HTMLElement): void {
  const markers = container.querySelectorAll('.tc-del, .tc-ins');
  markers.forEach((el) => {
    const block = el.closest('p, li, blockquote, h1, h2, h3, h4, h5, h6, tr, pre, .mdr-math-display');
    if (block) {
      block.classList.add('mdr-has-revision');
    }
  });
}
