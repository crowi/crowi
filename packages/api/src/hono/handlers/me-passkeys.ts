/**
 * `/me/passkeys*` — the signed-in user's own passkeys.
 *
 * Rides the broad `/me/*` jwtAuth that `registerMeRoutes` installs, so it must
 * register after it. Web session via the `Authorization` header only.
 *
 * A stolen token pair is not enough to add a key: the creation options are
 * issued only after the password (and second factor) or an existing passkey.
 */
import {
  type PasskeyAuthenticationOptions,
  passkeyRegistrationAuthorizeRoute,
  passkeyRegistrationCancelRoute,
  passkeyRegistrationFinishRoute,
  passkeyRegistrationStartRoute,
  passkeyRemoveRoute,
  passkeyRenameRoute,
  passkeyStatusRoute,
} from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import { generateAuthenticationOptions } from '@simplewebauthn/server';
import Debug from 'debug';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';

import type Crowi from 'src/crowi';
import { isTotpEnabled, MAX_PASSKEYS } from 'src/models/user-authentication-state';
import { reissueSession, unixSeconds } from 'src/service/interactive-auth';
import { sha256hex } from 'src/service/mfa-challenge';
import { isLocalSignInAllowed, isPasskeyEligible, resolvePasskeyCapability } from 'src/service/passkey-capability';
import {
  authorizePasskeyRegistration,
  commitPasskeyRegistration,
  hasRecentLocalAuth,
  type PasskeyFailure,
  passkeyFailure,
  passkeysOf,
  readPasskeyStatus,
  removePasskey,
  renamePasskey,
  toPasskeySummaries,
} from 'src/service/passkey-credentials';
import { appendPasskeyEvent, sendPasskeyNotice } from 'src/service/passkey-notice';
import { PREAUTH_BINDING_COOKIE } from 'src/service/preauth-binding';
import {
  beginRegistrationIntent,
  PASSKEY_CHALLENGE_TTL_MS,
  type PasskeyBudgetScope,
  readRegistrationIntent,
  releaseRegistrationIntent,
  spendPasskeyBudget,
  transitionRegistrationIntent,
} from 'src/service/webauthn-challenge';
import { isAllowedAuthOrigin } from 'src/util/auth-origin';

import type { CrowiHonoBindings } from '../app';

import {
  JSON_CONTENT_TYPE,
  PASSKEY_BODY_LIMIT_BYTES,
  PASSKEY_UNAVAILABLE_BODY,
  PAYLOAD_TOO_LARGE_BODY,
  passkeyErrorBody,
  rateLimitedBody,
} from './_helpers/passkey-http';
import { readPreauthBinding, requestOriginOf, setPreauthBindingCookie } from './_helpers/two-factor-challenge';
import { AUTH_REQUEST_REJECTED_BODY } from './_helpers/two-factor-errors';
import { toAuthUser } from './_helpers/user-shape';

const debug = Debug('crowi:hono:handlers:mePasskeys');

const ROOT_PATH = '/me/passkeys';
const WEB_SESSION_ONLY_BODY = passkeyErrorBody('FORBIDDEN', 'Passkeys can only be managed from a web session.');
const RECENT_AUTH_BODY = passkeyErrorBody('PASSKEY_RECENT_AUTH_REQUIRED', 'Sign in again to continue');
const REGISTRATION_ACTIVE_BODY = passkeyErrorBody('PASSKEY_REGISTRATION_ACTIVE', 'Another passkey operation is in progress');

/** The assurance claims of the web session; a PAT or OAuth caller never gets this far. */
const sessionClaims = (c: Context<CrowiHonoBindings>) => {
  const auth = c.get('authContext');
  return auth.kind === 'web' ? { amr: auth.amr ?? [], authTime: auth.authTime } : { amr: [], authTime: undefined };
};

const bindingHashOf = (c: Context<CrowiHonoBindings>) => sha256hex(getCookie(c, PREAUTH_BINDING_COOKIE) ?? '');

const sessionVersions = (c: Context<CrowiHonoBindings>) => ({
  authVersion: c.get('user').authVersion ?? 0,
  mfaFenceVersion: c.get('user').mfaFenceVersion ?? 0,
});

const failureBody = (failure: PasskeyFailure) => passkeyErrorBody(failure.code, failure.message);

export const registerMePasskeyRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi) => {
  const User = crowi.model('User');

  // `/x/*` also matches `/x`. Refusals here come before the validator, the budgets and any write.
  app.use(
    `${ROOT_PATH}/*`,
    createMiddleware<CrowiHonoBindings>(async (c, next) => {
      c.header('Cache-Control', 'no-store');
      const auth = c.get('authContext');
      if (auth.kind !== 'web' || auth.via !== 'header') return c.json(WEB_SESSION_ONLY_BODY, 403);
      const capability = resolvePasskeyCapability(crowi);
      if (!capability.available) return c.json(PASSKEY_UNAVAILABLE_BODY, 503);
      const origin = c.req.header('origin');
      const reading = c.req.method === 'GET' || c.req.method === 'HEAD';
      const refused = reading
        ? origin !== undefined && origin !== capability.origin
        : !isAllowedAuthOrigin(crowi, requestOriginOf(c)) || origin !== capability.origin;
      if (refused) return c.json(AUTH_REQUEST_REJECTED_BODY, 403);
      const contentType = c.req.header('content-type');
      if (!reading && contentType !== undefined && !JSON_CONTENT_TYPE.test(contentType)) {
        return c.json(passkeyErrorBody('VALIDATION_ERROR', 'Request validation failed'), 400);
      }
      await next();
    }),
    bodyLimit({ maxSize: PASSKEY_BODY_LIMIT_BYTES, onError: (c) => c.json(PAYLOAD_TOO_LARGE_BODY, 413) }),
  );

  const capabilityHere = () => {
    const capability = resolvePasskeyCapability(crowi);
    if (!capability.available) throw new Error('passkeys became unavailable');
    return capability;
  };

  const spend = (c: Context<CrowiHonoBindings>, scope: PasskeyBudgetScope) =>
    spendPasskeyBudget(crowi, { scope, subject: String(c.get('user')._id), now: new Date() });

  /** The session, the browser and the intent token, as one intent transition needs them. */
  const intentMatch = (c: Context<CrowiHonoBindings>, intentToken: string) => {
    const { amr, authTime } = sessionClaims(c);
    const capability = capabilityHere();
    return {
      userId: c.get('user')._id,
      intentId: sha256hex(intentToken),
      bindingHash: bindingHashOf(c),
      ...sessionVersions(c),
      sessionAuthTime: authTime ?? null,
      sessionAmr: amr,
      rpId: capability.rpId,
      origin: capability.origin,
      now: new Date(),
    };
  };

  return app
    .openapi(passkeyStatusRoute, async (c) => {
      try {
        const capability = capabilityHere();
        const status = await readPasskeyStatus(crowi, { userId: c.get('user')._id, rpId: capability.rpId });
        if (!status) return c.json(PASSKEY_UNAVAILABLE_BODY, 503);
        return c.json({ capability, ...status, localSignInAllowed: isLocalSignInAllowed(crowi) }, 200);
      } catch (error) {
        debug('passkey status failed: %s', (error as Error).name);
        return c.json(PASSKEY_UNAVAILABLE_BODY, 503);
      }
    })
    .openapi(passkeyRegistrationStartRoute, async (c) => {
      try {
        const budget = await spend(c, 'register-start');
        if (!budget.ok) return c.json(rateLimitedBody(budget.retryAfterSeconds), 429);
        const capability = capabilityHere();
        const user = await User.findById(c.get('user')._id).select('+password +mfa.passkeys').read('primary');
        if (!user || !isPasskeyEligible(crowi, user)) return c.json(failureBody(passkeyFailure('PASSKEY_NOT_ELIGIBLE')), 409);
        const passkeys = passkeysOf(user);
        if (passkeys.length >= MAX_PASSKEYS) return c.json(failureBody(passkeyFailure('PASSKEY_LIMIT_REACHED')), 409);

        const proofOptions: PasskeyAuthenticationOptions | null = passkeys.some((passkey) => passkey.rpId === capability.rpId)
          ? await generateAuthenticationOptions({
              rpID: capability.rpId,
              userVerification: 'required',
              allowCredentials: [],
              timeout: PASSKEY_CHALLENGE_TTL_MS,
            })
          : null;
        const binding = readPreauthBinding(c);
        const { amr, authTime } = sessionClaims(c);
        const begun = await beginRegistrationIntent(crowi, {
          userId: user._id,
          sessionAuthTime: authTime ?? null,
          sessionAmr: amr,
          ...sessionVersions(c),
          bindingHash: sha256hex(binding),
          rpId: capability.rpId,
          origin: capability.origin,
          ...(proofOptions ? { proofChallenge: proofOptions.challenge } : {}),
          now: new Date(),
        });
        if (!begun.ok) return c.json(REGISTRATION_ACTIVE_BODY, 409);
        setPreauthBindingCookie(c, crowi.node_env, binding);
        return c.json({ intentToken: begun.intentToken, expiresIn: begun.expiresIn, proofOptions, totpEnabled: isTotpEnabled(user) }, 200);
      } catch (error) {
        debug('passkey registration start failed: %s', (error as Error).name);
        return c.json(PASSKEY_UNAVAILABLE_BODY, 503);
      }
    })
    .openapi(passkeyRegistrationAuthorizeRoute, async (c) => {
      const { intentToken, proof } = c.req.valid('json');
      try {
        const budget = await spend(c, 'register-authorize');
        if (!budget.ok) return c.json(rateLimitedBody(budget.retryAfterSeconds), 429);
        const intent = await transitionRegistrationIntent(crowi, { ...intentMatch(c, intentToken), from: 'proof', to: 'proving' });
        if (!intent) return c.json(failureBody(passkeyFailure('PASSKEY_INTENT_INVALID')), 409);
        const result = await authorizePasskeyRegistration(crowi, { intent, proof, now: new Date() });
        if (!result.ok) return c.json(failureBody(result), result.status as 400);
        return c.json({ authorization: result.authorization, expiresIn: result.expiresIn, options: result.options }, 200);
      } catch (error) {
        debug('passkey registration authorize failed: %s', (error as Error).name);
        return c.json(PASSKEY_UNAVAILABLE_BODY, 503);
      }
    })
    .openapi(passkeyRegistrationFinishRoute, async (c) => {
      const { intentToken, authorization, name, response } = c.req.valid('json');
      try {
        const budget = await spend(c, 'register-finish');
        if (!budget.ok) return c.json(rateLimitedBody(budget.retryAfterSeconds), 429);
        // The one completion attempt: this consumes the authorization.
        const intent = await transitionRegistrationIntent(crowi, {
          ...intentMatch(c, intentToken),
          authorizationHash: sha256hex(authorization),
          from: 'authorized',
          to: 'completing',
        });
        if (!intent) return c.json(failureBody(passkeyFailure('PASSKEY_INTENT_INVALID')), 409);
        const committed = await commitPasskeyRegistration(crowi, { intent, response, name, now: new Date() });
        if (!committed.ok) return c.json(failureBody(committed), committed.status as 400);

        const { user } = committed;
        const tokens = reissueSession(crowi, { user, amr: intent.sessionAmr, authTime: intent.sessionAuthTime ?? 0 });
        await appendPasskeyEvent(crowi, { kind: 'passkey.registered', userId: user._id, actorId: user._id, metadata: { source: 'web', factor: 'webauthn' } });
        sendPasskeyNotice(crowi, user, 'added');
        return c.json({ ...tokens, user: toAuthUser(user), passkeys: toPasskeySummaries(user, intent.rpId) }, 200);
      } catch (error) {
        debug('passkey registration finish failed: %s', (error as Error).name);
        return c.json(PASSKEY_UNAVAILABLE_BODY, 503);
      }
    })
    .openapi(passkeyRegistrationCancelRoute, async (c) => {
      const { intentToken } = c.req.valid('json');
      try {
        const budget = await spend(c, 'register-start');
        if (!budget.ok) return c.json(rateLimitedBody(budget.retryAfterSeconds), 429);
        const userId = c.get('user')._id;
        const record = await readRegistrationIntent(crowi, userId);
        if (!record || record.expiresAt <= new Date()) return c.body(null, 204);
        const intentId = sha256hex(intentToken);
        if (record.intentId !== intentId || record.bindingHash !== bindingHashOf(c)) {
          return c.json(failureBody(passkeyFailure('PASSKEY_INTENT_INVALID')), 409);
        }
        if (await releaseRegistrationIntent(crowi, { userId, intentId, phases: ['proof', 'authorized'] })) return c.body(null, 204);
        const current = await readRegistrationIntent(crowi, userId);
        return current?.intentId === intentId ? c.json(REGISTRATION_ACTIVE_BODY, 409) : c.body(null, 204);
      } catch (error) {
        debug('passkey registration cancel failed: %s', (error as Error).name);
        return c.json(PASSKEY_UNAVAILABLE_BODY, 503);
      }
    })
    .openapi(passkeyRenameRoute, async (c) => {
      const { id } = c.req.valid('param');
      const { name } = c.req.valid('json');
      try {
        const budget = await spend(c, 'manage');
        if (!budget.ok) return c.json(rateLimitedBody(budget.retryAfterSeconds), 429);
        if (!hasRecentLocalAuth({ ...sessionClaims(c), totpEnabled: isTotpEnabled(c.get('user')), now: new Date() })) return c.json(RECENT_AUTH_BODY, 409);
        if (!isLocalSignInAllowed(crowi)) return c.json(failureBody(passkeyFailure('PASSKEY_NOT_ELIGIBLE')), 409);

        const userId = c.get('user')._id;
        const renamed = await renamePasskey(crowi, { userId, passkeyId: id, name, ...sessionVersions(c), rpId: capabilityHere().rpId });
        if (!renamed.ok) return c.json(failureBody(renamed), renamed.status as 404);
        await appendPasskeyEvent(crowi, { kind: 'passkey.renamed', userId, actorId: userId, metadata: { source: 'web' } });
        return c.json(renamed.passkey, 200);
      } catch (error) {
        debug('passkey rename failed: %s', (error as Error).name);
        return c.json(PASSKEY_UNAVAILABLE_BODY, 503);
      }
    })
    .openapi(passkeyRemoveRoute, async (c) => {
      const { id } = c.req.valid('param');
      try {
        const now = new Date();
        const budget = await spend(c, 'manage');
        if (!budget.ok) return c.json(rateLimitedBody(budget.retryAfterSeconds), 429);
        const claims = sessionClaims(c);
        if (!hasRecentLocalAuth({ ...claims, totpEnabled: isTotpEnabled(c.get('user')), now })) return c.json(RECENT_AUTH_BODY, 409);
        if (!isLocalSignInAllowed(crowi)) return c.json(failureBody(passkeyFailure('PASSKEY_NOT_ELIGIBLE')), 409);

        const removed = await removePasskey(crowi, { userId: c.get('user')._id, passkeyId: id, ...sessionVersions(c) });
        if (!removed.ok) return c.json(failureBody(removed), removed.status as 404);
        const { user } = removed;
        const tokens = reissueSession(crowi, { user, amr: claims.amr, authTime: claims.authTime ?? unixSeconds(now) });
        await appendPasskeyEvent(crowi, { kind: 'passkey.removed', userId: user._id, actorId: user._id, metadata: { source: 'web' } });
        sendPasskeyNotice(crowi, user, 'removed');
        return c.json({ ...tokens, user: toAuthUser(user), passkeys: toPasskeySummaries(user, capabilityHere().rpId) }, 200);
      } catch (error) {
        debug('passkey remove failed: %s', (error as Error).name);
        return c.json(PASSKEY_UNAVAILABLE_BODY, 503);
      }
    });
};
