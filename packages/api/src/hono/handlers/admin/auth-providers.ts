/**
 * `admin.auth-providers` — the sign-in providers, their group roles, and "sync now" (RFC-0028).
 *
 * Auth: no guard is installed here. Every path is under `/admin/auth/`, which `registerAdminAuthRoutes`
 * guards with `createJwtAdminRequired(crowi)`, so that must be registered first.
 */
import { adminAuthProvidersRoutes } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import { Types } from 'mongoose';

import { listExternalGroupRoles, listFederatedAuthProviders, resolveMemberDirectory } from 'src/auth/external-member-directory';
import type Crowi from 'src/crowi';
import { runExternalRoleSyncNow } from 'src/service/page-access/external-role-sync-now';
import { createLogger } from 'src/util/logger';

import type { CrowiHonoBindings } from '../../app';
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

export const registerAdminAuthProvidersRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi) =>
  app
    .openapi(adminAuthProvidersRoutes.listAuthProvidersRoute, async (c) => {
      try {
        return c.json({ items: listFederatedAuthProviders(crowi) }, 200);
      } catch (err) {
        logFailure('list-providers', err);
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
