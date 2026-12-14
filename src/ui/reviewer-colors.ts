export type ReviewerColorKey =
  | 'blue'
  | 'amber'
  | 'purple'
  | 'emerald'
  | 'rose'
  | 'orange'
  | 'teal'
  | 'indigo';

export type CommentColorMode = 'author' | 'category';

export interface ReviewerPaletteEntry {
  key: ReviewerColorKey;
  labelZh: string;
  labelEn: string;
  stroke: string;
  strokeDark: string;
}

export const REVIEWER_PALETTE: readonly ReviewerPaletteEntry[] = [
  { key: 'blue', labelZh: '钴蓝', labelEn: 'Cobalt Blue', stroke: '#2563eb', strokeDark: '#60a5fa' },
  { key: 'amber', labelZh: '琥珀金', labelEn: 'Amber Gold', stroke: '#d97706', strokeDark: '#fbbf24' },
  { key: 'purple', labelZh: '紫罗兰', labelEn: 'Violet', stroke: '#9333ea', strokeDark: '#c084fc' },
  { key: 'emerald', labelZh: '翠绿', labelEn: 'Emerald', stroke: '#059669', strokeDark: '#34d399' },
  { key: 'rose', labelZh: '玫瑰红', labelEn: 'Crimson Rose', stroke: '#e11d48', strokeDark: '#fb7185' },
  { key: 'orange', labelZh: '珊瑚橙', labelEn: 'Coral Orange', stroke: '#ea580c', strokeDark: '#fb923c' },
  { key: 'teal', labelZh: '青碧', labelEn: 'Deep Teal', stroke: '#0891b2', strokeDark: '#22d3ee' },
  { key: 'indigo', labelZh: '靛蓝', labelEn: 'Indigo', stroke: '#4f46e5', strokeDark: '#818cf8' },
] as const;

const VALID_COLOR_KEYS = new Set<string>(REVIEWER_PALETTE.map((p) => p.key));

export const CATEGORY_TO_COLOR_KEY: Record<string, ReviewerColorKey> = {
  revision: 'amber',
  polish: 'orange',
  citation: 'teal',
  question: 'purple',
  praise: 'emerald',
};

export const AI_DEFAULT_COLOR: ReviewerColorKey = 'teal';

const AI_AUTHOR_RE =
  /^(?:ai(?:\b|[\s_-]*(?:审稿|助手|评论|编辑|评审|reviewer|commenter|assistant|agent|editor))|claude\b|gpt\b|gemini\b|codex\b|cursor\b|antigravity\b|deepseek\b|copilot\b|assistant\b)/i;

export function isAiReviewerName(author: string | undefined | null): boolean {
  const s = (author || '').trim();
  return Boolean(s && AI_AUTHOR_RE.test(s));
}

export function getCanonicalAiAuthorName(customName: string | undefined | null, lang: 'zh-CN' | 'en'): string {
  const s = (customName || '').trim();
  if (s) return s;
  return lang === 'en' ? 'AI Commenter' : 'AI 审稿人';
}

export function isValidReviewerColorKey(v: unknown): v is ReviewerColorKey {
  return typeof v === 'string' && VALID_COLOR_KEYS.has(v);
}

export function getPaletteEntry(key: ReviewerColorKey): ReviewerPaletteEntry {
  return REVIEWER_PALETTE.find((p) => p.key === key) || REVIEWER_PALETTE[0];
}

export function normalizeAuthorName(author: string | undefined | null): string {
  const s = (author || '').trim();
  return s || '作者';
}

function stableHash(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Resolve every reviewer's color deterministically:
 * 1. Explicit user override in `customColors` always wins.
 * 2. AI reviewers use the dedicated `aiColor` (default: 'teal', reserved exclusively for AI by default).
 * 3. Human reviewers get stable index-pinned colors from HUMAN_AUTO_ORDER so changing one reviewer's color
 *    never shifts other reviewers and never collides with AI's signature color!
 */
export function buildAuthorColorMap(
  authors: string[],
  customColors: Record<string, string>,
  aiColor: ReviewerColorKey = AI_DEFAULT_COLOR,
): Map<string, ReviewerColorKey> {
  const result = new Map<string, ReviewerColorKey>();
  const used = new Set<ReviewerColorKey>();
  const uniqueAuthors: string[] = [];
  const seen = new Set<string>();

  for (const raw of authors) {
    const name = normalizeAuthorName(raw);
    if (!seen.has(name)) {
      seen.add(name);
      uniqueAuthors.push(name);
    }
  }

  // Pass 1: apply explicit custom colors & reserve dedicated AI role color
  for (const name of uniqueAuthors) {
    const custom = customColors[name];
    if (isValidReviewerColorKey(custom)) {
      result.set(name, custom);
      used.add(custom);
    } else if (isAiReviewerName(name)) {
      result.set(name, aiColor);
      used.add(aiColor);
    }
  }

  // Reserve aiColor from human auto-assignment so AI always stands out from human reviewers
  used.add(aiColor);

  // Pass 2: assign stable index-pinned default colors for human reviewers
  const humanAutoOrder: ReviewerColorKey[] = ['amber', 'purple', 'blue', 'emerald', 'rose', 'orange', 'indigo', 'teal'];
  let humanIdx = 0;
  for (const name of uniqueAuthors) {
    if (result.has(name)) {
      if (!isAiReviewerName(name)) humanIdx++;
      continue;
    }
    const preferred = humanAutoOrder[humanIdx % humanAutoOrder.length];
    humanIdx++;
    if (!used.has(preferred)) {
      result.set(name, preferred);
      used.add(preferred);
      continue;
    }
    const free = humanAutoOrder.find((k) => !used.has(k));
    if (free) {
      result.set(name, free);
      used.add(free);
    } else {
      result.set(name, humanAutoOrder[stableHash(name) % humanAutoOrder.length]);
    }
  }

  return result;
}

export function resolveCommentColorKey(
  comment: { author?: string; category?: string },
  mode: CommentColorMode,
  authorColorMap: Map<string, ReviewerColorKey>,
  customColors: Record<string, string>,
  aiColor: ReviewerColorKey = AI_DEFAULT_COLOR,
): ReviewerColorKey {
  if (mode === 'category') {
    return CATEGORY_TO_COLOR_KEY[comment.category || 'revision'] || 'amber';
  }
  const name = normalizeAuthorName(comment.author);
  const explicit = customColors[name];
  if (isValidReviewerColorKey(explicit)) return explicit;
  if (isAiReviewerName(name)) return aiColor;
  const mapped = authorColorMap.get(name);
  if (mapped) return mapped;
  return REVIEWER_PALETTE[stableHash(name) % REVIEWER_PALETTE.length].key;
}
