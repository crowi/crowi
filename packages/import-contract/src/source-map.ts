/**
 * The correspondence between the text the parser produced and the body it came
 * from, built from micromark's own tokens so that escapes, character references
 * and list / quote prefixes are followed exactly. Offsets are relative to the
 * parser's input (the body without a leading BOM).
 */
import { requireEsm } from './markdown-parser';

interface Point {
  offset: number;
}
interface Token {
  type: string;
  start: Point;
  end: Point;
}
type Event = ['enter' | 'exit', Token, unknown];

interface MicromarkRuntime {
  parse(options: { extensions: unknown[] }): { document(): { write(chunks: unknown): Event[] } };
  preprocess(): (value: string, encoding: undefined, end: boolean) => unknown;
  postprocess(events: Event[]): Event[];
}

export function decodeMarkdown(value: string): string {
  return (requireEsm('micromark-util-decode-string') as { decodeString(value: string): string }).decodeString(value);
}

export interface Segment {
  start: number;
  end: number;
  value: string;
  /** Produced by a character reference. */
  reference: boolean;
}

export interface Range {
  start: number;
  end: number;
}

export const nodeRange = (node: { position?: { start: { offset?: number }; end: { offset?: number } } }): Range | null => {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  return start === undefined || end === undefined ? null : { start, end };
};

/** The index of the first item `isBefore` is false for; it must be true for a prefix of `items` only. */
export function partitionPoint<T>(items: readonly T[], isBefore: (item: T) => boolean): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (isBefore(items[mid])) low = mid + 1;
    else high = mid;
  }
  return low;
}

export interface SourceTokens {
  /** Text content, in source order. */
  text: Segment[];
  /** Raw HTML content, in source order. */
  html: Segment[];
  /** Inline link / image resources by their end offset; `null` when there is no destination string. */
  resources: Map<number, Range | null>;
  /** `definition` destinations in source order. */
  definitions: Array<{ start: number; destination: Range }>;
}

/** The source tokens of one link, image or definition, each as written. */
export interface ConstructTokens {
  /** An inline link's or image's `[…]` content; only when it has a `(…)` resource. */
  label?: Range;
  destination?: Range;
  title?: Range;
  /** A definition's label, or the identifier a reference spells (shared with its text when it spells none). */
  identifier?: Range;
}

interface OpenConstruct extends ConstructTokens {
  resource?: boolean;
  text?: Range;
}

const NOT_TEXT = new Set([
  'resource',
  'reference',
  'definition',
  'autolink',
  'codeText',
  'codeFenced',
  'codeIndented',
  'htmlText',
  'htmlFlow',
  'mathText',
  'mathFlow',
  'yaml',
  'gfmFootnoteCall',
  'gfmFootnoteDefinitionLabel',
]);
const TEXT_TOKENS = new Set(['data', 'characterEscape', 'characterReference', 'lineEnding']);
const HTML_TOKENS = new Set(['htmlTextData', 'htmlFlowData', 'lineEnding']);

/** Records the tokens of one event into the construct they belong to; `open` is the stack of constructs. */
function readConstruct(open: OpenConstruct[], constructs: Map<number, ConstructTokens>, phase: 'enter' | 'exit', token: Token): void {
  const { type } = token;
  const range = { start: token.start.offset, end: token.end.offset };
  if (type === 'link' || type === 'image' || type === 'definition') {
    if (phase === 'enter') {
      open.push({});
      return;
    }
    const { resource, text, ...tokens } = open.pop() ?? {};
    if (resource) tokens.label = text;
    else if (type !== 'definition') tokens.identifier ??= text;
    constructs.set(range.start, tokens);
    return;
  }
  const current = open[open.length - 1];
  if (!current || phase === 'enter') return;
  if (type === 'labelText') current.text = range;
  else if (type === 'resource') current.resource = true;
  else if (type === 'resourceDestination' || type === 'definitionDestination') current.destination = range;
  else if (type === 'resourceTitle' || type === 'definitionTitle') current.title = range;
  else if (type === 'referenceString' || type === 'definitionLabelString') current.identifier = range;
}

/** `constructs`, when given, receives the tokens of every link, image and definition by its start offset. */
export function readDestinationTokens(source: string, extensions: unknown[], constructs?: Map<number, ConstructTokens>): SourceTokens {
  const { parse, preprocess, postprocess } = requireEsm('micromark') as MicromarkRuntime;
  const events = postprocess(
    parse({ extensions })
      .document()
      .write(preprocess()(source, undefined, true)),
  );

  const out: SourceTokens = { text: [], html: [], resources: new Map(), definitions: [] };
  let excluded = 0;
  let inHtml = 0;
  let resource: Range | null = null;
  let definitionStart = 0;
  const open: OpenConstruct[] = [];

  for (const [phase, token] of events) {
    if (constructs) readConstruct(open, constructs, phase, token);
    const { type } = token;
    const start = token.start.offset;
    const end = token.end.offset;
    if (phase === 'enter') {
      if (NOT_TEXT.has(type)) excluded += 1;
      if (type === 'htmlText' || type === 'htmlFlow') inHtml += 1;
      if (type === 'resource') resource = null;
      if (type === 'definition') definitionStart = start;
      continue;
    }
    if (NOT_TEXT.has(type)) excluded -= 1;
    if (type === 'htmlText' || type === 'htmlFlow') inHtml -= 1;
    if (type === 'resourceDestinationString') resource = { start, end };
    if (type === 'resource') out.resources.set(end, resource);
    if (type === 'definitionDestinationString') out.definitions.push({ start: definitionStart, destination: { start, end } });
    if (excluded === 0 && TEXT_TOKENS.has(type)) out.text.push(segment(source, type, start, end));
    if (inHtml > 0 && HTML_TOKENS.has(type)) out.html.push(segment(source, type, start, end));
  }
  return out;
}

function segment(source: string, type: string, start: number, tokenEnd: number): Segment {
  // Inside flow content a `lineEnding` token can run on over the next line's
  // list / quote prefix, which is not part of the value.
  const end = type === 'lineEnding' ? start + (/^(?:\r\n|\r|\n)/.exec(source.slice(start, tokenEnd))?.[0].length ?? tokenEnd - start) : tokenEnd;
  const slice = source.slice(start, end);
  const value = type === 'characterEscape' || type === 'characterReference' ? decodeMarkdown(slice) : slice.replaceAll('\0', '�');
  return { start, end, value, reference: type === 'characterReference' };
}

/** One entry per UTF-16 unit of a value: where it came from. */
export interface SourceMapping {
  from: Int32Array;
  to: Int32Array;
  reference: Uint8Array;
}

/** `value` rebuilt from the segments inside `[start, end]`, or `null` when they do not add up to it. */
export function mapValue(segments: Segment[], start: number, end: number, value: string): SourceMapping | null {
  const low = partitionPoint(segments, (segment) => segment.start < start);
  const mapping: SourceMapping = { from: new Int32Array(value.length), to: new Int32Array(value.length), reference: new Uint8Array(value.length) };
  let at = 0;
  for (let i = low; i < segments.length && segments[i].end <= end; i++) {
    const current = segments[i];
    if (!value.startsWith(current.value, at)) return null;
    const literal = current.value.length === current.end - current.start && !current.reference;
    for (let k = 0; k < current.value.length; k++, at++) {
      mapping.from[at] = literal ? current.start + k : current.start;
      mapping.to[at] = literal ? current.start + k + 1 : current.end;
      mapping.reference[at] = current.reference ? 1 : 0;
    }
  }
  return at === value.length ? mapping : null;
}

export function sliceMapping(mapping: SourceMapping, start: number, end: number): SourceMapping {
  return { from: mapping.from.subarray(start, end), to: mapping.to.subarray(start, end), reference: mapping.reference.subarray(start, end) };
}

const sameSpan = (mapping: SourceMapping, a: number, b: number): boolean => mapping.from[a] === mapping.from[b] && mapping.to[a] === mapping.to[b];

/**
 * The single source range that produced `[start, end)` of a mapped value, or
 * `null` when there is no contiguous range with unambiguous boundaries that
 * decodes back to the same characters. A construct whose first character came
 * from a character reference is not rewritable, so it has no range either.
 */
export function sourceRange(
  source: string,
  mapping: SourceMapping,
  value: string,
  start: number,
  end: number,
  // Raw HTML keeps its source spelling in the value; Markdown text is decoded.
  decode: (slice: string) => string = decodeMarkdown,
): Range | null {
  if (start >= end || end > mapping.from.length || mapping.reference[start]) return null;
  if (start > 0 && sameSpan(mapping, start, start - 1)) return null;
  if (end < mapping.from.length && sameSpan(mapping, end - 1, end)) return null;
  for (let i = start + 1; i < end; i++) {
    if (mapping.from[i] !== mapping.to[i - 1] && !sameSpan(mapping, i, i - 1)) return null;
  }
  const range = { start: mapping.from[start], end: mapping.to[end - 1] };
  return decode(source.slice(range.start, range.end)) === value.slice(start, end) ? range : null;
}
