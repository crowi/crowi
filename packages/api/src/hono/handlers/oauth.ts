/**
 * RFC-0010 Phase 3+4 — OAuth 2.0 authorization-server endpoints.
 *
 *   POST /oauth/authorize/context                  — JWT (web session only)
 *   POST /oauth/authorize                          — JWT (web session only)
 *   POST /oauth/authorize/deny                     — JWT (web session only)
 *   POST /oauth/token                              — public (RFC 6749 / 8628)
 *   POST /oauth/revoke                             — public (RFC 7009)
 *   GET  /.well-known/oauth-authorization-server   — public (RFC 8414)
 *   GET  /.well-known/oauth-protected-resource[/<MCP path>] — public (RFC 9728)
 *   POST /oauth/device/authorize                   — public (RFC 8628 §3.1)
 *   GET  /oauth/device                             — public (consent lookup)
 *   POST /oauth/device/verify                      — JWT (web session only)
 *
 * The `/oauth/authorize*` routes and `/oauth/device/verify` ride per-path
 * `createJwtAuth(crowi)` applies (no other handler owns `/oauth/*`, so the
 * applies are self-contained, mirroring `tokenAuth`'s `/auth/logout`
 * install). All are **web-session only** (PHASE3-Q9 / PHASE4-Q5): minting
 * an authorization code or approving a device authorization from a PAT /
 * OAuth token would let a token spawn a fresh, possibly broader token — a
 * privilege escalation — so a non-`web` `authContext` is rejected with 403.
 *
 * `/oauth/token` + `/oauth/revoke` are public. They accept
 * `application/x-www-form-urlencoded` (RFC 6749 / 7009) **and** JSON, and
 * emit the RFC 6749 §5.2 error envelope `{ error, error_description }`
 * rather than Crowi's `{ error: { code, message } }`. Because the form
 * shape would trip the zod-openapi json validator (and produce the wrong
 * envelope), their contracts declare no request body and the handler
 * parses + validates manually.
 *
 * Consent (RFC-0022 §10.4): `/oauth/authorize/context` validates the request
 * once and stores it. `/oauth/authorize` and `/deny` receive only the handle,
 * so what the user saw is what gets issued. A context is single-use and bound to
 * its user, session generation and browser (`crowi.oauthAuthorizeBinding`
 * cookie, which never authenticates); every such failure has one body.
 *
 * Resource binding (RFC 8707, RFC-0022 §15.1): an authorize / token / refresh
 * request may name `resource` = this server's MCP URL. It is normalized and
 * checked against the issuer-derived MCP resource (`util/oauth-resource.ts`,
 * built from `CLIENT_URL` only); a bound code / refresh chain carries the
 * resource forward and mints audience-bound access tokens (`aud` / `iss` /
 * `family_id`). Without `resource` every grant behaves exactly as before.
 * Device grants are never resource-bound (`invalid_target` if one is named).
 *
 * The issuer named by both metadata documents, the authorization response `iss`
 * (RFC 9207) and the bound access token must be the identical string, or a
 * client refuses the connection: all of them come from `buildIssuer`.
 *
 * Clients are read through `service/oauth-client-resolver.ts`, which applies the
 * external-client admission rules per path. A refusal looks exactly like an
 * unknown client (authorize / deny / device) or one fixed `invalid_grant`
 * (token), so a response never says why; the one exception is a client awaiting
 * approval, which the context route tells a signed-in user. External clients only ever obtain
 * MCP-bound codes and tokens, narrowed to the policy's scope cap.
 *
 * `/oauth/authorize/context` is the only route that fetches an external client's
 * metadata document (RFC-0022 §5); the others decide from the stored record.
 *
 * Token storage: authorization codes and refresh tokens are stored as
 * SHA-256 hashes only; the plaintext is returned once and never persisted
 * (same model as PATs). Access tokens are stateless scope-bearing JWTs
 * (`signOauthAccessToken`).
 */

import crypto from 'node:crypto';
import type { ForbiddenError, NotFoundError, OAuthError, ProtectedResourceMetadata, TokenResponse } from '@crowi/api-contract';
import {
  authorizeContextRoute,
  authorizeDenyRoute,
  authorizeRoute,
  DISCOVERY_SCOPES_SUPPORTED,
  deviceAuthorizeRoute,
  deviceInfoRoute,
  deviceVerifyRoute,
  discoveryRoute,
  GRANT_TYPES_SUPPORTED,
  isScope,
  protectedResourceMetadataRoute,
  revokeRoute,
  scopeSatisfies,
  TokenRequestSchema,
  tokenRoute,
} from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import Debug from 'debug';
import type { Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import type { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import { AUTH_CONTEXT_TTL_MS, type OAuthAuthorizationContextDocument } from 'src/models/oauth-authorization-context';
import type { UserDocument } from 'src/models/user';
import { readExternalOAuthPolicy, readPermittedExternalScopes } from 'src/service/external-oauth-policy';
import {
  AUTH_CONTEXT_BINDING_COOKIE,
  authorizeBindingCookieOptions,
  isBindingValue,
  planExternalScopeChoice,
  readOrIssueBindingValue,
  resolveSelectedScopes,
  scopeChoiceOptions,
  toRedirectTarget,
} from 'src/service/oauth-authorize-context';
import {
  admitOAuthClient,
  narrowToPermittedScopes,
  type OAuthClientResolution,
  resolveAdmittedOAuthClient,
  resolveOAuthClient,
  touchExternalOAuthClient,
} from 'src/service/oauth-client-resolver';
import { createJwtUtil, INITIAL_API_CREDENTIAL_VERSION, isCurrentApiCredentialVersion } from 'src/util/jwt';
import { buildAuthorizationResponseUri, isRedirectUriAllowed } from 'src/util/oauth-redirect-uri';
import { isWithinReuseGrace } from 'src/util/oauth-refresh-grace';
import {
  buildIssuer,
  buildMcpBinding,
  buildMcpResource,
  DEV_CLIENT_BASE_URL,
  type McpBinding,
  PROTECTED_RESOURCE_METADATA_PATH,
  resolveRequestedResource,
} from 'src/util/oauth-resource';
import { verifyPkceS256 } from 'src/util/pkce';
import { normalizeUserCode } from 'src/util/user-code';

import type { CrowiHonoBindings } from '../app';
import { createJwtAuth } from '../middleware/auth';
import { INTERNAL_ERROR_BODY } from './_helpers/errors';

const debug = Debug('crowi:hono:handlers:oauth');

/** Authorization codes live ~60s (RFC 6749 §4.1.2 recommends ≤10min). */
const AUTH_CODE_TTL_MS = 60 * 1000;
/** Refresh tokens live 30 days, matching the web-session refresh TTL. */
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Access token TTL (seconds), echoed in `expires_in` + the JWT lifetime. */
const ACCESS_TOKEN_TTL_SEC = Number(process.env.JWT_ACCESS_TOKEN_TTL_SECONDS) || 60 * 60;
/** Device codes live ~10min (RFC 8628 general value). */
const DEVICE_CODE_TTL_MS = 10 * 60 * 1000;
/** Default minimum poll spacing for the device grant (seconds, RFC 8628 §3.2). */
const DEVICE_POLL_INTERVAL_SEC = 5;

const FORBIDDEN_BODY: ForbiddenError = {
  error: {
    code: 'FORBIDDEN',
    message: 'Authorization codes can only be issued from a web session.',
  },
};

const DEVICE_FORBIDDEN_BODY: ForbiddenError = {
  error: {
    code: 'FORBIDDEN',
    message: 'Device authorizations can only be approved from a web session.',
  },
};

const DEVICE_NOT_FOUND_BODY: NotFoundError = {
  error: {
    code: 'NOT_FOUND',
    message: 'No pending device authorization for this code.',
  },
};

const METADATA_NOT_FOUND_BODY: NotFoundError = {
  error: {
    code: 'NOT_FOUND',
    message: 'No protected resource metadata is available.',
  },
};

const oauthError = (error: OAuthError['error'], description?: string): OAuthError => ({
  error,
  ...(description ? { error_description: description } : {}),
});

const INVALID_REFRESH_BODY = oauthError('invalid_grant', 'Refresh token is invalid, expired, or revoked');
const INVALID_GRANT_BODY = oauthError('invalid_grant', 'The authorization was revoked');
const UNKNOWN_CLIENT_BODY = oauthError('invalid_client', 'Unknown client');
const PENDING_CLIENT_BODY = oauthError('unauthorized_client', 'Client approval is pending');
const AUTH_CONTEXT_INVALID_BODY = oauthError('invalid_request', 'The authorization request is no longer valid');
const UNOFFERED_SCOPE_BODY = oauthError('invalid_scope', 'One or more requested scopes are not permitted for this client');
const UNAVAILABLE_CLIENT_BODY = oauthError('temporarily_unavailable', 'Client metadata is temporarily unavailable');
const INELIGIBLE_CLIENT_BODY = oauthError('invalid_grant', 'The client is not eligible');
const INVALID_TARGET_BODY = oauthError('invalid_target', 'The requested resource is invalid or not supported');
const RESOURCE_MISMATCH_BODY = oauthError('invalid_grant', 'The requested resource does not match the authorized resource');

/** Constructor name only: a driver/model error message may carry values. */
const errorClass = (err: unknown): string => (err instanceof Error ? err.name : typeof err);

/** An external client holds a refresh token only when its metadata document allows the grant. */
const allowsRefreshToken = (client: OAuthClientResolution): boolean => client.source === 'seeded' || client.grantTypes.includes('refresh_token');

/**
 * Read a request body as a plain record from either JSON or
 * `application/x-www-form-urlencoded` (RFC 6749 / 7009). Returns `{}` on a
 * malformed / empty body so the schema validation downstream produces the
 * domain error rather than a thrown 400.
 */
async function readBody(c: Context): Promise<Record<string, unknown>> {
  const contentType = c.req.header('content-type') ?? '';
  try {
    if (contentType.includes('application/json')) {
      return (await c.req.json()) as Record<string, unknown>;
    }
    // form-urlencoded (or anything else with a parseable body).
    const form = await c.req.parseBody();
    return form as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * The raw `resource` request value, or `undefined` when absent. Read apart
 * from `readBody` so a repeated form value (`parseBody({ all: true })` yields
 * an array) stays distinguishable from a single string and is rejected by
 * `resolveRequestedResource`; a JSON array arrives as an array too.
 */
async function readRawResource(c: Context): Promise<unknown> {
  const contentType = c.req.header('content-type') ?? '';
  try {
    if (contentType.includes('application/json')) {
      return ((await c.req.json()) as Record<string, unknown>).resource;
    }
    return (await c.req.parseBody({ all: true })).resource;
  } catch {
    return undefined;
  }
}

export const registerOAuthRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi) => {
  const OAuthAuthorizationCode = crowi.model('OAuthAuthorizationCode');
  const OAuthAuthorizationContext = crowi.model('OAuthAuthorizationContext');
  const OAuthRefreshToken = crowi.model('OAuthRefreshToken');
  const OAuthTokenFamilyRevocation = crowi.model('OAuthTokenFamilyRevocation');
  const OAuthDeviceCode = crowi.model('OAuthDeviceCode');
  const PersonalAccessToken = crowi.model('PersonalAccessToken');
  const User = crowi.model('User');
  const jwtUtil = createJwtUtil(crowi);

  // The `/oauth/authorize*` routes and `/oauth/device/verify` all require an
  // authenticated web session. The other routes are public, so we install
  // jwtAuth on each literal path only (same per-path install as `tokenAuth`'s
  // `/auth/logout`). `/oauth/device/authorize`, `/oauth/device` (lookup) and
  // `/oauth/token` (incl. the device grant) stay public.
  app.use('/oauth/authorize/context', createJwtAuth(crowi));
  app.use('/oauth/authorize', createJwtAuth(crowi));
  app.use('/oauth/authorize/deny', createJwtAuth(crowi));
  app.use('/oauth/device/verify', createJwtAuth(crowi));

  /**
   * Validate a space-delimited scope string against a resolved client (shared
   * by the authorize-code and device-code authorization endpoints). Returns the
   * granted scope list, or an `oauthError` envelope describing the failure.
   * `redirect_uri` validation is authorize-specific and intentionally not
   * handled here (the device flow has no redirect_uri).
   */
  const validateClientAndScopes = (client: OAuthClientResolution, scopeStr: string): { granted: string[] } | { error: OAuthError } => {
    const requested = scopeStr.split(/\s+/).filter((s) => s.length > 0);
    const allowed = new Set(client.allowedScopes);
    const granted = requested.filter((s) => isScope(s) && allowed.has(s));
    if (granted.length === 0 || granted.length !== requested.length) {
      return { error: oauthError('invalid_scope', 'One or more requested scopes are not permitted for this client') };
    }
    return { granted };
  };

  /**
   * Public base URL of the trusted web client — the origin of the device
   * consent page (`verification_uri`) and the fallback of `oauthIssuer`.
   *
   * Sourced from `crowi.getBaseUrl()` (i.e. the `CLIENT_URL` env, the same
   * trusted origin used for CORS and absolute email links — RFC-0010). It is
   * deliberately **not** derived from the request `Host` / `X-Forwarded-Host`
   * header: those are attacker-controllable, and a forged Host would poison
   * the discovery document and the device `verification_uri`, steering a
   * victim to an attacker origin. Falls back to the dev web origin when
   * `CLIENT_URL` is unset (a fixed localhost, never the request Host).
   */
  const clientBaseUrl = (): string => (crowi.getBaseUrl() || DEV_CLIENT_BASE_URL).replace(/\/$/, '');

  // The fallback only applies where MCP OAuth is unavailable (no usable
  // `CLIENT_URL`), where the other grants still need an issuer.
  const oauthIssuer = (): string => buildIssuer(crowi) ?? clientBaseUrl();

  const protectedResourceMetadata = async (): Promise<ProtectedResourceMetadata | null> => {
    const resource = buildMcpResource(crowi);
    if (resource === null) return null;
    return {
      resource,
      authorization_servers: [oauthIssuer()],
      scopes_supported: [...(await readPermittedExternalScopes(crowi))],
      bearer_methods_supported: ['header'],
      resource_name: 'Crowi MCP',
    };
  };

  /** Advertised only while an external client could actually be authorized. */
  const clientIdMetadataDocumentSupported = async (): Promise<boolean> => {
    try {
      return buildMcpBinding(crowi) !== null && (await readExternalOAuthPolicy(crowi)).enabled;
    } catch (err) {
      debug('discovery policy read failed: %s', errorClass(err));
      return false;
    }
  };

  /**
   * Whether a refused client is only waiting for an administrator's approval:
   * recorded as pending, and admissible once approved. Read after the fetch, so
   * a row this request just created counts.
   */
  const isAwaitingApproval = async (clientId: string): Promise<boolean> => {
    const resolved = await resolveOAuthClient(crowi, clientId);
    if (!resolved.ok || resolved.client.source !== 'cimd' || resolved.client.status !== 'pending') return false;
    return admitOAuthClient({ ...resolved.client, status: 'active' }, await readExternalOAuthPolicy(crowi), 'authorize');
  };

  /** The context a handle names, if this user, session generation and browser created it and it is still unused. */
  const findOwnContext = async (c: Context, user: UserDocument, handle: string): Promise<OAuthAuthorizationContextDocument | null> => {
    const context = await OAuthAuthorizationContext.findUsable(OAuthAuthorizationContext.hashValue(handle));
    const binding = getCookie(c, AUTH_CONTEXT_BINDING_COOKIE);
    if (!context || !isBindingValue(binding)) return null;
    if (!context.userId.equals(user._id) || context.authVersion !== (user.authVersion ?? 0)) return null;
    return context.bindingHash === OAuthAuthorizationContext.hashValue(binding) ? context : null;
  };

  /** Today's admission of a spent context's client and redirect, which may have changed since it was created. */
  const readmitContext = async (context: OAuthAuthorizationContextDocument) => {
    const admission = await resolveAdmittedOAuthClient(crowi, context.clientId, 'authorize');
    return admission.ok && isRedirectUriAllowed(admission.client, context.redirectUri) ? admission : null;
  };

  const routes = app
    .openapi(authorizeContextRoute, async (c) => {
      // Web-session only, decided before anything is fetched or recorded.
      if (c.get('authContext').kind !== 'web') {
        return c.json(FORBIDDEN_BODY, 403);
      }
      const user = c.get('user');
      const { client_id, redirect_uri, scope, code_challenge, code_challenge_method, state, resource } = c.req.valid('json');

      try {
        const admission = await resolveAdmittedOAuthClient(crowi, client_id, 'authorize', {
          kind: 'fetch',
          actor: { kind: 'user', userId: user._id },
        });
        if (!admission.ok) {
          if (admission.reason === 'unavailable') return c.json(UNAVAILABLE_CLIENT_BODY, 503);
          return c.json((await isAwaitingApproval(client_id)) ? PENDING_CLIENT_BODY : UNKNOWN_CLIENT_BODY, 400);
        }
        const { client } = admission;

        // redirect_uri must be registered (see `util/oauth-redirect-uri.ts`);
        // validate before anything else so we never bounce a code to an
        // attacker-controlled URI.
        if (!isRedirectUriAllowed(client, redirect_uri)) {
          return c.json(oauthError('invalid_request', 'redirect_uri is not registered for this client'), 400);
        }

        // PKCE is mandatory and S256-only (the schema already pins the
        // method; this guard documents the requirement defensively).
        if (code_challenge_method !== 'S256' || !code_challenge) {
          return c.json(oauthError('invalid_request', 'PKCE S256 challenge is required'), 400);
        }

        // A seeded client must request only scopes within its allowed set
        // (shared with the device-authorize endpoint); an external client's
        // request is narrowed instead and the user then chooses within it.
        let scopes: string[];
        let scopePreselect: OAuthAuthorizationContextDocument['scopePreselect'] = null;
        if (client.source === 'cimd') {
          const plan = planExternalScopeChoice(scope, narrowToPermittedScopes(admission.permittedScopes ?? [], client.allowedScopes));
          if (plan === null) {
            return c.json(oauthError('invalid_scope', 'No scope is permitted for this client'), 400);
          }
          scopes = plan.scopes;
          scopePreselect = plan.preselect;
        } else {
          const scopeCheck = validateClientAndScopes(client, scope ?? '');
          if ('error' in scopeCheck) {
            return c.json(scopeCheck.error, 400);
          }
          scopes = scopeCheck.granted;
        }

        // After client / redirect / PKCE / scope so an invalid request never
        // learns how its `resource` was judged.
        const requestedResource = resolveRequestedResource(crowi, resource);
        if (requestedResource.kind === 'invalid') {
          return c.json(INVALID_TARGET_BODY, 400);
        }
        let boundResource = requestedResource.kind === 'mcp' ? requestedResource.resource : null;
        // An external client's code is always MCP-bound, so it can never become a REST token.
        if (client.source === 'cimd') {
          boundResource ??= buildMcpResource(crowi);
          if (boundResource === null) {
            return c.json(INVALID_TARGET_BODY, 400);
          }
        }

        const { handle, handleHash } = OAuthAuthorizationContext.generateHandle();
        const binding = readOrIssueBindingValue(getCookie(c, AUTH_CONTEXT_BINDING_COOKIE));
        const expiresAt = new Date(Date.now() + AUTH_CONTEXT_TTL_MS);
        await OAuthAuthorizationContext.create({
          handleHash,
          bindingHash: OAuthAuthorizationContext.hashValue(binding.value),
          userId: user._id,
          authVersion: user.authVersion ?? 0,
          clientId: client_id,
          redirectUri: redirect_uri,
          resource: boundResource,
          scopes,
          scopePreselect,
          codeChallenge: code_challenge,
          state: state ?? null,
          expiresAt,
        });
        if (binding.issued) {
          setCookie(c, AUTH_CONTEXT_BINDING_COOKIE, binding.value, authorizeBindingCookieOptions(crowi.node_env));
        }

        const external = client.source === 'cimd';
        return c.json(
          {
            context: handle,
            expiresAt: expiresAt.toISOString(),
            client: {
              clientId: client_id,
              name: client.displayName,
              metadataHost: external ? client.metadataHost : null,
              external,
              trusted: client.trusted,
            },
            redirectTarget: toRedirectTarget(redirect_uri),
            resource: boundResource,
            account: { name: user.name, username: user.username },
            scopes,
            scopeChoice: scopePreselect === null ? null : { options: scopeChoiceOptions(scopes), preselect: scopePreselect },
          },
          200,
        );
      } catch (err) {
        debug('authorize/context failed: %s clientId=%s', errorClass(err), client_id);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(authorizeRoute, async (c) => {
      // Web-session only — a token must never mint a fresh token.
      if (c.get('authContext').kind !== 'web') {
        return c.json(FORBIDDEN_BODY, 403);
      }
      const user = c.get('user');
      const { context: handle, scope } = c.req.valid('json');

      let clientId: string | undefined;
      try {
        const context = await findOwnContext(c, user, handle);
        if (!context) {
          return c.json(AUTH_CONTEXT_INVALID_BODY, 400);
        }
        clientId = context.clientId;
        // Judged before the context is spent, so a bad choice can be corrected.
        // Only an external client's context carries a preselected choice.
        const selected = resolveSelectedScopes(context, { source: context.scopePreselect === null ? 'seeded' : 'cimd' }, scope);
        if (selected === null) {
          return c.json(UNOFFERED_SCOPE_BODY, 400);
        }
        // Spent before the client is re-checked: a refused context must not be retried.
        if (!(await OAuthAuthorizationContext.consume(context._id))) {
          return c.json(AUTH_CONTEXT_INVALID_BODY, 400);
        }
        const admission = await readmitContext(context);
        if (!admission) {
          return c.json(UNKNOWN_CLIENT_BODY, 400);
        }
        // The policy's cap may have been lowered since the context was created.
        const scopes = narrowToPermittedScopes(selected, admission.permittedScopes);
        if (admission.client.source === 'cimd' && scopes.length === 0) {
          return c.json(UNOFFERED_SCOPE_BODY, 400);
        }

        const { code, codeHash } = OAuthAuthorizationCode.generateCode();
        await OAuthAuthorizationCode.create({
          codeHash,
          clientId: context.clientId,
          userId: user._id,
          scopes,
          codeChallenge: context.codeChallenge,
          codeChallengeMethod: 'S256',
          redirectUri: context.redirectUri,
          expiresAt: new Date(Date.now() + AUTH_CODE_TTL_MS),
          apiCredentialVersion: user.apiCredentialVersion ?? INITIAL_API_CREDENTIAL_VERSION,
          ...(context.resource === null ? {} : { resource: context.resource }),
        });

        await touchExternalOAuthClient(crowi, admission.client, 'lastAuthorizedAt');

        return c.json(
          { redirectUri: buildAuthorizationResponseUri(context.redirectUri, { code, state: context.state ?? undefined, iss: oauthIssuer() }) },
          200,
        );
      } catch (err) {
        debug('authorize failed: %s clientId=%s', errorClass(err), clientId);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(authorizeDenyRoute, async (c) => {
      if (c.get('authContext').kind !== 'web') {
        return c.json(FORBIDDEN_BODY, 403);
      }
      const { context: handle } = c.req.valid('json');

      let clientId: string | undefined;
      try {
        const context = await findOwnContext(c, c.get('user'), handle);
        if (!context) {
          return c.json(AUTH_CONTEXT_INVALID_BODY, 400);
        }
        clientId = context.clientId;
        if (!(await OAuthAuthorizationContext.consume(context._id))) {
          return c.json(AUTH_CONTEXT_INVALID_BODY, 400);
        }
        // Never bounce the browser to a URI that is no longer registered (RFC 6749 §4.1.2.1).
        if (!(await readmitContext(context))) {
          return c.json(UNKNOWN_CLIENT_BODY, 400);
        }
        return c.json(
          {
            redirectUri: buildAuthorizationResponseUri(context.redirectUri, {
              error: 'access_denied',
              state: context.state ?? undefined,
              iss: oauthIssuer(),
            }),
          },
          200,
        );
      } catch (err) {
        debug('authorize/deny failed: %s clientId=%s', errorClass(err), clientId);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(tokenRoute, async (c) => {
      const raw = await readBody(c);
      const parsed = TokenRequestSchema.safeParse(raw);
      if (!parsed.success) {
        return c.json(oauthError('invalid_request', 'Malformed token request'), 400);
      }
      const body = parsed.data;
      const rawResource = await readRawResource(c);

      try {
        if (body.grant_type === 'authorization_code') {
          const requested = resolveRequestedResource(crowi, rawResource);
          if (requested.kind === 'invalid') {
            return c.json(INVALID_TARGET_BODY, 400);
          }

          // Atomic single-use consume: a second exchange of the same code
          // returns null (consumedAt already set) → invalid_grant. The family
          // is minted before issuing and stamped onto the row by `consume`
          // so a later replay of this code can revoke it.
          const codeHash = OAuthAuthorizationCode.hashCode(body.code);
          const familyId = crypto.randomUUID();
          const record = await OAuthAuthorizationCode.consume(codeHash, familyId);
          if (!record) {
            // Replay of a consumed code revokes the family it produced, but
            // only for the client the code was issued to. The response is
            // identical either way.
            const replayed = await OAuthAuthorizationCode.findConsumed(codeHash, new Date());
            if (replayed?.familyId && replayed.clientId === body.client_id) {
              await OAuthRefreshToken.revokeFamily(replayed.familyId, replayed.userId);
            }
            return c.json(oauthError('invalid_grant', 'Authorization code is invalid, expired, or already used'), 400);
          }
          if (record.clientId !== body.client_id || record.redirectUri !== body.redirect_uri) {
            return c.json(oauthError('invalid_grant', 'client_id / redirect_uri mismatch'), 400);
          }
          if (!verifyPkceS256(body.code_verifier, record.codeChallenge)) {
            return c.json(oauthError('invalid_grant', 'PKCE verification failed'), 400);
          }

          // The code is already consumed: a refusal from here on needs a new authorization.
          const admission = await resolveAdmittedOAuthClient(crowi, record.clientId, 'exchange');
          if (!admission.ok) {
            return c.json(INELIGIBLE_CLIENT_BODY, 400);
          }

          const bound = record.resource ?? null;
          const scopes = narrowToPermittedScopes(record.scopes, admission.permittedScopes);
          if (admission.client.source === 'cimd' && (bound === null || scopes.length === 0)) {
            return c.json(INELIGIBLE_CLIENT_BODY, 400);
          }
          if (requested.kind === 'mcp' && requested.resource !== bound) {
            return c.json(RESOURCE_MISMATCH_BODY, 400);
          }
          const binding = bound === null ? null : buildMcpBinding(crowi);
          if (bound !== null && (binding === null || binding.resource !== bound)) {
            return c.json(RESOURCE_MISMATCH_BODY, 400);
          }

          const user = await User.findById(record.userId);
          if (user && !isCurrentApiCredentialVersion(record.apiCredentialVersion, user)) {
            return c.json(INVALID_GRANT_BODY, 400);
          }
          if (!user || user.status !== User.STATUS_ACTIVE) {
            return c.json(oauthError('invalid_grant', 'User is no longer active'), 400);
          }

          const issueRefreshToken = allowsRefreshToken(admission.client);
          const issued = await issueTokens({
            user,
            apiCredentialVersion: record.apiCredentialVersion ?? INITIAL_API_CREDENTIAL_VERSION,
            clientId: record.clientId,
            scopes,
            familyId,
            binding,
            issueRefreshToken,
          });
          if (!issued) return c.json(INVALID_GRANT_BODY, 400);
          await touchExternalOAuthClient(crowi, admission.client, 'lastUsedAt');
          return c.json(issued, 200);
        }

        if (body.grant_type === 'refresh_token') {
          const requested = resolveRequestedResource(crowi, rawResource);
          if (requested.kind === 'invalid') {
            return c.json(INVALID_TARGET_BODY, 400);
          }
          const presentedHash = OAuthRefreshToken.hashToken(body.refresh_token);
          const active = await OAuthRefreshToken.findActiveByHash(presentedHash);

          if (!active) {
            // Reuse detection: a known-but-revoked token presented again is
            // the signature of a stolen-token replay — revoke the whole
            // rotation chain so neither the attacker nor the legitimate
            // holder can continue (RFC-0010 §Security, PHASE3-Q5).
            //
            // Exception (spec §D-2): the same signature also fires when two
            // legitimate concurrent refreshes race on the same token — the
            // loser presents the token the winner just rotated away. If
            // `revokedAt` is within the grace window, suppress the chain
            // revocation instead of firing it. The response is identical
            // either way (§D-2): the client never learns whether it landed
            // inside or outside the window, and no token — successor or
            // otherwise — is ever returned here (§D-1).
            const known = await OAuthRefreshToken.findOne({ tokenHash: presentedHash });
            if (known) {
              if (!known.familyId) {
                // Pre-family row: no family to revoke and none is invented.
                // Revoke just this row (a no-op when it is already revoked,
                // which keeps the original revokedAt).
                await OAuthRefreshToken.updateOne({ _id: known._id, userId: known.userId, revokedAt: null }, { $set: { revokedAt: new Date() } });
              } else if (known.revokedAt && isWithinReuseGrace(known.revokedAt)) {
                // §D-4: record that a revocation was suppressed, without any
                // value that could be used to look up or replay the token.
                debug('refresh reuse suppressed within grace window: clientId=%s elapsedMs=%d', known.clientId, Date.now() - known.revokedAt.getTime());
              } else {
                await OAuthRefreshToken.revokeFamily(known.familyId, known.userId);
              }
            }
            return c.json(INVALID_REFRESH_BODY, 400);
          }

          if (active.clientId !== body.client_id) {
            return c.json(oauthError('invalid_grant', 'client_id mismatch'), 400);
          }

          // Client and resource checks leave the presented row untouched, so
          // restoring the policy lets the same refresh token continue.
          const admission = await resolveAdmittedOAuthClient(crowi, active.clientId, 'refresh');
          if (!admission.ok) {
            return c.json(INELIGIBLE_CLIENT_BODY, 400);
          }
          if (!allowsRefreshToken(admission.client)) {
            return c.json(INELIGIBLE_CLIENT_BODY, 400);
          }
          const bound = active.resource ?? null;
          if (admission.client.source === 'cimd' && bound === null) {
            return c.json(INELIGIBLE_CLIENT_BODY, 400);
          }
          if (requested.kind === 'mcp' && requested.resource !== bound) {
            return c.json(RESOURCE_MISMATCH_BODY, 400);
          }
          const binding = bound === null ? null : buildMcpBinding(crowi);
          if (bound !== null && (binding === null || binding.resource !== bound)) {
            return c.json(RESOURCE_MISMATCH_BODY, 400);
          }

          // Optional down-scoping: requested scopes must be a subset of the
          // token's existing scopes (no scope escalation on refresh).
          let nextScopes = active.scopes;
          if (body.scope) {
            const requested = body.scope.split(/\s+/).filter((s) => s.length > 0);
            const existing = new Set(active.scopes);
            const ok = requested.every((s) => scopeSatisfies(s, existing));
            if (!ok || requested.length === 0) {
              return c.json(oauthError('invalid_scope', 'Requested scope exceeds the granted scope'), 400);
            }
            nextScopes = requested;
          }
          // The successor stores the narrowed set, so raising the cap again never widens this chain.
          nextScopes = narrowToPermittedScopes(nextScopes, admission.permittedScopes);
          if (admission.client.source === 'cimd' && nextScopes.length === 0) {
            return c.json(INELIGIBLE_CLIENT_BODY, 400);
          }

          const user = await User.findById(active.userId);
          // Refused before rotating: the presented row stays untouched.
          if (user && !isCurrentApiCredentialVersion(active.apiCredentialVersion, user)) {
            return c.json(INVALID_REFRESH_BODY, 400);
          }
          if (!user || user.status !== User.STATUS_ACTIVE) {
            return c.json(oauthError('invalid_grant', 'User is no longer active'), 400);
          }

          // Rotate: issue the successor, then revoke the presented token and
          // link it to the successor (`rotatedTo`) so a later replay of the
          // old token can revoke the whole chain. The successor inherits the
          // chain's ORIGIN authorization time, not this rotation's time —
          // `active.createdAt` is the fallback for a legacy row that
          // predates `authorizedAt`.
          if (!active.familyId) {
            // findActiveByHash never returns a family-less row; this narrows the type.
            return c.json(INVALID_REFRESH_BODY, 400);
          }
          const issued = await issueTokens({
            user,
            apiCredentialVersion: active.apiCredentialVersion ?? INITIAL_API_CREDENTIAL_VERSION,
            clientId: active.clientId,
            scopes: nextScopes,
            familyId: active.familyId,
            authorizedAt: active.authorizedAt ?? active.createdAt,
            binding,
            issueRefreshToken: true,
          });
          // `refresh_token` is always present here; the check narrows the type.
          if (!issued || issued.refresh_token === undefined) return c.json(INVALID_REFRESH_BODY, 400);
          const successorHash = OAuthRefreshToken.hashToken(issued.refresh_token);
          active.revokedAt = new Date();
          active.rotatedTo = successorHash;
          await active.save();
          await touchExternalOAuthClient(crowi, admission.client, 'lastUsedAt');

          return c.json(issued, 200);
        }

        if (body.grant_type === 'urn:ietf:params:oauth:grant-type:device_code') {
          // Device grants are general-API only; reject before touching the code.
          if (rawResource !== undefined) {
            return c.json(INVALID_TARGET_BODY, 400);
          }
          const hash = OAuthDeviceCode.hashDeviceCode(body.device_code);
          const record = await OAuthDeviceCode.findByDeviceCodeHash(hash);
          // findByDeviceCodeHash filters consumed + expired, so a null here
          // means the code is unknown, already consumed, or past its TTL —
          // RFC 8628 §3.5 wants `expired_token` for the timeout case, which is
          // the common one for a long-lived poll loop.
          if (!record) {
            return c.json(oauthError('expired_token', 'Device code is invalid, expired, or already used'), 400);
          }
          if (record.clientId !== body.client_id) {
            return c.json(oauthError('invalid_grant', 'client_id mismatch'), 400);
          }

          // slow_down (RFC 8628 §3.5): the client polled again sooner than the
          // advertised interval. We bump lastPolledAt on every poll so the
          // window slides forward; the first poll (lastPolledAt == null) is
          // always allowed.
          const now = Date.now();
          if (record.lastPolledAt && now - record.lastPolledAt.getTime() < record.interval * 1000) {
            await OAuthDeviceCode.touchPolled(hash);
            return c.json(oauthError('slow_down', 'Polling too frequently; slow down'), 400);
          }
          await OAuthDeviceCode.touchPolled(hash);

          if (record.status === 'denied') {
            return c.json(oauthError('access_denied', 'The user denied the device authorization'), 400);
          }
          if (record.status === 'pending') {
            return c.json(oauthError('authorization_pending', 'The user has not yet completed the authorization'), 400);
          }

          // status === 'approved' — atomically consume (single use) so two
          // concurrent polls cannot both mint tokens.
          const consumed = await OAuthDeviceCode.consume(hash);
          if (!consumed) {
            return c.json(oauthError('expired_token', 'Device code is invalid, expired, or already used'), 400);
          }

          if (!(await resolveAdmittedOAuthClient(crowi, consumed.clientId, 'device')).ok) {
            return c.json(INELIGIBLE_CLIENT_BODY, 400);
          }

          const user = await User.findById(consumed.userId);
          if (user && !isCurrentApiCredentialVersion(consumed.apiCredentialVersion, user)) {
            return c.json(INVALID_GRANT_BODY, 400);
          }
          if (!user || user.status !== User.STATUS_ACTIVE) {
            return c.json(oauthError('invalid_grant', 'User is no longer active'), 400);
          }

          const issued = await issueTokens({
            user,
            apiCredentialVersion: consumed.apiCredentialVersion ?? INITIAL_API_CREDENTIAL_VERSION,
            clientId: consumed.clientId,
            scopes: consumed.grantedScopes,
            familyId: crypto.randomUUID(),
            binding: null,
            issueRefreshToken: true,
          });
          if (!issued) return c.json(INVALID_GRANT_BODY, 400);
          return c.json(issued, 200);
        }

        // discriminatedUnion already constrains grant_type; this is
        // unreachable but keeps the contract explicit for SDKs.
        return c.json(oauthError('unsupported_grant_type', 'Unsupported grant_type'), 400);
      } catch (err) {
        debug('token failed: %s', errorClass(err));
        return c.json(oauthError('invalid_request', 'Internal error processing token request'), 400);
      }
    })
    .openapi(revokeRoute, async (c) => {
      const raw = await readBody(c);
      const token = typeof raw.token === 'string' ? raw.token : null;
      // RFC 7009: always 200, even for a missing / unknown token, so the
      // endpoint never reveals which tokens exist.
      if (!token) {
        return c.json({}, 200);
      }

      try {
        if (token.startsWith(OAuthRefreshToken.TOKEN_PREFIX)) {
          // Revoke the whole sign-in family the presented token belongs to.
          // Unknown and pre-family tokens are a no-op (still 200).
          const known = await OAuthRefreshToken.findOne({ tokenHash: OAuthRefreshToken.hashToken(token) });
          if (known?.familyId) {
            await OAuthRefreshToken.revokeFamily(known.familyId, known.userId);
          }
        } else if (token.startsWith(PersonalAccessToken.TOKEN_PREFIX)) {
          const hash = PersonalAccessToken.hashToken(token);
          await PersonalAccessToken.updateOne({ tokenHash: hash, revokedAt: null }, { revokedAt: new Date() });
        }
        // An access-token (JWT) or unknown shape is a no-op — access tokens
        // are stateless and short-lived (RFC-0010 OQ-A); still 200.
        return c.json({}, 200);
      } catch (err) {
        debug('revoke failed (still 200 per RFC 7009): %s', errorClass(err));
        return c.json({}, 200);
      }
    })
    .openapi(discoveryRoute, async (c) => {
      // Every URL derives from the trusted CLIENT_URL origin, never the
      // request Host. authorization_endpoint / device consent are *web*
      // pages on CLIENT_URL; token / revocation / device-authorize are the
      // /api API (reverse-proxied to the same origin in the default
      // deployment — RFC-0010, PHASE3-Q6).
      const issuer = oauthIssuer();
      const apiBase = `${issuer}/api`;
      const metadataDocumentSupported = await clientIdMetadataDocumentSupported();
      return c.json(
        {
          issuer,
          authorization_endpoint: `${issuer}/oauth/authorize`,
          token_endpoint: `${apiBase}/oauth/token`,
          revocation_endpoint: `${apiBase}/oauth/revoke`,
          device_authorization_endpoint: `${apiBase}/oauth/device/authorize`,
          scopes_supported: [...DISCOVERY_SCOPES_SUPPORTED],
          response_types_supported: ['code'],
          grant_types_supported: [...GRANT_TYPES_SUPPORTED],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
          authorization_response_iss_parameter_supported: true,
          ...(metadataDocumentSupported ? { client_id_metadata_document_supported: true } : {}),
        },
        200,
      );
    })
    .openapi(protectedResourceMetadataRoute, async (c) => {
      const metadata = await protectedResourceMetadata();
      return metadata ? c.json(metadata, 200) : c.json(METADATA_NOT_FOUND_BODY, 404);
    })
    .openapi(deviceAuthorizeRoute, async (c) => {
      // Public (RFC 8628 §3.1) — a headless client starts the device flow.
      const { client_id, scope, resource } = c.req.valid('json');
      try {
        if (resource !== undefined) {
          return c.json(INVALID_TARGET_BODY, 400);
        }
        const admission = await resolveAdmittedOAuthClient(crowi, client_id, 'device');
        if (!admission.ok) {
          return c.json(UNKNOWN_CLIENT_BODY, 400);
        }
        const scopeCheck = validateClientAndScopes(admission.client, scope);
        if ('error' in scopeCheck) {
          return c.json(scopeCheck.error, 400);
        }

        const { doc, deviceCode } = await OAuthDeviceCode.createPending({
          clientId: client_id,
          requestedScopes: scopeCheck.granted,
          expiresAt: new Date(Date.now() + DEVICE_CODE_TTL_MS),
          interval: DEVICE_POLL_INTERVAL_SEC,
        });

        // verification_uri is the *web* device-consent page on the trusted
        // CLIENT_URL origin (never the request Host — a forged Host would
        // otherwise send the user to an attacker's site).
        const verificationUri = `${clientBaseUrl()}/oauth/device`;
        const verificationUriComplete = `${verificationUri}?user_code=${encodeURIComponent(doc.userCode)}`;

        return c.json(
          {
            device_code: deviceCode,
            user_code: doc.userCode,
            verification_uri: verificationUri,
            verification_uri_complete: verificationUriComplete,
            expires_in: Math.floor(DEVICE_CODE_TTL_MS / 1000),
            interval: DEVICE_POLL_INTERVAL_SEC,
          },
          200,
        );
      } catch (err) {
        debug('device/authorize failed:', err);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(deviceInfoRoute, async (c) => {
      // Public, lightweight lookup (PHASE4-Q9 option A): the consent screen
      // reads the requesting client + requested scopes before approving. Only
      // a *pending* row is surfaced — already-handled / expired / unknown
      // codes return 404 (no secret is ever returned).
      const { user_code } = c.req.valid('query');
      const record = await OAuthDeviceCode.findByUserCode(normalizeUserCode(user_code));
      if (!record || record.status !== 'pending') {
        return c.json(DEVICE_NOT_FOUND_BODY, 404);
      }
      return c.json({ client_id: record.clientId, scopes: record.requestedScopes }, 200);
    })
    .openapi(deviceVerifyRoute, async (c) => {
      // Web-session only — a token must never approve its own (or a broader)
      // device authorization (privilege escalation), mirroring /oauth/authorize.
      if (c.get('authContext').kind !== 'web') {
        return c.json(DEVICE_FORBIDDEN_BODY, 403);
      }
      const user = c.get('user');
      const { user_code, action } = c.req.valid('json');

      try {
        const record = await OAuthDeviceCode.findByUserCode(normalizeUserCode(user_code));
        if (!record || record.status !== 'pending') {
          return c.json(DEVICE_NOT_FOUND_BODY, 404);
        }

        if (action === 'approve') {
          // v1 consent is all-or-nothing (PHASE4-Q3): the requested scopes
          // become the granted set, matching the authorize-code consent.
          record.status = 'approved';
          record.userId = user._id;
          record.grantedScopes = record.requestedScopes;
          record.apiCredentialVersion = user.apiCredentialVersion ?? INITIAL_API_CREDENTIAL_VERSION;
        } else {
          record.status = 'denied';
        }
        await record.save();

        return c.json({ status: record.status === 'approved' ? ('approved' as const) : ('denied' as const) }, 200);
      } catch (err) {
        debug('device/verify failed:', err);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    });

  // RFC 9728 path-suffixed location of the same document. A plain route because
  // the suffix follows the MCP URL. Hono's `/*` also matches the bare and
  // trailing-slash paths, so it is registered after the contract route.
  app.get(`${PROTECTED_RESOURCE_METADATA_PATH}/*`, async (c) => {
    const metadata = await protectedResourceMetadata();
    const suffix = c.req.path.slice(PROTECTED_RESOURCE_METADATA_PATH.length);
    if (!metadata || suffix !== new URL(metadata.resource).pathname) {
      return c.json(METADATA_NOT_FOUND_BODY, 404);
    }
    return c.json(metadata, 200);
  });

  return routes;

  /**
   * Mint a fresh access (JWT) + refresh (DB-backed) pair for a grant; without
   * `issueRefreshToken`, the access token alone and no row.
   *
   * `familyId` is the sign-in family: authorization-code / device-code grants
   * pass a new UUID, a refresh grant passes the predecessor's value.
   * `authorizedAt` is the family's origin authorization time: first grants
   * default to "now", a refresh grant passes `active.authorizedAt ??
   * active.createdAt` so every successor reports the SAME authorization time.
   * `binding` (MCP resource grants only) makes the access token
   * audience-bound and stamps the resource onto the refresh row.
   *
   * Returns null when the family was revoked while this request was in
   * flight: the freshly inserted row is revoked and no token is returned.
   */
  async function issueTokens(params: {
    user: { _id: Types.ObjectId; email: string };
    /** The version the grant was checked against (not the user's current one). */
    apiCredentialVersion: number;
    clientId: string;
    scopes: string[];
    familyId: string;
    authorizedAt?: Date;
    binding: McpBinding | null;
    issueRefreshToken: boolean;
  }): Promise<TokenResponse | null> {
    const { user, apiCredentialVersion, clientId, scopes, familyId, authorizedAt = new Date(), binding, issueRefreshToken } = params;
    const accessToken = jwtUtil.signOauthAccessToken({
      user,
      scopes,
      clientId,
      apiCredentialVersion,
      expiresInSec: ACCESS_TOKEN_TTL_SEC,
      ...(binding ? { binding: { issuer: binding.issuer, audience: binding.resource, familyId } } : {}),
    });
    const response: TokenResponse = {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SEC,
      scope: scopes.join(' '),
    };
    if (!issueRefreshToken) {
      return (await OAuthTokenFamilyRevocation.isRevoked(familyId, user._id)) ? null : response;
    }
    const { token: refreshToken, tokenHash } = OAuthRefreshToken.generateToken();
    const row = await OAuthRefreshToken.create({
      tokenHash,
      clientId,
      userId: user._id,
      scopes,
      expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
      authorizedAt,
      familyId,
      apiCredentialVersion,
      ...(binding ? { resource: binding.resource } : {}),
    });
    // A revoke that saved its record before this insert is invisible to the
    // bulk update, so re-check after the insert.
    if (await OAuthTokenFamilyRevocation.isRevoked(familyId, user._id)) {
      await OAuthRefreshToken.updateOne({ _id: row._id, userId: user._id, revokedAt: null }, { $set: { revokedAt: new Date() } });
      return null;
    }
    return { ...response, refresh_token: refreshToken };
  }
};
