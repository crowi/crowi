/**
 * `admin.password-sign-in` — whether only administrators may sign in with a password.
 *
 * Auth: no guard is installed here. Every path is under `/admin/auth/`, which `registerAdminAuthRoutes`
 * guards with `createJwtAdminRequired(crowi)`, so that must be registered first.
 */
import { adminPasswordSignInRoutes, type PasswordSignInScope, type PasswordSignInStatusResponse } from '@crowi/api-contract';

import {
  countAdminsWithoutPassword,
  countUsersWithoutSignInMethod,
  hasUsableProvider,
  PASSWORD_SIGN_IN_SCOPE_KEY,
  readPasswordSignInScope,
  readRegistrationMethods,
  REGISTRATION_METHODS_KEY,
} from 'src/auth/sign-in-policy';
import type Crowi from 'src/crowi';
import { tryAppendSecurityEvent } from 'src/models/security-event';
import { resolvePasskeyCapability } from 'src/service/passkey-capability';
import { canSendPasswordReset } from 'src/service/password-reset-link';
import { createLogger } from 'src/util/logger';

import type { CrowiRouteApp } from '../../app';
import { INTERNAL_ERROR_BODY } from '../_helpers/errors';

const logFailure = (operation: string, err: unknown): void => {
  createLogger('crowi:hono:handlers:admin:password-sign-in').warn('admin password sign-in request failed', {
    operation,
    errorName: err instanceof Error ? err.name : typeof err,
  });
};

async function readPasswordSignInStatus(crowi: Crowi): Promise<PasswordSignInStatusResponse> {
  const scope = readPasswordSignInScope(crowi);
  const [usersWithoutSignInMethod, adminsWithoutPassword] = await Promise.all([countUsersWithoutSignInMethod(crowi), countAdminsWithoutPassword(crowi)]);
  const usableProvider = hasUsableProvider(crowi);
  const passkeyAvailable = resolvePasskeyCapability(crowi).available;
  return {
    scope,
    canEnable: (usableProvider || passkeyAvailable) && adminsWithoutPassword === 0,
    hasUsableProvider: usableProvider,
    passkeyAvailable,
    usersWithoutSignInMethod,
    adminsWithoutPassword,
    canSendPasswordReset: canSendPasswordReset(crowi),
  };
}

/** `undefined` for a stored value that cannot be read, so that saving over it repairs it. */
function storedScope(crowi: Crowi): PasswordSignInScope | undefined {
  try {
    return readPasswordSignInScope(crowi);
  } catch {
    return undefined;
  }
}

type ScopeUpdate = { kind: 'unchanged' } | { kind: 'saved' } | { kind: 'refused'; code: 'NO_USABLE_SIGN_IN_METHOD' | 'ADMIN_PASSWORD_REQUIRED' };

async function updatePasswordSignInScope(crowi: Crowi, scope: PasswordSignInScope): Promise<ScopeUpdate> {
  const current = storedScope(crowi);
  const configService = crowi.getConfigService();

  if (scope === 'all') {
    if (current === 'all') return { kind: 'unchanged' };
    await configService.saveConfig('crowi', { [PASSWORD_SIGN_IN_SCOPE_KEY]: 'all' });
    return { kind: 'saved' };
  }

  if (current === 'admins-only' && readRegistrationMethods(crowi) === 'external-only') return { kind: 'unchanged' };
  // Conditions guard the switch only: repairing the registration methods must not be refused because an
  // administrator has lost a password since.
  if (current !== 'admins-only') {
    if (!hasUsableProvider(crowi) && !resolvePasskeyCapability(crowi).available) return { kind: 'refused', code: 'NO_USABLE_SIGN_IN_METHOD' };
    if ((await countAdminsWithoutPassword(crowi)) > 0) return { kind: 'refused', code: 'ADMIN_PASSWORD_REQUIRED' };
  }
  // Both keys in one call; a partial failure is repaired by saving `admins-only` again.
  await configService.saveConfig('crowi', { [PASSWORD_SIGN_IN_SCOPE_KEY]: 'admins-only', [REGISTRATION_METHODS_KEY]: 'external-only' });
  return { kind: 'saved' };
}

const REFUSALS = {
  NO_USABLE_SIGN_IN_METHOD: 'Neither an external account nor a passkey can be used to sign in',
  ADMIN_PASSWORD_REQUIRED: 'Every active administrator needs a password first',
} as const;

export const registerAdminPasswordSignInRoutes = (app: CrowiRouteApp, crowi: Crowi) =>
  app
    .openapi(adminPasswordSignInRoutes.getPasswordSignInRoute, async (c) => {
      try {
        return c.json(await readPasswordSignInStatus(crowi), 200);
      } catch (err) {
        logFailure('read', err);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminPasswordSignInRoutes.updatePasswordSignInRoute, async (c) => {
      const { scope } = c.req.valid('json');
      try {
        const update = await updatePasswordSignInScope(crowi, scope);
        if (update.kind === 'refused') return c.json({ error: { code: update.code, message: REFUSALS[update.code] } }, 409);
        if (update.kind === 'saved') {
          const actorId = c.get('user')._id;
          await tryAppendSecurityEvent(crowi, {
            kind: scope === 'all' ? 'password_sign_in.all_enabled' : 'password_sign_in.admins_only_enabled',
            userId: actorId,
            actorId,
            outcome: 'succeeded',
          });
        }
        return c.json(await readPasswordSignInStatus(crowi), 200);
      } catch (err) {
        logFailure('update', err);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    });
