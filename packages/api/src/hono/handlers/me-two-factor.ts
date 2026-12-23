/**
 * `/me/two-factor*` — the signed-in user's own two-factor settings.
 *
 * Rides the broad `/me/*` jwtAuth that `registerMeRoutes` installs, so it must
 * register after it.
 *
 * **Web session via the `Authorization` header only**: a PAT, an OAuth token or
 * the cookie fallback gets 403 `FORBIDDEN`. Every state change also requires an
 * allowed `Origin`, checked before anything is written.
 */
import {
  acknowledgeBackupCodesRoute,
  confirmTwoFactorSetupRoute,
  disableTwoFactorRoute,
  getTwoFactorStatusRoute,
  regenerateBackupCodesRoute,
  startTwoFactorSetupRoute,
  type AuthenticationRequiredError,
  type TwoFactorFactorRequest,
  type TwoFactorSelfServiceError,
} from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import Debug from 'debug';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';

import type Crowi from 'src/crowi';
import type { UserDocument } from 'src/models/user';
import { isTotpEnabled } from 'src/models/user-authentication-state';
import { reissueSession, unixSeconds } from 'src/service/interactive-auth';
import { beginTotpEnrollment, confirmTotpEnrollment, disableTotp, replaceBackupCodes } from 'src/service/mfa-enrollment';
import {
  acknowledgeBackupCodes,
  loadSelfServiceUser,
  readTwoFactorStatus,
  resolveInstanceDisplayName,
  verifySelfServiceFactor,
} from 'src/service/two-factor-self-service';
import { isAllowedAuthOrigin } from 'src/util/auth-origin';
import { buildOtpauthUri } from 'src/util/otpauth-uri';
import { createRateLimiter } from 'src/util/rate-limit';
import { resolveRedisKeyspaceIfEnabled } from 'src/util/redis-keyspace';

import type { CrowiHonoBindings } from '../app';
import { withRateLimit } from '../middleware/rate-limit';

import { INTERNAL_ERROR_BODY } from './_helpers/errors';
import { requestOriginOf } from './_helpers/two-factor-challenge';
import { AUTH_REQUEST_REJECTED_BODY } from './_helpers/two-factor-errors';
import { toAuthUser } from './_helpers/user-shape';

const debug = Debug('crowi:hono:handlers:meTwoFactor');

const ROOT_PATH = '/me/two-factor';
const SETUP_CONFIRM_PATH = `${ROOT_PATH}/setup/confirm`;
const REGENERATE_PATH = `${ROOT_PATH}/backup-codes/regenerate`;

const RATE_LIMIT = 10;
const RATE_WINDOW_MS = 5 * 60 * 1000;

const failure = <C extends TwoFactorSelfServiceError['error']['code']>(code: C, message: string) => ({ error: { code, message } });

const WEB_SESSION_ONLY_BODY = failure('FORBIDDEN', 'Two-factor authentication can only be managed from a web session.');
const PASSWORD_REQUIRED_BODY = failure('TWO_FACTOR_PASSWORD_REQUIRED', 'This account has no password');
const CURRENT_PASSWORD_INVALID_BODY = failure('CURRENT_PASSWORD_INVALID', 'The current password is incorrect');
const CODE_INVALID_BODY = failure('TWO_FACTOR_CODE_INVALID', 'The verification code is incorrect');
const ALREADY_ENABLED_BODY = failure('TWO_FACTOR_ALREADY_ENABLED', 'Two-factor authentication is already enabled');
const NOT_ENABLED_BODY = failure('TWO_FACTOR_NOT_ENABLED', 'Two-factor authentication is not enabled');
const ENROLLMENT_EXPIRED_BODY = failure('TWO_FACTOR_ENROLLMENT_EXPIRED', 'The enrollment has expired');
const ENCRYPTION_UNAVAILABLE_BODY = failure('TWO_FACTOR_ENCRYPTION_UNAVAILABLE', 'Two-factor secret encryption is not available');
const INVALID_GENERATED_AT_BODY = failure('VALIDATION_ERROR', 'backupCodesGeneratedAt is not a date');
const AUTHENTICATION_REQUIRED_BODY: AuthenticationRequiredError = {
  error: { code: 'AUTHENTICATION_REQUIRED', message: 'Authentication is required' },
};

const isHeaderWebSession = (c: Context<CrowiHonoBindings>): boolean => {
  const auth = c.get('authContext');
  return auth.kind === 'web' && auth.via === 'header';
};

/** Why the request may not change two-factor state, or `null` when it may. */
const refusal = (crowi: Crowi, c: Context<CrowiHonoBindings>) => {
  if (!isHeaderWebSession(c)) return WEB_SESSION_ONLY_BODY;
  if (!isAllowedAuthOrigin(crowi, requestOriginOf(c))) return AUTH_REQUEST_REJECTED_BODY;
  return null;
};

/** The assurance the caller signed in with; a session from before those claims has none. */
const sessionAssurance = (c: Context<CrowiHonoBindings>, now: Date) => {
  const auth = c.get('authContext');
  const web = auth.kind === 'web' ? auth : undefined;
  return { amr: web?.amr ?? [], authTime: web?.authTime ?? unixSeconds(now) };
};

export const registerMeTwoFactorRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi) => {
  const noStore = createMiddleware<CrowiHonoBindings>(async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  });
  // `/x/*` also matches `/x`.
  app.use(`${ROOT_PATH}/*`, noStore);

  // Ahead of the limiter, so a refused request spends none of the user's budget.
  const guard = createMiddleware<CrowiHonoBindings>(async (c, next) => {
    const refused = refusal(crowi, c);
    if (refused) return c.json(refused, 403);
    await next();
  });
  // Without a bound, a session and password holder could guess codes until one passed.
  const limit = withRateLimit({
    limiter: createRateLimiter({
      name: 'two-factor-self-service',
      limit: RATE_LIMIT,
      windowMs: RATE_WINDOW_MS,
      redisClient: crowi.redis ?? null,
      keyspace: resolveRedisKeyspaceIfEnabled(crowi),
      onRedisError: 'local',
    }),
    wireShape: 'two-factor-self-service-envelope',
    message: () => 'Too many verification attempts. Try again later.',
  });
  app.use(SETUP_CONFIRM_PATH, guard, limit);
  app.use(REGENERATE_PATH, guard, limit);
  app.on('DELETE', ROOT_PATH, guard, limit);

  /** Password, enrollment, then the second factor, which is spent when it passes. */
  const checkFactor = async (user: UserDocument, { password, method, code }: TwoFactorFactorRequest, now: Date) => {
    if (!user.isPasswordSet()) return { status: 409 as const, body: PASSWORD_REQUIRED_BODY };
    if (!user.isPasswordValid(password)) return { status: 400 as const, body: CURRENT_PASSWORD_INVALID_BODY };
    if (!isTotpEnabled(user)) return { status: 409 as const, body: NOT_ENABLED_BODY };

    const verified = await verifySelfServiceFactor(crowi, { user, method, code, now });
    if (verified.ok) return null;
    debug('factor refused: user=%s reason=%s', user._id, verified.reason);
    if (verified.reason === 'secret-unusable') return { status: 503 as const, body: ENCRYPTION_UNAVAILABLE_BODY };
    if (verified.reason === 'not-enabled') return { status: 409 as const, body: NOT_ENABLED_BODY };
    return { status: 400 as const, body: CODE_INVALID_BODY };
  };

  /**
   * The new codes with a pair under the bumped `authVersion`, or `null` when
   * something else revoked the session after this request was authenticated.
   */
  const backupCodesBody = (c: Context<CrowiHonoBindings>, updated: UserDocument, backupCodes: string[], now: Date) => {
    if (updated.authVersion !== (c.get('user').authVersion ?? 0) + 1) return null;
    const tokens = reissueSession(crowi, { user: updated, ...sessionAssurance(c, now) });
    return {
      ...tokens,
      user: toAuthUser(updated),
      backupCodes,
      backupCodesGeneratedAt: (updated.mfa?.totp?.backupCodesGeneratedAt ?? now).toISOString(),
    };
  };

  return app
    .openapi(getTwoFactorStatusRoute, async (c) => {
      if (!isHeaderWebSession(c)) return c.json(WEB_SESSION_ONLY_BODY, 403);
      try {
        const status = await readTwoFactorStatus(crowi, { userId: c.get('user')._id });
        if (!status) return c.json(AUTHENTICATION_REQUIRED_BODY, 401);
        return c.json(status, 200);
      } catch (error) {
        debug('getTwoFactorStatus failed:', error);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(startTwoFactorSetupRoute, async (c) => {
      const refused = refusal(crowi, c);
      if (refused) return c.json(refused, 403);
      const { password } = c.req.valid('json');
      try {
        const user = await loadSelfServiceUser(crowi, c.get('user')._id);
        if (!user) return c.json(AUTHENTICATION_REQUIRED_BODY, 401);
        if (!user.isPasswordSet()) return c.json(PASSWORD_REQUIRED_BODY, 409);
        if (!user.isPasswordValid(password)) return c.json(CURRENT_PASSWORD_INVALID_BODY, 400);

        const begun = await beginTotpEnrollment(crowi, { userId: user._id, now: new Date() });
        if (!begun.ok) {
          if (begun.reason === 'encryption-unavailable') return c.json(ENCRYPTION_UNAVAILABLE_BODY, 503);
          if (begun.reason === 'already-enabled') return c.json(ALREADY_ENABLED_BODY, 409);
          return c.json(AUTHENTICATION_REQUIRED_BODY, 401);
        }
        return c.json(
          {
            otpauthUri: buildOtpauthUri({ issuer: resolveInstanceDisplayName(crowi), account: user.email, secret: begun.secret }),
            manualEntrySecret: begun.secret,
            expiresAt: begun.expiresAt.toISOString(),
          },
          200,
        );
      } catch (error) {
        debug('startTwoFactorSetup failed:', error);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(confirmTwoFactorSetupRoute, async (c) => {
      const { code } = c.req.valid('json');
      try {
        const now = new Date();
        const confirmed = await confirmTotpEnrollment(crowi, { userId: c.get('user')._id, code, now });
        if (!confirmed.ok) {
          debug('confirm refused: user=%s reason=%s', c.get('user')._id, confirmed.reason);
          if (confirmed.reason === 'invalid-code') return c.json(CODE_INVALID_BODY, 400);
          if (confirmed.reason === 'already-enabled') return c.json(ALREADY_ENABLED_BODY, 409);
          if (confirmed.reason === 'secret-unusable') return c.json(ENCRYPTION_UNAVAILABLE_BODY, 503);
          return c.json(ENROLLMENT_EXPIRED_BODY, 409);
        }
        const body = backupCodesBody(c, confirmed.user, confirmed.backupCodes, now);
        return body ? c.json(body, 200) : c.json(AUTHENTICATION_REQUIRED_BODY, 401);
      } catch (error) {
        debug('confirmTwoFactorSetup failed:', error);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(acknowledgeBackupCodesRoute, async (c) => {
      const refused = refusal(crowi, c);
      if (refused) return c.json(refused, 403);
      const generatedAt = new Date(c.req.valid('json').backupCodesGeneratedAt);
      if (Number.isNaN(generatedAt.getTime())) return c.json(INVALID_GENERATED_AT_BODY, 400);
      try {
        const result = await acknowledgeBackupCodes(crowi, { userId: c.get('user')._id, generatedAt, now: new Date() });
        if (!result.ok) {
          return result.reason === 'not-enabled' ? c.json(NOT_ENABLED_BODY, 409) : c.json(AUTHENTICATION_REQUIRED_BODY, 401);
        }
        return c.json({ backupCodesConfirmed: result.confirmed }, 200);
      } catch (error) {
        debug('acknowledgeBackupCodes failed:', error);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(regenerateBackupCodesRoute, async (c) => {
      try {
        const now = new Date();
        const user = await loadSelfServiceUser(crowi, c.get('user')._id);
        if (!user) return c.json(AUTHENTICATION_REQUIRED_BODY, 401);
        const refused = await checkFactor(user, c.req.valid('json'), now);
        if (refused) return c.json(refused.body, refused.status);

        const replaced = await replaceBackupCodes(crowi, { userId: user._id, now });
        if (!replaced.ok) return c.json(NOT_ENABLED_BODY, 409);
        const body = backupCodesBody(c, replaced.user, replaced.backupCodes, now);
        return body ? c.json(body, 200) : c.json(AUTHENTICATION_REQUIRED_BODY, 401);
      } catch (error) {
        debug('regenerateBackupCodes failed:', error);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(disableTwoFactorRoute, async (c) => {
      try {
        const now = new Date();
        const user = await loadSelfServiceUser(crowi, c.get('user')._id);
        if (!user) return c.json(AUTHENTICATION_REQUIRED_BODY, 401);
        const refused = await checkFactor(user, c.req.valid('json'), now);
        if (refused) return c.json(refused.body, refused.status);

        // `changed: false` means a concurrent request already turned it off.
        const disabled = await disableTotp(crowi, { userId: user._id, now });
        if (!disabled.ok) return c.json(AUTHENTICATION_REQUIRED_BODY, 401);
        return c.json({ disabled: true as const }, 200);
      } catch (error) {
        debug('disableTwoFactor failed:', error);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    });
};
