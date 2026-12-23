import type { FeedCondition, FeedDefinition, FeedItemsRequest } from '@crowi/api-contract';
import mongoose, { Types } from 'mongoose';

import { createRole } from 'src/models/role';
import { binding, claimPageFor, collectionOf, joinRole, makeRole, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { asModelAuthority, buildFeedServices } from 'src/test/feed-services';
import { createTestUser } from 'src/test/test-helpers';
import { crowi } from 'src/test/setup';

type Seeded = Awaited<ReturnType<typeof createTestUser>>;

const ROOT = '/fr';
const credential = { kind: 'web' as const, scopes: new Set(['pages:read']) };
const sort = { by: 'updatedAt' as const, dir: 'desc' as const };
const under: FeedCondition = { field: 'path', op: 'prefix', values: [ROOT] };
const definition = (match: FeedCondition[], exclude?: FeedCondition[]): FeedDefinition => ({
  schemaVersion: 1,
  match: [under, ...match],
  ...(exclude ? { exclude } : {}),
  sort,
});

describe('feed evaluator with role conditions', () => {
  const users: Record<string, Seeded> = {};
  const roles: Record<'dev' | 'ops' | 'empty', Types.ObjectId> = {} as never;
  const names: Record<'dev' | 'ops' | 'empty', string> = {} as never;
  let services: ReturnType<typeof buildFeedServices>;
  let minute = 0;

  const idOf = (name: string) => users[name].user._id;
  const byRole = (...keys: (keyof typeof roles)[]): FeedCondition => ({ field: 'author', roles: keys.map((key) => names[key]) });

  const insert = async (name: string, creator: string, policy: Types.ObjectId, fields: Record<string, unknown> = {}) => {
    minute += 1;
    const _id = new Types.ObjectId();
    await collectionOf('pages').insertOne({
      _id,
      path: `${ROOT}/${name}`,
      authorizationPath: `${ROOT}/${name}`,
      status: 'published',
      grant: 1,
      grantedUsers: [],
      creator: idOf(creator),
      lastUpdateUser: idOf(creator),
      redirectTo: null,
      effectiveAccessPolicyId: policy,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date(Date.UTC(2026, 2, 1, 0, minute)),
      ...fields,
    });
    return _id;
  };

  const seedRoleFeedPages = async () => {
    for (const name of ['alice', 'bob', 'carol', 'dave', 'eve', 'reader', 'linkReader', 'admin']) {
      users[name] = await createTestUser({ name: `FR ${name}`, username: `fr-${name}`, email: `fr-${name}@example.com`, admin: name === 'admin' });
    }
    services = buildFeedServices();
    for (const key of ['dev', 'ops', 'empty'] as const) {
      roles[key] = await makeRole(crowi, key);
      const row = await mongoose.connection.collection('roles').findOne({ _id: roles[key] });
      names[key] = row?.displayName as string;
    }
    for (const name of ['alice', 'carol', 'dave', 'reader', 'linkReader']) await joinRole(crowi, roles.dev, idOf(name));
    for (const name of ['alice', 'bob', 'reader', 'linkReader']) await joinRole(crowi, roles.ops, idOf(name));
    const User = crowi.model('User');
    await collectionOf('users').updateOne({ _id: idOf('carol') }, { $set: { status: User.STATUS_SUSPENDED } });
    await collectionOf('users').updateOne({ _id: idOf('dave') }, { $set: { status: User.STATUS_DELETED } });

    const readers = await makeRole(crowi, 'readers');
    for (const name of ['reader', 'linkReader', 'admin']) await joinRole(crowi, readers, idOf(name));
    const policy = async (bindings: Parameters<typeof publishPolicy>[1]) => (await publishPolicy(crowi, bindings))._id;
    const manage = binding('user', idOf('alice'), 'manage');
    const shared = await policy([binding('role', readers, 'read'), manage]);
    for (const name of ['alice', 'bob', 'carol', 'dave', 'eve']) await insert(name, name, shared);
    await insert('userbound', 'alice', await policy([binding('user', idOf('reader'), 'read'), manage]));
    const claimed = await insert('claimed', 'alice', await policy([binding('linkClaimant', '*', 'read'), manage]));
    await claimPageFor(crowi, idOf('linkReader'), claimed);
    await insert('aliceonly', 'alice', await policy([manage]));
    await insert('draft', 'alice', shared, { status: 'draft' });
    await insert('redirect', 'alice', shared, { redirectTo: `${ROOT}/alice` });
  };

  beforeAll(seedRoleFeedPages);

  afterAll(async () => {
    await resetNonRootPolicies();
  });

  const actorOf = (name: string, hasRolesReadScope = false) => ({ actorId: idOf(name).toString(), hasRolesReadScope });

  const readRoleFeedItems = async (def: FeedDefinition, reader = 'reader') => {
    const result = await services.previewFeed({ ...actorOf(reader), credential, request: { definition: def, limit: 100 }, now: new Date() });
    if (result.kind !== 'ok') throw new Error(`preview failed: ${JSON.stringify(result)}`);
    return result.response;
  };
  const pageNames = (items: { path: string }[]) => items.map((item) => item.path.slice(ROOT.length + 1)).sort();
  const namesFor = async (def: FeedDefinition, reader = 'reader') => pageNames((await readRoleFeedItems(def, reader)).items);

  const DEV_AUTHORED = ['alice', 'carol', 'dave'];

  it('unions roles with users inside a condition and combines conditions as AND and NOR', async () => {
    await asModelAuthority(async () => {
      expect(await namesFor(definition([byRole('dev', 'ops')]))).toEqual([...DEV_AUTHORED, 'bob', 'userbound'].sort());
      expect(await namesFor(definition([byRole('dev'), byRole('ops')]))).toEqual(['alice', 'userbound']);
      expect(await namesFor(definition([byRole('dev')], [byRole('ops')]))).toEqual(['carol', 'dave']);
      expect(await namesFor(definition([{ field: 'author', users: [users.eve.user.username], viewer: true, roles: [names.ops] }]))).toEqual([
        'alice',
        'bob',
        'eve',
        'userbound',
      ]);
    });
  });

  it('applies the Page READ rules to every reader, the administrator included', async () => {
    await asModelAuthority(async () => {
      expect(await namesFor(definition([byRole('dev')]), 'reader')).toEqual([...DEV_AUTHORED, 'userbound'].sort());
      expect(await namesFor(definition([byRole('dev')]), 'linkReader')).toEqual([...DEV_AUTHORED, 'claimed'].sort());
      expect(await namesFor(definition([byRole('dev')]), 'eve').catch((err: Error) => err.message)).toMatch(/Role is not available/);
      const asAdmin = await services.previewFeed({
        ...actorOf('admin', true),
        credential,
        request: { definition: definition([byRole('dev')]), limit: 100 },
        now: new Date(),
      });
      expect(asAdmin.kind === 'ok' ? pageNames(asAdmin.response.items) : asAdmin).toEqual(DEV_AUTHORED);
    });
  });

  it('selects nothing for a match on an empty role and excludes nothing for it, without degraded', async () => {
    await asModelAuthority(async () => {
      const run = async (def: FeedDefinition) => {
        const result = await services.previewFeed({ ...actorOf('admin', true), credential, request: { definition: def, limit: 100 }, now: new Date() });
        if (result.kind !== 'ok') throw new Error(JSON.stringify(result));
        expect(result.response.degraded).toBeUndefined();
        return pageNames(result.response.items);
      };
      expect(await run(definition([byRole('empty')]))).toEqual([]);
      expect(await run(definition([byRole('dev')], [byRole('empty')]))).toEqual(DEV_AUTHORED);
    });
  });

  it('reads membership and roles afresh on every read, across cursor and since', async () => {
    await asModelAuthority(async () => {
      const temp = await makeRole(crowi, 'temp');
      const tempName = (await mongoose.connection.collection('roles').findOne({ _id: temp }))?.displayName as string;
      for (const name of ['reader', 'alice', 'bob']) await joinRole(crowi, temp, idOf(name));
      const created = await services.createFeed({
        ...actorOf('reader'),
        request: { name: 'temp', visibility: 'private', definition: definition([{ field: 'author', roles: [tempName] }]) },
      });
      if (created.kind !== 'ok') throw new Error(JSON.stringify(created));
      const feedId = created.response.feed.id;
      const items = async (query: FeedItemsRequest) => {
        const result = await services.listFeedItems({ ...actorOf('reader'), credential, feedId, query, now: new Date() });
        if (result.kind !== 'ok') throw new Error(JSON.stringify(result));
        return result.response;
      };
      const leave = (name: string) => collectionOf('userauthorizationstates').updateOne({ userId: idOf(name) }, { $pull: { roleIds: temp } as never });

      const first = await items({ limit: 1 });
      expect(pageNames(first.items)).toEqual(['userbound']);
      const since = first.newestCursor as string;
      await joinRole(crowi, temp, idOf('carol'));
      expect((await items({ limit: 100, since })).items).toEqual([]);
      expect(pageNames((await items({ limit: 100 })).items)).toEqual(['alice', 'bob', 'carol', 'userbound']);
      await leave('alice');
      expect(pageNames((await items({ limit: 100, cursor: first.nextCursor })).items)).toEqual(['bob', 'carol']);

      // Deactivation frees the normalized name, so a new Role can take the same display name.
      await mongoose.connection.collection('roles').updateOne({ _id: temp }, { $set: { status: 'inactive', normalizedName: `gone-${temp.toHexString()}` } });
      const expectGone = async () => {
        const gone = await items({ limit: 100 });
        expect([gone.items, gone.degraded]).toEqual([[], { clauses: ['match.1.roles'] }]);
      };
      await expectGone();

      const recreated = await createRole(crowi, { displayName: tempName });
      if (recreated.kind !== 'created') throw new Error(`role fixture: ${recreated.kind}`);
      for (const name of ['reader', 'bob']) await joinRole(crowi, recreated.role._id, idOf(name));
      await expectGone();
    });
  });
});
