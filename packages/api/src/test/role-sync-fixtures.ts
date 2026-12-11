import type { AuthDriver, ExternalMemberDirectory, OAuth2AuthDriver } from '@crowi/plugin-api';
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
 * Replace the auth registry with one holding exactly these drivers. A fresh registry each time, since a
 * registration cannot be undone. `jest.restoreAllMocks()` brings the real registry back.
 */
export function useAuthRegistry(crowi: Crowi, drivers: Record<string, AuthDriver>): void {
  const auth = new DriverRegistry<AuthDriver>('auth');
  for (const [name, driver] of Object.entries(drivers)) auth.register(name, driver, 'test-plugin');
  const registries = crowi.getPlugins();
  jest.spyOn(crowi, 'getPlugins').mockReturnValue({ ...registries, auth });
}

/** `useAuthRegistry` with `syncing` drivers, which declare role sync, and `plain` ones, which do not. */
export function useAuthDrivers(crowi: Crowi, { syncing = [], plain = [] }: { syncing?: string[]; plain?: string[] }): void {
  useAuthRegistry(
    crowi,
    Object.fromEntries([...syncing.map((name) => [name, fakeAuthDriver({ syncsExternalRoles: true })]), ...plain.map((name) => [name, fakeAuthDriver()])]),
  );
}

/** A configured member directory whose group reads fine and has no members. */
export const fakeMemberDirectory = (overrides: Partial<ExternalMemberDirectory> = {}): ExternalMemberDirectory => ({
  isConfigured: () => true,
  lookupMember: async () => ({ kind: 'not-a-member' }),
  listRoles: async () => ({ kind: 'ok', roles: [] }),
  ...overrides,
});

/** A mapping row written directly, past the admin write rules. */
export async function insertRoleMapping(roleId: Types.ObjectId, provider: string, externalId = `${provider}-${roleId.toHexString()}`): Promise<void> {
  await collectionOf('roleexternalkeys').insertOne({ provider, externalId, roleId, createdAt: new Date() });
}
