import { FEED_EXCERPT_MAX_CHARS } from '@crowi/api-contract';

import { RENDERER_PIPELINE_VERSION } from 'src/renderer/version';

/** UTF-16 code units read from the inline content of one paragraph. */
export const FEED_EXCERPT_SCAN_CHARS = FEED_EXCERPT_MAX_CHARS * 4;
/** Nodes of one rendered tree that may be looked at. */
export const FEED_EXCERPT_SCAN_NODES = 500;
/** How deep the walk descends into nested blocks. */
export const FEED_EXCERPT_MAX_DEPTH = 4;
/** A larger stored AST gets no excerpt; it bounds what one list request reads. */
export const FEED_EXCERPT_MAX_AST_BYTES = 128 * 1024;

export type ExcerptSource = Readonly<{
  contentType?: string | null;
  rendererVersion?: string;
  renderedAst?: unknown;
}>;

type Node = Readonly<Record<string, unknown>>;

const CONTAINER_BLOCKS = new Set(['blockquote', 'list', 'listItem']);
const INLINE_WRAPPERS = new Set(['emphasis', 'strong', 'delete', 'link', 'linkReference']);

const isRecord = (value: unknown): value is Node => typeof value === 'object' && value !== null && !Array.isArray(value);

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const graphemesOf = (text: string): string[] => Array.from(segmenter.segment(text), ({ segment }) => segment);

type Budget = { nodes: number };
type Candidate = { text: string; cut: boolean };

class NodeLimitExceeded extends Error {}

const visit = (budget: Budget): void => {
  budget.nodes += 1;
  if (budget.nodes > FEED_EXCERPT_SCAN_NODES) throw new NodeLimitExceeded();
};

/** The inline text of one paragraph, up to the scan limit; `cut` when something was left unread. */
const readInline = (children: readonly unknown[], budget: Budget): Candidate => {
  const out: Candidate = { text: '', cut: false };
  const append = (text: string): void => {
    const rest = FEED_EXCERPT_SCAN_CHARS - out.text.length;
    if (text.length > rest) out.cut = true;
    out.text += text.slice(0, rest);
  };
  // A stack rather than recursion: inline nesting has no depth limit of its own.
  const pending: unknown[] = children.slice(0, FEED_EXCERPT_SCAN_NODES + 1).reverse();
  while (pending.length > 0) {
    if (out.text.length >= FEED_EXCERPT_SCAN_CHARS) {
      out.cut = true;
      break;
    }
    const node = pending.pop();
    visit(budget);
    if (!isRecord(node) || typeof node.type !== 'string') continue;
    if (node.type === 'text') {
      if (typeof node.value === 'string') append(node.value);
    } else if (node.type === 'break') {
      append(' ');
    } else if (INLINE_WRAPPERS.has(node.type) && Array.isArray(node.children)) {
      for (let i = Math.min(node.children.length, FEED_EXCERPT_SCAN_NODES + 1) - 1; i >= 0; i--) pending.push(node.children[i]);
    }
  }
  return out;
};

const toExcerpt = ({ text, cut }: Candidate): string | null => {
  let collapsed = text.replace(/\s+/g, ' ').trim();
  if (cut) {
    // The cut is by code units, so the last cluster may be incomplete.
    collapsed = graphemesOf(collapsed.replace(/[\uD800-\uDBFF]$/, ''))
      .slice(0, -1)
      .join('')
      .trimEnd();
  }
  if (collapsed === '') return null;
  const graphemes = graphemesOf(collapsed);
  if (!cut && graphemes.length <= FEED_EXCERPT_MAX_CHARS) return collapsed;
  const head = graphemes.slice(0, FEED_EXCERPT_MAX_CHARS - 1).join('');
  return `${head.trimEnd()}…`;
};

/** The excerpt of the first paragraph with text among `nodes`, or null. */
const findExcerpt = (nodes: readonly unknown[], depth: number, budget: Budget): string | null => {
  for (const node of nodes) {
    visit(budget);
    if (!isRecord(node) || typeof node.type !== 'string' || !Array.isArray(node.children)) continue;
    let found: string | null = null;
    if (node.type === 'paragraph') found = toExcerpt(readInline(node.children, budget));
    else if (CONTAINER_BLOCKS.has(node.type) && depth < FEED_EXCERPT_MAX_DEPTH) found = findExcerpt(node.children, depth + 1, budget);
    if (found !== null) return found;
  }
  return null;
};

/** A short plain-text opening of a rendered mdast root. Never throws; null when there is nothing to show. */
export const buildExcerptFromAst = (ast: unknown): string | null => {
  if (!isRecord(ast) || !Array.isArray(ast.children)) return null;
  try {
    return findExcerpt(ast.children, 0, { nodes: 0 });
  } catch (err) {
    if (err instanceof NodeLimitExceeded) return null;
    throw err;
  }
};

/** `buildExcerptFromAst` for a stored revision: Markdown only, and only from an AST of the current renderer. */
export const buildRevisionExcerpt = ({ contentType, rendererVersion, renderedAst }: ExcerptSource): string | null => {
  if ((contentType ?? 'markdown') !== 'markdown') return null;
  if (rendererVersion !== RENDERER_PIPELINE_VERSION) return null;
  if (!isRecord(renderedAst) || renderedAst.type !== 'root') return null;
  return buildExcerptFromAst(renderedAst);
};
