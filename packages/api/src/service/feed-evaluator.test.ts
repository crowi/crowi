import type { FeedCondition, FeedDefinition, FeedItemsResponse } from '@crowi/api-contract';
import { Types } from 'mongoose';
import request from 'supertest';

import { binding, collectionOf, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { asModelAuthority, buildFeedServices } from 'src/test/feed-services';
import { readyPage } from 'src/test/hierarchy-fixtures';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';

import { buildPageListReadFilter } from 'src/models/page-list-read-filter';
import { readPageListScope } from 'src/service/page-authorization-read';

type Seeded = Awaited<ReturnType<typeof createTestUser>>;

const ROOT = '/fe';
const NOW = new Date('2026-06-15T12:00:00Z');
const credential = { kind: 'web' as const, scopes: new Set(['pages:read', 'pages:write']) };
const at = (iso: string) => new Date(iso);

const definition = (match: FeedCondition[], exclude?: FeedCondition[]): FeedDefinition => ({
  schemaVersion: 1,
  match,
  ...(exclude ? { exclude } : {}),
  sort: { by: 'updatedAt', dir: 'desc' },
});
const under = (prefix: string): FeedCondition => ({ field: 'path', op: 'prefix', values: [prefix] });

describe('feed evaluator', () => {
  let alice: Seeded;
  let bob: Seeded;
  let services: ReturnType<typeof buildFeedServices>;

  const insert = async (path: string, fields: Record<string, unknown> = {}) => {
    const { insertedId } = await collectionOf('pages').insertOne({
      path,
      status: 'published',
      grant: 1,
      grantedUsers: [alice.user._id],
      creator: alice.user._id,
      lastUpdateUser: alice.user._id,
      redirectTo: null,
      createdAt: at('2026-01-01T00:00:00Z'),
      updatedAt: at('2026-03-01T00:00:00Z'),
      ...fields,
    });
    return insertedId as Types.ObjectId;
  };

  const preview = async (def: FeedDefinition, reader = alice, extra: { limit?: number; cursor?: string } = {}): Promise<FeedItemsResponse> => {
    const result = await services.previewFeed({
      actorId: reader.user._id.toString(),
      hasRolesReadScope: false,
      credential,
      request: { definition: def, limit: extra.limit ?? 100, ...(extra.cursor ? { cursor: extra.cursor } : {}) },
      now: NOW,
    });
    if (result.kind !== 'ok') throw new Error(`preview failed: ${JSON.stringify(result)}`);
    return result.response;
  };
  const paths = async (def: FeedDefinition, reader = alice) => (await preview(def, reader)).items.map((item) => item.path).sort();
  const sorted = (...list: string[]) => [...list].sort();

  beforeAll(async () => {
    alice = await createTestUser({ name: 'FE Alice', username: 'feAlice', email: 'fe-alice@example.com' });
    bob = await createTestUser({ name: 'FE Bob', username: 'feBob', email: 'fe-bob@example.com' });
    services = buildFeedServices();
  });

  afterAll(async () => {
    await resetNonRootPolicies();
  });

  describe('conditions', () => {
    const base = `${ROOT}/cond`;
    beforeAll(async () => {
      await insert(`${base}/user/alice/memo`);
      await insert(`${base}/user/alice/memo/2026/day`, { creator: bob.user._id, lastUpdateUser: bob.user._id });
      await insert(`${base}/user/alice/notes/memo`, { lastUpdateUser: null });
      await insert(`${base}/user/bob/memo/`, { createdAt: at('2026-02-01T00:00:00Z'), updatedAt: at('2026-06-08T12:00:00Z') });
      await insert(`${base}/team`);
      await insert(`${base}/team/`);
      await insert(`${base}/team/x`);
      await insert(`${base}/teamwork`);
      await insert(`${base}/a.b`);
      await insert(`${base}/axb`);
    });
    const all = () => [
      `${base}/user/alice/memo`,
      `${base}/user/alice/memo/2026/day`,
      `${base}/user/alice/notes/memo`,
      `${base}/user/bob/memo/`,
      `${base}/team`,
      `${base}/team/`,
      `${base}/team/x`,
      `${base}/teamwork`,
      `${base}/a.b`,
      `${base}/axb`,
    ];

    it('matches exact, segment-bounded prefix and one-segment glob paths, with metacharacters literal', async () => {
      expect(await paths(definition([{ field: 'path', op: 'exact', values: [`${base}/team/`] }]))).toEqual([`${base}/team/`]);
      expect(await paths(definition([under(`${base}/team/`)]))).toEqual(sorted(`${base}/team`, `${base}/team/`, `${base}/team/x`));
      expect(await paths(definition([{ field: 'path', op: 'glob', values: [`${base}/user/*/memo`] }]))).toEqual(
        sorted(`${base}/user/alice/memo`, `${base}/user/alice/memo/2026/day`, `${base}/user/bob/memo/`),
      );
      expect(await paths(definition([under(`${base}/a.b`)]))).toEqual([`${base}/a.b`]);
      expect(await paths(definition([{ field: 'path', op: 'exact', values: [`${base}/team`, `${base}/axb`] }]))).toEqual(sorted(`${base}/team`, `${base}/axb`));
    });

    it('counts depth in non-empty segments, inclusively', async () => {
      // base itself has depth 2, so a child of base is depth 3
      const at3 = [`${base}/team`, `${base}/team/`, `${base}/teamwork`, `${base}/a.b`, `${base}/axb`];
      expect(await paths(definition([under(base), { field: 'depth', max: 3 }]))).toEqual(sorted(...at3));
      expect(await paths(definition([under(base), { field: 'depth', min: 4, max: 5 }]))).toEqual(
        sorted(`${base}/team/x`, `${base}/user/alice/memo`, `${base}/user/bob/memo/`),
      );
      expect(await paths(definition([under(base), { field: 'depth', min: 7 }]))).toEqual([`${base}/user/alice/memo/2026/day`]);
      expect(await paths(definition([{ field: 'depth', max: 0 }, under(base)]))).toEqual([]);
    });

    it('excludes what exclude selects', async () => {
      expect(await paths(definition([under(base)], [under(`${base}/user`), under(`${base}/team`)]))).toEqual(
        sorted(`${base}/teamwork`, `${base}/a.b`, `${base}/axb`),
      );
    });

    it('classifies page types as the search drivers do', async () => {
      await insert(`/user/feType/`);
      await insert(`/user/feType`);
      const typed = (type: 'portal' | 'public' | 'user') =>
        paths(
          definition([
            { field: 'type', in: [type] },
            { field: 'path', op: 'prefix', values: [`${base}`, '/user/feType'] },
          ]),
        );
      expect(await typed('user')).toEqual(sorted('/user/feType', '/user/feType/'));
      expect(await typed('portal')).toEqual(sorted(`${base}/team/`, `${base}/user/bob/memo/`));
      const publicPaths = all().filter((path) => !path.endsWith('/'));
      expect(await typed('public')).toEqual(sorted(...publicPaths));
      expect(await paths(definition([under(base), under('/user/feType')], [{ field: 'type', in: ['user'] }]))).toEqual([]);
      expect(await paths(definition([under(base)], [{ field: 'type', in: ['portal'] }]))).toEqual(sorted(...publicPaths));
    });

    it('matches authors, last updaters and the viewer; an unset last updater never matches', async () => {
      const onlyBob = [`${base}/user/alice/memo/2026/day`];
      expect(await paths(definition([under(base), { field: 'author', users: ['feBob'] }]))).toEqual(onlyBob);
      expect(await paths(definition([under(base), { field: 'author', viewer: true }]), bob)).toEqual(onlyBob);
      expect(await paths(definition([under(base), { field: 'lastUpdater', viewer: true }]))).toEqual(
        sorted(...all().filter((p) => !p.endsWith('/day') && !p.endsWith('/notes/memo'))),
      );
      expect((await paths(definition([under(base), { field: 'author', users: ['feBob', 'feAlice'] }]))).length).toBe(all().length);
    });

    it('includes the boundary instants of after, before and within', async () => {
      const bobMemo = `${base}/user/bob/memo/`;
      expect(await paths(definition([under(base), { field: 'createdAt', after: '2026-02-01T00:00:00Z' }]))).toEqual([bobMemo]);
      expect(await paths(definition([under(base), { field: 'updatedAt', before: '2026-03-01T00:00:00Z' }]))).not.toContain(bobMemo);
      expect((await paths(definition([under(base), { field: 'updatedAt', before: '2026-03-01T00:00:00Z' }]))).length).toBe(all().length - 1);
      // exactly now - 7d
      expect(await paths(definition([under(base), { field: 'updatedAt', after: { within: '1w' } }]))).toEqual([bobMemo]);
      expect(await paths(definition([under(base), { field: 'createdAt', after: '2026-02-01T00:00:00.001Z' }]))).toEqual([]);
    });
  });

  describe('lifecycle', () => {
    const base = `${ROOT}/life`;
    beforeAll(async () => {
      await insert(`${base}/published`);
      await insert(`${base}/legacy`, { status: null });
      for (const status of ['draft', 'deleted', 'wip', 'deprecated', 'renaming']) await insert(`${base}/${status}`, { status });
      await insert(`${base}/redirect`, { redirectTo: `${base}/published` });
      await insert(`${base}/others-draft`, { status: 'draft', creator: bob.user._id });
    });

    it('returns published and legacy rows only', async () => {
      expect(await paths(definition([under(base)]))).toEqual(sorted(`${base}/legacy`, `${base}/published`));
    });

    it('leaves the list scope including the reader own draft', async () => {
      const scope = await readPageListScope(crowi, alice.user._id, 'live');
      const listed = await crowi
        .model('Page')
        .find({ path: { $regex: `^${base}/` }, $and: [buildPageListReadFilter(scope)] })
        .select('path')
        .lean();
      expect(listed.map((page) => page.path)).toContain(`${base}/draft`);
    });
  });

  describe('cursor and since', () => {
    const base = `${ROOT}/cur`;
    const def = definition([under(base)]);
    let expected: string[];
    let feedId: string;

    beforeAll(async () => {
      const same = at('2026-04-02T00:00:00Z');
      const dated: [string, Date][] = [
        ['new', at('2026-04-03T00:00:00Z')],
        ['tie1', same],
        ['tie2', same],
        ['tie3', same],
        ['old', at('2026-04-01T00:00:00Z')],
      ];
      const ids = new Map<string, Types.ObjectId>();
      for (const [name, updatedAt] of dated) ids.set(name, await insert(`${base}/${name}`, { updatedAt }));
      for (const name of ['nullA', 'nullB']) ids.set(name, await insert(`${base}/${name}`, { updatedAt: null }));
      const missing = await insert(`${base}/missing`);
      await collectionOf('pages').updateOne({ _id: missing }, { $unset: { updatedAt: '' } });
      ids.set('missing', missing);
      await insert(`${base}/string`, { updatedAt: '2026-04-05T00:00:00Z' });

      const desc = (names: string[]) => [...names].sort((a, b) => String(ids.get(b)).localeCompare(String(ids.get(a))));
      expected = ['new', ...desc(['tie1', 'tie2', 'tie3']), 'old', ...desc(['nullA', 'nullB', 'missing'])].map((name) => `${base}/${name}`);
      const created = await services.createFeed({
        actorId: alice.user._id.toString(),
        hasRolesReadScope: false,
        request: { name: 'cur', visibility: 'private', definition: def },
      });
      if (created.kind !== 'ok') throw new Error('feed not created');
      feedId = created.response.feed.id;
    });

    const items = async (query: { limit: number; cursor?: string; since?: string }) => {
      const result = await services.listFeedItems({ actorId: alice.user._id.toString(), hasRolesReadScope: false, credential, feedId, query, now: NOW });
      if (result.kind !== 'ok') throw new Error(`items failed: ${JSON.stringify(result)}`);
      return result.response;
    };
    const walk = async (limit: number, since?: string) => {
      const seen: string[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await items({ limit, ...(cursor ? { cursor } : {}), ...(since ? { since } : {}) });
        seen.push(...page.items.map((item) => item.path));
        if (!page.nextCursor) return seen;
        cursor = page.nextCursor;
      }
    };

    it('orders dated then undated with id ties and never returns a string updatedAt', async () => {
      expect((await items({ limit: 100 })).items.map((item) => item.path)).toEqual(expected);
    });

    it.each([1, 2, 3, 5])('pages through without repeats or gaps at limit %i', async (limit) => {
      expect(await walk(limit)).toEqual(expected);
    });

    it('returns only the newer items for a dated since, and no undated one', async () => {
      const first = await items({ limit: 3 });
      expect(first.newestCursor).toBeDefined();
      const oldPosition = (await items({ limit: 5 })).nextCursor as string;
      expect(await walk(2, oldPosition)).toEqual(expected.slice(0, 4));
      expect((await items({ limit: 100, since: first.newestCursor as string })).items).toEqual([]);
    });

    it('returns every dated item and newer undated ids for an undated since', async () => {
      const undatedSince = (await items({ limit: 6 })).nextCursor as string;
      expect(await walk(2, undatedSince)).toEqual(expected.slice(0, 5));
    });
  });

  describe('items', () => {
    it('carries relation counts, a non-null policy access and the revision author of GET /pages, without a body', async () => {
      const path = `${ROOT}/items/doc`;
      const head = await publishPolicy(crowi, [binding('user', alice.user._id, 'manage')], { kind: 'page', anchorPageId: new Types.ObjectId() });
      const page = await readyPage(path, alice.user, { head });
      await crowi.model('Like').create({ page: page._id, user: bob.user._id });

      await asModelAuthority(async () => {
        const [item] = (await preview(definition([under(`${ROOT}/items`)]))).items;
        const listed = await request(app)
          .get('/api/pages/list')
          .query({ path: `${ROOT}/items/` })
          .set(authHeaders(alice.accessToken));
        expect(listed.status).toBe(200);
        const fromList = (listed.body.pages as { path: string; revision: { author: unknown } }[]).find((listedPage) => listedPage.path === path);

        expect(item).toMatchObject({ path, likerCount: 1, seenUsersCount: 0, isLiked: false });
        expect(item.access).not.toBeNull();
        expect(item.revision?.author).toEqual(fromList?.revision.author);
        expect(item.revision?.author).toMatchObject({ username: 'feAlice' });
        expect(item.revision).not.toHaveProperty('body');
      });
    });
  });
});
