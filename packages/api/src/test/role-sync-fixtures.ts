import type { AuthDriver, OAuth2AuthDriver } from '@crowi/plugin-api';
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { DriverRegistry } from 'src/plugin/registries';
import { collectionOf } from './authorization-fixtures';

/** An unconfigured OAuth2 driver: role ownership depends on registration alone. */
export const fakeAuthDriver = (overrides: Partial<OAuth2AuthDriver> = {}): AuthDriver => ({
  kind: 'oauth2',
  buttonLabel: 'Fake',
  authorizeUrl: 'https://idp.example.com/authorize',
  tokenUrl: 'https://idp.example.com/token',
  scopes: [],
  getClientConfig: () => null,
  fetchProfile: async () => ({ ok: false, reason: 'n/a' }),
  ...overrides,
});

/**
 * Replace the auth registry with one holding exactly these drivers: `syncing` ones declare role sync,
 * `plain` ones do not. A fresh registry each time, since a registration cannot be undone.
 * `jest.restoreAllMocks()` brings the real registry back.
 */
export function useAuthDrivers(crowi: Crowi, { syncing = [], plain = [] }: { syncing?: string[]; plain?: string[] }): void {
  const auth = new DriverRegistry<AuthDriver>('auth');
  for (const name of syncing) auth.register(name, fakeAuthDriver({ syncsExternalRoles: true }), 'test-plugin');
  for (const name of plain) auth.register(name, fakeAuthDriver(), 'test-plugin');
  const registries = crowi.getPlugins();
  jest.spyOn(crowi, 'getPlugins').mockReturnValue({ ...registries, auth });
}

/** A mapping row written directly, past the admin write rules. */
export async function insertRoleMapping(roleId: Types.ObjectId, provider: string, externalId = `${provider}-${roleId.toHexString()}`): Promise<void> {
  await collectionOf('roleexternalkeys').insertOne({ provider, externalId, roleId, createdAt: new Date() });
}
