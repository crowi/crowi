/**
 * Resolve a link href to an internal app path, or `null` when it points
 * elsewhere. A bare `/path` is internal as-is; an absolute `http(s)` URL
 * is internal when its origin matches the running app's — covers links
 * written as full URLs (e.g. copied from the address bar). Internal
 * links route through the Next.js router instead of a full document
 * load. Without a `window` (SSR) an absolute URL resolves to `null`.
 */
export function toInternalHref(href: string | undefined): string | null {
  if (!href) return null;
  if (href.startsWith('/') && !href.startsWith('//')) return href;
  if (typeof window === 'undefined' || !/^https?:\/\//i.test(href)) return null;
  try {
    const url = new URL(href);
    if (url.origin !== window.location.origin) return null;
    // `https://<this origin>//host` has the path `//host`, which as an href would leave for that host.
    if (url.pathname.startsWith('//')) return null;
    return url.pathname + url.search + url.hash;
  } catch {
    return null;
  }
}
