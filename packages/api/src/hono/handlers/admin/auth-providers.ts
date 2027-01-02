/**
 * `admin.auth-providers` — the sign-in providers, their group roles, and "sync now" (RFC-0028).
 *
 * Auth: no guard is installed here. Every path is under `/admin/auth/`, which `registerAdminAuthRoutes`
 * guards with `createJwtAdminRequired(crowi)`, so that must be registered first.
 */
import { adminAuthProvidersRoutes } from '@crowi/api-contract';
import { Types } from 'mongoose';

import { listExternalGroupRoles, listFederatedAuthProviders, resolveMemberDirectory } from 'src/auth/external-member-directory';
import {
  countSignInDependencies,
  DISABLED_PROVIDERS_KEY,
  hasUsableProvider,
  isProviderDisabled,
  readDisabledProviders,
  readPasswordSignInScope,
  readRegistrationMethods,
} from 'src/auth/sign-in-policy';
import type Crowi from 'src/crowi';
import { resolvePasskeyCapability } from 'src/service/passkey-capability';
import { canSendPasswordReset } from 'src/service/password-reset-link';
import { runExternalRoleSyncNow } from 'src/service/page-access/external-role-sync-now';
import { createLogger } from 'src/util/logger';

import type { CrowiRouteApp } from '../../app';
import { INTERNAL_ERROR_BODY } from '../_helpers/errors';

const providerNotFoundBody = {
  error: { code: 'NOT_FOUND' as const, message: 'No such sign-in provider' },
};

const logFailure = (operation: string, err: unknown): void => {
  createLogger('crowi:hono:handlers:admin:auth-providers').warn('admin auth provider request failed', {
    operation,
    errorName: err instanceof Error ? err.name : typeof err,
  });
};

const conflictBody = <Code extends 'WOULD_LOCK_OUT_SELF' | 'NO_USABLE_PROVIDER'>(code: Code, message: string) => ({ error: { code, message } });

/** Every registered provider with its switch and the number of people who depend on it. */
async function listProviderRows(crowi: Crowi) {
  const counts = await countSignInDependencies(crowi);
  return listFederatedAuthProviders(crowi).map((provider) => ({
    ...provider,
    enabled: !isProviderDisabled(crowi, provider.name),
    ...(counts.get(provider.name) ?? { linkedUsers: 0, usersWithoutOtherSignIn: 0, usersNeedingSetup: 0 }),
  }));
}

export const registerAdminAuthProvidersRoutes = (app: CrowiRouteApp, crowi: Crowi) =>
  app
    .openapi(adminAuthProvidersRoutes.listAuthProvidersRoute, async (c) => {
      try {
        return c.json(
          {
            items: await listProviderRows(crowi),
            canSendPasswordReset: canSendPasswordReset(crowi),
            passwordSignInScope: readPasswordSignInScope(crowi),
            passkeyAvailable: resolvePasskeyCapability(crowi).available,
          },
          200,
        );
      } catch (err) {
        logFailure('list-providers', err);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminAuthProvidersRoutes.updateAuthProviderRoute, async (c) => {
      const { name } = c.req.valid('param');
      const { enabled } = c.req.valid('json');
      try {
        if (!listFederatedAuthProviders(crowi).some((provider) => provider.name === name)) return c.json(providerNotFoundBody, 404);

        const disabled = readDisabledProviders(crowi);
        const next = enabled ? disabled.filter((entry) => entry !== name) : [...new Set([...disabled, name])];
        if (!enabled && !disabled.includes(name)) {
          const own = await countSignInDependencies(crowi, { userId: c.get('user')._id });
          if ((own.get(name)?.usersWithoutOtherSignIn ?? 0) > 0) {
            return c.json(conflictBody('WOULD_LOCK_OUT_SELF', 'Set a password for your account first: you would have no way to sign in'), 409);
          }
          // Only the change that removes the last provider: an already broken setup must stay repairable.
          if (readRegistrationMethods(crowi) === 'external-only' && hasUsableProvider(crowi, disabled) && !hasUsableProvider(crowi, next)) {
            return c.json(conflictBody('NO_USABLE_PROVIDER', 'Registration is limited to external accounts and this is the last usable provider'), 409);
          }
        }
        await crowi.getConfigService().saveConfigValue('crowi', DISABLED_PROVIDERS_KEY, next);

        const row = (await listProviderRows(crowi)).find((provider) => provider.name === name);
        return row ? c.json(row, 200) : c.json(providerNotFoundBody, 404);
      } catch (err) {
        logFailure('update-provider', err);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminAuthProvidersRoutes.listExternalRolesRoute, async (c) => {
      const { name } = c.req.valid('param');
      try {
        const resolved = resolveMemberDirectory(crowi, name);
        if (resolved.kind === 'unknown-provider') return c.json(providerNotFoundBody, 404);
        if (resolved.kind === 'unavailable') return c.json({ status: 'unavailable' as const, reason: resolved.reason }, 200);
        const list = await listExternalGroupRoles(resolved.directory);
        if (list.kind === 'failed') return c.json({ status: 'failed' as const, reason: list.reason }, 200);
        return c.json({ status: 'ok' as const, roles: [...list.roles] }, 200);
      } catch (err) {
        logFailure('list-external-roles', err);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminAuthProvidersRoutes.createSyncRunRoute, async (c) => {
      const { name } = c.req.valid('param');
      const { after } = c.req.valid('json');
      try {
        const outcome = await runExternalRoleSyncNow(crowi, {
          provider: name,
          actorId: c.get('user')._id,
          after: after === undefined ? undefined : new Types.ObjectId(after),
        });
        if (outcome.kind === 'done') return c.json(outcome.result, 200);
        if (outcome.reason === 'unknown-provider') return c.json(providerNotFoundBody, 404);
        return c.json(
          {
            error: {
              code: 'EXTERNAL_DIRECTORY_UNAVAILABLE' as const,
              message: "The provider's members cannot be looked up, so nothing was changed",
              details: { reason: outcome.reason },
            },
          },
          409,
        );
      } catch (err) {
        logFailure('create-sync-run', err);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    });
