import { hexOf, makeRole } from 'src/test/authorization-fixtures';
import { insertRoleMapping, useAuthDrivers } from 'src/test/role-sync-fixtures';
import { crowi } from 'src/test/setup';
import { readAdminRole, readAdminRoleList } from './admin-role-reads';
import * as roleOwnership from './role-ownership';

it('says on every Role who manages its members, reading ownership once per page', async () => {
  useAuthDrivers(crowi, { syncing: ['discord', 'github'], plain: ['google'] });
  const owned = await makeRole(crowi, 'owned');
  const conflicted = await makeRole(crowi, 'conflicted');
  const unowned = await makeRole(crowi, 'unowned');
  await insertRoleMapping(owned, 'discord');
  await insertRoleMapping(conflicted, 'github');
  await insertRoleMapping(conflicted, 'discord');
  await insertRoleMapping(unowned, 'google');
  const expected = {
    [hexOf(owned)]: { kind: 'owned', provider: 'discord' },
    [hexOf(conflicted)]: { kind: 'conflicted', providers: ['discord', 'github'] },
    [hexOf(unowned)]: { kind: 'unowned' },
  };
  const reads = jest.spyOn(roleOwnership, 'readRoleOwnerships');

  const list = await readAdminRoleList(crowi, { limit: 100 });

  expect(reads).toHaveBeenCalledTimes(1);
  expect(Object.fromEntries(list.items.filter((role) => role.id in expected).map((role) => [role.id, role.ownership]))).toEqual(expected);
  for (const roleId of [owned, conflicted, unowned]) {
    expect(await readAdminRole(crowi, roleId)).toMatchObject({ kind: 'ok', role: { ownership: expected[hexOf(roleId)] } });
  }
  jest.restoreAllMocks();
});
