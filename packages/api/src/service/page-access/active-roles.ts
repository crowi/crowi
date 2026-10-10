import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { objectIdHex } from 'src/models/page-access-canonical';
import { readAllActiveRoles } from 'src/models/role';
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

/** Display names of the active Roles `bindings` bind, keyed by Role id. `everyone` and inactive or deleted Roles are left out. */
export async function readBoundRoleNames(crowi: Crowi, bindings: readonly BoundPrincipal[]): Promise<Record<string, string>> {
  return Object.fromEntries((await readActiveRoleNames(crowi, boundIdsOf(bindings, 'role'))).map((role) => [role.id, role.name]));
}

/** Name and username of every user `bindings` bind, keyed by user id, active or not. A deleted user is left out. */
export async function readBoundUserNames(crowi: Crowi, bindings: readonly BoundPrincipal[]): Promise<Record<string, { name: string; username: string }>> {
  const users = await findUserNamesByIds(crowi, boundIdsOf(bindings, 'user'));
  return Object.fromEntries(users.map((user) => [objectIdHex(user.id), { name: user.name, username: user.username }]));
}
