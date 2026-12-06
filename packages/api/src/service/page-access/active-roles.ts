import type { PrincipalNames } from '@crowi/api-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { objectIdHex } from 'src/models/page-access-canonical';
import { readAllActiveRoles, readEveryoneRole } from 'src/models/role';
import { findUserNamesByIds } from 'src/models/user';
import { readUserAuthorizationState } from 'src/models/user-authorization-state';

export type NamedRole = { id: string; name: string };

/** The active Roles among `ids`, by id and display name. Inactive or deleted ids are left out. */
export async function readActiveRoleNames(crowi: Crowi, ids: readonly Types.ObjectId[]): Promise<NamedRole[]> {
  return (await readAllActiveRoles(crowi, ids))
    .filter((role) => role.membership !== 'implicit-all')
    .map((role) => ({ id: objectIdHex(role._id), name: role.displayName }));
}

/** The active Roles `userId` is an explicit member of, by display name. `everyone` is implicit and never listed. */
export async function readOwnRoleNames(crowi: Crowi, userId: Types.ObjectId): Promise<NamedRole[]> {
  const state = await readUserAuthorizationState(crowi, userId);
  const roles = await readActiveRoleNames(crowi, state.roleIds);
  return roles.sort((a, b) => a.name.localeCompare(b.name));
}

type BoundPrincipal = { principalType: string; principalId: string };

const boundIdsOf = (bindings: readonly BoundPrincipal[], principalType: 'role' | 'user'): Types.ObjectId[] => {
  const ids = new Set(bindings.filter((b) => b.principalType === principalType && Types.ObjectId.isValid(b.principalId)).map((b) => b.principalId));
  return [...ids].map((id) => new Types.ObjectId(id));
};

/** Name and username of each of `ids`, keyed by user id, active or not. A deleted user is left out. Never an email. */
export async function readUserNames(crowi: Crowi, ids: readonly Types.ObjectId[]): Promise<PrincipalNames['userNames']> {
  const users = await findUserNamesByIds(crowi, ids);
  return Object.fromEntries(users.map((user) => [objectIdHex(user.id), { name: user.name, username: user.username }]));
}

/**
 * Names for the principals `principals` bind: the active Roles by display name (`everyone` and inactive or deleted
 * Roles left out), the users by name and username (a deleted user left out), and the `everyone` Role's id. `null` when
 * there is no `everyone` Role to name.
 */
export async function readPrincipalNames(crowi: Crowi, principals: readonly BoundPrincipal[]): Promise<PrincipalNames | null> {
  const [everyone, roles, userNames] = await Promise.all([
    readEveryoneRole(crowi),
    readActiveRoleNames(crowi, boundIdsOf(principals, 'role')),
    readUserNames(crowi, boundIdsOf(principals, 'user')),
  ]);
  if (!everyone) return null;
  return { everyoneRoleId: objectIdHex(everyone._id), roleNames: Object.fromEntries(roles.map((role) => [role.id, role.name])), userNames };
}
