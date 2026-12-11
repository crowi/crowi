import { fetchDiscordProfile, sanitizeDisplayName } from './discord-api';
import { fakeFetch, json, text, throws, timesOut } from './test/fake-fetch';

const GUILD_ID = '123456789012345678';
const USER_ID = '234567890123456789';
const ROLE_A = '345678901234567890';
const ROLE_B = '456789012345678901';
const AVATAR = '0123456789abcdef0123456789abcdef';
const USER_URL = 'https://discord.com/api/v10/users/@me';
const MEMBER_URL = `https://discord.com/api/v10/users/@me/guilds/${GUILD_ID}/member`;

const USER = { id: USER_ID, username: 'alice', global_name: 'Alice', avatar: AVATAR, email: 'alice@example.com', verified: true };
const MEMBER = { roles: [ROLE_A], pending: false };

async function signIn({
  user = json(USER),
  member = json(MEMBER),
  guildId = GUILD_ID,
  requiredRoleIds = [] as string[],
}: {
  user?: () => Response;
  member?: () => Response;
  guildId?: string;
  requiredRoleIds?: string[];
} = {}) {
  const { fetch, requests } = fakeFetch({ [USER_URL]: user, [MEMBER_URL]: member });
  const result = await fetchDiscordProfile({ accessToken: 'access-token', guildId, requiredRoleIds }, { fetch });
  return { result, requests };
}

async function profileFor(user: Record<string, unknown>) {
  const { result } = await signIn({ user: json(user) });
  if (!result.ok) throw new Error(`rejected: ${result.reason}`);
  return result.profile;
}

describe('fetchDiscordProfile', () => {
  it('signs a member in with the profile and the role ids', async () => {
    const { result, requests } = await signIn();

    expect(result).toEqual({
      ok: true,
      profile: {
        providerUserId: USER_ID,
        email: 'alice@example.com',
        name: 'Alice',
        imageUrl: `https://cdn.discordapp.com/avatars/${USER_ID}/${AVATAR}.png`,
        externalRoles: [ROLE_A],
      },
    });
    expect(requests.map((request) => [request.method, request.url])).toEqual([
      ['GET', USER_URL],
      ['GET', MEMBER_URL],
    ]);
    for (const request of requests) {
      expect(request.headers).toEqual({ authorization: 'Bearer access-token', accept: 'application/json' });
    }
  });

  it('gives each request 5 seconds', async () => {
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    try {
      await signIn();

      expect(timeout.mock.calls).toEqual([[5_000], [5_000]]);
    } finally {
      timeout.mockRestore();
    }
  });

  it('reports every role as received, without de-duplicating or truncating', async () => {
    const roles = [...Array.from({ length: 299 }, (_, i) => String(1000 + i)), '1000'];
    const { result } = await signIn({ member: json({ roles }) });

    expect(result.ok && result.profile.externalRoles).toEqual(roles);
  });

  it.each([
    ['not a member', json({ message: 'Unknown Member', code: 10007 }, 404)],
    ['unknown guild', json({ message: 'Unknown Guild', code: 10004 }, 404)],
    ['forbidden', json({ message: 'Missing Access' }, 403)],
    ['unauthorized', json({ message: '401: Unauthorized' }, 401)],
  ])('rejects a refused member lookup (%s) without saying the user is not a member', async (_label, member) => {
    const { result } = await signIn({ member });

    expect(result).toStrictEqual({ ok: false, reason: 'discord-member-request-failed' });
  });

  it('rejects a member who has not passed membership screening', async () => {
    const { result } = await signIn({ member: json({ roles: [], pending: true }) });

    expect(result).toStrictEqual({ ok: false, reason: 'discord-member-pending' });
  });

  it.each([
    ['false', { roles: [], pending: false }],
    ['absent', { roles: [] }],
  ])('accepts a member whose pending flag is %s', async (_label, member) => {
    const { result } = await signIn({ member: json(member) });

    expect(result.ok).toBe(true);
  });

  it.each([
    ['/users/@me answers 500', { user: json({}, 500) }, 'discord-user-request-failed', 1],
    ['/users/@me answers 429', { user: json({ retry_after: 1 }, 429) }, 'discord-user-request-failed', 1],
    ['/users/@me cannot be reached', { user: throws(new TypeError('fetch failed')) }, 'discord-user-request-failed', 1],
    ['/users/@me times out', { user: timesOut() }, 'discord-user-request-failed', 1],
    ['/users/@me is not JSON', { user: text('<html>') }, 'discord-user-request-failed', 1],
    ['the member lookup answers 502', { member: text('bad gateway', 502) }, 'discord-member-request-failed', 2],
    ['the member lookup answers 429', { member: json({ retry_after: 0.5 }, 429) }, 'discord-member-request-failed', 2],
    ['the member lookup cannot be reached', { member: throws(new TypeError('fetch failed')) }, 'discord-member-request-failed', 2],
    ['the member lookup times out', { member: timesOut() }, 'discord-member-request-failed', 2],
    ['the member lookup is not JSON', { member: text('<html>') }, 'discord-malformed-response', 2],
  ])('rejects without retrying when %s', async (_label, answers, reason, calls) => {
    const { result, requests } = await signIn(answers);

    expect(result).toStrictEqual({ ok: false, reason });
    expect(requests).toHaveLength(calls);
  });

  it.each([
    ['roles is missing', { member: json({}) }],
    ['roles is not an array', { member: json({ roles: {} }) }],
    ['one role is not decimal', { member: json({ roles: [ROLE_A, '12a'] }) }],
    ['one role is a number', { member: json({ roles: [ROLE_A, 12] }) }],
    ['pending is not a boolean', { member: json({ roles: [], pending: 'true' }) }],
    ['the user id is missing', { user: json({ ...USER, id: undefined }) }],
    ['the user id is not a snowflake', { user: json({ ...USER, id: 'abc' }) }],
    ['username is not a string', { user: json({ ...USER, username: 42 }) }],
  ])('rejects the whole response when %s', async (_label, answers) => {
    const { result } = await signIn(answers);

    expect(result).toStrictEqual({ ok: false, reason: 'discord-malformed-response' });
  });

  describe('required roles', () => {
    it('lets a member without any role in when none is required', async () => {
      const { result } = await signIn({ member: json({ roles: [] }) });

      expect(result.ok).toBe(true);
    });

    it('lets a member holding one of them in', async () => {
      const { result } = await signIn({ requiredRoleIds: [ROLE_B, ROLE_A] });

      expect(result.ok).toBe(true);
    });

    it('rejects a member holding none of them', async () => {
      const { result } = await signIn({ requiredRoleIds: [ROLE_B] });

      expect(result).toStrictEqual({ ok: false, reason: 'discord-required-role-missing' });
    });
  });

  it.each([
    ['verified is false', { ...USER, verified: false }],
    ['verified is absent', { ...USER, verified: undefined }],
    ['email is null', { ...USER, email: null }],
  ])('signs in without an email when %s', async (_label, user) => {
    expect(await profileFor(user)).not.toHaveProperty('email');
  });

  it.each([
    ['null', null],
    ['only whitespace', '   '],
  ])('falls back to the username when global_name is %s', async (_label, globalName) => {
    expect((await profileFor({ ...USER, global_name: globalName })).name).toBe('alice');
  });

  it('omits the name when both names sanitize to nothing', async () => {
    expect(await profileFor({ ...USER, global_name: '\u202E', username: ' \u0000 ' })).not.toHaveProperty('name');
  });

  it('builds the avatar URL of an animated avatar hash', async () => {
    expect((await profileFor({ ...USER, avatar: `a_${AVATAR}` })).imageUrl).toBe(`https://cdn.discordapp.com/avatars/${USER_ID}/a_${AVATAR}.png`);
  });

  it.each([
    ['null', null],
    ['not a hash', '../../x'],
  ])('omits the avatar URL when avatar is %s', async (_label, avatar) => {
    expect(await profileFor({ ...USER, avatar })).not.toHaveProperty('imageUrl');
  });

  it.each([
    ['empty', ''],
    ['not a snowflake', '123'],
  ])('does not call Discord when the server id is %s', async (_label, guildId) => {
    const { result, requests } = await signIn({ guildId });

    expect(result).toStrictEqual({ ok: false, reason: 'discord-guild-not-configured' });
    expect(requests).toHaveLength(0);
  });
});

describe('sanitizeDisplayName', () => {
  it('removes control and bidirectional override characters', () => {
    expect(sanitizeDisplayName(' \u0000Al\u001Fi\u007Fc\u009Fe\u202A\u202E\u2066\u2069 ')).toBe('Alice');
  });

  it('cuts to 32 characters and trims what the cut exposes', () => {
    expect(sanitizeDisplayName('a'.repeat(40))).toBe('a'.repeat(32));
    expect(sanitizeDisplayName(`${'a'.repeat(31)} b`)).toBe('a'.repeat(31));
  });

  it('counts code points, so a surrogate pair is never split', () => {
    expect(sanitizeDisplayName(`${'a'.repeat(31)}\u{1F600}b`)).toBe(`${'a'.repeat(31)}\u{1F600}`);
  });
});
