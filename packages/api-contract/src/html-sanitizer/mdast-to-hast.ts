/**
 * The mdast → HAST step of the Web renderer, without React, so that anything
 * that has to know what a page will actually show (the Web renderer, the data
 * import's destination listing) runs the same conversion.
 */
import type { Element as HastElement, Properties as HastProperties, Root as HastRoot } from 'hast';
import type { State } from 'mdast-util-to-hast';
import { toHast } from 'mdast-util-to-hast';
import { isGeneratedHtmlOrigin, markGeneratedHtml } from '../util/generated-html';

export const CROWI_ALERT_VARIANTS = ['note', 'tip', 'important', 'warning', 'caution'] as const;
export type CrowiAlertVariant = (typeof CROWI_ALERT_VARIANTS)[number];

export function isCrowiAlertVariant(value: unknown): value is CrowiAlertVariant {
  return typeof value === 'string' && (CROWI_ALERT_VARIANTS as readonly string[]).includes(value);
}

/**
 * Minimal hast subset used by `wrapSections`.
 */
export type HastLike = {
  type?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastLike[];
  value?: string;
};

const HEADING_RE = /^h[1-6]$/;

/**
 * Group each heading + its following sibling content into a
 * `<section data-section-id="…">` so the URL-fragment highlight on the
 * show page has a wrappable element. Pure walk; mutates in place
 * (caller passes a fresh hast tree from `toHast`).
 *
 * The editor preview keeps it off (no anchor jump or hover affordances exist
 * in the preview pane).
 */
export function wrapSections(tree: HastLike): void {
  if (!tree.children) return;
  const out: HastLike[] = [];
  let current: HastLike | null = null;

  for (const child of tree.children) {
    const isHeading = child.type === 'element' && typeof child.tagName === 'string' && HEADING_RE.test(child.tagName);
    if (isHeading) {
      const id = (child.properties?.id as string | undefined) ?? undefined;
      current = {
        type: 'element',
        tagName: 'section',
        properties: id ? { 'data-section-id': id } : {},
        children: [child],
      };
      out.push(current);
    } else if (current) {
      current.children!.push(child);
    } else {
      out.push(child);
    }
  }

  tree.children = out;
}

/**
 * feature-renderer-frontmatter §D-5 — wire shape of the `crowiFrontmatter`
 * mdast node the api's frontmatter transform produces. No `children` (values
 * are never re-parsed as Markdown).
 */
interface CrowiFrontmatterMdastNode {
  type: 'crowiFrontmatter';
  entries?: Array<{ key?: unknown; value?: unknown }>;
  data?: { hProperties?: Record<string, unknown> };
}

/**
 * Custom `toHast` handler for `crowiFrontmatter` — rendered as a `<dl>`
 * of `<dt>`/`<dd>` pairs (a 2-column grid via `.crowi-frontmatter` in
 * `globals.css`), not a `<table>`: every real `<table>` element is
 * unconditionally wrapped by `page-body.tsx`'s `MarkdownTableFullscreen`
 * / `markdown-preview.tsx`'s `w-full border-collapse` override, neither of
 * which fits a handful of metadata rows. Text nodes only (never
 * markdown-reinterpreted): each key/value is `entries[]`'s raw string.
 */
function crowiFrontmatterHandler(_state: State, node: CrowiFrontmatterMdastNode): HastElement {
  const entries = Array.isArray(node.entries) ? node.entries : [];
  const rows: HastElement[] = entries.flatMap((entry) => [
    { type: 'element', tagName: 'dt', properties: {}, children: [{ type: 'text', value: typeof entry.key === 'string' ? entry.key : '' }] },
    { type: 'element', tagName: 'dd', properties: {}, children: [{ type: 'text', value: typeof entry.value === 'string' ? entry.value : '' }] },
  ]);
  // Merge only `data.hProperties` (e.g. the editor preview's
  // `data-source-line` scroll-sync anchor) onto this handler's OWN fixed <dl> —
  // deliberately NOT `state.applyData`, which also honors `data.hName` /
  // `data.hChildren` and would let an unexpected `data` shape replace the
  // guaranteed dl/dt/dd structure. Both `className` AND its HTML-attribute
  // alias `class` are stripped before merging: both resolve to the DOM `class`,
  // so leaving `class` in place would let it win over the fixed class.
  const {
    className: _incomingClassName,
    class: _incomingClassAlias,
    ...hProperties
  } = node.data?.hProperties && typeof node.data.hProperties === 'object' ? node.data.hProperties : {};
  return { type: 'element', tagName: 'dl', properties: { ...(hProperties as HastProperties), className: ['crowi-frontmatter'] }, children: rows };
}

/**
 * Wire shape of the `crowiAlert` mdast node. The children are the block quote's
 * ORIGINAL ones, literal marker (`[!NOTE]` text + the `break` remark-breaks
 * made of its line ending) included: the marker survives into the stored AST so
 * that consumers without this handler still show the block quote verbatim.
 */
interface CrowiAlertMdastNode {
  type: 'crowiAlert';
  variant?: unknown;
  children?: unknown[];
  data?: { hProperties?: Record<string, unknown> };
}

type MdastLike = { type?: string; children?: MdastLike[]; value?: string };

/**
 * Drop the marker run — the leading `[!variant]` text and the `break` that
 * terminated its line — from a COPY of the render input, so the callout body
 * starts at the author's actual content. A marker paragraph left empty by that
 * removal is dropped whole.
 *
 * Returns `null` when the producer's marker shape is not exactly what the
 * transform emits: the defensive answer there is to show every child rather
 * than guess which one was decoration.
 */
function withoutMarker(children: MdastLike[], variant: CrowiAlertVariant): MdastLike[] | null {
  const paragraph = children[0];
  if (paragraph?.type !== 'paragraph' || !paragraph.children) return null;
  const marker = paragraph.children[0];
  // `variant` is one of five fixed lowercase tokens, so folding the
  // author's spelling down is the whole of the case-insensitive match.
  if (marker?.type !== 'text' || marker.value?.toLowerCase() !== `[!${variant}]`) return null;

  const afterMarker = paragraph.children.slice(1);
  // Marker alone in its paragraph — the body starts in a later block.
  if (afterMarker.length === 0) return children.slice(1);
  // The transform only ever emits the marker followed by the `break`
  // `remarkBreaks` makes of the line ending that terminated it.
  if (afterMarker[0]?.type !== 'break') return null;
  const body = afterMarker.slice(1);
  if (body.length === 0) return children.slice(1);
  return [{ ...paragraph, children: body }, ...children.slice(1)];
}

/**
 * Custom `toHast` handler for `crowiAlert` — a fixed `<aside>` the Web turns
 * into the callout. Deliberately NOT `state.applyData`: an unexpected
 * `data.hName` / `hChildren` would otherwise be able to replace the guaranteed
 * element, and the producer's own `hName: 'blockquote'` (the fallback hint for
 * bundles WITHOUT this handler) would defeat the callout here. Only the editor
 * preview's `data-source-line` anchor is forwarded.
 */
function crowiAlertHandler(state: State, node: CrowiAlertMdastNode): HastElement {
  const variant = node.variant;
  const children = Array.isArray(node.children) ? (node.children as MdastLike[]) : [];
  const renderInput = isCrowiAlertVariant(variant) ? (withoutMarker(children, variant) ?? children) : children;

  const sourceLine = node.data?.hProperties?.['data-source-line'];
  const properties: HastProperties = {};
  if (typeof sourceLine === 'string' || typeof sourceLine === 'number') properties['data-source-line'] = sourceLine;
  // No `className` here on purpose: the callout component owns the classes and
  // builds them from this variant attribute.
  if (typeof variant === 'string') properties['data-crowi-alert-variant'] = variant;

  return {
    type: 'element',
    tagName: 'aside',
    properties,
    children: state.all({ ...node, children: renderInput } as never),
  };
}

/**
 * Wire shape of the local node the editor preview inserts into its AST: a
 * static card for `@[card](url)` that never fetches anything.
 */
interface CrowiLinkCardPreviewMdastNode {
  type: 'crowiLinkCardPreview';
  url?: unknown;
  message?: unknown;
  sourceLine?: unknown;
}

function cardSpan(className: string, children: HastElement['children'], properties: HastProperties = {}): HastElement {
  return { type: 'element', tagName: 'span', properties: { ...properties, className: [className] }, children };
}

/**
 * Fixed `span` structure (a span, not a figure/div: the placeholder may sit
 * inside a paragraph). Text nodes only, so the URL and the message can never
 * become markup.
 */
function crowiLinkCardPreviewHandler(_state: State, node: CrowiLinkCardPreviewMdastNode): HastElement {
  const properties: HastProperties = {};
  if (typeof node.sourceLine === 'number' && Number.isInteger(node.sourceLine) && node.sourceLine > 0) properties['data-source-line'] = node.sourceLine;
  const url = typeof node.url === 'string' ? node.url : '';
  const message = typeof node.message === 'string' ? node.message : '';
  return cardSpan(
    'crowi-link-card',
    [
      cardSpan('crowi-link-card-preview-surface', [
        cardSpan('crowi-link-card-body', [
          cardSpan('crowi-link-card-title', [{ type: 'text', value: url }]),
          cardSpan('crowi-link-card-preview-message', [{ type: 'text', value: message }]),
        ]),
      ]),
    ],
    properties,
  );
}

/** Position tracking for callers that need to map the HAST back to the source. */
export interface MdastToHastObserver {
  /** A `raw` HAST node was made from this `html` mdast node. */
  rawNode?(source: object, rawNode: object): void;
}

/**
 * `html` nodes become `raw` hast nodes. Only an html node carrying the
 * generated-HTML mark (`data.g === 1`) keeps a mark on the raw node; the
 * sanitizer composes those as-is and puts everything else through the strict
 * author allow-list, so no attribute or class can claim generated status.
 * Every raw this handler returns is recorded in `produced` so that a raw
 * smuggled in some other way (e.g. `data.hChildren`) can be told apart.
 */
function createHtmlHandler(produced: WeakSet<object>, observer?: MdastToHastObserver) {
  return (state: State, node: { type: 'html'; value?: unknown; data?: { g?: unknown } }): unknown => {
    if (typeof node.value !== 'string') return undefined;
    const result: { type: 'raw'; value: string; data?: object } = { type: 'raw', value: node.value };
    if (isGeneratedHtmlOrigin(node.data?.g)) markGeneratedHtml(result);
    produced.add(result);
    state.patch(node as never, result as never);
    observer?.rawNode?.(node, result);
    return result;
  };
}

/** Drops the generated mark from any raw node the html handler did not produce. */
function dropForeignGeneratedMarks(root: unknown, produced: WeakSet<object>): void {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const node = stack.pop() as { type?: string; data?: unknown; children?: unknown[] } | null;
    if (typeof node !== 'object' || node === null) continue;
    if (node.type === 'raw' && !produced.has(node)) delete node.data;
    if (Array.isArray(node.children)) for (const child of node.children) stack.push(child);
  }
}

export interface RenderMdastToHastOptions {
  /** Extra `toHast` handlers; they take precedence over the Crowi ones. */
  handlers?: object;
  /** Group headings with their following content into `<section>` elements. */
  sectionWrap?: boolean;
  observer?: MdastToHastObserver;
}

/**
 * `toHast` with Crowi's handlers. Throws when the conversion fails and returns
 * `undefined` / `null` when there is nothing to render. `allowDangerousHtml` is
 * required because generated fragments (Shiki, KaTeX, diagrams, cards) arrive
 * as `html` nodes; the sanitizer separates those from author HTML.
 */
export function renderMdastToHast(tree: unknown, options: RenderMdastToHastOptions = {}): HastRoot | null | undefined {
  const produced = new WeakSet<object>();
  const handlers = {
    crowiFrontmatter: crowiFrontmatterHandler,
    crowiAlert: crowiAlertHandler,
    crowiLinkCardPreview: crowiLinkCardPreviewHandler,
    html: createHtmlHandler(produced, options.observer),
    ...options.handlers,
  } as unknown as NonNullable<Parameters<typeof toHast>[1]>['handlers'];
  const hast = toHast(tree as Parameters<typeof toHast>[0], { allowDangerousHtml: true, handlers }) as HastRoot | null | undefined;
  if (!hast) return hast;
  dropForeignGeneratedMarks(hast, produced);
  // Section wrap runs on the shallow mdast-derived tree, before the sanitizer
  // expands generated fragments into hundreds of nodes.
  if (options.sectionWrap) wrapSections(hast as HastLike);
  return hast;
}
