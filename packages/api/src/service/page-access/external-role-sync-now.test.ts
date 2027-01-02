import type { ExternalMemberDirectory, ExternalMemberLookup } from '@crowi/plugin-api';
import { Types } from 'mongoose';
import { readUserAuthorizationState } from 'src/models/user-authorization-state';
import { clearCollections, collectionOf, hexOf, joinRole, makeRole, makeUser, newId } from 'src/test/authorization-fixtures';
import { fakeAuthDriver, fakeMemberDirectory, insertRoleMapping, useAuthRegistry } from 'src/test/role-sync-fixtures';
import { crowi } from 'src/test/setup';
import * as loggerModule from 'src/util/logger';
import { ensureAccessPolicyBootstrap } from './access-policy-bootstrap';
import type { syncExternalRoles } from './external-role-sync';
import { runExternalRoleSyncNow, SYNC_NOW_DEPARTED_LIST_MAX, SYNC_NOW_START_DEADLINE_MS, type SyncNowOptions } from './external-role-sync-now';

const operations = () => collectionOf('authorizationoperations');
const audits = () => collectionOf('authorizationauditevents');

let actor: { _id: Types.ObjectId };
/** What the directory answers, by the provider's user id. An unlisted user is not a member. */
let members: Map<string, ExternalMemberLookup>;
const lookupMember = jest.fn<Promise<ExternalMemberLookup>, [string]>();
const listRoles = jest.fn<ReturnType<ExternalMemberDirectory['listRoles']>, []>();

const member = (externalRoles: string[], gate: 'admitted' | 'required-role-missing' | 'pending' = 'admitted'): ExternalMemberLookup => ({
  kind: 'member',
  externalRoles,
  gate,
});
const failed = (reason: 'unreachable' | 'rate-limited'): ExternalMemberLookup => ({ kind: 'failed', reason });

let linked = 0;
/** Link a user to the provider; identities are visited in the order they are linked. */
async function link(lookup: ExternalMemberLookup, userId?: Types.ObjectId) {
  const user = { _id: userId ?? (await makeUser(crowi))._id };
  const providerUserId = `ext-${linked++}`;
  members.set(providerUserId, lookup);
  const identity = await crowi.model('UserIdentity').create({ userId: user._id, provider: 'fake', providerUserId });
  return { userId: user._id, providerUserId, identityId: identity._id as Types.ObjectId };
}

async function run(options: SyncNowOptions = {}, after?: string) {
  const outcome = await runExternalRoleSyncNow(crowi, { provider: 'fake', actorId: actor._id, after: after ? new Types.ObjectId(after) : undefined }, options);
  if (outcome.kind !== 'done') throw new Error(`run unavailable: ${outcome.reason}`);
  return outcome.result;
}

async function mappedRole(externalId: string): Promise<Types.ObjectId> {
  const roleId = await makeRole(crowi);
  await insertRoleMapping(roleId, 'fake', externalId);
  return roleId;
}

const heldRoles = async (userId: Types.ObjectId) => (await readUserAuthorizationState(crowi, userId)).roleIds.map(hexOf).sort();
const hexes = (...ids: Types.ObjectId[]) => ids.map(hexOf).sort();
const counts = (expected: Partial<Record<'reconciled' | 'changed' | 'unchanged' | 'failed' | 'notReached', number>>) => ({
  reconciled: 0,
  changed: 0,
  unchanged: 0,
  failed: 0,
  notReached: 0,
  ...expected,
});
const doneSync = (deltas: Partial<Record<'applied' | 'pending' | 'refused' | 'notSettled' | 'notStarted', number>> = {}) => ({
  kind: 'done' as const,
  applied: 0,
  pending: 0,
  refused: 0,
  notSettled: 0,
  notStarted: 0,
  ...deltas,
});
const stubSync = () => jest.fn<ReturnType<typeof syncExternalRoles>, Parameters<typeof syncExternalRoles>>(async () => doneSync());

beforeEach(async () => {
  actor = await makeUser(crowi);
  members = new Map();
  lookupMember.mockReset().mockImplementation(async (id) => members.get(id) ?? { kind: 'not-a-member' });
  listRoles.mockReset().mockResolvedValue({ kind: 'ok', roles: [] });
  useAuthRegistry(crowi, { fake: fakeAuthDriver({ syncsExternalRoles: true, memberDirectory: fakeMemberDirectory({ lookupMember, listRoles }) }) });
  jest.spyOn(loggerModule, 'createLogger').mockReturnValue({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() });
});

afterEach(async () => {
  jest.restoreAllMocks();
  await crowi.model('UserIdentity').deleteMany({ provider: 'fake' });
  await clearCollections('authorizationoperations', 'authorizationauditevents', 'roleexternalkeys', 'userauthorizationstates', 'rolememberships');
  await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
  await ensureAccessPolicyBootstrap(crowi);
});

describe('before anyone is looked up', () => {
  it.each(['resource-missing', 'auth-failed'] as const)('changes nothing when the group cannot be read (%s)', async (reason) => {
    const role = await mappedRole('x');
    const { userId } = await link({ kind: 'not-a-member' });
    await joinRole(crowi, role, userId);
    const before = [await operations().countDocuments({}), await audits().countDocuments({})];
    listRoles.mockResolvedValue({ kind: 'failed', reason });

    expect(await runExternalRoleSyncNow(crowi, { provider: 'fake', actorId: actor._id })).toEqual({ kind: 'unavailable', reason });
    expect(lookupMember).not.toHaveBeenCalled();
    expect([await operations().countDocuments({}), await audits().countDocuments({})]).toEqual(before);
    expect(await heldRoles(userId)).toEqual(hexes(role));
  });
});

describe('what a run does to each linked user', () => {
  it('moves a user to the Roles their provider roles map to, as the administrator, and marks the audit rows', async () => {
    const gained = await mappedRole('gain');
    const lost = await mappedRole('lost');
    const { userId } = await link(member(['gain']));
    await joinRole(crowi, lost, userId);

    const result = await run();

    expect(result.counts).toEqual(counts({ reconciled: 1, changed: 1 }));
    expect(result.deltas).toMatchObject({ applied: 2, refused: 0, notSettled: 0, notStarted: 0 });
    expect(result).toMatchObject({ next: null, stoppedBy: null, departed: [], departedTruncated: false });
    expect(result.runId).toMatch(/^[0-9a-f]{32}$/);
    expect(await heldRoles(userId)).toEqual(hexes(gained));
    const rows = await audits().find({}).toArray();
    expect(rows.map((row) => [row.kind, String(row.actorId), row.detail]).sort()).toEqual([
      ['membership.add', hexOf(actor._id), 'external-sync-fake'],
      ['membership.remove', hexOf(actor._id), 'external-sync-fake'],
    ]);
  });

  it('starts no operation for a user already in line', async () => {
    const role = await mappedRole('x');
    const { userId } = await link(member(['x']));
    await joinRole(crowi, role, userId);

    expect((await run()).counts).toEqual(counts({ reconciled: 1, unchanged: 1 }));
    expect(await operations().countDocuments({})).toBe(0);
  });

  it('takes every owned Role from a user who left or lacks the required role, and lists them', async () => {
    const owned = await mappedRole('x');
    const manual = await makeRole(crowi);
    const left = await link({ kind: 'not-a-member' });
    const lacking = await link(member(['x'], 'required-role-missing'));
    const screening = await link(member(['x'], 'pending'));
    for (const { userId } of [left, lacking]) {
      await joinRole(crowi, owned, userId);
      await joinRole(crowi, manual, userId);
    }

    const result = await run();

    expect(await heldRoles(left.userId)).toEqual(hexes(manual));
    expect(await heldRoles(lacking.userId)).toEqual(hexes(manual));
    expect(await heldRoles(screening.userId)).toEqual(hexes(owned));
    expect(result.departed.map(({ userId, reason }) => [userId, reason])).toEqual([
      [hexOf(left.userId), 'left'],
      [hexOf(lacking.userId), 'required-role-missing'],
    ]);
    const user = await crowi.model('User').findById(left.userId);
    expect(result.departed[0]).toMatchObject({ username: user?.username, name: user?.name, status: user?.status });
    expect(result.counts).toEqual(counts({ reconciled: 3, changed: 3 }));
  });

  it('passes over a deleted user, whose link stays, and still syncs and lists a suspended one', async () => {
    const User = crowi.model('User');
    const role = await mappedRole('x');
    const deletedMember = await link(member(['x']));
    const deletedLeft = await link({ kind: 'not-a-member' });
    const suspended = await link({ kind: 'not-a-member' });
    await joinRole(crowi, role, suspended.userId);
    await User.updateMany({ _id: { $in: [deletedMember.userId, deletedLeft.userId] } }, { status: User.STATUS_DELETED });
    await User.updateOne({ _id: suspended.userId }, { status: User.STATUS_SUSPENDED });

    const result = await run();

    expect(lookupMember.mock.calls).toEqual([[suspended.providerUserId]]);
    expect(await heldRoles(deletedMember.userId)).toEqual([]);
    expect(await heldRoles(suspended.userId)).toEqual([]);
    expect(result.departed.map(({ userId, status }) => [userId, status])).toEqual([[hexOf(suspended.userId), User.STATUS_SUSPENDED]]);
    expect(result.counts).toEqual(counts({ reconciled: 1, changed: 1 }));
    expect(result.next).toBeNull();
  });

  it('syncs nothing for a failed lookup or an identity without a user, and goes on', async () => {
    const role = await mappedRole('x');
    const unreadable = await link(failed('unreachable'));
    await joinRole(crowi, role, unreadable.userId);
    await link(member(['x']), newId());
    const after = await link(member(['x']));
    const sync = stubSync();

    const result = await run({ sync });

    expect(sync.mock.calls.map(([, input]) => hexOf(input.userId))).toEqual([hexOf(after.userId)]);
    expect(result.counts).toEqual(counts({ reconciled: 1, unchanged: 1, failed: 2 }));
    expect(result.departed).toEqual([]);
    expect(await heldRoles(unreadable.userId)).toEqual(hexes(role));
  });

  it('gives each user and each run an operation of its own', async () => {
    const role = await mappedRole('x');
    const first = await link(member(['x']));
    const second = await link(member(['x']));

    const one = await run();
    expect(one.counts).toEqual(counts({ reconciled: 2, changed: 2 }));
    expect(await operations().countDocuments({})).toBe(2);
    expect(await heldRoles(first.userId)).toEqual(hexes(role));
    expect(await heldRoles(second.userId)).toEqual(hexes(role));

    const two = await run();
    expect(two.counts).toEqual(counts({ reconciled: 2, unchanged: 2 }));
    expect(two.runId).not.toBe(one.runId);
    expect(await operations().countDocuments({})).toBe(2);

    // The same user and Role again: a replayed key would report the first operation and leave the user out.
    await clearCollections('userauthorizationstates', 'rolememberships');
    expect((await run()).counts).toEqual(counts({ reconciled: 2, changed: 2 }));
    expect(await operations().countDocuments({})).toBe(4);
    expect(await heldRoles(first.userId)).toEqual(hexes(role));
  });
});

describe('counting', () => {
  it('counts a skipped or unfinished sync as failed, and adds up the deltas', async () => {
    for (let i = 0; i < 5; i++) await link(member([]));
    const sync = stubSync()
      .mockResolvedValueOnce(doneSync())
      .mockResolvedValueOnce(doneSync({ applied: 1, pending: 1 }))
      .mockResolvedValueOnce(doneSync({ refused: 2, notSettled: 1 }))
      .mockResolvedValueOnce(doneSync({ applied: 1, notStarted: 3 }))
      .mockResolvedValueOnce({ kind: 'skipped', reason: 'invalid-report' });

    const result = await run({ sync });

    expect(result.counts).toEqual(counts({ reconciled: 3, changed: 1, unchanged: 2, failed: 2 }));
    expect(result.deltas).toEqual({ applied: 2, pending: 1, refused: 2, notSettled: 1, notStarted: 3 });
    // The core deadline applies: no options are passed to the sync.
    expect(sync.mock.calls.every((call) => call.length === 2)).toBe(true);
  });

  it('cuts the departed list at its cap and says so', async () => {
    const User = crowi.model('User');
    const ids = Array.from({ length: SYNC_NOW_DEPARTED_LIST_MAX + 1 }, () => newId());
    await collectionOf('users').insertMany(
      ids.map((_id) => ({ _id, name: 'Gone', username: `gone-${hexOf(_id)}`, email: `${hexOf(_id)}@example.com`, status: User.STATUS_ACTIVE })),
    );
    await crowi.model('UserIdentity').insertMany(ids.map((userId) => ({ userId, provider: 'fake', providerUserId: `gone-${hexOf(userId)}` })));

    const result = await run({ sync: stubSync() });

    expect(result.departed).toHaveLength(SYNC_NOW_DEPARTED_LIST_MAX);
    expect(result.departedTruncated).toBe(true);
    expect(result.counts).toEqual(counts({ reconciled: ids.length, unchanged: ids.length }));
    await collectionOf('users').deleteMany({ _id: { $in: ids } });
  });
});

describe('stopping and continuing', () => {
  const linkThree = async () => [await link(member([])), await link(member([])), await link(member([]))];
  const lookedUp = () => lookupMember.mock.calls.map(([id]) => id);

  it('stops at a rate limit without counting that user, and starts again with them', async () => {
    const [first, second, third] = await linkThree();
    members.set(third.providerUserId, failed('rate-limited'));
    const sync = stubSync();

    const stopped = await run({ sync });

    expect(stopped).toMatchObject({ next: hexOf(second.identityId), stoppedBy: 'rate-limited' });
    expect(stopped.counts).toEqual(counts({ reconciled: 2, unchanged: 2, notReached: 1 }));
    expect(sync).toHaveBeenCalledTimes(2);

    members.set(third.providerUserId, member([]));
    lookupMember.mockClear();
    expect(await run({ sync }, stopped.next as string)).toMatchObject({ next: null, stoppedBy: null, counts: counts({ reconciled: 1, unchanged: 1 }) });
    expect(lookedUp()).toEqual([third.providerUserId]);

    members.set(first.providerUserId, failed('rate-limited'));
    expect(await run({ sync })).toMatchObject({ next: '', stoppedBy: 'rate-limited', counts: counts({ notReached: 3 }) });
  });

  it('starts no user past the deadline, and continues from where it stopped', async () => {
    const [first, second, third] = await linkThree();
    let clock = 0;
    const sync = stubSync().mockImplementation(async () => {
      clock += SYNC_NOW_START_DEADLINE_MS;
      return doneSync();
    });

    const stopped = await run({ sync, now: () => clock });

    expect(stopped).toMatchObject({ next: hexOf(first.identityId), stoppedBy: 'deadline', counts: counts({ reconciled: 1, unchanged: 1, notReached: 2 }) });
    expect(lookedUp()).toEqual([first.providerUserId]);

    lookupMember.mockClear();
    const rest = await run({ sync: stubSync() }, stopped.next as string);
    expect(rest).toMatchObject({ next: null, stoppedBy: null, counts: counts({ reconciled: 2, unchanged: 2 }) });
    expect(lookedUp()).toEqual([second.providerUserId, third.providerUserId]);
  });

  it('syncs no user whose lookup used up the time, and leaves them after `next`', async () => {
    const [first, second] = await linkThree();
    let clock = 0;
    const slowOn = (providerUserId: string) =>
      lookupMember.mockImplementation(async (id) => {
        if (id === providerUserId) clock += SYNC_NOW_START_DEADLINE_MS;
        return member([]);
      });
    const sync = stubSync();

    slowOn(second.providerUserId);
    expect(await run({ sync, now: () => clock })).toMatchObject({ next: hexOf(first.identityId), stoppedBy: 'deadline', counts: { notReached: 2 } });
    expect(sync).toHaveBeenCalledTimes(1);

    // Stopped on the first user of a run: `next` is where the run began.
    slowOn(first.providerUserId);
    expect(await run({ sync, now: () => clock })).toMatchObject({ next: '', stoppedBy: 'deadline', counts: { notReached: 3 } });
    slowOn(second.providerUserId);
    expect(await run({ sync, now: () => clock }, hexOf(first.identityId))).toMatchObject({ next: hexOf(first.identityId), counts: { notReached: 2 } });
    expect(sync).toHaveBeenCalledTimes(1);
  });
});
