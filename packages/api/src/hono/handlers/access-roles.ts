/**
 * `access.roles` — read-only Role routes for an active admin holding the explicit `roles:read` scope, whatever the
 * credential (Web session, PAT or OAuth token). The raw `/admin/roles` routes stay Web-session-only; these never
 * dispatch to them. Every route reads state only and answers `409 POLICY_MODEL_REQUIRED` under legacy authority.
 */
import { getAccessRoleRoute, getAccessRoleUsageRoute, getAccessUserRolesRoute, listAccessRoleMembersRoute, listAccessRolesRoute } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import { objectIdHex } from 'src/models/page-access-canonical';
import { readEveryoneRole, readRoleDeactivationState } from 'src/models/role';
import { readOwnRoleNames } from 'src/service/page-access/active-roles';
import { adminRoleUsageToWire, readAdminRole, readAdminRoleList, readAdminRoleMembers, readAdminRoleUsage } from 'src/service/page-access/admin-role-reads';
import { readActiveUserPrimary, readRequestAuthority } from 'src/service/page-authorization-evaluator';
import { createLogger } from 'src/util/logger';

import type { CrowiHonoBindings } from '../app';
import { createJwtAuth } from '../middleware/auth';
import { applyScope } from '../middleware/require-scope';
import { createAdminGuard, errorBody, isScopeMismatch, readPageQuery, reply, scopeMismatch } from './_helpers/admin-authorization';
import { refuseUnlessRolesReader } from './_helpers/access-read-gate';

const logger = () => createLogger('crowi:hono:handlers:access-roles');

const POLICY_MODEL_REQUIRED_BODY = {
  error: { code: 'POLICY_MODEL_REQUIRED' as const, message: 'Page access policies are not in effect on this server yet' as const },
};
const USER_NOT_FOUND_BODY = { error: { code: 'USER_NOT_FOUND' as const, message: 'User not found' as const } };

export const registerAccessRoleRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi) => {
  // `/access-roles/*` also matches the bare `/access-roles`.
  app.use('/access-roles/*', createJwtAuth(crowi));
  applyScope(app, listAccessRolesRoute, 'roles:read');
  applyScope(app, getAccessUserRolesRoute, 'roles:read');
  applyScope(app, getAccessRoleRoute, 'roles:read');
  applyScope(app, getAccessRoleUsageRoute, 'roles:read');
  applyScope(app, listAccessRoleMembersRoute, 'roles:read');

  const guard = createAdminGuard(logger, 'access roles request failed');

  /** Scope and admin first, then the authority mode, then the reader: the order every route answers refusals in. */
  const gated = (c: Context<CrowiHonoBindings>, run: () => Promise<never>): Promise<never> =>
    guard(c, async () => {
      const refusal = refuseUnlessRolesReader(c);
      if (refusal) return refusal as never;
      if (readRequestAuthority(crowi).mode !== 'model') return c.json(POLICY_MODEL_REQUIRED_BODY, 409) as never;
      return run();
    });

  const notFound = (c: Context) => reply(c, errorBody('NOT_FOUND'), 404);
  const inactive = (c: Context) => reply(c, errorBody('ROLE_INACTIVE'), 409);

  return app
    .openapi(listAccessRolesRoute, async (c) =>
      gated(c, async () => {
        const { limit, after } = readPageQuery(c.req.valid('query'));
        return reply(c, await readAdminRoleList(crowi, { after: after ?? undefined, limit: limit ?? 100 }), 200);
      }),
    )
    .openapi(getAccessUserRolesRoute, async (c) =>
      gated(c, async () => {
        const userId = new Types.ObjectId(c.req.valid('param').userId);
        if (!(await readActiveUserPrimary(crowi, userId))) return c.json(USER_NOT_FOUND_BODY, 404) as never;
        const [roles, everyone] = await Promise.all([readOwnRoleNames(crowi, userId), readEveryoneRole(crowi)]);
        return reply(
          c,
          { userId: objectIdHex(userId), roles, implicitRoles: everyone ? [{ id: objectIdHex(everyone._id), name: everyone.displayName }] : [] },
          200,
        );
      }),
    )
    .openapi(getAccessRoleRoute, async (c) =>
      gated(c, async () => {
        const result = await readAdminRole(crowi, new Types.ObjectId(c.req.valid('param').roleId));
        if (result.kind === 'missing') return notFound(c);
        if (result.kind === 'inactive') return inactive(c);
        return reply(c, { role: result.role }, 200);
      }),
    )
    .openapi(getAccessRoleUsageRoute, async (c) =>
      gated(c, async () => {
        const roleId = new Types.ObjectId(c.req.valid('param').roleId);
        const { limit, after } = readPageQuery(c.req.valid('query'));
        let usage: Awaited<ReturnType<typeof readAdminRoleUsage>>;
        try {
          usage = await readAdminRoleUsage(crowi, {
            roleId,
            after: after ?? undefined,
            limit: limit ?? 100,
            actorId: c.get('user')._id as Types.ObjectId,
          });
        } catch (err) {
          if (isScopeMismatch(err)) return scopeMismatch(c, { roleId: objectIdHex(roleId) });
          throw err;
        }
        if (usage.kind === 'missing') return notFound(c);
        if (usage.kind === 'inactive') return inactive(c);
        return reply(c, adminRoleUsageToWire(usage), 200);
      }),
    )
    .openapi(listAccessRoleMembersRoute, async (c) =>
      gated(c, async () => {
        const roleId = new Types.ObjectId(c.req.valid('param').roleId);
        const { limit, after } = readPageQuery(c.req.valid('query'));
        // The raw admin members read lists an inactive Role too, so the state is decided here before paging.
        const state = await readRoleDeactivationState(crowi, roleId);
        if (state.kind === 'missing') return notFound(c);
        if (state.kind === 'inactive') return inactive(c);
        return reply(c, await readAdminRoleMembers(crowi, { roleId, after: after ?? undefined, limit: limit ?? 100 }), 200);
      }),
    );
};
