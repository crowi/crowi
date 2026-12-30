/**
 * Lists every destination a page body can lead a reader to — Markdown links,
 * images and definitions, the URL attributes of HTML that survives the
 * sanitizer, and Crowi's own notations — with where each one is written.
 *
 * The body is parsed with the renderer's parser, run through the renderer's
 * own transforms, converted and sanitized by the Web's own code, once per
 * configuration that changes what is shown; the result is the union. A
 * destination that cannot be tied to one place in the body is an error, never
 * skipped.
 */
import { markGeneratedHtml, wikiLinkTargetToHref } from '@crowi/api-contract';
import { renderMdastToHast, type SanitizeObserver, sanitizeWebHast } from '@crowi/api-contract/html-sanitizer';
import type { Code, Html, Image, Link, Root, Text } from 'mdast';

import {
  applyImageAttrs,
  applyMentions,
  applyRawSpaceLinks,
  applyWikiLinks,
  type DestinationNotation,
  type DestinationTransformObserver,
} from './crowi-grammar';
import { ImportBundleError } from './errors';
import { findClosingTag, indexClosingTags, readStartTag, type StartTag, scanEndTag, scanStartTag } from './html-tags';
import { IMPORT_LIMITS } from './limits';
import { type BodyParserProfile, createCrowiProfileProcessor, defaultExport, requireEsm } from './markdown-parser';
import {
  applyFrontmatter,
  applyGithubAlerts,
  applyHeadings,
  applyNormalizeHtmlBreaks,
  type HeadingDeps,
  makeEmojiUnifiedPlugin,
  type RemarkEmojiFn,
  remarkFixV1Headings,
} from './markdown-structure';
import { createRenderedProjection } from './rendered-projection';
import type { BodyLocation, LinkDestination } from './schemas';
import {
  type ConstructTokens,
  decodeMarkdown,
  mapValue,
  nodeRange,
  partitionPoint,
  type Range,
  readDestinationTokens,
  type SourceMapping,
  type SourceTokens,
  sliceMapping,
  sourceRange,
} from './source-map';

export type BodyDestinationKind = 'link' | 'image' | 'definition' | 'html-link' | 'html-image' | 'html-frame' | 'wikilink' | 'raw-space-link' | 'mention';

export interface BodyDestination {
  kind: BodyDestinationKind;
  location: BodyLocation;
  /** `body.slice(location.start, location.end)`. */
  expectedText: string;
  destination: LinkDestination;
  /** The target / URL / username as the renderer reads it. */
  address: string;
  /** For a `definition` only: how references use it, over all profiles. */
  definitionUses?: readonly ('link' | 'image')[];
}

/** A reference that uses a definition: `[label][id]`, `[id][]`, `[id]` or an image reference. */
export interface BodyReferenceUse {
  location: BodyLocation;
  /** Parsed visible text, or the alt of an image reference. */
  label: string;
  identifier: string;
  /** Where the identifier is spelled; the label when the reference spells none. */
  identifierToken: BodyLocation | null;
  tableCell: BodyLocation | null;
  kind: 'link' | 'image';
}

/** A destination with where to rewrite it and what it shows. A token that cannot be tied to one place is `null`. */
export interface BodyRewriteSite {
  destination: BodyDestination;
  label: string | null;
  /** A resource's or definition's URL token, angle brackets included. */
  destinationToken: BodyLocation | null;
  /** The raw content of an inline link's or image's `[]`. */
  labelToken: BodyLocation | null;
  /** As the parser reads it (character references decoded). */
  title: string | null;
  titleTokens: readonly { location: BodyLocation; value: string }[];
  identifier: string | null;
  identifierToken: BodyLocation | null;
  /** For an `html-frame`: the whole element. */
  elementLocation: BodyLocation | null;
  tableCell: BodyLocation | null;
  referenceUses: readonly BodyReferenceUse[];
}

/** One text or element of the final output, and where the body writes it. */
export interface BodyRenderedEntry {
  /** `<profile>/<source|v1>/<plain|generated>/<flat|section>/<strict|relaxed>`. */
  configuration: string;
  location: BodyLocation;
  /** The location of the nearest `a` holding this entry (an `a` holds itself). */
  linkLocation: BodyLocation | null;
  /** `null` for a text. */
  tagName: string | null;
  text: string;
  alt: string | null;
  title: string | null;
  href: string | null;
  src: string | null;
  headingId: string | null;
}

export interface BodyRewriteInventory {
  sites: BodyRewriteSite[];
  tables: readonly { profile: string; location: BodyLocation; rows: readonly { location: BodyLocation; cells: readonly BodyLocation[] }[] }[];
  rendered: readonly BodyRenderedEntry[];
  codeRanges: readonly { kind: 'code' | 'inlineCode'; location: BodyLocation }[];
}

/** One of the ways a page's HTML is shown. */
export interface HtmlEvaluation {
  codeBlocks: 'plain' | 'generated';
  sectionWrap: boolean;
  policy: 'strict' | 'relaxed';
}

interface TreeNode {
  type: string;
  children?: TreeNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
  value?: unknown;
}

/** A destination in the parser's offsets (the body without a BOM). */
interface Found {
  kind: BodyDestinationKind;
  start: number;
  end: number;
  raw: string;
  address: string;
  definitionUses?: Set<'link' | 'image'>;
  /** What else to report about it; only collected for the rewrite inventory. */
  site?: SiteFacts;
}

/** `BodyRewriteSite` in the parser's offsets. */
interface SiteFacts {
  label: string | null;
  destinationToken: Range | null;
  labelToken: Range | null;
  title: string | null;
  titleTokens: Array<{ range: Range; value: string }>;
  identifier: string | null;
  identifierToken: Range | null;
  elementLocation: Range | null;
  referenceUses: Array<{ range: Range; label: string; identifier: string; identifierToken: Range | null; kind: 'link' | 'image' }>;
  /** For an `html-link`: the source offset of its start tag, to find the `a` it shows. */
  tagStart?: number;
}

const NO_SITE: SiteFacts = {
  label: null,
  destinationToken: null,
  labelToken: null,
  title: null,
  titleTokens: [],
  identifier: null,
  identifierToken: null,
  elementLocation: null,
  referenceUses: [],
};

/**
 * Start tags and closing tags already read, per `html` node. A node is named by
 * where it is, not by its value: the trees each way of showing the page copies
 * hold their own strings, and comparing those on every read would cost the
 * length of the node each time.
 */
interface TagCache {
  startTags: Map<string, StartTag | null>;
  tagEnds: Map<string, number | null>;
  closingTags: Map<string, number[]>;
}

const createTagCache = (): TagCache => ({ startTags: new Map(), tagEnds: new Map(), closingTags: new Map() });

const nodeKey = (start: number, value: string): string => `${start}:${value.length}`;

function cached<K, V>(map: Map<K, V>, key: K, make: () => V): V {
  if (map.has(key)) return map.get(key) as V;
  const value = make();
  map.set(key, value);
  return value;
}

const startTagAt = (cache: TagCache, start: number, value: string, at: number): StartTag | null =>
  cached(cache.startTags, `${nodeKey(start, value)}:${at}`, () => readStartTag(value, at));

const startTagEndAt = (cache: TagCache, start: number, value: string, at: number): number | null =>
  cached(cache.tagEnds, `${nodeKey(start, value)}:${at}`, () => scanStartTag(value, at)?.end ?? null);

/** What one parser profile's listing gathers for the rewrite inventory, beyond the destinations. */
interface Collector {
  profile: BodyParserProfile;
  constructs: Map<number, ConstructTokens>;
  tables: Array<{ location: Range; rows: Array<{ location: Range; cells: Range[] }> }>;
  codeRanges: Array<{ kind: 'code' | 'inlineCode'; range: Range }>;
  headings: Set<number>;
  /** Where the links Crowi's transforms and GFM made are written; the parser gave them no position. */
  linkRanges: Map<Link, Range>;
  rendered: BodyRenderedEntry[];
  /** The text each raw `<a>` shows, by the source offset of its start tag. */
  htmlLabels: Map<number, string>;
}

const createCollector = (profile: BodyParserProfile): Collector => ({
  profile,
  constructs: new Map(),
  tables: [],
  codeRanges: [],
  headings: new Set(),
  linkRanges: new Map(),
  rendered: [],
  htmlLabels: new Map(),
});

interface Scan {
  body: string;
  /** The body as the parser counts it: without a leading BOM. */
  source: string;
  bom: number;
  tokens: SourceTokens;
  /** Where each text node's value came from, or `null` when it cannot be told. */
  mappings: Map<Text, SourceMapping | null>;
  origins: Map<Text, number>;
  found: Found[];
  cache: TagCache;
  collector?: Collector;
}

const unlocated = (scan: Scan, offset: number): ImportBundleError => new ImportBundleError('import.link.unlocated_destination', { offset: offset + scan.bom });

const walkTree = (root: TreeNode, visit: (node: TreeNode) => void): void => {
  const stack: TreeNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop() as TreeNode;
    visit(node);
    if (node.children) for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
  }
};

// --- Markdown ----------------------------------------------------------------

/** Maps every text node back to the source; runs of nodes without a position are handled as one. */
function mapTextNodes(scan: Scan, tree: Root): void {
  walkTree(tree as unknown as TreeNode, (node) => {
    if (node.type === 'text') {
      const range = nodeRange(node);
      const text = node as unknown as Text;
      if (!range) return;
      scan.mappings.set(text, mapValue(scan.tokens.text, range.start, range.end, text.value));
      scan.origins.set(text, range.start);
      return;
    }
    if (node.children) locateUnpositionedNodes(scan, node);
  });
}

/**
 * GFM's autolink pass replaces a text node with pieces that carry no position.
 * Their values concatenate back to the original text, so the whole run is
 * located between its positioned neighbours and each piece takes its share.
 */
function locateUnpositionedNodes(scan: Scan, parent: TreeNode): void {
  const children = parent.children as TreeNode[];
  const within = nodeRange(parent);
  const isUnpositioned = (node: TreeNode): boolean => !node.position && (node.type === 'text' || node.type === 'link');
  for (let i = 0; i < children.length; i++) {
    if (!isUnpositioned(children[i])) continue;
    let j = i;
    while (j < children.length && isUnpositioned(children[j])) j += 1;
    const run = children.slice(i, j);
    const lo = i > 0 ? nodeRange(children[i - 1])?.end : within?.start;
    const hi = j < children.length ? nodeRange(children[j])?.start : within?.end;
    const texts = run.flatMap((node) => (node.type === 'text' ? [node] : (node.children ?? []))) as unknown as Text[];
    const value = texts.map((text) => (typeof text.value === 'string' ? text.value : '')).join('');
    const mapping = lo === undefined || hi === undefined ? null : mapValue(scan.tokens.text, lo, hi, value);
    const origin = lo ?? within?.start ?? 0;
    let at = 0;
    const own = new Map<Text, SourceMapping | null>();
    for (const text of texts) {
      const length = typeof text.value === 'string' ? text.value.length : 0;
      const piece = mapping ? sliceMapping(mapping, at, at + length) : null;
      at += length;
      own.set(text, piece);
      scan.mappings.set(text, piece);
      scan.origins.set(text, origin);
    }
    for (const node of run) if (node.type === 'link') pushBareLink(scan, node as unknown as Link, own, origin);
    i = j - 1;
  }
}

/** A link GFM made without a position: its location is that of its visible text. */
function pushBareLink(scan: Scan, link: Link, own: Map<Text, SourceMapping | null>, origin: number): void {
  const child = link.children.length === 1 && link.children[0].type === 'text' ? link.children[0] : null;
  const mapping = child ? own.get(child) : null;
  const text = child?.value ?? '';
  const isThatText = link.url === text || link.url === `http://${text}` || link.url === `mailto:${text}`;
  const range = mapping && isThatText ? sourceRange(scan.source, mapping, text, 0, text.length) : null;
  if (!range) throw unlocated(scan, origin);
  scan.found.push({
    kind: 'link',
    start: range.start,
    end: range.end,
    raw: scan.source.slice(range.start, range.end),
    address: link.url,
    ...(scan.collector ? { site: { ...NO_SITE, label: text } } : {}),
  });
  scan.collector?.linkRanges.set(link, range);
}

// --- what the parse tree shows -----------------------------------------------

/** The visible text of a node's content: its text and code, and the alt of its images (not its HTML). */
function visibleText(node: TreeNode): string {
  const parts: string[] = [];
  walkTree(node, (child) => {
    if (child.type === 'text' || child.type === 'inlineCode') parts.push(String(child.value));
    else if (child.type === 'image' || child.type === 'imageReference') parts.push(String((child as { alt?: unknown }).alt ?? ''));
  });
  return parts.join('');
}

/** Tables, code and headings as the parser made them, before any transform. */
function collectStructure(collector: Collector, tree: Root): void {
  walkTree(tree as unknown as TreeNode, (node) => {
    const range = nodeRange(node);
    if (!range) return;
    if (node.type === 'code' || node.type === 'inlineCode') collector.codeRanges.push({ kind: node.type, range });
    else if (node.type === 'heading') collector.headings.add(range.start);
    else if (node.type === 'table') {
      const rows = (node.children ?? []).flatMap((row) => {
        const location = nodeRange(row);
        const cells = (row.children ?? []).flatMap((cell) => nodeRange(cell) ?? []);
        return location ? [{ location, cells }] : [];
      });
      collector.tables.push({ location: range, rows });
    }
  });
}

/** The token facts of the link, image or definition that starts at `start`. */
function markdownSite(collector: Collector, node: TreeNode, start: number): SiteFacts {
  const tokens = collector.constructs.get(start);
  const { title: parsedTitle, alt, identifier } = node as { title?: string | null; alt?: string | null; identifier?: string };
  const title = parsedTitle ?? null;
  const nonEmpty = (range: Range | undefined): Range | null => (range && range.start < range.end ? range : null);
  const definition = node.type === 'definition';
  return {
    ...NO_SITE,
    label: definition ? null : node.type === 'image' ? (alt ?? '') : visibleText(node),
    destinationToken: nonEmpty(tokens?.destination),
    labelToken: definition ? null : nonEmpty(tokens?.label),
    title,
    titleTokens: title !== null && tokens?.title ? [{ range: tokens.title, value: title }] : [],
    identifier: definition ? (identifier ?? null) : null,
    identifierToken: definition ? nonEmpty(tokens?.identifier) : null,
    referenceUses: [],
  };
}

/** Positioned `link` / `image` / `definition` nodes, and how definitions are used. */
function collectMarkdown(scan: Scan, tree: Root): void {
  const winners = new Map<string, Found>();
  const references: Array<{ identifier: string; use: 'link' | 'image'; node: TreeNode }> = [];
  const identifierKey = (node: TreeNode): string => String((node as { identifier?: unknown }).identifier).toUpperCase();
  const definitionDestinations = new Map(scan.tokens.definitions.map((d) => [d.start, d.destination]));

  walkTree(tree as unknown as TreeNode, (node) => {
    if (node.type === 'linkReference' || node.type === 'imageReference') {
      references.push({ identifier: identifierKey(node), use: node.type === 'linkReference' ? 'link' : 'image', node });
      return;
    }
    if (node.type !== 'link' && node.type !== 'image' && node.type !== 'definition') return;
    const range = nodeRange(node);
    if (!range) return;
    const url = (node as unknown as Link | Image).url;

    if (node.type === 'definition') {
      const destination = definitionDestinations.get(range.start);
      const found: Found = {
        kind: 'definition',
        start: range.start,
        end: range.end,
        raw: destination ? scan.source.slice(destination.start, destination.end) : '',
        address: url,
        definitionUses: new Set(),
        ...(scan.collector ? { site: markdownSite(scan.collector, node, range.start) } : {}),
      };
      if (!winners.has(identifierKey(node))) winners.set(identifierKey(node), found);
      scan.found.push(found);
      return;
    }

    const resource = scan.tokens.resources.get(range.end);
    let raw: string;
    if (resource !== undefined) raw = resource ? scan.source.slice(resource.start, resource.end) : '';
    else if (scan.source[range.start] === '<' && scan.source[range.end - 1] === '>') raw = scan.source.slice(range.start + 1, range.end - 1);
    else raw = scan.source.slice(range.start, range.end);
    scan.found.push({
      kind: node.type,
      start: range.start,
      end: range.end,
      raw,
      address: url,
      ...(scan.collector ? { site: markdownSite(scan.collector, node, range.start) } : {}),
    });
  });

  for (const { identifier, use, node } of references) {
    const winner = winners.get(identifier);
    winner?.definitionUses?.add(use);
    const range = nodeRange(node);
    if (!winner?.site || !range || !scan.collector) continue;
    const { alt, identifier: parsed } = node as { alt?: string | null; identifier?: string };
    winner.site.referenceUses.push({
      range,
      label: use === 'image' ? (alt ?? '') : visibleText(node),
      identifier: parsed ?? '',
      identifierToken: scan.collector.constructs.get(range.start)?.identifier ?? null,
      kind: use,
    });
  }
}

// --- Crowi's own notations ---------------------------------------------------

function collectTextDestinations(scan: Scan): DestinationTransformObserver {
  const recognized = (notation: DestinationNotation, node: Text, start: number, end: number, link: Link, address: string): void => {
    const origin = scan.origins.get(node) ?? 0;
    const fail = (): ImportBundleError => unlocated(scan, origin);
    const mapping = scan.mappings.get(node);
    if (!mapping) throw fail();
    const value = node.value;
    const range = sourceRange(scan.source, mapping, value, start, end);
    if (!range) throw fail();

    // The inner part of a construct, as source text.
    const inner = (from: number, to: number): string => {
      if (from >= to) return '';
      return scan.source.slice(mapping.from[from], mapping.to[to - 1]);
    };
    let raw: string;
    if (notation === 'mention') {
      raw = scan.source.slice(range.start, range.end);
    } else if (notation === 'wikilink') {
      if (mapping.reference[start + 1]) throw fail();
      // Searched within this wikilink only: a text can hold many.
      const pipe = value.slice(start + 2, end - 2).indexOf('|');
      const stop = pipe >= 0 ? start + 2 + pipe : end - 2;
      raw = scan.source.slice(mapping.to[start + 1], mapping.from[stop]);
    } else {
      raw = inner(value.indexOf('](', start) + 2, end - 1);
      if (decodeMarkdown(raw) !== address) throw fail();
    }
    let site: SiteFacts | undefined;
    if (scan.collector) {
      const label = link.children[0]?.type === 'text' ? link.children[0].value : null;
      // The parts of a raw-space link as they sit in the body.
      const part = (from: number, to: number): Range | null => sourceRange(scan.source, mapping, value, from, to);
      const close = notation === 'raw-space-link' ? value.indexOf('](', start) : -1;
      site = {
        ...NO_SITE,
        label,
        labelToken: close < 0 ? null : part(start + 1, close),
        destinationToken: close < 0 ? null : part(close + 2, end - 1),
      };
      scan.collector.linkRanges.set(link, range);
    }
    scan.found.push({ kind: notation, start: range.start, end: range.end, raw, address, ...(site ? { site } : {}) });
  };

  return {
    recognized,
    split(source, node, start, end) {
      const mapping = scan.mappings.get(source);
      scan.mappings.set(node, mapping ? sliceMapping(mapping, start, end) : null);
      scan.origins.set(node, scan.origins.get(source) ?? 0);
    },
  };
}

// --- HTML --------------------------------------------------------------------

/** The sanitizer's view of one run, and the facts it reports along the way. */
interface HtmlRun {
  observer: SanitizeObserver;
  /** Elements of the output that carry an accepted URL attribute. */
  accepted: WeakMap<object, Array<{ offset: number | undefined; attribute: 'href' | 'src'; value: string }>>;
  rejected: Array<{ offset: number | undefined; attribute: 'href' | 'src'; value: string }>;
  /** Offsets of the positioned elements whose attribute reached the URL gate, by attribute and value. */
  checked: Map<string, Set<number>>;
  rawNodes: Map<object, TreeNode>;
  parts: Array<{ node: object; offset: number; length: number }>;
  origins: Map<object, { source: object; at: number }>;
}

/** The run's own observer followed by the projection's. */
function withProjection(run: SanitizeObserver, projection: SanitizeObserver): SanitizeObserver {
  return {
    ...run,
    cloned(source, clone) {
      run.cloned?.(source, clone);
      projection.cloned?.(source, clone);
    },
    rawPart(node, offset, length) {
      run.rawPart?.(node, offset, length);
      projection.rawPart?.(node, offset, length);
    },
    positioned: projection.positioned,
    emitted: projection.emitted,
    merged: projection.merged,
  };
}

function createHtmlRun(): HtmlRun {
  const run: HtmlRun = { accepted: new WeakMap(), rejected: [], checked: new Map(), rawNodes: new Map(), parts: [], origins: new Map(), observer: {} };
  run.observer = {
    cloned(source, clone) {
      run.origins.set(clone, { source, at: 0 });
      const records = run.accepted.get(source);
      if (records) run.accepted.set(clone, [...records]);
    },
    rawSegment(source, segment, start) {
      run.origins.set(segment, { source, at: start });
    },
    rawPart(node, offset, length) {
      run.parts.push({ node, offset, length });
    },
    urlCheck(offset, attribute, value, ok) {
      if (offset !== undefined) {
        const key = `${attribute} ${value}`;
        run.checked.set(key, (run.checked.get(key) ?? new Set()).add(offset));
      }
      if (!ok) run.rejected.push({ offset, attribute, value });
    },
    element(element, offset, attribute, value) {
      const records = run.accepted.get(element) ?? [];
      records.push({ offset, attribute, value });
      run.accepted.set(element, records);
    },
  };
  return run;
}

const ASCII_WS_EDGE_RE = /^[\t\n\f\r ]+|[\t\n\f\r ]+$/g;

/** The facts of the start tag that holds a URL attribute, at `at` in an `html` node's value. */
function htmlSite(scan: Scan, kind: BodyDestinationKind, tag: StartTag, mapping: SourceMapping, node: { start: number; value: string }, at: number): SiteFacts {
  const { value } = node;
  const written = (from: number, to: number): Range | null => sourceRange(scan.source, mapping, value, from, to, (slice) => slice);
  const titles = tag.titles.map((title) => ({ range: written(title.start, title.end), value: title.value }));
  const title = tag.attributes.get('title')?.value ?? null;

  let elementLocation: Range | null = null;
  if (kind === 'html-frame') {
    const closings = cached(scan.cache.closingTags, nodeKey(node.start, value), () => indexClosingTags(value, 'iframe'));
    const closing = findClosingTag(closings, tag.end);
    const end = closing === undefined ? null : scanEndTag(value, closing);
    if (end !== null) elementLocation = written(at, end);
  }

  return {
    ...NO_SITE,
    label: kind === 'html-image' ? (tag.attributes.get('alt')?.value ?? null) : kind === 'html-frame' ? title : null,
    title,
    // Every title or none: a title left out would be left as it is by a rewrite.
    titleTokens: titles.every((entry) => entry.range !== null) ? (titles as SiteFacts['titleTokens']) : [],
    elementLocation,
    ...(kind === 'html-link' ? { tagStart: mapping.from[at] } : {}),
  };
}

/** Resolves one URL attribute the sanitizer saw back to where it is written in the body. */
function locateAttribute(
  scan: Scan,
  run: HtmlRun,
  htmlMappings: Map<number, SourceMapping | null>,
  record: { offset: number | undefined; attribute: 'href' | 'src'; value: string },
): void {
  const { offset } = record;
  if (offset === undefined) throw unlocated(scan, 0);
  const part = run.parts[partitionPoint(run.parts, (candidate) => candidate.offset <= offset) - 1];
  // Outside every raw part: an element Markdown made, listed by its own node.
  if (!part || offset >= part.offset + part.length) return;

  let node = part.node;
  let at = offset - part.offset;
  for (let origin = run.origins.get(node); origin; origin = run.origins.get(node)) {
    at += origin.at;
    node = origin.source;
  }
  const html = run.rawNodes.get(node) as (TreeNode & Html) | undefined;
  const start = html ? nodeRange(html)?.start : undefined;
  if (!html || start === undefined) throw unlocated(scan, 0);
  const mapping = htmlMappings.get(start);
  const value = html.value;
  const tag = startTagAt(scan.cache, start, value, at);
  const attribute = tag?.attributes.get(record.attribute);
  if (!mapping || !tag || !attribute || attribute.value !== record.value) throw unlocated(scan, start);

  const range = sourceRange(scan.source, mapping, value, attribute.start, attribute.end, (slice) => slice);
  if (!range) throw unlocated(scan, start);

  // The text between the quotes (or the unquoted value), in value offsets.
  const written = value.slice(attribute.start, attribute.end);
  const equals = written.indexOf('=');
  let from = written.length;
  let to = written.length;
  if (equals >= 0) {
    from = equals + 1;
    while (from < written.length && /[\t\n\f\r ]/.test(written[from])) from += 1;
    const quote = written[from];
    if (quote === '"' || quote === "'") {
      from += 1;
      to = written.length - 1;
    }
  }
  const raw = from < to ? scan.source.slice(mapping.from[attribute.start + from], mapping.to[attribute.start + to - 1]) : '';
  const address = record.value.replace(ASCII_WS_EDGE_RE, '');
  const kind: BodyDestinationKind = record.attribute === 'href' ? 'html-link' : tag.tagName === 'iframe' ? 'html-frame' : 'html-image';
  scan.found.push({
    kind,
    start: range.start,
    end: range.end,
    raw,
    address,
    ...(scan.collector ? { site: htmlSite(scan, kind, tag, mapping, { start, value }, at) } : {}),
  });
}

function probeOrigin(body: string): string {
  let n = 0;
  while (body.includes(`crowi-import-probe-${n}.invalid`)) n += 1;
  return `https://crowi-import-probe-${n}.invalid`;
}

const generatedFragment = (value: string): Html => {
  const node: Html = { type: 'html', value };
  markGeneratedHtml(node);
  return node;
};

/** Replaces the nodes `replace` returns something for, in a tree the caller owns. */
function replaceNodes(tree: Root, replace: (node: TreeNode) => Html | null): void {
  walkTree(tree as unknown as TreeNode, (node) => {
    if (!node.children) return;
    node.children = node.children.map((child) => (replace(child) as unknown as TreeNode | null) ?? child);
  });
}

const hasNode = (tree: Root, test: (node: TreeNode) => boolean): boolean => {
  let found = false;
  walkTree(tree as unknown as TreeNode, (node) => {
    if (!found && test(node)) found = true;
  });
  return found;
};

/** The v1 heading fix, one top-level node at a time, so that what it makes keeps the paragraph's position. */
function fixV1HeadingsLocated(tree: Root): void {
  tree.children = tree.children.flatMap((child) => {
    const single: Root = { type: 'root', children: [child] };
    remarkFixV1Headings()(single);
    for (const node of single.children) if (node !== child) node.position = child.position;
    return single.children;
  });
}

/** Gives the text and links the transforms made the position the listing knows for them. */
function positionTransformed(scan: Scan, collector: Collector, tree: Root): void {
  walkTree(tree as unknown as TreeNode, (node) => {
    if (node.position) return;
    let range = node.type === 'link' ? collector.linkRanges.get(node as unknown as Link) : undefined;
    if (node.type === 'text') {
      const mapping = scan.mappings.get(node as unknown as Text);
      if (mapping && mapping.from.length > 0) range = { start: mapping.from[0], end: mapping.to[mapping.to.length - 1] };
    }
    if (!range) return;
    const point = (offset: number) => ({ line: 1, column: offset + 1, offset });
    node.position = { start: point(range.start), end: point(range.end) };
  });
}

/**
 * The HTML attributes of the tree. The same transformed tree is shown in
 * several ways — with or without the v1 heading fix, with code blocks as plain
 * `<pre><code>` or replaced by generated output, with or without section wrap,
 * strict or relaxed — and the result is their union.
 */
function collectHtmlDestinations(scan: Scan, tree: Root, only?: HtmlEvaluation): void {
  const { collector } = scan;
  // The rendered projection is wanted with or without HTML in the body.
  if (!collector && !hasNode(tree, (node) => node.type === 'html')) return;

  // Every node was made with a position by the parser, so a start offset finds it in any copy.
  const htmlMappings = new Map<number, SourceMapping | null>();
  walkTree(tree as unknown as TreeNode, (node) => {
    const range = nodeRange(node);
    if (node.type !== 'html' || !range || typeof node.value !== 'string') return;
    htmlMappings.set(range.start, mapValue(scan.tokens.html, range.start, range.end, node.value));
  });

  // Math is replaced by generated output in every variant: nothing in it becomes a URL.
  replaceNodes(tree, (node) => {
    if (node.type === 'math') return generatedFragment('<div class="katex-block"></div>');
    if (node.type === 'inlineMath') return generatedFragment('<span class="katex-inline"></span>');
    return null;
  });

  const shape = (root: Root): string => root.children.map((child) => child.type).join(',');
  const fixed = structuredClone(tree);
  if (collector) fixV1HeadingsLocated(fixed);
  else remarkFixV1Headings()(fixed);
  const trees = only || shape(fixed) === shape(tree) ? [tree] : [tree, fixed];

  const isHighlighted = (node: TreeNode): boolean =>
    node.type === 'code' && typeof (node as unknown as Code).lang === 'string' && (node as unknown as Code).lang?.trim() !== '';
  const forms: Array<{ root: Root; name: string }> = [];
  for (const candidate of trees) {
    const source = candidate === tree ? 'source' : 'v1';
    if (only?.codeBlocks !== 'generated') forms.push({ root: candidate, name: `${source}/plain` });
    if (only?.codeBlocks !== 'plain' && (only !== undefined || hasNode(candidate, isHighlighted))) {
      const generated = structuredClone(candidate);
      replaceNodes(generated, (node) => (isHighlighted(node) ? generatedFragment('<pre></pre>') : null));
      forms.push({ root: generated, name: `${source}/generated` });
    }
  }

  const probe = probeOrigin(scan.body);
  const seen = new Set<string>();
  const slotNonce = '0'.repeat(32);
  for (const { root: form, name } of forms) {
    const wraps = only ? [only.sectionWrap] : hasNode(form, (node) => node.type === 'heading') ? [false, true] : [false];
    for (const sectionWrap of wraps) {
      for (const policy of only ? [only.policy] : (['strict', 'relaxed'] as const)) {
        const run = createHtmlRun();
        const projection = collector
          ? createRenderedProjection({
              bom: scan.bom,
              origins: run.origins,
              rawNodes: run.rawNodes,
              htmlMappings,
              startTagEnd: (start, value, at) => startTagEndAt(scan.cache, start, value, at),
              headings: collector.headings,
            })
          : undefined;
        const hast = renderMdastToHast(form, {
          sectionWrap,
          observer: {
            rawNode: (source, rawNode) => {
              run.rawNodes.set(rawNode, source as TreeNode);
            },
          },
        });
        if (!hast) continue;
        const result = sanitizeWebHast(hast, {
          policy,
          slotNonce,
          iframeOrigins: policy === 'relaxed' ? { webOrigin: probe, apiOrigin: probe, artifactOrigin: null } : undefined,
          observer: projection ? withProjection(run.observer, projection.observer) : run.observer,
        });
        if (result.failure) throw new ImportBundleError('import.link.parse_failed');
        if (collector && projection) {
          const configuration = `${collector.profile}/${name}/${sectionWrap ? 'section' : 'flat'}/${policy}`;
          // The first non-empty text among the `a` elements of one start tag, per configuration.
          const labels = new Map<number, string>();
          for (const { entry, tagStart } of projection.project(result.tree, configuration)) {
            collector.rendered.push(entry);
            if (tagStart !== undefined && !labels.get(tagStart)) labels.set(tagStart, entry.text);
          }
          // Configurations that differ are settled by the first one that has the element.
          for (const [tagStart, label] of labels) if (!collector.htmlLabels.has(tagStart)) collector.htmlLabels.set(tagStart, label);
        }

        const records = only ? [] : [...run.rejected];
        walkTree(result.tree as unknown as TreeNode, (node) => {
          records.push(...(run.accepted.get(node) ?? []));
        });
        // The parser's formatting-element copies (`<a>` reopened in the next
        // block) carry no position. Each repeats an attribute of an element
        // that has one — which may itself have been left empty and dropped —
        // so the copy stands for those.
        const before = scan.found.length;
        // One copy resolves them for all the others with the same attribute and value.
        const resolvedCopies = new Set<string>();
        for (const record of records) {
          const key = `${record.attribute} ${record.value}`;
          if (record.offset === undefined) {
            if (resolvedCopies.has(key)) continue;
            resolvedCopies.add(key);
          }
          const standsFor = record.offset === undefined ? run.checked.get(key) : undefined;
          for (const offset of standsFor ?? [record.offset]) locateAttribute(scan, run, htmlMappings, { ...record, offset });
        }
        // The same attribute is met in several variants (and in parser clones).
        const added = scan.found.splice(before);
        for (const found of added) {
          const key = `${found.kind} ${found.start} ${found.end} ${found.raw} ${found.address}`;
          if (seen.has(key)) continue;
          seen.add(key);
          scan.found.push(found);
        }
      }
    }
  }
}

// --- assembly ----------------------------------------------------------------

function headingDeps(): HeadingDeps {
  return {
    GithubSlugger: defaultExport('github-slugger') as HeadingDeps['GithubSlugger'],
    mdastToString: (requireEsm('mdast-util-to-string') as { toString: HeadingDeps['mdastToString'] }).toString,
  };
}

function splitUrl(url: string): { query: string | null; fragment: string | null } {
  const hashAt = url.indexOf('#');
  const before = hashAt < 0 ? url : url.slice(0, hashAt);
  const queryAt = before.indexOf('?');
  return { query: queryAt < 0 ? null : before.slice(queryAt + 1), fragment: hashAt < 0 ? null : url.slice(hashAt + 1) };
}

function toDestination(scan: Scan, found: Found): BodyDestination {
  const url = found.kind === 'mention' ? null : found.kind === 'wikilink' ? wikiLinkTargetToHref(found.address) : found.address;
  const start = found.start + scan.bom;
  const end = found.end + scan.bom;
  return {
    kind: found.kind,
    location: { start, end, unit: 'utf16' },
    expectedText: scan.body.slice(start, end),
    destination: { raw: found.raw, ...(url === null ? { query: null, fragment: null } : splitUrl(url)) },
    address: found.address,
    ...(found.definitionUses ? { definitionUses: [...found.definitionUses] } : {}),
  };
}

interface Listed {
  destination: BodyDestination;
  found: Found;
}

function enumerate(body: string, profile: BodyParserProfile, only?: HtmlEvaluation, collector?: Collector, cache = createTagCache()): Listed[] {
  const bom = body.charCodeAt(0) === 0xfeff ? 1 : 0;
  const source = body.slice(bom);
  const processor = createCrowiProfileProcessor(profile);
  const tree = processor.parse(body);
  const scan: Scan = {
    body,
    source,
    bom,
    tokens: readDestinationTokens(source, processor.data('micromarkExtensions') as unknown[], collector?.constructs),
    mappings: new Map(),
    origins: new Map(),
    found: [],
    cache,
    collector,
  };

  if (collector) collectStructure(collector, tree);
  mapTextNodes(scan, tree);
  collectMarkdown(scan, tree);

  // The renderer's order (`buildCorePlugins`, then breaks and emoji), with the
  // unadjusted positions and the original body it hands to these steps.
  const observer = collectTextDestinations(scan);
  applyFrontmatter(tree);
  applyGithubAlerts(tree, body);
  applyHeadings(tree, headingDeps(), { toc: [] });
  applyRawSpaceLinks(tree, body, { rawSpaceLinks: [] }, observer);
  applyImageAttrs(tree, observer);
  applyWikiLinks(tree, { wikiLinks: [] }, observer);
  applyMentions(tree, { mentions: [] }, observer);
  applyNormalizeHtmlBreaks(tree);
  const remarkBreaks = defaultExport('remark-breaks') as () => (tree: Root) => void;
  remarkBreaks()(tree);
  const remarkEmoji = defaultExport('remark-emoji') as RemarkEmojiFn;
  (makeEmojiUnifiedPlugin(remarkEmoji).call(processor) as (tree: Root) => void)(tree);

  if (collector) positionTransformed(scan, collector, tree);
  collectHtmlDestinations(scan, tree, only);
  return scan.found.map((found) => ({ destination: toDestination(scan, found), found }));
}

/** Parser failures carry nothing of the body. */
function guarded<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof ImportBundleError) throw error;
    // No message or stack of the parser: they can quote the body.
    throw new ImportBundleError('import.link.parse_failed');
  }
}

const listProfile = (body: string, profile: BodyParserProfile, only?: HtmlEvaluation, collector?: Collector, cache?: TagCache): Listed[] =>
  guarded(() => enumerate(body, profile, only, collector, cache).sort((a, b) => compareLocated(a.destination, b.destination)));

/**
 * One parser profile's destinations, in source order. Not part of the package's
 * public API. With `only`, the HTML ones are those that pass the URL gate in
 * that single way of showing the page, to compare against its actual output.
 */
export function enumerateProfileDestinations(body: string, profile: BodyParserProfile, only?: HtmlEvaluation): BodyDestination[] {
  return listProfile(body, profile, only).map((listed) => listed.destination);
}

const compareLocated = (a: { location: BodyLocation }, b: { location: BodyLocation }): number =>
  a.location.start - b.location.start || a.location.end - b.location.end;

/** The profiles to read, after the body's size is checked. */
function profilesFor(body: string): BodyParserProfile[] {
  if (Buffer.byteLength(body, 'utf8') > IMPORT_LIMITS.bodyBytes) {
    throw new ImportBundleError('import.bound.exceeded', { limit: IMPORT_LIMITS.bodyBytes });
  }
  // Without a `$` the two profiles parse the same.
  return body.includes('$') ? ['core', 'katex'] : ['core'];
}

const destinationKey = ({ kind, location, destination, address }: BodyDestination): string =>
  JSON.stringify([kind, location.start, location.end, destination.raw, address]);

/** `definitionUses` in a fixed order, without repeats. */
function orderUses(destination: BodyDestination): void {
  const uses = destination.definitionUses;
  if (uses) destination.definitionUses = (['link', 'image'] as const).filter((use) => uses.includes(use));
}

/**
 * Every destination of `body`, ascending by start (then end). Both parser
 * profiles are read — a later Crowi may or may not have the math plugin — and
 * overlapping results are returned as they are.
 */
export function enumerateBodyDestinations(body: string): BodyDestination[] {
  const merged = new Map<string, BodyDestination>();
  const cache = createTagCache();
  for (const profile of profilesFor(body)) {
    for (const { destination: found } of listProfile(body, profile, undefined, undefined, cache)) {
      const key = destinationKey(found);
      const previous = merged.get(key);
      if (!previous) {
        merged.set(key, found);
        continue;
      }
      if (found.definitionUses) previous.definitionUses = [...(previous.definitionUses ?? []), ...found.definitionUses];
    }
  }
  for (const found of merged.values()) orderUses(found);
  return [...merged.values()].sort(compareLocated);
}

/** The smallest table cell of `cells` (disjoint, ascending) that holds `[start, end)`. */
function cellHolding(cells: readonly Range[], start: number, end: number): Range | null {
  const cell = cells[partitionPoint(cells, (candidate) => candidate.start <= start) - 1];
  return cell && end <= cell.end ? cell : null;
}

const toLocation = (range: Range, bom: number): BodyLocation => ({ start: range.start + bom, end: range.end + bom, unit: 'utf16' });

/** One profile's sites, with every offset turned into a location of the body. */
function profileSites(listed: Listed[], collector: Collector, bom: number): BodyRewriteSite[] {
  const at = (range: Range): BodyLocation => toLocation(range, bom);
  const atOrNull = (range: Range | null): BodyLocation | null => (range ? at(range) : null);
  const cells = collector.tables.flatMap((table) => table.rows.flatMap((row) => row.cells));
  const cellOf = (range: Range): BodyLocation | null => atOrNull(cellHolding(cells, range.start, range.end));

  return listed.map(({ destination, found }) => {
    const facts = found.site ?? NO_SITE;
    return {
      destination,
      label: found.kind === 'html-link' && facts.tagStart !== undefined ? (collector.htmlLabels.get(facts.tagStart) ?? '') : facts.label,
      destinationToken: atOrNull(facts.destinationToken),
      labelToken: atOrNull(facts.labelToken),
      title: facts.title,
      titleTokens: facts.titleTokens.map((token) => ({ location: at(token.range), value: token.value })),
      identifier: facts.identifier,
      identifierToken: atOrNull(facts.identifierToken),
      elementLocation: atOrNull(facts.elementLocation),
      tableCell: cellOf(found),
      referenceUses: facts.referenceUses.map((use) => ({
        location: at(use.range),
        label: use.label,
        identifier: use.identifier,
        identifierToken: atOrNull(use.identifierToken),
        tableCell: cellOf(use.range),
        kind: use.kind,
      })),
    };
  });
}

/**
 * `enumerateBodyDestinations` with what rewriting each of them needs — the
 * source tokens, the shown text and title, the references of a definition —
 * and what every way of showing the page puts on screen, tied to the body.
 */
export function enumerateBodyRewriteSites(body: string): BodyRewriteInventory {
  const profiles = profilesFor(body);
  const bom = body.charCodeAt(0) === 0xfeff ? 1 : 0;
  const at = (range: Range): BodyLocation => toLocation(range, bom);
  const cache = createTagCache();

  const merged = new Map<string, { site: BodyRewriteSite; uses: Map<string, BodyReferenceUse> }>();
  const tables: BodyRewriteInventory['tables'][number][] = [];
  const rendered: BodyRenderedEntry[] = [];
  const codeRanges = new Map<string, BodyRewriteInventory['codeRanges'][number]>();

  for (const profile of profiles) {
    const collector = createCollector(profile);
    const listed = listProfile(body, profile, undefined, collector, cache);
    for (const site of guarded(() => profileSites(listed, collector, bom))) {
      const key = destinationKey(site.destination);
      let previous = merged.get(key);
      if (previous) {
        const { definitionUses } = site.destination;
        const earlier = previous.site.destination;
        if (definitionUses) earlier.definitionUses = [...(earlier.definitionUses ?? []), ...definitionUses];
      } else {
        previous = { site, uses: new Map() };
        merged.set(key, previous);
      }
      for (const use of site.referenceUses) {
        const useKey = `${use.kind} ${use.location.start} ${use.location.end}`;
        if (!previous.uses.has(useKey)) previous.uses.set(useKey, use);
      }
    }
    for (const table of collector.tables) {
      tables.push({
        profile,
        location: at(table.location),
        rows: table.rows.map((row) => ({ location: at(row.location), cells: row.cells.map(at) })),
      });
    }
    for (const { kind, range } of collector.codeRanges) codeRanges.set(`${kind} ${range.start} ${range.end}`, { kind, location: at(range) });
    for (const entry of collector.rendered) rendered.push(entry);
  }

  const sites = [...merged.values()].map(({ site, uses }) => {
    orderUses(site.destination);
    return { ...site, referenceUses: [...uses.values()].sort(compareLocated) };
  });
  sites.sort((a, b) => compareLocated(a.destination, b.destination));
  return {
    sites,
    tables,
    rendered,
    codeRanges: [...codeRanges.values()].sort(compareLocated),
  };
}
