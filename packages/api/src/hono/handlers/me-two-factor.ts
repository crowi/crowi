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
  type AuthenticationRequiredError,
  acknowledgeBackupCodesRoute,
  confirmTwoFactorSetupRoute,
  disableTwoFactorRoute,
  getTwoFactorStatusRoute,
  regenerateBackupCodesRoute,
  startTwoFactorSetupRoute,
} from '@crowi/api-contract';
import Debug from 'debug';
import type { Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';

import type Crowi from 'src/crowi';
import type { UserDocument } from 'src/models/user';
import { isTotpEnabled } from 'src/models/user-authentication-state';
import { reissueSession, unixSeconds } from 'src/service/interactive-auth';
import { beginTotpEnrollment, confirmTotpEnrollment, disableTotp, replaceBackupCodes } from 'src/service/mfa-enrollment';
import { PREAUTH_CHECK_COOKIE, PREAUTH_CHECK_VALUE, preauthCheckCookieOptions } from 'src/service/preauth-binding';
import { isTwoFactorExemptAmr, isTwoFactorRequired, isTwoFactorSetupRequired } from 'src/service/two-factor-requirement';
import { acknowledgeBackupCodes, loadSelfServiceUser, readTwoFactorStatus, resolveInstanceDisplayName } from 'src/service/two-factor-self-service';
import { isAllowedAuthOrigin } from 'src/util/auth-origin';
import { buildOtpauthUri } from 'src/util/otpauth-uri';

import type { CrowiHonoBindings, CrowiRouteApp } from '../app';
import { withRateLimit } from '../middleware/rate-limit';

import { INTERNAL_ERROR_BODY } from './_helpers/errors';
import { requestOriginOf } from './_helpers/two-factor-challenge';
import { AUTH_REQUEST_REJECTED_BODY } from './_helpers/two-factor-errors';
import {
  CODE_INVALID_BODY,
  CURRENT_PASSWORD_INVALID_BODY,
  checkSelfServiceFactor,
  ENCRYPTION_UNAVAILABLE_BODY,
  NOT_ENABLED_BODY,
  PASSWORD_REQUIRED_BODY,
  selfServiceFailure,
  selfServiceLimiter,
  TOO_MANY_ATTEMPTS_MESSAGE,
} from './_helpers/two-factor-factor';
import { toAuthUser } from './_helpers/user-shape';

const debug = Debug('crowi:hono:handlers:meTwoFactor');

const ROOT_PATH = '/me/two-factor';
const SETUP_CONFIRM_PATH = `${ROOT_PATH}/setup/confirm`;
const REGENERATE_PATH = `${ROOT_PATH}/backup-codes/regenerate`;

const WEB_SESSION_ONLY_BODY = selfServiceFailure('FORBIDDEN', 'Two-factor authentication can only be managed from a web session.');
const COOKIE_BLOCKED_BODY = selfServiceFailure('TWO_FACTOR_COOKIE_BLOCKED', 'The sign-in cookie did not come back from this browser');
const ALREADY_ENABLED_BODY = selfServiceFailure('TWO_FACTOR_ALREADY_ENABLED', 'Two-factor authentication is already enabled');
const REQUIRED_BODY = selfServiceFailure('TWO_FACTOR_REQUIRED', 'Two-step verification is required and cannot be turned off');
const ENROLLMENT_EXPIRED_BODY = selfServiceFailure('TWO_FACTOR_ENROLLMENT_EXPIRED', 'The enrollment has expired');
const INVALID_GENERATED_AT_BODY = selfServiceFailure('VALIDATION_ERROR', 'backupCodesGeneratedAt is not a date');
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

export const registerMeTwoFactorRoutes = (app: CrowiRouteApp, crowi: Crowi) => {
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
    limiter: selfServiceLimiter(crowi),
    wireShape: 'two-factor-self-service-envelope',
    message: () => TOO_MANY_ATTEMPTS_MESSAGE,
  });
  app.use(SETUP_CONFIRM_PATH, guard, limit);
  app.use(REGENERATE_PATH, guard, limit);
  app.on('DELETE', ROOT_PATH, guard, limit);

  /** What the middleware authenticated; a change made with an older value writes nothing. */
  const sessionGuard = (c: Context<CrowiHonoBindings>) => ({
    authVersion: c.get('user').authVersion ?? 0,
    mfaFenceVersion: c.get('user').mfaFenceVersion ?? 0,
  });

  /** A guarded change wrote nothing: false when the session or account is gone, true when only the second factor moved. */
  const sessionStands = async (c: Context<CrowiHonoBindings>) => {
    const User = crowi.model('User');
    const current = await User.findById(c.get('user')._id);
    return current?.status === User.STATUS_ACTIVE && (current.authVersion ?? 0) === (c.get('user').authVersion ?? 0);
  };

  /** The new codes with a pair under the bumped `authVersion`. */
  const backupCodesBody = (c: Context<CrowiHonoBindings>, updated: UserDocument, backupCodes: string[], now: Date) => ({
    ...reissueSession(crowi, { user: updated, ...sessionAssurance(c, now) }),
    user: toAuthUser(updated),
    backupCodes,
    backupCodesGeneratedAt: (updated.mfa?.totp?.backupCodesGeneratedAt ?? now).toISOString(),
  });

  const issueCheckCookie = (c: Context<CrowiHonoBindings>) =>
    setCookie(c, PREAUTH_CHECK_COOKIE, PREAUTH_CHECK_VALUE, preauthCheckCookieOptions(crowi.node_env));

  return app
    .openapi(getTwoFactorStatusRoute, async (c) => {
      if (!isHeaderWebSession(c)) return c.json(WEB_SESSION_ONLY_BODY, 403);
      try {
        const status = await readTwoFactorStatus(crowi, { userId: c.get('user')._id });
        if (!status) return c.json(AUTHENTICATION_REQUIRED_BODY, 401);
        if (!status.enabled) issueCheckCookie(c);
        const { amr } = sessionAssurance(c, new Date());
        return c.json(
          {
            ...status,
            required: isTwoFactorRequired(crowi),
            setupRequired: isTwoFactorSetupRequired(crowi, c.get('user'), isTwoFactorExemptAmr(amr)),
          },
          200,
        );
      } catch (error) {
        debug('getTwoFactorStatus failed:', error);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(startTwoFactorSetupRoute, async (c) => {
      const refused = refusal(crowi, c);
      if (refused) return c.json(refused, 403);
      if (getCookie(c, PREAUTH_CHECK_COOKIE) !== PREAUTH_CHECK_VALUE) {
        // Sent again, so that someone who has only just cleared cookies passes on a second try.
        issueCheckCookie(c);
        return c.json(COOKIE_BLOCKED_BODY, 409);
      }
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
        const confirmed = await confirmTotpEnrollment(crowi, { userId: c.get('user')._id, code, now, guard: sessionGuard(c) });
        if (!confirmed.ok) {
          debug('confirm refused: user=%s reason=%s', c.get('user')._id, confirmed.reason);
          if (confirmed.reason === 'stale') {
            return (await sessionStands(c)) ? c.json(CODE_INVALID_BODY, 400) : c.json(AUTHENTICATION_REQUIRED_BODY, 401);
          }
          if (confirmed.reason === 'invalid-code') return c.json(CODE_INVALID_BODY, 400);
          if (confirmed.reason === 'already-enabled') return c.json(ALREADY_ENABLED_BODY, 409);
          if (confirmed.reason === 'secret-unusable') return c.json(ENCRYPTION_UNAVAILABLE_BODY, 503);
          return c.json(ENROLLMENT_EXPIRED_BODY, 409);
        }
        return c.json(backupCodesBody(c, confirmed.user, confirmed.backupCodes, now), 200);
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
        const factor = await checkSelfServiceFactor(crowi, user, c.req.valid('json'), now);
        if (!factor.ok) return c.json(factor.body, factor.status);

        const guard = { ...sessionGuard(c), mfaFenceVersion: user.mfaFenceVersion ?? 0, proof: factor.proof };
        const replaced = await replaceBackupCodes(crowi, { userId: user._id, now, guard });
        if (!replaced.ok) {
          if (replaced.reason === 'not-enabled') return c.json(NOT_ENABLED_BODY, 409);
          return (await sessionStands(c)) ? c.json(CODE_INVALID_BODY, 400) : c.json(AUTHENTICATION_REQUIRED_BODY, 401);
        }
        return c.json(backupCodesBody(c, replaced.user, replaced.backupCodes, now), 200);
      } catch (error) {
        debug('regenerateBackupCodes failed:', error);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(disableTwoFactorRoute, async (c) => {
      const { replace, ...body } = c.req.valid('json');
      // Ahead of the factor check, so a refused request spends no code.
      if (isTwoFactorRequired(crowi) && replace !== true) return c.json(REQUIRED_BODY, 409);
      try {
        const now = new Date();
        const user = await loadSelfServiceUser(crowi, c.get('user')._id);
        if (!user) return c.json(AUTHENTICATION_REQUIRED_BODY, 401);
        const factor = await checkSelfServiceFactor(crowi, user, body, now);
        if (!factor.ok) return c.json(factor.body, factor.status);

        // `changed: false` means a concurrent request already turned it off.
        const guard = { ...sessionGuard(c), mfaFenceVersion: user.mfaFenceVersion ?? 0, proof: factor.proof };
        const disabled = await disableTotp(crowi, { userId: user._id, now, guard });
        if (!disabled.ok) {
          if (disabled.reason === 'user-not-found') return c.json(AUTHENTICATION_REQUIRED_BODY, 401);
          return (await sessionStands(c)) ? c.json(CODE_INVALID_BODY, 400) : c.json(AUTHENTICATION_REQUIRED_BODY, 401);
        }
        return c.json({ disabled: true as const }, 200);
      } catch (error) {
        debug('disableTwoFactor failed:', error);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    });
};
