/**
 * Crowi's own text notations (raw-space links, image attribute blocks,
 * `[[wikilinks]]`, `@mentions`) as pure tree transforms. The renderer and the
 * data import's destination listing call the same functions; an optional
 * observer reports which part of which text node each step used.
 */
import {
  IMAGE_ALIGN_VALUES,
  IMAGE_FLOAT_VALUES,
  isRawSpaceLinkRecoverable,
  type RawSpaceLinkMatch,
  scanRawSpaceLinkGrammar,
  validateImageSize,
  wikiLinkTargetToHref,
} from '@crowi/api-contract';
import type { Image, Link, Paragraph, PhrasingContent, Root, Text } from 'mdast';
import type { Position } from 'unist';

export type DestinationNotation = 'raw-space-link' | 'wikilink' | 'mention';

/** Ranges are UTF-16 offsets into `source.value` as it was when the step ran. */
export interface DestinationTransformObserver {
  /** `[start, end)` of `source` was recognised as `notation` and became `node`. */
  recognized?(notation: DestinationNotation, source: Text, start: number, end: number, node: Link, address: string): void;
  /** `node` now holds `[start, end)` of `source`; `node` is `source` itself when it was trimmed in place. */
  split?(source: Text, node: Text, start: number, end: number): void;
  /** `[start, end)` of `source` was removed from the text. */
  consumed?(source: Text, start: number, end: number): void;
}

type TreeNode = { type?: string; children?: unknown[] };

/** A new text node holding `[start, end)` of `source`, reported to the observer. */
function slice(source: Text, start: number, end: number, observer?: DestinationTransformObserver): Text {
  const node: Text = { type: 'text', value: source.value.slice(start, end) };
  observer?.split?.(source, node, start, end);
  return node;
}

/** Rewrites the text children of every node `enter` accepts; never descends into `code` / `inlineCode`. */
function expandTextNodes(tree: Root, enter: (node: TreeNode) => boolean, expand: (text: Text) => PhrasingContent[]): void {
  const walk = (node: TreeNode): void => {
    if (node.type === 'code' || node.type === 'inlineCode') return;
    if (!Array.isArray(node.children)) return;
    if (enter(node)) {
      const out: PhrasingContent[] = [];
      for (const child of node.children as PhrasingContent[]) {
        if (child.type === 'text') out.push(...expand(child));
        else out.push(child);
      }
      node.children = out;
    }
    for (const child of node.children) walk(child as TreeNode);
  };
  walk(tree);
}

// --- raw-space links ---------------------------------------------------------

/**
 * Recovers `[label](/absolute path with spaces)`, which CommonMark leaves as
 * literal text, into a `link`. Never recovers inside an existing `link` /
 * `linkReference`: a link nested in a link is not valid mdast.
 *
 * The escape check re-slices the raw `body` by the text node's `position` (a
 * text node without one is taken as unescaped) and correlates the value and raw
 * matches by ordinal, because other escapes earlier in the same run shift the
 * two offset spaces apart.
 */
export function applyRawSpaceLinks(tree: Root, body: string, sink: { rawSpaceLinks: string[] }, observer?: DestinationTransformObserver): void {
  const walk = (node: TreeNode): void => {
    if (node.type === 'code' || node.type === 'inlineCode' || node.type === 'link' || node.type === 'linkReference') return;
    if (!Array.isArray(node.children)) return;
    const out: PhrasingContent[] = [];
    for (const child of node.children as PhrasingContent[]) {
      if (child.type === 'text') out.push(...expandRawSpaceLinks(child, body, sink, observer));
      else out.push(child);
    }
    node.children = out;
    for (const child of node.children) walk(child as TreeNode);
  };
  walk(tree);
}

function rawSliceFor(node: Text, body: string): string | undefined {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) return undefined;
  return body.slice(start, end);
}

function expandRawSpaceLinks(
  textNode: Text,
  body: string,
  sink: { rawSpaceLinks: string[] },
  observer: DestinationTransformObserver | undefined,
): PhrasingContent[] {
  const value = textNode.value;
  if (!value || !value.includes('](/')) return [textNode];

  const valueMatches = scanRawSpaceLinkGrammar(value);
  if (valueMatches.length === 0) return [textNode];

  const rawSlice = rawSliceFor(textNode, body);
  const rawMatches: RawSpaceLinkMatch[] = rawSlice !== undefined ? scanRawSpaceLinkGrammar(rawSlice) : [];

  let anyRecovered = false;
  const decisions = valueMatches.map((match, i) => {
    const rawMatch = rawMatches[i];
    const raw = rawSlice !== undefined && rawMatch !== undefined ? { source: rawSlice, start: rawMatch.start } : undefined;
    const recover = isRawSpaceLinkRecoverable(value, match, raw);
    if (recover) anyRecovered = true;
    return recover;
  });

  // Nothing recoverable: keep the ORIGINAL node rather than a re-sliced copy.
  if (!anyRecovered) return [textNode];

  const out: PhrasingContent[] = [];
  let lastIndex = 0;
  valueMatches.forEach((match, i) => {
    if (match.start > lastIndex) out.push(slice(textNode, lastIndex, match.start, observer));
    if (decisions[i]) {
      // The verbatim (not yet decoded) destination, so backlink extraction can
      // apply the same decoding it applies to ordinary links.
      sink.rawSpaceLinks.push(match.destination);
      const label = slice(textNode, match.start + 1, match.start + 1 + match.label.length, observer);
      const link: Link = { type: 'link', url: match.destination, title: null, children: [label] };
      observer?.recognized?.('raw-space-link', textNode, match.start, match.end, link, match.destination);
      out.push(link);
    } else {
      out.push(slice(textNode, match.start, match.end, observer));
    }
    lastIndex = match.end;
  });
  if (lastIndex < value.length) out.push(slice(textNode, lastIndex, value.length, observer));
  return out;
}

// --- image display attributes ------------------------------------------------

/** Allow-listed display attributes, already re-validated. */
interface ScannedAttrs {
  /** `<number>%` in `1..100`, or `<number>px` in `1..4096`. Re-emitted verbatim. */
  width?: string;
  height?: string;
  align?: 'left' | 'center' | 'right';
  float?: 'left' | 'right';
}

/**
 * Synthesized standalone-image wrapper (`hName`-only transport, without
 * `hChildren`): `mdast-util-to-hast` already maps the real inner `image` node
 * through its own handler and only then renames the unknown node to `figure`.
 */
export interface ImageFigureNode {
  type: 'crowiFigure';
  /** Always exactly the source image node. */
  children: [Image];
  data: {
    hName: 'figure';
    /** `className` + optional `data-crowi-image-align`/`-float`; width/height stay on the inner `image`. */
    hProperties: Record<string, string>;
  };
  /** Copied from the source paragraph so scroll-sync survives the replacement. */
  position?: Position;
}

// Image → attribute-block prefix: 0+ ASCII space/tab, OR exactly one soft line
// break followed by 0+ space/tab, then the opening brace.
const PREFIX_RE = /^(?:[ \t]*|\n[ \t]*)\{/;

// Bounded scan for the closing `}`, so a stray unterminated `{` followed by a
// huge text costs a bounded number of comparisons.
const MAX_ATTR_BODY_LEN = 1024;

/** Unknown keys and malformed tokens are ignored; the last VALID occurrence of a key wins. */
function parseAttrBody(body: string): ScannedAttrs {
  const attrs: ScannedAttrs = {};
  if (body === '') return attrs;
  for (const token of body.split(/\s+/)) {
    const eq = token.indexOf('=');
    if (eq <= 0) continue;
    const key = token.slice(0, eq).toLowerCase();
    const value = token.slice(eq + 1);
    if (value === '') continue;
    switch (key) {
      case 'width': {
        const validated = validateImageSize(value);
        if (validated) attrs.width = validated;
        break;
      }
      case 'height': {
        const validated = validateImageSize(value);
        if (validated) attrs.height = validated;
        break;
      }
      case 'align': {
        if (IMAGE_ALIGN_VALUES.has(value)) attrs.align = value as 'left' | 'center' | 'right';
        break;
      }
      case 'float': {
        if (IMAGE_FLOAT_VALUES.has(value)) attrs.float = value as 'left' | 'right';
        break;
      }
      default:
        break;
    }
  }
  return attrs;
}

/**
 * A recognised attribute block at the very start of `value`, or `null` (the
 * text stays byte-identical) when there is no allowed prefix + `{`, the block
 * is unterminated within the window, spans a newline, has leading/trailing
 * whitespace, or holds no valid attribute at all.
 */
function scanAttrsFromText(value: string): { attrs: ScannedAttrs; consumedLength: number } | null {
  const prefixMatch = PREFIX_RE.exec(value);
  if (!prefixMatch) return null;
  const bodyStart = prefixMatch[0].length;
  const windowEnd = Math.min(value.length, bodyStart + MAX_ATTR_BODY_LEN);
  const relClose = value.slice(bodyStart, windowEnd).indexOf('}');
  if (relClose === -1) return null;
  const closeIdx = bodyStart + relClose;
  const body = value.slice(bodyStart, closeIdx);
  if (body.includes('\n')) return null;
  if (body !== body.trim()) return null;
  const attrs = parseAttrBody(body);
  if (Object.keys(attrs).length === 0) return null;
  return { attrs, consumedLength: closeIdx + 1 };
}

function isWhitespaceOnlyText(node: PhrasingContent): boolean {
  return node.type === 'text' && node.value.trim() === '';
}

/** Additive: never clears an unrelated existing key. */
function applyImageSizeProps(image: Image, attrs: ScannedAttrs): void {
  const hProps: Record<string, string> = {};
  if (attrs.width) hProps['data-crowi-image-width'] = attrs.width;
  if (attrs.height) hProps['data-crowi-image-height'] = attrs.height;
  if (Object.keys(hProps).length === 0) return;
  const data = (image.data ?? (image.data = {})) as { hProperties?: Record<string, unknown> };
  data.hProperties = { ...(data.hProperties ?? {}), ...hProps };
}

/**
 * Applies the block following each DIRECT `image` child and consumes it from
 * the text. Returns the replacement `crowiFigure` when the image is the
 * paragraph's only meaningful content, else `null` (`align` / `float` are then
 * discarded).
 */
function processParagraph(paragraph: Paragraph, observer: DestinationTransformObserver | undefined): ImageFigureNode | null {
  const children = paragraph.children;
  let imageCount = 0;
  let matchedImage: Image | null = null;
  let matchedAttrs: ScannedAttrs | null = null;

  for (let i = 0; i < children.length; i++) {
    const node = children[i];
    if (node.type !== 'image') continue;
    imageCount++;

    const next = children[i + 1];
    if (!next || next.type !== 'text') continue;
    const scanned = scanAttrsFromText(next.value);
    if (!scanned) continue;

    applyImageSizeProps(node, scanned.attrs);

    observer?.consumed?.(next, 0, scanned.consumedLength);
    const remaining = next.value.slice(scanned.consumedLength);
    if (remaining === '') {
      children.splice(i + 1, 1);
    } else {
      observer?.split?.(next, next, scanned.consumedLength, next.value.length);
      next.value = remaining;
    }

    matchedImage = node;
    matchedAttrs = scanned.attrs;
  }

  // Nothing in this paragraph carried a recognised attribute block.
  if (!matchedImage || !matchedAttrs) return null;

  // Standalone predicate (RFC-0015 §6.3): exactly one image in the paragraph and
  // every other sibling is whitespace-only text, whichever attrs were found.
  const standalone = imageCount === 1 && children.every((c) => c === matchedImage || isWhitespaceOnlyText(c));
  if (!standalone) return null;

  const figureHProperties: Record<string, string> = { className: 'crowi-figure' };
  if (matchedAttrs.align) figureHProperties['data-crowi-image-align'] = matchedAttrs.align;
  if (matchedAttrs.float) figureHProperties['data-crowi-image-float'] = matchedAttrs.float;

  const figure: ImageFigureNode = {
    type: 'crowiFigure',
    children: [matchedImage],
    data: { hName: 'figure', hProperties: figureHProperties },
  };
  if (paragraph.position) figure.position = paragraph.position;
  return figure;
}

/** Pandoc-style `{width= height= align= float=}` blocks after images (RFC-0015). */
export function applyImageAttrs(tree: Root, observer?: DestinationTransformObserver): void {
  const walk = (node: TreeNode): void => {
    if (node.type === 'code' || node.type === 'inlineCode') return;
    if (!Array.isArray(node.children)) return;
    const children = node.children as TreeNode[];
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child.type === 'paragraph') {
        const figure = processParagraph(child as unknown as Paragraph, observer);
        if (figure) children[i] = figure as unknown as TreeNode;
        // A paragraph holds phrasing only — nothing to recurse into.
        continue;
      }
      walk(child);
    }
  };
  walk(tree as unknown as TreeNode);
}

// --- wikilinks ---------------------------------------------------------------

export interface WikiLinkEntry {
  raw: string;
  target: string;
  displayText?: string;
}

// `[[…]]` capture. No newlines or nested brackets; bounded so a stray `[[`
// doesn't eat the rest of the document.
const WIKILINK_RE = /\[\[([^[\]\n]{1,256})\]\]/g;

/**
 * `[[target]]` / `[[target|Display]]` → link. `./`, `../` and `/` targets are
 * links; anything else gets `#` and the `wikilink-broken` class. Only text
 * nodes are read, so code is skipped.
 */
export function applyWikiLinks(tree: Root, sink: { wikiLinks: WikiLinkEntry[] }, observer?: DestinationTransformObserver): void {
  expandTextNodes(
    tree,
    () => true,
    (textNode) => {
      const value = textNode.value;
      if (!value || !value.includes('[[')) return [textNode];

      const out: PhrasingContent[] = [];
      let lastIndex = 0;
      for (const m of value.matchAll(WIKILINK_RE)) {
        const [matched, raw] = m;
        const start = m.index;
        if (start > lastIndex) out.push(slice(textNode, lastIndex, start, observer));
        const parsed = parseWikiLink(raw);
        sink.wikiLinks.push(parsed);
        const link = toWikiLinkNode(parsed);
        observer?.recognized?.('wikilink', textNode, start, start + matched.length, link, parsed.target);
        out.push(link);
        lastIndex = start + matched.length;
      }
      if (lastIndex === 0) return [textNode];
      if (lastIndex < value.length) out.push(slice(textNode, lastIndex, value.length, observer));
      return out;
    },
  );
}

function parseWikiLink(raw: string): WikiLinkEntry {
  const trimmed = raw.trim();
  const pipeAt = trimmed.indexOf('|');
  if (pipeAt >= 0) {
    return {
      raw,
      target: trimmed.slice(0, pipeAt).trim(),
      displayText: trimmed.slice(pipeAt + 1).trim(),
    };
  }
  return { raw, target: trimmed };
}

function toWikiLinkNode(entry: WikiLinkEntry): Link {
  const display = entry.displayText ?? entry.target;
  const href = wikiLinkTargetToHref(entry.target);
  const data: { hProperties?: Record<string, unknown> } = {};
  if (href === null) data.hProperties = { className: 'wikilink-broken' };
  return {
    type: 'link',
    url: href ?? '#',
    title: null,
    children: [{ type: 'text', value: display }],
    data,
  };
}

// --- mentions ----------------------------------------------------------------

// `@` at start-of-string or after a non-word char (so `me@example.com` does not
// mention `example`), with the prefix captured to rebuild the leading text.
const MENTION_RE = /(^|[^A-Za-z0-9_])@([A-Za-z0-9_-]{1,64})/g;

/** `@username` → link to `/user/<username>`. Text already inside a `link` or in code is left alone. */
export function applyMentions(tree: Root, sink: { mentions: Array<{ username: string }> }, observer?: DestinationTransformObserver): void {
  const insideLink = new WeakSet<object>();
  expandTextNodes(
    tree,
    (node) => {
      const inside = node.type === 'link' || insideLink.has(node);
      if (inside) for (const child of node.children ?? []) insideLink.add(child as object);
      return !inside;
    },
    (textNode) => {
      const value = textNode.value;
      if (!value || !value.includes('@')) return [textNode];

      const out: PhrasingContent[] = [];
      let lastIndex = 0;
      for (const m of value.matchAll(MENTION_RE)) {
        const [matched, prefix, username] = m;
        const at = m.index + prefix.length;
        // The prefix is part of the match; emit it as text and start the link at `@`.
        if (at > lastIndex) out.push(slice(textNode, lastIndex, at, observer));
        sink.mentions.push({ username });
        const link: Link = {
          type: 'link',
          url: `/user/${username}`,
          title: null,
          children: [{ type: 'text', value: `@${username}` }],
          data: { hProperties: { className: 'mention' } },
        };
        observer?.recognized?.('mention', textNode, at, m.index + matched.length, link, username);
        out.push(link);
        lastIndex = m.index + matched.length;
      }
      if (lastIndex === 0) return [textNode];
      if (lastIndex < value.length) out.push(slice(textNode, lastIndex, value.length, observer));
      return out;
    },
  );
}
