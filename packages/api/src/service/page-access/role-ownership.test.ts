import { clearCollections, hexOf, newId } from 'src/test/authorization-fixtures';
import { insertRoleMapping, useAuthDrivers } from 'src/test/role-sync-fixtures';
import { crowi } from 'src/test/setup';
import { isRoleSyncingProvider, readRoleOwnership, readRoleOwnerships, roleSyncingProviderNames } from './role-ownership';

describe('role ownership', () => {
  afterEach(async () => {
    jest.restoreAllMocks();
    await clearCollections('roleexternalkeys');
  });

  it('counts only the rows of registered role-syncing providers: owned by one, conflicted by two, unowned otherwise', async () => {
    useAuthDrivers(crowi, { syncing: ['other', 'fake'], plain: ['plain'] });
    const [owned, conflicted, inert, unmapped] = [newId(), newId(), newId(), newId()];
    await insertRoleMapping(owned, 'fake', 'a');
    await insertRoleMapping(owned, 'fake', 'b');
    await insertRoleMapping(owned, 'plain', 'c');
    await insertRoleMapping(conflicted, 'other', 'd');
    await insertRoleMapping(conflicted, 'fake', 'e');
    await insertRoleMapping(inert, 'plain', 'f');
    await insertRoleMapping(inert, 'unregistered', 'g');

    expect([...roleSyncingProviderNames(crowi)].sort()).toEqual(['fake', 'other']);
    expect(['fake', 'plain', 'unregistered'].map((name) => isRoleSyncingProvider(crowi, name))).toEqual([true, false, false]);
    const ownerships = await readRoleOwnerships(crowi, [owned, conflicted, inert, unmapped]);
    expect(Object.fromEntries(ownerships)).toEqual({
      [hexOf(owned)]: { kind: 'owned', provider: 'fake' },
      [hexOf(conflicted)]: { kind: 'conflicted', providers: ['fake', 'other'] },
      [hexOf(inert)]: { kind: 'unowned' },
      [hexOf(unmapped)]: { kind: 'unowned' },
    });
  });

  it('keeps ownership while the driver is unconfigured and drops it when the driver is no longer registered', async () => {
    const roleId = newId();
    await insertRoleMapping(roleId, 'fake');

    useAuthDrivers(crowi, { syncing: ['fake'] });
    expect(crowi.getPlugins().auth.get('fake')).toMatchObject({ syncsExternalRoles: true });
    expect(await readRoleOwnership(crowi, roleId)).toEqual({ kind: 'owned', provider: 'fake' });

    useAuthDrivers(crowi, {});
    expect(await readRoleOwnership(crowi, roleId)).toEqual({ kind: 'unowned' });
  });
});
