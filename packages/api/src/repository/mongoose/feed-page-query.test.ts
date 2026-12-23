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
