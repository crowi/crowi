/**
 * What one way of showing a page puts on screen, tied to where the body writes
 * it: the sanitizer reports which parsed node made each output node, and one
 * walk of the final HAST turns that into entries. Positions are offsets in the
 * parser's input (the body without a BOM).
 */
import type { SanitizeObserver } from '@crowi/api-contract/html-sanitizer';

import type { BodyRenderedEntry } from './body-destinations';
import { nodeRange, partitionPoint, type Range, type SourceMapping } from './source-map';

interface Node {
  type: string;
  tagName?: string;
  value?: unknown;
  children?: Node[];
  properties?: Record<string, unknown>;
  position?: { start: { offset?: number }; end: { offset?: number } };
}

export interface ProjectionInput {
  bom: number;
  /** Which node each node of the parse input was copied or cut from, as `cloned` / `rawSegment` reported. */
  origins: ReadonlyMap<object, { source: object; at: number }>;
  /** The `html` mdast node each `raw` HAST node was made from. */
  rawNodes: ReadonlyMap<object, object>;
  /** Source mapping of each `html` node by its start offset. */
  htmlMappings: ReadonlyMap<number, SourceMapping | null>;
  /** Just past the `>` of the start tag at `at` in the value of the `html` node at `start`. */
  startTagEnd(start: number, value: string, at: number): number | null;
  /** Start offsets of the headings Markdown itself made. */
  headings: ReadonlySet<number>;
}

export interface ProjectedEntry {
  entry: BodyRenderedEntry;
  /** For an `a` made from raw HTML: the source offset of its start tag. */
  tagStart?: number;
}

/** A text of the parse input, or a raw chunk, at its virtual offset. */
interface Piece {
  offset: number;
  length: number;
  node: object;
}

/** What the children of a node inherit: the nearest location, link and text collectors above them. */
interface Above {
  range: Range | null;
  link: Range | null;
  a: string[] | null;
  heading: string[] | null;
  cell: string[] | null;
}

const ENTRY_TAGS: ReadonlySet<string> = new Set(['a', 'img', 'iframe', 'code', 'span', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'td', 'th']);
const HEADING_TAG_RE = /^h[1-6]$/;

const stringOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** Index of the first piece that ends after `offset`; the pieces are disjoint and ascending. */
function firstEndingAfter(pieces: readonly Piece[], offset: number): number {
  return partitionPoint(pieces, (piece) => piece.offset + piece.length <= offset);
}

export function createRenderedProjection(input: ProjectionInput) {
  const pieces: Piece[] = [];
  const elements = new Map<number, object>();
  const emitted = new Map<object, { start: number | undefined; end: number | undefined }>();

  const observer: SanitizeObserver = {
    positioned(node, offset) {
      const { type, value } = node as Node;
      if (type === 'text') pieces.push({ offset, length: typeof value === 'string' ? value.length : 0, node });
      else elements.set(offset, node);
    },
    rawPart(node, offset, length) {
      pieces.push({ offset, length, node });
    },
    cloned(source, clone) {
      const record = emitted.get(source);
      if (record) emitted.set(clone, record);
    },
    emitted(output, start, end) {
      emitted.set(output, { start, end });
    },
    merged(into, absorbed) {
      const first = emitted.get(into);
      const last = emitted.get(absorbed);
      if (!first || !last) return;
      emitted.set(into, { start: first.start ?? last.start, end: last.end ?? first.end });
    },
  };

  /** The node a parse input node came from, and the offset into its value; `null` for one the sanitizer added. */
  function originOf(node: object): { node: Node; at: number } | null {
    let current = node;
    let at = 0;
    let origin = input.origins.get(current);
    if (!origin) return null;
    while (origin) {
      at += origin.at;
      current = origin.source;
      origin = input.origins.get(current);
    }
    return { node: current as Node, at };
  }

  /** The raw HTML a parse input node came from, if it did. */
  function htmlOf(origin: { node: Node; at: number }): { value: string; range: Range | null; mapping: SourceMapping | null | undefined } | null {
    const html = input.rawNodes.get(origin.node) as Node | undefined;
    if (!html || typeof html.value !== 'string') return null;
    const range = nodeRange(html);
    return { value: html.value, range, mapping: range ? input.htmlMappings.get(range.start) : null };
  }

  /** The source of `[from, to)` of a piece. */
  function pieceRange(piece: Piece, from: number, to: number): Range | null {
    const origin = originOf(piece.node);
    if (!origin) return null;
    const html = htmlOf(origin);
    if (!html) return nodeRange(origin.node);
    const { mapping } = html;
    const start = origin.at + from;
    const end = origin.at + to;
    return mapping && end <= mapping.to.length ? { start: mapping.from[start], end: mapping.to[end - 1] } : html.range;
  }

  /** The first mapped part of `[start, end)` met from one side. */
  function edgeRange(start: number, end: number, step: 1 | -1): Range | null {
    let i = step === 1 ? firstEndingAfter(pieces, start) : firstEndingAfter(pieces, end - 1);
    if (step === -1 && (i >= pieces.length || pieces[i].offset >= end)) i -= 1;
    for (; i >= 0 && i < pieces.length; i += step) {
      const piece = pieces[i];
      if (piece.offset >= end || piece.offset + piece.length <= start) return null;
      const from = Math.max(start - piece.offset, 0);
      const to = Math.min(end - piece.offset, piece.length);
      const range = from < to ? pieceRange(piece, from, to) : null;
      if (range) return range;
    }
    return null;
  }

  function textRange(start: number, end: number): Range | null {
    const element = elements.get(start);
    const origin = element ? originOf(element) : null;
    const first = origin ? nodeRange(origin.node) : edgeRange(start, end, 1);
    const last = edgeRange(start, end, -1);
    if (!first || !last) return first ?? last;
    return { start: Math.min(first.start, last.start), end: Math.max(first.end, last.end) };
  }

  /** An element the parser located: from raw HTML its start tag, from Markdown its node. */
  function elementRange(start: number): { range: Range | null; tagStart?: number; heading: boolean } {
    const element = elements.get(start);
    if (element) {
      const origin = originOf(element);
      const range = origin ? nodeRange(origin.node) : null;
      return { range, heading: range !== null && input.headings.has(range.start) };
    }
    const piece = pieces[firstEndingAfter(pieces, start)];
    const origin = piece && piece.offset <= start ? originOf(piece.node) : null;
    const html = origin ? htmlOf(origin) : null;
    if (!origin || !html) return { range: null, heading: false };
    const at = origin.at + (start - piece.offset);
    const end = html.range ? input.startTagEnd(html.range.start, html.value, at) : null;
    if (!html.mapping || end === null) return { range: html.range, heading: false };
    const range = { start: html.mapping.from[at], end: html.mapping.to[end - 1] };
    return { range, tagStart: range.start, heading: false };
  }

  /** The entries of `tree`, in document order. */
  function project(tree: object, configuration: string): ProjectedEntry[] {
    const entries: ProjectedEntry[] = [];
    const texts: Array<[BodyRenderedEntry, string[]]> = [];
    // The last located element of each tag, `href` and `title`: what a copy without a location repeats.
    const located = new Map<string, { range: Range; tagStart?: number }>();
    const location = (range: Range) => ({ start: range.start + input.bom, end: range.end + input.bom, unit: 'utf16' as const });

    const nothing: Above = { range: null, link: null, a: null, heading: null, cell: null };
    const stack: Array<[Node, Above]> = [];
    const push = (parent: Node, above: Above): void => {
      const children = parent.children ?? [];
      for (let i = children.length - 1; i >= 0; i--) stack.push([children[i], above]);
    };
    push(tree as Node, nothing);

    while (stack.length > 0) {
      const [node, above] = stack.pop() as [Node, Above];
      const record = emitted.get(node);
      // A generated fragment or a synthesized figure: not the author's, but what it holds may be.
      if (!record) {
        push(node, above);
        continue;
      }

      if (node.type === 'text') {
        const value = typeof node.value === 'string' ? node.value : '';
        const own = record.start === undefined || record.end === undefined ? null : textRange(record.start, record.end);
        const range = own ?? above.range;
        if (value === '' || !range) continue;
        above.a?.push(value);
        above.heading?.push(value);
        above.cell?.push(value);
        const entry: BodyRenderedEntry = {
          configuration,
          location: location(range),
          linkLocation: above.link ? location(above.link) : null,
          tagName: null,
          text: value,
          alt: null,
          title: null,
          href: null,
          src: null,
          headingId: null,
        };
        entries.push({ entry });
        continue;
      }
      if (node.type !== 'element') continue;

      const tag = String(node.tagName);
      const properties = node.properties ?? {};
      const href = stringOrNull(properties.href);
      const title = stringOrNull(properties.title);
      const key = JSON.stringify([tag, href, title]);
      const found: ReturnType<typeof elementRange> = record.start === undefined ? { range: null, heading: false } : elementRange(record.start);
      let range = found.range;
      let tagStart = found.tagStart;
      const eligible = ENTRY_TAGS.has(tag) || title !== null;
      if (range) located.set(key, { range, tagStart });
      else if (eligible && record.start === undefined) {
        const representative = located.get(key);
        range = representative?.range ?? null;
        tagStart = representative?.tagStart;
      }
      range ??= above.range;

      const isHeading = HEADING_TAG_RE.test(tag);
      const isCell = tag === 'td' || tag === 'th';
      const collected: string[] | null = eligible && range && (tag === 'a' || isHeading || isCell) ? [] : null;
      const next: Above = {
        range,
        link: tag === 'a' && range ? range : above.link,
        a: tag === 'a' ? collected : above.a,
        heading: isHeading ? collected : above.heading,
        cell: isCell ? collected : above.cell,
      };
      if (eligible && range) {
        const entry: BodyRenderedEntry = {
          configuration,
          location: location(range),
          linkLocation: next.link ? location(next.link) : null,
          tagName: tag,
          text: '',
          alt: stringOrNull(properties.alt),
          title,
          href,
          src: stringOrNull(properties.src),
          headingId: isHeading && found.heading ? stringOrNull(properties.id) : null,
        };
        entries.push({ entry, ...(tag === 'a' && tagStart !== undefined ? { tagStart } : {}) });
        if (collected) texts.push([entry, collected]);
      }
      push(node, next);
    }

    for (const [entry, parts] of texts) entry.text = parts.join('');
    return entries;
  }

  return { observer, project };
}
