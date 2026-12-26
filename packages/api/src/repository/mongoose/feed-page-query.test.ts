import { Types } from 'mongoose';

import { ensurePageIndexes, type PageModel } from 'src/models/page';
import { FeedPageQueryTimeoutError } from 'src/repository/page-repository';
import { readPageListScope } from 'src/service/page-authorization-read';
import type { FeedQueryPlan } from 'src/service/feed-query-plan';
import { captureQueries, collectionOf } from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';

import { buildFeedPageFilter, FEED_PAGE_SORT } from './feed-query-filter';
import { createMongoosePageRepository } from './page-repository';

const ROOT = '/fq';

type Seeded = Awaited<ReturnType<typeof createTestUser>>;

const emptyPlan: FeedQueryPlan = { match: [], exclude: [] };
const anchored: FeedQueryPlan = { match: [{ kind: 'path', values: [{ op: 'prefix', segments: ['fq', 'sub'] }] }], exclude: [] };

describe('feed page query', () => {
  let user: Seeded;

  const scopeOf = () => readPageListScope(crowi, user.user._id, 'live');

  beforeAll(async () => {
    await ensurePageIndexes(crowi);
    user = await createTestUser({ name: 'FQ User', username: 'fqUser', email: 'fq@example.com' });
    await collectionOf('pages').insertMany(
      Array.from({ length: 200 }, (_, i) => ({
        path: i % 10 === 0 ? `${ROOT}/sub/p${i}` : `${ROOT}/p${i}`,
        status: 'published',
        grant: 1,
        grantedUsers: [],
        creator: user.user._id,
        lastUpdateUser: user.user._id,
        redirectTo: null,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date(Date.UTC(2026, 2, 1, 0, i)),
      })),
    );
  });

  it('runs one Page find with the scope, lifecycle, plan, bounds, order, limit + 1, time limit and projection', async () => {
    const repository = createMongoosePageRepository(crowi.model('Page'), crowi);
    const scope = await scopeOf();
    const cursor = { updatedAt: new Date('2026-04-01T00:00:00Z'), id: new Types.ObjectId().toHexString() };
    const since = { updatedAt: new Date('2026-01-01T00:00:00Z'), id: new Types.ObjectId().toHexString() };
    const capture = captureQueries();
    let result: Awaited<ReturnType<typeof repository.findFeedPage>>;
    try {
      result = await repository.findFeedPage({ scope, plan: anchored, cursor, since, limit: 5 });
    } finally {
      capture.restore();
    }
    const finds = capture.records.filter((record) => record.model === 'Page');
    expect(finds).toHaveLength(1);
    expect(finds[0].options).toMatchObject({ limit: 6, sort: FEED_PAGE_SORT, maxTimeMS: 2000 });
    expect(finds[0].fields).toMatchObject({ yjsState: 0 });
    const and = (finds[0].filter as { $and: unknown[] }).$and;
    expect(and).toEqual(
      expect.arrayContaining([{ redirectTo: null, status: { $in: [null, 'published'] } }, { $or: [{ updatedAt: { $type: 'date' } }, { updatedAt: null }] }]),
    );
    expect(and).toHaveLength(6);
    expect(result.rows).toHaveLength(5);
    expect(result.hasMore).toBe(true);
    expect(result.rows.map((row) => row.path)).toEqual([190, 180, 170, 160, 150].map((i) => `${ROOT}/sub/p${i}`));
  });

  it('counts the Pages the items select, exactly up to 100 and capped above', async () => {
    const repository = createMongoosePageRepository(crowi.model('Page'), crowi);
    const scope = await scopeOf();
    const count = (min: number, extra: FeedQueryPlan['exclude'] = []) =>
      repository.countFeedPages({
        scope,
        plan: { match: [{ kind: 'time', field: 'updatedAt', after: new Date(Date.UTC(2026, 2, 1, 0, min)) }], exclude: extra },
      });
    expect(await count(101)).toEqual({ kind: 'count', value: 99, capped: false });
    expect(await count(100)).toEqual({ kind: 'count', value: 100, capped: false });
    expect(await count(99)).toEqual({ kind: 'count', value: 100, capped: true });
    // 20 of the 200 Pages are under `/fq/sub`; excluding them leaves the rest.
    expect(await count(180, anchored.match)).toEqual({ kind: 'count', value: 18, capped: false });
    expect(await repository.countFeedPages({ scope, plan: anchored })).toEqual({ kind: 'count', value: 20, capped: false });
  });

  it('counts neither a Page the reader may not read nor one outside the feed lifecycle', async () => {
    const repository = createMongoosePageRepository(crowi.model('Page'), crowi);
    const scope = await scopeOf();
    const base = { grantedUsers: [], creator: user.user._id, lastUpdateUser: user.user._id, redirectTo: null, createdAt: new Date(), updatedAt: new Date() };
    await collectionOf('pages').insertMany([
      { ...base, path: '/fq-count/readable', status: 'published', grant: 1 },
      { ...base, path: '/fq-count/private', status: 'published', grant: 4, creator: new Types.ObjectId() },
      { ...base, path: '/fq-count/draft', status: 'draft', grant: 1 },
      { ...base, path: '/fq-count/moved', status: 'published', grant: 1, redirectTo: '/fq-count/readable' },
    ]);
    try {
      const plan: FeedQueryPlan = { match: [{ kind: 'path', values: [{ op: 'prefix', segments: ['fq-count'] }] }], exclude: [] };
      expect(await repository.countFeedPages({ scope, plan })).toEqual({ kind: 'count', value: 1, capped: false });
    } finally {
      await collectionOf('pages').deleteMany({ path: /^\/fq-count\// });
    }
  });

  it('answers unknown instead of rejecting when the count fails', async () => {
    const scope = await scopeOf();
    for (const error of [Object.assign(new Error('MaxTimeMSExpired'), { code: 50 }), new Error('connection lost')]) {
      const query = { maxTimeMS: () => query, exec: () => Promise.reject(error) };
      const pages = { countDocuments: () => query } as unknown as PageModel;
      expect(await createMongoosePageRepository(pages, crowi).countFeedPages({ scope, plan: emptyPlan })).toEqual({ kind: 'unknown' });
    }
  });

  it('turns only a MongoDB code 50 failure of the Page find into FeedPageQueryTimeoutError', async () => {
    const scope = await scopeOf();
    const readFailingWith = (error: Error) => {
      const query = { sort: () => query, limit: () => query, select: () => query, maxTimeMS: () => query, exec: () => Promise.reject(error) };
      const pages = { find: () => query } as unknown as PageModel;
      return createMongoosePageRepository(pages, crowi).findFeedPage({ scope, plan: emptyPlan, limit: 5 });
    };
    await expect(readFailingWith(Object.assign(new Error('MaxTimeMSExpired'), { code: 50 }))).rejects.toBeInstanceOf(FeedPageQueryTimeoutError);
    const other = Object.assign(new Error('BadValue'), { code: 2 });
    await expect(readFailingWith(other)).rejects.toBe(other);
  });

  it('puts every clause into one $and and negates exclude with $nor', async () => {
    const scope = await scopeOf();
    const id = new Types.ObjectId().toHexString();
    const filter = buildFeedPageFilter({
      scope,
      plan: {
        match: [
          { kind: 'path', values: [{ op: 'glob', segments: ['a.b', '*'] }] },
          { kind: 'depth', max: 0 },
          { kind: 'depth', min: 2, max: 4 },
          { kind: 'user', field: 'lastUpdateUser', userIds: [id] },
          { kind: 'time', field: 'createdAt', after: new Date(0), before: new Date(1) },
          { kind: 'pageType', types: ['portal', 'public'] },
        ],
        exclude: [{ kind: 'pageType', types: ['user'] }],
      },
    }) as unknown as { $and: Record<string, any>[] };
    const and = filter.$and;
    expect(and[3].path.$regex.source).toBe(/^\/a\.b\/[^/]+(?:\/.*)?$/.source);
    expect(and[4].path.$regex.source).toBe(/^\/$/.source);
    expect(and[5].path.$regex.source).toBe(/^(?:\/[^/]+){2,4}\/?$/.source);
    expect(and[6]).toEqual({ lastUpdateUser: { $in: [new Types.ObjectId(id)] } });
    expect(and[7]).toEqual({ createdAt: { $gte: new Date(0), $lte: new Date(1) } });
    expect(and[8].$or).toEqual([
      { $and: [{ path: { $regex: /\/$/ } }, { $nor: [{ path: { $regex: /^\/user\// } }] }] },
      { $and: [{ path: { $not: /\/$/ } }, { $nor: [{ path: { $regex: /^\/user\// } }] }] },
    ]);
    expect(and[9]).toEqual({ $nor: [{ path: { $regex: /^\/user\// } }] });
  });

  it('selects a creator among 501 ids in one find, and nothing or everything for an empty creator set', async () => {
    const repository = createMongoosePageRepository(crowi.model('Page'), crowi);
    const scope = await scopeOf();
    const userIds = [...Array.from({ length: 500 }, () => new Types.ObjectId().toHexString()), user.user._id.toString()];
    const creator = (ids: string[]) => ({ kind: 'user' as const, field: 'creator' as const, userIds: ids });
    const capture = captureQueries();
    let found: Awaited<ReturnType<typeof repository.findFeedPage>>;
    try {
      found = await repository.findFeedPage({ scope, plan: { match: [creator(userIds)], exclude: [] }, limit: 5 });
    } finally {
      capture.restore();
    }
    const finds = capture.records.filter((record) => record.model === 'Page');
    expect(finds).toHaveLength(1);
    expect(finds[0].options).toMatchObject({ limit: 6, maxTimeMS: 2000 });
    expect([found.rows.length, found.hasMore]).toEqual([5, true]);

    expect((await repository.findFeedPage({ scope, plan: { match: [creator([])], exclude: [] }, limit: 5 })).rows).toEqual([]);
    expect((await repository.findFeedPage({ scope, plan: { match: [], exclude: [creator([])] }, limit: 5 })).rows).toHaveLength(5);
  });

  it('reads search candidates at their exact time, under the scope, lifecycle, plan and bounds, from the primary', async () => {
    const repository = createMongoosePageRepository(crowi.model('Page'), crowi);
    const scope = await scopeOf();
    const stored = await collectionOf('pages')
      .find({ path: { $in: [`${ROOT}/sub/p0`, `${ROOT}/sub/p10`, `${ROOT}/p1`, `${ROOT}/p2`] } })
      .toArray();
    const positionOf = (path: string) => {
      const doc = stored.find((page) => page.path === path) as { _id: Types.ObjectId; updatedAt: Date };
      return { id: doc._id.toHexString(), updatedAt: doc.updatedAt };
    };
    const stale = { ...positionOf(`${ROOT}/p2`), updatedAt: new Date(positionOf(`${ROOT}/p2`).updatedAt.getTime() + 1) };
    const candidates = [positionOf(`${ROOT}/sub/p10`), positionOf(`${ROOT}/sub/p0`), positionOf(`${ROOT}/p1`), stale];
    const upperBound = new Date('2026-05-01T00:00:00Z');

    const capture = captureQueries();
    let rows: Awaited<ReturnType<typeof repository.findFeedCandidates>>;
    try {
      rows = await repository.findFeedCandidates({ scope, plan: anchored, candidates, upperBound });
    } finally {
      capture.restore();
    }
    expect(rows.map((row) => row.path).sort()).toEqual([`${ROOT}/sub/p0`, `${ROOT}/sub/p10`]);
    const finds = capture.records.filter((record) => record.model === 'Page');
    expect(finds).toHaveLength(1);
    expect(finds[0].options).toMatchObject({ maxTimeMS: 2000, readPreference: expect.objectContaining({ mode: 'primary' }) });
    // The access projection of the same request finds the document each row was read from.
    expect(rows.every((row) => repository.listStorage.getRowPage(row, scope) !== undefined)).toBe(true);

    const positionCapture = captureQueries();
    let positions: Awaited<ReturnType<typeof repository.findReadableFeedPositions>>;
    try {
      positions = await repository.findReadableFeedPositions({ scope, candidates, upperBound });
    } finally {
      positionCapture.restore();
    }
    const positionFinds = positionCapture.records.filter((record) => record.model === 'Page');
    expect(positionFinds).toHaveLength(1);
    expect(positionFinds[0].options).toMatchObject({ maxTimeMS: 2000, readPreference: expect.objectContaining({ mode: 'primary' }) });
    expect(positions.map((position) => position.id).sort()).toEqual(
      candidates
        .slice(0, 3)
        .map((position) => position.id)
        .sort(),
    );
    expect(Object.keys(positions[0]).sort()).toEqual(['id', 'updatedAt']);

    const at = positionOf(`${ROOT}/sub/p10`);
    const bounded = async (extra: object) =>
      (await repository.findReadableFeedPositions({ scope, candidates, upperBound, ...extra })).map((position) => position.id);
    expect(await bounded({ cursor: at })).not.toContain(at.id);
    expect(await bounded({ since: at })).not.toContain(at.id);
    expect(await bounded({ upperBound: positionOf(`${ROOT}/p1`).updatedAt })).not.toContain(at.id);
    expect(await repository.findFeedCandidates({ scope, plan: anchored, candidates: [], upperBound })).toEqual([]);
  });

  it('reads no search candidate the reader may not be shown, even at its exact time', async () => {
    const repository = createMongoosePageRepository(crowi.model('Page'), crowi);
    const scope = await scopeOf();
    const other = new Types.ObjectId();
    const updatedAt = new Date('2026-02-01T00:00:00Z');
    const hidden = {
      draft: { status: 'draft' },
      stub: { redirectTo: `${ROOT}/p1` },
      private: { grant: 4, grantedUsers: [other], creator: other },
      visible: {},
    };
    const ids = new Map(Object.keys(hidden).map((name) => [name, new Types.ObjectId()]));
    await collectionOf('pages').insertMany(
      Object.entries(hidden).map(([name, fields]) => ({
        _id: ids.get(name),
        path: `${ROOT}/sub/unreadable-${name}`,
        status: 'published',
        grant: 1,
        grantedUsers: [],
        creator: user.user._id,
        lastUpdateUser: user.user._id,
        redirectTo: null,
        createdAt: updatedAt,
        updatedAt,
        ...fields,
      })),
    );
    const candidates = [...ids.values()].map((id) => ({ id: id.toHexString(), updatedAt }));
    const upperBound = new Date('2026-05-01T00:00:00Z');
    const visible = ids.get('visible')?.toHexString();
    expect((await repository.findFeedCandidates({ scope, plan: anchored, candidates, upperBound })).map((row) => row.id)).toEqual([visible]);
    expect((await repository.findReadableFeedPositions({ scope, candidates, upperBound })).map((position) => position.id)).toEqual([visible]);
  });

  const stagesOf = async (plan: FeedQueryPlan): Promise<string[]> => {
    const explained = (await crowi
      .model('Page')
      .find(buildFeedPageFilter({ scope: await scopeOf(), plan }))
      .sort(FEED_PAGE_SORT)
      .limit(51)
      .explain('queryPlanner')) as unknown as { queryPlanner: { winningPlan: unknown } };
    const stages: string[] = [];
    const walk = (node: unknown): void => {
      if (node === null || typeof node !== 'object') return;
      for (const [key, value] of Object.entries(node)) {
        if (key === 'stage') stages.push(value as string);
        else walk(value);
      }
    };
    walk(explained.queryPlanner.winningPlan);
    return stages;
  };

  it('plans broad newest-first without a collection scan or a blocking sort', async () => {
    const stages = await stagesOf(emptyPlan);
    expect(stages).not.toContain('COLLSCAN');
    expect(stages).not.toContain('SORT');
  });

  it('plans an anchored path without a collection scan', async () => {
    expect(await stagesOf(anchored)).not.toContain('COLLSCAN');
  });
});
