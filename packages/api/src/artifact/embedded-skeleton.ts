/**
 * Pure string helpers for an embedded artifact written as a fragment. Must not import `./ingest` (see
 * `constants.ts` for why a leaf stays parser-free).
 */

/** `<!doctype` or `<html` as a whole tag name. */
const DOCUMENT_START_PATTERN = /^<(?:!doctype|html)[\t\n\f\r >]/i;
const LEADING_SPACE_PATTERN = /[\uFEFF\t\n\f\r ]*/y;

/** Whether the first thing after leading whitespace and comments is `<!doctype` or `<html`. */
export function isCompleteArtifactDocument(html: string): boolean {
  let position = 0;
  for (;;) {
    LEADING_SPACE_PATTERN.lastIndex = position;
    position += LEADING_SPACE_PATTERN.exec(html)?.[0].length ?? 0;
    if (!html.startsWith('<!--', position)) return DOCUMENT_START_PATTERN.test(html.slice(position, position + 10));
    const end = html.indexOf('-->', position + 4);
    if (end === -1) return false;
    position = end + 3;
  }
}

// `color-scheme` goes through CSS because ingest refuses every `<meta>` other than charset and viewport.
const ARTIFACT_FRAGMENT_SKELETON_HEAD =
  '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>:root{color-scheme:light dark}</style></head>';

export function wrapArtifactFragment(fragment: string): string {
  return `<!doctype html><html>${ARTIFACT_FRAGMENT_SKELETON_HEAD}<body>${fragment}</body></html>`;
}
