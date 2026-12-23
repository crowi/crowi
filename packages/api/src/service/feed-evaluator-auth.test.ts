import type { FeedCondition, FeedDefinition } from '@crowi/api-contract';
import { Types } from 'mongoose';

import { binding, captureQueries, collectionOf, joinRole, makeRole, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { asModelAuthority, buildFeedServices } from 'src/test/feed-services';
import { createTestUser } from 'src/test/test-helpers';
import { crowi } from 'src/test/setup';

type Seeded = Awaited<ReturnType<typeof createTestUser>>;

const ROOT = '/fa';
const credential = { kind: 'web' as const, scopes: new Set(['pages:read']) };
const under = (prefix: string): FeedCondition => ({ field: 'path', op: 'prefix', values: [prefix] });
const definition = (prefix: string): FeedDefinition => ({ schemaVersion: 1, match: [under(prefix)], sort: { by: 'updatedAt', dir: 'desc' } });

describe('feed evaluator authorization', () => {
  let alice: Seeded;
  let bob: Seeded;
  let admin: Seeded;
  let services: ReturnType<typeof buildFeedServices>;
  let minute = 0;

  const insert = async (path: string, fields: Record<string, unknown>) => {
    minute += 1;
    await collectionOf('pages').insertOne({
      path,
      status: 'published',
      grant: 1,
      grantedUsers: [],
      creator: alice.user._id,
      lastUpdateUser: alice.user._id,
      redirectTo: null,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date(Date.UTC(2026, 2, 1, 0, minute)),
      ...fields,
    });
  };

  const preview = async (reader: Seeded, prefix: string, extra: { limit?: number; cursor?: string } = {}) => {
    const result = await services.previewFeed({
      actorId: reader.user._id.toString(),
      hasRolesReadScope: false,
      credential,
      request: { definition: definition(prefix), limit: extra.limit ?? 100, ...(extra.cursor ? { cursor: extra.cursor } : {}) },
      now: new Date(),
    });
    if (result.kind !== 'ok') throw new Error(`preview failed: ${JSON.stringify(result)}`);
    return result.response;
  };
  const paths = async (reader: Seeded, prefix: string) => (await preview(reader, prefix)).items.map((item) => item.path).sort();

  beforeAll(async () => {
    alice = await createTestUser({ name: 'FA Alice', username: 'faAlice', email: 'fa-alice@example.com' });
    bob = await createTestUser({ name: 'FA Bob', username: 'faBob', email: 'fa-bob@example.com' });
    admin = await createTestUser({ name: 'FA Admin', username: 'faAdmin', email: 'fa-admin@example.com', admin: true });
    services = buildFeedServices();
  });

  afterAll(async () => {
    await resetNonRootPolicies();
  });

  describe('legacy grants', () => {
    const base = `${ROOT}/legacy`;
    beforeAll(async () => {
      await insert(`${base}/public`, {});
      for (const [name, grant] of [
        ['restricted', 2],
        ['specified', 3],
        ['owner', 4],
      ] as const) {
        await insert(`${base}/${name}-alice`, { grant, grantedUsers: [alice.user._id] });
        await insert(`${base}/${name}-bob`, { grant, grantedUsers: [bob.user._id] });
      }
    });

    it('returns only what each reader is granted', async () => {
      // Alice created every page, so she reads all of them.
      expect((await paths(alice, base)).length).toBe(7);
      expect(await paths(bob, base)).toEqual([`${base}/owner-bob`, `${base}/public`, `${base}/restricted-bob`, `${base}/specified-bob`].sort());
    });

    it('gives an administrator what an equivalent user gets', async () => {
      expect(await paths(admin, base)).toEqual([`${base}/public`]);
    });
  });

  describe('policy model', () => {
    const base = `${ROOT}/model`;
    beforeAll(async () => {
      const role = await makeRole(crowi);
      await joinRole(crowi, role, bob.user._id);
      const scope = () => ({ kind: 'page' as const, anchorPageId: new Types.ObjectId() });
      const byRole = await publishPolicy(crowi, [binding('role', role, 'read'), binding('user', alice.user._id, 'manage')], scope());
      const aliceOnly = await publishPolicy(crowi, [binding('user', alice.user._id, 'manage')], scope());
      await insert(`${base}/shared`, { effectiveAccessPolicyId: byRole._id, authorizationPath: `${base}/shared` });
      await insert(`${base}/private`, { effectiveAccessPolicyId: aliceOnly._id, authorizationPath: `${base}/private` });
    });

    it('returns only what each reader is admitted to, with the caller access, for admins too', async () => {
      await asModelAuthority(async () => {
        expect(await paths(alice, base)).toEqual([`${base}/private`, `${base}/shared`]);
        expect(await paths(bob, base)).toEqual([`${base}/shared`]);
        expect(await paths(admin, base)).toEqual([]);
        const items = (await preview(bob, base)).items;
        expect(items.map((item) => item.access?.accountLevel)).toEqual(['read']);
      });
    });
  });

  it('lets hidden pages change neither the page size, the cursor nor hasMore', async () => {
    const base = `${ROOT}/hidden`;
    for (let i = 0; i < 6; i++) {
      await insert(`${base}/v${i}`, {});
      await insert(`${base}/h${i}`, { grant: 4, grantedUsers: [alice.user._id] });
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let step = 0; step < 3; step++) {
      const page = await preview(bob, base, { limit: 2, ...(cursor ? { cursor } : {}) });
      expect(page.items.length).toBe(2);
      seen.push(...page.items.map((item) => item.path));
      cursor = page.nextCursor;
      expect(cursor !== undefined).toBe(step < 2);
    }
    expect(seen).toEqual([5, 4, 3, 2, 1, 0].map((i) => `${base}/v${i}`));
  });

  it('reads no Page for a feed the caller cannot see', async () => {
    const created = await services.createFeed({
      actorId: alice.user._id.toString(),
      hasRolesReadScope: false,
      request: { name: 'private', visibility: 'private', definition: definition(ROOT) },
    });
    if (created.kind !== 'ok') throw new Error('feed not created');
    const capture = captureQueries();
    try {
      const result = await services.listFeedItems({
        actorId: bob.user._id.toString(),
        hasRolesReadScope: false,
        credential,
        feedId: created.response.feed.id,
        query: { limit: 10 },
        now: new Date(),
      });
      expect(result).toEqual({ kind: 'not-found' });
    } finally {
      capture.restore();
    }
    expect(capture.records.filter((record) => record.model === 'Page')).toEqual([]);
  });
});
