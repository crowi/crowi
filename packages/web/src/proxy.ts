import { baseLocale, cookieMaxAge, cookieName, isLocale, locales, type Locale } from '@paraglide/runtime.js';
import { paraglideMiddleware } from '@paraglide/server.js';
import { type NextRequest, NextResponse } from 'next/server';
import { buildAppContentSecurityPolicy, CSP_NONCE_HEADER, normalizeCspHost } from '@/lib/csp';
import { readPublicRuntimeEnv } from '@/lib/public-runtime-env';
import { env } from '@/lib/runtime-env';

export const PARAGLIDE_LOCALE_HEADER = 'x-paraglide-locale';

/**
 * Paraglide JS request entrypoint.
 *
 * Resolves the per-request locale from the PARAGLIDE_LOCALE cookie and forwards
 * it to downstream handlers as an `x-paraglide-locale` request header. The root
 * layout reads that header and calls `overwriteGetLocale` so Server Components
 * see the same locale as the Client side — without this they would all fall
 * back to baseLocale (ja), producing a hydration mismatch the moment the user
 * switches languages.
 *
 * Without a cookie the locale is negotiated from Accept-Language (falling
 * back to baseLocale) and stored as the PARAGLIDE_LOCALE cookie.
 *
 * The locale strategy is pinned to `["cookie", "baseLocale"]` (see the
 * `paraglide:compile --strategy` flag in package.json). The compiler's default
 * also includes `globalVariable`, an in-memory module-global the *server can
 * never observe*: a client carrying a stale `_locale` (e.g. a tab kept open
 * across a locale switch or a dev-server restart) would resolve a different
 * locale than the server, and React reports a hydration mismatch. Restricting
 * the strategy to the cookie makes both sides resolve `cookie ?? baseLocale`
 * identically. We also read the cookie directly here rather than reusing the
 * `locale` paraglideMiddleware hands back, so the forwarded header stays
 * deterministic regardless of any future strategy tweak.
 *
 * paraglideMiddleware also sets up its AsyncLocalStorage scope, but Next.js'
 * Server Component rendering happens after `NextResponse.next()` returns and
 * therefore outside that scope, so the AsyncLocalStorage alone is not enough.
 * The header forwarding is the bridge.
 *
 * Uses the Next.js 16 `proxy.ts` convention (renamed from `middleware.ts` in
 * v16). The proxy runtime is Node — that's a hard requirement here because
 * paraglideMiddleware relies on AsyncLocalStorage, which is unavailable in
 * the Edge runtime.
 */
export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const csp = shouldApplyAppCsp(pathname) ? createAppCsp(request) : null;
  const response = await paraglideMiddleware(request, () => {
    const cookieLocale = request.cookies.get(cookieName)?.value;
    const hasCookie = cookieLocale !== undefined && isLocale(cookieLocale);
    const locale = hasCookie ? cookieLocale : localeFromAcceptLanguage(request.headers.get('accept-language'));
    const headers = new Headers(request.headers);
    headers.set(PARAGLIDE_LOCALE_HEADER, locale);
    // Next reads the nonce for its own inline scripts from the CSP on the *request*.
    if (csp) {
      headers.set(CSP_NONCE_HEADER, csp.nonce);
      headers.set('Content-Security-Policy', csp.policy);
    }
    const response = NextResponse.next({ request: { headers } });
    // Persist the negotiated locale so the browser carries it from the first
    // response on; LocaleSync then sees a cookie that already matches the
    // account's `lang` instead of forcing a reload to reconcile them.
    if (!hasCookie) response.cookies.set(cookieName, locale, { path: '/', maxAge: cookieMaxAge });
    return response;
  });
  if (csp) response.headers.set('Content-Security-Policy', csp.policy);
  if (shouldDenyFraming(pathname)) response.headers.set('X-Frame-Options', 'DENY');
  return response;
}

function createAppCsp(request: NextRequest): { nonce: string; policy: string } {
  const nonce = Buffer.from(crypto.randomUUID(), 'utf8').toString('base64');
  // Same order as the browser's env(), so the policy covers the origins the client actually calls.
  const runtimeEnv = readPublicRuntimeEnv();
  const publicValue = (key: string) => runtimeEnv[key] ?? env(key) ?? null;
  const policy = buildAppContentSecurityPolicy({
    nonce,
    host: normalizeCspHost(request.headers.get('host')),
    apiUrl: publicValue('NEXT_PUBLIC_API_URL'),
    collabUrl: publicValue('NEXT_PUBLIC_COLLAB_URL'),
    isDev: process.env.NODE_ENV === 'development',
  });
  return { nonce, policy };
}

/**
 * The API, the artifact relay document and the attachment rewrite (`/files/:id`,
 * next.config.ts) carry their own policy, which a second one would intersect.
 * `/.well-known/*` is deliberately included: the catch-all renders it as a wiki page.
 */
function shouldApplyAppCsp(pathname: string): boolean {
  return shouldDenyFraming(pathname) && !/^\/files\/[^/]+$/.test(pathname);
}

/**
 * Case-sensitive on purpose: Next matches routes case-insensitively for
 * headers() but the page router is case-sensitive, so `/API` or `/_ARTIFACT-FRAME`
 * fall through to the ordinary wiki page and must be framing-denied. The API and
 * the artifact relay document own their framing policy.
 */
function shouldDenyFraming(pathname: string): boolean {
  if (pathname === '/api' || pathname.startsWith('/api/')) return false;
  if (pathname === '/_artifact-frame' || pathname === '/_artifact-frame/') return false;
  return true;
}

/** First Accept-Language tag whose base language we ship messages for; `baseLocale` when none. */
function localeFromAcceptLanguage(header: string | null): Locale {
  for (const entry of (header ?? '').split(',')) {
    const base = entry.split(';')[0]?.trim().toLowerCase().split('-')[0];
    if (base && (locales as readonly string[]).includes(base)) return base as Locale;
  }
  return baseLocale;
}

export const config = {
  // Every path: the CSP and framing-denial headers must reach ordinary wiki paths that
  // a prefix exclusion (e.g. `/logo-guide`, `/images/wiki`) would skip.
  matcher: ['/:path*'],
};
