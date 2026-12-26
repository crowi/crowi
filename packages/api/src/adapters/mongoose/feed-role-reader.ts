import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { objectIdHex } from 'src/models/page-access-canonical';
import { readAllActiveRoles } from 'src/models/role';
import { readRoleMembersByRoleIdsPrimary } from 'src/models/user-authorization-state';
import type { FeedRoleReader, FeedVisibleRole } from 'src/service/feed-role-reader';
import { readOwnRoleNames } from 'src/service/page-access/active-roles';
import { isActiveAdminPrimary } from 'src/service/page-access/pointer-operation';
import { readRequestAuthority } from 'src/service/page-authorization-evaluator';

const byNameThenId = (a: FeedVisibleRole, b: FeedVisibleRole): number => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);

/** Every active Role a user can be a member of (`everyone` is implicit). */
async function readAllSelectableRoles(crowi: Crowi): Promise<FeedVisibleRole[]> {
  return (await readAllActiveRoles(crowi))
    .filter((role) => role.membership === 'explicit')
    .map((role) => ({ id: objectIdHex(role._id), name: role.displayName }));
}

export const createFeedRoleReader = (crowi: Crowi): FeedRoleReader => ({
  readCatalog: async ({ actorId, hasRolesReadScope }) => {
    if (readRequestAuthority(crowi).mode !== 'model') return { available: false, roles: [] };
    const userId = new Types.ObjectId(actorId);
    // The authentication read may come from a secondary, so administrator status is re-read from the primary.
    const seesEveryRole = hasRolesReadScope && (await isActiveAdminPrimary(crowi, userId));
    const roles = seesEveryRole ? await readAllSelectableRoles(crowi) : await readOwnRoleNames(crowi, userId);
    return { available: true, roles: roles.sort(byNameThenId) };
  },
  readViewerRoleIds: async (userId) => {
    // Without the policy model a stored Role matches nobody, as it cannot be selected either.
    if (readRequestAuthority(crowi).mode !== 'model') return [];
    return (await readOwnRoleNames(crowi, new Types.ObjectId(userId))).map((role) => role.id);
  },
  readMembers: async (roleIds) => {
    const members = new Map<string, string[]>(roleIds.map((id) => [id, []]));
    const rows = await readRoleMembersByRoleIdsPrimary(
      crowi,
      roleIds.map((id) => new Types.ObjectId(id)),
    );
    for (const { roleId, userId } of rows) members.get(objectIdHex(roleId))?.push(objectIdHex(userId));
    return members;
  },
});
