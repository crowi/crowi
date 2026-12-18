/**
 * Extract the candidate Crowi page path from each shared Slack link that
 * points at this wiki's host, keyed by the original URL (so the
 * `chat.unfurl` payload can map results back to the exact link Slack
 * sent). Links to other hosts, and to the wiki's own screens, are dropped.
 *
 * A Crowi page URL is `{CLIENT_URL}/<page-path>` — the URL pathname IS the
 * page path (including the leading slash). `_id` permalinks
 * (`{base}/<24-hex>`) resolve to the same pathname; `events.ts` first
 * tries the path then falls back to `_id` for the bare-hex form, so this
 * parser stays a pure URL filter + pathname-extractor with no Mongo
 * coupling.
 *
 * Pure function (no I/O) so the host-matching + decoding rules are
 * unit-testable.
 */
export function extractPagePaths(urls: string[], baseUrl: string): Map<string, string> {
  const out = new Map<string, string>();

  let wikiHost: string;
  try {
    wikiHost = new URL(baseUrl).host;
  } catch {
    return out;
  }

  for (const url of urls) {
    const path = pagePathFromUrl(url, wikiHost);
    if (path) {
      out.set(url, path);
    }
  }
  return out;
}

// Where no page can live. Every dropped-here link gets no card, while every kept one gets a card even if
// there is no such page, so a screen missing from this list gets a card saying it is restricted or missing.
// The list is decided by the URL alone, which keeps it from telling whether a page exists. It follows
// the server's `Page.isCreatableName` and the web app's routes. `/trash/...` is absent because trashed
// pages live there.
const NON_PAGE_PREFIXES = /^\/(_|-\/|(installer|register|login|logout|admin|me|files|paste|comments|api)(\/|$))/;
const USER_TAB_ROUTE = /^\/user\/[^/]+\/(bookmarks|comments|activities|pages|recent-create|recent-edit)/;
// Exact routes only: pages can be created below these.
const SCREEN_PATHS = new Set([
  '/activate',
  '/confirm-email',
  '/forgot-password',
  '/reset-password',
  '/invite/accept',
  '/oauth/authorize',
  '/oauth/device',
  '/trash',
  '/user',
]);

function isScreenPath(path: string): boolean {
  return NON_PAGE_PREFIXES.test(path) || USER_TAB_ROUTE.test(path) || SCREEN_PATHS.has(path.replace(/\/$/, ''));
}

/**
 * The page path for a single URL, or null when it doesn't point at the
 * wiki host or no page can live at its path. The query string / fragment are
 * dropped (e.g. `?compare=…`, `#heading`) — they don't change which page
 * is referenced.
 */
function pagePathFromUrl(url: string, wikiHost: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  if (parsed.host !== wikiHost) {
    return null;
  }

  // `URL.pathname` is percent-encoded; decode so it matches the stored
  // page path (which holds raw UTF-8). Decoding can throw on malformed
  // sequences — treat those as no-match rather than crashing.
  // The web app writes a space as `+` in page URLs, and a stored path can
  // never hold a literal `+`.
  let path: string;
  try {
    path = decodeURIComponent(parsed.pathname).replace(/\+/g, ' ');
  } catch {
    return null;
  }

  // The root (`/`) is the top portal, not an unfurlable page.
  if (!path || path === '/' || isScreenPath(path)) {
    return null;
  }

  return path;
}

/** True when a path segment is a bare Mongo ObjectId permalink (`/<24-hex>`). */
export function isPageIdPath(path: string): boolean {
  return /^\/[0-9a-f]{24}$/i.test(path);
}

/**
 * True when the web app would treat this path as a page ID and redirect to it:
 * exactly one non-empty segment, lowercase 24-hex, with or without trailing slashes.
 */
export function isWebPageIdPath(path: string): boolean {
  const segments = path.split('/').filter((segment) => segment !== '');
  return segments.length === 1 && /^[0-9a-f]{24}$/.test(segments[0]);
}

/** Strip the leading slash to get the `_id` from an id-permalink path. */
export function pageIdFromPath(path: string): string {
  return path.replace(/^\//, '');
}
