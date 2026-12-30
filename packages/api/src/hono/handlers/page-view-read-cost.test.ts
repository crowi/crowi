import { binding, captureQueries, collectionOf, joinRole, makeRole, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import * as cutover from 'src/test/cutover-fixtures';
import * as hierarchy from 'src/test/hierarchy-fixtures';
import * as helpers from 'src/test/page-write-helpers';
import { getPageWriteBoundaryMode, setPageWriteBoundaryMode } from 'src/models/page-write-boundary';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import * as evaluator from 'src/service/page-authorization-evaluator';
import { clearVerifiedBindingsForTests } from 'src/service/page-access/verified-bindings-cache';
import mongoose, { Types } from 'mongoose';
import request from 'supertest';

/**
 * What opening a page costs the database, per authority mode: how many times the model snapshot is resolved and how
 * many authorization reads each resolution issues. Counts are logical reads (one Mongoose query each).
 */

const PATH = '/page-view-read-cost/doc';
const AUTHORIZATION_MODELS = ['User', 'Role', 'UserAuthorizationState', 'Page', 'PageAccessPolicy', 'PageAccessSnapshotManifest', 'PageAccessGrant'];

type Seeded = Awaited<ReturnType<typeof createTestUser>>;
type Query = { page_id?: string; path?: string; revision_id?: string };

describe('GET /api/pages: database reads per page view', () => {
  let creator: Seeded;
  let reader: Seeded;
  let pageId: string;
  let firstRevision: string;

  beforeAll(async () => {
    creator = await createTestUser({ name: 'RC Creator', username: 'readCostCreator', email: 'read-cost-creator@example.com' });
    reader = await createTestUser({ name: 'RC Reader', username: 'readCostReader', email: 'read-cost-reader@example.com' });
    // One active Role and one policy: the cost the model counts are stated for.
    const role = await makeRole(crowi);
    await joinRole(crowi, role, reader.user._id);
    const page = await hierarchy.readyPage(PATH, creator.user);
    const head = await publishPolicy(crowi, [binding('role', role, 'read'), binding('user', creator.user._id, 'manage')], {
      kind: 'page',
      anchorPageId: page._id,
    });
    await collectionOf('pages').updateOne({ _id: page._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: page.path } });
    pageId = String(page._id);
    firstRevision = String(page.revision);
    const update = await request(app).put('/api/pages').set(authHeaders(creator.accessToken)).send({ page_id: pageId, body: 'second' });
    expect(update.status).toBe(200);
  });

  afterAll(async () => {
    await collectionOf('pages').deleteMany({ path: { $regex: '^/page-view-read-cost' } });
    await collectionOf('userauthorizationstates').deleteMany({});
    await resetNonRootPolicies();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    evaluator.setRequestAuthorityForTests(crowi, null);
    await cutover.resetCutover(crowi);
    await helpers.resetArmsForTest();
  });

  const queries = (): Query[] => [{ page_id: pageId }, { path: PATH }, { path: PATH, revision_id: firstRevision }];

  /** One real GET, with the logical authorization reads each model resolution issued and the total of every read. */
  async function measurePageRead(query: Query) {
    const capture = captureQueries();
    const resolutions: { reads: number }[] = [];
    const real = evaluator.resolveModelAccessContext;
    jest.spyOn(evaluator, 'resolveModelAccessContext').mockImplementation(async (...args) => {
      const from = capture.records.length;
      try {
        return await real(...args);
      } finally {
        resolutions.push({ reads: capture.records.slice(from).filter((r) => AUTHORIZATION_MODELS.includes(r.model)).length });
      }
    });
    try {
      const res = await request(app).get('/api/pages').query(query).set(authHeaders(reader.accessToken));
      expect(res.status).toBe(200);
      expect(res.body.page.revision.body).toBe(query.revision_id ? 'body' : 'second');
      return { access: res.body.page.access, revision: res.body.page.revision, resolutions, total: capture.records.length };
    } finally {
      jest.restoreAllMocks();
      capture.restore();
    }
  }

  const asModel = async <T>(fn: () => Promise<T>) => {
    await helpers.enableArmsForTest('model-authority');
    evaluator.setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    return cutover.withCutoverSnapshot(crowi, { mode: 'model' }, fn);
  };

  /** Stores `dateKnown` on a revision row through the driver, and removes it again. */
  const markDateKnown = async (revisionId: unknown, dateKnown: boolean) => {
    const filter = { _id: new Types.ObjectId(String(revisionId)) };
    await collectionOf('revisions').updateOne(filter, { $set: { dateKnown } });
    return () => collectionOf('revisions').updateOne(filter, { $unset: { dateKnown: '' } });
  };

  // Total logical reads of one GET before the snapshot is reused: 36 cold, 34 warm (model); 8 (legacy, frozen); 23 (compare).
  it('model authority: the one resolution reads 15 rows cold and 13 once its bindings are verified', async () => {
    // An earlier version with an unknown date costs nothing more, and only that version says so.
    const restore = await markDateKnown(firstRevision, false);
    try {
      await asModel(async () => {
        for (const query of queries()) {
          clearVerifiedBindingsForTests(crowi);
          const cold = await measurePageRead(query);
          const warm = await measurePageRead(query);
          expect(cold.access).toMatchObject({ authorityMode: 'model', effectiveLevel: 'read' });
          expect({ query, reads: cold.resolutions.map((r) => r.reads) }).toEqual({ query, reads: [15] });
          expect({ query, reads: warm.resolutions.map((r) => r.reads) }).toEqual({ query, reads: [13] });
          expect(cold.total).toBeLessThanOrEqual(23);
          expect(warm.total).toBeLessThanOrEqual(21);
          expect({ query, dateKnown: cold.revision.dateKnown }).toEqual({ query, dateKnown: query.revision_id ? false : undefined });
        }
      });
    } finally {
      await restore();
    }
  });

  it('model authority with the Page model closed: an id, a path and an earlier version are still served, with the same reads', async () => {
    const before = getPageWriteBoundaryMode(crowi);
    try {
      await asModel(async () => {
        setPageWriteBoundaryMode(crowi, 'closed');
        for (const query of queries()) {
          clearVerifiedBindingsForTests(crowi);
          const cold = await measurePageRead(query);
          const warm = await measurePageRead(query);
          expect(cold.access).toMatchObject({ authorityMode: 'model', effectiveLevel: 'read' });
          expect({ query, reads: cold.resolutions.map((r) => r.reads) }).toEqual({ query, reads: [15] });
          expect({ query, reads: warm.resolutions.map((r) => r.reads) }).toEqual({ query, reads: [13] });
          expect(cold.total).toBeLessThanOrEqual(23);
          expect(warm.total).toBeLessThanOrEqual(21);
        }
      });
    } finally {
      setPageWriteBoundaryMode(crowi, before);
    }
  });

  it.each([
    ['legacy', 0, 8],
    ['frozen', 0, 8],
    ['compare', 1, 23],
  ] as const)('%s authority: %i model resolution(s), no caller access', async (mode, resolutions, total) => {
    await cutover.withCutoverSnapshot(crowi, { mode }, async () => {
      for (const query of queries()) {
        clearVerifiedBindingsForTests(crowi);
        const cold = await measurePageRead(query);
        expect(cold.access).toBeNull();
        expect({ query, reads: cold.resolutions.map((r) => r.reads) }).toEqual({ query, reads: resolutions ? [15] : [] });
        expect(cold.total).toBeLessThanOrEqual(total);
      }
    });
  });

  describe('GET /api/pages/list: database reads per listing', () => {
    const LIST_ROOT = '/page-list-read-cost';
    const LIST_PATH = `${LIST_ROOT}/`;
    const ROWS = 10;
    let listPortalFirstRevision: string;
    let listPortalId: string;

    beforeAll(async () => {
      const role = await makeRole(crowi);
      await joinRole(crowi, role, reader.user._id);
      const head = await publishPolicy(crowi, [binding('role', role, 'read'), binding('user', creator.user._id, 'manage')], {
        kind: 'page',
        anchorPageId: new Types.ObjectId(),
      });
      const portal = await hierarchy.readyPage(LIST_PATH, creator.user, { head });
      listPortalId = String(portal._id);
      listPortalFirstRevision = String(portal.revision);
      const update = await request(app).put('/api/pages').set(authHeaders(creator.accessToken)).send({ page_id: listPortalId, body: 'second' });
      expect(update.status).toBe(200);
      for (let i = 0; i < ROWS; i++) await hierarchy.readyPage(`${LIST_PATH}child-${String(i).padStart(2, '0')}`, creator.user, { head });
    });

    afterAll(async () => {
      await collectionOf('pages').deleteMany({ path: { $regex: '^/page-list-read-cost' } });
    });

    type ListQuery = { path?: string; revision_id?: string; limit: number; path_prefix?: string };

    /** One real GET, counting model resolutions by scope kind, query-handle revalidations, every logical read and the Like/Seen aggregates. */
    async function measurePageList(query: ListQuery) {
      const capture = captureQueries();
      const resolutions = { query: 0, page: 0 };
      const resolveReads: number[] = [];
      const realResolve = evaluator.resolveModelAccessContext;
      jest.spyOn(evaluator, 'resolveModelAccessContext').mockImplementation(async (...args) => {
        const from = capture.records.length;
        resolutions[args[2].kind] += 1;
        try {
          return await realResolve(...args);
        } finally {
          resolveReads.push(capture.records.slice(from).filter((r) => AUTHORIZATION_MODELS.includes(r.model)).length);
        }
      });
      let revalidations = 0;
      const realRevalidate = evaluator.revalidateModelQueryHandle;
      jest.spyOn(evaluator, 'revalidateModelQueryHandle').mockImplementation(async (...args) => {
        revalidations += 1;
        return realRevalidate(...args);
      });
      const realAggregate = mongoose.Aggregate.prototype.exec;
      let aggregates = 0;
      jest.spyOn(mongoose.Aggregate.prototype, 'exec').mockImplementation(function (this: unknown, ...args: unknown[]) {
        aggregates += 1;
        return (realAggregate as (...a: unknown[]) => unknown).apply(this, args) as never;
      } as never);
      try {
        const res = await request(app).get('/api/pages/list').query(query).set(authHeaders(reader.accessToken));
        expect(res.status).toBe(200);
        const byModelOp: Record<string, number> = {};
        for (const r of capture.records) byModelOp[`${r.model}.${r.op}`] = (byModelOp[`${r.model}.${r.op}`] ?? 0) + 1;
        return { body: res.body, resolutions, resolveReads, revalidations, aggregates, total: capture.records.length, byModelOp };
      } finally {
        jest.restoreAllMocks();
        capture.restore();
      }
    }

    // Recorded on the listing route before it moved behind its service: the most one GET may cost per variant, in
    // logical reads (`total`), model resolutions by scope kind and query-handle revalidations. `Like`/`Seen` run as two aggregates.
    type Budget = { query: number; page: number; revalidations: number; cold: number; warm: number };
    type Variant = 'path' | 'pathAtRevision' | 'root';
    const BUDGETS: Record<'model' | 'legacy' | 'frozen' | 'compare', Record<Variant, Budget>> = {
      model: {
        path: { query: 1, page: 0, revalidations: 2, cold: 38, warm: 36 },
        pathAtRevision: { query: 1, page: 1, revalidations: 2, cold: 51, warm: 49 },
        root: { query: 1, page: 0, revalidations: 1, cold: 27, warm: 25 },
      },
      legacy: {
        path: { query: 0, page: 0, revalidations: 0, cold: 16, warm: 16 },
        pathAtRevision: { query: 0, page: 0, revalidations: 0, cold: 16, warm: 16 },
        root: { query: 0, page: 0, revalidations: 0, cold: 10, warm: 10 },
      },
      frozen: {
        path: { query: 0, page: 0, revalidations: 0, cold: 16, warm: 16 },
        pathAtRevision: { query: 0, page: 0, revalidations: 0, cold: 16, warm: 16 },
        root: { query: 0, page: 0, revalidations: 0, cold: 10, warm: 10 },
      },
      compare: {
        path: { query: 2, page: 0, revalidations: 0, cold: 46, warm: 44 },
        pathAtRevision: { query: 2, page: 1, revalidations: 0, cold: 59, warm: 57 },
        root: { query: 2, page: 0, revalidations: 0, cold: 40, warm: 38 },
      },
    };
    // Per-model reads of one listing row (cold, limit 1) the Page/Revision/User/Like side may not exceed, whatever the mode.
    const ROW_READ_CEILING: Record<string, number> = { 'Page.find': 4, 'Page.countDocuments': 9, 'Revision.find': 2, 'User.find': 8, 'Like.find': 1 };

    const variants: Record<Variant, (limit: number) => ListQuery> = {
      path: (limit) => ({ path: LIST_PATH, limit }),
      pathAtRevision: (limit) => ({ path: LIST_PATH, limit, revision_id: listPortalFirstRevision }),
      root: (limit) => ({ path: '/', limit }),
    };

    it.each([
      'model',
      'legacy',
      'frozen',
      'compare',
    ] as const)('%s authority: a path or root listing costs the same reads for 1 row and for 10', async (mode) => {
      // The current revision of one listed child is unknown-dated, another says `true`, and so is the portal's earlier version.
      const childRevision = async (index: number) =>
        (await collectionOf('pages').findOne({ path: `${LIST_PATH}child-${String(index).padStart(2, '0')}` }))?.revision;
      const unknownRevision = String(await childRevision(0));
      const restores = [
        await markDateKnown(unknownRevision, false),
        await markDateKnown(await childRevision(1), true),
        await markDateKnown(listPortalFirstRevision, false),
      ];
      const run = async () => {
        for (const variant of Object.keys(variants) as Variant[]) {
          const budget = BUDGETS[mode][variant];
          const measured: { cold: Awaited<ReturnType<typeof measurePageList>>; warm: Awaited<ReturnType<typeof measurePageList>> }[] = [];
          for (const limit of [1, ROWS]) {
            clearVerifiedBindingsForTests(crowi);
            const cold = await measurePageList(variants[variant](limit));
            const warm = await measurePageList(variants[variant](limit));
            measured.push({ cold, warm });
            const { body } = cold;
            expect({ variant, rows: body.pages.length }).toEqual({ variant, rows: limit });
            if (variant !== 'root') {
              expect(body.portalPage.revision.dateKnown).toBe(variant === 'pathAtRevision' ? false : undefined);
              if (limit === ROWS) {
                const revisions = body.pages.map((row: { revision: Record<string, unknown> }) => row.revision);
                const unknown = revisions.find((revision: Record<string, unknown>) => revision._id === unknownRevision);
                expect(unknown).toMatchObject({ dateKnown: false, createdAt: expect.any(String) });
                expect(revisions.filter((revision: Record<string, unknown>) => 'dateKnown' in revision)).toHaveLength(1);
                for (const omitted of ['body', 'meta', 'renderedAst']) expect(unknown).not.toHaveProperty(omitted);
              }
              expect(body.total).toBe(ROWS);
              expect(body.portalPage.revision.body).toBe(variant === 'pathAtRevision' ? 'body' : 'second');
              expect(body.portalPage.access).toEqual(mode === 'model' ? expect.objectContaining({ authorityMode: 'model' }) : null);
            }
            expect(body.pages.every((row: { access: unknown }) => (mode === 'model' ? row.access !== null : row.access === null))).toBe(true);
            expect(cold.resolutions.query).toBeLessThanOrEqual(budget.query);
            expect(cold.resolutions.page).toBeLessThanOrEqual(budget.page);
            expect(cold.revalidations).toBeLessThanOrEqual(budget.revalidations);
            expect(cold.aggregates).toBe(2);
            expect(cold.total).toBeLessThanOrEqual(budget.cold);
            expect(warm.total).toBeLessThanOrEqual(budget.warm);
          }
          // Row count must not move any read count: the batch reads are one query each.
          const [one, many] = measured;
          expect({ variant, byModelOp: many.cold.byModelOp }).toEqual({ variant, byModelOp: one.cold.byModelOp });
          expect({ variant, total: many.cold.total, reads: many.cold.resolveReads }).toEqual({ variant, total: one.cold.total, reads: one.cold.resolveReads });
          for (const [key, ceiling] of Object.entries(ROW_READ_CEILING)) expect(one.cold.byModelOp[key] ?? 0).toBeLessThanOrEqual(ceiling);
        }
      };
      try {
        if (mode === 'model') await asModel(run);
        else await cutover.withCutoverSnapshot(crowi, { mode }, run);
      } finally {
        for (const restore of restores) await restore();
      }
    });

    it('model authority: a path_prefix listing runs the Like, Seen and Backlink aggregates and reads the same for 1 row and for 10', async () => {
      await asModel(async () => {
        const measured: Awaited<ReturnType<typeof measurePageList>>[] = [];
        for (const limit of [1, ROWS]) {
          clearVerifiedBindingsForTests(crowi);
          const cold = await measurePageList({ path_prefix: `${LIST_PATH}child-`, limit });
          expect(cold.body.pages).toHaveLength(limit);
          expect(cold.body.pages.every((row: { backlinkCount: number }) => row.backlinkCount === 0)).toBe(true);
          expect(cold.aggregates).toBe(3);
          measured.push(cold);
        }
        const [one, many] = measured;
        expect(many.byModelOp).toEqual(one.byModelOp);
        expect({ total: many.total, reads: many.resolveReads }).toEqual({ total: one.total, reads: one.resolveReads });
      });
    });
  });
  describe('GET /api/user/:username and GET /api/pages/list?user=: database reads per profile and creator listing', () => {
    const ROOT = '/screen-read-cost';
    const ROWS = 10;
    let target: Seeded;
    let empty: Seeded;
    let dangling: Seeded;
    let unreadable: Seeded;
    let trashedId: string;

    beforeAll(async () => {
      target = await createTestUser({ name: 'SC Target', username: 'screenCostTarget', email: 'screen-cost-target@example.com' });
      empty = await createTestUser({ name: 'SC Empty', username: 'screenCostEmpty', email: 'screen-cost-empty@example.com' });
      dangling = await createTestUser({ name: 'SC Dangling', username: 'screenCostDangling', email: 'screen-cost-dangling@example.com' });
      unreadable = await createTestUser({ name: 'SC Unreadable', username: 'screenCostUnreadable', email: 'screen-cost-unreadable@example.com' });
      const role = await makeRole(crowi);
      await joinRole(crowi, role, reader.user._id);
      const head = await publishPolicy(crowi, [binding('role', role, 'read'), binding('user', target.user._id, 'manage')], {
        kind: 'page',
        anchorPageId: new Types.ObjectId(),
      });
      const pages: Awaited<ReturnType<typeof hierarchy.readyPage>>[] = [];
      for (let i = 0; i < ROWS; i++) pages.push(await hierarchy.readyPage(`${ROOT}/page-${String(i).padStart(2, '0')}`, target.user, { head }));
      const trashed = await hierarchy.readyPage(`/trash${ROOT}/trashed`, target.user, { head, status: 'deleted' });
      trashedId = String(trashed._id);
      // The owner's bookmarks overlap the newest created pages, so both recent lists carry the same Page.
      const Bookmark = crowi.model('Bookmark');
      await Bookmark.add(pages[ROWS - 1], target.user);
      await Bookmark.add(pages[ROWS - 2], target.user);
      // The reader's own list: one readable Page and one whose Page is gone. `dangling` names nothing that exists, and
      // `unreadable` bookmarks a Page the reader may not read.
      await Bookmark.add(pages[0], reader.user);
      await collectionOf('bookmarks').insertOne({ page: new Types.ObjectId(), user: reader.user._id, createdAt: new Date(Date.UTC(2020, 0, 1)) });
      await collectionOf('bookmarks').insertOne({ page: new Types.ObjectId(), user: dangling.user._id, createdAt: new Date() });
      const hidden = await hierarchy.readyPage(`${ROOT}/hidden`, target.user, { grant: crowi.model('Page').GRANT_OWNER });
      await Bookmark.add(hidden, unreadable.user);
      await crowi.model('Like').add(pages[0]._id, target.user._id);
      await crowi.model('Like').add(pages[0]._id, reader.user._id);
    });

    afterAll(async () => {
      await collectionOf('pages').deleteMany({ path: { $regex: `^(/trash)?${ROOT}` } });
      await collectionOf('bookmarks').deleteMany({ user: { $in: [target.user._id, reader.user._id, dangling.user._id, unreadable.user._id] } });
      await collectionOf('likes').deleteMany({ user: { $in: [target.user._id, reader.user._id] } });
    });

    async function measure(url: string, query: Record<string, unknown>, status: number, token = reader.accessToken) {
      const capture = captureQueries();
      const resolutions = { query: 0, page: 0 };
      const realResolve = evaluator.resolveModelAccessContext;
      jest.spyOn(evaluator, 'resolveModelAccessContext').mockImplementation(async (...args) => {
        resolutions[args[2].kind] += 1;
        return realResolve(...args);
      });
      let revalidations = 0;
      const realRevalidate = evaluator.revalidateModelQueryHandle;
      jest.spyOn(evaluator, 'revalidateModelQueryHandle').mockImplementation(async (...args) => {
        revalidations += 1;
        return realRevalidate(...args);
      });
      const realAggregate = mongoose.Aggregate.prototype.exec;
      const aggregates = { likeTotal: 0, relation: 0, other: 0 };
      jest.spyOn(mongoose.Aggregate.prototype, 'exec').mockImplementation(function (this: mongoose.Aggregate<unknown>, ...args: unknown[]) {
        const pipeline = this.pipeline() as Record<string, unknown>[];
        const kind = pipeline.some((stage) => '$lookup' in stage) ? 'likeTotal' : pipeline.some((stage) => '$group' in stage) ? 'relation' : 'other';
        aggregates[kind] += 1;
        return (realAggregate as (...a: unknown[]) => unknown).apply(this, args) as never;
      } as never);
      try {
        const res = await request(app).get(url).query(query).set(authHeaders(token));
        expect(res.status).toBe(status);
        const byModelOp: Record<string, number> = {};
        for (const r of capture.records) byModelOp[`${r.model}.${r.op}`] = (byModelOp[`${r.model}.${r.op}`] ?? 0) + 1;
        const aggregateTotal = aggregates.likeTotal + aggregates.relation + aggregates.other;
        return { body: res.body, resolutions, revalidations, aggregates, aggregateTotal, queries: capture.records.length, byModelOp };
      } finally {
        jest.restoreAllMocks();
        capture.restore();
      }
    }

    type Observed = Awaited<ReturnType<typeof measure>>;
    type Scenario = { name: string; url: string; query: Record<string, unknown>; status: number; check: (observed: Observed) => void; token?: () => string };
    const idOf = (user: Seeded) => String(user.user._id);
    const scenarios = (): Scenario[] => [
      {
        name: 'profile with recent pages and bookmarks',
        url: `/api/user/${target.user.username}`,
        query: {},
        status: 200,
        check: ({ body }) => {
          expect(body.recentPages).toHaveLength(ROWS);
          expect(body.recentBookmarks).toHaveLength(2);
          expect(body.createdPagesCount).toBe(ROWS);
          expect(body.likesCount).toBe(1);
          expect(body.recentPages.find((row: { _id: string }) => row._id === body.recentBookmarks[0].page._id).isLiked).toBeDefined();
        },
      },
      {
        name: 'profile with nothing recent',
        url: `/api/user/${empty.user.username}`,
        query: {},
        status: 200,
        check: ({ body }) => {
          expect(body.recentPages).toEqual([]);
          expect(body.recentBookmarks).toEqual([]);
        },
      },
      { name: 'unknown profile', url: '/api/user/no-such-screen-cost-user', query: {}, status: 404, check: () => undefined },
      {
        name: 'user bookmarks of 2 rows',
        url: `/api/user/${target.user.username}/bookmarks`,
        query: { limit: 50 },
        status: 200,
        check: ({ body }) => {
          expect(body.bookmarks).toHaveLength(2);
          expect(body.total).toBe(2);
        },
      },
      {
        name: 'user bookmarks of an owner with none',
        url: `/api/user/${empty.user.username}/bookmarks`,
        query: { limit: 50 },
        status: 200,
        check: ({ body }) => expect({ rows: body.bookmarks, total: body.total }).toEqual({ rows: [], total: 0 }),
      },
      {
        name: 'user bookmarks of dangling rows only',
        url: `/api/user/${dangling.user.username}/bookmarks`,
        query: { limit: 50 },
        status: 200,
        check: ({ body }) => expect({ rows: body.bookmarks, total: body.total }).toEqual({ rows: [], total: 1 }),
      },
      {
        name: 'user bookmarks of an unreadable Page only',
        url: `/api/user/${unreadable.user.username}/bookmarks`,
        query: { limit: 50 },
        status: 200,
        check: ({ body }) => expect({ rows: body.bookmarks, total: body.total }).toEqual({ rows: [], total: 1 }),
      },
      {
        name: 'user bookmarks past the last row',
        url: `/api/user/${target.user.username}/bookmarks`,
        query: { limit: 50, offset: 50 },
        status: 200,
        check: ({ body }) => expect(body.bookmarks).toEqual([]),
      },
      { name: 'user bookmarks of an unknown user', url: '/api/user/no-such-screen-cost-user/bookmarks', query: {}, status: 404, check: () => undefined },
      {
        name: 'my bookmarks of 1 row and a dangling one',
        url: '/api/bookmarks/me',
        query: { limit: 50 },
        status: 200,
        check: ({ body }) => {
          expect(body.bookmarks).toHaveLength(1);
          expect(body.total).toBe(2);
        },
      },
      {
        name: 'my bookmarks of none',
        url: '/api/bookmarks/me',
        query: { limit: 50 },
        status: 200,
        token: () => empty.accessToken,
        check: ({ body }) => expect(body.bookmarks).toEqual([]),
      },
      {
        name: 'creator list of 1 row',
        url: '/api/pages/list',
        query: { user: idOf(target), limit: 1 },
        status: 200,
        check: ({ body }) => {
          expect(body.pages).toHaveLength(1);
          expect(body.total).toBe(ROWS);
        },
      },
      {
        name: 'creator list of 10 rows',
        url: '/api/pages/list',
        query: { user: idOf(target), limit: ROWS },
        status: 200,
        check: ({ body }) => {
          expect(body.pages).toHaveLength(ROWS);
          expect(body.total).toBe(ROWS);
        },
      },
      {
        name: 'creator list with include_deleted',
        url: '/api/pages/list',
        query: { user: idOf(target), limit: ROWS, include_deleted: true },
        status: 200,
        check: ({ body }) => {
          expect(body.pages.length).toBeGreaterThanOrEqual(1);
          expect(body.total).toBe(ROWS);
          expect(body.pages.map((row: { _id: string }) => row._id)).not.toContain(trashedId);
        },
      },
      {
        name: 'creator list of an empty set',
        url: '/api/pages/list',
        query: { user: idOf(empty), limit: ROWS },
        status: 200,
        check: ({ body }) => expect(body.pages).toEqual([]),
      },
      {
        name: 'creator list of an unknown user',
        url: '/api/pages/list',
        query: { user: String(new Types.ObjectId()), limit: ROWS },
        status: 200,
        check: ({ body }) => expect(body.total).toBe(0),
      },
    ];

    // Recorded before the profile and creator branches moved behind their services: the most one GET may cost.
    // Mode keys: model (cold), legacy, frozen, compare. `queries` counts logical reads, `aggregate` the aggregates run.
    type Budget = { queries: number; aggregate: number; likeTotal: number; relation: number; query: number; page: number; revalidations: number };
    const BASELINE: Record<string, Record<string, Budget>> = {
      model: {
        'profile with recent pages and bookmarks': { queries: 43, aggregate: 3, likeTotal: 1, relation: 2, query: 1, page: 1, revalidations: 0 },
        'profile with nothing recent': { queries: 20, aggregate: 1, likeTotal: 1, relation: 0, query: 1, page: 0, revalidations: 0 },
        'unknown profile': { queries: 2, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'user bookmarks of 2 rows': { queries: 25, aggregate: 2, likeTotal: 0, relation: 2, query: 0, page: 1, revalidations: 0 },
        'user bookmarks of an owner with none': { queries: 4, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'user bookmarks of dangling rows only': { queries: 5, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'user bookmarks of an unreadable Page only': { queries: 20, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 1, revalidations: 0 },
        'user bookmarks past the last row': { queries: 4, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'user bookmarks of an unknown user': { queries: 2, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'my bookmarks of 1 row and a dangling one': { queries: 24, aggregate: 2, likeTotal: 0, relation: 2, query: 0, page: 1, revalidations: 0 },
        'my bookmarks of none': { queries: 3, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'creator list of 1 row': { queries: 26, aggregate: 2, likeTotal: 0, relation: 2, query: 1, page: 0, revalidations: 1 },
        'creator list of 10 rows': { queries: 26, aggregate: 2, likeTotal: 0, relation: 2, query: 1, page: 0, revalidations: 1 },
        'creator list with include_deleted': { queries: 26, aggregate: 2, likeTotal: 0, relation: 2, query: 1, page: 0, revalidations: 1 },
        'creator list of an empty set': { queries: 16, aggregate: 0, likeTotal: 0, relation: 0, query: 1, page: 0, revalidations: 0 },
        'creator list of an unknown user': { queries: 14, aggregate: 0, likeTotal: 0, relation: 0, query: 1, page: 0, revalidations: 0 },
      },
      legacy: {
        'profile with recent pages and bookmarks': { queries: 18, aggregate: 3, likeTotal: 1, relation: 2, query: 0, page: 0, revalidations: 0 },
        'profile with nothing recent': { queries: 8, aggregate: 1, likeTotal: 1, relation: 0, query: 0, page: 0, revalidations: 0 },
        'unknown profile': { queries: 2, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'user bookmarks of 2 rows': { queries: 10, aggregate: 2, likeTotal: 0, relation: 2, query: 0, page: 0, revalidations: 0 },
        'user bookmarks of an owner with none': { queries: 4, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'user bookmarks of dangling rows only': { queries: 5, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'user bookmarks of an unreadable Page only': { queries: 9, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'user bookmarks past the last row': { queries: 4, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'user bookmarks of an unknown user': { queries: 2, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'my bookmarks of 1 row and a dangling one': { queries: 9, aggregate: 2, likeTotal: 0, relation: 2, query: 0, page: 0, revalidations: 0 },
        'my bookmarks of none': { queries: 3, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'creator list of 1 row': { queries: 9, aggregate: 2, likeTotal: 0, relation: 2, query: 0, page: 0, revalidations: 0 },
        'creator list of 10 rows': { queries: 9, aggregate: 2, likeTotal: 0, relation: 2, query: 0, page: 0, revalidations: 0 },
        'creator list with include_deleted': { queries: 9, aggregate: 2, likeTotal: 0, relation: 2, query: 0, page: 0, revalidations: 0 },
        'creator list of an empty set': { queries: 4, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'creator list of an unknown user': { queries: 2, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
      },
      frozen: {
        'profile with recent pages and bookmarks': { queries: 18, aggregate: 3, likeTotal: 1, relation: 2, query: 0, page: 0, revalidations: 0 },
        'profile with nothing recent': { queries: 8, aggregate: 1, likeTotal: 1, relation: 0, query: 0, page: 0, revalidations: 0 },
        'unknown profile': { queries: 2, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'user bookmarks of 2 rows': { queries: 10, aggregate: 2, likeTotal: 0, relation: 2, query: 0, page: 0, revalidations: 0 },
        'user bookmarks of an owner with none': { queries: 4, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'user bookmarks of dangling rows only': { queries: 5, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'user bookmarks of an unreadable Page only': { queries: 9, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'user bookmarks past the last row': { queries: 4, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'user bookmarks of an unknown user': { queries: 2, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'my bookmarks of 1 row and a dangling one': { queries: 9, aggregate: 2, likeTotal: 0, relation: 2, query: 0, page: 0, revalidations: 0 },
        'my bookmarks of none': { queries: 3, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'creator list of 1 row': { queries: 9, aggregate: 2, likeTotal: 0, relation: 2, query: 0, page: 0, revalidations: 0 },
        'creator list of 10 rows': { queries: 9, aggregate: 2, likeTotal: 0, relation: 2, query: 0, page: 0, revalidations: 0 },
        'creator list with include_deleted': { queries: 9, aggregate: 2, likeTotal: 0, relation: 2, query: 0, page: 0, revalidations: 0 },
        'creator list of an empty set': { queries: 4, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'creator list of an unknown user': { queries: 2, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
      },
      compare: {
        'profile with recent pages and bookmarks': { queries: 47, aggregate: 3, likeTotal: 1, relation: 2, query: 1, page: 1, revalidations: 0 },
        'profile with nothing recent': { queries: 24, aggregate: 1, likeTotal: 1, relation: 0, query: 1, page: 0, revalidations: 0 },
        'unknown profile': { queries: 2, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'user bookmarks of 2 rows': { queries: 25, aggregate: 2, likeTotal: 0, relation: 2, query: 0, page: 1, revalidations: 0 },
        'user bookmarks of an owner with none': { queries: 4, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'user bookmarks of dangling rows only': { queries: 5, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'user bookmarks of an unreadable Page only': { queries: 20, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 1, revalidations: 0 },
        'user bookmarks past the last row': { queries: 4, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'user bookmarks of an unknown user': { queries: 2, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'my bookmarks of 1 row and a dangling one': { queries: 24, aggregate: 2, likeTotal: 0, relation: 2, query: 0, page: 1, revalidations: 0 },
        'my bookmarks of none': { queries: 3, aggregate: 0, likeTotal: 0, relation: 0, query: 0, page: 0, revalidations: 0 },
        'creator list of 1 row': { queries: 25, aggregate: 2, likeTotal: 0, relation: 2, query: 1, page: 0, revalidations: 0 },
        'creator list of 10 rows': { queries: 25, aggregate: 2, likeTotal: 0, relation: 2, query: 1, page: 0, revalidations: 0 },
        'creator list with include_deleted': { queries: 25, aggregate: 2, likeTotal: 0, relation: 2, query: 1, page: 0, revalidations: 0 },
        'creator list of an empty set': { queries: 20, aggregate: 0, likeTotal: 0, relation: 0, query: 1, page: 0, revalidations: 0 },
        'creator list of an unknown user': { queries: 18, aggregate: 0, likeTotal: 0, relation: 0, query: 1, page: 0, revalidations: 0 },
      },
    };

    it.each(['model', 'legacy', 'frozen', 'compare'] as const)('%s authority: profile and creator listings stay within the recorded reads', async (mode) => {
      const run = async () => {
        for (const scenario of scenarios()) {
          clearVerifiedBindingsForTests(crowi);
          const observed = await measure(scenario.url, scenario.query, scenario.status, scenario.token?.());
          scenario.check(observed);
          if (mode === 'model' && scenario.name === 'creator list with include_deleted') expect(observed.revalidations).toBeGreaterThanOrEqual(1);
          const budget = BASELINE[mode]?.[scenario.name];
          const record = {
            queries: observed.queries,
            aggregate: observed.aggregateTotal,
            likeTotal: observed.aggregates.likeTotal,
            relation: observed.aggregates.relation,
            query: observed.resolutions.query,
            page: observed.resolutions.page,
            revalidations: observed.revalidations,
          };
          if (process.env.PRINT_BASELINE)
            console.log(`BASELINE ${mode} | ${scenario.name} | ${JSON.stringify(record)} | ${JSON.stringify(observed.byModelOp)}`);
          else {
            expect(budget).toBeDefined();
            expect(observed.aggregates.other).toBe(0);
            for (const key of Object.keys(record) as (keyof Budget)[])
              expect({ scenario: scenario.name, key, value: record[key] <= budget[key] }).toEqual({ scenario: scenario.name, key, value: true });
          }
        }
      };
      if (mode === 'model') await asModel(run);
      else await cutover.withCutoverSnapshot(crowi, { mode }, run);
    });

    it('model authority with the Page model closed: the same responses', async () => {
      const before = getPageWriteBoundaryMode(crowi);
      try {
        await asModel(async () => {
          setPageWriteBoundaryMode(crowi, 'closed');
          for (const scenario of scenarios()) {
            const observed = await measure(scenario.url, scenario.query, scenario.status, scenario.token?.());
            scenario.check(observed);
          }
        });
      } finally {
        setPageWriteBoundaryMode(crowi, before);
      }
    });
  });

  describe('GET /api/backlinks: database reads per backlink listing', () => {
    const ROOT = '/backlink-read-cost';
    const SOURCES = 10;
    let hiddenHead: Awaited<ReturnType<typeof publishPolicy>>;
    let sources: Awaited<ReturnType<typeof hierarchy.readyPage>>[] = [];
    let hiddenSource: Awaited<ReturnType<typeof hierarchy.readyPage>>;
    let secondAuthor: Seeded;
    const targets: Record<string, string> = {};
    const edges = () => collectionOf('backlinks');

    const addEdges = async (target: string, from: typeof sources, at = Date.UTC(2026, 0, 1)) => {
      await edges().insertMany(
        from.map((page, i) => ({ page: new Types.ObjectId(target), fromPage: page._id, fromRevision: page.revision, updatedAt: new Date(at - i * 1000) })),
      );
    };

    beforeAll(async () => {
      secondAuthor = await createTestUser({ name: 'BL Author', username: 'backlinkCostAuthor', email: 'backlink-cost-author@example.com' });
      const role = await makeRole(crowi);
      await joinRole(crowi, role, reader.user._id);
      const head = await publishPolicy(crowi, [binding('role', role, 'read'), binding('user', creator.user._id, 'manage')], {
        kind: 'page',
        anchorPageId: new Types.ObjectId(),
      });
      hiddenHead = await publishPolicy(crowi, [binding('user', creator.user._id, 'manage')], { kind: 'page', anchorPageId: new Types.ObjectId() });
      const target = (name: string) => hierarchy.readyPage(`${ROOT}/target-${name}`, creator.user, { head });
      for (const name of ['empty', 'one', 'ten', 'tenHidden', 'tenAuthors']) targets[name] = String((await target(name))._id);
      targets.unreadable = String((await hierarchy.readyPage(`${ROOT}/target-unreadable`, creator.user, { head: hiddenHead, grant: 4 }))._id);
      targets.missing = String(new Types.ObjectId());
      for (let i = 0; i < SOURCES; i++) sources.push(await hierarchy.readyPage(`${ROOT}/source-${String(i).padStart(2, '0')}`, creator.user, { head }));
      hiddenSource = await hierarchy.readyPage(`${ROOT}/source-hidden`, creator.user, { head: hiddenHead, grant: 4 });
      await addEdges(targets.one, sources.slice(0, 1));
      await addEdges(targets.ten, sources);
      await addEdges(targets.tenHidden, [hiddenSource, ...sources], Date.UTC(2026, 0, 1) + 5000);
      await addEdges(targets.tenAuthors, sources);
      await collectionOf('revisions').updateMany(
        { _id: { $in: sources.slice(0, 5).map((page) => page.revision) } },
        { $set: { author: secondAuthor.user._id } },
      );
      sources = sources.map((page) => page);
    });

    afterAll(async () => {
      await edges().deleteMany({ page: { $in: Object.values(targets).map((id) => new Types.ObjectId(id)) } });
      await collectionOf('pages').deleteMany({ path: { $regex: `^${ROOT}` } });
    });

    type Observed = Awaited<ReturnType<typeof measureBacklinkReads>>;

    /** One real GET with every logical read, the aggregates (the backlink join counted apart), model resolutions and revalidations. */
    async function measureBacklinkReads(pageId: string, status: number) {
      const capture = captureQueries();
      const resolutions = { query: 0, page: 0 };
      const realResolve = evaluator.resolveModelAccessContext;
      jest.spyOn(evaluator, 'resolveModelAccessContext').mockImplementation(async (...args) => {
        resolutions[args[2].kind] += 1;
        return realResolve(...args);
      });
      let revalidations = 0;
      const realRevalidate = evaluator.revalidateModelQueryHandle;
      jest.spyOn(evaluator, 'revalidateModelQueryHandle').mockImplementation(async (...args) => {
        revalidations += 1;
        return realRevalidate(...args);
      });
      const realAggregate = mongoose.Aggregate.prototype.exec;
      let aggregates = 0;
      let backlinkAggregates = 0;
      jest.spyOn(mongoose.Aggregate.prototype, 'exec').mockImplementation(function (this: { _model?: { modelName: string } }, ...args: unknown[]) {
        aggregates += 1;
        if (this._model?.modelName === 'BackLink') backlinkAggregates += 1;
        return (realAggregate as (...a: unknown[]) => unknown).apply(this, args) as never;
      } as never);
      try {
        const res = await request(app).get('/api/backlinks').query({ page_id: pageId, limit: 100 }).set(authHeaders(reader.accessToken));
        expect(res.status).toBe(status);
        const byModelOp: Record<string, number> = {};
        for (const r of capture.records) byModelOp[`${r.model}.${r.op}`] = (byModelOp[`${r.model}.${r.op}`] ?? 0) + 1;
        return {
          body: res.body,
          queries: capture.records.length,
          userQueries: capture.records.filter((r) => r.model === 'User').length,
          aggregates,
          backlinkAggregates,
          query: resolutions.query,
          page: resolutions.page,
          revalidations,
          byModelOp,
        };
      } finally {
        jest.restoreAllMocks();
        capture.restore();
      }
    }

    const scenarios = (): { name: string; pageId: string; status: number; rows: number }[] => [
      { name: 'no edge', pageId: targets.empty, status: 200, rows: 0 },
      { name: 'one readable edge', pageId: targets.one, status: 200, rows: 1 },
      { name: 'ten readable edges', pageId: targets.ten, status: 200, rows: SOURCES },
      { name: 'ten readable edges and one unreadable', pageId: targets.tenHidden, status: 200, rows: SOURCES },
      { name: 'ten readable edges by two authors', pageId: targets.tenAuthors, status: 200, rows: SOURCES },
      { name: 'unreadable target', pageId: targets.unreadable, status: 404, rows: 0 },
      { name: 'missing target', pageId: targets.missing, status: 404, rows: 0 },
    ];

    // Recorded on the route before it moved behind its service (`PRINT_BASELINE=1` prints these): the most one GET may cost.
    // `queries` counts logical reads, `backlinkAggregates` the backlink join, `userQueries` the User reads (the caller's and the authors').
    type Budget = { queries: number; aggregates: number; backlinkAggregates: number; userQueries: number; query: number; page: number; revalidations: number };
    const BACKLINK_BASELINE: Record<string, Record<string, Budget>> = {
      model: {
        'no edge': { queries: 34, aggregates: 1, backlinkAggregates: 1, userQueries: 9, query: 1, page: 1, revalidations: 0 },
        'no edge (warm)': { queries: 30, aggregates: 1, backlinkAggregates: 1, userQueries: 9, query: 1, page: 1, revalidations: 0 },
        'one readable edge': { queries: 35, aggregates: 1, backlinkAggregates: 1, userQueries: 10, query: 1, page: 1, revalidations: 0 },
        'one readable edge (warm)': { queries: 31, aggregates: 1, backlinkAggregates: 1, userQueries: 10, query: 1, page: 1, revalidations: 0 },
        'ten readable edges': { queries: 35, aggregates: 1, backlinkAggregates: 1, userQueries: 10, query: 1, page: 1, revalidations: 0 },
        'ten readable edges (warm)': { queries: 31, aggregates: 1, backlinkAggregates: 1, userQueries: 10, query: 1, page: 1, revalidations: 0 },
        'ten readable edges and one unreadable': { queries: 35, aggregates: 1, backlinkAggregates: 1, userQueries: 10, query: 1, page: 1, revalidations: 0 },
        'ten readable edges and one unreadable (warm)': {
          queries: 31,
          aggregates: 1,
          backlinkAggregates: 1,
          userQueries: 10,
          query: 1,
          page: 1,
          revalidations: 0,
        },
        'ten readable edges by two authors': { queries: 35, aggregates: 1, backlinkAggregates: 1, userQueries: 10, query: 1, page: 1, revalidations: 0 },
        'ten readable edges by two authors (warm)': { queries: 31, aggregates: 1, backlinkAggregates: 1, userQueries: 10, query: 1, page: 1, revalidations: 0 },
        'unreadable target': { queries: 22, aggregates: 0, backlinkAggregates: 0, userQueries: 7, query: 0, page: 1, revalidations: 0 },
        'unreadable target (warm)': { queries: 20, aggregates: 0, backlinkAggregates: 0, userQueries: 7, query: 0, page: 1, revalidations: 0 },
        'missing target': { queries: 3, aggregates: 0, backlinkAggregates: 0, userQueries: 2, query: 0, page: 0, revalidations: 0 },
        'missing target (warm)': { queries: 3, aggregates: 0, backlinkAggregates: 0, userQueries: 2, query: 0, page: 0, revalidations: 0 },
      },
      legacy: {
        'no edge': { queries: 7, aggregates: 1, backlinkAggregates: 1, userQueries: 5, query: 0, page: 0, revalidations: 0 },
        'one readable edge': { queries: 8, aggregates: 1, backlinkAggregates: 1, userQueries: 6, query: 0, page: 0, revalidations: 0 },
        'ten readable edges': { queries: 8, aggregates: 1, backlinkAggregates: 1, userQueries: 6, query: 0, page: 0, revalidations: 0 },
        'ten readable edges and one unreadable': { queries: 8, aggregates: 1, backlinkAggregates: 1, userQueries: 6, query: 0, page: 0, revalidations: 0 },
        'ten readable edges by two authors': { queries: 8, aggregates: 1, backlinkAggregates: 1, userQueries: 6, query: 0, page: 0, revalidations: 0 },
        'unreadable target': { queries: 7, aggregates: 0, backlinkAggregates: 0, userQueries: 5, query: 0, page: 0, revalidations: 0 },
        'missing target': { queries: 3, aggregates: 0, backlinkAggregates: 0, userQueries: 2, query: 0, page: 0, revalidations: 0 },
      },
      frozen: {
        'no edge': { queries: 7, aggregates: 1, backlinkAggregates: 1, userQueries: 5, query: 0, page: 0, revalidations: 0 },
        'one readable edge': { queries: 8, aggregates: 1, backlinkAggregates: 1, userQueries: 6, query: 0, page: 0, revalidations: 0 },
        'ten readable edges': { queries: 8, aggregates: 1, backlinkAggregates: 1, userQueries: 6, query: 0, page: 0, revalidations: 0 },
        'ten readable edges and one unreadable': { queries: 8, aggregates: 1, backlinkAggregates: 1, userQueries: 6, query: 0, page: 0, revalidations: 0 },
        'ten readable edges by two authors': { queries: 8, aggregates: 1, backlinkAggregates: 1, userQueries: 6, query: 0, page: 0, revalidations: 0 },
        'unreadable target': { queries: 7, aggregates: 0, backlinkAggregates: 0, userQueries: 5, query: 0, page: 0, revalidations: 0 },
        'missing target': { queries: 3, aggregates: 0, backlinkAggregates: 0, userQueries: 2, query: 0, page: 0, revalidations: 0 },
      },
      compare: {
        'no edge': { queries: 38, aggregates: 1, backlinkAggregates: 1, userQueries: 9, query: 1, page: 1, revalidations: 0 },
        'one readable edge': { queries: 39, aggregates: 1, backlinkAggregates: 1, userQueries: 10, query: 1, page: 1, revalidations: 0 },
        'ten readable edges': { queries: 39, aggregates: 1, backlinkAggregates: 1, userQueries: 10, query: 1, page: 1, revalidations: 0 },
        'ten readable edges and one unreadable': { queries: 39, aggregates: 1, backlinkAggregates: 1, userQueries: 10, query: 1, page: 1, revalidations: 0 },
        'ten readable edges by two authors': { queries: 39, aggregates: 1, backlinkAggregates: 1, userQueries: 10, query: 1, page: 1, revalidations: 0 },
        'unreadable target': { queries: 22, aggregates: 0, backlinkAggregates: 0, userQueries: 7, query: 0, page: 1, revalidations: 0 },
        'missing target': { queries: 3, aggregates: 0, backlinkAggregates: 0, userQueries: 2, query: 0, page: 0, revalidations: 0 },
      },
    };

    const modes = ['model', 'legacy', 'frozen', 'compare'] as const;

    it.each(modes)('%s authority: backlinks stay within the recorded reads', async (mode) => {
      const run = async () => {
        const seen: Record<string, Observed> = {};
        for (const scenario of scenarios()) {
          // model: the cold read first, then the warm one once the bindings are verified.
          for (const phase of mode === 'model' ? (['cold', 'warm'] as const) : (['cold'] as const)) {
            if (phase === 'cold') clearVerifiedBindingsForTests(crowi);
            const observed = await measureBacklinkReads(scenario.pageId, scenario.status);
            expect(observed.body.backlinks?.length ?? 0).toBe(scenario.rows);
            const key = phase === 'cold' ? scenario.name : `${scenario.name} (warm)`;
            seen[key] = observed;
            const record: Budget = {
              queries: observed.queries,
              aggregates: observed.aggregates,
              backlinkAggregates: observed.backlinkAggregates,
              userQueries: observed.userQueries,
              query: observed.query,
              page: observed.page,
              revalidations: observed.revalidations,
            };
            if (process.env.PRINT_BASELINE) console.log(`BASELINE ${mode} | ${key} | ${JSON.stringify(record)}`);
            else {
              const budget = BACKLINK_BASELINE[mode][key];
              expect(budget).toBeDefined();
              for (const field of Object.keys(record) as (keyof Budget)[])
                expect({ key, field, within: record[field] <= budget[field] }).toEqual({ key, field, within: true });
            }
            // A readable target costs one backlink join whatever its rows; a refused target never reaches it.
            expect(observed.backlinkAggregates).toBe(scenario.status === 200 ? 1 : 0);
          }
        }
        // The row count and the author count move no read: one join and one author read for one edge, ten, or ten by two authors.
        for (const name of ['ten readable edges', 'ten readable edges and one unreadable', 'ten readable edges by two authors']) {
          expect({ name, queries: seen[name].queries, byModelOp: seen[name].byModelOp }).toEqual({
            name,
            queries: seen['one readable edge'].queries,
            byModelOp: seen['one readable edge'].byModelOp,
          });
        }
        expect(seen['ten readable edges'].userQueries).toBe(seen['ten readable edges by two authors'].userQueries);
      };
      if (mode === 'model') await asModel(run);
      else await cutover.withCutoverSnapshot(crowi, { mode }, run);
    });

    it('backlinks read with the Page model closed: the same responses, the same reads', async () => {
      const before = getPageWriteBoundaryMode(crowi);
      try {
        await asModel(async () => {
          const open: Record<string, Observed> = {};
          for (const scenario of scenarios()) open[scenario.name] = await measureBacklinkReads(scenario.pageId, scenario.status);
          setPageWriteBoundaryMode(crowi, 'closed');
          for (const scenario of scenarios()) {
            const closed = await measureBacklinkReads(scenario.pageId, scenario.status);
            // An author's projected `createdAt` is not stored in the limited projection, so each response stamps its own time.
            const stable = (body: unknown) => JSON.parse(JSON.stringify(body).replace(/"createdAt":"[^"]*"/g, '"createdAt":"-"'));
            expect({ name: scenario.name, body: stable(closed.body) }).toEqual({ name: scenario.name, body: stable(open[scenario.name].body) });
            expect({ name: scenario.name, backlinkAggregates: closed.backlinkAggregates }).toEqual({
              name: scenario.name,
              backlinkAggregates: scenario.status === 200 ? 1 : 0,
            });
          }
        });
      } finally {
        setPageWriteBoundaryMode(crowi, before);
      }
    });
  });
  describe('GET /api/pages/children and /api/pages/autocomplete: database reads per sidebar and completion request', () => {
    const SMALL = '/children-read-cost-small';
    const BIG = '/children-read-cost-big';
    const SOLO = '/children-read-cost-solo';
    const FOLDERS = 10;

    beforeAll(async () => {
      const role = await makeRole(crowi);
      await joinRole(crowi, role, reader.user._id);
      const head = await publishPolicy(crowi, [binding('role', role, 'read'), binding('user', creator.user._id, 'manage')], {
        kind: 'page',
        anchorPageId: new Types.ObjectId(),
      });
      const folder = async (root: string, name: string) => {
        await hierarchy.readyPage(`${root}/${name}`, creator.user, { head });
        await hierarchy.readyPage(`${root}/${name}/`, creator.user, { head });
        await hierarchy.readyPage(`${root}/${name}/child`, creator.user, { head });
        await hierarchy.readyPage(`${root}/${name}/child/deep`, creator.user, { head });
      };
      await folder(SMALL, 'folder-00');
      for (let i = 0; i < FOLDERS; i++) await folder(BIG, `folder-${String(i).padStart(2, '0')}`);
      // Only a deeper descendant: the node has no leaf and no portal of its own, so no access is projected.
      await hierarchy.readyPage(`${SOLO}/only/deep`, creator.user, { head });
    });

    afterAll(async () => {
      await collectionOf('pages').deleteMany({ path: { $regex: '^/children-read-cost' } });
    });

    async function measureGet(url: string, query: Record<string, unknown>) {
      const capture = captureQueries();
      const resolutions = { query: 0, page: 0 };
      const realResolve = evaluator.resolveModelAccessContext;
      jest.spyOn(evaluator, 'resolveModelAccessContext').mockImplementation(async (...args) => {
        resolutions[args[2].kind] += 1;
        return realResolve(...args);
      });
      let revalidations = 0;
      const realRevalidate = evaluator.revalidateModelQueryHandle;
      jest.spyOn(evaluator, 'revalidateModelQueryHandle').mockImplementation(async (...args) => {
        revalidations += 1;
        return realRevalidate(...args);
      });
      const realAggregate = mongoose.Aggregate.prototype.exec;
      let aggregates = 0;
      jest.spyOn(mongoose.Aggregate.prototype, 'exec').mockImplementation(function (this: unknown, ...args: unknown[]) {
        aggregates += 1;
        return (realAggregate as (...a: unknown[]) => unknown).apply(this, args) as never;
      } as never);
      try {
        const res = await request(app).get(url).query(query).set(authHeaders(reader.accessToken));
        expect(res.status).toBe(200);
        const byModelOp: Record<string, number> = {};
        for (const r of capture.records) byModelOp[`${r.model}.${r.op}`] = (byModelOp[`${r.model}.${r.op}`] ?? 0) + 1;
        return { body: res.body, resolutions, revalidations, aggregates, total: capture.records.length, byModelOp };
      } finally {
        jest.restoreAllMocks();
        capture.restore();
      }
    }

    type Budget = { cold: number; warm: number; query: number; page: number; revalidations: number; aggregates: number };
    type Scenario = { name: string; url: string; query: Record<string, unknown>; check: (body: Record<string, unknown>) => void };
    const childrenOf = (body: Record<string, unknown>) =>
      body.children as { path: string; count: number; pageAccess: unknown; portalAccess: unknown; updater: unknown }[];
    const resultsOf = (body: Record<string, unknown>) => body.results as { label: string }[];
    const scenarios: Scenario[] = [
      {
        name: 'children depth 1, 1 folder',
        url: '/api/pages/children',
        query: { path: SMALL, depth: 1 },
        check: (body) => expect(childrenOf(body).map((c) => c.path)).toEqual([`${SMALL}/folder-00/`]),
      },
      {
        name: 'children depth 1, 10 folders',
        url: '/api/pages/children',
        query: { path: BIG, depth: 1 },
        check: (body) => expect(childrenOf(body)).toHaveLength(FOLDERS),
      },
      {
        name: 'children depth 2, 1 folder',
        url: '/api/pages/children',
        query: { path: SMALL, depth: 2 },
        check: (body) => expect(childrenOf(body).map((c) => c.path)).toEqual([`${SMALL}/folder-00/`, `${SMALL}/folder-00/child/`]),
      },
      {
        name: 'children depth 2, 10 folders',
        url: '/api/pages/children',
        query: { path: BIG, depth: 2 },
        check: (body) => expect(childrenOf(body)).toHaveLength(FOLDERS * 2),
      },
      {
        name: 'children without own leaf or portal',
        url: '/api/pages/children',
        query: { path: SOLO, depth: 1 },
        check: (body) => expect(childrenOf(body)).toEqual([expect.objectContaining({ path: `${SOLO}/only/`, pageAccess: null, portalAccess: null })]),
      },
      {
        name: 'children of an empty prefix',
        url: '/api/pages/children',
        query: { path: '/children-read-cost-none', depth: 1 },
        check: (body) => expect(childrenOf(body)).toEqual([]),
      },
      {
        name: 'autocomplete limit 1',
        url: '/api/pages/autocomplete',
        query: { q: `${BIG}/folder`, anchor: 'prefix', limit: 1 },
        check: (body) => expect(resultsOf(body)).toHaveLength(1),
      },
      {
        name: 'autocomplete limit 10',
        url: '/api/pages/autocomplete',
        query: { q: `${BIG}/folder`, anchor: 'prefix', limit: 10 },
        check: (body) => expect(resultsOf(body)).toHaveLength(10),
      },
      {
        name: 'autocomplete without a match',
        url: '/api/pages/autocomplete',
        query: { q: '/children-read-cost-nothing-here', anchor: 'prefix', limit: 10 },
        check: (body) => expect(resultsOf(body)).toEqual([]),
      },
    ];

    // Recorded on the routes before they moved behind their services: the most one GET may cost, in logical reads
    // (cold after the bindings are cleared, then warm), model resolutions by scope kind, query-handle revalidations and aggregates.
    const CHILDREN_BUDGETS: Record<string, Record<string, Budget>> = {
      model: {
        'children depth 1, 1 folder': { cold: 21, warm: 19, query: 1, page: 0, revalidations: 1, aggregates: 0 },
        'children depth 1, 10 folders': { cold: 21, warm: 19, query: 1, page: 0, revalidations: 1, aggregates: 0 },
        'children depth 2, 1 folder': { cold: 21, warm: 19, query: 1, page: 0, revalidations: 1, aggregates: 0 },
        'children depth 2, 10 folders': { cold: 21, warm: 19, query: 1, page: 0, revalidations: 1, aggregates: 0 },
        'children without own leaf or portal': { cold: 15, warm: 13, query: 1, page: 0, revalidations: 0, aggregates: 0 },
        'children of an empty prefix': { cold: 14, warm: 12, query: 1, page: 0, revalidations: 0, aggregates: 0 },
      },
      legacy: {
        'children depth 1, 1 folder': { cold: 4, warm: 4, query: 0, page: 0, revalidations: 0, aggregates: 0 },
        'children depth 1, 10 folders': { cold: 4, warm: 4, query: 0, page: 0, revalidations: 0, aggregates: 0 },
        'children depth 2, 1 folder': { cold: 4, warm: 4, query: 0, page: 0, revalidations: 0, aggregates: 0 },
        'children depth 2, 10 folders': { cold: 4, warm: 4, query: 0, page: 0, revalidations: 0, aggregates: 0 },
        'children without own leaf or portal': { cold: 3, warm: 3, query: 0, page: 0, revalidations: 0, aggregates: 0 },
        'children of an empty prefix': { cold: 2, warm: 2, query: 0, page: 0, revalidations: 0, aggregates: 0 },
      },
      frozen: {
        'children depth 1, 1 folder': { cold: 4, warm: 4, query: 0, page: 0, revalidations: 0, aggregates: 0 },
        'children depth 1, 10 folders': { cold: 4, warm: 4, query: 0, page: 0, revalidations: 0, aggregates: 0 },
        'children depth 2, 1 folder': { cold: 4, warm: 4, query: 0, page: 0, revalidations: 0, aggregates: 0 },
        'children depth 2, 10 folders': { cold: 4, warm: 4, query: 0, page: 0, revalidations: 0, aggregates: 0 },
        'children without own leaf or portal': { cold: 3, warm: 3, query: 0, page: 0, revalidations: 0, aggregates: 0 },
        'children of an empty prefix': { cold: 2, warm: 2, query: 0, page: 0, revalidations: 0, aggregates: 0 },
      },
      compare: {
        'children depth 1, 1 folder': { cold: 20, warm: 18, query: 1, page: 0, revalidations: 0, aggregates: 0 },
        'children depth 1, 10 folders': { cold: 20, warm: 18, query: 1, page: 0, revalidations: 0, aggregates: 0 },
        'children depth 2, 1 folder': { cold: 20, warm: 18, query: 1, page: 0, revalidations: 0, aggregates: 0 },
        'children depth 2, 10 folders': { cold: 20, warm: 18, query: 1, page: 0, revalidations: 0, aggregates: 0 },
        'children without own leaf or portal': { cold: 19, warm: 17, query: 1, page: 0, revalidations: 0, aggregates: 0 },
        'children of an empty prefix': { cold: 18, warm: 16, query: 1, page: 0, revalidations: 0, aggregates: 0 },
      },
    };
    // Up to three candidate reads: whole matches, then the start of one, then anywhere, until the limit is met.
    const AUTOCOMPLETE_BUDGETS: Record<string, Record<string, Budget>> = {
      model: {
        'autocomplete limit 1': { cold: 16, warm: 14, query: 1, page: 0, revalidations: 0, aggregates: 0 },
        'autocomplete limit 10': { cold: 16, warm: 14, query: 1, page: 0, revalidations: 0, aggregates: 0 },
        'autocomplete without a match': { cold: 16, warm: 14, query: 1, page: 0, revalidations: 0, aggregates: 0 },
      },
      legacy: {
        'autocomplete limit 1': { cold: 4, warm: 4, query: 0, page: 0, revalidations: 0, aggregates: 0 },
        'autocomplete limit 10': { cold: 4, warm: 4, query: 0, page: 0, revalidations: 0, aggregates: 0 },
        'autocomplete without a match': { cold: 4, warm: 4, query: 0, page: 0, revalidations: 0, aggregates: 0 },
      },
      frozen: {
        'autocomplete limit 1': { cold: 4, warm: 4, query: 0, page: 0, revalidations: 0, aggregates: 0 },
        'autocomplete limit 10': { cold: 4, warm: 4, query: 0, page: 0, revalidations: 0, aggregates: 0 },
        'autocomplete without a match': { cold: 4, warm: 4, query: 0, page: 0, revalidations: 0, aggregates: 0 },
      },
      compare: {
        'autocomplete limit 1': { cold: 20, warm: 18, query: 1, page: 0, revalidations: 0, aggregates: 0 },
        'autocomplete limit 10': { cold: 20, warm: 18, query: 1, page: 0, revalidations: 0, aggregates: 0 },
        'autocomplete without a match': { cold: 20, warm: 18, query: 1, page: 0, revalidations: 0, aggregates: 0 },
      },
    };
    const BASELINE: Record<string, Record<string, Budget>> = Object.fromEntries(
      Object.keys(CHILDREN_BUDGETS).map((mode) => [mode, { ...CHILDREN_BUDGETS[mode], ...AUTOCOMPLETE_BUDGETS[mode] }]),
    );

    it.each(['model', 'legacy', 'frozen', 'compare'] as const)('%s authority: children and autocomplete stay within the recorded reads', async (mode) => {
      const run = async () => {
        const seen: Record<string, Awaited<ReturnType<typeof measureGet>>> = {};
        for (const scenario of scenarios) {
          clearVerifiedBindingsForTests(crowi);
          const cold = await measureGet(scenario.url, scenario.query);
          const warm = await measureGet(scenario.url, scenario.query);
          scenario.check(cold.body);
          seen[scenario.name] = cold;
          const record: Budget = {
            cold: cold.total,
            warm: warm.total,
            query: cold.resolutions.query,
            page: cold.resolutions.page,
            revalidations: cold.revalidations,
            aggregates: cold.aggregates,
          };
          if (process.env.PRINT_BASELINE) console.log(`BASELINE ${mode} | ${scenario.name} | ${JSON.stringify(record)} | ${JSON.stringify(cold.byModelOp)}`);
          else {
            const budget = BASELINE[mode]?.[scenario.name];
            expect(budget).toBeDefined();
            for (const key of Object.keys(record) as (keyof Budget)[])
              expect({ scenario: scenario.name, key, value: record[key] <= budget[key] }).toEqual({ scenario: scenario.name, key, value: true });
          }
        }
        // Row and folder counts must not move any read count: the batch reads are one query each.
        for (const [one, many] of [
          ['children depth 1, 1 folder', 'children depth 1, 10 folders'],
          ['children depth 2, 1 folder', 'children depth 2, 10 folders'],
        ] as const)
          expect({ pair: one, byModelOp: seen[many].byModelOp }).toEqual({ pair: one, byModelOp: seen[one].byModelOp });
      };
      if (mode === 'model') await asModel(run);
      else await cutover.withCutoverSnapshot(crowi, { mode }, run);
    });
  });
});
