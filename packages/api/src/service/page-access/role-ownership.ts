/**
 * Which role-syncing provider owns a Role (RFC-0028 §8). Ownership is never stored: every check reads the
 * Role's external-key rows and the auth driver registry.
 */
import type { Types } from 'mongoose';
import { isRoleSyncingDriver } from 'src/auth/external-roles';
import type Crowi from 'src/crowi';
import { objectIdHex } from 'src/models/page-access-canonical';
import { readRoleMappingProviders } from 'src/models/role-external-key';

/** `providers` of a conflicted Role are in lexicographic order. */
export type RoleOwnership = { kind: 'unowned' } | { kind: 'owned'; provider: string } | { kind: 'conflicted'; providers: readonly string[] };

/**
 * Decided by registration alone, not by whether the driver is configured: clearing a provider's settings
 * must not silently hand its Roles back to manual editing.
 */
export function roleSyncingProviderNames(crowi: Crowi): ReadonlySet<string> {
  const { auth } = crowi.getPlugins();
  return new Set(
    auth
      .list()
      .map(({ driverName }) => driverName)
      .filter((name) => isRoleSyncingDriver(auth.get(name))),
  );
}

export function isRoleSyncingProvider(crowi: Crowi, provider: string): boolean {
  return isRoleSyncingDriver(crowi.getPlugins().auth.get(provider));
}

/** The ownership of each of `roleIds`, keyed by Role id hex. */
export async function readRoleOwnerships(crowi: Crowi, roleIds: readonly Types.ObjectId[]): Promise<Map<string, RoleOwnership>> {
  const syncing = roleSyncingProviderNames(crowi);
  const mapped = syncing.size > 0 ? await readRoleMappingProviders(crowi, roleIds) : new Map<string, ReadonlySet<string>>();
  return new Map(
    roleIds.map((roleId) => {
      const key = objectIdHex(roleId);
      const owners = [...(mapped.get(key) ?? [])].filter((provider) => syncing.has(provider)).sort();
      return [key, ownershipOf(owners)];
    }),
  );
}

export async function readRoleOwnership(crowi: Crowi, roleId: Types.ObjectId): Promise<RoleOwnership> {
  return (await readRoleOwnerships(crowi, [roleId])).get(objectIdHex(roleId)) as RoleOwnership;
}

function ownershipOf(owners: string[]): RoleOwnership {
  if (owners.length === 0) return { kind: 'unowned' };
  return owners.length === 1 ? { kind: 'owned', provider: owners[0] } : { kind: 'conflicted', providers: owners };
}
