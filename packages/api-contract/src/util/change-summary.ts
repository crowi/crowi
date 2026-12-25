/// <reference lib="es2022.intl" />
/**
 * The response of `GET /pages/{page_id}/changes` in a short plain-text form for readers that cannot draw mdast (the
 * MCP tools and the CLI). The input is rendered trees of author content, so every walk is bounded and nothing throws.
 */
import { isRecord } from '../html-sanitizer/model';
import { CHANGE_VIEW_DEL_NODE_TYPE, CHANGE_VIEW_INS_NODE_TYPE, type PageChangeViewResponse } from '../schemas/page-change-view';
import { isGeneratedHtmlOrigin } from './generated-html';

/** What one feed read attaches to its items. */
export const FEED_READER_OUTPUT_LIMITS = {
  maxEnrichedItems: 10,
  maxBodyChars: 30_000,
  maxChangeEntries: 20,
  maxChangeEntryChars: 200,
} as const;

export type ChangeSummaryReason = NonNullable<PageChangeViewResponse['reason']> | 'no_previous_revision' | 'request_failed' | 'no_visible_change';

export interface ChangeSummaryEntry {
  readonly kind: 'added' | 'changed' | 'deleted';
  readonly heading: string | null;
  readonly text: string;
}

export interface ChangeSummary {
  readonly mode: 'changes' | 'full';
  readonly reason: ChangeSummaryReason | null;
  readonly changeCount: number;
  readonly entries: readonly ChangeSummaryEntry[];
  readonly omitted: number;
}

/** Per walked tree. */
const MAX_NODES = 20_000;
const MAX_DEPTH = 32;
/** Each quoted side of one line, so that a long first side does not push the second one out of the line. */
const MAX_SIDE_CHARS = 80;
/** Unchanged text shown before the first difference of the two sides. */
const LEAD_GRAPHEMES = 20;
/** UTF-16 code units in which the lead is looked for, so that a long common start is not segmented. */
const LEAD_WINDOW = 400;

const BLOCK_TYPES = new Set([
  'paragraph',
  'heading',
  'blockquote',
  'list',
  'listItem',
  'table',
  'tableRow',
  'tableCell',
  'code',
  'math',
  'crowiAlert',
  'crowiFigure',
  'footnoteDefinition',
]);
const VALUE_TYPES = new Set(['text', 'inlineCode', 'code', 'math', 'inlineMath']);

type Node = Readonly<Record<string, unknown>>;
type Budget = { remaining: number };

let segmenter: Intl.Segmenter | undefined;
/** Created on first use: the web imports this package and never calls here, so loading it must not need `Intl.Segmenter`. */
const graphemesOf = (text: string): Intl.Segments => {
  segmenter ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  return segmenter.segment(text);
};

const childrenOf = (node: Node): readonly unknown[] => (Array.isArray(node.children) ? node.children : []);

const stringOr = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback);

/** Visits `value` unless the tree's node or depth limit is reached. */
const take = (value: unknown, depth: number, budget: Budget): Node | null => {
  if (depth > MAX_DEPTH || budget.remaining <= 0 || !isRecord(value)) return null;
  budget.remaining -= 1;
  return value;
};

/** The source of what the renderer drew as HTML: code, TeX or a card's URL. Author HTML and diagrams have none. */
const generatedSource = (node: Node): { text: string; block: boolean } | null => {
  const data = isRecord(node.data) ? node.data : null;
  if (!data || !isGeneratedHtmlOrigin(data.g)) return null;
  if (isRecord(data.crowiCode)) return { text: stringOr(data.crowiCode.value), block: true };
  if (isRecord(data.crowiMath)) return { text: stringOr(data.crowiMath.tex), block: data.crowiMath.display === true };
  if (isRecord(data.crowiLinkCard)) return { text: stringOr(data.crowiLinkCard.url), block: true };
  return null;
};

const collectText = (value: unknown, depth: number, budget: Budget, out: string[]): void => {
  const node = take(value, depth, budget);
  if (!node) return;
  const type = stringOr(node.type);
  if (type === 'html') {
    const source = generatedSource(node);
    if (source) out.push(source.block ? ` ${source.text} ` : source.text);
    return;
  }
  const separate = BLOCK_TYPES.has(type);
  if (separate) out.push(' ');
  if (VALUE_TYPES.has(type)) out.push(stringOr(node.value));
  else if (type === 'image') out.push(stringOr(node.alt));
  else if (type === 'break') out.push(' ');
  for (const child of childrenOf(node)) collectText(child, depth + 1, budget, out);
  if (separate) out.push(' ');
};

const collapse = (text: string): string => text.replace(/\s+/g, ' ').trim();

const plainText = (value: unknown): string => {
  const out: string[] = [];
  collectText(value, 0, { remaining: MAX_NODES }, out);
  return collapse(out.join(''));
};

/** At most `max` graphemes, the last one `…` when something was cut. */
const truncate = (text: string, max: number): string => {
  let count = 0;
  let headEnd = 0;
  for (const { index } of graphemesOf(text)) {
    if (count === max - 1) headEnd = index;
    if (count === max) return `${text.slice(0, headEnd).trimEnd()}…`;
    count += 1;
  }
  return text;
};

type Fragment = { sign: '+' | '-'; text: string };

/** The outermost insertion and deletion marks in document order. */
const collectMarks = (value: unknown, depth: number, budget: Budget, out: Fragment[]): void => {
  const node = take(value, depth, budget);
  if (!node) return;
  if (node.type === CHANGE_VIEW_INS_NODE_TYPE || node.type === CHANGE_VIEW_DEL_NODE_TYPE) {
    const text = plainText(node);
    if (text !== '') out.push({ sign: node.type === CHANGE_VIEW_INS_NODE_TYPE ? '+' : '-', text });
    return;
  }
  for (const child of childrenOf(node)) collectMarks(child, depth + 1, budget, out);
};

/** Where to start quoting two sides: shortly before the first place they differ. */
const differenceStart = (before: string, after: string): number => {
  let same = 0;
  while (same < before.length && same < after.length && before[same] === after[same]) same += 1;
  const from = Math.max(0, same - LEAD_WINDOW);
  const starts = Array.from(graphemesOf(before.slice(from, same)), ({ index }) => from + index);
  return starts[starts.length - LEAD_GRAPHEMES] ?? from;
};

const describeDifference = (before: string, after: string): string => {
  const start = differenceStart(before, after);
  return `was "${truncate(before.slice(start), MAX_SIDE_CHARS)}" now "${truncate(after.slice(start), MAX_SIDE_CHARS)}"`;
};

/** A deletion with the insertion right after it replaces it, so their common start is skipped to keep the change in view. */
const skipCommonStarts = (marks: readonly Fragment[]): Fragment[] => {
  const out = marks.map((mark) => ({ ...mark }));
  for (let i = 1; i < marks.length; i++) {
    const [removed, inserted] = [marks[i - 1], marks[i]];
    if (removed.sign !== '-' || inserted.sign !== '+') continue;
    const start = differenceStart(removed.text, inserted.text);
    out[i - 1].text = removed.text.slice(start);
    out[i].text = inserted.text.slice(start);
  }
  return out;
};

const changedText = (block: Node): string => {
  const marks: Fragment[] = [];
  collectMarks(block.marked, 0, { remaining: MAX_NODES }, marks);
  if (marks.length > 0) {
    const max = marks.length === 1 ? FEED_READER_OUTPUT_LIMITS.maxChangeEntryChars : MAX_SIDE_CHARS;
    return skipCommonStarts(marks)
      .map(({ sign, text }) => `${sign} "${truncate(text, max)}"`)
      .join(' ');
  }
  const before = plainText(block.previous);
  const after = plainText(block.node);
  return before === after ? 'formatting, link target or non-text content changed' : describeDifference(before, after);
};

type Kind = ChangeSummaryEntry['kind'] | 'unchanged';
type Block = { kind: Kind; block: Node; content: Node | null };

const KINDS = new Set<unknown>(['unchanged', 'added', 'changed', 'deleted']);

/** The blocks that draw something: a definition is never a change, as on the web screen. */
const shownBlocks = (blocks: unknown): Block[] =>
  (Array.isArray(blocks) ? blocks : []).flatMap((block: unknown): Block[] => {
    if (!isRecord(block) || !KINDS.has(block.kind)) return [];
    const kind = block.kind as Kind;
    const side = kind === 'deleted' ? block.previous : block.node;
    const content = isRecord(side) ? side : null;
    if (content?.type === 'definition' || content?.type === 'footnoteDefinition') return [];
    return [{ kind, block, content }];
  });

type Group = { kind: ChangeSummaryEntry['kind']; heading: string | null; members: Block[] };

/** One change per changed block, and one per run of added or of deleted blocks. */
const groupChanges = (blocks: Block[]): Group[] => {
  const groups: Group[] = [];
  let heading: string | null = null;
  let previousKind: Kind | null = null;
  for (const item of blocks) {
    const { kind, content } = item;
    if (kind !== 'unchanged') {
      if (kind !== 'changed' && kind === previousKind) groups[groups.length - 1].members.push(item);
      else groups.push({ kind, heading, members: [item] });
    }
    if (kind !== 'deleted' && content?.type === 'heading') heading = truncate(plainText(content), FEED_READER_OUTPUT_LIMITS.maxChangeEntryChars);
    previousKind = kind;
  }
  return groups;
};

const toEntry = ({ kind, heading, members }: Group): ChangeSummaryEntry => {
  const text =
    kind === 'changed'
      ? changedText(members[0].block)
      : collapse(members.map(({ content }) => plainText(content)).join(' ')) || // A run of blocks without text.
        '(no text)';
  return { kind, heading, text: truncate(text, FEED_READER_OUTPUT_LIMITS.maxChangeEntryChars) };
};

const fullSummary = (reason: ChangeSummaryReason | null): ChangeSummary => ({ mode: 'full', reason, changeCount: 0, entries: [], omitted: 0 });

/** Counts changes as the web screen does, and lists the first `maxChangeEntries` of them. */
export function formatChangeSummary(view: Pick<PageChangeViewResponse, 'mode' | 'reason' | 'blocks'>): ChangeSummary {
  if (view.mode !== 'changes') return fullSummary(view.reason);
  const groups = groupChanges(shownBlocks(view.blocks));
  // Only definitions differ: there is nothing to show, so the reader takes the whole body.
  if (groups.length === 0) return fullSummary('no_visible_change');
  const entries = groups.slice(0, FEED_READER_OUTPUT_LIMITS.maxChangeEntries).map(toEntry);
  return { mode: 'changes', reason: null, changeCount: groups.length, entries, omitted: groups.length - entries.length };
}

/** The summary of a page whose changes could not be asked for. */
export function emptyChangeSummary(reason: 'no_previous_revision' | 'request_failed'): ChangeSummary {
  return fullSummary(reason);
}

/** The summary as text lines. Headings and texts are author content: the caller fences them where that matters. */
export function changeSummaryLines(summary: ChangeSummary): string[] {
  if (summary.mode === 'full') {
    return [summary.reason === 'no_change' ? 'no change since the last read' : `changes unavailable (${summary.reason})`];
  }
  return [
    `${summary.changeCount} change(s):`,
    ...summary.entries.map(({ kind, heading, text }) => `- ${kind}${heading === null ? '' : ` under "${heading}"`}: ${text}`),
    ...(summary.omitted > 0 ? [`- and ${summary.omitted} more change(s)`] : []),
  ];
}
