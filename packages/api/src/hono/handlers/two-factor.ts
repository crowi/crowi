/**
 * `POST /auth/two-factor/verify` — public. The challenge token in the body and
 * the browser-bound cookie are the credential.
 */
import { twoFactorRoutes } from '@crowi/api-contract';
import Debug from 'debug';
import { getCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';

import { resolveInteractiveSessionOutcome, signInSetupFlag } from 'src/auth/sign-in-policy';
import type Crowi from 'src/crowi';
import { buildAssuranceAmr, reissueSession, unixSeconds } from 'src/service/interactive-auth';
import { consumeBackupChallenge, consumeTotpChallenge, spendAttempt } from 'src/service/mfa-challenge';
import { isBindingValue } from 'src/service/oauth-authorize-context';
import { PREAUTH_BINDING_COOKIE } from 'src/service/preauth-binding';
import { isAllowedAuthOrigin } from 'src/util/auth-origin';
import { matchBackupCodeHash } from 'src/util/backup-code';
import { createLogger } from 'src/util/logger';
import { verifyTotp } from 'src/util/totp';

import type { CrowiRouteApp } from '../app';
import { createPreauthIpLimit } from '../middleware/preauth-ip-limit';

import { INTERNAL_ERROR_BODY } from './_helpers/errors';
import { requestOriginOf } from './_helpers/two-factor-challenge';
import { AUTH_REQUEST_REJECTED_BODY, TWO_FACTOR_INVALID_BODY } from './_helpers/two-factor-errors';
import { toAuthUser } from './_helpers/user-shape';

const debug = Debug('crowi:hono:handlers:twoFactor');

const JSON_CONTENT_TYPE = /^application\/json\s*(;.*)?$/i;

const VERIFY_PATH = '/auth/two-factor/verify';

export const registerTwoFactorRoutes = (app: CrowiRouteApp, crowi: Crowi) => {
  const User = crowi.model('User');

  // Middleware, not handler code: the route's body validator runs before the handler and would answer first.
  app.use(
    VERIFY_PATH,
    createMiddleware(async (c, next) => {
      c.header('Cache-Control', 'no-store');
      if (!isAllowedAuthOrigin(crowi, requestOriginOf(c)) || !JSON_CONTENT_TYPE.test(c.req.header('content-type') ?? '')) {
        return c.json(AUTH_REQUEST_REJECTED_BODY, 403);
      }
      await next();
    }),
  );
  app.use(VERIFY_PATH, createPreauthIpLimit(crowi));

  return app.openapi(twoFactorRoutes.twoFactorVerifyRoute, async (c) => {
    const { challengeToken, method, code } = c.req.valid('json');

    try {
      const binding = getCookie(c, PREAUTH_BINDING_COOKIE);
      if (!isBindingValue(binding)) return c.json(TWO_FACTOR_INVALID_BODY, 401);

      const now = new Date();
      const spent = await spendAttempt(crowi, { token: challengeToken, bindingSecret: binding, now });
      if (!spent.ok) return c.json(TWO_FACTOR_INVALID_BODY, 401);

      // Suspended since the challenge was issued: no session, and a staged password is not written.
      const current = await User.findById(spent.userId).select('status');
      if (current?.status !== User.STATUS_ACTIVE) return c.json(TWO_FACTOR_INVALID_BODY, 401);

      const { challenge } = spent;
      const isPasswordReset = challenge.purpose === 'password_reset';
      if (isPasswordReset && challenge.stagedPasswordHash === null) return c.json(TWO_FACTOR_INVALID_BODY, 401);
      // Decided before the method branch: both factors must carry the staged password.
      const commit = isPasswordReset ? { passwordHash: challenge.stagedPasswordHash as string, emailConfirmedAt: now } : undefined;
      const consumeInput = { userId: spent.userId, tokenHash: challenge.tokenHash, fenceVersion: challenge.fenceVersion, commit, now };

      let consumed;
      if (method === 'totp') {
        if (spent.totpSecret === null) {
          // The response is the same as a wrong code, so this line is the only sign of a lost encryption key.
          createLogger('crowi:hono:handlers:twoFactor').warn('two-factor secret is unavailable', {
            userId: String(spent.userId),
            reason: spent.totpSecretUnavailable,
          });
          return c.json(TWO_FACTOR_INVALID_BODY, 401);
        }
        const matched = await verifyTotp(spent.totpSecret, code, now);
        if (!matched) return c.json(TWO_FACTOR_INVALID_BODY, 401);
        consumed = await consumeTotpChallenge(crowi, { ...consumeInput, matchedStep: matched.matchedStep });
      } else {
        const hash = matchBackupCodeHash(spent.backupCodeHashes, code);
        if (!hash) return c.json(TWO_FACTOR_INVALID_BODY, 401);
        consumed = await consumeBackupChallenge(crowi, { ...consumeInput, backupCodeHash: hash });
      }
      if (!consumed.ok) return c.json(TWO_FACTOR_INVALID_BODY, 401);

      let firstFactorAmr = challenge.firstFactorAmr;
      if (isPasswordReset) {
        void crowi
          .getMailer()
          .sendPasswordChangedNotice(consumed.user.email, consumed.user.lang)
          .catch(() => debug('failed to send password-changed notice: userId=%s', consumed.user._id));
        // A login challenge already carries its verdict; a reset is judged on the account as the reset left it.
        const outcome = await resolveInteractiveSessionOutcome(crowi, consumed.user, firstFactorAmr);
        if (outcome.kind === 'no-session') return c.json({ user: toAuthUser(consumed.user), signInMethodRequired: true as const }, 200);
        firstFactorAmr = outcome.amr;
      }
      const amr = buildAssuranceAmr(firstFactorAmr, method);
      const tokens = reissueSession(crowi, { user: consumed.user, amr, authTime: unixSeconds(now) });
      return c.json({ ...tokens, user: toAuthUser(consumed.user), ...signInSetupFlag(amr) }, 200);
    } catch (error) {
      debug('two-factor verify error:', error);
      return c.json(INTERNAL_ERROR_BODY, 500);
    }
  });
};
