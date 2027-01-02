import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { guarded, resolveLimit, SnapshotIntegrityError } from 'src/models/authorization-model-support';
import { type LowercaseObjectIdHex, objectIdHex, principalKeyOf } from 'src/models/page-access-canonical';
import { readCurrentPolicyGrants, readCurrentPolicyGrantsForHeads } from 'src/models/page-access-grant';
import { readPolicyHeadsByPrincipals } from 'src/models/page-access-policy';
import { PAGE_TRANSITIONAL_STATUSES } from 'src/models/page';
import type { PagePermissionLevel } from 'src/models/page-permission-level';
import { readActiveRoles, readRoleDeactivationState } from 'src/models/role';
import { countRoleMemberships, readRoleMemberships } from 'src/models/role-membership';
import { findActiveEveryoneManageWitness, hasRoleMembersPrimary } from 'src/models/user-authorization-state';
import type { AuthorizationPageSnapshot } from 'src/service/page-authorization';
import { authorizePagesRead } from 'src/service/page-authorization-read';
import { type RoleOwnership, readRoleOwnership, readRoleOwnerships } from './role-ownership';

const MODULE = 'admin-role-reads';

const USAGE_PAGE_LIMIT = 100;
const USAGE_PAGE_MAX = 200;
const MANAGE_SCAN_PAGE = 100;
const MANAGE_SCAN_PAGES_MAX = 10;

/**
 * What an administrator sees about where one Role is used: the current policy heads that name it, one page
 * of them at a time, each with its health and, for a page-scoped policy, the anchor Page's path when the
 * administrator may read that Page. It is a display read: it issues no deactivation permit, and the delete
 * path makes its own decision with its own preflight.
 */

export type RoleUsageScope = 'root' | { anchorPageId: Types.ObjectId; path: string | null };

export type RoleUsageItem =
  | { health: 'healthy'; policyId: Types.ObjectId; headRevision: LowercaseObjectIdHex; level: PagePermissionLevel; scope: RoleUsageScope }
  | { health: 'unhealthy'; policyId: Types.ObjectId; headRevision: LowercaseObjectIdHex | null; code: string; level: null; scope: RoleUsageScope };

export type AdminRoleUsage =
  | { kind: 'ok'; items: readonly RoleUsageItem[]; next: Types.ObjectId | null; members: boolean }
  | { kind: 'missing' }
  | { kind: 'inactive' };

const PAGE_PROJECTION = {
  _id: 1,
  path: 1,
  redirectTo: 1,
  status: 1,
  creator: 1,
  grant: 1,
  grantedUsers: 1,
  effectiveAccessPolicyId: 1,
  accessGeneration: 1,
  accessPolicyTransition: 1,
  revision: 1,
  currentRevision: 1,
} as const;

/**
 * The anchor Pages a usage page refers to, from the primary, without populating anything. Redirect stubs,
 * Pages mid-transition in either sense, and missing Pages are left out, so the caller shows no path for
 * them rather than following a redirect or naming a Page in motion.
 */
export async function readRoleUsagePages(
  crowi: Crowi,
  anchorPageIds: readonly Types.ObjectId[],
): Promise<readonly (AuthorizationPageSnapshot & { path: string })[]> {
  const unique = [...new Map(anchorPageIds.map((id) => [objectIdHex(id), id])).values()];
  if (unique.length === 0) return Object.freeze([]);
  return guarded(MODULE, async () => {
    const rows = await crowi
      .model('Page')
      .find({ _id: { $in: unique }, redirectTo: null, status: { $nin: PAGE_TRANSITIONAL_STATUSES }, accessPolicyTransition: null })
      .select(PAGE_PROJECTION)
      .read('primary')
      .exec();
    // Hydrated rather than lean: a hydrated Page carries the evidence of its stored row, which a read-level
    // decision needs to refuse a stored reference that only looks like a populated one.
    return Object.freeze(rows.filter((row): row is typeof row & { path: string } => typeof row.path === 'string'));
  });
}

/**
 * One page of the current policy heads naming the Role, each with the level it grants or why the head cannot be
 * verified. No Page is read, so what an administrator may see of the anchors stays with the caller.
 */
export async function readRolePolicyUsePage(crowi: Crowi, input: { roleId: Types.ObjectId; after?: Types.ObjectId; limit: number }) {
  const principalId = objectIdHex(input.roleId);
  const page = await readPolicyHeadsByPrincipals(crowi, {
    principalKeys: [principalKeyOf({ principalType: 'role', principalId })],
    after: input.after,
    limit: input.limit,
  });
  const items: { head: (typeof page.items)[number]; health: { level: PagePermissionLevel } | { code: string } }[] = [];
  for (const head of page.items) {
    try {
      const grants = await readCurrentPolicyGrants(crowi, head);
      const binding = grants.find((g) => g.principalType === 'role' && g.principalId === principalId);
      items.push({ head, health: binding ? { level: binding.level } : { code: 'principal-mismatch' } });
    } catch (err) {
      if (!(err instanceof SnapshotIntegrityError) || err.code === 'scope-mismatch') throw err;
      items.push({ head, health: { code: err.code } });
    }
  }
  return { items, next: page.next };
}

/**
 * One page of the current policies that name an active Role (the protected `everyone` included), in policy
 * id order. A head that cannot be verified is reported as unhealthy with its code and the revision that was
 * captured, never as an empty usage. A scope pair that is not canonical cannot be captured at all and fails
 * the whole read.
 */
export async function readAdminRoleUsage(
  crowi: Crowi,
  input: { roleId: Types.ObjectId; after?: Types.ObjectId; limit?: number; actorId: Types.ObjectId },
): Promise<AdminRoleUsage> {
  const limit = resolveLimit(MODULE, input.limit, { fallback: USAGE_PAGE_LIMIT, max: USAGE_PAGE_MAX });
  const [role] = (await readActiveRoles(crowi, { ids: [input.roleId] })).items;
  if (!role) {
    const state = await readRoleDeactivationState(crowi, input.roleId);
    return state.kind === 'missing' ? { kind: 'missing' } : { kind: 'inactive' };
  }

  const page = await readRolePolicyUsePage(crowi, { roleId: input.roleId, after: input.after, limit });
  const rows = page.items;

  const anchors = rows.map((row) => row.head.anchorPageId).filter((id): id is Types.ObjectId => id !== null);
  const pages = await readRoleUsagePages(crowi, anchors);
  const decisions = pages.length > 0 ? await authorizePagesRead(crowi, pages, input.actorId, 'read') : new Map();
  const readablePath = new Map<string, string>();
  for (const snapshot of pages) {
    if (decisions.get(objectIdHex(snapshot._id)) === 'allow') readablePath.set(objectIdHex(snapshot._id), snapshot.path);
  }

  const items: RoleUsageItem[] = rows.map(({ head, health }) => {
    const scope: RoleUsageScope = head.anchorPageId
      ? { anchorPageId: head.anchorPageId, path: readablePath.get(objectIdHex(head.anchorPageId)) ?? null }
      : 'root';
    if ('level' in health && head.headRevision !== null) {
      return { health: 'healthy', policyId: head._id, headRevision: head.headRevision, level: health.level, scope };
    }
    return { health: 'unhealthy', policyId: head._id, headRevision: head.headRevision, code: 'code' in health ? health.code : 'null-head', level: null, scope };
  });

  const members =
    role.membership === 'implicit-all'
      ? (await findActiveEveryoneManageWitness(crowi, { excludeUserIds: [] })) !== null
      : await hasRoleMembersPrimary(crowi, input.roleId);
  return { kind: 'ok', items: Object.freeze(items), next: page.next, members };
}

/**
 * Whether any current policy gives the Role `manage`. A head that cannot be verified, or more policies than
 * the scan covers, counts as yes: the answer decides how much a confirmation warns about.
 */
async function roleManagesAnyPolicy(crowi: Crowi, roleId: Types.ObjectId): Promise<boolean> {
  const principalId = objectIdHex(roleId);
  const principalKeys = [principalKeyOf({ principalType: 'role', principalId })];
  let after: Types.ObjectId | undefined;
  try {
    for (let scanned = 0; scanned < MANAGE_SCAN_PAGES_MAX; scanned++) {
      const page = await readPolicyHeadsByPrincipals(crowi, { principalKeys, after, limit: MANAGE_SCAN_PAGE });
      for (const outcome of await readCurrentPolicyGrantsForHeads(crowi, page.items)) {
        if (outcome.kind === 'invalid') return true;
        if (outcome.bindings.some((g) => g.principalType === 'role' && g.principalId === principalId && g.level === 'manage')) return true;
      }
      if (!page.next) return false;
      after = page.next;
    }
  } catch (err) {
    if (!(err instanceof SnapshotIntegrityError)) throw err;
  }
  return true;
}

/** What an administrator is shown, and must echo, before a Role's first mapping to a role-syncing provider. */
export async function readRoleMappingConfirmationFacts(crowi: Crowi, roleId: Types.ObjectId): Promise<{ memberCount: number; managesPolicy: boolean }> {
  const [memberCount, managesPolicy] = await Promise.all([countRoleMemberships(crowi, roleId), roleManagesAnyPolicy(crowi, roleId)]);
  return { memberCount, managesPolicy };
}

type ActiveRole = Awaited<ReturnType<typeof readActiveRoles>>['items'][number];

const roleToWire = async (crowi: Crowi, role: ActiveRole, ownership: RoleOwnership) => ({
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
  ownership: ownership.kind === 'conflicted' ? { kind: ownership.kind, providers: [...ownership.providers] } : ownership,
});

/** One page of active Roles in their wire shape, each with its display-only member count and its ownership. */
export async function readAdminRoleList(crowi: Crowi, input: { after?: Types.ObjectId; limit: number }) {
  const page = await readActiveRoles(crowi, { after: input.after, limit: input.limit });
  const ownerships = await readRoleOwnerships(
    crowi,
    page.items.map((role) => role._id),
  );
  const items = await Promise.all(page.items.map((role) => roleToWire(crowi, role, ownerships.get(objectIdHex(role._id)) as RoleOwnership)));
  return { items, next: page.next ? objectIdHex(page.next) : null };
}

/** One active Role in its wire shape, or why there is none. */
export async function readAdminRole(
  crowi: Crowi,
  roleId: Types.ObjectId,
): Promise<{ kind: 'ok'; role: Awaited<ReturnType<typeof roleToWire>> } | { kind: 'missing' } | { kind: 'inactive' }> {
  const [role] = (await readActiveRoles(crowi, { ids: [roleId] })).items;
  if (role) return { kind: 'ok', role: await roleToWire(crowi, role, await readRoleOwnership(crowi, role._id)) };
  return (await readRoleDeactivationState(crowi, roleId)).kind === 'missing' ? { kind: 'missing' } : { kind: 'inactive' };
}

/**
 * One page of a Role's members in their wire shape. A membership outlives its User: a member whose User row is gone
 * keeps its row, with `user: null`.
 */
export async function readAdminRoleMembers(crowi: Crowi, input: { roleId: Types.ObjectId; after?: Types.ObjectId; limit: number }) {
  const page = await readRoleMemberships(crowi, { roleId: input.roleId, after: input.after, limit: input.limit });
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
  return { items, next: page.next ? objectIdHex(page.next) : null };
}

/** A usage page in its wire shape. */
export function adminRoleUsageToWire(usage: Extract<AdminRoleUsage, { kind: 'ok' }>) {
  const items = usage.items.map((item) => {
    const scope = item.scope === 'root' ? ('root' as const) : { anchorPageId: objectIdHex(item.scope.anchorPageId), path: item.scope.path };
    return item.health === 'healthy'
      ? { health: 'healthy' as const, policyId: objectIdHex(item.policyId), headRevision: item.headRevision, level: item.level, scope }
      : { health: 'unhealthy' as const, policyId: objectIdHex(item.policyId), headRevision: item.headRevision, code: item.code, level: null, scope };
  });
  return { items, next: usage.next ? objectIdHex(usage.next) : null, members: usage.members };
}
