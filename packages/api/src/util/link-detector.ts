import { resolveRelativeHref } from '@crowi/api-contract';
import Crowi from 'src/crowi';
import { decodeSpace } from './path';
import { escapeRegExp } from './regex';

/**
 * Drop a trailing `#fragment` or `?query` suffix from a captured path-like
 * string. Only `getPathRegexps()[0]` (the `<...>` angle-bracket form) needs
 * this: its capture (`<(/[^>]+)>`) swallows everything up to the closing
 * `>`, so `</a b#frag>` / `</a b?x=1>` capture `/a b#frag` / `/a b?x=1`
 * whole — looking that up as a page path never finds the real
 * `/a b` page. Exported so `Backlink`'s `revision.meta.rawSpaceLinks`-based
 * extraction (Phase 2) can reuse the same fragment/query contract instead
 * of re-deriving it.
 */
export const stripFragmentAndQuery = (path: string): string => {
  const idx = path.search(/[?#]/);
  return idx === -1 ? path : path.slice(0, idx);
};

/**
 * `decodeSpace(decodeURIComponent(raw))`, returning `null` instead of
 * throwing on malformed percent-encoding (e.g. a stray `/a%`). Shared by
 * both extraction loops below so a single malformed link never aborts
 * extraction for the rest of the body — `Backlink.createBySavedPage`
 * relies on this to keep a page's other, well-formed backlinks alive.
 * Exported so the Phase 2 `revision.meta.rawSpaceLinks`-based extraction
 * (raw-space recovered links, `Backlink.createBySavedPage`) can decode
 * with the exact same semantics — including the same malformed-percent
 * tolerance — instead of duplicating this one-liner.
 */
export const decodeLinkPath = (raw: string): string | null => {
  try {
    return decodeSpace(decodeURIComponent(raw));
  } catch {
    return null;
  }
};

/**
 * Origins that count as "this Crowi instance" when classifying an
 * absolute-URL link as internal. Both are included because they can
 * differ — `getBaseUrl()` is the api's `BASE_URL` / `app:url` config,
 * while `CLIENT_URL` is the web app's public origin, and a user
 * copies page URLs from the latter (e.g. `http://localhost:4302/...`).
 * Trailing slashes are trimmed and duplicates dropped.
 *
 * `includeLoopback` is off in production, where an instance only trusts
 * its configured origins.
 */
export const getLinkDetectorSettings = (crowi: Pick<Crowi, 'getBaseUrl'>): { origins: string[]; includeLoopback: boolean } => {
  const origins: string[] = [];
  for (const candidate of [crowi.getBaseUrl(), process.env.CLIENT_URL]) {
    if (!candidate || typeof candidate !== 'string') continue;
    const normalized = candidate.replace(/\/+$/, '');
    if (normalized && !origins.includes(normalized)) origins.push(normalized);
  }
  return { origins, includeLoopback: process.env.NODE_ENV !== 'production' };
};

/**
 * Loopback-origin pattern (`http(s)://localhost|127.0.0.1|[::1]` on any
 * port). In development the web app and the api both run on localhost
 * and `CLIENT_URL` is frequently left unset; without this a page URL
 * pasted from the dev address bar (`http://localhost:4302/…`) would
 * not register as a backlink.
 */
const LOOPBACK_ORIGIN = 'https?://(?:localhost|127\\.0\\.0\\.1|\\[::1\\])(?::\\d+)?';

const buildLinkRegexp = (origins: readonly string[], includeLoopback: boolean): RegExp => {
  const alternatives = origins.map(escapeRegExp);
  if (includeLoopback) {
    alternatives.push(LOOPBACK_ORIGIN);
  }
  // No origin to match against — return a never-match regexp rather
  // than building `RegExp('null(/…)?')` from a null base url (which
  // would match the literal text "null" in page bodies).
  if (alternatives.length === 0) {
    return /(?!)/g;
  }
  return new RegExp('(?:' + alternatives.join('|') + ')(/[^\\s"?)#]*)?', 'g');
};

const buildObjectIdRegexp = (): RegExp => new RegExp('/([0-9a-fA-F]{24})');

// [0] `<...>`: angle-bracket wiki link
// [1] `[/path]`: bare bracket form, only when NOT followed by `(` (= not a Markdown link)
// [2] `[label](/path)`: Markdown link whose target is a same-host relative path.
//     Markdown links pointing at full URLs (http://…) are handled by linkRegexp instead.
const buildPathRegexps = (): RegExp[] => [new RegExp('<(/[^>]+)>', 'g'), /\[(\/[^\]]+)\](?!\()/g, /\[[^\]]+\]\((\/[^)\s#]+)\)/g];

/**
 * Page paths and ids linked from `text`. Reads neither `crowi` nor the
 * environment, so a caller can replay a stored set of origins.
 */
export const searchLinkCandidates = (text: string, origins: readonly string[], includeLoopback: boolean): { paths: string[]; objectIds: string[] } => {
  const objectIds: string[] = [];
  const paths: string[] = [];

  const linkRegexp = buildLinkRegexp(origins, includeLoopback);
  const objectIdRegexp = buildObjectIdRegexp();

  while (linkRegexp.exec(text)) {
    // buildLinkRegexp()'s capture (`[^\s"?)#]*`) already excludes `#`/`?`
    // from the character class, so no stripFragmentAndQuery is needed
    // on this path — see link-detector.test.ts for the regression that
    // pins this down.
    const path = decodeLinkPath(RegExp.$1);
    if (path === null) continue;
    if (objectIdRegexp.test(path)) {
      objectIds.push(RegExp.$1);
    } else {
      paths.push(path);
    }
  }

  buildPathRegexps().forEach((pathRegexp, index) => {
    while (pathRegexp.exec(text)) {
      // Only [0] (angle-bracket) is stripped, and the other two are left
      // alone for DIFFERENT reasons — don't read this as "the others are
      // suffix-safe":
      //   [0] `<...>`   class `[^>]+`    — swallows both `#` and `?`. Fixed here.
      //   [1] `[/path]` class `[^\]]+`   — also swallows both; `[/a b#frag]`
      //       captures `/a b#frag`. Untouched only because it is outside
      //       this spec's scope.
      //   [2] `[x](...)` class `[^)\s#]+` — excludes `#`, so it cannot match
      //       a `#`-suffixed destination at all; but `?` IS admitted, so
      //       `[x](/a?q=1)` captures `/a?q=1`. Also untouched.
      // For [1] and [2] the effect is an unresolvable path CANDIDATE, not a
      // wrong backlink: `convertLinksToPageIds` only materialises a backlink
      // for a path that an existing page actually has, and page creation
      // rejects `#`/`?` in a path. Admitting `#` into [2]'s class to "fix"
      // it was rejected during design review — it would start matching
      // link-like text that is not a real link today (spec §"設計の主な判断").
      const raw = index === 0 ? stripFragmentAndQuery(RegExp.$1) : RegExp.$1;
      const path = decodeLinkPath(raw);
      if (path !== null) paths.push(path);
    }
  });

  return {
    objectIds: [...new Set(objectIds)],
    paths: [...new Set(paths)],
  };
};

/**
 * Page paths of the links the renderer recorded on `revision.meta`, which the
 * body regexps cannot see.
 *
 * `rawSpaceLinks` (`renderer/core/raw-space-links.ts`) keeps each destination
 * verbatim, so an entry can carry a literal `+` or `%XX` alongside the raw
 * space; decode it exactly as the regex extraction does
 * (`stripFragmentAndQuery` then `decodeLinkPath`). `relativeLinks` resolve
 * against `pagePath`, the same way the page view resolves a click. A link that
 * cannot be decoded is dropped on its own, so it never takes down the rest.
 */
export const decodeMetaLinkPaths = (meta: { rawSpaceLinks?: string[]; relativeLinks?: string[] } | undefined, pagePath: string): string[] => {
  const paths: string[] = [];
  for (const url of meta?.rawSpaceLinks ?? []) {
    const decoded = decodeLinkPath(stripFragmentAndQuery(url));
    if (decoded !== null) paths.push(decoded);
  }
  for (const url of meta?.relativeLinks ?? []) {
    const resolved = resolveRelativeHref(pagePath, url);
    if (resolved !== null) paths.push(resolved.path);
  }
  return paths;
};

export default (crowi: Crowi) => {
  // const debug = Debug('crowi:lib:url')
  const linkDetector: any = {};

  linkDetector.getAppOrigins = (): string[] => getLinkDetectorSettings(crowi).origins;

  linkDetector.getLinkRegexp = () => buildLinkRegexp(linkDetector.getAppOrigins(), getLinkDetectorSettings(crowi).includeLoopback);

  linkDetector.getObjectIdRegexp = buildObjectIdRegexp;

  linkDetector.getPathRegexps = buildPathRegexps;

  linkDetector.search = (text: string) => {
    const { origins, includeLoopback } = getLinkDetectorSettings(crowi);
    return searchLinkCandidates(text, origins, includeLoopback);
  };

  return linkDetector;
};
