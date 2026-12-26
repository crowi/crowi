import type { ExternalDirectoryFailureReason, ExternalMemberLookup } from '@crowi/plugin-api';
import { createDiscordMemberDirectory, DISCORD_UNKNOWN_GUILD, DISCORD_UNKNOWN_MEMBER, type DiscordDirectoryConfig, verifyDiscordBot } from './member-directory';
import { fakeFetch, json, text, throws, timesOut } from './test/fake-fetch';

const GUILD_ID = '123456789012345678';
const USER_ID = '223456789012345678';
const ROLE_A = '323456789012345678';
const ROLE_B = '423456789012345678';
const BOT_TOKEN = 'secret-bot-token';
const MEMBER_URL = `https://discord.com/api/v10/guilds/${GUILD_ID}/members/${USER_ID}`;
const ROLES_URL = `https://discord.com/api/v10/guilds/${GUILD_ID}/roles`;
const CONFIG: DiscordDirectoryConfig = { guildId: GUILD_ID, botToken: BOT_TOKEN, requiredRoleIds: [] };

type Answer = () => Response;

/** Answers each request in turn, repeating the last one. */
function inTurn(...answers: Answer[]): Answer {
  let calls = 0;
  return () => answers[Math.min(calls++, answers.length - 1)]();
}

function setup(answer: Answer, config: DiscordDirectoryConfig | null = CONFIG) {
  const { fetch, requests } = fakeFetch({ [MEMBER_URL]: answer, [ROLES_URL]: answer });
  const sleep = jest.fn(async (_ms: number) => {});
  return { directory: createDiscordMemberDirectory(() => config, { fetch, sleep }), fetch, requests, sleep };
}

const member = (roles: unknown, pending?: unknown) => json({ roles, ...(pending === undefined ? {} : { pending }) });
const role = (id: string, name: string, position: number) => ({ id, name, position });
const rateLimited = (retryAfter: unknown) => json({ retry_after: retryAfter, message: 'You are being rate limited.' }, 429);

const FAILURES: [string, Answer, ExternalDirectoryFailureReason][] = [
  ['401', json({ message: '401: Unauthorized' }, 401), 'auth-failed'],
  ['403', json({ message: 'Missing Access', code: 50001 }, 403), 'auth-failed'],
  ['404 for an unknown server', json({ code: DISCORD_UNKNOWN_GUILD }, 404), 'resource-missing'],
  ['404 without a code', text('not found', 404), 'resource-missing'],
  ['500', text('error', 500), 'unreachable'],
  ['503', text('unavailable', 503), 'unreachable'],
  ['a network failure', throws(new TypeError('fetch failed')), 'unreachable'],
  ['a timeout', timesOut(), 'unreachable'],
  ['an unlisted status', json({}, 400), 'unknown'],
];

describe('createDiscordMemberDirectory', () => {
  describe('lookupMember', () => {
    it('asks as the bot and reports every role of the member in order', async () => {
      const { directory, requests } = setup(member([ROLE_B, ROLE_A, '7']));

      await expect(directory.lookupMember(USER_ID)).resolves.toStrictEqual({ kind: 'member', externalRoles: [ROLE_B, ROLE_A, '7'], gate: 'admitted' });
      expect(requests).toEqual([
        { url: MEMBER_URL, method: 'GET', headers: { authorization: `Bot ${BOT_TOKEN}`, accept: 'application/json' }, body: undefined },
      ]);
    });

    it.each<[string, string[], string[], boolean | undefined, 'admitted' | 'required-role-missing' | 'pending']>([
      ['no role is required', [], [], undefined, 'admitted'],
      ['screening is complete', [], [ROLE_A], false, 'admitted'],
      ['screening is not complete', [], [ROLE_A], true, 'pending'],
      ['one required role is held', [ROLE_A, ROLE_B], [ROLE_B], undefined, 'admitted'],
      ['no required role is held', [ROLE_A], [ROLE_B], undefined, 'required-role-missing'],
      ['no required role is held and screening is not complete', [ROLE_A], [], true, 'required-role-missing'],
      ['a required role is held but screening is not complete', [ROLE_A], [ROLE_A], true, 'pending'],
    ])('gates a member when %s', async (_label, requiredRoleIds, roles, pending, gate) => {
      const { directory } = setup(member(roles, pending), { ...CONFIG, requiredRoleIds });

      await expect(directory.lookupMember(USER_ID)).resolves.toStrictEqual({ kind: 'member', externalRoles: roles, gate });
    });

    it.each([
      ['roles that are not an array', json({ roles: ROLE_A })],
      ['a role that is not a decimal string', member([ROLE_A, 'admin'])],
      ['a role that is not a string', member([1])],
      ['a non-boolean pending', member([], 'yes')],
      ['a body that is not JSON', text('<html>')],
    ])('fails as malformed on %s', async (_label, answer) => {
      const { directory } = setup(answer);

      await expect(directory.lookupMember(USER_ID)).resolves.toStrictEqual({ kind: 'failed', reason: 'malformed' });
    });

    it('reports not-a-member only for Discord’s unknown-member answer', async () => {
      const { directory } = setup(json({ message: 'Unknown Member', code: DISCORD_UNKNOWN_MEMBER }, 404));

      await expect(directory.lookupMember(USER_ID)).resolves.toStrictEqual({ kind: 'not-a-member' });
    });

    it.each(FAILURES)('fails on %s', async (_label, answer, reason) => {
      const { directory, requests } = setup(answer);

      await expect(directory.lookupMember(USER_ID)).resolves.toStrictEqual({ kind: 'failed', reason });
      expect(requests).toHaveLength(1);
    });

    it.each(['', 'abc', '../roles'])('does not call Discord for the user ID %p', async (userId) => {
      const { directory, requests } = setup(member([]));

      await expect(directory.lookupMember(userId)).resolves.toStrictEqual({ kind: 'failed', reason: 'malformed' });
      expect(requests).toHaveLength(0);
    });
  });

  describe('rate limits', () => {
    it('waits as long as asked and retries once', async () => {
      const { directory, requests, sleep } = setup(inTurn(rateLimited(1.5), member([ROLE_A])));

      await expect(directory.lookupMember(USER_ID)).resolves.toMatchObject({ kind: 'member', externalRoles: [ROLE_A] });
      expect(sleep.mock.calls).toEqual([[1500]]);
      expect(requests).toHaveLength(2);
    });

    it('gives up when the retry is rate limited too', async () => {
      const { directory, requests, sleep } = setup(rateLimited(2));

      await expect(directory.lookupMember(USER_ID)).resolves.toStrictEqual({ kind: 'failed', reason: 'rate-limited' });
      expect(sleep).toHaveBeenCalledTimes(1);
      expect(requests).toHaveLength(2);
    });

    it.each([
      ['longer than two seconds', rateLimited(2.1)],
      ['not a number', rateLimited('1')],
      ['absent', text('slow down', 429)],
    ])('does not wait when retry_after is %s', async (_label, answer) => {
      const { directory, requests, sleep } = setup(answer);

      await expect(directory.listRoles()).resolves.toStrictEqual({ kind: 'failed', reason: 'rate-limited' });
      expect(sleep).not.toHaveBeenCalled();
      expect(requests).toHaveLength(1);
    });

    it('reads the answer to the retry like any other', async () => {
      const { directory } = setup(inTurn(rateLimited(0), json({ code: DISCORD_UNKNOWN_MEMBER }, 404)));

      await expect(directory.lookupMember(USER_ID)).resolves.toStrictEqual({ kind: 'not-a-member' });
    });
  });

  describe('listRoles', () => {
    it('drops @everyone and sorts by position, then by ID', async () => {
      const { directory, requests } = setup(
        json([role(GUILD_ID, '@everyone', 0), role(ROLE_B, 'B', 1), role(ROLE_A, 'A', 1), role('523456789012345678', 'Top', 9)]),
      );

      await expect(directory.listRoles()).resolves.toStrictEqual({
        kind: 'ok',
        roles: [
          { id: '523456789012345678', name: 'Top' },
          { id: ROLE_A, name: 'A' },
          { id: ROLE_B, name: 'B' },
        ],
      });
      expect(requests.map((request) => request.url)).toEqual([ROLES_URL]);
    });

    it.each([
      ['surrounding whitespace', '  Editors  ', 'Editors'],
      ['control characters', 'Edi\u0000to\nrs\u007f', 'Editors'],
      ['bidirectional controls', '‮Editors⁦⁩‪', 'Editors'],
      ['100 astral emoji', '😀'.repeat(100), '😀'.repeat(100)],
      ['101 astral emoji', '😀'.repeat(101), '😀'.repeat(100)],
      ['nothing left after cleaning', ' ‮ ', ROLE_A],
    ])('cleans a name with %s', async (_label, raw, name) => {
      const { directory } = setup(json([role(ROLE_A, raw, 1)]));

      await expect(directory.listRoles()).resolves.toStrictEqual({ kind: 'ok', roles: [{ id: ROLE_A, name }] });
    });

    it.each([
      ['a body that is not a list', json({ roles: [] })],
      ['a role without a name', json([{ id: ROLE_A }])],
      ['a role whose ID is not a string', json([{ id: 1, name: 'A' }])],
      ['a body that is not JSON', text('<html>')],
    ])('fails as malformed on %s', async (_label, answer) => {
      const { directory } = setup(answer);

      await expect(directory.listRoles()).resolves.toStrictEqual({ kind: 'failed', reason: 'malformed' });
    });

    it.each([
      ...FAILURES,
      ['404 for an unknown member', json({ code: DISCORD_UNKNOWN_MEMBER }, 404), 'resource-missing'] as const,
    ])('fails on %s', async (_label, answer, reason) => {
      const { directory } = setup(answer);

      await expect(directory.listRoles()).resolves.toStrictEqual({ kind: 'failed', reason });
    });
  });

  describe('without usable settings', () => {
    it.each<[string, DiscordDirectoryConfig | null]>([
      ['the config cannot be read', null],
      ['there is no bot token', { ...CONFIG, botToken: '' }],
      ['the server ID is not set', { ...CONFIG, guildId: '' }],
      ['the server ID is not a snowflake', { ...CONFIG, guildId: '123' }],
    ])('is unconfigured and calls nothing when %s', async (_label, config) => {
      const { directory, requests } = setup(member([]), config);
      const notConfigured = { kind: 'failed', reason: 'not-configured' };

      expect(directory.isConfigured()).toBe(false);
      await expect(directory.lookupMember(USER_ID)).resolves.toStrictEqual(notConfigured);
      await expect(directory.listRoles()).resolves.toStrictEqual(notConfigured);
      expect(requests).toHaveLength(0);
    });

    it('reads the config on every call, so a saved change applies at once', () => {
      let config: DiscordDirectoryConfig = { ...CONFIG, botToken: '' };
      const directory = createDiscordMemberDirectory(() => config, { fetch: globalThis.fetch });

      expect(directory.isConfigured()).toBe(false);
      config = CONFIG;
      expect(directory.isConfigured()).toBe(true);
    });
  });

  it('never returns or logs the token, the response body or Discord’s error text', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug', 'trace'] as const).map((method) => jest.spyOn(console, method));
    const results: (ExternalMemberLookup | unknown)[] = [];
    try {
      for (const answer of [
        json({ message: 'leaky-discord-message', code: 50001 }, 403),
        text(`leaky-discord-message ${BOT_TOKEN}`, 500),
        text('leaky-discord-message'),
        throws(new Error(`leaky-discord-message ${BOT_TOKEN}`)),
      ]) {
        const { directory } = setup(answer);
        results.push(await directory.lookupMember(USER_ID), await directory.listRoles());
      }

      const serialized = JSON.stringify(results);
      expect(serialized).not.toContain(BOT_TOKEN);
      expect(serialized).not.toContain('leaky-discord-message');
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe('verifyDiscordBot', () => {
  const roles = json([role(ROLE_A, 'A', 1)]);

  async function verify(answer: Answer, config: DiscordDirectoryConfig = CONFIG) {
    const { fetch } = fakeFetch({ [ROLES_URL]: answer });
    return verifyDiscordBot(config, { fetch, sleep: async () => {} });
  }

  it('passes when the bot can read the roles and every required role exists', async () => {
    await expect(verify(roles)).resolves.toStrictEqual({ status: 'ok' });
    await expect(verify(roles, { ...CONFIG, requiredRoleIds: [ROLE_A] })).resolves.toStrictEqual({ status: 'ok' });
  });

  it('fails as resource-missing when a required role is not on the server', async () => {
    await expect(verify(roles, { ...CONFIG, requiredRoleIds: [ROLE_A, ROLE_B] })).resolves.toStrictEqual({ status: 'failed', reason: 'resource-missing' });
  });

  it.each<[string, Answer, string]>([
    ['an unknown server', json({ code: DISCORD_UNKNOWN_GUILD }, 404), 'resource-missing'],
    ['a refused token', json({}, 401), 'auth-failed'],
    ['a bot outside the server', json({}, 403), 'auth-failed'],
    ['a server error', json({}, 502), 'unreachable'],
    ['a rate limit', rateLimited(60), 'unreachable'],
    ['an unreadable body', json({}), 'unknown'],
    ['an unlisted status', json({}, 400), 'unknown'],
  ])('classifies %s', async (_label, answer, reason) => {
    await expect(verify(answer)).resolves.toStrictEqual({ status: 'failed', reason });
  });

  it('fails as resource-missing when the server ID cannot be used', async () => {
    await expect(verify(roles, { ...CONFIG, guildId: '' })).resolves.toStrictEqual({ status: 'failed', reason: 'resource-missing' });
  });

  it('does not throw when something under it does', async () => {
    const config = {
      ...CONFIG,
      get requiredRoleIds(): string[] {
        throw new Error('boom');
      },
    };

    await expect(verify(roles, config)).resolves.toStrictEqual({ status: 'failed', reason: 'unknown' });
  });
});
