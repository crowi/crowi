/**
 * RFC-0006 Phase 4 Batch 1 — `tokenAuth` resource Hono port.
 *
 * Replaces `packages/api/src/routes/ts-rest/tokenAuth.ts` +
 * `packages/api/src/controllers/tokenAuth.ts` (the latter only had
 * controller objects bound to Express `req`/`res`; that indirection is
 * collapsed here — handlers read `c.req.valid('json')` and call into the
 * `User` model + `createJwtUtil(crowi)` directly).
 *
 * Five endpoints, in order:
 *
 *   POST /auth/login    — public, refuses with 503 until installed
 *   POST /auth/register — public, refuses with 503 until installed
 *   POST /auth/refresh  — public
 *   POST /auth/logout   — requires JWT (middleware applied per-path)
 *   GET  /auth/me       — requires JWT (middleware applied per-path)
 *
 * Wire-format parity with the ts-rest era is preserved for every code
 * path (status codes, error envelopes, success payload shape) with one
 * documented drift: the legacy refresh endpoint returned
 * `INVALID_REFRESH_TOKEN` for verify failure; the new envelope is
 * `AuthenticationRequiredErrorSchema` (literal `AUTHENTICATION_REQUIRED`
 * / `'Authentication is required'`). The schema only allows that
 * literal, so the rename is intentional and clients refreshing tokens
 * now branch on `response.status === 401` instead of the inner code.
 */
import { scopeSatisfies, tokenLoginRoute, tokenLogoutRoute, tokenMeRoute, tokenRefreshRoute, tokenRegisterRoute } from '@crowi/api-contract';
import type { ErrorCode } from '@crowi/api-contract';
import Debug from 'debug';
import { deleteCookie } from 'hono/cookie';

import { readRegistrationMethods, resolvePasswordSignIn, signInSetupFlag } from 'src/auth/sign-in-policy';
import type Crowi from 'src/crowi';
import type { UserDocument } from 'src/models/user';
import { completeInteractiveAuth, reissueSession } from 'src/service/interactive-auth';
import { PASSKEY_BINDING_COOKIE, PASSKEY_BINDING_COOKIE_PATH, PREAUTH_BINDING_COOKIE, PREAUTH_BINDING_COOKIE_PATH } from 'src/service/preauth-binding';
import { createJwtUtil, isCurrentAuthVersion } from 'src/util/jwt';
import { createMailTokenUtil } from 'src/util/mail-token';
import { mapDuplicateKeyError } from 'src/util/map-duplicate-key-error';

import type { CrowiRouteApp } from '../app';
import { createJwtAuth } from '../middleware/auth';

import { AUTH_REQUIRED_BODY, INTERNAL_ERROR_BODY } from './_helpers/errors';
import { pendingChallengeBody, readPreauthBinding, requestOriginOf } from './_helpers/two-factor-challenge';
import { AUTH_REQUEST_REJECTED_BODY } from './_helpers/two-factor-errors';
import { toAuthUser } from './_helpers/user-shape';
import { isAppInstalled } from './installer';
import { resolveRequestLang } from 'src/util/request-lang';

const debug = Debug('crowi:hono:handlers:tokenAuth');

const INVALID_CREDENTIALS_BODY = {
  error: { code: 'INVALID_CREDENTIALS' as const, message: 'Invalid email or password' as const },
};

const APP_NOT_INSTALLED_BODY = {
  error: {
    code: 'APPLICATION_NOT_INSTALLED' as const,
    message: 'Application is not installed' as const,
    redirectTo: '/installer' as const,
  },
};

export const registerTokenAuthRoutes = (app: CrowiRouteApp, crowi: Crowi) => {
  const User = crowi.model('User');
  const Config = crowi.model('Config');
  const jwtUtil = createJwtUtil(crowi);

  // Per-path JWT middleware. `/auth/login`, `/auth/register` and
  // `/auth/refresh` must stay public; `/auth/logout` and `/auth/me`
  // require an active access token. Installed before `.openapi(...)`
  // so the middleware sees the matching route — Hono evaluates `use`
  // entries against the request path independently of how the
  // subsequent route handlers chain into `app`.
  const jwtAuth = createJwtAuth(crowi);
  app.use('/auth/logout', jwtAuth);
  app.use('/auth/me', jwtAuth);

  return app
    .openapi(tokenLoginRoute, async (c) => {
      const { email, password } = c.req.valid('json');
      debug('Login attempt');
      c.header('Cache-Control', 'no-store');

      try {
        if (!(await isAppInstalled(Config))) {
          return c.json(APP_NOT_INSTALLED_BODY, 503);
        }

        const foundUser = await User.findUserByEmail(email);
        if (!foundUser) {
          return c.json(INVALID_CREDENTIALS_BODY, 401);
        }

        const user = await foundUser.populateSecrets();
        if (!user) {
          return c.json(INVALID_CREDENTIALS_BODY, 401);
        }

        const isPasswordValid = await user.isPasswordValid(password);
        if (!isPasswordValid) {
          return c.json(INVALID_CREDENTIALS_BODY, 401);
        }

        // Only after the password: a wrong one must not reveal whether the account exists or what state it is in.
        if (user.status !== User.STATUS_ACTIVE) {
          let code: ErrorCode = 'USER_NOT_ACTIVE';
          let message = 'User account is not active';
          if (user.status === User.STATUS_REGISTERED) {
            // REGISTERED covers two distinct gates. In restricted mode the
            // account awaits admin approval (no activation email was
            // sent); otherwise (open mode) it awaits email confirmation.
            const mode = crowi.getConfig()?.crowi?.['security:registrationMode'];
            const awaitingApproval = mode === Config.SECURITY_REGISTRATION_MODE_RESTRICTED;
            if (!awaitingApproval && user.emailConfirmedAt == null) {
              code = 'EMAIL_NOT_CONFIRMED';
              message = 'Please confirm your email address — check your inbox for the activation link.';
            } else {
              code = 'USER_REGISTERED';
              message = 'Your account is awaiting administrator approval.';
            }
          } else if (user.status === User.STATUS_SUSPENDED) {
            code = 'USER_SUSPENDED';
            message = 'User account is suspended';
          } else if (user.status === User.STATUS_INVITED) {
            code = 'USER_INVITED';
            message = 'User invitation is pending';
          }
          return c.json({ error: { code, message } }, 403);
        }

        const signIn = await resolvePasswordSignIn(crowi, user, ['pwd']);
        if (signIn.kind === 'refused') {
          return c.json(
            {
              error: { code: 'PASSWORD_SIGN_IN_NOT_ALLOWED' as const, message: 'This account cannot sign in with a password' },
              ...signIn.methods,
            },
            403,
          );
        }

        const bindingValue = readPreauthBinding(c);
        const result = await completeInteractiveAuth(crowi, {
          user,
          source: { kind: 'password', amr: signIn.amr },
          challengePurpose: 'login',
          bindingSecret: bindingValue,
          requestOrigin: requestOriginOf(c),
        });
        if (result.kind === 'two_factor_required') {
          return c.json(pendingChallengeBody(c, crowi.node_env, bindingValue, result), 202);
        }
        if (result.kind === 'origin_rejected') {
          return c.json(AUTH_REQUEST_REJECTED_BODY, 403);
        }
        if (result.kind === 'unavailable') {
          return c.json(INVALID_CREDENTIALS_BODY, 401);
        }
        return c.json({ ...result.tokens, user: toAuthUser(user), ...signInSetupFlag(signIn.amr) }, 200);
      } catch (error) {
        debug('Login error:', error);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(tokenRegisterRoute, async (c) => {
      const { username, name, email, password, lang } = c.req.valid('json');

      try {
        if (!(await isAppInstalled(Config))) {
          return c.json(APP_NOT_INSTALLED_BODY, 503);
        }

        const config = (await Config.loadAllConfig()) as { crowi: Record<string, unknown> };
        if (config.crowi['security:registrationMode'] === Config.SECURITY_REGISTRATION_MODE_CLOSED) {
          return c.json({ error: { code: 'REGISTRATION_CLOSED' as const, message: 'User registration is closed' } }, 403);
        }
        if (readRegistrationMethods(crowi) === 'external-only') {
          return c.json({ error: { code: 'REGISTRATION_EXTERNAL_ONLY' as const, message: 'Registration is limited to external accounts' } }, 403);
        }

        // Email whitelist gate (legacy parity). Applied in every non-closed
        // mode: when `security:registrationWhiteList` is non-empty, only
        // matching addresses may register. `isEmailValid` returns true when
        // the whitelist is empty (no restriction).
        if (!User.isEmailValid(email)) {
          return c.json({ error: { code: 'EMAIL_NOT_ALLOWED' as const, message: 'This email address is not allowed to register' } }, 403);
        }

        const existingUser = await User.findOne({ $or: [{ email }, { username }] });
        if (existingUser) {
          const message = existingUser.email === email ? 'Email already registered' : 'Username already taken';
          return c.json({ error: { code: 'USER_EXISTS' as const, message } }, 409);
        }

        // Create the account directly as REGISTERED. We intentionally do
        // NOT go through createUserByEmailAndPassword: in open mode it
        // would create a STATUS_ACTIVE user and emit 'activated' (which
        // creates the user's wiki page) BEFORE the email is confirmed,
        // leaving orphan pages for never-confirmed signups. The account
        // only becomes ACTIVE (and fires 'activated') on confirmation
        // (open: POST /auth/activate) or admin approval (restricted).
        const newUser = new User();
        newUser.name = name;
        newUser.username = username;
        newUser.email = email;
        newUser.setPassword(password);
        newUser.lang = resolveRequestLang(c.req.raw.headers, lang);
        newUser.status = User.STATUS_REGISTERED;
        newUser.emailConfirmedAt = null;
        await newUser.save();

        const mailer = crowi.getMailer();
        const brand = mailer.brandVars();
        const baseUrl = crowi.getBaseUrl() || '';
        const restricted = config.crowi['security:registrationMode'] === Config.SECURITY_REGISTRATION_MODE_RESTRICTED;

        if (restricted) {
          // Awaiting admin approval. Notify every active admin (best-effort,
          // per recipient language). Fire-and-forget: don't block the
          // response on the admin fan-out.
          const admins = (await User.find({ admin: true, status: User.STATUS_ACTIVE })) as UserDocument[];
          void Promise.all(
            admins.map((admin) =>
              mailer
                .send({
                  to: admin.email,
                  htmlTemplate: 'adminApprovalPending',
                  lang: admin.lang,
                  vars: { ...brand, createdUserName: newUser.name, createdUserEmail: email, adminUsersUrl: `${baseUrl}/admin/users` },
                })
                .catch(() => debug('failed to send admin approval-pending notice: userId=%s', admin._id)),
            ),
          ).catch(() => undefined);

          return c.json({ status: 'approval_required' as const }, 200);
        }

        // Open mode: send an email-confirmation link. Fire-and-forget.
        const { token } = createMailTokenUtil().signMailToken({
          purpose: 'activate',
          userId: newUser._id.toString(),
          email,
          activationGeneration: newUser.activationGeneration ?? 0,
        });
        const activationUrl = `${baseUrl}/activate?token=${token}`;
        void mailer
          .send({ to: email, htmlTemplate: 'activation', lang: newUser.lang, vars: { ...brand, activationUrl } })
          .catch(() => debug('failed to send activation email: userId=%s', newUser._id));

        return c.json({ status: 'confirmation_required' as const }, 200);
      } catch (error) {
        // The findOne pre-check above can be raced by a concurrent register;
        // the unique index is the final defence. Map its E11000 to the same
        // 409 the pre-check would have returned instead of a 500.
        const duplicateCode = mapDuplicateKeyError(error);
        if (duplicateCode) {
          const message = duplicateCode === 'EMAIL_TAKEN' ? 'Email already registered' : 'Username already taken';
          return c.json({ error: { code: duplicateCode, message } }, 409);
        }
        debug('Registration error:', error);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(tokenRefreshRoute, async (c) => {
      const { refreshToken } = c.req.valid('json');

      if (!refreshToken) {
        return c.json({ error: { code: 'REFRESH_TOKEN_REQUIRED' as const, message: 'Refresh token is required' } }, 400);
      }

      try {
        const payload = jwtUtil.verifyToken(refreshToken, 'refresh');
        if (!payload) {
          return c.json(AUTH_REQUIRED_BODY, 401);
        }

        const user = await User.findById(payload.userId);
        if (!user || user.status !== User.STATUS_ACTIVE) {
          return c.json(AUTH_REQUIRED_BODY, 401);
        }

        // A refresh token from a revoked session must not be tradeable for
        // a live access token — otherwise the password-change revocation
        // would only cost the holder one silent refresh round-trip.
        if (!isCurrentAuthVersion(payload.av, user)) {
          return c.json(AUTH_REQUIRED_BODY, 401);
        }

        // A token issued before the session recorded how it signed in: one sign-out, then a fresh session.
        const { amr, authTime } = payload;
        if (!Array.isArray(amr) || typeof authTime !== 'number' || !Number.isFinite(authTime)) {
          return c.json(AUTH_REQUIRED_BODY, 401);
        }

        const tokens = reissueSession(crowi, { user, amr, authTime });
        return c.json({ ...tokens, user: toAuthUser(user), ...signInSetupFlag(amr) }, 200);
      } catch (error) {
        debug('Token refresh error:', error);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(tokenLogoutRoute, async (c) => {
      // Stateless JWT — logout is handled client-side (the client
      // discards the tokens). The middleware already enforced auth, so
      // we just need to ACK, and drop the pre-auth cookie of any challenge left pending.
      deleteCookie(c, PREAUTH_BINDING_COOKIE, { path: PREAUTH_BINDING_COOKIE_PATH });
      deleteCookie(c, PASSKEY_BINDING_COOKIE, { path: PASSKEY_BINDING_COOKIE_PATH });
      return c.json({ message: 'Logged out successfully' }, 200);
    })
    .openapi(tokenMeRoute, async (c) => {
      const user = c.get('user');
      const authContext = c.get('authContext');
      c.header('Cache-Control', 'private, no-store');
      // No route scope: any valid token may ask who it is. Only the address needs `profile:read`.
      const { email, ...identity } = toAuthUser(user);
      return c.json(
        {
          user: {
            ...identity,
            ...(scopeSatisfies('profile:read', c.get('authScopes')) ? { email } : {}),
            status: user.status,
            createdAt: user.createdAt.toISOString(),
          },
          credential: { kind: authContext.kind, scopes: [...c.get('authScopes')].sort() },
          ...signInSetupFlag(authContext.kind === 'web' ? authContext.amr : undefined),
        },
        200,
      );
    });
};
