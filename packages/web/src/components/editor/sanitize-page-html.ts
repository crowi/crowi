import type { ElementContent, Element as HastElement, Properties as HastProperties, Root as HastRoot, RootContent } from 'hast';
import { type Schema, sanitize } from 'hast-util-sanitize';
import { isCrowiAlertVariant } from './crowi-alert';
import { getImageDisplayStyle } from './image-display';
import { classTokens, FOOTNOTE_CLASSES, type PageStyleProfile, sanitizeClassTokens, sanitizePageStyle } from './page-html-style';
import { sanitizeKatexSvg, sanitizePageHref, sanitizePageImageSource, sanitizePageSvgImage, svgFailurePlaceholder } from './page-svg-image';

/**
 * Page body HTML policy (RFC-0026 §13).
 *
 * The rendered Markdown of a page is written by anyone with EDIT on it and
 * read by everyone, including people with MANAGE who see the permission
 * controls next to it. This module turns the parsed body HAST into a fresh
 * tree holding only a closed set of elements, attributes, classes and
 * styles, so the body cannot run code, submit forms, steal focus or dress
 * itself up as application controls. It does not look at who is reading:
 * every viewer gets the same policy.
 *
 * Nothing here trusts where a node came from. A class, a `data-*`
 * attribute or the fact that the HTML was produced by a renderer plugin
 * selects presentation only; the value checks always run.
 */

export const PAGE_HTML_FAILURE_TEXT = 'この本文を安全に表示できません。';
export const PAGE_HTML_TOO_DEEP_TEXT = 'この部分は複雑すぎるため表示できません。';
export const MAX_RENDER_DEPTH = 512;

export type PageHtmlFailureCode = 'page-html-invalid' | 'page-html-budget' | 'page-svg-invalid';

/**
 * Failure log. Only the code and counts are written — never HTML, TeX, URLs,
 * OGP text or an error message, any of which can carry body content.
 */
export function reportPageHtmlFailure(code: PageHtmlFailureCode, detail: { nodes?: number; bytes?: number } = {}): void {
  const counts: Record<string, number> = {};
  if (typeof detail.nodes === 'number') counts.nodes = detail.nodes;
  if (typeof detail.bytes === 'number') counts.bytes = detail.bytes;
  console.warn(`[page-html] ${code}`, counts);
}

export class PageHtmlInvalidError extends Error {
  constructor() {
    super('page-html-invalid');
    this.name = 'PageHtmlInvalidError';
  }
}

// ---------------------------------------------------------------------------
// L-1: structural guard on the render input
// ---------------------------------------------------------------------------

function tooDeepText(): { type: 'text'; value: string } {
  return { type: 'text', value: PAGE_HTML_TOO_DEEP_TEXT };
}

type CloneTask =
  | { kind: 'enter'; value: unknown; set: (v: unknown) => void; depth: number; nodeSlot: boolean; nodeArray: boolean }
  | { kind: 'exit'; value: object };

/**
 * L-1: copy the render input into a fresh mdast tree before any recursive
 * conversion. The walk uses an explicit stack, so a deep or cyclic input
 * cannot overflow it. A node deeper than {@link MAX_RENDER_DEPTH} (the root
 * is depth 0) and an edge back to an active ancestor are each replaced by a
 * fixed text node; siblings are kept. An object shared between two branches
 * is not a cycle and is copied for each branch.
 *
 * Throws {@link PageHtmlInvalidError} when the input is not a root node —
 * the only failure that cannot be localised.
 */
export function preparePageRenderInput(input: unknown): HastRootLike {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new PageHtmlInvalidError();
  const rootType = (input as { type?: unknown }).type;
  const rootChildren = (input as { children?: unknown }).children;
  if (rootType !== 'root' || !Array.isArray(rootChildren)) throw new PageHtmlInvalidError();

  let result: unknown;
  let replaced = 0;
  const active = new WeakSet<object>();
  const stack: CloneTask[] = [{ kind: 'enter', value: input, set: (v) => (result = v), depth: 0, nodeSlot: true, nodeArray: false }];

  while (stack.length > 0) {
    const task = stack.pop() as CloneTask;
    if (task.kind === 'exit') {
      active.delete(task.value);
      continue;
    }
    const { value } = task;
    if (value === null || typeof value !== 'object') {
      if (typeof value !== 'function' && typeof value !== 'symbol') task.set(value);
      continue;
    }
    if (active.has(value)) {
      replaced++;
      if (task.nodeSlot) task.set(tooDeepText());
      continue;
    }
    if (task.nodeSlot && task.depth > MAX_RENDER_DEPTH) {
      replaced++;
      task.set(tooDeepText());
      continue;
    }
    active.add(value);
    stack.push({ kind: 'exit', value });
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      task.set(out);
      for (let i = value.length - 1; i >= 0; i--) {
        const index = i;
        stack.push({
          kind: 'enter',
          value: value[i],
          set: (v) => {
            out[index] = v;
          },
          depth: task.nodeArray ? task.depth + 1 : task.depth,
          nodeSlot: task.nodeArray,
          nodeArray: false,
        });
      }
      continue;
    }
    const out: Record<string, unknown> = {};
    task.set(out);
    const keys = Object.keys(value);
    for (let i = keys.length - 1; i >= 0; i--) {
      const key = keys[i];
      if (key === '__proto__') continue;
      const child = (value as Record<string, unknown>)[key];
      stack.push({
        kind: 'enter',
        value: child,
        set: (v) => {
          out[key] = v;
        },
        depth: task.depth,
        nodeSlot: false,
        nodeArray: (key === 'children' || key === 'hChildren') && Array.isArray(child),
      });
    }
  }
  if (replaced > 0) reportPageHtmlFailure('page-html-budget', { nodes: replaced });
  return result as HastRootLike;
}

/** The mdast root handed to `toHast`; typed loosely because the wire AST carries Crowi node types. */
export type HastRootLike = { type: 'root'; children: unknown[] };

// ---------------------------------------------------------------------------
// H-2: closed element sets
// ---------------------------------------------------------------------------

const DOCUMENT_ELEMENTS: ReadonlySet<string> = new Set(
  `a abbr b bdi blockquote br caption code col colgroup dd del details dfn div dl dt em figcaption figure
h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark ol p pre q rp rt ruby s samp section small span strong sub summary
sup table tbody td tfoot th thead time tr u ul var wbr aside`.split(/\s+/),
);

const REMOVED_SUBTREES: ReadonlySet<string> = new Set(
  `script style iframe object embed link meta base form button select option optgroup textarea input label
fieldset legend datalist output dialog template slot portal audio video source track canvas noscript head
title frame frameset math applet param keygen menuitem`.split(/\s+/),
);

const HEADING_RE = /^h[1-6]$/;
const TABLE_ALIGN_ELEMENTS: ReadonlySet<string> = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'col', 'colgroup']);

// ---------------------------------------------------------------------------
// Property access
// ---------------------------------------------------------------------------

const PROPERTY_ALIASES: Record<string, string> = {
  class: 'className',
  colspan: 'colSpan',
  rowspan: 'rowSpan',
  datetime: 'dateTime',
  valign: 'vAlign',
  'aria-hidden': 'ariaHidden',
  'aria-label': 'ariaLabel',
  'aria-describedby': 'ariaDescribedBy',
  ariaDescribedby: 'ariaDescribedBy',
  'stroke-width': 'strokeWidth',
};

function normalizePropertyName(key: string): string {
  const alias = PROPERTY_ALIASES[key] ?? PROPERTY_ALIASES[key.toLowerCase()];
  if (alias) return alias;
  if (/^data-/i.test(key)) {
    return key
      .toLowerCase()
      .split('-')
      .map((part, i) => (i === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)))
      .join('');
  }
  return key;
}

type PropMap = Map<string, unknown>;

function readProperties(element: HastElement): PropMap {
  const map: PropMap = new Map();
  const properties = element.properties;
  if (!properties || typeof properties !== 'object') return map;
  for (const key of Object.keys(properties)) {
    const name = normalizePropertyName(key);
    if (!map.has(name)) map.set(name, (properties as Record<string, unknown>)[key]);
  }
  return map;
}

function asString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (Array.isArray(value) && value.every((v) => typeof v === 'string' || typeof v === 'number')) return value.join(' ');
  return undefined;
}

function isTruthyMarker(value: unknown): boolean {
  return value === true || value === '' || value === 'true';
}

function boundedInteger(value: unknown, min: number, max: number): number | undefined {
  const text = asString(value)?.trim();
  if (text === undefined || !/^[+-]?\d+$/.test(text)) return undefined;
  const n = Number(text);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : undefined;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  const text = asString(value)?.trim().toLowerCase();
  return text !== undefined && (allowed as readonly string[]).includes(text) ? (text as T) : undefined;
}

// ---------------------------------------------------------------------------
// H-5: ids
// ---------------------------------------------------------------------------

/** React `useId` / Radix ids, with or without a suffix. Never a body id. */
const RESERVED_ID_RE = /^(radix-)?_[rR]_/;
const HEADING_ID_RE = /^[\p{L}\p{M}\p{N}\p{Pc}-]+$/u;

export function isReservedChromeId(id: string): boolean {
  return RESERVED_ID_RE.test(id);
}

function headingId(value: unknown): string | undefined {
  const id = asString(value);
  if (id === undefined || id === '' || isReservedChromeId(id)) return undefined;
  return HEADING_ID_RE.test(id) ? id : undefined;
}

const FOOTNOTE_SUFFIX_RE = /^[^\s#\u0000-\u001f\u007f-\u009f]+$/u;
const FOOTNOTE_REF_ID_PREFIX = 'user-content-fnref-';
const FOOTNOTE_DEF_ID_PREFIX = 'user-content-fn-';
const FOOTNOTE_LABEL_ID = 'footnote-label';

function footnoteSuffix(id: string, prefix: string): string | undefined {
  if (!id.startsWith(prefix)) return undefined;
  const suffix = id.slice(prefix.length);
  return FOOTNOTE_SUFFIX_RE.test(suffix) ? suffix : undefined;
}

// ---------------------------------------------------------------------------
// F-1: footnote structure pre-scan
// ---------------------------------------------------------------------------

interface FootnoteIndex {
  sections: Set<HastElement>;
  labels: Set<HastElement>;
  definitions: Set<HastElement>;
  references: Set<HastElement>;
  definitionIds: Set<string>;
  referenceIds: Set<string>;
}

function isElement(node: unknown): node is HastElement {
  return !!node && typeof node === 'object' && (node as { type?: unknown }).type === 'element' && typeof (node as { tagName?: unknown }).tagName === 'string';
}

function elementChildren(node: { children?: unknown }): unknown[] {
  return Array.isArray(node.children) ? node.children : [];
}

function isTextOnly(element: HastElement): boolean {
  return elementChildren(element).every((c) => !!c && typeof c === 'object' && (c as { type?: unknown }).type === 'text');
}

function indexFootnotes(tree: HastRoot): FootnoteIndex {
  const index: FootnoteIndex = {
    sections: new Set(),
    labels: new Set(),
    definitions: new Set(),
    references: new Set(),
    definitionIds: new Set(),
    referenceIds: new Set(),
  };
  const stack: Array<{ node: unknown; parent: HastElement | null; depth: number }> = [{ node: tree, parent: null, depth: 0 }];
  const seen = new WeakSet<object>();
  while (stack.length > 0) {
    const { node, parent, depth } = stack.pop() as { node: unknown; parent: HastElement | null; depth: number };
    if (!node || typeof node !== 'object' || seen.has(node) || depth > MAX_RENDER_DEPTH) continue;
    seen.add(node);
    if (isElement(node)) {
      const props = readProperties(node);
      if (node.tagName === 'section' && props.has('dataFootnotes')) {
        for (const child of elementChildren(node)) {
          if (!isElement(child)) continue;
          if (child.tagName === 'h2' && asString(readProperties(child).get('id')) === FOOTNOTE_LABEL_ID && isTextOnly(child)) {
            index.labels.add(child);
          }
          if (child.tagName === 'ol') {
            for (const item of elementChildren(child)) {
              if (!isElement(item) || item.tagName !== 'li') continue;
              const id = asString(readProperties(item).get('id'));
              if (id !== undefined && footnoteSuffix(id, FOOTNOTE_DEF_ID_PREFIX) !== undefined) {
                index.definitions.add(item);
                index.definitionIds.add(id);
                index.sections.add(node);
              }
            }
          }
        }
      }
      if (node.tagName === 'a' && parent?.tagName === 'sup' && props.has('dataFootnoteRef')) {
        const id = asString(props.get('id'));
        if (id !== undefined && footnoteSuffix(id, FOOTNOTE_REF_ID_PREFIX) !== undefined) {
          index.references.add(node);
          index.referenceIds.add(id);
        }
      }
    }
    const children = elementChildren(node as { children?: unknown });
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push({ node: children[i], parent: isElement(node) ? node : null, depth: depth + 1 });
    }
  }
  return index;
}

// ---------------------------------------------------------------------------
// K-1: math roots
// ---------------------------------------------------------------------------

function isWhitespaceText(node: unknown): boolean {
  return (
    !!node &&
    typeof node === 'object' &&
    (node as { type?: unknown }).type === 'text' &&
    /^[\t\n\f\r ]*$/.test(String((node as { value?: unknown }).value ?? ''))
  );
}

function tokensOf(element: HastElement): string[] {
  return classTokens(readProperties(element).get('className'));
}

function isMathRoot(element: HastElement): boolean {
  if (element.tagName !== 'span') return false;
  const tokens = tokensOf(element);
  return tokens.includes('katex') || tokens.includes('katex-error');
}

type MathWrapperKind = 'block' | 'inline' | 'display';

function mathWrapperKind(element: HastElement): MathWrapperKind | undefined {
  const tokens = tokensOf(element);
  if (element.tagName === 'div' && tokens.includes('katex-block')) return 'block';
  if (element.tagName === 'span' && tokens.includes('katex-inline')) return 'inline';
  if (element.tagName === 'span' && tokens.includes('katex-display')) return 'display';
  return undefined;
}

/** A wrapper holds only math roots (or a display wrapper) and whitespace; anything else sends it to the general policy. */
function isValidMathWrapper(element: HastElement, allowNestedDisplay = true): boolean {
  if (!mathWrapperKind(element)) return false;
  let hasMath = false;
  for (const child of elementChildren(element)) {
    if (isWhitespaceText(child)) continue;
    if (!isElement(child)) return false;
    if (isMathRoot(child)) {
      hasMath = true;
      continue;
    }
    if (allowNestedDisplay && mathWrapperKind(child) === 'display' && isValidMathWrapper(child, false)) {
      hasMath = true;
      continue;
    }
    return false;
  }
  return hasMath;
}

const MATH_BOUNDARY_CLASS = 'crowi-math-boundary';

/** A previous pass's display-math boundary: dropped and rebuilt, so sanitising twice changes nothing. */
function isPreviousMathBoundary(element: HastElement): boolean {
  const tokens = tokensOf(element);
  if (tokens.length !== 1 || tokens[0] !== MATH_BOUNDARY_CLASS) return false;
  const meaningful = elementChildren(element).filter((c) => !isWhitespaceText(c));
  return meaningful.length === 1 && isElement(meaningful[0]) && isValidMathWrapper(meaningful[0]);
}

// ---------------------------------------------------------------------------
// The walk
// ---------------------------------------------------------------------------

interface WalkContext {
  /** Inside a K-1 math root. */
  katex: boolean;
  /** Inside `pre.shiki`. */
  shiki: boolean;
  /** Inside a footnote definition item. */
  footnoteDefinition: boolean;
  /** Tag of the output parent. */
  parentTag: string | null;
  /** Inside a validated math wrapper (its direct children). */
  mathWrapper: MathWrapperKind | null;
}

interface WalkTask {
  node: unknown;
  out: Array<RootContent | ElementContent>;
  context: WalkContext;
  depth: number;
}

export interface SanitizePageHastOptions {
  /** Defaults to {@link reportPageHtmlFailure}. */
  report?: (code: PageHtmlFailureCode, detail: { nodes?: number; bytes?: number }) => void;
}

function styleProfileFor(element: HastElement, tokens: string[], context: WalkContext): PageStyleProfile {
  if (context.katex) return 'katex';
  if (context.shiki && (element.tagName === 'pre' || element.tagName === 'code' || element.tagName === 'span')) return 'shiki';
  if (element.tagName === 'pre' && tokens.includes('shiki')) return 'shiki';
  if (element.tagName === 'div' && tokens.includes('crowi-embed-placeholder')) return 'placeholder';
  return 'general';
}

function setIfDefined(properties: HastProperties, key: string, value: unknown): void {
  if (value !== undefined) properties[key] = value as HastProperties[string];
}

function copyCommonAttributes(properties: HastProperties, props: PropMap): void {
  const title = asString(props.get('title'));
  if (title !== undefined && title.length <= 4096) properties.title = title;
  const lang = asString(props.get('lang'));
  if (lang !== undefined && /^[A-Za-z0-9-]{1,35}$/.test(lang)) properties.lang = lang;
  setIfDefined(properties, 'dir', oneOf(props.get('dir'), ['ltr', 'rtl', 'auto']));
}

function imageDisplayValue(key: 'data-crowi-image-width' | 'data-crowi-image-height', value: unknown): string | undefined {
  const text = asString(value);
  if (text === undefined) return undefined;
  const style = getImageDisplayStyle({ [key]: text });
  return key === 'data-crowi-image-width' ? (style.width as string | undefined) : (style.height as string | undefined);
}

function copyMetadata(element: HastElement, properties: HastProperties, props: PropMap, tokens: string[]): void {
  const sourceLine = boundedInteger(props.get('dataSourceLine'), 1, Number.MAX_SAFE_INTEGER);
  if (sourceLine !== undefined) properties.dataSourceLine = String(sourceLine);

  const variant = asString(props.get('dataCrowiAlertVariant'));
  if (variant !== undefined && isCrowiAlertVariant(variant)) properties.dataCrowiAlertVariant = variant;

  setIfDefined(properties, 'dataCrowiImageWidth', imageDisplayValue('data-crowi-image-width', props.get('dataCrowiImageWidth')));
  setIfDefined(properties, 'dataCrowiImageHeight', imageDisplayValue('data-crowi-image-height', props.get('dataCrowiImageHeight')));
  setIfDefined(properties, 'dataCrowiImageAlign', oneOf(props.get('dataCrowiImageAlign'), ['left', 'center', 'right']));
  setIfDefined(properties, 'dataCrowiImageFloat', oneOf(props.get('dataCrowiImageFloat'), ['left', 'right']));

  const presentation = oneOf(props.get('dataCrowiRendererPresentation'), ['diagram']);
  const state = oneOf(props.get('dataCrowiRendererState'), ['ready', 'error']);
  setIfDefined(properties, 'dataCrowiRendererPresentation', presentation);
  setIfDefined(properties, 'dataCrowiRendererState', state);

  const isErrorPlaceholder = element.tagName === 'div' && tokens.includes('crowi-embed-placeholder-error');
  if (isErrorPlaceholder) {
    setIfDefined(properties, 'dataReason', oneOf(props.get('dataReason'), ['entry-too-large', 'page-quota-exceeded']));
  }
  if (element.tagName === 'section') {
    setIfDefined(properties, 'dataSectionId', headingId(props.get('dataSectionId')));
  }

  const role = asString(props.get('role'))?.trim().toLowerCase();
  if (role === 'status' && (isErrorPlaceholder || (presentation === 'diagram' && state === 'error'))) properties.role = 'status';
  if (role === 'img' && element.tagName === 'span' && isTextOnly(element)) {
    const label = asString(props.get('ariaLabel'));
    if (label !== undefined && label.length <= 256) {
      properties.role = 'img';
      properties.ariaLabel = label;
    }
  }
  const isEmptyPlaceholder =
    element.tagName === 'div' &&
    tokens.includes('crowi-embed-placeholder') &&
    !tokens.includes('crowi-embed-placeholder-error') &&
    elementChildren(element).length === 0;
  if (isEmptyPlaceholder && isTruthyMarker(props.get('ariaHidden'))) properties.ariaHidden = 'true';
}

function sanitizeImage(props: PropMap, properties: HastProperties, report: SanitizePageHastOptions['report']): 'keep' | 'failed' {
  const source = sanitizePageImageSource(props.get('src'), (code, detail) => report?.(code, detail));
  if (source.kind === 'svg-invalid') return 'failed';
  if (source.kind !== 'rejected') properties.src = source.src;
  const alt = asString(props.get('alt'));
  if (alt !== undefined) properties.alt = alt;
  const width = positiveDimension(props.get('width'));
  const height = positiveDimension(props.get('height'));
  if (width !== undefined) properties.width = width;
  else if (source.kind === 'svg' && source.width !== undefined) properties.width = source.width;
  if (height !== undefined) properties.height = height;
  else if (source.kind === 'svg' && source.height !== undefined) properties.height = source.height;
  setIfDefined(properties, 'loading', oneOf(props.get('loading'), ['lazy', 'eager']));
  return 'keep';
}

function positiveDimension(value: unknown): number | undefined {
  const text = asString(value)?.trim();
  if (text === undefined || !/^\d+(?:\.\d+)?$/.test(text)) return undefined;
  const n = Number(text);
  return Number.isFinite(n) && n > 0 && n <= 16384 ? n : undefined;
}

function sanitizeAnchor(
  element: HastElement,
  props: PropMap,
  properties: HastProperties,
  context: WalkContext,
  footnotes: FootnoteIndex,
  tokens: string[],
): string[] {
  const extraClasses: string[] = [];
  const href = sanitizePageHref(props.get('href'));
  const target = oneOf(props.get('target'), ['_blank', '_self']);
  if (target) properties.target = target;
  if (target === '_blank') properties.rel = ['noopener', 'noreferrer'];

  if (footnotes.references.has(element)) {
    const id = asString(props.get('id')) as string;
    const targetId = href?.startsWith('#') ? href.slice(1) : undefined;
    if (targetId !== undefined && footnotes.definitionIds.has(targetId)) {
      properties.href = href;
      properties.id = id;
      properties.dataFootnoteRef = true;
      if (footnotes.labels.size > 0 && classTokens(props.get('ariaDescribedBy')).includes(FOOTNOTE_LABEL_ID)) {
        properties.ariaDescribedBy = [FOOTNOTE_LABEL_ID];
      }
      return extraClasses;
    }
  }
  if (context.footnoteDefinition && props.has('dataFootnoteBackref')) {
    const targetId = href?.startsWith('#') ? href.slice(1) : undefined;
    if (targetId !== undefined && footnotes.referenceIds.has(targetId)) {
      properties.href = href;
      properties.dataFootnoteBackref = true;
      const label = asString(props.get('ariaLabel'));
      if (label !== undefined && label.length <= 256) properties.ariaLabel = label;
      if (footnotes.labels.size > 0 && classTokens(props.get('ariaDescribedBy')).includes(FOOTNOTE_LABEL_ID)) {
        properties.ariaDescribedBy = [FOOTNOTE_LABEL_ID];
      }
      if (tokens.includes(FOOTNOTE_CLASSES.backref)) extraClasses.push(FOOTNOTE_CLASSES.backref);
      return extraClasses;
    }
  }
  if (href !== null) properties.href = href;
  return extraClasses;
}

function copyElementSpecificAttributes(element: HastElement, props: PropMap, properties: HastProperties): void {
  const tag = element.tagName;
  if (tag === 'td' || tag === 'th') {
    setIfDefined(properties, 'colSpan', boundedInteger(props.get('colSpan'), 1, 256));
    setIfDefined(properties, 'rowSpan', boundedInteger(props.get('rowSpan'), 1, 256));
  }
  if (tag === 'th') setIfDefined(properties, 'scope', oneOf(props.get('scope'), ['row', 'col', 'rowgroup', 'colgroup']));
  if (tag === 'col' || tag === 'colgroup') setIfDefined(properties, 'span', boundedInteger(props.get('span'), 1, 256));
  if (tag === 'ol') {
    setIfDefined(properties, 'start', boundedInteger(props.get('start'), Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER));
    if (props.get('reversed') === true || props.get('reversed') === '') properties.reversed = true;
  }
  if (tag === 'li') setIfDefined(properties, 'value', boundedInteger(props.get('value'), Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER));
  if (TABLE_ALIGN_ELEMENTS.has(tag)) {
    setIfDefined(properties, 'align', oneOf(props.get('align'), ['left', 'center', 'right']));
    setIfDefined(properties, 'vAlign', oneOf(props.get('vAlign'), ['top', 'middle', 'bottom']));
  }
  if (tag === 'details' && (props.get('open') === true || props.get('open') === '')) properties.open = true;
  if (tag === 'time' || tag === 'del' || tag === 'ins') {
    const dateTime = asString(props.get('dateTime'));
    if (dateTime !== undefined && dateTime.length <= 256) properties.dateTime = dateTime;
  }
  if (tag === 'q' || tag === 'blockquote' || tag === 'del' || tag === 'ins') {
    const cite = sanitizePageHref(props.get('cite'));
    if (cite !== null) properties.cite = cite;
  }
}

function checkboxElement(props: PropMap): HastElement | null {
  if (oneOf(props.get('type'), ['checkbox']) !== 'checkbox') return null;
  if (!isTruthyMarker(props.get('disabled'))) return null;
  const checked = props.get('checked');
  return {
    type: 'element',
    tagName: 'input',
    properties: { type: 'checkbox', disabled: true, checked: checked === true || checked === '' || checked === 'checked' },
    children: [],
  };
}

/**
 * H-1 / H-2 … H-7: build a fresh, policy-clean HAST from a parsed body tree.
 * The input (and anything shared with a cache) is never modified. Nodes
 * deeper than {@link MAX_RENDER_DEPTH} and edges back to an active ancestor
 * are replaced by a fixed text node.
 */
export function sanitizePageHast(tree: HastRoot, options: SanitizePageHastOptions = {}): HastRoot {
  if (!tree || typeof tree !== 'object' || (tree as { type?: unknown }).type !== 'root' || !Array.isArray((tree as { children?: unknown }).children)) {
    throw new PageHtmlInvalidError();
  }
  const report = options.report ?? reportPageHtmlFailure;
  const footnotes = indexFootnotes(tree);
  const output: HastRoot = { type: 'root', children: [] };
  const rootContext: WalkContext = { katex: false, shiki: false, footnoteDefinition: false, parentTag: null, mathWrapper: null };
  const stack: Array<WalkTask | { exit: object }> = [];
  const active = new WeakSet<object>();
  let replaced = 0;

  const pushChildren = (children: unknown[], out: WalkTask['out'], context: WalkContext, depth: number) => {
    for (let i = children.length - 1; i >= 0; i--) stack.push({ node: children[i], out, context, depth });
  };

  active.add(tree);
  stack.push({ exit: tree });
  pushChildren(tree.children, output.children, rootContext, 1);

  while (stack.length > 0) {
    const task = stack.pop() as WalkTask | { exit: object };
    if ('exit' in task) {
      active.delete(task.exit);
      continue;
    }
    const { node, out, context, depth } = task;
    if (!node || typeof node !== 'object') continue;
    if (active.has(node)) {
      replaced++;
      out.push(tooDeepText());
      continue;
    }
    if (depth > MAX_RENDER_DEPTH) {
      replaced++;
      out.push(tooDeepText());
      continue;
    }
    const type = (node as { type?: unknown }).type;
    if (type === 'text') {
      const value = (node as { value?: unknown }).value;
      if (typeof value === 'string') out.push({ type: 'text', value });
      continue;
    }
    if (!isElement(node)) continue; // comments, doctypes, raw and unknown nodes are dropped

    const element = node;
    const tag = element.tagName.toLowerCase();
    const props = readProperties(element);
    const visit = (children: unknown[], target: WalkTask['out'], childContext: WalkContext) => {
      active.add(element);
      stack.push({ exit: element });
      pushChildren(children, target, childContext, depth + 1);
    };

    // --- K-1 interior: span + K-3 svg + text only.
    if (context.katex) {
      if (tag === 'svg') {
        out.push(sanitizeKatexSvg(element, (code, detail) => report(code, detail)));
        continue;
      }
      if (tag !== 'span') continue;
      out.push(buildKatexSpan(element, props, context, visit));
      continue;
    }

    if (tag === 'svg') {
      out.push(sanitizePageSvgImage(element, (code, detail) => report(code, detail)));
      continue;
    }
    if (REMOVED_SUBTREES.has(tag) && tag !== 'input') continue;
    if (tag.includes('-') || tag.includes(':')) continue;

    if (tag === 'input') {
      const checkbox = checkboxElement(props);
      if (checkbox) out.push(checkbox);
      continue;
    }

    // --- K-1 entry points.
    if ((tag === 'div' || tag === 'span') && isPreviousMathBoundary(element)) {
      visit(elementChildren(element), out, context);
      continue;
    }
    const wrapperKind = mathWrapperKind(element);
    if (wrapperKind && isValidMathWrapper(element)) {
      const wrapper: HastElement = {
        type: 'element',
        tagName: tag,
        properties: {
          className: sanitizeClassTokens(props.get('className'), { katex: true }).filter((t) => t === `katex-${wrapperKind}` || t === 'katex-display'),
        },
        children: [],
      };
      copyMetadataForWrapper(wrapper, props);
      const needsBoundary = wrapperKind === 'block' || (wrapperKind === 'display' && context.mathWrapper !== 'block');
      if (needsBoundary) {
        out.push({
          type: 'element',
          tagName: tag === 'div' ? 'div' : 'span',
          properties: { className: [MATH_BOUNDARY_CLASS] },
          children: [wrapper],
        });
      } else {
        out.push(wrapper);
      }
      visit(elementChildren(element), wrapper.children, { ...context, parentTag: tag, mathWrapper: wrapperKind });
      continue;
    }
    if (isMathRoot(element)) {
      out.push(buildKatexSpan(element, props, { ...context, katex: true }, visit));
      continue;
    }

    if (!DOCUMENT_ELEMENTS.has(tag)) {
      // Known but inactive wrappers (and unknown plain names) are unwrapped:
      // their checked children take their place.
      visit(elementChildren(element), out, context);
      continue;
    }
    if (tag === 'summary' && context.parentTag !== 'details') {
      visit(elementChildren(element), out, context);
      continue;
    }

    const tokens = tokensOf(element);
    const properties: HastProperties = {};
    copyCommonAttributes(properties, props);

    let extraClasses: string[] = [];
    if (tag === 'img') {
      if (sanitizeImage(props, properties, report) === 'failed') {
        out.push(svgFailurePlaceholder());
        continue;
      }
    } else if (tag === 'a') {
      extraClasses = sanitizeAnchor(element, props, properties, context, footnotes, tokens);
    } else {
      copyElementSpecificAttributes(element, props, properties);
    }

    if (HEADING_RE.test(tag)) {
      const id = props.get('id');
      if (footnotes.labels.has(element)) {
        properties.id = FOOTNOTE_LABEL_ID;
        if (tokens.includes(FOOTNOTE_CLASSES.label)) extraClasses.push(FOOTNOTE_CLASSES.label);
      } else {
        setIfDefined(properties, 'id', headingId(id));
      }
    }
    if (tag === 'li' && footnotes.definitions.has(element)) {
      properties.id = asString(props.get('id'));
    }
    if (tag === 'section' && footnotes.sections.has(element)) {
      properties.dataFootnotes = true;
      if (tokens.includes(FOOTNOTE_CLASSES.section)) extraClasses.push(FOOTNOTE_CLASSES.section);
    }

    const classes = sanitizeClassTokens(props.get('className'), {
      language: tag === 'pre' || tag === 'code',
      linkMarker: tag === 'a',
      extra: extraClasses.length > 0 ? new Set(extraClasses) : undefined,
    });
    if (classes.length > 0) properties.className = classes;

    const style = sanitizePageStyle(props.get('style'), styleProfileFor(element, tokens, context));
    if (style !== undefined) properties.style = style;

    copyMetadata(element, properties, props, tokens);

    const built: HastElement = { type: 'element', tagName: tag, properties, children: [] };
    out.push(built);
    if (tag === 'img' || tag === 'br' || tag === 'hr' || tag === 'wbr' || tag === 'col') continue;
    visit(elementChildren(element), built.children, {
      ...context,
      parentTag: tag,
      mathWrapper: null,
      shiki: context.shiki || (tag === 'pre' && tokens.includes('shiki')),
      footnoteDefinition: context.footnoteDefinition || (tag === 'li' && footnotes.definitions.has(element)),
    });
  }

  if (replaced > 0) report('page-html-budget', { nodes: replaced });
  return sanitize(output, PAGE_HTML_SCHEMA) as HastRoot;
}

function copyMetadataForWrapper(wrapper: HastElement, props: PropMap): void {
  const sourceLine = boundedInteger(props.get('dataSourceLine'), 1, Number.MAX_SAFE_INTEGER);
  if (sourceLine !== undefined) (wrapper.properties as HastProperties).dataSourceLine = String(sourceLine);
}

function buildKatexSpan(
  element: HastElement,
  props: PropMap,
  context: WalkContext,
  visit: (children: unknown[], target: WalkTask['out'], childContext: WalkContext) => void,
): HastElement {
  const tokens = sanitizeClassTokens(props.get('className'), { katex: true });
  const properties: HastProperties = {};
  if (tokens.length > 0) properties.className = tokens;
  const style = sanitizePageStyle(props.get('style'), 'katex');
  if (style !== undefined) properties.style = style;
  const title = asString(props.get('title'));
  if (title !== undefined && title.length <= 4096) properties.title = title;
  if (tokens.includes('katex-html') && isTruthyMarker(props.get('ariaHidden'))) properties.ariaHidden = 'true';
  const span: HastElement = { type: 'element', tagName: 'span', properties, children: [] };
  visit(elementChildren(element), span.children, { ...context, katex: true, parentTag: 'span', mathWrapper: null });
  return span;
}

// ---------------------------------------------------------------------------
// Final name allowlist
// ---------------------------------------------------------------------------

const GLOBAL_ATTRIBUTES = [
  'className',
  'title',
  'lang',
  'dir',
  'style',
  'dataSourceLine',
  'dataCrowiAlertVariant',
  'dataCrowiImageWidth',
  'dataCrowiImageHeight',
  'dataCrowiImageAlign',
  'dataCrowiImageFloat',
  'dataCrowiRendererPresentation',
  'dataCrowiRendererState',
  'dataReason',
  'role',
  'ariaHidden',
  'ariaLabel',
];

/**
 * Second line of defence: a tag/attribute *name* allowlist over the output
 * of the walk above, which has already validated every value. Ids are not
 * clobbered here — heading ids must match the stored TOC anchors and
 * footnote ids already carry their prefix.
 */
export const PAGE_HTML_SCHEMA: Schema = {
  strip: [],
  clobberPrefix: '',
  clobber: [],
  ancestors: {},
  required: {},
  allowComments: false,
  allowDoctypes: false,
  tagNames: [...DOCUMENT_ELEMENTS, 'input', 'svg', 'path', 'line'],
  attributes: {
    '*': GLOBAL_ATTRIBUTES,
    a: ['href', 'target', 'rel', 'id', 'dataFootnoteRef', 'dataFootnoteBackref', 'ariaDescribedBy'],
    img: ['src', 'alt', 'width', 'height', 'loading'],
    h1: ['id'],
    h2: ['id'],
    h3: ['id'],
    h4: ['id'],
    h5: ['id'],
    h6: ['id'],
    li: ['id', 'value'],
    section: ['dataSectionId', 'dataFootnotes'],
    td: ['colSpan', 'rowSpan', 'align', 'vAlign'],
    th: ['colSpan', 'rowSpan', 'scope', 'align', 'vAlign'],
    tr: ['align', 'vAlign'],
    table: ['align', 'vAlign'],
    thead: ['align', 'vAlign'],
    tbody: ['align', 'vAlign'],
    tfoot: ['align', 'vAlign'],
    col: ['span', 'align', 'vAlign'],
    colgroup: ['span', 'align', 'vAlign'],
    ol: ['start', 'reversed'],
    details: ['open'],
    time: ['dateTime'],
    del: ['dateTime', 'cite'],
    ins: ['dateTime', 'cite'],
    q: ['cite'],
    blockquote: ['cite'],
    input: ['type', 'disabled', 'checked'],
    svg: ['xmlns', 'viewBox', 'preserveAspectRatio', 'width', 'height'],
    path: ['d', 'fill', 'stroke', 'strokeWidth'],
    line: ['x1', 'y1', 'x2', 'y2', 'stroke', 'strokeWidth'],
  },
  protocols: {
    href: ['http', 'https', 'mailto'],
    cite: ['http', 'https', 'mailto'],
    src: ['http', 'https', 'data'],
  },
};
