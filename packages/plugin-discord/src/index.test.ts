import {
  type AuthDriver,
  type AuthRegistry,
  getExternalRolesAnnotation,
  type OAuth2AuthDriver,
  type PluginConfigVerificationSnapshot,
  type PluginContext,
} from '@crowi/plugin-api';
import { DiscordConfigSchema, plugin } from './index';

const GUILD_ID = '123456789012345678';
const FIELDS = ['clientId', 'clientSecret', 'guildId', 'botToken', 'requiredRoleIds'] as const;
const CONFIGURED = { clientId: 'id', clientSecret: 'secret', guildId: GUILD_ID, botToken: '', requiredRoleIds: [] };

function register(readConfig: () => unknown): { name: string; driver: OAuth2AuthDriver } {
  const registered: { name: string; driver: AuthDriver }[] = [];
  const registry: AuthRegistry = { register: (name, driver) => registered.push({ name, driver }) };
  plugin.registerAuth?.(registry, { config: readConfig } as unknown as PluginContext);

  expect(registered).toHaveLength(1);
  const [{ name, driver }] = registered;
  return { name, driver: driver as OAuth2AuthDriver };
}

describe('@crowi/plugin-discord', () => {
  describe('plugin declaration', () => {
    it('declares its npm name and its admin placement', () => {
      expect(plugin.name).toBe('@crowi/plugin-discord');
      expect(plugin.adminPlacement).toStrictEqual({ section: 'platform', label: 'Discord' });
    });

    it.each(['ja', 'en'])('ships a %s label and description for every field', (locale) => {
      for (const field of FIELDS) {
        expect(plugin.configI18n?.[locale]?.[field]?.label).toBeTruthy();
        expect(plugin.configI18n?.[locale]?.[field]?.description).toBeTruthy();
      }
    });

    it('stores the client ID and secret together as one encrypted group', () => {
      expect(plugin.configAtomicGroups).toEqual([{ name: 'clientCredentials', keys: ['clientId', 'clientSecret'], sensitive: true }]);
    });
  });

  describe('config schema', () => {
    it('defaults every field, so an unconfigured install parses', () => {
      expect(DiscordConfigSchema.parse({})).toEqual({ clientId: '', clientSecret: '', guildId: '', botToken: '', requiredRoleIds: [] });
    });

    it('trims surrounding whitespace', () => {
      expect(
        DiscordConfigSchema.parse({
          clientId: ' id \n',
          clientSecret: ' secret ',
          guildId: ` ${GUILD_ID} `,
          botToken: ' bot ',
          requiredRoleIds: [` ${GUILD_ID} `],
        }),
      ).toEqual({ clientId: 'id', clientSecret: 'secret', guildId: GUILD_ID, botToken: 'bot', requiredRoleIds: [GUILD_ID] });
    });

    it('rejects unknown fields', () => {
      expect(DiscordConfigSchema.safeParse({ extra: 'x' }).success).toBe(false);
    });

    it.each([
      ['empty', '', true],
      ['17 digits', '1'.repeat(17), true],
      ['20 digits', '1'.repeat(20), true],
      ['16 digits', '1'.repeat(16), false],
      ['21 digits', '1'.repeat(21), false],
      ['letters', 'a'.repeat(18), false],
    ])('validates a server ID that is %s', (_label, guildId, valid) => {
      expect(DiscordConfigSchema.safeParse({ guildId }).success).toBe(valid);
    });

    it('accepts at most 250 required role IDs, each a snowflake', () => {
      expect(DiscordConfigSchema.safeParse({ requiredRoleIds: Array(250).fill(GUILD_ID) }).success).toBe(true);
      expect(DiscordConfigSchema.safeParse({ requiredRoleIds: Array(251).fill(GUILD_ID) }).success).toBe(false);
      expect(DiscordConfigSchema.safeParse({ requiredRoleIds: [GUILD_ID, 'admin'] }).success).toBe(false);
      expect(DiscordConfigSchema.safeParse({ requiredRoleIds: [''] }).success).toBe(false);
    });

    it('marks only the client secret and the bot token @sensitive', () => {
      const sensitive = FIELDS.filter((field) => DiscordConfigSchema.shape[field].description?.startsWith('@sensitive'));

      expect(sensitive).toEqual(['clientSecret', 'botToken']);
    });
  });

  describe('driver registration', () => {
    it('registers one role-syncing OAuth 2.0 driver with PKCE under `discord`', () => {
      const { name, driver } = register(() => CONFIGURED);

      expect(name).toBe('discord');
      expect(driver).toMatchObject({
        kind: 'oauth2',
        buttonLabel: 'Discord',
        authorizeUrl: 'https://discord.com/oauth2/authorize',
        tokenUrl: 'https://discord.com/api/oauth2/token',
        scopes: ['identify', 'email', 'guilds.members.read'],
        pkce: true,
        syncsExternalRoles: true,
      });
      expect(driver.iconUrl).toBeUndefined();
    });

    it('offers a member directory that follows the saved bot token', () => {
      let config: unknown = CONFIGURED;
      const { driver } = register(() => config);

      expect(driver.memberDirectory?.isConfigured()).toBe(false);
      config = { ...CONFIGURED, botToken: 'bot' };
      expect(driver.memberDirectory?.isConfigured()).toBe(true);
    });

    it('marks the required roles as role IDs of its own driver', () => {
      expect(getExternalRolesAnnotation(DiscordConfigSchema.shape.requiredRoleIds)).toEqual({ provider: 'discord' });
    });

    it('is enabled only while the client ID, secret and server ID are all usable, read on every request', () => {
      let config: unknown = CONFIGURED;
      const { driver } = register(() => config);

      expect(driver.getClientConfig()).toStrictEqual({ clientId: 'id', clientSecret: 'secret' });
      for (const incomplete of [{ clientId: '' }, { clientSecret: '' }, { guildId: '' }, { guildId: '123' }]) {
        config = { ...CONFIGURED, ...incomplete };
        expect(driver.getClientConfig()).toBeNull();
      }
    });

    it('treats a stored config that fails validation as not configured instead of throwing', async () => {
      const { driver } = register(() => {
        throw new Error('config validation failed');
      });

      expect(driver.getClientConfig()).toBeNull();
      await expect(driver.fetchProfile({ accessToken: 'token' })).resolves.toStrictEqual({ ok: false, reason: 'discord-guild-not-configured' });
    });
  });

  describe('network access', () => {
    // `src/test/no-network.ts` replaces `globalThis.fetch` with one that throws.
    let fetchSpy: jest.SpyInstance;

    beforeEach(() => {
      fetchSpy = jest.spyOn(globalThis, 'fetch');
    });

    afterEach(() => {
      fetchSpy.mockRestore();
    });

    it('signs in through the global fetch', async () => {
      const { driver } = register(() => CONFIGURED);

      await expect(driver.fetchProfile({ accessToken: 'token' })).resolves.toStrictEqual({ ok: false, reason: 'discord-user-request-failed' });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('verifies the saved config through the global fetch', async () => {
      const snapshot = { config: () => CONFIGURED } as unknown as PluginConfigVerificationSnapshot;

      await expect(plugin.verifyConfig?.(snapshot, { timeoutMs: 10_000 })).resolves.toStrictEqual({ status: 'failed', reason: 'unreachable' });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });
});
