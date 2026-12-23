import type { MiddlewareHandler } from 'hono';

/**
 * Response hardening headers applied to every route.
 *
 * Currently just `X-Content-Type-Options: nosniff`. It matters most for the
 * attachment delivery routes (`handlers/attachment-stream.ts`), which stream
 * user-uploaded bytes back from the same origin the wiki is served from on the
 * recommended topology (`packages/web/next.config.ts` rewrites `/api/*` onto
 * the web origin). Without `nosniff` a browser may disregard the declared
 * `Content-Type` and sniff the body as HTML, which would re-open the
 * origin-executing payload path that `buildDeliveryHeaders` closes by pinning
 * the type — the two defences are deliberately paired, and this one is applied
 * app-wide rather than on the attachment routes alone because sniffing is never
 * wanted on any response this API produces.
 *
 * No `Content-Security-Policy` is set here: the app documents get theirs from the
 * web app (`packages/web/src/proxy.ts`), on top of the HTML sanitizer
 * (`@crowi/api-contract`'s `sanitizeWebHast`), and the attachment routes set
 * their own.
 */
export const createSecurityHeaders = (): MiddlewareHandler => async (c, next) => {
  await next();
  // Set on `c.res.headers` after the handler has produced its response —
  // the streaming attachment routes return a `new Response(...)` of their
  // own, which replaces anything staged with `c.header()` beforehand.
  c.res.headers.set('X-Content-Type-Options', 'nosniff');
};
