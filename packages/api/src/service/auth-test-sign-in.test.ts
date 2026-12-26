import type { AuthDriver, AuthProfileInspection } from '@crowi/plugin-api';
import type { Types } from 'mongoose';
import type { ExchangeProviderProfileOutcome } from 'src/hono/handlers/federated-auth';
import { exchangeProviderProfile } from 'src/hono/handlers/federated-auth';
import { MAX_ROLES_PER_USER } from 'src/models/user-authorization-state';
import { ensureAccessPolicyBootstrap } from 'src/service/page-access/access-policy-bootstrap';
import { createAdminAuthorizationDispatcher } from 'src/service/page-access/admin-operations';
import { syncExternalRoles } from 'src/service/page-access/external-role-sync';
import { clearCollections, collectionOf, hexOf, joinRole, makeRole, makeUser, newId } from 'src/test/authorization-fixtures';
import { fakeAuthDriver, insertRoleMapping, useAuthRegistry } from 'src/test/role-sync-fixtures';
import { crowi } from 'src/test/setup';
import * as loggerModule from 'src/util/logger';
import { AUTH_TEST_MAPPING_ITEMS_MAX, type AuthTestExchangeInput, buildAuthTestSignInResult } from './auth-test-sign-in';

const syncing = fakeAuthDriver({ syncsExternalRoles: true });
const plain = fakeAuthDriver();

const warn = jest.fn();
let admin: { _id: Types.ObjectId };

const accepted = (externalRoles?: string[], inspection?: Omit<AuthProfileInspection, 'result'>): ExchangeProviderProfileOutcome => {
  const profile = { providerUserId: 'provider-user', externalRoles };
  return { ok: true, profile, ...(inspection ? { inspection: { result: { ok: true, profile }, ...inspection } } : {}) };
};
const rejected = (inspection: Omit<AuthProfileInspection, 'result'>): ExchangeProviderProfileOutcome => ({
  ok: false,
  reason: 'profile_rejected',
  inspection: { result: { ok: false, reason: 'n/a' }, ...inspection },
});

const build = (exchange: AuthTestExchangeInput, driver: AuthDriver = syncing) =>
  buildAuthTestSignInResult(crowi, { provider: driver === plain ? 'plain' : 'fake', driver, adminUserId: admin._id, exchange });

async function mappedRole(...externalIds: string[]): Promise<Types.ObjectId> {
  const roleId = await makeRole(crowi);
  for (const externalId of externalIds) await insertRoleMapping(roleId, 'fake', externalId);
  return roleId;
}

const changesOf = (result: Awaited<ReturnType<typeof build>>): Record<string, string> => {
  if (result.roles?.status !== 'preview') throw new Error(`no preview: ${JSON.stringify(result.roles)}`);
  return Object.fromEntries(result.roles.items.map((item) => [item.roleId, item.change]));
};

/** Runs the real sync for the same report and returns the Roles its audit rows say it added and removed. */
async function syncForReal(reported: string[]) {
  await syncExternalRoles(
    crowi,
    { provider: 'fake', userId: admin._id, actorId: admin._id, reported, scope: { kind: 'sign-in', stateValue: hexOf(newId()) } },
    { dispatcher: createAdminAuthorizationDispatcher(crowi, { invalidationPublisher: async () => undefined }) },
  );
  const audited = async (kind: 'membership.add' | 'membership.remove') =>
    (await collectionOf('authorizationauditevents').find({ kind, outcome: 'succeeded' }).toArray()).map((event) => hexOf(event.target.roleId)).sort();
  return { added: await audited('membership.add'), removed: await audited('membership.remove') };
}

const rolesWith = (changes: Record<string, string>, change: string): string[] =>
  Object.keys(changes)
    .filter((roleId) => changes[roleId] === change)
    .sort();

beforeEach(async () => {
  admin = await makeUser(crowi);
  useAuthRegistry(crowi, { fake: syncing, other: fakeAuthDriver({ syncsExternalRoles: true }), plain });
  warn.mockClear();
  jest.spyOn(loggerModule, 'createLogger').mockReturnValue({ warn, info: jest.fn(), error: jest.fn(), debug: jest.fn() });
});

afterEach(async () => {
  jest.restoreAllMocks();
  await clearCollections('authorizationoperations', 'authorizationauditevents', 'roleexternalkeys', 'userauthorizationstates', 'rolememberships');
  await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
  await ensureAccessPolicyBootstrap(crowi);
});

describe('the exchange and profile rows', () => {
  it.each([
    ['an error from the provider', { kind: 'idp-error' as const }, 'idp_error'],
    ['a failed code exchange', { ok: false as const, reason: 'exchange_failed' as const }, 'exchange_failed'],
    ['a failed id_token check', { ok: false as const, reason: 'oidc_verification_failed' as const }, 'oidc_verification_failed'],
    ['settings that are gone', { ok: false as const, reason: 'invalid_state' as const }, 'provider_unconfigured'],
  ])('reports %s and runs no profile check', async (_label, exchange, reason) => {
    expect(await build(exchange, plain)).toMatchObject({ exchange: { status: 'failed', reason }, profile: { status: 'not-run' }, group: null });
  });

  it.each([
    ['oauth2', fakeAuthDriver({ getClientConfig: () => null })],
    [
      'oidc',
      {
        kind: 'oidc',
        buttonLabel: 'OIDC',
        discoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
        scopes: [],
        pkce: true,
        getClientConfig: () => null,
        getConfiguration: async () => null,
      } as AuthDriver,
    ],
  ])('reports an unconfigured %s driver as provider_unconfigured', async (_kind, driver) => {
    const exchange = await exchangeProviderProfile({
      driver: driver as never,
      provider: 'plain',
      callbackUrl: 'https://api.test.example/callback',
      requestUrl: 'https://api.test.example/callback?code=abc',
      code: 'abc',
      state: { flow: 'test', state: 's', provider: 'plain', userId: 'u', authVersion: 0, expiresAt: 0 },
    });

    expect((await build(exchange, plain)).exchange).toEqual({ status: 'failed', reason: 'provider_unconfigured' });
  });

  it('counts a rejected profile as a passed exchange', async () => {
    expect(await build({ ok: false, reason: 'profile_rejected' }, plain)).toMatchObject({
      exchange: { status: 'passed' },
      profile: { status: 'rejected' },
    });
  });

  it('says whether there is a verified address, without carrying it, and drops an oversized user id', async () => {
    const result = await build({ ok: true, profile: { providerUserId: 'x'.repeat(257), email: 'someone@example.com' } }, plain);

    expect(result.profile).toEqual({ status: 'accepted', providerUserId: null, email: 'verified' });
    expect((await build(accepted(), plain)).profile).toEqual({ status: 'accepted', providerUserId: 'provider-user', email: 'absent' });
  });
});

describe('the group and required role rows', () => {
  const member = (externalRoles: string[], gate: 'admitted' | 'required-role-missing' | 'pending') => ({
    group: { kind: 'member' as const, externalRoles, gate },
    requiredExternalRoles: ['r1', 'r2'],
  });
  const items = (a: boolean | null, b: boolean | null) => [
    { externalId: 'r1', held: a },
    { externalId: 'r2', held: b },
  ];

  it('shows a member, whether admitted or still pending, and which required roles are held', async () => {
    expect(await build(accepted(undefined, member(['r2'], 'admitted')), plain)).toMatchObject({
      group: { status: 'member', gate: 'admitted' },
      requiredRoles: { allowed: true, items: items(false, true) },
    });
    expect((await build(rejected(member(['r1'], 'pending')), plain)).group).toEqual({ status: 'member', gate: 'pending' });
  });

  it('shows a member holding none of the required roles as refused', async () => {
    expect(await build(rejected(member(['unrelated'], 'required-role-missing')), plain)).toMatchObject({
      group: { status: 'member', gate: 'required-role-missing' },
      profile: { status: 'rejected' },
      requiredRoles: { allowed: false, items: items(false, false) },
    });
  });

  it('does not know what is held when the group could not be read', async () => {
    const result = await build(rejected({ group: { kind: 'failed', reason: 'resource-missing' }, requiredExternalRoles: ['r1', 'r2'] }), plain);

    expect(result.group).toEqual({ status: 'failed', reason: 'resource-missing' });
    expect(result.requiredRoles).toEqual({ allowed: null, items: items(null, null) });
    expect((await build(rejected({ group: { kind: 'not-a-member' } }), plain)).group).toEqual({ status: 'not-a-member' });
  });

  it('reads a malformed group as a failure and out-of-bounds required roles as none', async () => {
    const result = await build(rejected({ group: { kind: 'member' } as never, requiredExternalRoles: ['has space'] }), plain);

    expect(result.group).toEqual({ status: 'failed', reason: 'malformed' });
    expect(result.requiredRoles).toBeNull();
  });
});

describe('the mapping rows', () => {
  it('lists every mapping of the provider in external id order, with its label and whether it is held', async () => {
    const second = await mappedRole('b');
    const first = await makeRole(crowi);
    await collectionOf('roleexternalkeys').insertOne({ provider: 'fake', externalId: 'a', roleId: first, label: 'Staff', createdAt: new Date() });
    await insertRoleMapping(await makeRole(crowi), 'other', 'c');

    expect((await build(accepted(['a']))).mappings).toEqual({
      items: [
        { externalId: 'a', label: 'Staff', roleId: hexOf(first), held: true },
        { externalId: 'b', label: null, roleId: hexOf(second), held: false },
      ],
      truncated: false,
    });
    expect((await build(accepted())).mappings?.items.map((item) => item.held)).toEqual([null, null]);
  });

  it('stops at the item limit and says so', async () => {
    const roleId = newId();
    await collectionOf('roleexternalkeys').insertMany(
      Array.from({ length: AUTH_TEST_MAPPING_ITEMS_MAX + 1 }, (_, i) => ({
        provider: 'fake',
        externalId: `id-${String(i).padStart(5, '0')}`,
        roleId,
        createdAt: new Date(),
      })),
    );

    const { mappings } = await build(accepted([]));
    expect(mappings?.items).toHaveLength(AUTH_TEST_MAPPING_ITEMS_MAX);
    expect(mappings?.truncated).toBe(true);
  });

  it('has no mapping or Role rows for a provider that does not sync roles', async () => {
    await insertRoleMapping(await makeRole(crowi), 'plain', 'a');

    expect(await build(accepted(['a']), plain)).toMatchObject({ mappings: null, roles: null });
  });
});

describe('the Role preview', () => {
  it('matches what a real sync with the same report then does, and writes and warns nothing itself', async () => {
    const joined = await mappedRole('join');
    const left = await mappedRole('leave');
    const kept = await mappedRole('keep');
    const outside = await mappedRole('outside');
    const contested = await mappedRole('contested');
    await insertRoleMapping(contested, 'other', 'y');
    await joinRole(crowi, left, admin._id);
    await joinRole(crowi, kept, admin._id);
    const reported = ['join', 'keep', 'contested'];

    const changes = changesOf(await build(accepted(reported)));

    expect(changes).toEqual({
      [hexOf(joined)]: 'join',
      [hexOf(left)]: 'leave',
      [hexOf(kept)]: 'keep',
      [hexOf(outside)]: 'stay-out',
      [hexOf(contested)]: 'conflicted',
    });
    expect(warn).not.toHaveBeenCalled();
    expect(await collectionOf('authorizationoperations').countDocuments({})).toBe(0);

    expect(await syncForReal(reported)).toEqual({ added: rolesWith(changes, 'join'), removed: rolesWith(changes, 'leave') });
  });

  it('shows the additions that the per-user Role limit would refuse, the same ones the sync refuses', async () => {
    const lost = await mappedRole('lost');
    const additions = [await mappedRole('new-1'), await mappedRole('new-2'), await mappedRole('new-3')].map(hexOf).sort();
    const filler = Array.from({ length: MAX_ROLES_PER_USER - 2 }, () => newId());
    await collectionOf('userauthorizationstates').insertOne({
      userId: admin._id,
      generation: 1,
      roleIds: [...filler, lost],
      claims: [],
      roleIdsReceipt: null,
    });
    const reported = ['new-1', 'new-2', 'new-3'];

    const changes = changesOf(await build(accepted(reported)));

    expect(additions.map((roleId) => changes[roleId])).toEqual(['join', 'join', 'refused-limit']);
    expect(changes[hexOf(lost)]).toBe('leave');

    expect(await syncForReal(reported)).toEqual({ added: rolesWith(changes, 'join'), removed: rolesWith(changes, 'leave') });
    expect(warn.mock.calls.map(([, data]) => data).filter((data) => data.code === 'addition-refused-role-limit')).toMatchObject([{ roleId: additions[2] }]);
  });

  it('says why nothing would be applied', async () => {
    await mappedRole('a');

    expect((await build({ ok: false, reason: 'profile_rejected' })).roles).toEqual({ status: 'not-applied', reason: 'sign-in-refused' });
    expect((await build({ kind: 'idp-error' })).roles).toEqual({ status: 'not-applied', reason: 'sign-in-refused' });
    expect((await build(accepted())).roles).toEqual({ status: 'not-applied', reason: 'no-report' });
    expect((await build(accepted(['has space']))).roles).toEqual({ status: 'not-applied', reason: 'invalid-report' });
  });
});
