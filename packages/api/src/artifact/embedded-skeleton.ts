/**
 * Pure string helpers for an embedded artifact written as a fragment. Must not import `./ingest` (see
 * `constants.ts` for why a leaf stays parser-free).
 */

/** A BOM and ASCII whitespace, then `<!doctype` or `<html` as a whole tag name. */
const COMPLETE_DOCUMENT_PATTERN = /^[\uFEFF\t\n\f\r ]*<(?:!doctype|html)[\t\n\f\r >]/i;

export function isCompleteArtifactDocument(html: string): boolean {
  return COMPLETE_DOCUMENT_PATTERN.test(html);
}

// `color-scheme` goes through CSS because ingest refuses every `<meta>` other than charset and viewport.
export const ARTIFACT_FRAGMENT_SKELETON_HEAD =
  '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>:root{color-scheme:light dark}</style></head>';

export function wrapArtifactFragment(fragment: string): string {
  return `<!doctype html><html>${ARTIFACT_FRAGMENT_SKELETON_HEAD}<body>${fragment}</body></html>`;
}
