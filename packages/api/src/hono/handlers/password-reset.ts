/**
 * Public self-service password-reset handler.
 *
 *   POST /auth/forgot-password — email a reset link (always 200)
 *   GET  /auth/reset-password?token= — validate token for the page
 *   POST /auth/reset-password  — set a new password; sign the user in
 *
 * The signed reset token (purpose `'reset'`) is the credential, so all
 * routes are public.
 */
import { passwordResetRoutes } from '@crowi/api-contract';
import Debug from 'debug';

import type Crowi from 'src/crowi';
import { mintPasswordResetUrl } from 'src/service/password-reset-link';
import { createJwtUtil } from 'src/util/jwt';
import { createMailTokenUtil } from 'src/util/mail-token';
import { isReservedAccountEmail } from 'src/util/reserved-account-email';

import type { CrowiRouteApp } from '../app';

import { INTERNAL_ERROR_BODY, USER_NO_LONGER_EXISTS_BODY } from './_helpers/errors';
import { toAuthUser } from './_helpers/user-shape';

const debug = Debug('crowi:hono:handlers:passwordReset');

const INVALID_TOKEN_BODY = {
  error: { code: 'INVALID_RESET_TOKEN' as const, message: 'Reset token is invalid or expired' as const },
};

export const registerPasswordResetRoutes = (app: CrowiRouteApp, crowi: Crowi) => {
  const User = crowi.model('User');
  const jwtUtil = createJwtUtil(crowi);
  const mailTokenUtil = createMailTokenUtil();

  return app
    .openapi(passwordResetRoutes.forgotPasswordRoute, async (c) => {
      const { email } = c.req.valid('json');
      // No account can be reached at a reserved address, so nothing is looked up or mailed.
      if (isReservedAccountEmail(email)) return c.json({ ok: true as const }, 200);

      try {
        const user = await User.findOne({ email });
        // Only active accounts can self-reset. We always return 200
        // regardless (anti-enumeration): the caller cannot tell whether
        // the email maps to an account.
        if (user && user.status === User.STATUS_ACTIVE) {
          const mailer = crowi.getMailer();
          // Bind the link to the account's current reset generation.
          // Reading it here is deliberate: this endpoint stays completely
          // non-mutating, because bumping the counter on *request* would
          // let anyone who knows an address invalidate the links its owner
          // already received (a trivial denial of service). The counter
          // only moves when a link is consumed below, or when an
          // administrator sends one.
          const { url: resetUrl } = mintPasswordResetUrl(crowi, { _id: user._id, email, passwordResetGeneration: user.passwordResetGeneration });

          // Fire-and-forget: do NOT await. Awaiting only on the
          // account-exists branch would make it slower than the
          // unknown-email branch, leaking a timing side-channel that
          // defeats the always-200 anti-enumeration response.
          void mailer
            .send({ to: email, htmlTemplate: 'passwordReset', lang: user.lang, vars: { ...mailer.brandVars(), resetUrl } })
            .catch(() => debug('failed to send password-reset email: userId=%s', user._id));
        }

        return c.json({ ok: true as const }, 200);
      } catch {
        debug('forgot-password failed');
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(passwordResetRoutes.validateResetTokenRoute, async (c) => {
      const { token } = c.req.valid('query');
      const payload = mailTokenUtil.verifyMailToken(token, 'reset');
      if (!payload) {
        return c.json(INVALID_TOKEN_BODY, 401);
      }
      // Signature validity alone is not enough to answer "can this link
      // still be used": a consumed link, or one made stale by a password
      // change, is perfectly well-signed until its TTL runs out. Checking
      // the generation here too means the reset form is not presented for a
      // link that the POST below would only reject after the user has typed
      // a new password. The POST's conditional update stays the
      // authoritative, race-safe consumption check — this is just an honest
      // precheck.
      const tokenGeneration = payload.resetGeneration;
      if (tokenGeneration === undefined) {
        return c.json(INVALID_TOKEN_BODY, 401);
      }
      const user = await User.findById(payload.userId);
      // The address binding is checked here too, for the same reason the
      // generation is: the POST would reject this link anyway, and there is
      // no point presenting the form first. See the POST for why the token's
      // own `email` claim is the binding.
      if (
        !user ||
        user.status !== User.STATUS_ACTIVE ||
        (user.passwordResetGeneration ?? 0) !== tokenGeneration ||
        payload.email !== user.email ||
        isReservedAccountEmail(payload.email)
      ) {
        return c.json(INVALID_TOKEN_BODY, 401);
      }
      return c.json({ ok: true as const }, 200);
    })
    .openapi(passwordResetRoutes.selfResetPasswordRoute, async (c) => {
      const { token, password } = c.req.valid('json');

      try {
        const payload = mailTokenUtil.verifyMailToken(token, 'reset');
        if (!payload) {
          return c.json(INVALID_TOKEN_BODY, 401);
        }

        const user = await User.findById(payload.userId);
        if (!user) {
          return c.json(USER_NO_LONGER_EXISTS_BODY, 404);
        }
        // Re-check status at consume time: the account may have been
        // suspended after the link was minted. login enforces this gate,
        // so the reset endpoint (which also signs the user in) must too.
        if (user.status !== User.STATUS_ACTIVE) {
          return c.json(INVALID_TOKEN_BODY, 401);
        }
        // Before the challenge for two-factor accounts and before any token is revoked.
        if (isReservedAccountEmail(payload.email) || isReservedAccountEmail(user.email)) {
          return c.json(INVALID_TOKEN_BODY, 401);
        }

        // Bind the link to the address it was actually delivered to. Without
        // this, an account that changes its email inside the token's 1h TTL
        // can still be taken over by whoever controls the *old* mailbox.
        // The check reads the token's own `email` claim rather than relying
        // on some future email-change path remembering to bump the
        // generation, so it is structurally fail-closed: a new way to change
        // an address cannot forget to invalidate outstanding links.
        //
        // The deliberate consequence is that "request a reset, then
        // legitimately change your email, then use the old link" fails; the
        // user requests a fresh link.
        if (payload.email !== user.email) {
          return c.json(INVALID_TOKEN_BODY, 401);
        }

        // A link minted before the single-use binding existed carries no
        // generation. Reject it explicitly rather than letting it reach the
        // filter below — mongoose strips `undefined` values out of a query,
        // so an unbound token would otherwise match unconditionally.
        const tokenGeneration = payload.resetGeneration;
        if (tokenGeneration === undefined) {
          return c.json(INVALID_TOKEN_BODY, 401);
        }

        // OAuth sign-ins and personal access tokens are exempt from
        // `authVersion`, so the bump below would leave them working for
        // whoever took the account. Revoke them before the link is consumed:
        // if this fails the link is still good for a retry. The generation
        // check keeps an already-used link from revoking anything. An OAuth
        // access token already issued still lives until it expires.
        if ((user.passwordResetGeneration ?? 0) !== tokenGeneration) {
          return c.json(INVALID_TOKEN_BODY, 401);
        }
        await crowi.model('OAuthRefreshToken').revokeAllByUser(user._id);
        await crowi.model('PersonalAccessToken').revokeAllByUser(user._id);

        // Consume the link: set the new password and move the reset
        // generation past this token in ONE conditional update. The filter
        // still naming the token's generation is what makes the link
        // single-use — a replay (or a second submission racing the first)
        // matches no document and falls through to a 401 instead of taking
        // the account over.
        //
        // Hashing goes through the model's `setPassword` on the in-memory
        // doc; only the resulting hash is handed to the atomic update, so
        // there is no second write that could land without the guard.
        user.setPassword(password);
        const saved = await User.findOneAndUpdate(
          // Rows written before the field existed carry no
          // `passwordResetGeneration`; `null` matches those as well as an
          // explicit 0, which is the generation their links carry.
          {
            _id: user._id,
            status: User.STATUS_ACTIVE,
            email: payload.email,
            passwordResetGeneration: tokenGeneration === 0 ? { $in: [0, null] } : tokenGeneration,
          },
          // `authVersion` moves too: a reset is the "I lost control of this
          // account" door, so it has to evict whoever else is holding a
          // session exactly like the self-service change does. Leaving it
          // out would mean changing your password logs an attacker out but
          // resetting it does not.
          { $set: { password: user.password }, $inc: { passwordResetGeneration: 1, authVersion: 1 } },
          { returnDocument: 'after' },
        );
        if (!saved) {
          return c.json(INVALID_TOKEN_BODY, 401);
        }

        // Security notification — best-effort, never blocks/fails the reset.
        void crowi
          .getMailer()
          .sendPasswordChangedNotice(saved.email, saved.lang)
          .catch(() => debug('failed to send password-changed notice: userId=%s', saved._id));

        const tokens = jwtUtil.generateTokens(saved);
        return c.json({ ...tokens, user: toAuthUser(saved) }, 200);
      } catch (error) {
        debug('reset-password error:', error);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    });
};
