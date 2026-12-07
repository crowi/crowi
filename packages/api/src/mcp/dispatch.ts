/**
 * RFC-0011 — in-process dispatch helper for the MCP tools.
 *
 * Each MCP tool reuses the existing API by dispatching **in-process** to
 * the same Hono routes the HTTP server serves, so validation, scope
 * enforcement, and business logic stay single-source-of-truth. The MCP
 * layer is a thin protocol translator — see RFC-0011 §3.1.
 *
 * Two boundary facts make this safe and simple:
 *  - Routes are registered on the Hono app at **root** (`/pages`,
 *    `/search`, …). The `/api` prefix is a boundary concern stripped
 *    by `stripApiPrefix` before `honoApp.fetch` (`hono/path-rewrite.ts`,
 *    `crowi/index.ts`). So internal dispatch uses the **bare** route path
 *    (`/pages`), never `/api/pages`.
 *  - The caller is authenticated once by `createMcpAuth`; the dispatched
 *    route receives that principal through a module-private, single-use
 *    `WeakMap` keyed by the `Request` this module builds (RFC-0022 §6.4).
 *    No `Authorization` header is sent, so an MCP-audience token never
 *    reaches REST. `createJwtAuth` + `requireScope` + RBAC still run.
 *
 * Non-2xx responses are surfaced as a typed `ApiToolError(status, body)`
 * so the tool layer can map them to an MCP `isError` result that carries
 * the API error envelope's `error.code` / `error.message` (RFC-0011 §9).
 */
import type { OpenAPIHono } from '@hono/zod-openapi';
import { createMiddleware } from 'hono/factory';

import type { CrowiHonoBindings } from '../hono/app';
import type { DispatchAuth, HonoAuthVariables } from '../hono/middleware/auth';
import { REQUEST_ID_HEADER } from '../hono/middleware/request-scope';

/**
 * Thrown by `dispatch` when the in-process route returns a non-2xx
 * status. Carries the parsed JSON body (the API error envelope) so the
 * tool layer can extract `error.code` / `error.message`.
 */
export class ApiToolError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: unknown,
  ) {
    super(`MCP dispatch failed with status ${status}`);
    this.name = 'ApiToolError';
  }
}

/**
 * A query value bag. Values are coerced to strings; `undefined` entries
 * are dropped so optional contract fields (which Zod fills with defaults
 * server-side) don't serialise as the literal string `"undefined"`.
 */
export type DispatchQuery = Record<string, string | number | boolean | undefined | null>;

export interface DispatchInit {
  /** Query parameters for GET dispatches. */
  query?: DispatchQuery;
  /** JSON body for POST / PUT / DELETE dispatches. */
  json?: unknown;
  /**
   * Extra headers a tool wants to send (RFC-0020 §M-1, e.g.
   * `X-Crowi-Page-Content-Type`). `authorization` / `content-type` are
   * stripped here (case-insensitively) before the caller's own `Authorization`
   * and `content-type` are applied, so a tool can never override the
   * dispatcher's own identity or body framing — see `makeDispatch` below.
   */
  headers?: Record<string, string>;
}

/** Serialise a query bag, skipping `undefined` / `null`. */
const buildQueryString = (query: DispatchQuery): string => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
};

export type Dispatch = (method: string, path: string, init?: DispatchInit) => Promise<unknown>;

/**
 * Fetch's `Headers` treats names case-insensitively and CONCATENATES a
 * repeated name rather than overwriting it, so a tool-supplied
 * `content-type` would corrupt the dispatcher's own framing. Normalising
 * every surviving key to lowercase here (and applying `content-type`
 * afterwards, in `makeDispatch`) makes "the tool can never override it, nor
 * inject an `Authorization`" true regardless of the case a tool used.
 */
const stripAuthAndContentType = (headers: Record<string, string> | undefined): Record<string, string> => {
  if (!headers) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === 'authorization' || lower === 'content-type') continue;
    result[lower] = value;
  }
  return result;
};

/**
 * Authenticated callers awaiting their one dispatched request, keyed by the
 * `Request` object `makeDispatch` builds. Module-private: nothing a public
 * request carries can create an entry.
 */
const pending = new WeakMap<Request, DispatchAuth>();

/**
 * Installed app-wide, before any route auth. Consumes (reads and deletes) the
 * entry for this request, if any, into the private `dispatchAuth` variable
 * that `createJwtAuth` reads. It never sets `user` / `authScopes` /
 * `authContext` itself.
 */
export const createDispatchAuthMiddleware = () =>
  createMiddleware<{ Variables: HonoAuthVariables }>(async (c, next) => {
    const entry = pending.get(c.req.raw);
    if (entry) {
      pending.delete(c.req.raw);
      c.set('dispatchAuth', entry);
    }
    await next();
  });

/**
 * Build a dispatcher bound to one authenticated caller. The `honoApp` is
 * captured at attach time (the same app `buildHonoApp` builds); `auth` is
 * the principal `createMcpAuth` resolved.
 *
 * The host is irrelevant for in-process dispatch (no socket is opened),
 * but `Request` needs an absolute URL.
 *
 * RFC-0025 §9 Phase 2 — `requestId` is the outer `/mcp` dispatch's
 * own canonical `X-Request-Id` (`c.get('requestId')`, forwarded by
 * `mcp/attach.ts`). Forwarding it as the inner request's header lets the
 * inner `requestId()` accept the same value by construction (it already
 * satisfies the grammar), so the outer and inner dispatches correlate
 * under one request ID without any request-scope middleware special case.
 */
export const makeDispatch = (honoApp: OpenAPIHono<CrowiHonoBindings>, auth: DispatchAuth, requestId: string): Dispatch => {
  return async (method, path, init) => {
    const url = `http://localhost${path}${init?.query ? buildQueryString(init.query) : ''}`;

    const hasJsonBody = init?.json !== undefined;
    const request = new Request(url, {
      method,
      headers: {
        ...stripAuthAndContentType(init?.headers),
        [REQUEST_ID_HEADER]: requestId,
        ...(hasJsonBody ? { 'content-type': 'application/json' } : {}),
      },
      body: hasJsonBody ? JSON.stringify(init?.json) : undefined,
    });
    pending.set(request, auth);
    let res: Response;
    try {
      // No second argument: Hono clones the Request when given one, which would change the WeakMap key.
      res = await honoApp.request(request);
    } finally {
      pending.delete(request);
    }

    // Every Crowi API route replies JSON (success envelopes + error
    // envelopes). A non-JSON body would be an unexpected 5xx; parse
    // defensively so a malformed body still surfaces as an ApiToolError.
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = { error: { code: 'INTERNAL_ERROR', message: `Non-JSON response (status ${res.status})` } };
    }

    if (!res.ok) {
      throw new ApiToolError(res.status, body);
    }
    return body;
  };
};
