/**
 * Public account-activation (email confirmation) handler.
 *
 *   GET  /auth/activate?token= — validate token for the page preflight
 *   POST /auth/activate        — confirm email, activate, sign in
 *
 * The signed activation token (purpose `'activate'`, minted during
 * self-registration) is the credential, so both routes are public.
 */
import { activationRoutes } from '@crowi/api-contract';
import Debug from 'debug';

import { resolveInteractiveSessionOutcome, signInSetupFlag } from 'src/auth/sign-in-policy';
import type Crowi from 'src/crowi';
import { canIssueTwoFactorChallenge, completeInteractiveAuth } from 'src/service/interactive-auth';
import { createMailTokenUtil } from 'src/util/mail-token';
import { isReservedAccountEmail } from 'src/util/reserved-account-email';

import type { CrowiRouteApp } from '../app';

import { INTERNAL_ERROR_BODY, USER_NO_LONGER_EXISTS_BODY } from './_helpers/errors';
import { pendingChallengeBody, readPreauthBinding, requestOriginOf } from './_helpers/two-factor-challenge';
import { AUTH_REQUEST_REJECTED_BODY } from './_helpers/two-factor-errors';
import { toAuthUser } from './_helpers/user-shape';

const debug = Debug('crowi:hono:handlers:activation');

const INVALID_TOKEN_BODY = {
  error: { code: 'INVALID_ACTIVATION_TOKEN' as const, message: 'Activation token is invalid or expired' as const },
};
const ALREADY_COMPLETED_BODY = {
  error: { code: 'ACTIVATION_ALREADY_COMPLETED' as const, message: 'This activation link can no longer be used' as const },
};

export const registerActivationRoutes = (app: CrowiRouteApp, crowi: Crowi) => {
  const User = crowi.model('User');
  const mailTokenUtil = createMailTokenUtil();

  return app
    .openapi(activationRoutes.validateActivationTokenRoute, async (c) => {
      const { token } = c.req.valid('query');
      const payload = mailTokenUtil.verifyMailToken(token, 'activate');
      if (!payload || isReservedAccountEmail(payload.email)) {
        return c.json(INVALID_TOKEN_BODY, 401);
      }
      try {
        const user = await User.findById(payload.userId);
        if (!user || (user.activationGeneration ?? 0) !== (payload.activationGeneration ?? 0) || isReservedAccountEmail(user.email)) {
          return c.json(INVALID_TOKEN_BODY, 401);
        }
        return c.json({ ok: true as const }, 200);
      } catch (error) {
        debug('activation token validation error:', error);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(activationRoutes.activateAccountRoute, async (c) => {
      const { token } = c.req.valid('json');
      c.header('Cache-Control', 'no-store');

      try {
        const payload = mailTokenUtil.verifyMailToken(token, 'activate');
        if (!payload || isReservedAccountEmail(payload.email)) {
          return c.json(INVALID_TOKEN_BODY, 401);
        }
        // A link minted before the claim existed reads as generation 0, which is what existing accounts carry.
        const activationGeneration = payload.activationGeneration ?? 0;

        const user = await User.findById(payload.userId);
        if (!user) {
          return c.json(USER_NO_LONGER_EXISTS_BODY, 404);
        }
        // Before the already-completed answer, the second-factor challenge or a session.
        if (isReservedAccountEmail(user.email)) return c.json(INVALID_TOKEN_BODY, 401);

        // Before the transition below, so a refused request leaves the account and the link untouched.
        const requestOrigin = requestOriginOf(c);
        if (user.status === User.STATUS_REGISTERED && !canIssueTwoFactorChallenge(crowi, user, requestOrigin)) {
          return c.json(AUTH_REQUEST_REJECTED_BODY, 403);
        }

        // An activation link is an email-confirmation credential, not a login
        // credential: it is only good for the one REGISTERED to ACTIVE
        // transition it was minted for. The conditional update makes that
        // exactly one winner, so a second click or a concurrent request cannot
        // mint a session for an already-active account.
        const updated = await User.activateRegisteredUser({ userId: payload.userId, email: payload.email, activationGeneration }, new Date());
        if (!updated) {
          return c.json(ALREADY_COMPLETED_BODY, 409);
        }

        const outcome = await resolveInteractiveSessionOutcome(crowi, updated, ['activation']);
        if (outcome.kind === 'no-session') return c.json({ user: toAuthUser(updated), signInMethodRequired: true as const }, 200);

        const bindingValue = readPreauthBinding(c);
        const result = await completeInteractiveAuth(crowi, {
          user: updated,
          source: { kind: 'activation', amr: outcome.amr },
          challengePurpose: 'login',
          bindingSecret: bindingValue,
          requestOrigin,
        });
        if (result.kind === 'two_factor_required') {
          return c.json(pendingChallengeBody(c, crowi.node_env, bindingValue, result), 202);
        }
        if (result.kind === 'origin_rejected') return c.json(AUTH_REQUEST_REJECTED_BODY, 403);
        if (result.kind === 'unavailable') return c.json(INVALID_TOKEN_BODY, 401);
        return c.json({ ...result.tokens, user: toAuthUser(updated), ...signInSetupFlag(outcome.amr) }, 200);
      } catch (error) {
        debug('activation error:', error);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    });
};
