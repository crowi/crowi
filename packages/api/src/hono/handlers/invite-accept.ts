/**
 * Public invite-acceptance handler.
 *
 *   GET  /invite/accept?token= — preview (returns the invited email)
 *   POST /invite/accept        — set username/name/password, activate,
 *                                and return login tokens
 *
 * The signed invite token (purpose `'invite'`, minted in
 * `User.createUsersByInvitation`) is the credential, so both routes are
 * public. Single-use is enforced by status: a token whose user is no
 * longer STATUS_INVITED (already accepted) is rejected.
 */
import { inviteAcceptRoutes } from '@crowi/api-contract';
import Debug from 'debug';

import { resolveInteractiveSessionOutcome, signInSetupFlag } from 'src/auth/sign-in-policy';
import type Crowi from 'src/crowi';
import { canIssueTwoFactorChallenge, completeInteractiveAuth } from 'src/service/interactive-auth';
import { createMailTokenUtil } from 'src/util/mail-token';
import { mapDuplicateKeyError } from 'src/util/map-duplicate-key-error';
import { isReservedAccountEmail } from 'src/util/reserved-account-email';

import type { CrowiRouteApp } from '../app';

import { INTERNAL_ERROR_BODY } from './_helpers/errors';
import { pendingChallengeBody, readPreauthBinding, requestOriginOf } from './_helpers/two-factor-challenge';
import { AUTH_REQUEST_REJECTED_BODY } from './_helpers/two-factor-errors';
import { toAuthUser } from './_helpers/user-shape';

const debug = Debug('crowi:hono:handlers:inviteAccept');

const INVALID_TOKEN_BODY = {
  error: { code: 'INVALID_INVITE_TOKEN' as const, message: 'Invite token is invalid or expired' as const },
};
const ALREADY_ACCEPTED_BODY = {
  error: { code: 'INVITE_ALREADY_ACCEPTED' as const, message: 'This invite has already been accepted' as const },
};

export const registerInviteAcceptRoutes = (app: CrowiRouteApp, crowi: Crowi) => {
  const User = crowi.model('User');
  const mailTokenUtil = createMailTokenUtil();

  return app
    .openapi(inviteAcceptRoutes.invitePreviewRoute, async (c) => {
      const { token } = c.req.valid('query');
      const payload = mailTokenUtil.verifyMailToken(token, 'invite');
      if (!payload || isReservedAccountEmail(payload.email)) {
        return c.json(INVALID_TOKEN_BODY, 401);
      }
      const user = await User.findById(payload.userId);
      if (user && isReservedAccountEmail(user.email)) return c.json(INVALID_TOKEN_BODY, 401);
      if (!user || user.status !== User.STATUS_INVITED) {
        return c.json(ALREADY_ACCEPTED_BODY, 409);
      }
      return c.json({ email: payload.email }, 200);
    })
    .openapi(inviteAcceptRoutes.acceptInviteRoute, async (c) => {
      const { token, username, name, password, lang } = c.req.valid('json');
      c.header('Cache-Control', 'no-store');

      try {
        const payload = mailTokenUtil.verifyMailToken(token, 'invite');
        if (!payload || isReservedAccountEmail(payload.email)) {
          return c.json(INVALID_TOKEN_BODY, 401);
        }

        const user = await User.findById(payload.userId);
        if (!user) {
          return c.json({ error: { code: 'USER_NOT_FOUND' as const, message: 'Invited user no longer exists' } }, 404);
        }
        // Before the challenge, the marker or the session.
        if (isReservedAccountEmail(user.email)) return c.json(INVALID_TOKEN_BODY, 401);
        if (user.status !== User.STATUS_INVITED) {
          return c.json(ALREADY_ACCEPTED_BODY, 409);
        }

        // Username uniqueness (excluding this invited user).
        const clash = await User.findOne({ username });
        if (clash && clash._id.toString() !== user._id.toString()) {
          return c.json({ error: { code: 'USERNAME_TAKEN' as const, message: 'Username already taken' } }, 409);
        }

        // Before the transition below, so a refused request leaves the account and the link untouched.
        const requestOrigin = requestOriginOf(c);
        if (!canIssueTwoFactorChallenge(crowi, user, requestOrigin)) {
          return c.json(AUTH_REQUEST_REJECTED_BODY, 403);
        }

        user.setPassword(password);
        const activated = await User.acceptInvitedUser(
          // Mail-only invitations stay `en`; a form that knows the visitor's locale overrides it.
          { userId: user._id, username, name, passwordHash: user.password as string, lang: lang ?? user.lang },
          new Date(),
        );
        if (!activated) {
          return c.json(ALREADY_ACCEPTED_BODY, 409);
        }

        const outcome = await resolveInteractiveSessionOutcome(crowi, activated, ['invite']);
        if (outcome.kind === 'no-session') return c.json({ user: toAuthUser(activated), signInMethodRequired: true as const }, 200);

        const bindingValue = readPreauthBinding(c);
        const result = await completeInteractiveAuth(crowi, {
          user: activated,
          source: { kind: 'invite', amr: outcome.amr },
          challengePurpose: 'login',
          bindingSecret: bindingValue,
          requestOrigin,
        });
        if (result.kind === 'two_factor_required') {
          return c.json(pendingChallengeBody(c, crowi.node_env, bindingValue, result), 202);
        }
        if (result.kind === 'origin_rejected') return c.json(AUTH_REQUEST_REJECTED_BODY, 403);
        if (result.kind === 'unavailable') return c.json(INVALID_TOKEN_BODY, 401);
        return c.json({ ...result.tokens, user: toAuthUser(activated), ...signInSetupFlag(outcome.amr) }, 200);
      } catch (error) {
        // The username findOne pre-check can be raced; the unique index is the
        // final defence. Map its E11000 to the same 409 the pre-check returns.
        const duplicateCode = mapDuplicateKeyError(error);
        if (duplicateCode) {
          const message = duplicateCode === 'USERNAME_TAKEN' ? 'Username already taken' : 'That email address is already in use';
          return c.json({ error: { code: duplicateCode, message } }, 409);
        }
        debug('Invite acceptance error:', error);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    });
};
