/**
 * `admin.roles` — Role administration over the authorization operation service.
 *
 * Reads go to the sanctioned model reads; every mutation is handed to the operation service with the
 * request's `Idempotency-Key`, and its outcome is mapped to a response: the stored success (first response and
 * same-key replay alike), a first refusal with its details, a replayed refusal as a code-only 409, a 202
 * for a change whose invalidation is not accepted yet, or a 409 while the same key is still in progress.
 *
 * Auth: `createJwtAdminRequired(crowi)` on `/admin/roles/*` and the bare `/admin/roles` — web-session admins only.
 */
import { adminRolesRoutes } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import { objectIdHex } from 'src/models/page-access-canonical';
import { readActiveRoles, readRoleDeactivationState } from 'src/models/role';
import { findRoleExternalKey, type RoleExternalKeyEntry, readRoleExternalKeys } from 'src/models/role-external-key';
import type { ExternalKeyAction } from 'src/models/role-external-key-write-state';
import { countRoleMemberships, readRoleMemberships } from 'src/models/role-membership';
import {
  createAdminAuthorizationDispatcher,
  EXTERNAL_KEY_PROVIDER,
  runMembershipChange,
  runRoleDelete,
  runRoleWrite,
} from 'src/service/page-access/admin-operations';
import { readAdminRoleUsage } from 'src/service/page-access/admin-role-reads';
import type { AuthorizationOperationDispatcher } from 'src/service/page-access/authorization-operations';
import { createLogger } from 'src/util/logger';

import type { CrowiHonoBindings } from '../../app';
import { createJwtAdminRequired } from '../../middleware/admin';
import {
  adminOperationContext,
  createAdminGuard,
  errorBody,
  invalidFieldNames,
  isScopeMismatch,
  nextIdOf,
  readIdempotencyKey,
  readObjectId,
  readPageQuery,
  reply,
  respondToOperation,
  scopeMismatch,
  validationError,
} from '../_helpers/admin-authorization';

const logger = () => createLogger('crowi:hono:handlers:admin:roles');

const EXTERNAL_ID = /^[\x21-\x7e]+$/;
const trimAsciiSpaces = (value: string): string => value.replace(/^ +| +$/g, '');

/**
 * An external identity pair from a body or a query: both strings, only leading and trailing ASCII spaces
 * trimmed, then checked as they are — no case folding, no Unicode normalization. Returns the invalid field
 * names instead of the values.
 */
function readExternalKeyPair(raw: { provider?: unknown; externalId?: unknown }): { pair: { provider: string; externalId: string } } | { invalid: string[] } {
  const invalid: string[] = [];
  const provider = typeof raw.provider === 'string' ? trimAsciiSpaces(raw.provider) : null;
  const externalId = typeof raw.externalId === 'string' ? trimAsciiSpaces(raw.externalId) : null;
  if (provider === null || provider.length < 1 || provider.length > 64 || !EXTERNAL_KEY_PROVIDER.test(provider)) invalid.push('provider');
  if (externalId === null || externalId.length < 1 || externalId.length > 256 || !EXTERNAL_ID.test(externalId)) invalid.push('externalId');
  if (invalid.length > 0 || provider === null || externalId === null) return { invalid };
  return { pair: { provider, externalId } };
}

const optionalRoleValues = (body: { description?: string; color?: string | null; order?: number }) => ({
  ...(body.description !== undefined ? { description: body.description } : {}),
  ...(body.color !== undefined ? { color: body.color } : {}),
  ...(body.order !== undefined ? { order: body.order } : {}),
});

const externalKeyToWire = (entry: RoleExternalKeyEntry) => ({
  id: objectIdHex(entry.id),
  provider: entry.provider,
  externalId: entry.externalId,
  roleId: objectIdHex(entry.roleId),
  createdAt: entry.createdAt.toISOString(),
});

export const registerAdminRolesRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(
  app: E,
  crowi: Crowi,
  dispatcher: AuthorizationOperationDispatcher = createAdminAuthorizationDispatcher(crowi),
) => {
  app.use('/admin/roles/*', createJwtAdminRequired(crowi));
  app.use('/admin/roles', createJwtAdminRequired(crowi));

  const contextOf = (c: Context<CrowiHonoBindings>, idempotencyKey: string) => adminOperationContext(c, dispatcher, idempotencyKey);

  const guard = createAdminGuard(logger, 'admin roles request failed');

  const writeExternalKey = async (
    c: Context<CrowiHonoBindings>,
    action: ExternalKeyAction,
    rawRoleId: string,
    body: { provider?: unknown; externalId?: unknown },
  ): Promise<never> => {
    const key = readIdempotencyKey(c);
    const roleId = readObjectId(rawRoleId);
    const parsed = readExternalKeyPair(body);
    const invalid = [...invalidFieldNames({ 'idempotency-key': key, id: roleId }), ...('invalid' in parsed ? parsed.invalid : [])];
    if (invalid.length > 0 || !key || !roleId || 'invalid' in parsed) return validationError(c, invalid);
    return respondToOperation(c, await runRoleWrite(crowi, contextOf(c, key), { action, roleId, pair: parsed.pair }));
  };

  return app
    .openapi(adminRolesRoutes.listRolesRoute, async (c) =>
      guard(c, async () => {
        const { limit, after } = readPageQuery(c.req.valid('query'));
        if (limit === null || after === null) return validationError(c, invalidFieldNames({ limit, after }));
        const page = await readActiveRoles(crowi, { after, limit });
        const items = await Promise.all(
          page.items.map(async (role) => ({
            id: objectIdHex(role._id),
            displayName: role.displayName,
            normalizedName: role.normalizedName,
            description: role.description,
            color: role.color,
            order: role.order,
            membership: role.membership,
            protected: role.protected,
            status: 'active' as const,
            memberCount: await countRoleMemberships(crowi, role._id),
          })),
        );
        return reply(c, { items, next: nextIdOf(page.next) }, 200);
      }),
    )
    .openapi(adminRolesRoutes.lookupRoleExternalKeyRoute, async (c) =>
      guard(c, async () => {
        const parsed = readExternalKeyPair(c.req.valid('query'));
        if ('invalid' in parsed) return validationError(c, parsed.invalid);
        const entry = await findRoleExternalKey(crowi, parsed.pair);
        return reply(c, { item: entry ? externalKeyToWire(entry) : null }, 200);
      }),
    )
    .openapi(adminRolesRoutes.createRoleRoute, async (c) =>
      guard(c, async () => {
        const key = readIdempotencyKey(c);
        if (!key) return validationError(c, ['idempotency-key']);
        const body = c.req.valid('json');
        return respondToOperation(
          c,
          await runRoleWrite(crowi, contextOf(c, key), {
            action: 'create',
            values: {
              displayName: body.displayName,
              ...optionalRoleValues(body),
            },
          }),
        );
      }),
    )
    .openapi(adminRolesRoutes.updateRoleRoute, async (c) =>
      guard(c, async () => {
        const key = readIdempotencyKey(c);
        const roleId = readObjectId(c.req.valid('param').id);
        const body = c.req.valid('json');
        const renaming = body.displayName !== undefined;
        const invalid = [
          ...invalidFieldNames({ 'idempotency-key': key, id: roleId }),
          ...(renaming && body.expectedNormalizedName === undefined ? ['expectedNormalizedName'] : []),
        ];
        if (invalid.length > 0 || !key || !roleId) return validationError(c, invalid);
        return respondToOperation(
          c,
          await runRoleWrite(crowi, contextOf(c, key), {
            action: 'update',
            roleId,
            ...(renaming ? { expectedNormalizedName: body.expectedNormalizedName } : {}),
            values: {
              ...(renaming ? { displayName: body.displayName } : {}),
              ...optionalRoleValues(body),
            },
          }),
        );
      }),
    )
    .openapi(adminRolesRoutes.deleteRoleRoute, async (c) =>
      guard(c, async () => {
        const key = readIdempotencyKey(c);
        const roleId = readObjectId(c.req.valid('param').id);
        if (!key || !roleId) return validationError(c, invalidFieldNames({ 'idempotency-key': key, id: roleId }));
        return respondToOperation(c, await runRoleDelete(crowi, contextOf(c, key), { roleId }));
      }),
    )
    .openapi(adminRolesRoutes.listRoleMembersRoute, async (c) =>
      guard(c, async () => {
        const roleId = readObjectId(c.req.valid('param').id);
        const { limit, after } = readPageQuery(c.req.valid('query'));
        if (!roleId || limit === null || after === null) return validationError(c, invalidFieldNames({ id: roleId, limit, after }));
        if ((await readRoleDeactivationState(crowi, roleId)).kind === 'missing') return reply(c, errorBody('NOT_FOUND'), 404);
        const page = await readRoleMemberships(crowi, { roleId, after, limit });
        // A membership outlives its User: a member whose User row is gone keeps its row, with `user: null`.
        const users = await crowi
          .model('User')
          .find({ _id: { $in: page.items.map((item) => item.userId) } })
          .select('_id username name status')
          .lean<{ _id: Types.ObjectId; username: string; name: string; status: number }[]>()
          .exec();
        const byId = new Map(users.map((u) => [objectIdHex(u._id), u]));
        const items = page.items.map((item) => {
          const user = byId.get(objectIdHex(item.userId));
          return {
            userId: objectIdHex(item.userId),
            actorGeneration: item.actorGeneration,
            user: user ? { _id: objectIdHex(user._id), username: user.username, name: user.name, status: user.status } : null,
          };
        });
        return reply(c, { items, next: nextIdOf(page.next) }, 200);
      }),
    )
    .openapi(adminRolesRoutes.addRoleMemberRoute, async (c) =>
      guard(c, async () => {
        const key = readIdempotencyKey(c);
        const roleId = readObjectId(c.req.valid('param').id);
        const userId = readObjectId(c.req.valid('json').userId);
        if (!key || !roleId || !userId) return validationError(c, invalidFieldNames({ 'idempotency-key': key, id: roleId, userId }));
        return respondToOperation(c, await runMembershipChange(crowi, contextOf(c, key), { action: 'add', roleId, userId }));
      }),
    )
    .openapi(adminRolesRoutes.removeRoleMemberRoute, async (c) =>
      guard(c, async () => {
        const key = readIdempotencyKey(c);
        const params = c.req.valid('param');
        const roleId = readObjectId(params.id);
        const userId = readObjectId(params.userId);
        if (!key || !roleId || !userId) return validationError(c, invalidFieldNames({ 'idempotency-key': key, id: roleId, userId }));
        const body = (c.req.valid('json') ?? {}) as { confirmDestructive?: boolean; confirmationDigest?: string };
        return respondToOperation(
          c,
          await runMembershipChange(crowi, contextOf(c, key), {
            action: 'remove',
            roleId,
            userId,
            ...(body.confirmDestructive !== undefined ? { confirmDestructive: body.confirmDestructive } : {}),
            ...(body.confirmationDigest !== undefined ? { confirmationDigest: body.confirmationDigest } : {}),
          }),
        );
      }),
    )
    .openapi(adminRolesRoutes.getRoleUsageRoute, async (c) =>
      guard(c, async () => {
        const roleId = readObjectId(c.req.valid('param').id);
        const { limit, after } = readPageQuery(c.req.valid('query'));
        if (!roleId || limit === null || after === null) return validationError(c, invalidFieldNames({ id: roleId, limit, after }));
        let usage: Awaited<ReturnType<typeof readAdminRoleUsage>>;
        try {
          usage = await readAdminRoleUsage(crowi, { roleId, after, limit, actorId: c.get('user')._id as Types.ObjectId });
        } catch (err) {
          if (isScopeMismatch(err)) return scopeMismatch(c, { roleId: objectIdHex(roleId) });
          throw err;
        }
        if (usage.kind === 'missing') return reply(c, errorBody('NOT_FOUND'), 404);
        if (usage.kind === 'inactive') return reply(c, errorBody('ROLE_INACTIVE'), 409);
        const items = usage.items.map((item) => {
          const scope = item.scope === 'root' ? ('root' as const) : { anchorPageId: objectIdHex(item.scope.anchorPageId), path: item.scope.path };
          return item.health === 'healthy'
            ? { health: 'healthy' as const, policyId: objectIdHex(item.policyId), headRevision: item.headRevision, level: item.level, scope }
            : { health: 'unhealthy' as const, policyId: objectIdHex(item.policyId), headRevision: item.headRevision, code: item.code, level: null, scope };
        });
        return reply(c, { items, next: nextIdOf(usage.next), members: usage.members }, 200);
      }),
    )
    .openapi(adminRolesRoutes.listRoleExternalKeysRoute, async (c) =>
      guard(c, async () => {
        const roleId = readObjectId(c.req.valid('param').id);
        const { limit, after } = readPageQuery(c.req.valid('query'));
        if (!roleId || limit === null || after === null) return validationError(c, invalidFieldNames({ id: roleId, limit, after }));
        if ((await readRoleDeactivationState(crowi, roleId)).kind === 'missing') return reply(c, errorBody('NOT_FOUND'), 404);
        const page = await readRoleExternalKeys(crowi, { roleId, after, limit });
        return reply(c, { items: page.items.map(externalKeyToWire), next: nextIdOf(page.next) }, 200);
      }),
    )
    .openapi(adminRolesRoutes.setRoleExternalKeyRoute, async (c) =>
      guard(c, () => writeExternalKey(c, 'external-key.set', c.req.valid('param').id, c.req.valid('json'))),
    )
    .openapi(adminRolesRoutes.unsetRoleExternalKeyRoute, async (c) =>
      guard(c, () => writeExternalKey(c, 'external-key.unset', c.req.valid('param').id, c.req.valid('json'))),
    );
};
