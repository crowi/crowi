/**
 * Build a `/login?continue=…` URL that returns the user to their
 * current page after a successful login. Skips the `continue` param
 * when the current path is `/` or already on `/login` (avoids a
 * login→login bounce).
 */
export function buildLoginRedirectUrl(currentPath: string): string {
  if (!currentPath || currentPath === '/' || currentPath.startsWith('/login')) {
    return '/login';
  }
  return `/login?continue=${encodeURIComponent(currentPath)}`;
}

/**
 * Sanitize a `continue` value pulled out of the URL. Only same-origin
 * paths are allowed — anything else falls back to `/` so a crafted
 * link like `/login?continue=https://evil.example/` can't be used to
 * bounce a logged-in user to an attacker-controlled site (the classic
 * post-login open-redirect vector).
 *
 * The value is resolved the way the browser will resolve it (which
 * strips tabs / newlines, folds `\` into `/` and collapses `..`), so a
 * prefix check on the raw string is not enough. Resolving the returned
 * string again always stays on the current origin.
 */
export function safeContinueUrl(value: string | null | undefined): string {
  if (!value || !value.startsWith('/')) return '/';
  try {
    const url = new URL(value, window.location.origin);
    if (url.origin !== window.location.origin) return '/';
    const path = `${url.pathname}${url.search}${url.hash}`;
    // Normalising `/a/..//host` yields `//host`, which is protocol-relative.
    if (path.startsWith('//') || path.startsWith('/\\')) return '/';
    return path;
  } catch {
    return '/';
  }
}

/**
 * The default post-login / post-confirmation landing path when no
 * explicit `continue` was supplied — the signed-in user's own user page
 * (`/user/<username>`), which is a friendlier first screen than the
 * portal root. Falls back to `/` if the username is somehow empty.
 */
export function defaultLandingPath(username: string | null | undefined): string {
  if (!username) return '/';
  return `/user/${username}`;
}

/**
 * Where a signed-in user leaves `/login` for: the sanitised `continue`,
 * or their own user page when there is none or it points back at
 * `/login` (which would loop).
 */
export function postLoginDestination(rawContinue: string | null, username: string | null | undefined): string {
  if (!rawContinue) return defaultLandingPath(username);
  const destination = safeContinueUrl(rawContinue);
  const pathname = destination.split(/[?#]/, 1)[0];
  if (pathname === '/login' || pathname.startsWith('/login/')) return defaultLandingPath(username);
  return destination;
}

/**
 * Whether the iOS app opened this sign-in: it starts at the OAuth authorize
 * page, which a signed-out visitor leaves for `/login` with itself as the
 * `continue`.
 */
export function isIosAppSignIn(rawContinue: string | string[] | undefined): boolean {
  if (typeof rawContinue !== 'string') return false;
  const [pathname, query] = rawContinue.split('?', 2);
  return pathname === '/oauth/authorize' && new URLSearchParams(query).get('client_id') === 'crowi-ios';
}
