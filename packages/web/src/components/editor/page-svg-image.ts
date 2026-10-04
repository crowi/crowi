import { extractSvgDimensions, sanitizeSvg } from '@crowi/svg-sanitize';
import type { ElementContent, Element as HastElement, Root as HastRoot } from 'hast';
import { raw } from 'hast-util-raw';
import { toHtml } from 'hast-util-to-html';
import { sanitizePageStyle } from './page-html-style';

/**
 * SVG and image-source handling for page body HTML (H-6 / H-7).
 *
 * A body SVG is never inserted as live DOM: it is serialised, run through
 * the shared strict SVG sanitizer, and shown as a `data:image/svg+xml`
 * image. Inside an image document the SVG's own `<style>`, ids and
 * fragments stay scoped to that image, so they cannot select or cover the
 * application. The only inline SVG left in the DOM is KaTeX's static
 * stretchy-glyph SVG (K-3), reduced to `svg` / `path` / `line`.
 *
 * Everything here runs the same in the browser and during SSR: no Buffer,
 * no Node modules.
 */

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const SVG_FAILURE_TEXT = '図を表示できません。';
const SVG_DATA_PREFIX = 'data:image/svg+xml;base64,';
const MAX_HTML_DIMENSION = 16384;

/** Fixed base used only to classify relative URLs; never rendered. */
const URL_BASE = 'https://crowi.invalid/';
const URL_BASE_ORIGIN = 'https://crowi.invalid';

const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
// C0 controls, DEL, C1 controls, backslash. Whitespace in the middle of a
// URL is a C0 control too (tab / newline), so it is rejected here as well.
const FORBIDDEN_URL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\\]/;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

export type SvgFailureCode = 'page-svg-invalid';

export interface SvgFailureReporter {
  (code: SvgFailureCode, detail: { bytes: number }): void;
}

const ASCII_WHITESPACE_TRIM_RE = /^[\t\n\f\r ]+|[\t\n\f\r ]+$/g;

function trimAsciiWhitespace(value: string): string {
  return value.replace(ASCII_WHITESPACE_TRIM_RE, '');
}

// ---------------------------------------------------------------------------
// Base64 / UTF-8
// ---------------------------------------------------------------------------

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function utf8ToBase64(text: string): string {
  return bytesToBase64(new TextEncoder().encode(text));
}

/** Decode canonical base64 only: a payload that does not re-encode to itself is rejected. */
export function decodeCanonicalBase64(value: string): Uint8Array | null {
  if (value.length % 4 !== 0 || !BASE64_RE.test(value)) return null;
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  if (bytesToBase64(bytes) !== value) return null;
  return bytes;
}

function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// H-7 URLs
// ---------------------------------------------------------------------------

function parseAgainstBase(value: string): URL | null {
  try {
    return new URL(value, URL_BASE);
  } catch {
    return null;
  }
}

/** H-7 link URL: http / https / mailto, a same-origin path, a relative path, or a fragment. */
export function sanitizePageHref(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const value = trimAsciiWhitespace(input);
  if (FORBIDDEN_URL_CHARS_RE.test(value)) return null;
  const url = parseAgainstBase(value);
  if (!url) return null;
  const explicitScheme = SCHEME_RE.test(value);
  if (explicitScheme) {
    if (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'mailto:') return value;
    return null;
  }
  // No scheme written: the parser must still land on the base origin, which
  // rejects `//host` and anything else that escapes it.
  if ((url.protocol === 'http:' || url.protocol === 'https:') && url.origin === URL_BASE_ORIGIN) return value;
  return null;
}

const RASTER_SIGNATURES: Record<string, (bytes: Uint8Array) => boolean> = {
  'image/png': (b) =>
    b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a,
  'image/jpeg': (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/gif': (b) => b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61,
  'image/webp': (b) =>
    b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50,
};

const DATA_URL_RE = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,(.*)$/is;

export type ImageSourceResult =
  | { kind: 'url'; src: string }
  | { kind: 'raster'; src: string }
  | { kind: 'svg'; src: string; width?: number; height?: number }
  | { kind: 'svg-invalid' }
  | { kind: 'rejected' };

/**
 * H-7 image source. Remote http(s) and same-origin paths pass as written;
 * a base64 raster must match its MIME signature; a base64 SVG is decoded,
 * re-sanitised and re-encoded (H-6). Every SVG step runs inside one
 * try/catch so a throwing sanitizer only fails this one image.
 */
export function sanitizePageImageSource(input: unknown, report?: SvgFailureReporter): ImageSourceResult {
  if (typeof input !== 'string') return { kind: 'rejected' };
  const value = trimAsciiWhitespace(input);
  if (FORBIDDEN_URL_CHARS_RE.test(value)) return { kind: 'rejected' };
  if (/^data:/i.test(value)) {
    const dataMatch = DATA_URL_RE.exec(value);
    if (!dataMatch) return { kind: 'rejected' };
    const mime = dataMatch[1].toLowerCase();
    const payload = dataMatch[2];
    if (mime === 'image/svg+xml') {
      return sanitizeSvgDataPayload(payload, report);
    }
    const signature = RASTER_SIGNATURES[mime];
    if (!signature) return { kind: 'rejected' };
    const bytes = decodeCanonicalBase64(payload);
    if (!bytes || !signature(bytes)) return { kind: 'rejected' };
    return { kind: 'raster', src: `data:${mime};base64,${payload}` };
  }
  const url = parseAgainstBase(value);
  if (!url) return { kind: 'rejected' };
  if (SCHEME_RE.test(value)) {
    return url.protocol === 'http:' || url.protocol === 'https:' ? { kind: 'url', src: value } : { kind: 'rejected' };
  }
  if ((url.protocol === 'http:' || url.protocol === 'https:') && url.origin === URL_BASE_ORIGIN) return { kind: 'url', src: value };
  return { kind: 'rejected' };
}

function dimensionsWithinHtmlLimit(dims: { width: number; height: number } | null): { width?: number; height?: number } {
  if (!dims) return {};
  if (dims.width < 1 || dims.height < 1 || dims.width > MAX_HTML_DIMENSION || dims.height > MAX_HTML_DIMENSION) return {};
  return { width: dims.width, height: dims.height };
}

/** Sanitise an SVG document string and encode it as an image source; never returns the unchecked input. */
function encodeSanitizedSvg(svgText: string, report?: SvgFailureReporter): ImageSourceResult {
  try {
    const result = sanitizeSvg(svgText, { allowSafeHref: false });
    if (!result.ok) {
      report?.('page-svg-invalid', { bytes: svgText.length });
      return { kind: 'svg-invalid' };
    }
    let dims: { width: number; height: number } | null = null;
    try {
      dims = extractSvgDimensions(result.svg);
    } catch {
      dims = null;
    }
    return { kind: 'svg', src: `${SVG_DATA_PREFIX}${utf8ToBase64(result.svg)}`, ...dimensionsWithinHtmlLimit(dims) };
  } catch {
    // Any throw (including a RangeError from a very deep document) fails
    // this one image; it never reaches the whole-body handler.
    report?.('page-svg-invalid', { bytes: svgText.length });
    return { kind: 'svg-invalid' };
  }
}

function sanitizeSvgDataPayload(payload: string, report?: SvgFailureReporter): ImageSourceResult {
  try {
    const bytes = decodeCanonicalBase64(payload);
    const text = bytes ? decodeUtf8(bytes) : null;
    if (text === null) {
      report?.('page-svg-invalid', { bytes: payload.length });
      return { kind: 'svg-invalid' };
    }
    return encodeSanitizedSvg(text, report);
  } catch {
    report?.('page-svg-invalid', { bytes: payload.length });
    return { kind: 'svg-invalid' };
  }
}

// ---------------------------------------------------------------------------
// H-6 inline SVG -> image
// ---------------------------------------------------------------------------

export function svgFailurePlaceholder(): HastElement {
  return { type: 'element', tagName: 'span', properties: {}, children: [{ type: 'text', value: SVG_FAILURE_TEXT }] };
}

function svgNamespaceOf(element: HastElement): string | undefined | null {
  const value = element.properties?.xmlns;
  if (value === undefined || value === null) return undefined;
  return typeof value === 'string' ? value : null;
}

/**
 * Convert an inline HTML-parsed `<svg>` subtree into a sanitized SVG image.
 * Only an SVG whose namespace the HTML parser decided (no `xmlns`, or the
 * standard one) is accepted; any other namespace is a failure, not a
 * rewrite.
 */
export function sanitizePageSvgImage(element: HastElement, report?: SvgFailureReporter): HastElement {
  try {
    const ns = svgNamespaceOf(element);
    if (ns !== undefined && ns !== SVG_NAMESPACE) {
      report?.('page-svg-invalid', { bytes: 0 });
      return svgFailurePlaceholder();
    }
    const withNamespace: HastElement = { ...element, properties: { ...element.properties, xmlns: SVG_NAMESPACE } };
    const svgText = toHtml(withNamespace, { space: 'svg' });
    const result = encodeSanitizedSvg(svgText, report);
    if (result.kind !== 'svg') return svgFailurePlaceholder();
    const properties: HastElement['properties'] = { src: result.src, alt: '' };
    if (result.width !== undefined && result.height !== undefined) {
      properties.width = result.width;
      properties.height = result.height;
    }
    return { type: 'element', tagName: 'img', properties, children: [] };
  } catch {
    report?.('page-svg-invalid', { bytes: 0 });
    return svgFailurePlaceholder();
  }
}

// ---------------------------------------------------------------------------
// K-3 KaTeX static SVG
// ---------------------------------------------------------------------------

const PRESERVE_ASPECT_RATIO_RE = /^(none|x(Min|Mid|Max)Y(Min|Mid|Max))(\s+(meet|slice))?$/;
const VIEWBOX_NUMBER = String.raw`[+-]?(?:\d+(?:\.\d*)?|\.\d+)`;
const VIEWBOX_RE = new RegExp(`^\\s*(${VIEWBOX_NUMBER})[\\s,]+(${VIEWBOX_NUMBER})[\\s,]+(${VIEWBOX_NUMBER})[\\s,]+(${VIEWBOX_NUMBER})\\s*$`);
const KATEX_LENGTH_RE = /^(?:0|(\d+(?:\.\d*)?|\.\d+)(em|px))$/;
const LINE_COORD_RE = /^(?:0|(\d+(?:\.\d*)?|\.\d+)%?)$/;
const PLAIN_NUMBER_RE = /^(\d+(?:\.\d*)?|\.\d+)$/;

function stringProp(element: HastElement, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = element.properties?.[name];
    if (typeof value === 'string') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

function katexLength(value: string | undefined, allowFullWidth: boolean): string | undefined {
  if (value === undefined) return undefined;
  const v = value.trim();
  if (allowFullWidth && v === '100%') return v;
  const match = KATEX_LENGTH_RE.exec(v);
  if (!match) return undefined;
  if (match[1] !== undefined) {
    const n = Number(match[1]);
    const max = match[2] === 'em' ? 1000 : 16384;
    if (!Number.isFinite(n) || n > max) return undefined;
  }
  return v;
}

function viewBox(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const match = VIEWBOX_RE.exec(value);
  if (!match) return undefined;
  const numbers = match.slice(1, 5).map(Number);
  if (numbers.some((n) => !Number.isFinite(n))) return undefined;
  if (numbers[2] <= 0 || numbers[3] <= 0) return undefined;
  return numbers.join(' ');
}

function paint(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (value.trim().toLowerCase() === 'none') return 'none';
  const style = sanitizePageStyle(`color:${value}`, 'general');
  return style?.startsWith('color:') ? style.slice('color:'.length) : undefined;
}

function strokeWidth(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const v = value.trim();
  if (PLAIN_NUMBER_RE.test(v)) return Number.isFinite(Number(v)) && Number(v) <= 16384 ? v : undefined;
  return katexLength(v, false);
}

function lineCoordinate(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const v = value.trim();
  const match = LINE_COORD_RE.exec(v);
  if (!match) return undefined;
  if (v.endsWith('%')) {
    const n = Number(v.slice(0, -1));
    return Number.isFinite(n) && n >= 0 && n <= 100 ? v : undefined;
  }
  return v === '0' ? v : undefined;
}

function assign(target: NonNullable<HastElement['properties']>, key: string, value: string | undefined): void {
  if (value !== undefined) target[key] = value;
}

function rebuildKatexSvgNode(node: ElementContent): ElementContent | null {
  if (node.type === 'text') return { type: 'text', value: node.value };
  if (node.type !== 'element') return null;
  const properties: NonNullable<HastElement['properties']> = {};
  if (node.tagName === 'path') {
    assign(properties, 'd', stringProp(node, 'd'));
    assign(properties, 'fill', paint(stringProp(node, 'fill')));
    assign(properties, 'stroke', paint(stringProp(node, 'stroke')));
    assign(properties, 'strokeWidth', strokeWidth(stringProp(node, 'strokeWidth', 'stroke-width')));
    return { type: 'element', tagName: 'path', properties, children: [] };
  }
  if (node.tagName === 'line') {
    for (const key of ['x1', 'y1', 'x2', 'y2']) assign(properties, key, lineCoordinate(stringProp(node, key)));
    assign(properties, 'stroke', paint(stringProp(node, 'stroke')));
    assign(properties, 'strokeWidth', strokeWidth(stringProp(node, 'strokeWidth', 'stroke-width')));
    return { type: 'element', tagName: 'line', properties, children: [] };
  }
  return null;
}

/**
 * K-3: KaTeX's stretchy glyphs need live SVG (currentColor, em sizes).
 * The SVG goes through the shared sanitizer first, is parsed back inertly,
 * and only `svg` / `path` / `line` with a fixed attribute set survive.
 */
export function sanitizeKatexSvg(element: HastElement, report?: SvgFailureReporter): HastElement {
  try {
    const ns = svgNamespaceOf(element);
    if (ns !== undefined && ns !== SVG_NAMESPACE) return svgFailurePlaceholder();
    const svgText = toHtml({ ...element, properties: { ...element.properties, xmlns: SVG_NAMESPACE } }, { space: 'svg' });
    const result = sanitizeSvg(svgText, { allowSafeHref: false });
    if (!result.ok) {
      report?.('page-svg-invalid', { bytes: svgText.length });
      return svgFailurePlaceholder();
    }
    const parsed = raw({ type: 'root', children: [{ type: 'raw', value: result.svg }] } as unknown as HastRoot) as HastRoot;
    const svg = parsed.children.find((c): c is HastElement => c.type === 'element' && c.tagName === 'svg');
    if (!svg) return svgFailurePlaceholder();
    const properties: NonNullable<HastElement['properties']> = { xmlns: SVG_NAMESPACE };
    assign(properties, 'viewBox', viewBox(stringProp(svg, 'viewBox')));
    const par = stringProp(svg, 'preserveAspectRatio');
    if (par !== undefined && PRESERVE_ASPECT_RATIO_RE.test(par.trim())) properties.preserveAspectRatio = par.trim();
    assign(properties, 'width', katexLength(stringProp(svg, 'width'), true));
    assign(properties, 'height', katexLength(stringProp(svg, 'height'), false));
    const children: ElementContent[] = [];
    for (const child of svg.children) {
      const rebuilt = rebuildKatexSvgNode(child);
      if (rebuilt) children.push(rebuilt);
    }
    return { type: 'element', tagName: 'svg', properties, children };
  } catch {
    report?.('page-svg-invalid', { bytes: 0 });
    return svgFailurePlaceholder();
  }
}
