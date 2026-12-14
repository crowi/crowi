/**
 * Resolution of relative wiki links, shared by the page view (click target) and
 * the API (backlinks) so both name the same page. Browser-safe: string
 * operations only, no `node:path` and no `new URL()` (which would not read `+`
 * as a space).
 */
import { decodePagePathFromUrl, pagePathToSafeHref } from './page-path';

const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/** Whether `ref` leaves the wiki or stays in the current document, so it is never resolved as a page path. */
export function isExternalRef(ref: string): boolean {
  return ref === '' || ref.startsWith('#') || ref.startsWith('//') || URL_SCHEME.test(ref);
}

/** The directory of `sourcePath` as segments: a portal (trailing slash) is its own directory. */
function directorySegments(sourcePath: string): string[] {
  const segments = sourcePath.split('/');
  segments.pop();
  return segments.filter(Boolean);
}

/** Applies `refSegments` to the directory of `sourcePath`. `..` stops at the root; a path ending in `.`, `..` or `/` keeps the directory form. */
function applySegments(sourcePath: string, refSegments: string[]): string {
  const stack = directorySegments(sourcePath);
  for (const segment of refSegments) {
    if (segment === '.' || segment === '') continue;
    if (segment === '..') stack.pop();
    else stack.push(segment);
  }
  if (stack.length === 0) return '/';
  const last = refSegments[refSegments.length - 1];
  const isDirectory = last === '.' || last === '..' || last === '';
  return `/${stack.join('/')}${isDirectory ? '/' : ''}`;
}

/**
 * Resolves a page path `ref` (real spaces, no query or fragment) against
 * `sourcePath`; null when `ref` is external. No decoding and no existence check.
 */
export function resolveWikiPath(sourcePath: string, ref: string): string | null {
  if (isExternalRef(ref)) return null;
  if (ref.startsWith('/')) return ref;
  return applySegments(sourcePath, ref.split('/'));
}

/**
 * Decodes the path part of a relative URL segment by segment, so an encoded
 * `:` stays part of a name instead of being read as a scheme. A `%` that is not
 * followed by two hex digits is literal, which makes the written destination
 * and its normalised form (`mdast-util-to-hast`) decode alike. Null when a
 * segment cannot be decoded or decodes to something holding `/`.
 */
export function decodeRelativeRefPath(pathPart: string): string | null {
  const decoded: string[] = [];
  for (const segment of pathPart.split('/')) {
    let value: string;
    try {
      value = decodePagePathFromUrl(segment.replace(/%(?![0-9A-Fa-f]{2})/g, '%25'));
    } catch {
      return null;
    }
    if (value.includes('/')) return null;
    decoded.push(value);
  }
  return decoded.join('/');
}

/**
 * Resolves a relative link URL against `sourcePath`: `path` is the page it
 * names and `href` the URL of that page, with the query and fragment exactly as
 * received. Null for absolute, external and undecodable URLs.
 */
export function resolveRelativeHref(sourcePath: string, href: string): { path: string; href: string } | null {
  if (isExternalRef(href) || href.startsWith('/')) return null;
  const restAt = href.search(/[?#]/);
  const pathPart = restAt === -1 ? href : href.slice(0, restAt);
  const rest = restAt === -1 ? '' : href.slice(restAt);
  if (pathPart === '') return null;

  const decoded = decodeRelativeRefPath(pathPart);
  if (decoded === null) return null;
  const path = applySegments(sourcePath, decoded.split('/'));
  try {
    return { path, href: `${pagePathToSafeHref(path, null)}${rest}` };
  } catch {
    return null;
  }
}

/**
 * The link URL a wikilink target stands for, or null when it is not a link.
 * An absolute target is kept as written; an explicit relative one (`./`, `../`)
 * is a page path, so it is percent-encoded and never decoded.
 */
export function wikiLinkTargetToHref(target: string): string | null {
  if (target.startsWith('/')) return target;
  if (!target.startsWith('./') && !target.startsWith('../')) return null;
  const hashAt = target.indexOf('#');
  const pathPart = hashAt === -1 ? target : target.slice(0, hashAt);
  const fragment = hashAt === -1 ? '' : target.slice(hashAt);
  try {
    return `${pagePathToSafeHref(pathPart, null)}${fragment}`;
  } catch {
    return null;
  }
}
