/**
 * The real `@crowi/plugin-discord` against the core seams it relies on: the
 * auth registry's name check for role-syncing drivers, the admin form
 * serializer, and the admin save of its array-valued config field.
 */
import type { AuthDriver, CrowiPlugin, PluginContext } from '@crowi/plugin-api';
import discordPlugin, { DISCORD_DRIVER_NAME, DiscordConfigSchema } from '@crowi/plugin-discord';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import request from 'supertest';
import { formatPluginConfigKey } from './plugin-namespace';
import { DriverRegistry, makeAuthScope } from './registries';
import { serializeConfigSchema } from './schema-serializer';

describe('@crowi/plugin-discord in core', () => {
  it('registers its role-syncing driver through the core auth scope', () => {
    const registry = new DriverRegistry<AuthDriver>('auth');

    discordPlugin.registerAuth?.(makeAuthScope(registry, discordPlugin.name), {} as PluginContext);

    expect(registry.get(DISCORD_DRIVER_NAME)).toMatchObject({ kind: 'oauth2', syncsExternalRoles: true });
  });

  it('serializes each config field to the admin form input it needs', () => {
    const kinds = Object.fromEntries(serializeConfigSchema(DiscordConfigSchema).map((field) => [field.name, field.kind]));

    expect(kinds).toEqual({
      clientId: 'string',
      clientSecret: 'secret',
      guildId: 'string',
      botToken: 'secret',
      requiredRoleIds: 'string-array',
    });
  });

  describe('PUT /api/admin/plugins/config', () => {
    type LoadedPluginsAccess = { loadedPlugins: readonly CrowiPlugin[] };

    const guildId = '123456789012345678';
    const requiredRoleIds = ['12345678901234567', '234567890123456789'];
    let adminToken: string;
    let originalLoadedPlugins: readonly CrowiPlugin[];

    const loadedPluginsAccess = () => crowi.pluginManager as unknown as LoadedPluginsAccess;
    const configKey = (field: string) => formatPluginConfigKey(discordPlugin.name, field);
    const putConfig = (values: Record<string, unknown>) =>
      request(app).put('/api/admin/plugins/config').query({ name: discordPlugin.name }).set(authHeaders(adminToken)).send({ values });

    beforeAll(async () => {
      const admin = await createTestUser({
        name: 'Discord Plugin Admin',
        username: 'discordPluginAdmin',
        email: 'discord-plugin-admin@example.com',
        admin: true,
      });
      adminToken = admin.accessToken;
      originalLoadedPlugins = loadedPluginsAccess().loadedPlugins;
      loadedPluginsAccess().loadedPlugins = [...originalLoadedPlugins, discordPlugin];
    });

    afterAll(async () => {
      loadedPluginsAccess().loadedPlugins = originalLoadedPlugins;
      const Config = crowi.model('Config');
      await Config.deleteByParams('crowi', configKey('guildId'));
      await Config.deleteByParams('crowi', configKey('requiredRoleIds'));
      await crowi.getConfigService().load();
    });

    it('round-trips the required role IDs as the same string array', async () => {
      // No client credentials: the post-save verification answers without calling Discord.
      const fetchSpy = jest.spyOn(globalThis, 'fetch');

      const res = await putConfig({ guildId, requiredRoleIds });

      expect(res.status).toBe(200);
      expect(res.body.verificationResults).toEqual([{ plugin: discordPlugin.name, status: 'failed', reason: 'auth-failed' }]);
      expect(fetchSpy).not.toHaveBeenCalled();

      await crowi.getConfigService().load();
      expect(crowi.getConfig().crowi[configKey('requiredRoleIds')]).toEqual(requiredRoleIds);
      expect(crowi.getConfig().crowi[configKey('guildId')]).toBe(guildId);
    });

    it('rejects a server ID that is not a snowflake', async () => {
      const res = await putConfig({ guildId: '123' });

      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('PLUGIN_CONFIG_VALIDATION_FAILED');
    });
  });
});
