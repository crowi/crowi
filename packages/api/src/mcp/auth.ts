/**
 * feature-auth-cookie-fallback-scope — `/mcp`-only auth boundary: PAT Bearer
 * credentials and `oauth_access` tokens bound to the MCP resource.
 *
 * Does NOT wrap `createJwtAuth` (design decision 4 in the spec) — it calls
 * `resolveCredential` directly with `cookieEligible: false`, so a web-session
 * Bearer and the `crowi.accessToken` cookie are rejected at this single
 * boundary. An `oauth_access` is accepted only under `audience: require`
 * (issuer and canonical MCP resource from `util/oauth-resource.ts`, read per
 * request): signature, issuer, audience, client, refresh-token family and user
 * status are all checked by `resolveCredential`. When the builders cannot
 * produce an issuer / resource (e.g. production without `CLIENT_URL`), the
 * boundary falls back to PAT only. RFC-0022 §6.2/§7. It never recognises the
 * private dispatch context, so a re-entrant dispatch is not authenticated.
 *
 * Every 401 carries a Bearer `WWW-Authenticate` challenge (RFC 6750 / RFC 9728)
 * so an MCP client can discover the authorization server. A rejected credential
 * gets one fixed `invalid_token` text whatever the reason, so the response never
 * tells which clients or token families exist. 403 and 500 carry no challenge.
 *
 * A `resolveCredential` failure is mapped differently from every other
 * boundary: a `401` (credential unresolved) is wrapped in a JSON-RPC error
 * envelope, because the `@hono/mcp` transport hasn't taken over yet at this
 * point — a bare Hono 401 body would not be a valid JSON-RPC response. A
 * `403` (`UserStatusError` — suspended / registered / invited account) is
 * passed through unchanged, matching every other Crowi API boundary. An
 * infrastructure throw (`User.findById`, PAT `touchLastUsed()`, …) is not
 * caught here — it propagates to the app's `onError` (500), same posture as
 * `createJwtAuth`.
 */
import type { Scope } from '@crowi/api-contract';
import { createMiddleware } from 'hono/factory';

import type Crowi from 'src/crowi';

import { readPermittedExternalScopes } from 'src/service/external-oauth-policy';
import { buildIssuer, buildMcpResource, buildProtectedResourceMetadataUrl, type ResourceSource } from 'src/util/oauth-resource';

import {
  AUDIENCE_POLICY_FORBID,
  type CredentialPolicy,
  createAuthDeps,
  type HeaderTokenKind,
  type HonoAuthVariables,
  resolveCredential,
} from '../hono/middleware/auth';

/**
 * JSON-RPC "server error" code for the auth-required case. Mirrors
 * `mcp/attach.ts`'s own `JSONRPC_AUTH_REQUIRED` (`-32001`) — kept as a
 * separate local constant (not imported) to avoid an `mcp/auth.ts` <->
 * `mcp/attach.ts` import cycle: `attach.ts` wires this middleware onto
 * `/mcp`, so it must import from here, not the other way around.
 */
const JSONRPC_AUTH_REQUIRED = -32001;

/** A bare JSON-RPC error envelope (`id: null` — pre-dispatch, no request id). Wire-format identical to `mcp/attach.ts`'s own helper. */
const jsonRpcError = (code: number, message: string) => ({ jsonrpc: '2.0' as const, error: { code, message }, id: null });

const MCP_HEADER_TOKEN_KINDS: ReadonlySet<HeaderTokenKind> = new Set(['pat']);
const MCP_HEADER_TOKEN_KINDS_WITH_OAUTH: ReadonlySet<HeaderTokenKind> = new Set(['pat', 'oauth_access']);

/** `invalidToken` is false only when the request presented no `Authorization` header at all. */
export const buildMcpChallenge = (source: ResourceSource, { invalidToken, scopes }: { invalidToken: boolean; scopes: readonly Scope[] }): string => {
  const metadataUrl = buildProtectedResourceMetadataUrl(source);
  const params = [
    ...(metadataUrl === null ? [] : [`resource_metadata="${metadataUrl}"`]),
    `scope="${scopes.join(' ')}"`,
    ...(invalidToken ? ['error="invalid_token"', 'error_description="The access token is invalid"'] : []),
  ];
  return `Bearer ${params.join(', ')}`;
};

export const createMcpAuth = (crowi: Crowi) => {
  const deps = createAuthDeps(crowi);

  return createMiddleware<{ Variables: HonoAuthVariables }>(async (c, next) => {
    const issuer = buildIssuer(crowi);
    const audience = buildMcpResource(crowi);
    const policy: CredentialPolicy =
      issuer !== null && audience !== null
        ? { cookieEligible: false, headerTokenKinds: MCP_HEADER_TOKEN_KINDS_WITH_OAUTH, audience: { mode: 'require', issuer, audience } }
        : { cookieEligible: false, headerTokenKinds: MCP_HEADER_TOKEN_KINDS, audience: AUDIENCE_POLICY_FORBID };
    const result = await resolveCredential(c, deps, policy);
    if (!result.ok) {
      if (result.status === 401) {
        // Same presence test as `resolveCredential`; this boundary never reads the cookie.
        const invalidToken = c.req.header('authorization') !== undefined;
        return c.json(jsonRpcError(JSONRPC_AUTH_REQUIRED, 'MCP requires a valid Personal Access Token or OAuth access token.'), 401, {
          'WWW-Authenticate': buildMcpChallenge(crowi, { invalidToken, scopes: await readPermittedExternalScopes(crowi) }),
        });
      }
      // 403 (UserStatusError) — passed through unchanged, not wrapped in a
      // JSON-RPC envelope. Every non-MCP boundary does the same for a
      // suspended/registered/invited account; MCP only special-cases 401.
      return c.json(result.body, 403);
    }
    await next();
  });
};
