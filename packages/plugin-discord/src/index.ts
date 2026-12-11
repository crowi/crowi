import { type CrowiPlugin, createOAuth2Driver, type PluginContext } from '@crowi/plugin-api';
import { z } from 'zod/v3';
import { DISCORD_AUTHORIZE_URL, DISCORD_TOKEN_URL, fetchDiscordProfile, SNOWFLAKE_PATTERN } from './discord-api';
import { verifyDiscordClientCredentials } from './verify';

export { type DiscordFetch, type DiscordRejectReason, fetchDiscordProfile, SNOWFLAKE_PATTERN, sanitizeDisplayName } from './discord-api';
export { verifyDiscordClientCredentials } from './verify';

/**
 * The driver slug. Fixed: it is stored in every `UserIdentity.provider` and
 * names the provider whose roles are synced, so changing it would orphan both.
 */
export const DISCORD_DRIVER_NAME = 'discord';

/** `guilds.members.read` is what lets the user's own token read their membership and roles. */
const DISCORD_SCOPES = ['identify', 'email', 'guilds.members.read'] as const;

/** The number of roles one Discord server can have. */
const MAX_REQUIRED_ROLE_IDS = 250;

export const DiscordConfigSchema = z
  .object({
    clientId: z.string().trim().describe('Discord application client ID from the Discord Developer Portal').default(''),
    clientSecret: z.string().trim().describe('@sensitive Discord application client secret from the Discord Developer Portal').default(''),
    guildId: z
      .string()
      .trim()
      .regex(/^(?:[0-9]{17,20})?$/)
      .describe('ID of the Discord server whose members may sign in')
      .default(''),
    botToken: z.string().trim().describe('@sensitive Optional bot token of the same application; not used for sign-in').default(''),
    // Elements must stay a plain `ZodString` (no `refine` / `transform`): the
    // admin form only offers its one-per-line input for an array of strings.
    requiredRoleIds: z
      .array(z.string().trim().regex(SNOWFLAKE_PATTERN))
      .max(MAX_REQUIRED_ROLE_IDS)
      .describe('When set, only members holding at least one of these role IDs may sign in')
      .default([]),
  })
  .strict();

export type DiscordConfig = z.infer<typeof DiscordConfigSchema>;

/** `ctx.config()` throws on a stored value the schema rejects; that must read as "not configured". */
function readDiscordConfig(ctx: PluginContext): DiscordConfig | null {
  try {
    return ctx.config<DiscordConfig>();
  } catch {
    return null;
  }
}

function readClientConfig(ctx: PluginContext): { clientId: string; clientSecret: string } | null {
  const config = readDiscordConfig(ctx);
  if (!config?.clientId || !config.clientSecret || !SNOWFLAKE_PATTERN.test(config.guildId)) return null;
  return { clientId: config.clientId, clientSecret: config.clientSecret };
}

export const plugin: CrowiPlugin = {
  name: '@crowi/plugin-discord',
  version: '0.1.0-rc.0',

  configSchema: DiscordConfigSchema,

  configAtomicGroups: [{ name: 'clientCredentials', keys: ['clientId', 'clientSecret'], sensitive: true }],

  adminPlacement: { section: 'platform', label: 'Discord' },

  configI18n: {
    ja: {
      clientId: { label: 'クライアント ID', description: 'Discord Developer Portal の application のクライアント ID。' },
      clientSecret: { label: 'クライアントシークレット', description: 'Discord Developer Portal で発行したクライアントシークレット。' },
      guildId: { label: 'サーバー ID', description: 'サインインを許可する Discord サーバーの ID (17〜20 桁の数字)。' },
      botToken: { label: 'Bot トークン', description: '任意。同じ application の bot トークン。サインインには使いません。' },
      requiredRoleIds: {
        label: '必須ロール ID',
        description: '1 行に 1 つ。指定すると、いずれかのロールを持つメンバーだけがサインインできます。',
      },
    },
    en: {
      clientId: { label: 'Client ID', description: 'Client ID of your application in the Discord Developer Portal.' },
      clientSecret: { label: 'Client secret', description: 'Client secret issued in the Discord Developer Portal.' },
      guildId: { label: 'Server ID', description: 'ID of the Discord server whose members may sign in (17 to 20 digits).' },
      botToken: { label: 'Bot token', description: 'Optional. The bot token of the same application. Not used for sign-in.' },
      requiredRoleIds: {
        label: 'Required role IDs',
        description: 'One per line. When set, only members holding at least one of these roles can sign in.',
      },
    },
  },

  verifyConfig: async (snapshot, options) => {
    let credentials: { clientId: string; clientSecret: string };
    try {
      credentials = snapshot.config<DiscordConfig>();
    } catch {
      return { status: 'failed', reason: 'unknown' };
    }
    return verifyDiscordClientCredentials(credentials, options, { fetch: globalThis.fetch });
  },

  registerAuth: (registry, ctx) => {
    registry.register(
      DISCORD_DRIVER_NAME,
      createOAuth2Driver({
        buttonLabel: 'Discord',
        authorizeUrl: DISCORD_AUTHORIZE_URL,
        tokenUrl: DISCORD_TOKEN_URL,
        scopes: [...DISCORD_SCOPES],
        pkce: true,
        syncsExternalRoles: true,
        getClientConfig: () => readClientConfig(ctx),
        fetchProfile: async (tokens) => {
          const config = readDiscordConfig(ctx);
          return fetchDiscordProfile(
            { accessToken: tokens.accessToken, guildId: config?.guildId ?? '', requiredRoleIds: config?.requiredRoleIds ?? [] },
            { fetch: globalThis.fetch },
          );
        },
      }),
    );
  },
};

export default plugin;
