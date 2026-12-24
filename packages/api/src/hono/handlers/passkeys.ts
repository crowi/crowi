/**
 * `/auth/passkeys/*` — sign-in with a passkey alone. Public: the challenge
 * token, the browser-bound cookie and the signature are the credential.
 *
 * Every way `verify` can fail answers one 401, so nothing about a key or its
 * account shows. The browser cookie is this flow's own (`crowi.passkey-preauth`).
 */
import { type PasskeyAuthenticationOptions, passkeyCapabilityRoute, passkeyOptionsRoute, passkeyVerifyRoute } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import { generateAuthenticationOptions } from '@simplewebauthn/server';
import Debug from 'debug';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';

import type Crowi from 'src/crowi';
import { completeInteractiveAuth } from 'src/service/interactive-auth';
import { isBindingValue } from 'src/service/oauth-authorize-context';
import { resolvePasskeyCapability, resolvePublicPasskeyCapability } from 'src/service/passkey-capability';
import { verifyPasskeyAssertion } from 'src/service/passkey-credentials';
import { PASSKEY_BINDING_COOKIE } from 'src/service/preauth-binding';
import { consumeAuthenticationChallenge, issueAuthenticationChallenge, PASSKEY_CHALLENGE_TTL_MS, spendPasskeyBudget } from 'src/service/webauthn-challenge';
import { isAllowedAuthOrigin } from 'src/util/auth-origin';

import type { CrowiHonoBindings } from '../app';
import { resolvePreauthClientIp } from '../middleware/preauth-ip-limit';

import {
  type BudgetRequest,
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
import { isAppInstalled } from './installer';

const debug = Debug('crowi:hono:handlers:passkeys');

const OPTIONS_PATH = '/auth/passkeys/options';
const VERIFY_PATH = '/auth/passkeys/verify';
const PASSKEY_INVALID_BODY = passkeyErrorBody('PASSKEY_INVALID', 'Passkey sign-in failed');

export const registerPasskeyAuthRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi) => {
  const Config = crowi.model('Config');

  /** The capability, or `null` when passkeys cannot be used here at all. */
  const usable = async (resolve: typeof resolvePublicPasskeyCapability) => {
    try {
      const capability = resolve(crowi);
      return capability.available && (await isAppInstalled(Config)) ? capability : null;
    } catch {
      return null;
    }
  };
  const originAllowed = (c: Context, origin: string) => isAllowedAuthOrigin(crowi, requestOriginOf(c)) && c.req.header('origin') === origin;

  // Middleware, not handler code: the route's body validator runs before the handler and would answer first.
  app.use('/auth/passkeys/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  });
  app.use(
    OPTIONS_PATH,
    createMiddleware(async (c, next) => {
      const capability = await usable(resolvePublicPasskeyCapability);
      if (!capability) return c.json(PASSKEY_UNAVAILABLE_BODY, 503);
      if (!originAllowed(c, capability.origin)) return c.json(AUTH_REQUEST_REJECTED_BODY, 403);
      if (!JSON_CONTENT_TYPE.test(c.req.header('content-type') ?? '')) {
        return c.json(passkeyErrorBody('VALIDATION_ERROR', 'Request validation failed'), 400);
      }
      await next();
    }),
    bodyLimit({ maxSize: PASSKEY_BODY_LIMIT_BYTES, onError: (c) => c.json(PAYLOAD_TOO_LARGE_BODY, 413) }),
  );
  app.use(
    VERIFY_PATH,
    createMiddleware(async (c, next) => {
      // A disallowed local sign-in is refused by the account check, with the same 401 as any other failure.
      const capability = await usable(resolvePasskeyCapability);
      if (!capability) return c.json(PASSKEY_UNAVAILABLE_BODY, 503);
      if (!originAllowed(c, capability.origin) || !JSON_CONTENT_TYPE.test(c.req.header('content-type') ?? '')) {
        return c.json(PASSKEY_INVALID_BODY, 401);
      }
      await next();
    }),
    bodyLimit({ maxSize: PASSKEY_BODY_LIMIT_BYTES, onError: (c) => c.json(PASSKEY_INVALID_BODY, 401) }),
    createMiddleware(async (c, next) => {
      try {
        JSON.parse(await c.req.text());
      } catch {
        return c.json(PASSKEY_INVALID_BODY, 401);
      }
      await next();
    }),
  );

  /** Global first, so a new cookie does not get round it; a later refusal refunds nothing. */
  const spendAll = async (requests: BudgetRequest[], now: Date) => {
    for (const request of requests) {
      const spent = await spendPasskeyBudget(crowi, { ...request, now });
      if (!spent.ok) return spent;
    }
    return { ok: true as const };
  };
  const budgetsFor = (kind: 'options' | 'verify', c: Context, binding: string | undefined): BudgetRequest[] => {
    const ip = resolvePreauthClientIp(crowi, c);
    return [
      { scope: `${kind}-global`, subject: 'global' },
      ...(binding ? [{ scope: `${kind}-browser` as const, subject: binding }] : []),
      ...(ip ? [{ scope: `${kind}-ip` as const, subject: ip }] : []),
    ];
  };

  return app
    .openapi(passkeyCapabilityRoute, (c) => c.json(resolvePublicPasskeyCapability(crowi), 200))
    .openapi(passkeyOptionsRoute, async (c) => {
      try {
        const capability = resolvePublicPasskeyCapability(crowi);
        if (!capability.available) return c.json(PASSKEY_UNAVAILABLE_BODY, 503);
        const now = new Date();
        const binding = readPreauthBinding(c, 'passkey');
        const spent = await spendAll(budgetsFor('options', c, binding), now);
        if (!spent.ok) return c.json(rateLimitedBody(spent.retryAfterSeconds), 429);

        const options: PasskeyAuthenticationOptions = await generateAuthenticationOptions({
          rpID: capability.rpId,
          userVerification: 'required',
          allowCredentials: [],
          timeout: PASSKEY_CHALLENGE_TTL_MS,
        });
        const issued = await issueAuthenticationChallenge(crowi, {
          challenge: options.challenge,
          bindingSecret: binding,
          rpId: capability.rpId,
          origin: capability.origin,
          now,
        });
        setPreauthBindingCookie(c, crowi.node_env, binding, 'passkey');
        return c.json({ challengeToken: issued.token, expiresIn: issued.expiresIn, options }, 200);
      } catch (error) {
        debug('passkey options failed: %s', (error as Error).name);
        return c.json(PASSKEY_UNAVAILABLE_BODY, 503);
      }
    })
    .openapi(
      passkeyVerifyRoute,
      async (c) => {
        const { challengeToken, response } = c.req.valid('json');
        try {
          const capability = resolvePasskeyCapability(crowi);
          if (!capability.available) return c.json(PASSKEY_UNAVAILABLE_BODY, 503);
          const now = new Date();
          const cookie = getCookie(c, PASSKEY_BINDING_COOKIE);
          const binding = isBindingValue(cookie) ? cookie : undefined;
          const spent = await spendAll(budgetsFor('verify', c, binding), now);
          if (!spent.ok || !binding) return c.json(PASSKEY_INVALID_BODY, 401);

          const challenge = await consumeAuthenticationChallenge(crowi, {
            token: challengeToken,
            bindingSecret: binding,
            rpId: capability.rpId,
            origin: capability.origin,
            now,
          });
          if (!challenge) return c.json(PASSKEY_INVALID_BODY, 401);
          const asserted = await verifyPasskeyAssertion(crowi, {
            response,
            challenge: challenge.challenge,
            rpId: capability.rpId,
            origin: capability.origin,
            now,
          });
          if (!asserted.ok) return c.json(PASSKEY_INVALID_BODY, 401);

          const completion = await completeInteractiveAuth(crowi, {
            user: asserted.user,
            source: { kind: 'webauthn' },
            challengePurpose: 'login',
            bindingSecret: binding,
            requestOrigin: requestOriginOf(c),
            now: asserted.verifiedAt,
          });
          if (completion.kind !== 'tokens') return c.json(PASSKEY_INVALID_BODY, 401);
          return c.json({ ...completion.tokens, user: toAuthUser(completion.user) }, 200);
        } catch (error) {
          debug('passkey verify failed: %s', (error as Error).name);
          return c.json(PASSKEY_INVALID_BODY, 401);
        }
      },
      // A hook on `createRoute` is ignored; a body that does not match the schema is the same 401.
      (result, c) => (result.success ? undefined : c.json(PASSKEY_INVALID_BODY, 401)),
    );
};
