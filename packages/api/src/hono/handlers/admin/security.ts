/**
 * `admin.security` resource: four admin-only endpoints.
 *
 *   GET /admin/security   — read the security:* settings
 *   PUT /admin/security   — persist the fields present in the body
 *   GET /admin/security/two-factor-requirement — the requirement and what turning it on needs
 *   PUT /admin/security/two-factor-requirement — turn it on (conditions apply) or off
 *
 * Auth: admin-only via broad `createJwtAdminRequired(crowi)` apply on
 * `/admin/security/*` + the bare `/admin/security` path.
 *
 * PUT is a partial update: only fields the body carries (`false` and `[]`
 * included) are written, in a fixed order — `linkCardEnabled`, the batched
 * registration keys (methods included), `htmlSanitizationEnabled`, then `trustedProxyCidrs`.
 * The saves are not one transaction: a failure returns 500 but earlier saves
 * stay persisted, and a failure at one stage prevents the later stages from
 * running. `{}` writes nothing and notifies nobody.
 */
import type { SecuritySettings, TwoFactorRequirementConditions, TwoFactorRequirementResponse } from '@crowi/api-contract';
import { adminSecurityRoutes } from '@crowi/api-contract';
import Debug from 'debug';
import type { Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';

import { hasUsableProvider, REGISTRATION_METHODS_KEY, readRegistrationMethods } from 'src/auth/sign-in-policy';
import type Crowi from 'src/crowi';
import { PREAUTH_CHECK_COOKIE, PREAUTH_CHECK_VALUE, preauthCheckCookieOptions } from 'src/service/preauth-binding';
import { countUsersToBeAsked, isTwoFactorRequired, saveTwoFactorRequirement } from 'src/service/two-factor-requirement';
import { readTwoFactorStatus } from 'src/service/two-factor-self-service';
import { isAllowedAuthOrigin } from 'src/util/auth-origin';
import { coerceStringArray, getCrowiConfigNamespace, isHtmlSanitizationEnabled, isLinkCardEnabled, readRegistrationMode } from 'src/util/admin-config';
import { parseTrustedRange } from 'src/util/client-ip';
import { createLogger } from 'src/util/logger';

import type { CrowiHonoBindings, CrowiRouteApp } from '../../app';
import { createJwtAdminRequired } from '../../middleware/admin';
import { AUTH_REQUIRED_BODY } from '../../middleware/auth';
import { INTERNAL_ERROR_BODY } from '../_helpers/errors';
import { hasRecentSignIn } from '../_helpers/passkey-http';
import { requestOriginOf } from '../_helpers/two-factor-challenge';
import { AUTH_REQUEST_REJECTED_BODY } from '../_helpers/two-factor-errors';

const debug = Debug('crowi:hono:handlers:admin:security');
const logger = () => createLogger('crowi:hono:handlers:admin:security');

const REQUIREMENT_PATH = '/admin/security/two-factor-requirement';

const COOKIE_BLOCKED_BODY = { error: { code: 'TWO_FACTOR_COOKIE_BLOCKED' as const, message: 'The sign-in cookie did not come back from this browser' } };

const sanitizeWhiteList = (list: string[]): string[] => list.map((entry) => entry.trim()).filter((entry) => entry.length > 0);

// An unreadable entry is refused rather than dropped: dropping it would switch the IP limit off without anyone noticing.
const sanitizeTrustedProxyCidrs = (list: string[]): { ok: true; cidrs: string[] } | { ok: false; invalid: string[] } => {
  const cidrs = sanitizeWhiteList(list);
  const invalid = cidrs.filter((entry) => parseTrustedRange(entry) === null);
  return invalid.length === 0 ? { ok: true, cidrs } : { ok: false, invalid };
};

const readSecuritySettings = (crowi: Crowi): SecuritySettings => {
  const ns = getCrowiConfigNamespace(crowi);
  return {
    registrationMode: readRegistrationMode(crowi),
    registrationWhiteList: coerceStringArray(ns['security:registrationWhiteList']),
    // `isLinkCardEnabled` is the single source of truth for the
    // default-on-missing/non-boolean fallback — shared with `app.ts`'s
    // capability probe and `renderer/index.ts`'s live per-dispatch read.
    linkCardEnabled: isLinkCardEnabled(crowi),
    htmlSanitizationEnabled: isHtmlSanitizationEnabled(crowi),
    trustedProxyCidrs: coerceStringArray(ns['security:trustedProxyCidrs']),
    registrationMethods: readRegistrationMethods(crowi),
  };
};

/** `null` when the calling account is gone. */
const readRequirement = async (crowi: Crowi, c: Context<CrowiHonoBindings>): Promise<TwoFactorRequirementResponse | null> => {
  const [status, usersToBeAsked] = await Promise.all([readTwoFactorStatus(crowi, { userId: c.get('user')._id }), countUsersToBeAsked(crowi)]);
  if (!status) return null;
  return {
    required: isTwoFactorRequired(crowi),
    conditions: {
      encryption: status.encryptionAvailable,
      twoFactor: status.enabled,
      backupCodes: status.backupCodesConfirmed,
      recentSignIn: hasRecentSignIn(c),
    },
    usersToBeAsked,
  };
};

const issueCheckCookie = (crowi: Crowi, c: Context<CrowiHonoBindings>) =>
  setCookie(c, PREAUTH_CHECK_COOKIE, PREAUTH_CHECK_VALUE, preauthCheckCookieOptions(crowi.node_env));

export const registerAdminSecurityRoutes = (app: CrowiRouteApp, crowi: Crowi) => {
  app.use('/admin/security/*', createJwtAdminRequired(crowi));
  app.use('/admin/security', createJwtAdminRequired(crowi));
  app.use(
    REQUIREMENT_PATH,
    createMiddleware<CrowiHonoBindings>(async (c, next) => {
      c.header('Cache-Control', 'no-store');
      await next();
    }),
  );

  return app
    .openapi(adminSecurityRoutes.getSecuritySettingsRoute, async (c) => {
      try {
        return c.json(readSecuritySettings(crowi), 200);
      } catch (err) {
        debug('Error reading security settings:', (err as Error).message);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminSecurityRoutes.updateSecuritySettingsRoute, async (c) => {
      const body = c.req.valid('json');
      const configService = crowi.getConfigService();

      // Validated before any save, so a rejected request writes nothing.
      const proxies = body.trustedProxyCidrs === undefined ? undefined : sanitizeTrustedProxyCidrs(body.trustedProxyCidrs);
      if (proxies && !proxies.ok) {
        return c.json(
          {
            error: {
              code: 'VALIDATION_ERROR' as const,
              message: `trustedProxyCidrs: not an IP address or CIDR range: ${proxies.invalid.map((entry) => `"${entry}"`).join(', ')}`,
              // The refused entries themselves, so a client can word the error in its own language.
              details: { fieldErrors: { trustedProxyCidrs: proxies.invalid }, formErrors: [] },
            },
          },
          400,
        );
      }

      if (body.registrationMethods === 'external-only' && !hasUsableProvider(crowi)) {
        return c.json(
          { error: { code: 'NO_USABLE_PROVIDER' as const, message: 'No sign-in provider is usable, so registration cannot be limited to external accounts' } },
          409,
        );
      }

      try {
        if (body.linkCardEnabled !== undefined) {
          await configService.saveConfigValue('crowi', 'security:linkCardEnabled', body.linkCardEnabled);
        }

        const registration: Record<string, unknown> = {};
        if (body.registrationMode !== undefined) registration['security:registrationMode'] = body.registrationMode;
        if (body.registrationWhiteList !== undefined) registration['security:registrationWhiteList'] = sanitizeWhiteList(body.registrationWhiteList);
        if (body.registrationMethods !== undefined) registration[REGISTRATION_METHODS_KEY] = body.registrationMethods;
        if (Object.keys(registration).length > 0) {
          await configService.saveConfig('crowi', registration);
        }

        if (body.htmlSanitizationEnabled !== undefined) {
          await configService.saveConfigValue('crowi', 'security:htmlSanitizationEnabled', body.htmlSanitizationEnabled);
        }

        if (proxies) {
          await configService.saveConfigValue('crowi', 'security:trustedProxyCidrs', proxies.cidrs);
        }
      } catch (err) {
        debug('Error saving security settings:', (err as Error).message);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }

      return c.json(readSecuritySettings(crowi), 200);
    })
    .openapi(adminSecurityRoutes.getTwoFactorRequirementRoute, async (c) => {
      try {
        const requirement = await readRequirement(crowi, c);
        if (!requirement) return c.json(AUTH_REQUIRED_BODY, 401);
        issueCheckCookie(crowi, c);
        return c.json(requirement, 200);
      } catch (err) {
        debug('Error reading the two-factor requirement:', (err as Error).message);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminSecurityRoutes.updateTwoFactorRequirementRoute, async (c) => {
      const { required } = c.req.valid('json');
      try {
        if (required) {
          if (!isAllowedAuthOrigin(crowi, requestOriginOf(c))) return c.json(AUTH_REQUEST_REJECTED_BODY, 403);
          if (getCookie(c, PREAUTH_CHECK_COOKIE) !== PREAUTH_CHECK_VALUE) {
            // Sent again, so that someone who has only just cleared cookies passes on a second try.
            issueCheckCookie(crowi, c);
            return c.json(COOKIE_BLOCKED_BODY, 409);
          }
          const current = await readRequirement(crowi, c);
          if (!current) return c.json(AUTH_REQUIRED_BODY, 401);
          const unmet = (Object.keys(current.conditions) as (keyof TwoFactorRequirementConditions)[]).filter((name) => !current.conditions[name]);
          if (unmet.length > 0) {
            return c.json(
              { error: { code: 'TWO_FACTOR_REQUIREMENT_NOT_MET' as const, message: 'A condition for requiring it is not met', details: { unmet } } },
              409,
            );
          }
        }

        await saveTwoFactorRequirement(crowi, required);
        logger().info('two-factor requirement changed', { actorId: c.get('user')._id.toString(), required });

        const requirement = await readRequirement(crowi, c);
        if (!requirement) return c.json(AUTH_REQUIRED_BODY, 401);
        return c.json(requirement, 200);
      } catch (err) {
        debug('Error saving the two-factor requirement:', (err as Error).message);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    });
};
