/**
 * `admin.security` resource: two admin-only endpoints.
 *
 *   GET /admin/security   — read the security:* settings
 *   PUT /admin/security   — persist the fields present in the body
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
import type { SecuritySettings } from '@crowi/api-contract';
import { adminSecurityRoutes } from '@crowi/api-contract';
import Debug from 'debug';

import { hasUsableProvider, REGISTRATION_METHODS_KEY, readRegistrationMethods } from 'src/auth/sign-in-policy';
import type Crowi from 'src/crowi';
import { coerceStringArray, getCrowiConfigNamespace, isHtmlSanitizationEnabled, isLinkCardEnabled, readRegistrationMode } from 'src/util/admin-config';
import { parseTrustedRange } from 'src/util/client-ip';

import type { CrowiRouteApp } from '../../app';
import { createJwtAdminRequired } from '../../middleware/admin';
import { INTERNAL_ERROR_BODY } from '../_helpers/errors';

const debug = Debug('crowi:hono:handlers:admin:security');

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

export const registerAdminSecurityRoutes = (app: CrowiRouteApp, crowi: Crowi) => {
  app.use('/admin/security/*', createJwtAdminRequired(crowi));
  app.use('/admin/security', createJwtAdminRequired(crowi));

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
    });
};
