import jwt from 'jsonwebtoken';
import Crowi from 'src/crowi';
import Debug from 'debug';

import { resolveSignedTokenSecret } from './signed-token-factory';

const debug = Debug('crowi:util:jwt');

/**
 * Web session tokens (`access` / `refresh`) carry no scope claim and are
 * treated as "all scopes" by the auth middleware. OAuth access tokens
 * (RFC-0010) add a space-delimited `scope` claim (RFC 6749 §3.3) and the
 * issuing `client_id`. Modelled as a discriminated union on `type` so
 * only `oauth_access` payloads expose `scope` / `client_id` — web-session
 * callers can never accidentally read a scope off a session token.
 */
export type TokenPayload =
  | {
      userId: string;
      email: string;
      type: 'access' | 'refresh';
      /**
       * Session generation (`User.authVersion`) at issue time. The auth
       * middleware rejects the token once the user's current value moves
       * past it, which is how a password change signs every other session
       * out. Optional because tokens minted before this claim existed
       * carry none — those are treated as invalid (one-time sign-out),
       * never as "no generation to check".
       */
      av?: number;
      /** How the session was authenticated (RFC 8176 names plus Crowi's own, see `AMR_VALUES`). */
      amr?: string[];
      /** Unix seconds of the sign-in that started the session. */
      authTime?: number;
    }
  | {
      userId: string;
      email: string;
      type: 'oauth_access';
      /** space-delimited scope claim (RFC 6749 §3.3) */
      scope: string;
      client_id: string;
      /** `User.apiCredentialVersion` at issue time; absent on tokens minted before the claim existed. */
      acv?: number;
      aud?: undefined;
      family_id?: undefined;
    }
  | {
      /** MCP-bound OAuth access token: audience-restricted, carries no `email`. */
      userId: string;
      email?: undefined;
      type: 'oauth_access';
      scope: string;
      client_id: string;
      acv?: number;
      aud: string;
      iss: string;
      family_id: string;
    };

/** Audience binding minted into an OAuth access token (RFC 8707 resource). */
export interface OauthAudienceBinding {
  issuer: string;
  audience: string;
  familyId: string;
}

/** Token types a Bearer credential may carry through `verifyToken`. */
export type VerifiableTokenType = TokenPayload['type'];

/**
 * Access / refresh token lifetimes in seconds. Env-overridable; the
 * 1h default for access tokens is long enough that brief idle periods
 * don't churn the refresh endpoint and short enough that a leaked
 * token stays useful for at most an hour. The client's 401 interceptor
 * (see `packages/web/src/lib/api-client.ts`) trades the refresh token
 * for a fresh access token whenever a request lands a 401.
 */
const ACCESS_TOKEN_TTL_SEC = Number(process.env.JWT_ACCESS_TOKEN_TTL_SECONDS) || 60 * 60; // 1 hour
const REFRESH_TOKEN_TTL_SEC = Number(process.env.JWT_REFRESH_TOKEN_TTL_SECONDS) || 30 * 24 * 60 * 60; // 30 days

/**
 * Whether a web-session token's `av` claim still names the user's current
 * session generation. Shared by the auth middleware and every path that
 * trades a token for a new one, so the rule is stated exactly once:
 *
 *  - a token whose `av` is behind `user.authVersion` was minted before a
 *    password change and is dead;
 *  - a token carrying **no** `av` (minted before the claim existed) is
 *    equally dead — "no claim" must never read as "nothing to check",
 *    or the whole mechanism would be opt-out by simply omitting it.
 *
 * `?? 0` on the user side covers rows written before the field existed.
 * Only web-session (`access` / `refresh`) credentials go through here; API
 * credentials are fenced by `isCurrentApiCredentialVersion`.
 */
export function isCurrentAuthVersion(tokenAuthVersion: number | undefined, user: { authVersion?: number | null }): boolean {
  return tokenAuthVersion === (user.authVersion ?? 0);
}

/** Value a new account starts at; also what a missing field or claim reads as. */
export const INITIAL_API_CREDENTIAL_VERSION = 1;

/**
 * Whether an API credential (PAT, OAuth access / refresh token, authorization
 * or device code, signed upload URL) minted under `credentialVersion` is still
 * current. Equality, not ordering. A missing value on either side counts as 1,
 * so credentials issued before the field existed work until the first raise.
 */
export function isCurrentApiCredentialVersion(credentialVersion: number | undefined | null, user: { apiCredentialVersion?: number | null }): boolean {
  return (credentialVersion ?? INITIAL_API_CREDENTIAL_VERSION) === (user.apiCredentialVersion ?? INITIAL_API_CREDENTIAL_VERSION);
}

export function createJwtUtil(crowi: Crowi) {
  // Resolved once, at construction, from `util/signed-token-factory.ts`'s
  // single runtime resolver (env, not `crowi.getConfig()`/DB). `crowi` is
  // still accepted (rather than a narrower `Pick<...>`) because
  // `refreshAccessToken` needs `crowi.model` for the user lookup.
  const secret = resolveSignedTokenSecret();

  /**
   * Generate access and refresh tokens for a user
   */
  function generateTokens(user: any) {
    const payload = {
      userId: user._id.toString(),
      email: user.email,
      // Bind the pair to the user's session generation: bumping
      // `authVersion` (password change) invalidates every token minted
      // before it. `?? 0` covers rows written before the field existed.
      av: user.authVersion ?? 0,
    };

    const accessToken = jwt.sign({ ...payload, type: 'access' }, secret, {
      expiresIn: ACCESS_TOKEN_TTL_SEC,
      issuer: 'crowi',
    });

    const refreshToken = jwt.sign({ ...payload, type: 'refresh' }, secret, {
      expiresIn: REFRESH_TOKEN_TTL_SEC,
      issuer: 'crowi',
    });

    return {
      accessToken,
      refreshToken,
      expiresIn: ACCESS_TOKEN_TTL_SEC,
    };
  }

  /**
   * Sign a scope-bearing OAuth access token (RFC-0010). The real issuing
   * path (`POST /oauth/token`) lands in Phase 3; this helper exists so
   * Phase 1's scope-aware middleware can be exercised end-to-end in tests
   * (mint a token with a known scope, assert `requireScope` accepts /
   * rejects it). `scopes` is space-joined into the `scope` claim per
   * RFC 6749 §3.3. The web-session `generateTokens` path is untouched.
   */
  function signOauthAccessToken(params: {
    user: { _id: { toString(): string }; email: string };
    scopes: readonly string[];
    clientId: string;
    /** The version the grant was checked against, never re-read from the user here. */
    apiCredentialVersion: number;
    expiresInSec?: number;
    /** When set the token is audience-bound (`aud` / `iss` / `family_id`) and omits `email`. */
    binding?: OauthAudienceBinding;
  }): string {
    const { user, scopes, clientId, apiCredentialVersion, expiresInSec, binding } = params;
    if (binding) {
      return jwt.sign(
        {
          userId: user._id.toString(),
          type: 'oauth_access',
          scope: scopes.join(' '),
          client_id: clientId,
          acv: apiCredentialVersion,
          family_id: binding.familyId,
        },
        secret,
        {
          expiresIn: expiresInSec ?? ACCESS_TOKEN_TTL_SEC,
          issuer: binding.issuer,
          audience: binding.audience,
        },
      );
    }
    return jwt.sign(
      {
        userId: user._id.toString(),
        email: user.email,
        type: 'oauth_access',
        scope: scopes.join(' '),
        client_id: clientId,
        acv: apiCredentialVersion,
      },
      secret,
      {
        expiresIn: expiresInSec ?? ACCESS_TOKEN_TTL_SEC,
        issuer: 'crowi',
      },
    );
  }

  /**
   * Verify and decode a token. `type` may be a single accepted type or a
   * list — passing `['access', 'oauth_access']` lets the unified Bearer
   * middleware accept both web-session and OAuth access tokens in one
   * call while still rejecting refresh tokens presented as access. The
   * decoded payload is the `TokenPayload` discriminated union, so callers
   * narrow on `payload.type` to read `scope` / `client_id`.
   */
  function verifyToken<T extends VerifiableTokenType>(
    token: string,
    type: T | readonly T[],
    options?: { issuer?: string; audience?: string },
  ): (TokenPayload & { type: T }) | null {
    const accepted = Array.isArray(type) ? type : [type as T];
    try {
      const decoded = jwt.verify(token, secret, {
        issuer: options?.issuer ?? 'crowi',
        ...(options?.audience !== undefined ? { audience: options.audience } : {}),
      }) as TokenPayload;

      if (!accepted.includes(decoded.type as T)) {
        debug(`Invalid token type. Expected ${accepted.join('|')}, got ${decoded.type}`);
        return null;
      }

      return decoded as TokenPayload & { type: T };
    } catch (error) {
      debug('Token verification failed:', error);
      return null;
    }
  }

  /**
   * Extract token from Authorization header
   */
  function extractTokenFromHeader(authHeader: string | undefined): string | null {
    if (!authHeader) {
      return null;
    }

    const parts = authHeader.split(' ');
    if (parts.length !== 2 || parts[0] !== 'Bearer') {
      return null;
    }

    return parts[1];
  }

  /**
   * Generate a new access token from a refresh token
   */
  async function refreshAccessToken(refreshToken: string) {
    const payload = verifyToken(refreshToken, 'refresh');
    if (!payload) {
      return null;
    }

    const User = crowi.model('User');
    const user = await User.findById(payload.userId);

    if (!user || user.status !== User.STATUS_ACTIVE) {
      return null;
    }

    // Same session-generation gate the auth middleware applies: a refresh
    // token from a revoked session must not be tradeable for a live access
    // token, otherwise a password change would not end the session at all.
    if (!isCurrentAuthVersion(payload.av, user)) {
      return null;
    }

    return generateTokens(user);
  }

  return {
    generateTokens,
    signOauthAccessToken,
    verifyToken,
    extractTokenFromHeader,
    refreshAccessToken,
  };
}
