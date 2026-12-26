import type { AuthProfileInspection, ExternalDirectoryFailureReason, PluginContext } from '@crowi/plugin-api';
import { type DiscordSignInInput, fetchDiscordProfile, inspectDiscordProfile } from './discord-api';
import { plugin } from './index';
import { fakeFetch, json, text, throws, timesOut } from './test/fake-fetch';

const GUILD_ID = '123456789012345678';
const USER_ID = '234567890123456789';
const ROLE_A = '345678901234567890';
const ROLE_B = '456789012345678901';
const USER_URL = 'https://discord.com/api/v10/users/@me';
const MEMBER_URL = `https://discord.com/api/v10/users/@me/guilds/${GUILD_ID}/member`;

const USER = { id: USER_ID, username: 'alice' };

interface Scenario {
  user?: () => Response;
  member?: () => Response;
  guildId?: string;
  requiredRoleIds?: string[];
}

/** Inspect one scenario, checking that the decision is the one a plain sign-in reaches on the same answers. */
async function inspect({
  user = json(USER),
  member = json({ roles: [ROLE_A] }),
  guildId = GUILD_ID,
  requiredRoleIds = [],
}: Scenario = {}): Promise<AuthProfileInspection> {
  const input: DiscordSignInInput = { accessToken: 'access-token', guildId, requiredRoleIds };
  const answers = { [USER_URL]: user, [MEMBER_URL]: member };
  const inspection = await inspectDiscordProfile(input, { fetch: fakeFetch(answers).fetch });
  expect(inspection.result).toStrictEqual(await fetchDiscordProfile(input, { fetch: fakeFetch(answers).fetch }));
  return inspection;
}

describe('inspectDiscordProfile', () => {
  it('reports an admitted member with the roles they hold, and no requirement when none is set', async () => {
    const inspection = await inspect();

    expect(inspection.result.ok).toBe(true);
    expect(inspection.group).toStrictEqual({ kind: 'member', externalRoles: [ROLE_A], gate: 'admitted' });
    expect(inspection).not.toHaveProperty('requiredExternalRoles');
  });

  it.each<[string, boolean, string[], 'admitted' | 'required-role-missing' | 'pending', string | null]>([
    ['holds a required role', false, [ROLE_B, ROLE_A], 'admitted', null],
    ['has not passed screening', true, [ROLE_A], 'pending', 'discord-member-pending'],
    ['holds no required role', false, [ROLE_B], 'required-role-missing', 'discord-required-role-missing'],
    ['holds no required role and has not passed screening', true, [ROLE_B], 'required-role-missing', 'discord-required-role-missing'],
  ])('gates a member who %s', async (_label, pending, requiredRoleIds, gate, reason) => {
    const inspection = await inspect({ member: json({ roles: [ROLE_A], pending }), requiredRoleIds });

    expect(inspection.group).toStrictEqual({ kind: 'member', externalRoles: [ROLE_A], gate });
    expect(inspection.requiredExternalRoles).toStrictEqual(requiredRoleIds);
    expect(inspection.result.ok ? null : inspection.result.reason).toBe(reason);
  });

  it.each<[string, () => Response, ExternalDirectoryFailureReason]>([
    ['answers 404', json({ message: 'Unknown Guild', code: 10004 }, 404), 'resource-missing'],
    ['answers 401', json({}, 401), 'auth-failed'],
    ['answers 403', json({}, 403), 'auth-failed'],
    ['answers 429', json({ retry_after: 1 }, 429), 'rate-limited'],
    ['answers 500', json({}, 500), 'unreachable'],
    ['answers 502', text('bad gateway', 502), 'unreachable'],
    ['answers 400', json({}, 400), 'unknown'],
    ['cannot be reached', throws(new TypeError('fetch failed')), 'unreachable'],
    ['times out', timesOut(), 'unreachable'],
  ])('says why the membership could not be read when the lookup %s', async (_label, member, reason) => {
    const inspection = await inspect({ member, requiredRoleIds: [ROLE_A] });

    expect(inspection).toStrictEqual({
      result: { ok: false, reason: 'discord-member-request-failed' },
      group: { kind: 'failed', reason },
      requiredExternalRoles: [ROLE_A],
    });
  });

  it.each([
    ['not JSON', text('<html>')],
    ['missing its roles', json({})],
  ])('reports a malformed membership when the body is %s', async (_label, member) => {
    const inspection = await inspect({ member });

    expect(inspection).toStrictEqual({
      result: { ok: false, reason: 'discord-malformed-response' },
      group: { kind: 'failed', reason: 'malformed' },
    });
  });

  it.each<[string, Scenario]>([
    ['the user request is refused', { user: json({}, 401) }],
    ['the user request cannot be reached', { user: throws(new TypeError('fetch failed')) }],
    ['the user is malformed', { user: json({ id: 'abc' }) }],
    ['no server is configured', { guildId: '' }],
  ])('says nothing about the membership when %s', async (_label, scenario) => {
    const inspection = await inspect({ ...scenario, requiredRoleIds: [ROLE_A] });

    expect(inspection.result.ok).toBe(false);
    expect(inspection).not.toHaveProperty('group');
    expect(inspection.requiredExternalRoles).toStrictEqual([ROLE_A]);
  });
});

describe('the registered driver', () => {
  it('inspects with the config saved at the time of the call', async () => {
    let requiredRoleIds = [ROLE_A];
    const register = jest.fn();
    plugin.registerAuth?.({ register }, { config: () => ({ guildId: GUILD_ID, requiredRoleIds }) } as unknown as PluginContext);
    const driver = register.mock.calls[0][1];
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(fakeFetch({ [USER_URL]: json(USER), [MEMBER_URL]: json({ roles: [ROLE_A] }) }).fetch);
    try {
      await expect(driver.inspectProfile({ accessToken: 'token' })).resolves.toMatchObject({ result: { ok: true }, requiredExternalRoles: [ROLE_A] });
      requiredRoleIds = [ROLE_B];
      await expect(driver.inspectProfile({ accessToken: 'token' })).resolves.toMatchObject({ result: { ok: false }, requiredExternalRoles: [ROLE_B] });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
