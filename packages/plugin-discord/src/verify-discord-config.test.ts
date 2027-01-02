import { verifyDiscordConfig } from './member-directory';
import { fakeFetch, json } from './test/fake-fetch';

const GUILD_ID = '123456789012345678';
const TOKEN_URL = 'https://discord.com/api/oauth2/token';
const ROLES_URL = `https://discord.com/api/v10/guilds/${GUILD_ID}/roles`;
const CONFIG = { clientId: 'client-id', clientSecret: 'client-secret', guildId: GUILD_ID, botToken: 'bot-token', requiredRoleIds: [] };

async function verify(config: typeof CONFIG, tokenAnswer: () => Response) {
  const { fetch, requests } = fakeFetch({ [TOKEN_URL]: tokenAnswer, [ROLES_URL]: json({}, 403) });
  const result = await verifyDiscordConfig(config, { timeoutMs: 10_000 }, { fetch });
  return { result, urls: requests.map((request) => request.url) };
}

describe('verifyDiscordConfig', () => {
  it('stops at a failed client check without calling the bot API', async () => {
    await expect(verify(CONFIG, json({}, 401))).resolves.toStrictEqual({ result: { status: 'failed', reason: 'auth-failed' }, urls: [TOKEN_URL] });
  });

  it('returns the client result when there is no bot token', async () => {
    await expect(verify({ ...CONFIG, botToken: '' }, json({ access_token: 'x' }))).resolves.toStrictEqual({
      result: { status: 'ok' },
      urls: [TOKEN_URL],
    });
  });

  it('returns the bot result when both can be checked', async () => {
    await expect(verify(CONFIG, json({ access_token: 'x' }))).resolves.toStrictEqual({
      result: { status: 'failed', reason: 'auth-failed' },
      urls: [TOKEN_URL, ROLES_URL],
    });
  });
});
