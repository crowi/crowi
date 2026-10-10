import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { objectIdHex } from 'src/models/page-access-canonical';
import { readActiveRoles } from 'src/models/role';
import { readUserAuthorizationState } from 'src/models/user-authorization-state';

export type NamedRole = { id: string; name: string };

/** The active Roles among `ids`, by id and display name. Inactive or deleted ids are left out. */
export async function readActiveRoleNames(crowi: Crowi, ids: readonly Types.ObjectId[]): Promise<NamedRole[]> {
  if (ids.length === 0) return [];
  const named: NamedRole[] = [];
  let after: Types.ObjectId | undefined;
  do {
    const page = await readActiveRoles(crowi, { ids, after });
    for (const role of page.items) {
      if (role.membership === 'implicit-all') continue;
      named.push({ id: objectIdHex(role._id), name: role.displayName });
    }
    after = page.next ?? undefined;
  } while (after);
  return named;
}

/** The active Roles `userId` is an explicit member of, by display name. `everyone` is implicit and never listed. */
export async function readOwnRoleNames(crowi: Crowi, userId: Types.ObjectId): Promise<NamedRole[]> {
  const state = await readUserAuthorizationState(crowi, userId);
  const roles = await readActiveRoleNames(crowi, state.roleIds);
  return roles.sort((a, b) => a.name.localeCompare(b.name));
}
