/**
 * Block-level diff of two rendered mdast trees. Pure: no database, no clock beyond the injected `now`.
 *
 * Marks are typed `ins` / `del` nodes, and they wrap the content of a list item or table row rather than the
 * item or row itself: HTML allows only `li` in a list and `tr` in a table, so a wrapper there would be moved
 * out by the parser and deleted content would be drawn as if it were current.
 */
import { createHash } from 'node:crypto';

import { CHANGE_VIEW_DEL_NODE_TYPE, CHANGE_VIEW_INS_NODE_TYPE, isGeneratedHtmlOrigin, parseAttachmentMediaHref } from '@crowi/api-contract';
import { isWrappableGeneratedHtml } from '@crowi/api-contract/html-sanitizer';

export const CHANGE_VIEW_MAX_NODES = 20_000;
export const CHANGE_VIEW_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
export const CHANGE_VIEW_MAX_PAIRS = 50_000;
export const CHANGE_VIEW_DIFF_BUDGET_MS = 1_000;
export const CHANGE_VIEW_MAX_TEXT_TOKENS = 2_000;
/** V8 can throw a RangeError from a regexp run over megabytes of unbroken text, so a longer text is not split into tokens. */
export const CHANGE_VIEW_MAX_TEXT_LENGTH = 65_536;
export const CHANGE_VIEW_LCS_CELL_CAP = 4_096;
export const CHANGE_VIEW_MAX_SEQ_DEPTH = 32;
export const CHANGE_VIEW_ALIGN_CELL_CAP = 2_500;
export const CHANGE_VIEW_PAIR_SCORE_MIN = 0.3;

export type DiffOptions = Readonly<{ now: () => number; deadlineAt: number; maxPairs: number }>;
export type DiffBlockKind = 'unchanged' | 'added' | 'changed' | 'deleted';
export type DiffBlock = Readonly<{ kind: DiffBlockKind; node?: unknown; marked?: unknown; previous?: unknown; inline: boolean }>;
export type DiffOutcome = { kind: 'ok'; blocks: readonly DiffBlock[] } | { kind: 'pair_limit' } | { kind: 'timeout' };

type AstNode = {
  type: string;
  value?: string;
  url?: string;
  lang?: string | null;
  checked?: boolean | null;
  spread?: boolean | null;
  ordered?: boolean | null;
  start?: number | null;
  data?: Record<string, unknown>;
  children?: AstNode[];
  [key: string]: unknown;
};
type Mark = 'ins' | 'del';
type Item = { op: 'same' | 'pair'; a: AstNode; b: AstNode } | { op: 'del'; a: AstNode } | { op: 'add'; b: AstNode };
type Gap = (a: AstNode[], b: AstNode[], ctx: Context) => Item[] | null;
type Within = { kind: 'same' } | { kind: 'replace' } | { kind: 'marked'; nodes: AstNode[] };
type Marked = { node: AstNode; marks: number };

type Context = {
  readonly now: () => number;
  readonly deadlineAt: number;
  readonly maxPairs: number;
  pairs: number;
  checkedAt: number;
  depth: number;
  readonly hashes: WeakMap<AstNode, string>;
  readonly grams: WeakMap<AstNode, Map<string, number>>;
  readonly unwrappable: WeakMap<AstNode, boolean>;
};

const PHRASING_CONTAINERS = new Set(['paragraph', 'heading', 'tableCell', 'strong', 'emphasis', 'delete', 'link', 'linkReference']);
const BLOCK_CONTAINERS = new Set(['blockquote', 'list', 'listItem', 'table', 'tableRow', 'crowiFigure', 'crowiAlert', 'footnoteDefinition']);
const ALERT_MARKER = /^\[!(note|tip|important|warning|caution)\]$/i;
const DEADLINE_CHECK_EVERY = 256;
const EMPTY_SCORE = 0.4;

class PairLimitReached extends Error {}
class DeadlinePassed extends Error {}

const checkDeadline = (ctx: Context): void => {
  if (ctx.now() > ctx.deadlineAt) throw new DeadlinePassed();
};

const charge = (ctx: Context, amount = 1): void => {
  ctx.pairs += amount;
  if (ctx.pairs > ctx.maxPairs) throw new PairLimitReached();
  if (ctx.pairs - ctx.checkedAt >= DEADLINE_CHECK_EVERY) {
    ctx.checkedAt = ctx.pairs;
    checkDeadline(ctx);
  }
};

const childrenOf = (node: AstNode): AstNode[] => node.children ?? [];

const isGeneratedHtml = (node: AstNode): boolean => node.type === 'html' && isGeneratedHtmlOrigin(node.data?.g);

const sidecar = <T>(node: AstNode, key: string): T | undefined => node.data?.[key] as T | undefined;

// ---------------------------------------------------------------------------
// hashing

/** PNG chunks that carry render-time metadata; the same diagram gets a new creation time on every render. */
const PNG_METADATA_CHUNKS = new Set(['tEXt', 'iTXt', 'zTXt', 'tIME']);

const stripPngMetadata = (bytes: Buffer): Buffer => {
  if (bytes.length < 8 || bytes.readUInt32BE(0) !== 0x89504e47) return bytes;
  const kept: Buffer[] = [bytes.subarray(0, 8)];
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const end = offset + 12 + bytes.readUInt32BE(offset);
    if (end > bytes.length) break;
    if (!PNG_METADATA_CHUNKS.has(bytes.toString('latin1', offset + 4, offset + 8))) kept.push(bytes.subarray(offset, end));
    offset = end;
  }
  kept.push(bytes.subarray(offset));
  return Buffer.concat(kept);
};

/** What the author wrote, for generated HTML whose output can differ between renders of the same source. */
const sourceForm = (node: AstNode): Record<string, unknown> | undefined => {
  if (!isGeneratedHtml(node)) return undefined;
  const code = sidecar<{ lang?: string; value?: string }>(node, 'crowiCode');
  if (code) return { lang: code.lang, value: code.value };
  const math = sidecar<{ tex?: string; display?: boolean }>(node, 'crowiMath');
  if (math) return { tex: math.tex, display: math.display };
  const card = sidecar<{ url?: string }>(node, 'crowiLinkCard');
  if (card) return { url: card.url };
  const diagram = sidecar<{ kind?: string; image?: { mediaType?: string; base64?: string } }>(node, 'crowiDiagram');
  if (!diagram?.image?.base64) return undefined;
  const bytes = Buffer.from(diagram.image.base64, 'base64');
  if (diagram.kind === 'mermaid') return { mermaid: bytes.toString('utf8').replace(/crowi-mermaid-\d+/g, 'crowi-mermaid') };
  if (diagram.kind === 'plantuml') {
    return diagram.image.mediaType === 'image/png'
      ? { plantuml: createHash('sha256').update(stripPngMetadata(bytes)).digest('hex') }
      : { plantuml: bytes.toString('utf8') };
  }
  return undefined;
};

const stableStringify = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const record = value as Record<string, unknown>;
  const fields = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
  return `{${fields.join(',')}}`;
};

const withoutVolatileData = (data: Record<string, unknown>): Record<string, unknown> | undefined => {
  const { hProperties, ...rest } = data;
  if (hProperties && typeof hProperties === 'object') {
    const { id: _id, 'data-source-line': _sourceLine, ...properties } = hProperties as Record<string, unknown>;
    if (Object.keys(properties).length > 0) rest.hProperties = properties;
  }
  return Object.keys(rest).length > 0 ? rest : undefined;
};

/** The node without its children and without what may differ between two renders of the same content. */
const attributesOf = (node: AstNode): Record<string, unknown> => {
  const { children: _children, position: _position, data, ...attributes } = node;
  const normalized: Record<string, unknown> = attributes;
  if (node.type === 'list' || node.type === 'listItem') delete normalized.spread;
  if (data) normalized.data = withoutVolatileData(data);
  return normalized;
};

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

const attrsHashOf = (node: AstNode): string => {
  const form = sourceForm(node);
  return sha256(stableStringify(form ? { type: node.type, form } : attributesOf(node)));
};

const hashOf = (node: AstNode, ctx: Context): string => {
  const memoized = ctx.hashes.get(node);
  if (memoized !== undefined) return memoized;
  const form = sourceForm(node);
  const normalized = form
    ? { type: node.type, form }
    : { ...attributesOf(node), ...(node.children ? { children: node.children.map((child) => hashOf(child, ctx)) } : {}) };
  const hash = sha256(stableStringify(normalized));
  ctx.hashes.set(node, hash);
  return hash;
};

// ---------------------------------------------------------------------------
// sequence alignment

const positionalGap: Gap = (a, b, ctx) => {
  const shared = Math.min(a.length, b.length);
  const items: Item[] = [];
  for (let i = 0; i < shared; i++) {
    charge(ctx);
    items.push({ op: hashOf(a[i], ctx) === hashOf(b[i], ctx) ? 'same' : 'pair', a: a[i], b: b[i] });
  }
  for (const node of a.slice(shared)) items.push({ op: 'del', a: node });
  for (const node of b.slice(shared)) items.push({ op: 'add', b: node });
  return items;
};

const addBigrams = (grams: Map<string, number>, text: string): void => {
  const chars = Array.from(text.slice(0, CHANGE_VIEW_MAX_TEXT_LENGTH).replace(/\s+/g, ''));
  const add = (gram: string) => grams.set(gram, (grams.get(gram) ?? 0) + 1);
  if (chars.length === 1) add(chars[0]);
  for (let i = 0; i + 1 < chars.length; i++) add(chars[i] + chars[i + 1]);
};

const gramsOf = (node: AstNode, ctx: Context): Map<string, number> => {
  const memoized = ctx.grams.get(node);
  if (memoized) return memoized;
  const grams = new Map<string, number>();
  if ((node.type === 'text' || node.type === 'inlineCode' || node.type === 'code') && node.value) addBigrams(grams, node.value);
  if ((node.type === 'link' || node.type === 'image') && node.url) addBigrams(grams, node.url);
  if (isGeneratedHtml(node)) {
    const source =
      sidecar<{ value?: string }>(node, 'crowiCode')?.value ??
      sidecar<{ tex?: string }>(node, 'crowiMath')?.tex ??
      sidecar<{ url?: string }>(node, 'crowiLinkCard')?.url;
    if (source) addBigrams(grams, source);
  }
  for (const child of childrenOf(node)) {
    for (const [gram, count] of gramsOf(child, ctx)) grams.set(gram, (grams.get(gram) ?? 0) + count);
  }
  ctx.grams.set(node, grams);
  return grams;
};

const gramTotal = (grams: Map<string, number>): number => [...grams.values()].reduce((sum, count) => sum + count, 0);

const score = (x: AstNode, y: AstNode, ctx: Context): number => {
  if (x.type !== y.type || (x.type === 'listItem' && x.checked !== y.checked)) return 0;
  if (hashOf(x, ctx) === hashOf(y, ctx)) return 2;
  const gx = gramsOf(x, ctx);
  const gy = gramsOf(y, ctx);
  if (gx.size === 0 && gy.size === 0) return EMPTY_SCORE;
  if (gx.size === 0 || gy.size === 0) return 0;
  let common = 0;
  for (const [gram, count] of gx) common += Math.min(count, gy.get(gram) ?? 0);
  const similarity = BLOCK_CONTAINERS.has(x.type) ? common / Math.min(gramTotal(gx), gramTotal(gy)) : (2 * common) / (gramTotal(gx) + gramTotal(gy));
  return similarity >= CHANGE_VIEW_PAIR_SCORE_MIN ? similarity : 0;
};

/** Order-preserving alignment of blocks that maximizes the total content similarity. */
const createAlignGap =
  (overCap: Gap): Gap =>
  (a, b, ctx) => {
    if (a.length === 1 && b.length === 1 && a[0].type === b[0].type && a[0].checked === b[0].checked) {
      charge(ctx);
      return [{ op: hashOf(a[0], ctx) === hashOf(b[0], ctx) ? 'same' : 'pair', a: a[0], b: b[0] }];
    }
    if (a.length * b.length > CHANGE_VIEW_ALIGN_CELL_CAP) return overCap(a, b, ctx);
    const weights = a.map((x) =>
      b.map((y) => {
        charge(ctx);
        return score(x, y, ctx);
      }),
    );
    const best = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
    for (let i = a.length - 1; i >= 0; i--) {
      for (let j = b.length - 1; j >= 0; j--) {
        const paired = weights[i][j] > 0 ? best[i + 1][j + 1] + weights[i][j] : 0;
        best[i][j] = Math.max(best[i + 1][j], best[i][j + 1], paired);
      }
    }
    const items: Item[] = [];
    let i = 0;
    let j = 0;
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && weights[i][j] > 0 && best[i][j] === best[i + 1][j + 1] + weights[i][j]) {
        items.push({ op: hashOf(a[i], ctx) === hashOf(b[j], ctx) ? 'same' : 'pair', a: a[i], b: b[j] });
        i++;
        j++;
      } else if (i < a.length && (j >= b.length || best[i + 1][j] === best[i][j])) {
        items.push({ op: 'del', a: a[i++] });
      } else {
        items.push({ op: 'add', b: b[j++] });
      }
    }
    return items;
  };

const rootGap = createAlignGap(positionalGap);
const containerGap = createAlignGap(() => null);

/** Blocks present exactly once on each side, restricted to the longest run that keeps both orders. */
const anchorPairs = (a: AstNode[], b: AstNode[], ctx: Context): Array<[number, number]> => {
  charge(ctx, a.length + b.length);
  const occurrences = (nodes: AstNode[]) => {
    const positions = new Map<string, number[]>();
    nodes.forEach((node, index) => {
      const hash = hashOf(node, ctx);
      const list = positions.get(hash);
      if (list) list.push(index);
      else positions.set(hash, [index]);
    });
    return positions;
  };
  const inB = occurrences(b);
  const candidates: Array<[number, number]> = [];
  for (const [hash, positions] of occurrences(a)) {
    const other = inB.get(hash);
    if (positions.length === 1 && other?.length === 1) candidates.push([positions[0], other[0]]);
  }
  candidates.sort((x, y) => x[0] - y[0]);

  // Longest increasing subsequence of the b positions.
  const tails: number[] = [];
  const previous: number[] = [];
  candidates.forEach(([, position], index) => {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (candidates[tails[middle]][1] < position) low = middle + 1;
      else high = middle;
    }
    previous[index] = low > 0 ? tails[low - 1] : -1;
    tails[low] = index;
  });
  const anchors: Array<[number, number]> = [];
  for (let index = tails.length > 0 ? tails[tails.length - 1] : -1; index >= 0; index = previous[index]) anchors.push(candidates[index]);
  return anchors.reverse();
};

const diffRegion = (a: AstNode[], b: AstNode[], ctx: Context, gap: Gap): Item[] | null => {
  if (a.length === 0) return b.map((node) => ({ op: 'add', b: node }));
  if (b.length === 0) return a.map((node) => ({ op: 'del', a: node }));
  if (ctx.depth >= CHANGE_VIEW_MAX_SEQ_DEPTH) return gap(a, b, ctx);
  const anchors = anchorPairs(a, b, ctx);
  if (anchors.length === 0) return gap(a, b, ctx);

  const items: Item[] = [];
  let fromA = 0;
  let fromB = 0;
  for (const [i, j] of [...anchors, [a.length, b.length] as [number, number]]) {
    ctx.depth++;
    const between = diffRegion(a.slice(fromA, i), b.slice(fromB, j), ctx, gap);
    ctx.depth--;
    if (between === null) return null;
    for (const item of between) items.push(item);
    if (i < a.length) items.push({ op: 'same', a: a[i], b: b[j] });
    fromA = i + 1;
    fromB = j + 1;
  }
  return items;
};

const diffSequence = (a: AstNode[], b: AstNode[], ctx: Context, gap: Gap): Item[] | null => {
  const shortest = Math.min(a.length, b.length);
  const matches = (x: AstNode, y: AstNode) => {
    charge(ctx);
    return hashOf(x, ctx) === hashOf(y, ctx);
  };
  let prefix = 0;
  while (prefix < shortest && matches(a[prefix], b[prefix])) prefix++;
  let suffix = 0;
  // Stops short of the prefix: overlapping them would swallow a repeated block that was added.
  while (suffix < shortest - prefix && matches(a[a.length - 1 - suffix], b[b.length - 1 - suffix])) suffix++;

  const middle = diffRegion(a.slice(prefix, a.length - suffix), b.slice(prefix, b.length - suffix), ctx, gap);
  if (middle === null) return null;
  const same = (i: number, j: number): Item => ({ op: 'same', a: a[i], b: b[j] });
  return [
    ...Array.from({ length: prefix }, (_, i) => same(i, i)),
    ...middle,
    ...Array.from({ length: suffix }, (_, i) => same(a.length - suffix + i, b.length - suffix + i)),
  ];
};

// ---------------------------------------------------------------------------
// marks

const wrap = (mark: Mark, children: AstNode[]): AstNode => ({
  type: mark === 'ins' ? CHANGE_VIEW_INS_NODE_TYPE : CHANGE_VIEW_DEL_NODE_TYPE,
  data: { hName: mark },
  children,
});

const textNode = (value: string): AstNode => ({ type: 'text', value });

const hasMarks = (node: AstNode): boolean =>
  node.type === CHANGE_VIEW_INS_NODE_TYPE || node.type === CHANGE_VIEW_DEL_NODE_TYPE || childrenOf(node).some(hasMarks);

/** Whether a mark around the node would be broken by the HTML parser: author HTML, or generated block-level HTML. */
const isUnwrappable = (node: AstNode, ctx: Context): boolean => {
  const memoized = ctx.unwrappable.get(node);
  if (memoized !== undefined) return memoized;
  const result =
    node.type === 'html' ? !(isGeneratedHtml(node) && isWrappableGeneratedHtml(node.value ?? '')) : childrenOf(node).some((child) => isUnwrappable(child, ctx));
  ctx.unwrappable.set(node, result);
  return result;
};

/** Splits an alert's leading paragraph into its `[!NOTE]` marker run and the rest, or null when it is not that shape. */
const splitAlertMarker = (paragraph: AstNode | undefined): { marker: AstNode[]; rest: AstNode[] } | null => {
  if (paragraph?.type !== 'paragraph') return null;
  const [marker, next] = childrenOf(paragraph);
  if (marker?.type !== 'text' || !ALERT_MARKER.test(marker.value ?? '')) return null;
  if (next === undefined) return { marker: [marker], rest: [] };
  if (next.type !== 'break') return null;
  return { marker: [marker, next], rest: childrenOf(paragraph).slice(2) };
};

/** A copy of the node with its whole content marked, or null when the mark could not be shown faithfully. */
const markContent = (original: AstNode, mark: Mark, ctx: Context): Marked | null => {
  let node = original;
  const code = isGeneratedHtml(node) ? sidecar<{ lang?: string; value?: string }>(node, 'crowiCode') : undefined;
  if (code) node = { type: 'code', lang: code.lang ?? null, value: code.value ?? '' };
  if (node.type === 'definition' || node.type === 'footnoteDefinition') return null;

  if (PHRASING_CONTAINERS.has(node.type)) {
    if (isUnwrappable(node, ctx)) return null;
    const children = childrenOf(node);
    if (children.length === 0) return { node, marks: 0 };
    return { node: { ...node, children: [wrap(mark, children)] }, marks: 1 };
  }
  if (BLOCK_CONTAINERS.has(node.type)) {
    const children: AstNode[] = [];
    let marks = 0;
    for (const [index, child] of childrenOf(node).entries()) {
      const alert = node.type === 'crowiAlert' && index === 0 ? splitAlertMarker(child) : null;
      let marked: Marked | null;
      if (alert) {
        if (alert.rest.some((part) => isUnwrappable(part, ctx))) return null;
        marked = alert.rest.length === 0 ? { node: child, marks: 0 } : { node: { ...child, children: [...alert.marker, wrap(mark, alert.rest)] }, marks: 1 };
      } else {
        marked = markContent(child, mark, ctx);
      }
      if (marked === null) return null;
      children.push(marked.node);
      marks += marked.marks;
    }
    return { node: { ...node, children }, marks };
  }
  if (isUnwrappable(node, ctx)) return null;
  return { node: wrap(mark, [node]), marks: 1 };
};

const markAll = (node: AstNode, mark: Mark, ctx: Context): AstNode | null => {
  const marked = markContent(node, mark, ctx);
  return marked && marked.marks > 0 ? marked.node : null;
};

// ---------------------------------------------------------------------------
// text

const wordSegmenter = new Intl.Segmenter('ja', { granularity: 'word' });

const tokenizeBounded = (value: string, cap: number): string[] | null => {
  if (value.length > CHANGE_VIEW_MAX_TEXT_LENGTH) return null;
  const pattern = /[A-Za-z0-9_]+|\s+|[^A-Za-z0-9_\s]+/gu;
  const tokens: string[] = [];
  for (const [run] of value.matchAll(pattern)) {
    // Text without spaces, such as Japanese, has to be split by a dictionary to be compared by words.
    const words = /[A-Za-z0-9_\s]/u.test(run) ? [{ segment: run }] : wordSegmenter.segment(run);
    for (const { segment } of words) {
      if (tokens.length === cap) return null;
      tokens.push(segment);
    }
  }
  return tokens;
};

type TokenOp = { kind: 'same' | Mark; token: string };

const tokenOps = (a: string[], b: string[], ctx: Context): TokenOp[] => {
  const shortest = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < shortest && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < shortest - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  charge(ctx, prefix + suffix);

  const x = a.slice(prefix, a.length - suffix);
  const y = b.slice(prefix, b.length - suffix);
  const ops: TokenOp[] = a.slice(0, prefix).map((token) => ({ kind: 'same', token }));
  if (x.length === 0 || y.length === 0 || x.length * y.length > CHANGE_VIEW_LCS_CELL_CAP) {
    for (const token of x) ops.push({ kind: 'del', token });
    for (const token of y) ops.push({ kind: 'ins', token });
  } else {
    const lengths = Array.from({ length: x.length + 1 }, () => new Array<number>(y.length + 1).fill(0));
    for (let i = x.length - 1; i >= 0; i--) {
      for (let j = y.length - 1; j >= 0; j--) {
        charge(ctx);
        lengths[i][j] = x[i] === y[j] ? lengths[i + 1][j + 1] + 1 : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) {
        ops.push({ kind: 'same', token: x[i] });
        i++;
        j++;
      } else if (i < x.length && (j >= y.length || lengths[i + 1][j] >= lengths[i][j + 1])) {
        ops.push({ kind: 'del', token: x[i++] });
      } else {
        ops.push({ kind: 'ins', token: y[j++] });
      }
    }
  }
  for (const token of a.slice(a.length - suffix)) ops.push({ kind: 'same', token });
  return ops;
};

const SENTENCE_END = /[。．！？.!?]$/u;

/** How natural it is to start a mark at `at`: at a sentence, after punctuation or a space, or anywhere. */
const startQuality = (ops: readonly TokenOp[], at: number): number => {
  const previous = ops[at - 1]?.token;
  if (previous === undefined) return 3;
  if (/^\s+$/u.test(previous)) return at > 1 && SENTENCE_END.test(ops[at - 2].token) ? 3 : 1;
  if (SENTENCE_END.test(previous)) return 2;
  return /^\p{P}+$/u.test(previous) ? 1 : 0;
};

/** How many tokens a mark is moved at most, so that a long repetition does not use up the pair budget. */
const MAX_MARK_MOVE = 100;

/**
 * An insertion or deletion next to a repetition of its own text can be marked at several places with the same result.
 * Moves each to the one that starts most naturally: `[ます。次に進み]ます。` becomes `ます。[次に進みます。]`.
 */
const settleMarks = (ops: TokenOp[], ctx: Context): void => {
  for (let start = 0; start < ops.length; ) {
    const { kind } = ops[start];
    let end = start + 1;
    while (end < ops.length && ops[end].kind === kind) end++;
    const alone = (start === 0 || ops[start - 1].kind === 'same') && (end === ops.length || ops[end].kind === 'same');
    if (kind === 'same' || !alone) {
      start = end;
      continue;
    }
    const length = end - start;
    let first = start;
    while (first > 0 && start - first < MAX_MARK_MOVE && ops[first - 1].kind === 'same' && ops[first - 1].token === ops[first + length - 1].token) {
      charge(ctx);
      first--;
    }
    let best = first;
    for (let at = first; at < start + MAX_MARK_MOVE; at++) {
      if (startQuality(ops, at) > startQuality(ops, best)) best = at;
      const next = ops[at + length];
      // Up to where the mark stood, the next token is known to repeat; past it only an unchanged one may be taken in.
      if (!next || next.token !== ops[at].token || (at + length >= end && next.kind !== 'same')) break;
      charge(ctx);
    }
    for (let i = start; i < end; i++) ops[i].kind = 'same';
    for (let i = best; i < best + length; i++) ops[i].kind = kind;
    start = Math.max(end, best + length);
  }
};

type Stretch = { same: string } | { del: string; ins: string };

/** Unchanged text this short between two replacements is read as part of them. */
const MAX_JOINED_LENGTH = 2;

const isReplacement = (stretch: Stretch | undefined): stretch is { del: string; ins: string } =>
  stretch !== undefined && 'del' in stretch && stretch.del !== '' && stretch.ins !== '';

const toStretches = (ops: readonly TokenOp[]): Stretch[] => {
  const stretches: Stretch[] = [];
  for (const { kind, token } of ops) {
    const last = stretches.at(-1);
    if (kind === 'same') {
      if (last && 'same' in last) last.same += token;
      else stretches.push({ same: token });
    } else if (last && 'del' in last) last[kind] += token;
    else stretches.push({ del: '', ins: '', [kind]: token });
  }
  const joined: Stretch[] = [];
  for (const stretch of stretches) {
    const between = joined.at(-1);
    const before = joined.at(-2);
    if (isReplacement(stretch) && isReplacement(before) && between && 'same' in between) {
      const { length } = between.same.trim();
      // Words that only a space keeps apart stay separate.
      if (length > 0 && length <= MAX_JOINED_LENGTH) {
        joined.pop();
        before.del += between.same + stretch.del;
        before.ins += between.same + stretch.ins;
        continue;
      }
    }
    joined.push(stretch);
  }
  return joined;
};

const textDiff = (before: string, after: string, ctx: Context): AstNode[] => {
  const a = tokenizeBounded(before, CHANGE_VIEW_MAX_TEXT_TOKENS);
  const b = tokenizeBounded(after, CHANGE_VIEW_MAX_TEXT_TOKENS);
  if (a === null || b === null) return [wrap('del', [textNode(before)]), wrap('ins', [textNode(after)])];

  const ops = tokenOps(a, b, ctx);
  settleMarks(ops, ctx);
  const nodes: AstNode[] = [];
  // Within one changed stretch the deletion comes before the insertion, each as one node.
  for (const stretch of toStretches(ops)) {
    if ('same' in stretch) {
      nodes.push(textNode(stretch.same));
      continue;
    }
    if (stretch.del) nodes.push(wrap('del', [textNode(stretch.del)]));
    if (stretch.ins) nodes.push(wrap('ins', [textNode(stretch.ins)]));
  }
  return nodes;
};

// ---------------------------------------------------------------------------
// paired nodes

const REPLACE: Within = { kind: 'replace' };

const marked = (node: AstNode): Within => ({ kind: 'marked', nodes: [node] });

/** Exists only while two phrasing contents are compared. */
const MEDIA_EMBED = 'crowiMediaEmbed';

const isMediaLink = (node: AstNode): boolean => {
  const [label, ...rest] = childrenOf(node);
  if (node.type !== 'link' || rest.length > 0 || label?.type !== 'text') return false;
  return (label.value === 'audio' || label.value === 'video') && parseAttachmentMediaHref(node.url ?? '') !== null;
};

/**
 * Joins the `@` and the link of each `@[audio](url)` / `@[video](url)` into one node. A mark around only one of the two
 * would keep the web from recognizing the embed.
 */
const groupMediaEmbeds = (nodes: AstNode[]): AstNode[] => {
  const grouped: AstNode[] = [];
  for (const node of nodes) {
    const previous = grouped.at(-1);
    if (previous?.type !== 'text' || previous.data || !previous.value?.endsWith('@') || !isMediaLink(node)) {
      grouped.push(node);
      continue;
    }
    grouped.pop();
    const before = previous.value.slice(0, -1);
    if (before) grouped.push(textNode(before));
    grouped.push({ type: MEDIA_EMBED, children: [textNode('@'), node] });
  }
  return grouped;
};

const ungrouped = (node: AstNode): AstNode[] => (node.type === MEDIA_EMBED ? childrenOf(node) : [node]);

const diffPhrasing = (a: AstNode, b: AstNode, ctx: Context): Within => {
  const items = diffSequence(groupMediaEmbeds(childrenOf(a)), groupMediaEmbeds(childrenOf(b)), ctx, positionalGap);
  if (items === null) return REPLACE;
  const children: AstNode[] = [];
  for (const item of items) {
    if (item.op === 'same') {
      children.push(...ungrouped(item.b));
    } else if (item.op === 'del') {
      if (isUnwrappable(item.a, ctx)) return REPLACE;
      children.push(wrap('del', ungrouped(item.a)));
    } else if (item.op === 'add') {
      if (isUnwrappable(item.b, ctx)) return REPLACE;
      children.push(wrap('ins', ungrouped(item.b)));
    } else {
      const within = diffWithin(item.a, item.b, ctx);
      if (within.kind === 'same') {
        children.push(...ungrouped(item.b));
      } else if (within.kind === 'marked') {
        for (const node of within.nodes) children.push(node);
      } else {
        if (isUnwrappable(item.a, ctx) || isUnwrappable(item.b, ctx)) return REPLACE;
        children.push(wrap('del', ungrouped(item.a)), wrap('ins', ungrouped(item.b)));
      }
    }
  }
  return marked({ ...b, children });
};

const emptyCell = (): AstNode => ({ type: 'tableCell', children: [] });

const diffTableRow = (a: AstNode, b: AstNode, ctx: Context): Within => {
  const before = childrenOf(a);
  const after = childrenOf(b);
  const children: AstNode[] = [];
  for (let i = 0; i < Math.max(before.length, after.length); i++) {
    const cell = after[i] ?? emptyCell();
    charge(ctx);
    const within = diffWithin(before[i] ?? emptyCell(), cell, ctx);
    if (within.kind === 'replace') return REPLACE;
    if (within.kind === 'same') children.push(cell);
    else children.push(...within.nodes);
  }
  return marked({ ...b, children });
};

/** The leading paragraphs of two alerts: the current `[!NOTE]` marker is kept bare, only the text after it is compared. */
const diffAlertHead = (a: AstNode, b: AstNode, ctx: Context): Within => {
  if (hashOf(a, ctx) === hashOf(b, ctx)) return { kind: 'same' };
  const before = splitAlertMarker(a);
  const after = splitAlertMarker(b);
  if (!before || !after) return REPLACE;
  const within = diffWithin({ ...a, children: before.rest }, { ...b, children: after.rest }, ctx);
  if (within.kind === 'replace') return REPLACE;
  const compared = within.kind === 'marked' ? within.nodes.flatMap(childrenOf) : after.rest;
  // Without the break the marker would be butted against the body and stop being recognized as a marker.
  const separator: AstNode[] = after.marker.length === 1 && compared.length > 0 ? [{ type: 'break' }] : [];
  return marked({ ...b, children: [...after.marker, ...separator, ...compared] });
};

type ListChild = { node: AstNode; restored: boolean; index: number };

const diffBlockContainer = (a: AstNode, b: AstNode, ctx: Context): Within => {
  if (b.type === 'tableRow') return diffTableRow(a, b, ctx);
  let before = childrenOf(a);
  let after = childrenOf(b);
  const output: ListChild[] = [];
  let skipped = 0;
  // A header row and an alert's marker paragraph always stay paired, so nothing deleted can take their place.
  if ((b.type === 'table' || b.type === 'crowiAlert') && before.length > 0 && after.length > 0) {
    const head = b.type === 'table' ? diffWithin(before[0], after[0], ctx) : diffAlertHead(before[0], after[0], ctx);
    if (head.kind === 'replace') return REPLACE;
    output.push({ node: head.kind === 'same' ? after[0] : head.nodes[0], restored: false, index: 0 });
    before = before.slice(1);
    after = after.slice(1);
    skipped = 1;
  }
  const items = diffSequence(before, after, ctx, containerGap);
  if (items === null) return REPLACE;

  const loose = b.spread === true || childrenOf(b).some((child) => child.spread === true);
  let beforeIndex = skipped;
  let afterIndex = skipped;
  const restore = (node: AstNode): boolean => {
    const copy = markAll(node, 'del', ctx);
    if (copy === null) return false;
    output.push({ node: copy.type === 'listItem' ? { ...copy, spread: loose } : copy, restored: true, index: beforeIndex });
    return true;
  };
  const insert = (node: AstNode): boolean => {
    const copy = markAll(node, 'ins', ctx);
    if (copy === null) return false;
    output.push({ node: copy, restored: false, index: afterIndex });
    return true;
  };
  for (const item of items) {
    if (item.op === 'del') {
      if (!restore(item.a)) return REPLACE;
      beforeIndex++;
      continue;
    }
    if (item.op === 'add') {
      if (!insert(item.b)) return REPLACE;
      afterIndex++;
      continue;
    }
    const within: Within = item.op === 'same' ? { kind: 'same' } : diffWithin(item.a, item.b, ctx);
    if (within.kind === 'same') output.push({ node: item.b, restored: false, index: afterIndex });
    else if (within.kind === 'marked') for (const node of within.nodes) output.push({ node, restored: false, index: afterIndex });
    else if (!restore(item.a) || !insert(item.b)) return REPLACE;
    beforeIndex++;
    afterIndex++;
  }

  let children = output.map((child) => child.node);
  // A restored item of an ordered list would renumber everything after it, so every item states its own number.
  if (b.type === 'list' && b.ordered && output.some((child) => child.restored)) {
    children = output.map(({ node, restored, index }) => {
      const value = ((restored ? a.start : b.start) ?? 1) + index;
      const properties = node.data?.hProperties as Record<string, unknown> | undefined;
      return { ...node, data: { ...node.data, hProperties: { ...properties, value } } };
    });
  }
  return marked({ ...b, children });
};

const diffWithin = (a: AstNode, b: AstNode, ctx: Context): Within => {
  if (hashOf(a, ctx) === hashOf(b, ctx)) return { kind: 'same' };
  if (a.type !== b.type) return REPLACE;
  if (a.type === 'text') {
    // `data` renders the text as something else (an emoji span), which splitting it would lose.
    return a.data || b.data ? REPLACE : { kind: 'marked', nodes: textDiff(a.value ?? '', b.value ?? '', ctx) };
  }
  const phrasing = PHRASING_CONTAINERS.has(a.type);
  if (!phrasing && !BLOCK_CONTAINERS.has(a.type)) return REPLACE;
  if (attrsHashOf(a) !== attrsHashOf(b)) return REPLACE;
  return phrasing ? diffPhrasing(a, b, ctx) : diffBlockContainer(a, b, ctx);
};

const toBlock = (item: Item, ctx: Context): DiffBlock => {
  if (item.op === 'del') return { kind: 'deleted', previous: item.a, inline: false };
  if (item.op === 'add') return { kind: 'added', node: item.b, inline: false };
  const within: Within = item.op === 'same' ? { kind: 'same' } : diffWithin(item.a, item.b, ctx);
  if (within.kind === 'same') return { kind: 'unchanged', node: item.b, inline: false };
  if (within.kind === 'marked' && hasMarks(within.nodes[0])) {
    return { kind: 'changed', node: item.b, marked: within.nodes[0], previous: item.a, inline: true };
  }
  return { kind: 'changed', node: item.b, previous: item.a, inline: false };
};

// ---------------------------------------------------------------------------
// entry points

export type AstRoot = AstNode & { type: 'root'; children: AstNode[] };

export const isAstRoot = (value: unknown): value is AstRoot =>
  typeof value === 'object' && value !== null && (value as AstNode).type === 'root' && Array.isArray((value as AstNode).children);

export const diffRenderedAst = (baseRoot: unknown, currentRoot: unknown, options: DiffOptions): DiffOutcome => {
  if (!isAstRoot(baseRoot) || !isAstRoot(currentRoot)) throw new Error('diffRenderedAst needs two mdast roots');
  const ctx: Context = { ...options, pairs: 0, checkedAt: 0, depth: 0, hashes: new WeakMap(), grams: new WeakMap(), unwrappable: new WeakMap() };
  try {
    checkDeadline(ctx);
    const items = diffSequence(childrenOf(baseRoot), childrenOf(currentRoot), ctx, rootGap);
    if (items === null) throw new Error('the root alignment cannot ask for a whole replacement');
    return { kind: 'ok', blocks: items.map((item) => toBlock(item, ctx)) };
  } catch (error) {
    if (error instanceof PairLimitReached) return { kind: 'pair_limit' };
    if (error instanceof DeadlinePassed) return { kind: 'timeout' };
    throw error;
  }
};

export const countAstNodes = (root: unknown): number => {
  let count = 0;
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const node = stack.pop() as AstNode | null | undefined;
    if (typeof node?.type !== 'string') continue;
    count++;
    if (Array.isArray(node.children)) for (const child of node.children) stack.push(child);
  }
  return count;
};

/** UTF-8 size of `blocks` as JSON, abandoned as soon as it passes `limit`. */
export const blocksByteLength = (blocks: readonly DiffBlock[], limit = Number.POSITIVE_INFINITY): number => {
  let total = 2;
  for (let i = 0; i < blocks.length && total <= limit; i++) total += Buffer.byteLength(JSON.stringify(blocks[i]), 'utf8') + (i > 0 ? 1 : 0);
  return total;
};
