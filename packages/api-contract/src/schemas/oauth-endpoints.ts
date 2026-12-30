import { z } from '@hono/zod-openapi';

import { ISSUABLE_SCOPES } from './oauth';

/**
 * RFC-0010 Phase 3 — OAuth 2.0 authorization-server endpoint wire schemas
 * (`/oauth/authorize`, `/oauth/token`, `/oauth/revoke`,
 * `/.well-known/oauth-authorization-server`).
 *
 * These are intentionally separate from `schemas/oauth.ts`, which owns the
 * scope **catalog** (a single-responsibility module shared by API / web /
 * consent screen). The endpoint request/response shapes here follow the
 * relevant RFCs (6749 / 7009 / 8414) verbatim — in particular the error
 * envelope is RFC 6749 §5.2's `{ error, error_description? }`, NOT Crowi's
 * usual `{ error: { code, message } }`, so CLIs / SDKs can parse it with a
 * standard OAuth client.
 */

/**
 * The public client Crowi registers for local MCP tools (Claude Code, Codex,
 * ...). Its tokens are only accepted by the MCP endpoint.
 */
export const CROWI_MCP_CLIENT_ID = 'crowi-mcp';

/**
 * The client ID a user types into Muse. Muse asks for one and refuses its own
 * metadata document URL, so Crowi names it. Allowed with the host `muse.ai`.
 */
export const MUSE_CLIENT_ID = 'crowi-muse';
export const MUSE_CLIENT_HOST = 'muse.ai';

/**
 * RFC 6749 §5.2 OAuth error codes the token / authorize endpoints emit, plus
 * the RFC 8628 §3.5 device-grant polling codes (`authorization_pending`,
 * `slow_down`, `expired_token`; `access_denied` is shared with §5.2). Kept as
 * a const tuple so the same values drive both the Zod enum and any exhaustive
 * handler-side switch.
 */
export const OAUTH_ERROR_CODES = [
  'invalid_request',
  'invalid_client',
  'invalid_grant',
  'unauthorized_client',
  'unsupported_grant_type',
  'invalid_scope',
  'access_denied',
  // RFC 8628 §3.5 — device authorization grant polling errors (all 400).
  'authorization_pending',
  'slow_down',
  'expired_token',
  // RFC 8707 §2 — the requested `resource` is invalid, unknown or unsupported.
  'invalid_target',
  // RFC 6749 §4.1.2.1 — the client metadata document could not be fetched right now (503).
  'temporarily_unavailable',
] as const;
export type OAuthErrorCode = (typeof OAUTH_ERROR_CODES)[number];

/**
 * RFC 6749 §5.2 error envelope. `error` is the machine code; the optional
 * `error_description` is a human-readable hint. HTTP status is 401 for
 * `invalid_client`, 400 for the rest (set per-response by the handler).
 */
export const OAuthErrorSchema = z.object({
  error: z.enum(OAUTH_ERROR_CODES),
  error_description: z.string().optional(),
});
export type OAuthError = z.infer<typeof OAuthErrorSchema>;

/**
 * `POST /oauth/authorize/context` request body: the authorization request the
 * consent screen read from its URL. The server validates it once and keeps the
 * result; approval and denial then only name that stored context. PKCE is
 * mandatory: `code_challenge` is required and `code_challenge_method` must be
 * `S256` (RFC-0010 §Security). `scope` is a space-delimited list (RFC 6749
 * §3.3). `state` is echoed back untouched onto the redirect URI.
 */
export const AuthorizeContextRequestSchema = z.object({
  client_id: z.string().min(1),
  redirect_uri: z.string().min(1),
  /** Optional so an external client can ask for everything it is permitted; seeded clients must name theirs (the handler rejects). */
  scope: z.string().optional(),
  code_challenge: z.string().min(1),
  code_challenge_method: z.literal('S256'),
  state: z.string().optional(),
  /** RFC 8707 resource indicator. Validated against the issuer's MCP resource by the handler. */
  resource: z.string().optional(),
});
export type AuthorizeContextRequest = z.infer<typeof AuthorizeContextRequestSchema>;

/** A consent choice offered for an external client. */
const ScopeChoiceSchema = z.enum(['read', 'read_write']);

/**
 * `POST /oauth/authorize/context` response: everything the consent screen shows,
 * as the server verified it. `context` is the handle's plaintext and is returned
 * only here.
 */
export const AuthorizeContextResponseSchema = z.object({
  context: z.string(),
  expiresAt: z.string(),
  client: z.object({
    clientId: z.string(),
    name: z.string(),
    metadataHost: z.string().nullable(),
    external: z.boolean(),
    trusted: z.boolean(),
  }),
  /** Origin of an http(s) redirect, otherwise `<scheme>:`. */
  redirectTarget: z.string(),
  resource: z.string().nullable(),
  account: z.object({ name: z.string(), username: z.string() }),
  scopes: z.array(z.string()),
  /** Clients whose tokens only work for MCP (external clients and `crowi-mcp`). */
  scopeChoice: z
    .object({
      options: z.array(ScopeChoiceSchema),
      preselect: ScopeChoiceSchema,
    })
    .nullable(),
});
export type AuthorizeContextResponse = z.infer<typeof AuthorizeContextResponseSchema>;

/**
 * `POST /oauth/authorize` request body (sent by the consent screen after the
 * user approves). `scope` is the set chosen on the screen, not the request.
 */
export const AuthorizeRequestSchema = z.object({
  context: z.string().min(1),
  scope: z.string().optional(),
});
export type AuthorizeRequest = z.infer<typeof AuthorizeRequestSchema>;

/** `POST /oauth/authorize/deny` request body (sent when the user cancels the consent screen). */
export const AuthorizeDenyRequestSchema = z.object({
  context: z.string().min(1),
});
export type AuthorizeDenyRequest = z.infer<typeof AuthorizeDenyRequestSchema>;

/**
 * `POST /oauth/authorize` response. The server returns the fully-formed
 * redirect URI (callback + `?code=…&state=…`) as JSON rather than a 303 so
 * the consent screen (which calls this with `fetch`) can navigate to it via
 * `window.location.href` — a real 303 followed by `fetch` would hit
 * CORS/credential issues against the loopback callback (RFC-0010,
 * PHASE3-Q3).
 */
export const AuthorizeResponseSchema = z.object({
  redirectUri: z.string(),
});
export type AuthorizeResponse = z.infer<typeof AuthorizeResponseSchema>;

/**
 * `POST /oauth/token` request. The grant_type discriminates the body:
 *
 *  - `authorization_code`: `code` + PKCE `code_verifier` + the same
 *    `redirect_uri` used at authorize time + `client_id`.
 *  - `refresh_token`: the opaque `refresh_token` + `client_id`, optionally
 *    a narrower `scope` to down-scope the rotated token.
 *
 * Accepted as `application/x-www-form-urlencoded` (RFC 6749) **or** JSON.
 * The schema models the JSON/object shape; the handler normalises form
 * bodies into the same shape before validating.
 *
 * `resource` (RFC 8707) is deliberately not declared here: the handler reads
 * it from the raw body so a repeated form value or a JSON array stays
 * distinguishable and is rejected as `invalid_target`.
 */
export const TokenRequestSchema = z.discriminatedUnion('grant_type', [
  z.object({
    grant_type: z.literal('authorization_code'),
    code: z.string().min(1),
    code_verifier: z.string().min(1),
    redirect_uri: z.string().min(1),
    client_id: z.string().min(1),
  }),
  z.object({
    grant_type: z.literal('refresh_token'),
    refresh_token: z.string().min(1),
    client_id: z.string().min(1),
    scope: z.string().optional(),
  }),
  // RFC 8628 §3.4 — device authorization grant. The client polls with the
  // opaque `device_code` returned by `/oauth/device/authorize`.
  z.object({
    grant_type: z.literal('urn:ietf:params:oauth:grant-type:device_code'),
    device_code: z.string().min(1),
    client_id: z.string().min(1),
  }),
]);
export type TokenRequest = z.infer<typeof TokenRequestSchema>;

/** RFC 8628 §3.4 device-code grant_type URN (shared by schema + handler). */
export const DEVICE_CODE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';

/**
 * `POST /oauth/token` success response (RFC 6749 §5.1). `access_token` is a
 * short-lived scope-bearing JWT; `refresh_token` is the rotated opaque
 * secret (external clients only when their metadata allows it); `scope` is the space-delimited granted set.
 */
export const TokenResponseSchema = z.object({
  access_token: z.string(),
  token_type: z.literal('Bearer'),
  expires_in: z.number(),
  /** Absent when the client is not allowed the `refresh_token` grant. */
  refresh_token: z.string().optional(),
  scope: z.string(),
});
export type TokenResponse = z.infer<typeof TokenResponseSchema>;

/**
 * `POST /oauth/revoke` request (RFC 7009). `token` is the secret to revoke
 * (a `crowi_rt_…` refresh token or a `crowi_pat_…` PAT). `token_type_hint`
 * is advisory and ignored — the prefix already identifies the type.
 */
export const RevokeRequestSchema = z.object({
  token: z.string().min(1),
  token_type_hint: z.string().optional(),
});
export type RevokeRequest = z.infer<typeof RevokeRequestSchema>;

/** `POST /oauth/revoke` always returns 200 with an empty object (RFC 7009). */
export const RevokeResponseSchema = z.object({});
export type RevokeResponse = z.infer<typeof RevokeResponseSchema>;

/**
 * `POST /oauth/device/authorize` request (RFC 8628 §3.1). A headless client
 * (no browser) starts the device flow with its `client_id` and the
 * space-delimited `scope` it wants. Public endpoint — no PKCE, no
 * redirect_uri (the user verifies out-of-band at `verification_uri`).
 */
export const DeviceAuthorizeRequestSchema = z.object({
  client_id: z.string().min(1),
  scope: z.string().min(1),
  /** Declared only so the handler can reject it with `invalid_target`; device grants are never resource-bound. */
  resource: z.string().optional(),
});
export type DeviceAuthorizeRequest = z.infer<typeof DeviceAuthorizeRequestSchema>;

/**
 * `POST /oauth/device/authorize` response (RFC 8628 §3.2). `device_code` is
 * the opaque secret the client polls with; `user_code` is the human-typed
 * handle; `verification_uri(_complete)` is where the user approves; `interval`
 * is the minimum poll spacing in seconds; `expires_in` is the code lifetime.
 */
export const DeviceAuthorizeResponseSchema = z.object({
  device_code: z.string(),
  user_code: z.string(),
  verification_uri: z.string(),
  verification_uri_complete: z.string(),
  expires_in: z.number(),
  interval: z.number(),
});
export type DeviceAuthorizeResponse = z.infer<typeof DeviceAuthorizeResponseSchema>;

/**
 * `POST /oauth/device/verify` request — the web consent screen approves or
 * denies a `user_code`. `user_code` is normalised (case / dash insensitive)
 * server-side before lookup.
 */
export const DeviceVerifyRequestSchema = z.object({
  user_code: z.string().min(1),
  action: z.enum(['approve', 'deny']),
});
export type DeviceVerifyRequest = z.infer<typeof DeviceVerifyRequestSchema>;

/** `POST /oauth/device/verify` response — the resulting device-code status. */
export const DeviceVerifyResponseSchema = z.object({
  status: z.enum(['approved', 'denied']),
});
export type DeviceVerifyResponse = z.infer<typeof DeviceVerifyResponseSchema>;

/**
 * `GET /oauth/device` lookup response (PHASE4-Q9 option A). The web consent
 * screen reads this *before* approving to show the requesting client + the
 * scopes it asked for — the same transparency the authorize-code consent
 * screen gives. Carries only non-secret metadata.
 */
export const DeviceInfoResponseSchema = z.object({
  client_id: z.string(),
  scopes: z.array(z.string()),
});
export type DeviceInfoResponse = z.infer<typeof DeviceInfoResponseSchema>;

/**
 * Grant types the server advertises in discovery — `authorization_code` +
 * `refresh_token` (Phase 3) and the device-code grant URN (Phase 4, RFC 8628).
 */
export const GRANT_TYPES_SUPPORTED = ['authorization_code', 'refresh_token', DEVICE_CODE_GRANT_TYPE] as const;

/**
 * `GET /.well-known/oauth-authorization-server` response (RFC 8414). Lets
 * CLIs / SDKs auto-discover endpoints. `authorization_endpoint` is the
 * **web** consent screen origin; `token_endpoint` / `revocation_endpoint`
 * are the `/api/oauth/*` API (the two live on different base URLs —
 * RFC-0010, PHASE3-Q6). `device_authorization_endpoint` is optional so
 * Phase 4 can add it without a schema break.
 */
export const DiscoveryResponseSchema = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  revocation_endpoint: z.string(),
  device_authorization_endpoint: z.string().optional(),
  scopes_supported: z.array(z.string()),
  response_types_supported: z.array(z.string()),
  grant_types_supported: z.array(z.string()),
  code_challenge_methods_supported: z.array(z.string()),
  token_endpoint_auth_methods_supported: z.array(z.string()),
  authorization_response_iss_parameter_supported: z.boolean().optional(),
  /** Present (true) only while external clients are enabled and the MCP resource exists. */
  client_id_metadata_document_supported: z.boolean().optional(),
});
export type DiscoveryResponse = z.infer<typeof DiscoveryResponseSchema>;

/** OAuth 2.0 protected resource metadata (RFC 9728) of the MCP endpoint. */
export const ProtectedResourceMetadataSchema = z.object({
  resource: z.string(),
  authorization_servers: z.array(z.string()),
  scopes_supported: z.array(z.string()),
  bearer_methods_supported: z.array(z.string()),
  resource_name: z.string(),
});
export type ProtectedResourceMetadata = z.infer<typeof ProtectedResourceMetadataSchema>;

/** Scopes advertised in discovery — issuable catalog (admin:* excluded). */
export const DISCOVERY_SCOPES_SUPPORTED: readonly string[] = ISSUABLE_SCOPES;
