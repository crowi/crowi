import type { AuthDriver, FeedChannelDirectory, FeedDigestDriver } from '@crowi/plugin-api';

import { EXTERNAL_KEY_PROVIDER } from 'src/service/page-access/admin-operations';

import { DriverRegistry, makeAuthScope, makeFeedChannelScope, makeFeedDigestScope } from './registries';

const driver: AuthDriver = {
  kind: 'oauth2',
  buttonLabel: 'OAuth2',
  authorizeUrl: 'https://idp.example.com/authorize',
  tokenUrl: 'https://idp.example.com/token',
  scopes: [],
  getClientConfig: () => null,
  fetchProfile: async () => ({ ok: false, reason: 'n/a' }),
};
const roleSyncingDriver: AuthDriver = { ...driver, syncsExternalRoles: true };

const accepted = ['discord', '0', 'a-b', 'a'.repeat(50)];
const refused = ['Discord', 'a'.repeat(51), '', '-discord', 'dis_cord', 'discord.example'];

function setup() {
  const registry = new DriverRegistry<AuthDriver>('auth');
  return { registry, scope: makeAuthScope(registry, 'test-plugin') };
}

describe('makeAuthScope — role-syncing driver names', () => {
  it.each(refused)('refuses a role-syncing driver named %j', (name) => {
    const { registry, scope } = setup();
    expect(() => scope.register(name, roleSyncingDriver)).toThrow(`Plugin 'test-plugin' tried to register auth driver '${name}'`);
    expect(registry.has(name)).toBe(false);
  });

  it.each(accepted)('registers a role-syncing driver named %j, which an external-key mapping also accepts', (name) => {
    const { registry, scope } = setup();
    scope.register(name, roleSyncingDriver);
    expect(registry.get(name)).toBe(roleSyncingDriver);
    expect(name).toMatch(EXTERNAL_KEY_PROVIDER);
  });

  it.each(refused)('leaves the name %j of a driver without role sync unchecked', (name) => {
    const { registry, scope } = setup();
    scope.register(name, driver);
    expect(registry.get(name)).toBe(driver);
  });
});

describe('makeFeedDigestScope', () => {
  const digestDriver: FeedDigestDriver = { sendDigest: async () => ({ ok: true }) };

  it('registers by target name and refuses a second driver for it', () => {
    const registry = new DriverRegistry<FeedDigestDriver>('feed digest');
    makeFeedDigestScope(registry, 'first').register('slack', digestDriver);
    expect(registry.get('slack')).toBe(digestDriver);
    expect(() => makeFeedDigestScope(registry, 'second').register('slack', digestDriver)).toThrow("'first' already did");
  });
});

describe('makeFeedChannelScope', () => {
  const directory: FeedChannelDirectory = {
    listChannels: async () => ({ ok: true, channels: [], truncated: false, privateChannels: 'included' }),
    resolveChannel: async () => ({ ok: false, code: 'not-selectable' }),
    inspectChannel: async () => ({ ok: false, code: 'transient' }),
  };

  it('registers by target name and refuses a second directory for it', () => {
    const registry = new DriverRegistry<FeedChannelDirectory>('feed channel');
    makeFeedChannelScope(registry, 'first').register('slack', directory);
    expect(registry.get('slack')).toBe(directory);
    expect(() => makeFeedChannelScope(registry, 'second').register('slack', directory)).toThrow("'first' already did");
  });
});
