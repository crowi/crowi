/**
 * Browser-safe HTML sanitizer for the Web renderer (the `./html-sanitizer`
 * subpath). Pure HAST in / HAST out: no DOM, React or Node-only API, and no
 * dependency on the HTTP contract modules, so bundling it pulls in only the
 * HTML parser. See the spec's R-2..R-8 for the model: author HTML is parsed
 * and restricted, generated HTML (marked at render time) is composed as-is.
 */
import type { Root } from 'hast';
import type { LNode } from './html-sanitizer/model';
import { escapeUnknownRawHtml as escapeUnknownRawHtmlImpl } from './html-sanitizer/raw-classify';

export type { AnchorProvenance } from './html-sanitizer/anchors';
export { CLOBBERING_NAMES, filterAuthorAnchorAttributes, isReservedChromeId } from './html-sanitizer/anchors';
export type { CrowiAlertVariant, HastLike, MdastToHastObserver, RenderMdastToHastOptions } from './html-sanitizer/mdast-to-hast';
export { CROWI_ALERT_VARIANTS, isCrowiAlertVariant, renderMdastToHast, wrapSections } from './html-sanitizer/mdast-to-hast';
export type { SanitizeFailure } from './html-sanitizer/model';
export { PHRASING_TAGS } from './html-sanitizer/model';
export type {
  HtmlIframeOrigins,
  HtmlSanitizationPolicy,
  PreparedParse,
  SanitizeContext,
  SanitizeObserver,
  SanitizeWebHastResult,
} from './html-sanitizer/sanitize';
export {
  composeGeneratedFragments,
  isWrappableGeneratedHtml,
  parseAuthoredHast,
  prepareAuthoredTree,
  RELAXED_HTML_SCHEMA,
  STRICT_HTML_SCHEMA,
  sanitizeAuthoredTree,
  sanitizeRelaxedClassName,
  sanitizeWebHast,
} from './html-sanitizer/sanitize';
export type { ImageDisplayProps } from './html-sanitizer/url';
export { safeDecodeFragment, sanitizeDisplayUrl, sanitizeIframeSrc, validateImageDisplayProps } from './html-sanitizer/url';
export { validateWebRenderInput } from './html-sanitizer/validate';
export { sanitizeRelaxedStyle } from './relaxed-html-style';

/** Demotes raw chunks whose leading tag is unknown to text, in place. */
export function escapeUnknownRawHtml(tree: Root): void {
  escapeUnknownRawHtmlImpl(tree as unknown as LNode);
}
