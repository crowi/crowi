import type { FeedCondition, FeedDefinition } from '@crowi/api-contract';
import { Types } from 'mongoose';

import { createFeedSearchViewer } from 'src/adapters/mongoose/page-list-read-authorizer';
import { readPageListScope } from 'src/service/page-authorization-read';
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

describe('keyword feeds against the pages themselves', () => {
  let alice: Seeded;
  let bob: Seeded;
  let admin: Seeded;
  let services: ReturnType<typeof buildFeedServices>;
  let minute = 0;

  const BASE = `${ROOT}/kw`;
  const stampOf = (n: number) => new Date(Date.UTC(2026, 3, 1, 0, n));

  /** A page with its own current revision; `pointer` points it at another page's revision instead. */
  const insert = async (path: string, body: string, fields: Record<string, unknown> = {}) => {
    minute += 1;
    const pageId = new Types.ObjectId();
    const revisionId = new Types.ObjectId();
    await collectionOf('revisions').insertOne({ _id: revisionId, page: pageId, path, body, format: 'markdown', author: alice.user._id });
    await collectionOf('pages').insertOne({
      _id: pageId,
      path,
      revision: revisionId,
      status: 'published',
      grant: 1,
      grantedUsers: [],
      creator: alice.user._id,
      lastUpdateUser: alice.user._id,
      redirectTo: null,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: stampOf(minute),
      ...fields,
    });
    return { pageId, revisionId };
  };

  const keywordDefinition = (prefix: string, extra: FeedCondition[] = [], exclude?: FeedCondition[]): FeedDefinition => ({
    schemaVersion: 1,
    match: [under(prefix), { field: 'text', query: 'needle' }, ...extra],
    ...(exclude ? { exclude } : {}),
    sort: { by: 'updatedAt', dir: 'desc' },
  });

  const preview = async (reader: Seeded, given: FeedDefinition, extra: { limit?: number; cursor?: string } = {}) => {
    const result = await services.previewFeed({
      actorId: reader.user._id.toString(),
      hasRolesReadScope: false,
      credential,
      request: { definition: given, limit: extra.limit ?? 100, ...(extra.cursor ? { cursor: extra.cursor } : {}) },
      now: new Date(),
    });
    if (result.kind !== 'ok') throw new Error(`preview failed: ${JSON.stringify(result)}`);
    return result.response;
  };

  const walk = async (reader: Seeded, given: FeedDefinition, limit: number) => {
    const found: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await preview(reader, given, { limit, ...(cursor ? { cursor } : {}) });
      found.push(...page.items.map((item) => item.path));
      cursor = page.nextCursor;
    } while (cursor);
    return found;
  };

  beforeAll(async () => {
    alice = await createTestUser({ name: 'KW Alice', username: 'kwAlice', email: 'kw-alice@example.com' });
    bob = await createTestUser({ name: 'KW Bob', username: 'kwBob', email: 'kw-bob@example.com' });
    admin = await createTestUser({ name: 'KW Admin', username: 'kwAdmin', email: 'kw-admin@example.com', admin: true });
    services = buildFeedServices();
  });

  afterAll(async () => {
    await resetNonRootPolicies();
  });

  it('gives the search driver the identity and authorization of the issued scope, and nothing for a forged one', async () => {
    const bridge = createFeedSearchViewer();
    const id = bob.user._id.toString();
    const legacy = await readPageListScope(crowi, bob.user._id, 'live');
    expect(bridge(legacy, 'kwBob')).toEqual({
      viewer: { id, username: 'kwBob' },
      authorization: { level: 'read', authority: 'legacy', allowedPolicyIds: [], allowedClaims: [], modelState: 'unavailable' },
    });
    expect(() => bridge({ ...legacy }, 'kwBob')).toThrow('not issued');
    expect(() => bridge({ kind: 'legacy', authority: 'legacy', actorId: admin.user._id.toString(), lifecycle: 'live' }, 'kwAdmin')).toThrow('not issued');

    await asModelAuthority(async () => {
      const scope = await readPageListScope(crowi, bob.user._id, 'live');
      if (scope.kind !== 'model') throw new Error(`unexpected scope ${scope.kind}`);
      expect(bridge(scope, 'kwBob')).toEqual({
        viewer: { id, username: 'kwBob' },
        authorization: {
          level: 'read',
          authority: 'model',
          modelState: 'ready',
          allowedPolicyIds: scope.allowedPolicyIds,
          allowedClaims: scope.allowedClaims,
        },
      });
      const denied = await readPageListScope(crowi, new Types.ObjectId(), 'live');
      expect([denied.kind, bridge(denied, 'nobody')]).toEqual(['denied', null]);
    });
  });

  it('never matches through a revision that is not the readable page’s own, whoever reads', async () => {
    const base = `${BASE}/pointer`;
    await insert(`${base}/readable`, 'needle of the public page');
    const secret = await insert(`${base}/secret`, 'needle only alice may read', { grant: 4, grantedUsers: [alice.user._id] });
    await insert(`${base}/borrowed`, 'nothing', { revision: secret.revisionId });
    const staged = await insert(`${base}/bad-stage`, 'needle staged elsewhere');
    await collectionOf('revisions').updateOne(
      { _id: staged.revisionId },
      { $set: { authorizationStage: { id: new Types.ObjectId(), pageId: new Types.ObjectId(), accessVectorDigest: 'x' } } },
    );

    const paths = async (reader: Seeded) => (await preview(reader, keywordDefinition(base))).items.map((item) => item.path);
    expect(await paths(bob)).toEqual([`${base}/readable`]);
    expect(await paths(admin)).toEqual([`${base}/readable`]);
    expect(await paths(alice)).toEqual([`${base}/secret`, `${base}/readable`]);
  });

  it('returns each reader every granted match once, newest first, past the search page size and across ties', async () => {
    const base = `${BASE}/many`;
    const expected: string[] = [];
    for (let i = 0; i < 230; i++) {
      // Pairs share an updatedAt, so the order between them comes from the id.
      const hidden = i % 10 === 0;
      await insert(`${base}/p${i}`, 'needle', {
        updatedAt: stampOf(1000 + Math.floor(i / 2)),
        ...(hidden ? { grant: 4, grantedUsers: [alice.user._id] } : {}),
      });
      if (!hidden) expected.unshift(`${base}/p${i}`);
    }
    const found = await walk(bob, keywordDefinition(base), 60);
    expect(found).toEqual(expected);
    // A Page condition that leaves few of them: the walk goes on through pages the condition rejects.
    const narrowed = await preview(bob, keywordDefinition(base, [{ field: 'path', op: 'exact', values: [`${base}/p1`] }]), { limit: 5 });
    expect([narrowed.items.map((item) => item.path), narrowed.nextCursor]).toEqual([[`${base}/p1`], undefined]);
  });

  it('keeps the model authority, roles and exclusions on the returned pages', async () => {
    const base = `${BASE}/model`;
    const role = await makeRole(crowi, 'kw-writers');
    await joinRole(crowi, role, bob.user._id);
    const scope = () => ({ kind: 'page' as const, anchorPageId: new Types.ObjectId() });
    const byRole = await publishPolicy(crowi, [binding('role', role, 'read'), binding('user', alice.user._id, 'manage')], scope());
    const aliceOnly = await publishPolicy(crowi, [binding('user', alice.user._id, 'manage')], scope());
    await insert(`${base}/shared`, 'needle', { effectiveAccessPolicyId: byRole._id, authorizationPath: `${base}/shared` });
    await insert(`${base}/private`, 'needle', { effectiveAccessPolicyId: aliceOnly._id, authorizationPath: `${base}/private` });
    await insert(`${base}/by-bob`, 'needle', { effectiveAccessPolicyId: byRole._id, authorizationPath: `${base}/by-bob`, creator: bob.user._id });

    await asModelAuthority(async () => {
      const paths = async (reader: Seeded, given: FeedDefinition) => (await preview(reader, given)).items.map((item) => item.path);
      expect(await paths(alice, keywordDefinition(base))).toEqual([`${base}/by-bob`, `${base}/private`, `${base}/shared`]);
      expect(await paths(bob, keywordDefinition(base))).toEqual([`${base}/by-bob`, `${base}/shared`]);
      expect(await paths(admin, keywordDefinition(base))).toEqual([]);
      expect(await paths(alice, keywordDefinition(base, [{ field: 'author', users: ['kwBob'], viewer: true }]))).toHaveLength(3);
      expect(await paths(alice, keywordDefinition(base, [], [{ field: 'author', users: ['kwBob'] }]))).toEqual([`${base}/private`, `${base}/shared`]);
      // Bob may select the role he is in; its members are expanded beside the keyword.
      const stored = await collectionOf('roles').findOne({ _id: role });
      expect(await paths(bob, keywordDefinition(base, [{ field: 'author', roles: [stored?.displayName as string] }]))).toEqual([`${base}/by-bob`]);
    });
  });

  it('finds a page saved after the previous poll', async () => {
    const base = `${BASE}/poll`;
    const created = await services.createFeed({
      actorId: alice.user._id.toString(),
      hasRolesReadScope: false,
      request: { name: 'poll', visibility: 'private', definition: keywordDefinition(base) },
    });
    if (created.kind !== 'ok') throw new Error('feed not created');
    const read = async (since?: string) => {
      const result = await services.listFeedItems({
        actorId: alice.user._id.toString(),
        hasRolesReadScope: false,
        credential,
        feedId: created.response.feed.id,
        query: { limit: 10, ...(since ? { since } : {}) },
        now: new Date(),
      });
      if (result.kind !== 'ok') throw new Error(`read failed: ${result.kind}`);
      return result.response;
    };
    await insert(`${base}/old`, 'needle');
    const first = await read();
    expect(first.items.map((item) => item.path)).toEqual([`${base}/old`]);
    await insert(`${base}/new`, 'needle', { updatedAt: new Date(Date.now() - 1) });
    expect((await read(first.newestCursor)).items.map((item) => item.path)).toEqual([`${base}/new`]);
  });

  it('polls from the watermark of a first read that matched nothing without losing the matches behind it', async () => {
    const base = `${BASE}/poll-empty`;
    const start = Date.now();
    await insert(`${base}/old`, 'needle', { updatedAt: new Date(start - 60_000) });
    const fillers: { updatedAt: string; id: string }[] = [];
    for (let i = 5; i > 0; i--) {
      const updatedAt = new Date(start - 30_000 + i);
      const { pageId } = await insert(`${base}/filler${i}`, 'nothing', { updatedAt });
      fillers.push({ updatedAt: updatedAt.toISOString(), id: pageId.toHexString() });
    }
    // The first request spends its five search calls before reaching the match; later ones ask the real driver.
    const real = crowi.getSearcher();
    if (!real) throw new Error('no search driver');
    let stubbed = 0;
    const polling = buildFeedServices(() => ({
      ...real,
      supportsAuthorizationFilter: true,
      capabilities: async () => ({ timeSort: true, indexLagMs: 0 }),
      query: async (query) => (stubbed < fillers.length ? { total: 0, hits: [], next: fillers[stubbed++] } : real.query(query)),
    }));
    const created = await polling.createFeed({
      actorId: alice.user._id.toString(),
      hasRolesReadScope: false,
      request: { name: 'poll-empty', visibility: 'private', definition: keywordDefinition(base) },
    });
    if (created.kind !== 'ok') throw new Error('feed not created');
    const read = async (query: { cursor?: string; since?: string } = {}) => {
      const result = await polling.listFeedItems({
        actorId: alice.user._id.toString(),
        hasRolesReadScope: false,
        credential,
        feedId: created.response.feed.id,
        query: { limit: 10, ...query },
        now: new Date(),
      });
      if (result.kind !== 'ok') throw new Error(`read failed: ${result.kind}`);
      return result.response;
    };

    const first = await read();
    expect([first.items, first.newestCursor !== undefined, first.nextCursor !== undefined]).toEqual([[], true, true]);
    const rest = await read({ cursor: first.nextCursor });
    expect([rest.items.map((item) => item.path), rest.nextCursor]).toEqual([[`${base}/old`], undefined]);
    // Saved after the first read, hence above its watermark.
    await new Promise((resolve) => setImmediate(resolve));
    await insert(`${base}/new`, 'needle', { updatedAt: new Date() });
    expect((await read({ since: first.newestCursor })).items.map((item) => item.path)).toEqual([`${base}/new`]);
  });
});
