import mongoose, { type Types } from 'mongoose';
import { readPolicyByScope } from 'src/models/page-access-policy';
import type { ExistingAccessPage } from 'src/repository/import-access-target-repository';
import type { AccessActorFact, AccessPolicyFact } from 'src/service/import/access-types';
import {
  binding,
  captureNativeCalls,
  claimPageFor,
  clearCollections,
  collectionOf,
  failNativeCalls,
  hexOf,
  insertRawPage,
  joinRole,
  makeRole,
  makeUser,
  type NativeCall,
  newDriverFailure,
  newId,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';

import { ensureUserHomeAccess } from 'src/service/page-access/user-home-access';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { createImportAccessTargetReader } from './import-access-target-repository';

const WRITES = [
  'insertOne',
  'insertMany',
  'updateOne',
  'updateMany',
  'replaceOne',
  'deleteOne',
  'deleteMany',
  'bulkWrite',
  'findOneAndUpdate',
  'findOneAndDelete',
  'findOneAndReplace',
  'createIndex',
  'createIndexes',
];

const reader = (signal?: AbortSignal) => createImportAccessTargetReader(crowi, { signal });

const collect = async <T>(source: AsyncIterable<T>): Promise<T[]> => {
  const out: T[] = [];
  for await (const item of source) out.push(item);
  return out;
};

const readFailure = (field: string) => ({ code: 'target-not-ready', reason: 'read-failure', context: { field } });

/** The rejection is the fixed error: no id, name, path or driver text travels with it. */
async function expectStops(run: () => Promise<unknown>, field: string): Promise<void> {
  const error = await run().then(
    () => null,
    (err: Error) => err,
  );
  expect(error).toMatchObject(readFailure(field));
  const text = `${error?.message} ${JSON.stringify(error)}`;
  expect(text).not.toMatch(/[0-9a-f]{24}|Broken|\/scope|not authorized|crowi_test/);
}

const queries = (calls: NativeCall[], collection: string, method = 'find') =>
  calls.filter((call) => call.collection === collection && call.method === method).length;

async function counted(run: () => Promise<unknown>): Promise<NativeCall[]> {
  const capture = captureNativeCalls(['find', 'findOne']);
  try {
    await run();
  } finally {
    capture.restore();
  }
  return capture.calls;
}

const insertUsers = async (count: number, statusOf: (i: number) => number = () => 2): Promise<Types.ObjectId[]> => {
  const users = Array.from({ length: count }, (_, i) => {
    const _id = newId();
    return { _id, name: `Person ${i}`, username: `p${hexOf(_id)}`, email: `p${hexOf(_id)}@example.com`, status: statusOf(i) };
  });
  if (count > 0) await collectionOf('users').insertMany(users);
  return users.map((user) => user._id);
};

const insertUser = async (fields: Record<string, unknown>): Promise<Types.ObjectId> => {
  const _id = newId();
  await collectionOf('users').insertOne({ _id, username: `p${hexOf(_id)}`, email: `p${hexOf(_id)}@example.com`, name: 'Broken', status: 2, ...fields });
  return _id;
};

const insertState = (userId: unknown, fields: Record<string, unknown> = {}) =>
  collectionOf('userauthorizationstates').insertOne({ userId, generation: 1, roleIds: [], claims: [], ...fields });

const insertRole = async (fields: Record<string, unknown> = {}): Promise<Types.ObjectId> => {
  const _id = newId();
  await collectionOf('roles').insertOne({
    _id,
    normalizedName: hexOf(_id),
    displayName: 'Broken',
    membership: 'explicit',
    protected: false,
    status: 'active',
    ...fields,
  });
  return _id;
};

const everyoneRow = async () => {
  const row = await collectionOf('roles').findOne({ normalizedName: 'everyone' });
  if (!row) throw new Error('no everyone Role');
  return row;
};

/** A Page row under `policyId`, readable unless `fields` breaks it. */
const scopedPage = (policyId: Types.ObjectId, fields: Record<string, unknown> = {}) =>
  insertRawPage({ status: 'published', grant: 1, effectiveAccessPolicyId: policyId, accessGeneration: 1, ...fields });

let everyone: Awaited<ReturnType<typeof everyoneRow>>;

beforeAll(async () => {
  await crowi.drainSideEffects();
  everyone = await everyoneRow();
});

afterEach(async () => {
  await crowi.drainSideEffects();
  await clearCollections('users', 'pages', 'userauthorizationstates', 'rolememberships');
  await collectionOf('roles').deleteMany({ _id: { $ne: everyone._id } });
  await collectionOf('roles').replaceOne({ _id: everyone._id }, everyone, { upsert: true });
  await resetNonRootPolicies();
});

const rootPolicy = async () => {
  const root = await readPolicyByScope(crowi, { kind: 'root' });
  if (!root) throw new Error('no root policy');
  return root;
};

const publish = () => publishPolicy(crowi, [binding('role', everyone._id, 'read')]);

describe('import access target repository', () => {
  describe('read only (AC-1)', () => {
    const catalog = async () => {
      const db = mongoose.connection.db as NonNullable<typeof mongoose.connection.db>;
      const names = (await db.listCollections().toArray()).map((c) => c.name).sort();
      const indexes = await Promise.all(names.map(async (name) => [name, (await db.collection(name).indexes()).map((i) => i.name).sort()]));
      return Object.fromEntries(indexes);
    };

    it('writes nothing, creates no collection or index, and reads only from the primary', async () => {
      const roleId = await makeRole(crowi);
      const user = await makeUser(crowi);
      await joinRole(crowi, roleId, user._id);
      const head = await publish();
      await claimPageFor(crowi, user._id, await scopedPage(head._id));
      await crowi.drainSideEffects();
      const before = await catalog();

      const capture = captureNativeCalls([...WRITES, 'find', 'findOne']);
      try {
        const port = reader();
        expect(await collect(port.readAccessActors())).toHaveLength(1);
        expect(await collect(port.readAccessRoles())).toHaveLength(2);
        expect(await collect(port.scanRoleWitnessStateUserIds(hexOf(roleId)))).toEqual([hexOf(user._id)]);
        await port.readAccessPolicy(hexOf(head._id));
        expect(await collect(port.scanAccessScopePages(hexOf(head._id)))).toHaveLength(1);
      } finally {
        capture.restore();
      }

      expect(capture.calls.filter((call) => WRITES.includes(call.method))).toEqual([]);
      expect(capture.calls.length).toBeGreaterThan(0);
      for (const call of capture.calls) {
        const preference = (call.args[1] as { readPreference?: string | { mode: string } } | undefined)?.readPreference;
        expect([call.collection, typeof preference === 'string' ? preference : preference?.mode]).toEqual([call.collection, 'primary']);
      }
      expect(await catalog()).toEqual(before);
    });
  });

  describe('actors (AC-2)', () => {
    it('returns an invited user, saved without a name, under an empty name', async () => {
      const User = crowi.model('User');
      const send = jest.spyOn(User, 'sendInvitationMail').mockResolvedValue(undefined);
      try {
        await new Promise<void>((resolve, reject) => {
          User.createUsersByInvitation([`invited-${hexOf(newId())}@example.com`], (err: Error | null) => (err ? reject(err) : resolve()));
        });
        await crowi.drainSideEffects();
      } finally {
        send.mockRestore();
      }
      const stored = await collectionOf('users').findOne({ status: User.STATUS_INVITED });
      expect(stored).not.toHaveProperty('name');
      const nulled = await insertUser({ name: null, status: User.STATUS_INVITED });

      const actors = await collect(reader().readAccessActors());

      expect(actors.map((actor) => [actor.userId, actor.name, actor.status])).toEqual(
        [String(stored?._id), hexOf(nulled)].sort().map((id) => [id, '', User.STATUS_INVITED]),
      );
    });

    const actorQueries = async () => {
      const calls = await counted(() => collect(reader().readAccessActors()));
      return { users: queries(calls, 'users'), states: queries(calls, 'userauthorizationstates'), roles: queries(calls, 'roles') };
    };

    it('returns every user that is not deleted once, in id order, a batch at a time', async () => {
      // 1 registered, 2 active, 3 suspended, 4 deleted, 5 invited.
      const ids = await insertUsers(250, (i) => (i % 5) + 1);
      const withState = ids[0];
      const pages = [newId(), newId()];
      await insertState(withState, { generation: 3, claims: [{ pageId: pages[1] }, { pageId: pages[0] }, { pageId: pages[1] }] });

      let actors: AccessActorFact[] = [];
      const calls = await counted(async () => {
        actors = await collect(reader().readAccessActors());
      });

      const expected = ids.filter((_, i) => i % 5 !== 3).map(hexOf);
      expect(actors.map((actor) => actor.userId)).toEqual([...expected].sort());
      expect(new Set(actors.map((actor) => actor.status))).toEqual(new Set([1, 2, 3, 5]));
      expect(actors.find((actor) => actor.userId === hexOf(withState))).toMatchObject({ generation: 3, claimPageIds: pages.map(hexOf).sort() });
      expect(
        actors.filter((actor) => actor.userId !== hexOf(withState)).every((a) => a.generation === 0 && a.roleIds.length === 0 && a.claimPageIds.length === 0),
      ).toBe(true);
      expect(Object.isFrozen(actors[0])).toBe(true);
      expect([queries(calls, 'users'), queries(calls, 'userauthorizationstates'), queries(calls, 'roles')]).toEqual([2, 2, 1]);
    });

    it.each([
      [0, 1, 0],
      [100, 1, 1],
      [101, 2, 2],
    ])('issues for %i users %i user and %i state queries', async (count, users, states) => {
      await insertUsers(count);
      expect(await actorQueries()).toEqual({ users, states, roles: 1 });
    });

    it('grows the Role queries by 256 Roles, not by Role or user', async () => {
      await insertUsers(10);
      await collectionOf('roles').insertMany(
        Array.from({ length: 300 }, () => {
          const _id = newId();
          return { _id, normalizedName: hexOf(_id), displayName: 'r', membership: 'explicit', protected: false, status: 'active' };
        }),
      );

      expect(await actorQueries()).toEqual({ users: 1, states: 1, roles: 2 });
      const calls = await counted(async () => expect(await collect(reader().readAccessRoles())).toHaveLength(301));
      expect(calls).toHaveLength(2);
    });
  });

  describe('Roles (AC-3)', () => {
    it('leaves inactive and absent Roles out and returns everyone once', async () => {
      const revision = newId();
      const active = await insertRole({ displayName: 'Editors', stateRevision: revision });
      const inactive = await insertRole({ status: 'inactive' });
      const [userId] = await insertUsers(1);
      await insertState(userId, { roleIds: [newId(), active, inactive, everyone._id] });

      const [actor] = await collect(reader().readAccessActors());
      expect(actor.roleIds).toEqual([hexOf(active)]);
      const roles = await collect(reader().readAccessRoles());
      expect(roles).toEqual(
        [
          {
            roleId: hexOf(everyone._id),
            name: 'everyone',
            stateRevision: everyone.stateRevision ? hexOf(everyone.stateRevision) : null,
            membership: 'implicit-all',
            protected: true,
          },
          { roleId: hexOf(active), name: 'Editors', stateRevision: hexOf(revision), membership: 'explicit', protected: false },
        ].sort((a, b) => (a.roleId < b.roleId ? -1 : 1)),
      );
    });
  });

  describe('Role witnesses (AC-4)', () => {
    it('returns every state holding the Role, whatever became of the user or the Role', async () => {
      const role = newId();
      const holders = [(await insertUsers(1, () => 4))[0], (await insertUsers(1, () => 3))[0], newId()];
      const others = Array.from({ length: 98 }, () => newId());
      for (const userId of [...holders, ...others]) await insertState(userId, { roleIds: [role] });
      await insertState(newId(), { roleIds: [newId()] });

      let userIds: string[] = [];
      const calls = await counted(async () => {
        userIds = await collect(reader().scanRoleWitnessStateUserIds(hexOf(role)));
      });
      expect(userIds).toEqual([...holders, ...others].map(hexOf).sort());
      expect(calls).toHaveLength(2);
      expect(await counted(() => collect(reader().scanRoleWitnessStateUserIds(hexOf(newId()))))).toHaveLength(2);
    });
  });

  describe('policy (AC-5)', () => {
    it('returns the verified head, manifest and bindings from one read of each', async () => {
      const head = await publish();
      let policy: AccessPolicyFact | undefined;
      const calls = await counted(async () => {
        policy = await reader().readAccessPolicy(hexOf(head._id));
      });

      const manifest = await collectionOf('pageaccesssnapshotmanifests').findOne({ policyId: head._id });
      expect(policy).toEqual({
        policyId: hexOf(head._id),
        headRevision: head.headRevision,
        authorizationEpoch: 1,
        anchorPageId: hexOf(head.anchorPageId as Types.ObjectId),
        digest: manifest?.digest ?? manifest?.bindingDigest,
        bindings: [{ principalType: 'role', principalId: hexOf(everyone._id), level: 'read' }],
      });
      expect(queries(calls, 'pageaccesspolicies', 'findOne')).toBe(1);
      expect(queries(calls, 'pageaccesssnapshotmanifests', 'findOne')).toBe(1);
      expect(queries(calls, 'pageaccessgrants')).toBe(1);
    });

    it('returns a null anchor for the root policy', async () => {
      const root = await rootPolicy();
      expect(await reader().readAccessPolicy(hexOf(root._id))).toMatchObject({ anchorPageId: null, headRevision: root.headRevision });
    });

    const policies = () => collectionOf('pageaccesspolicies');
    const grants = () => collectionOf('pageaccessgrants');

    it.each<[string, (policyId: Types.ObjectId) => Promise<unknown>]>([
      ['no policy row', (_id) => policies().deleteOne({ _id })],
      ['a null head', (_id) => policies().updateOne({ _id }, { $set: { headRevision: null } })],
      ['a head that is not a revision id', (_id) => policies().updateOne({ _id }, { $set: { headRevision: 7 } })],
      ['epoch 0', (_id) => policies().updateOne({ _id }, { $set: { authorizationEpoch: 0 } })],
      ['a fractional epoch', (_id) => policies().updateOne({ _id }, { $set: { authorizationEpoch: 1.5 } })],
      ['a string epoch', (_id) => policies().updateOne({ _id }, { $set: { authorizationEpoch: '1' } })],
      ['no epoch', (_id) => policies().updateOne({ _id }, { $unset: { authorizationEpoch: '' } })],
      ['a scope key that names another anchor', (_id) => policies().updateOne({ _id }, { $set: { scopeKey: `page:${hexOf(newId())}` } })],
      ['no manifest', (policyId) => collectionOf('pageaccesssnapshotmanifests').deleteMany({ policyId })],
      ['an altered grant', (policyId) => grants().updateOne({ policyId }, { $set: { level: 'manage' } })],
      ['a malformed grant', (policyId) => grants().updateOne({ policyId }, { $set: { principalId: 'Broken' } })],
      ['a lost grant', (policyId) => grants().deleteMany({ policyId })],
    ])('stops on %s', async (_name, corrupt) => {
      const head = await publish();
      await corrupt(head._id);
      await expectStops(() => reader().readAccessPolicy(hexOf(head._id)), 'policy');
    });
  });

  describe('scope pages (AC-6)', () => {
    it('keeps trashed and draft Pages, leaves stubs and Pages mid-move out, and reads with one query', async () => {
      const policyId = newId();
      const creator = newId();
      const trashed = await scopedPage(policyId, { path: '/trash/scope/gone', authorizationPath: '/scope/gone', status: 'deleted', creator });
      const draft = await scopedPage(policyId, { status: 'draft', grant: 4, creator, grantedUsers: [creator] });
      const wip = await scopedPage(policyId, { status: 'wip' });
      const deprecated = await scopedPage(policyId, { status: 'deprecated' });
      const legacy = await insertRawPage({ effectiveAccessPolicyId: policyId });
      await scopedPage(policyId, { redirectTo: '/scope/elsewhere' });
      await scopedPage(policyId, { accessPolicyTransition: { operationId: newId() } });
      await scopedPage(newId());
      const published = Array.from({ length: 201 }, (_, i) => ({ _id: newId(), path: `/scope/${i}`, effectiveAccessPolicyId: policyId, status: 'published' }));
      await collectionOf('pages').insertMany(published);

      let pages: ExistingAccessPage[] = [];
      const calls = await counted(async () => {
        pages = await collect(reader().scanAccessScopePages(hexOf(policyId)));
      });

      expect(pages.map((page) => page.pageId).sort()).toEqual([trashed, draft, wip, deprecated, legacy, ...published.map((p) => p._id)].map(hexOf).sort());
      expect(pages.find((page) => page.pageId === hexOf(trashed))).toEqual({
        pageId: hexOf(trashed),
        path: '/trash/scope/gone',
        status: 'deleted',
        creatorId: hexOf(creator),
      });
      expect(pages.find((page) => page.pageId === hexOf(legacy))).toMatchObject({ status: null, creatorId: null });
      expect(calls.filter((call) => call.collection !== 'pageaccesspolicies').map((call) => [call.collection, call.method])).toEqual([['pages', 'find']]);
      expect(queries(calls, 'pageaccesspolicies', 'findOne')).toBe(1);
    });

    it('returns the Pages that follow the default under the root, with the owner who manages them', async () => {
      const { _id: owner } = await makeUser(crowi);
      const { username } = (await collectionOf('users').findOne({ _id: owner })) as unknown as { username: string };
      const root = await rootPolicy();
      const plain = await pageUnder(root, { path: '/scope/plain' });
      const home = await pageUnder(root, { path: `/user/${username}`, creator: owner });
      const child = await pageUnder(root, { path: `/user/${username}/notes`, creator: owner });
      crowi.authorizationInvalidation = { publish: async () => undefined } as never;
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      await enableArmsForTest('page-marker-producers');
      try {
        expect(await ensureUserHomeAccess(crowi, username)).toEqual({ state: 'done' });
      } finally {
        crowi.authorizationInvalidation = null;
        setRequestAuthorityForTests(crowi, null);
        await resetArmsForTest();
      }

      const pages = await collect(reader().scanAccessScopePages(hexOf(root._id)));
      expect(new Map(pages.map((page) => [page.pageId, page.homeOwnerId]))).toEqual(
        new Map([
          [hexOf(plain), undefined],
          [hexOf(home), hexOf(owner)],
          [hexOf(child), hexOf(owner)],
        ]),
      );
    });

    it('returns nothing for a policy without Pages', async () => {
      expect(await collect(reader().scanAccessScopePages(hexOf(newId())))).toEqual([]);
    });
  });

  describe('damaged rows stop the read (AC-7)', () => {
    const actors = () => collect(reader().readAccessActors());
    const roles = () => collect(reader().readAccessRoles());

    it.each<[string, Record<string, unknown>]>([
      ['a numeric name', { name: 5 }],
      ['a numeric name while invited', { name: 5, status: 5 }],
      ['a string status', { status: '2' }],
      ['an unknown status', { status: 6 }],
    ])('a user with %s', async (_name, fields) => {
      await insertUser(fields);
      await expectStops(actors, 'users');
    });

    it.each([1, 2, 3])('a user of status %i with a null name', async (status) => {
      await insertUser({ name: null, status });
      await expectStops(actors, 'users');
    });

    it.each(['name', 'status'])('a user without %s', async (field) => {
      const _id = await insertUser({});
      await collectionOf('users').updateOne({ _id }, { $unset: { [field]: '' } });
      await expectStops(actors, 'users');
    });

    it.each<[string, Record<string, unknown>]>([
      ['a negative generation', { generation: -1 }],
      ['a fractional generation', { generation: 1.5 }],
      ['a string generation', { generation: '1' }],
      ['a null generation', { generation: null }],
      ['a Role id stored as a string', { roleIds: ['0123456789abcdef01234567'] }],
      ['Role ids that are not a list', { roleIds: 4 }],
      ['a claim whose Page id is a string', { claims: [{ pageId: '0123456789abcdef01234567' }] }],
      ['a claim without a Page id', { claims: [{}] }],
      ['a null claim', { claims: [null] }],
      ['claims that are not a list', { claims: 4 }],
    ])('a state with %s', async (_name, fields) => {
      const [userId] = await insertUsers(1);
      await insertState(userId, fields);
      await expectStops(actors, 'states');
      await expectStops(() => collect(reader().scanRoleWitnessStateUserIds(hexOf(newId()))), 'states');
    });

    it.each(['generation', 'roleIds', 'claims'])('a state without %s', async (field) => {
      const [userId] = await insertUsers(1);
      await insertState(userId);
      await collectionOf('userauthorizationstates').updateOne({ userId }, { $unset: { [field]: '' } });
      await expectStops(actors, 'states');
    });

    it('a state filed under something that is not a user id', async () => {
      await insertState('Broken');
      await expectStops(() => collect(reader().scanRoleWitnessStateUserIds(hexOf(newId()))), 'states');
    });

    it.each<[string, Record<string, unknown>]>([
      ['a numeric display name', { displayName: 5 }],
      ['an unknown membership', { membership: 'Broken' }],
      ['a string protected flag', { protected: 'false' }],
      ['a string state revision', { stateRevision: 'Broken' }],
      ['a second implicit-all Role', { membership: 'implicit-all', protected: true }],
    ])('a Role with %s', async (_name, fields) => {
      await insertRole(fields);
      await expectStops(roles, 'roles');
      await expectStops(actors, 'roles');
    });

    it.each(['displayName', 'membership', 'protected'])('a Role without %s', async (field) => {
      const _id = await insertRole();
      await collectionOf('roles').updateOne({ _id }, { $unset: { [field]: '' } });
      await expectStops(roles, 'roles');
      await expectStops(actors, 'roles');
    });

    it.each<[string, Record<string, unknown>]>([
      ['is inactive', { status: 'inactive' }],
      ['is explicit', { membership: 'explicit' }],
      ['has another name', { normalizedName: 'Broken' }],
      ['is not protected', { protected: false }],
    ])('an everyone Role that %s', async (_name, fields) => {
      await collectionOf('roles').updateOne({ _id: everyone._id }, { $set: fields });
      await expectStops(roles, 'roles');
    });

    const someId = newId();
    it.each<[string, Record<string, unknown>]>([
      ['an unknown status', { status: 'Broken' }],
      ['a status left mid-rename', { status: 'renaming' }],
      ['an unknown grant', { grant: 9 }],
      ['a restricted grant without a creator', { grant: 4 }],
      ['a string creator', { creator: 'Broken' }],
      ['a populated creator', { creator: { _id: someId } }],
      ['populated granted users', { grantedUsers: [{ _id: someId }] }],
      ['granted users that are not a list', { grantedUsers: someId }],
      ['a negative access generation', { accessGeneration: -1 }],
      ['an unsafe access generation', { accessGeneration: 2 ** 60 }],
      ['a transition that is not a record', { accessPolicyTransition: 'Broken' }],
      ['a numeric redirect', { redirectTo: 5 }],
      ['a numeric path', { path: 5 }],
      ['an empty path', { path: '' }],
      ['a broken redirect stub', { redirectTo: '/scope/x', grant: 9 }],
    ])('a Page with %s', async (_name, fields) => {
      const policyId = newId();
      await scopedPage(policyId, fields);
      await expectStops(() => collect(reader().scanAccessScopePages(hexOf(policyId))), 'pages');
    });

    it('a Page without a path', async () => {
      const policyId = newId();
      const _id = await scopedPage(policyId);
      await collectionOf('pages').updateOne({ _id }, { $unset: { path: '' } });
      await expectStops(() => collect(reader().scanAccessScopePages(hexOf(policyId))), 'pages');
    });

    it.each<[string, () => Promise<unknown>, string]>([
      ['a Role', () => collect(reader().scanRoleWitnessStateUserIds('Broken')), 'states'],
      ['a policy', () => reader().readAccessPolicy('A'.repeat(24)), 'policy'],
      ['a scope', () => collect(reader().scanAccessScopePages('Broken')), 'pages'],
    ])('%s id argument that is not lowercase hex', async (_name, run, field) => {
      const calls = await counted(() => expectStops(run, field));
      expect(calls).toEqual([]);
    });
  });

  describe('abort and driver failure (AC-8)', () => {
    const reason = new Error('stopped by the operator');

    /** Aborts after the first value, and expects the very reason at the next one. */
    const abortAfterFirst = async (open: (signal: AbortSignal) => AsyncIterable<unknown>) => {
      const controller = new AbortController();
      const iterator = open(controller.signal)[Symbol.asyncIterator]();
      expect((await iterator.next()).done).toBe(false);
      controller.abort(reason);
      await expect(iterator.next()).rejects.toBe(reason);
    };

    it('passes the abort reason through between values and before a read', async () => {
      const roleId = await insertRole();
      const policyId = newId();
      const userIds = await insertUsers(2);
      for (const userId of userIds) await insertState(userId, { roleIds: [roleId] });
      await scopedPage(policyId);
      await scopedPage(policyId);

      await abortAfterFirst((signal) => reader(signal).readAccessActors());
      await abortAfterFirst((signal) => reader(signal).readAccessRoles());
      await abortAfterFirst((signal) => reader(signal).scanRoleWitnessStateUserIds(hexOf(roleId)));
      await abortAfterFirst((signal) => reader(signal).scanAccessScopePages(hexOf(policyId)));
      await expect(reader(AbortSignal.abort(reason)).readAccessPolicy(hexOf(newId()))).rejects.toBe(reason);
    });

    it('stops at a batch boundary without reading the next batch of users', async () => {
      await insertUsers(101);
      const controller = new AbortController();
      const calls = await counted(async () => {
        const iterator = reader(controller.signal).readAccessActors()[Symbol.asyncIterator]();
        for (let i = 0; i < 100; i++) expect((await iterator.next()).done).toBe(false);
        controller.abort(reason);
        await expect(iterator.next()).rejects.toBe(reason);
      });
      expect(queries(calls, 'users')).toBe(1);
    });

    /** `find` hands back a cursor synchronously, so its failure has to be thrown rather than returned as a rejection. */
    const failFind = (collectionName: string) => {
      const proto = mongoose.mongo.Collection.prototype;
      const original = proto.find;
      const spy = jest.spyOn(proto, 'find').mockImplementation(function (this: { collectionName: string }, ...args: unknown[]) {
        if (this.collectionName === collectionName) throw newDriverFailure();
        return (original as (...a: unknown[]) => unknown).apply(this, args);
      } as never);
      return { restore: () => spy.mockRestore() };
    };

    it.each<[string, () => { restore: () => void }, (policyId: string) => Promise<unknown>, string]>([
      ['users', () => failFind('users'), () => collect(reader().readAccessActors()), 'users'],
      ['states by id', () => failFind('userauthorizationstates'), () => collect(reader().readAccessActors()), 'states'],
      ['states scan', () => failFind('userauthorizationstates'), () => collect(reader().scanRoleWitnessStateUserIds(hexOf(newId()))), 'states'],
      ['roles', () => failFind('roles'), () => collect(reader().readAccessRoles()), 'roles'],
      ['policy', () => failNativeCalls('pageaccesspolicies', 'findOne'), (id) => reader().readAccessPolicy(id), 'policy'],
      ['grants', () => failFind('pageaccessgrants'), (id) => reader().readAccessPolicy(id), 'policy'],
      ['pages', () => failFind('pages'), (id) => collect(reader().scanAccessScopePages(id)), 'pages'],
    ])('turns a driver failure of the %s read into the fixed error', async (_name, fail, run, field) => {
      const head = await publish();
      await insertUsers(1);
      const failing = fail();
      try {
        await expectStops(() => run(hexOf(head._id)), field);
      } finally {
        failing.restore();
      }
    });
  });
});
