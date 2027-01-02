/**
 * RFC-0006 Phase 6 Sub-batch C — Hono port of the Express `cors`
 * middleware. The Express bridge will be retired in Sub-batch D, after
 * which this is the only CORS layer on `/api/*` (and on every other
 * Hono-owned path, since Hono will then be the sole HTTP host).
 *
 * Allow-origin policy (mirrors `packages/api/src/crowi/express-init.ts`
 * byte-for-byte, with the same precedence order):
 *
 *   1. Requests with no `Origin` header are allowed (mobile clients,
 *      curl, server-to-server, supertest).
 *   2. `process.env.CLIENT_URL` exact match (production allow-list).
 *   3. In `NODE_ENV === 'development'`, any `localhost` / `127.0.0.1`
 *      origin (port-agnostic) is allowed — this is what lets the
 *      Next.js dev server on `:4302` talk to the api on `:4301`.
 *   4. `crowi.getBaseUrl()` exact match (covers deployments that
 *      reverse-proxy the api on its own hostname without setting
 *      `CLIENT_URL`).
 *   5. `crowi.getFederatedAuthPublicUrls()?.webUrl` exact match — the
 *      resolved, already origin-validated `AUTH_PUBLIC_WEB_URL` (falling back to
 *      `CLIENT_URL`). Lets a same-site split-origin deployment
 *      (`AUTH_PUBLIC_WEB_URL` different from `CLIENT_URL`, or
 *      `CLIENT_URL` unset) still allow the credentialed link-start POST
 *      from the web origin. This is boot-resolved from env, never
 *      derived from the request's own `Origin`/`Host`.
 *   6. Anything else is rejected (returns `undefined` from the
 *      callback → Hono omits `Access-Control-Allow-Origin`, which
 *      makes the browser fail the CORS check).
 *
 * `credentials: true` is required for the JWT refresh-token cookie
 * (`crowi.accessToken`) used by `<img src=...>` style requests. The
 * `allowMethods` / `allowHeaders` lists match the Express config so
 * the wire-format diff is zero.
 *
 * The OAuth metadata documents are the exception: they are public and read
 * without credentials, so they answer any origin with `*`.
 */
import Debug from 'debug';
import type { MiddlewareHandler } from 'hono';
import { cors } from 'hono/cors';

import type Crowi from 'src/crowi';
import { PROTECTED_RESOURCE_METADATA_PATH } from 'src/util/oauth-resource';

import { REQUEST_ID_HEADER } from './request-scope';

const debug = Debug('crowi:hono:middleware:cors');

/**
 * Return value matches the Hono `cors` `origin` callback contract:
 * `string` — echo this exact origin back as
 * `Access-Control-Allow-Origin`; `undefined` / `null` — reject (no
 * header emitted).
 */
const buildOriginResolver = (crowi: Crowi) => {
  const env = crowi.node_env;
  const clientUrl = process.env.CLIENT_URL;

  return (origin: string): string | undefined => {
    // No `Origin` header (or empty string from the helper) — non-browser
    // clients. The Express cors package would call `callback(null,
    // true)`; the Hono equivalent is to echo back whatever the helper
    // produced (treat as same-origin). Hono normalises an absent
    // header to `''` here, so we cannot distinguish "no Origin" from
    // "empty Origin" — both fall through this branch, which matches
    // the legacy behaviour.
    if (!origin) return origin;

    if (clientUrl && origin === clientUrl) {
      return origin;
    }

    if (env === 'development' && (origin.includes('localhost') || origin.includes('127.0.0.1'))) {
      return origin;
    }

    const baseUrl = crowi.getBaseUrl();
    if (baseUrl && origin === baseUrl) {
      return origin;
    }

    const federatedAuthPublicUrls = crowi.getFederatedAuthPublicUrls();
    if (federatedAuthPublicUrls && origin === federatedAuthPublicUrls.webUrl) {
      return origin;
    }

    if (env !== 'development') {
      debug('CORS rejected origin:', origin);
      return undefined;
    }

    // Dev fallback: allow anything in development so local plugin /
    // smoke-test traffic isn't blocked. Production rejected above.
    return origin;
  };
};

/** `path` is the path after `stripApiPrefix`. */
const isPublicMetadataPath = (path: string): boolean =>
  path === '/.well-known/oauth-authorization-server' || path === PROTECTED_RESOURCE_METADATA_PATH || path.startsWith(`${PROTECTED_RESOURCE_METADATA_PATH}/`);

export const createCors = (crowi: Crowi): MiddlewareHandler => {
  const resolveOrigin = buildOriginResolver(crowi);
  debug('CORS enabled, CLIENT_URL:', process.env.CLIENT_URL || '(not set)');

  // No `allowHeaders`: Hono then echoes the preflight's requested headers.
  const publicMetadataCors = cors({ origin: '*', credentials: false, allowMethods: ['GET', 'OPTIONS'] });

  const appCors = cors({
    origin: (origin) => resolveOrigin(origin),
    credentials: true,
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    // `X-Crowi-Ast-Version` (RFC-0023 §9): today only the iOS native
    // app (not CORS-constrained) sends it, but allow-listing it now
    // keeps future browser-based debug/admin callers from silently
    // failing preflight. `X-Crowi-Page-Content-Type` (RFC-0020) is the
    // POST/PUT /pages artifact write discriminator. `Idempotency-Key` is
    // what a web page move, trash or restore resends to continue an
    // operation; without it a split-origin web app cannot send one at all. `Prefer` is how a permission change
    // asks to be answered before it has finished. `MCP-Protocol-Version` is sent by a browser MCP client after initialize.
    allowHeaders: [
      'Content-Type',
      'Authorization',
      'X-Requested-With',
      'X-Crowi-Ast-Version',
      'X-Crowi-Page-Content-Type',
      'Idempotency-Key',
      'Prefer',
      'MCP-Protocol-Version',
    ],
    // RFC-0025 §9 Phase 2 — readability, not request permission: a
    // browser may READ the response header carrying the canonical request
    // ID, but this does not grant it permission to SEND the same header
    // name as a cross-origin request header (that stays governed by
    // `allowHeaders` above, unchanged).
    // `WWW-Authenticate` lets a browser MCP client read the 401 challenge.
    exposeHeaders: [REQUEST_ID_HEADER, 'WWW-Authenticate'],
  });

  return (c, next) => (isPublicMetadataPath(c.req.path) ? publicMetadataCors(c, next) : appCors(c, next));
};
