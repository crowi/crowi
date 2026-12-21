import mongoose, { Types } from 'mongoose';
import { failQueriesOf } from 'src/test/authorization-fixtures';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createPageViaApi, createTestUser } from 'src/test/test-helpers';
import request from 'supertest';

/**
 * RFC-0006 Phase 4 Batch 3 — integration tests for the migrated
 * `backlink` resource. The async `Backlink.createBySavedPage` chain
 * launched by the page-save event makes timing flaky, so we poll
 * until the expected backlink count lands before asserting on the
 * response shape.
 */

const cleanupPathPrefix = async (prefix: string) => {
  const Page = crowi.model('Page');
  const Revision = crowi.model('Revision');
  const Backlink = crowi.model('Backlink');
  const filter = { path: { $regex: `^${prefix}` } };
  const pages = await Page.find(filter).select('_id').lean();
  const pageIds = pages.map((p: { _id: Types.ObjectId }) => p._id);
  await Promise.all([
    Page.deleteMany(filter),
    Revision.deleteMany(filter),
    Backlink.deleteMany({ $or: [{ page: { $in: pageIds } }, { fromPage: { $in: pageIds } }] }),
  ]);
};

const waitForBacklinkCount = async (pageId: string, expected: number, accessToken: string, maxTicks = 50) => {
  let last;
  for (let i = 0; i < maxTicks; i += 1) {
    const res = await request(app).get('/api/backlinks').set(authHeaders(accessToken)).query({ page_id: pageId, limit: 100 });
    last = res;
    if (res.status === 200 && res.body.backlinks?.length === expected) return res;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return last;
};

/**
 * Same polling shape as `waitForBacklinkCount`, but counts the raw
 * `Backlink` rows directly instead of the (now grant-filtered) API
 * response — needed by the grant-enforcement tests below, where the
 * caller doing the polling is deliberately *not* granted for one of the
 * `fromPage`s, so the API-visible count never reaches the raw count.
 */
const waitForRawBacklinkCount = async (pageId: string, expected: number, maxTicks = 50) => {
  const Backlink = crowi.model('Backlink');
  for (let i = 0; i < maxTicks; i += 1) {
    const count = await Backlink.countDocuments({ page: new Types.ObjectId(pageId) });
    if (count === expected) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
};

describe('Routes /api/backlinks (Hono)', () => {
  const PATH_PREFIX = '/hono-backlink-test/';
  let accessToken: string;
  let userId: string;

  beforeAll(async () => {
    const tester = await createTestUser({
      name: 'Backlink Test',
      username: 'honoBacklinkTester',
      email: 'hono-backlink-tester@example.com',
    });
    accessToken = tester.accessToken;
    userId = tester.user._id.toString();
  });

  afterEach(() => cleanupPathPrefix(PATH_PREFIX));

  describe('GET /api/backlinks', () => {
    it('returns 401 without auth', async () => {
      const res = await request(app).get('/api/backlinks').query({ page_id: '000000000000000000000000' });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns 400 when page_id is not a valid ObjectId', async () => {
      const res = await request(app).get('/api/backlinks').set(authHeaders(accessToken)).query({ page_id: 'not-an-objectid' });
      expect(res.status).toBe(400);
    });

    it('keeps a failed target read hidden', async () => {
      const target = await createPageViaApi(accessToken, `${PATH_PREFIX}target-failed-read`, '# target');
      const failure = failQueriesOf('Page');
      let res;
      try {
        res = await request(app).get('/api/backlinks').set(authHeaders(accessToken)).query({ page_id: target._id });
      } finally {
        failure.restore();
      }
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: { code: 'PAGE_NOT_FOUND', message: 'Page not found' } });
    });

    it('returns 404 for a non-existent page_id (SEC-BACKLINK-LEAK: target page must be granted to the caller)', async () => {
      const ghostId = new Types.ObjectId().toHexString();
      const res = await request(app).get('/api/backlinks').set(authHeaders(accessToken)).query({ page_id: ghostId });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('returns backlinks with fromPage / fromRevision.author / updatedAt', async () => {
      const target = await createPageViaApi(accessToken, `${PATH_PREFIX}target-basic`, '# target');
      const source = await createPageViaApi(accessToken, `${PATH_PREFIX}source-basic`, `link: <${target.path}>`);

      const res = await waitForBacklinkCount(target._id, 1, accessToken);

      expect(res.status).toBe(200);
      expect(res.body.hasNext).toBe(false);
      expect(res.body.backlinks).toHaveLength(1);

      const [b] = res.body.backlinks;
      expect(b._id).toBeDefined();
      expect(b.page).toBe(target._id);
      expect(b.fromPage._id).toBe(source._id);
      expect(b.fromPage.path).toBe(source.path);
      expect(b.fromRevision._id).toBe((source as { _id: string; path: string; revision: { _id: string } }).revision._id);
      expect(b.fromRevision.author).not.toBeNull();
      expect(b.fromRevision.author.username).toBe('honoBacklinkTester');
      expect(b.fromRevision.author._id).toBe(userId);
      expect(typeof b.updatedAt).toBe('string');
      expect(() => new Date(b.updatedAt).toISOString()).not.toThrow();
    });

    it('reports a deleted author as the blank deleted user through the limited author projection', async () => {
      const author = await createTestUser({ name: 'Backlink Gone', username: 'honoBacklinkGone', email: 'hono-backlink-gone@example.com' });
      const target = await createPageViaApi(accessToken, `${PATH_PREFIX}target-deleted-author`, '# target');
      await createPageViaApi(author.accessToken, `${PATH_PREFIX}source-deleted-author`, `link: <${target.path}>`);
      const before = await waitForBacklinkCount(target._id, 1, accessToken);
      expect(before.body.backlinks[0].fromRevision.author).toMatchObject({ _id: String(author.user._id), username: 'honoBacklinkGone', status: 2 });
      await crowi.model('User').collection.updateOne({ _id: author.user._id }, { $set: { status: crowi.model('User').STATUS_DELETED } });

      const res = await waitForBacklinkCount(target._id, 1, accessToken);

      expect(res.body.backlinks[0].fromRevision.author).toMatchObject({
        _id: String(author.user._id),
        name: '',
        username: '',
        email: '',
        image: null,
        deleted: true,
      });
    });

    it('hasNext is false when there are exactly `limit` records', async () => {
      const target = await createPageViaApi(accessToken, `${PATH_PREFIX}target-exact`, '# target');
      await Promise.all([
        createPageViaApi(accessToken, `${PATH_PREFIX}src-exact-1`, `<${target.path}>`),
        createPageViaApi(accessToken, `${PATH_PREFIX}src-exact-2`, `<${target.path}>`),
        createPageViaApi(accessToken, `${PATH_PREFIX}src-exact-3`, `<${target.path}>`),
      ]);

      await waitForBacklinkCount(target._id, 3, accessToken);
      const res = await request(app).get('/api/backlinks').set(authHeaders(accessToken)).query({ page_id: target._id, limit: 3 });

      expect(res.status).toBe(200);
      expect(res.body.backlinks).toHaveLength(3);
      expect(res.body.hasNext).toBe(false);
    });

    it('drops a backlink whose fromPage row no longer exists', async () => {
      const target = await createPageViaApi(accessToken, `${PATH_PREFIX}target-dangling`, '# target');
      const source = await createPageViaApi(accessToken, `${PATH_PREFIX}source-dangling`, `<${target.path}>`);
      await waitForBacklinkCount(target._id, 1, accessToken);

      // A Backlink row whose fromPage no longer resolves to a live Page —
      // as if the source page had been hard-deleted before the relation
      // cleanup ran, or the row is otherwise dangling.
      const Backlink = crowi.model('Backlink');
      await Backlink.create({ page: new Types.ObjectId(target._id), fromPage: new Types.ObjectId(), fromRevision: new Types.ObjectId() });

      const res = await request(app).get('/api/backlinks').set(authHeaders(accessToken)).query({ page_id: target._id, limit: 100 });

      expect(res.status).toBe(200);
      expect(res.body.backlinks).toHaveLength(1);
      expect(res.body.backlinks[0].fromPage._id).toBe(source._id);
      expect(res.body.hasNext).toBe(false);
    });

    it('hasNext is true when there are more than `limit` records, and trims to `limit`', async () => {
      const target = await createPageViaApi(accessToken, `${PATH_PREFIX}target-more`, '# target');
      await Promise.all([
        createPageViaApi(accessToken, `${PATH_PREFIX}src-more-1`, `<${target.path}>`),
        createPageViaApi(accessToken, `${PATH_PREFIX}src-more-2`, `<${target.path}>`),
        createPageViaApi(accessToken, `${PATH_PREFIX}src-more-3`, `<${target.path}>`),
        createPageViaApi(accessToken, `${PATH_PREFIX}src-more-4`, `<${target.path}>`),
      ]);

      await waitForBacklinkCount(target._id, 4, accessToken);
      const res = await request(app).get('/api/backlinks').set(authHeaders(accessToken)).query({ page_id: target._id, limit: 2 });

      expect(res.status).toBe(200);
      expect(res.body.backlinks).toHaveLength(2);
      expect(res.body.hasNext).toBe(true);
    });
  });

  /**
   * SEC-BACKLINK-LEAK — grant enforcement on both the target `page_id`
   * and each `fromPage`. See `.feature-state/specs/feature-backlink-grant-enforcement.md`.
   */
  describe('GET /api/backlinks — grant enforcement (SEC-BACKLINK-LEAK)', () => {
    let otherToken: string;
    let otherId: string;

    beforeAll(async () => {
      const other = await createTestUser({
        name: 'Backlink Other',
        username: 'honoBacklinkOther',
        email: 'hono-backlink-other@example.com',
      });
      otherToken = other.accessToken;
      otherId = other.user._id.toString();
    });

    it('returns 404 (not 403) when the target page_id is not granted to the caller', async () => {
      const target = await createPageViaApi(otherToken, `${PATH_PREFIX}target-private`, '# secret', 4 /* GRANT_OWNER, granted to `other` only */);

      const res = await request(app).get('/api/backlinks').set(authHeaders(accessToken)).query({ page_id: target._id });

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('excludes fromPage entries the caller has no grant for, while keeping granted ones', async () => {
      const target = await createPageViaApi(accessToken, `${PATH_PREFIX}target-grant-filter`, '# target');
      const [visibleSource, hiddenSource] = await Promise.all([
        createPageViaApi(accessToken, `${PATH_PREFIX}src-grant-visible`, `<${target.path}>`),
        createPageViaApi(otherToken, `${PATH_PREFIX}src-grant-hidden`, `<${target.path}>`, 4 /* GRANT_OWNER, granted to `other` only */),
      ]);

      // Wait for both raw backlink rows to land (not the API-visible count,
      // which is deliberately 1 lower once grant filtering applies).
      await waitForRawBacklinkCount(target._id, 2);
      const res = await request(app).get('/api/backlinks').set(authHeaders(accessToken)).query({ page_id: target._id, limit: 100 });

      expect(res.status).toBe(200);
      const fromPageIds = (res.body.backlinks as Array<{ fromPage: { _id: string } }>).map((b) => b.fromPage._id);
      expect(fromPageIds).toContain(visibleSource._id);
      expect(fromPageIds).not.toContain(hiddenSource._id);
      expect(res.body.hasNext).toBe(false);

      // Sanity check: `other` — who IS granted (creator + grantedUsers) —
      // still sees the same backlink, so this is a grant filter and not an
      // accidental blanket exclusion.
      const otherRes = await request(app).get('/api/backlinks').set(authHeaders(otherToken)).query({ page_id: target._id, limit: 100 });
      const otherFromPageIds = (otherRes.body.backlinks as Array<{ fromPage: { _id: string } }>).map((b) => b.fromPage._id);
      expect(otherFromPageIds).toContain(hiddenSource._id);
    });

    it('drops a backlink whose source is a creator-less draft instead of failing (RFC-0026 draft helper)', async () => {
      const target = await createPageViaApi(accessToken, `${PATH_PREFIX}target-creatorless`, '# target');
      const source = await createPageViaApi(accessToken, `${PATH_PREFIX}src-creatorless`, `<${target.path}>`);
      await waitForBacklinkCount(target._id, 1, accessToken);

      // The source loses its creator and becomes a draft: nobody can be its author, so every viewer misses it.
      await crowi.model('Page').collection.updateOne({ _id: new Types.ObjectId(source._id) }, { $set: { status: 'draft', grant: 1 }, $unset: { creator: '' } });

      const res = await request(app).get('/api/backlinks').set(authHeaders(accessToken)).query({ page_id: target._id, limit: 100 });
      expect(res.status).toBe(200);
      expect(res.body.backlinks).toEqual([]);
    });

    it('applies the draft filter and the grant filter together', async () => {
      const target = await createPageViaApi(accessToken, `${PATH_PREFIX}target-combined`, '# target');
      const source = await createPageViaApi(accessToken, `${PATH_PREFIX}src-combined`, `<${target.path}>`);
      await waitForBacklinkCount(target._id, 1, accessToken);

      // Flip the (already-linked) source into a hidden draft owned by
      // `other` AND a private (GRANT_OWNER, granted to `other` only) page.
      // Either filter alone would exclude it from the caller's view;
      // assert the combination still excludes it — i.e. neither filter
      // short-circuits past the other.
      const Page = crowi.model('Page');
      await Page.updateOne(
        { _id: source._id },
        { $set: { status: 'draft', creator: new Types.ObjectId(otherId), grant: 4, grantedUsers: [new Types.ObjectId(otherId)] } },
      );

      const res = await request(app).get('/api/backlinks').set(authHeaders(accessToken)).query({ page_id: target._id, limit: 100 });

      expect(res.status).toBe(200);
      expect(res.body.backlinks).toEqual([]);
      expect(res.body.hasNext).toBe(false);

      // The draft's author still sees it (draft filter passes for the
      // author) and is also grant-holder, so the backlink surfaces.
      const otherRes = await request(app).get('/api/backlinks').set(authHeaders(otherToken)).query({ page_id: target._id, limit: 100 });
      const otherFromPageIds = (otherRes.body.backlinks as Array<{ fromPage: { _id: string } }>).map((b) => b.fromPage._id);
      expect(otherFromPageIds).toContain(source._id);
    });
  });

  describe('GET /api/backlinks — readable sources page in the database (RFC-0026 B-1)', () => {
    const pages = () => crowi.model('Page').collection;
    const revisions = () => crowi.model('Revision').collection;
    const backlinks = () => crowi.model('Backlink').collection;
    let target: Types.ObjectId;
    let n = 0;

    beforeEach(async () => {
      target = new Types.ObjectId();
      await pages().insertOne({ _id: target, path: `${PATH_PREFIX}paging-target`, status: 'published', grant: 1, redirectTo: null });
    });

    afterEach(async () => {
      await backlinks().deleteMany({ page: target });
    });

    /** A backlink row from a new source shaped by `fields`; each row is older than the one before, so rows list in insertion order. */
    const link = async (
      fields: Record<string, unknown>,
      opts: { page?: boolean; revision?: boolean; author?: unknown; updatedAt?: unknown; edgeId?: unknown } = {},
    ) => {
      n += 1;
      const pageId = new Types.ObjectId();
      const revisionId = new Types.ObjectId();
      if (opts.page !== false) {
        await pages().insertOne({ _id: pageId, path: `${PATH_PREFIX}paging-${n}`, status: 'published', grant: 1, redirectTo: null, ...fields });
      }
      if (opts.revision !== false) {
        await revisions().insertOne({
          _id: revisionId,
          path: `${PATH_PREFIX}paging-${n}`,
          body: 'b',
          page: pageId,
          ...('author' in opts ? { author: opts.author } : {}),
        });
      }
      await backlinks().insertOne({
        ...('edgeId' in opts ? { _id: opts.edgeId } : {}),
        page: target,
        fromPage: pageId,
        fromRevision: revisionId,
        ...(opts.updatedAt === undefined ? { updatedAt: new Date(Date.UTC(2026, 0, 1) - n * 1000) } : { updatedAt: opts.updatedAt }),
      });
      return `${PATH_PREFIX}paging-${n}`;
    };

    const get = (limit: number, offset: number) =>
      request(app).get('/api/backlinks').set(authHeaders(accessToken)).query({ page_id: target.toString(), limit, offset });
    const paths = (res: { body: { backlinks: { fromPage: { path: string } }[] } }) => res.body.backlinks.map((b) => b.fromPage.path);

    describe('B-1のlimit=2でhidden/readable/readable/readable→2件・true→offset=2で残り1件・false、dangling Page / Revision、全hiddenで200空・false', () => {
      describe('fills a page with readable rows past hidden ones and reports hasNext exactly', () => {
        it('B-1のlimit=2でhidden/readable/readable/readable→2件・true→offset=2で残り1件・false、dangling Page / Revision、全hiddenで200空・false', async () => {
          await link({ grant: 4, creator: new Types.ObjectId() });
          const order = [await link({}), await link({}), await link({})];

          const first = await get(2, 0);
          expect(first.status).toBe(200);
          expect(paths(first)).toEqual(order.slice(0, 2));
          expect(first.body.hasNext).toBe(true);

          const second = await get(2, 2);
          expect(paths(second)).toEqual(order.slice(2));
          expect(second.body.hasNext).toBe(false);
        });
      });

      describe('never lists a dangling Page or Revision source, and answers 200 empty when nothing is readable', () => {
        it('B-1のlimit=2でhidden/readable/readable/readable→2件・true→offset=2で残り1件・false、dangling Page / Revision、全hiddenで200空・false', async () => {
          await link({}, { page: false });
          await link({}, { revision: false });
          await link({ accessPolicyTransition: { operationId: new Types.ObjectId(), kind: 'k', fence: 'f', sourceDigestInputs: {} } });
          await link({ status: 'draft', creator: new Types.ObjectId() });
          const res = await get(10, 0);
          expect(res.status).toBe(200);
          expect(res.body).toEqual({ backlinks: [], hasNext: false });

          const readable = await link({});
          const after = await get(1, 0);
          expect(paths(after)).toEqual([readable]);
          expect(after.body.hasNext).toBe(false);
        });
      });
    });

    describe('keeps backlink query bounds and defaults', () => {
      it('keeps backlink query bounds and defaults', async () => {
        const raw = (query: Record<string, string | number>) =>
          request(app)
            .get('/api/backlinks')
            .set(authHeaders(accessToken))
            .query({ page_id: target.toString(), ...query });
        for (const query of [{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { limit: 'x' }, { offset: -1 }, { offset: 1.5 }]) {
          expect({ query, status: (await raw(query)).status }).toEqual({ query, status: 400 });
        }
        for (let i = 0; i < 22; i += 1) await link({});
        const defaults = await raw({});
        expect(defaults.status).toBe(200);
        expect(defaults.body.backlinks).toHaveLength(20);
        expect(defaults.body.hasNext).toBe(true);
        expect((await raw({ limit: 100 })).body.backlinks).toHaveLength(22);
        expect((await raw({ limit: 1, offset: 21 })).body).toMatchObject({ hasNext: false });
        expect((await raw({ limit: 1, offset: 21 })).body.backlinks).toHaveLength(1);
      });
    });

    describe('keeps uncaught listing failures as internal errors', () => {
      it('keeps uncaught listing failures as internal errors', async () => {
        await link({});
        const expected = { error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } };
        const scopeSpy = jest.spyOn(await import('src/service/page-authorization-read'), 'readPageListScope').mockRejectedValueOnce(new Error('scope broke'));
        const scopeRes = await get(10, 0);
        expect({ status: scopeRes.status, body: scopeRes.body }).toEqual({ status: 500, body: expected });
        scopeSpy.mockRestore();

        const aggregateSpy = jest.spyOn(mongoose.Aggregate.prototype, 'exec').mockRejectedValueOnce(new Error('aggregate broke'));
        const aggregateRes = await get(10, 0);
        aggregateSpy.mockRestore();
        expect({ status: aggregateRes.status, body: aggregateRes.body }).toEqual({ status: 500, body: expected });
      });
    });

    describe('keeps the limited author projection and null for missing authors', () => {
      it('keeps the limited author projection and null for missing authors', async () => {
        const authorId = new Types.ObjectId();
        await crowi.model('User').collection.insertOne({
          _id: authorId,
          username: 'bl-projected',
          name: 'Projected',
          email: 'private-email@example.com',
          introduction: 'private introduction',
          admin: true,
          status: 2,
          createdAt: new Date('2020-01-01T00:00:00Z'),
        });
        try {
          await link({}, { author: authorId });
          await link({}, { author: undefined });
          await link({}, { author: new Types.ObjectId() });
          const res = await get(10, 0);
          expect(res.status).toBe(200);
          const [withAuthor, ...missing] = res.body.backlinks;
          expect(withAuthor.fromRevision.author).toMatchObject({
            _id: String(authorId),
            username: 'bl-projected',
            name: 'Projected',
            email: '',
            introduction: '',
            admin: false,
          });
          expect(JSON.stringify(withAuthor)).not.toContain('private');
          expect(missing.map((b: { fromRevision: { author: unknown } }) => b.fromRevision.author)).toEqual([null, null]);
        } finally {
          await crowi.model('User').collection.deleteOne({ _id: authorId });
        }
      });
    });

    describe('keeps stored timestamps and the public response shape', () => {
      it('keeps stored timestamps and the public response shape', async () => {
        const at = new Date('2026-06-07T08:09:10.000Z');
        await link({}, { updatedAt: at });
        await link({}, { updatedAt: '2026-01-01' });
        await link({}, { updatedAt: null });
        await link({}, { updatedAt: 12345 });
        const res = await get(10, 0);
        expect(res.status).toBe(200);
        // A stored string is kept as it is and a stored null sorts first; a number is turned into text; nothing else is invented.
        const byPath = Object.fromEntries(res.body.backlinks.map((b: { fromPage: { path: string }; updatedAt: string }) => [b.fromPage.path, b.updatedAt]));
        expect(Object.values(byPath).sort()).toEqual(['1970-01-01T00:00:00.000Z', '2026-01-01', '2026-06-07T08:09:10.000Z', '12345'].sort());
        const [first] = res.body.backlinks;
        expect(Object.keys(first).sort()).toEqual(['_id', 'fromPage', 'fromRevision', 'page', 'updatedAt']);
        expect(Object.keys(first.fromPage).sort()).toEqual(['_id', 'path']);
        expect(Object.keys(first.fromRevision).sort()).toEqual(['_id', 'author']);
        expect(JSON.stringify(res.body)).not.toMatch(/"body"|"ast"|"meta"/);
      });
    });

    describe('keeps an unconvertible stored id in the lookahead and fails only when selected', () => {
      it('keeps an unconvertible stored id in the lookahead and fails only when selected', async () => {
        const healthy = await link({}, { updatedAt: new Date('2026-07-02T00:00:00Z') });
        await link({}, { updatedAt: new Date('2026-07-01T00:00:00Z'), edgeId: { toString: 0 } });

        const first = await get(1, 0);
        expect(first.status).toBe(200);
        expect(paths(first)).toEqual([healthy]);
        expect(first.body.hasNext).toBe(true);

        const selected = await get(1, 1);
        expect(selected.status).toBe(500);
        expect(selected.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
      });
    });

    describe('D-4(8)のstub除外、B-1のページ境界でstub / markerがあっても後続readableまで到達・重複なし', () => {
      describe('never lists a redirect stub source', () => {
        it('D-4(8)のstub除外、B-1のページ境界でstub / markerがあっても後続readableまで到達・重複なし', async () => {
          await link({ redirectTo: `${PATH_PREFIX}elsewhere` });
          const readable = await link({});
          const res = await get(10, 0);
          expect(res.status).toBe(200);
          expect(paths(res)).toEqual([readable]);
          expect(res.body.hasNext).toBe(false);
        });
      });

      describe('reaches the readable rows behind a stub and a marked source at a page boundary, without duplicates', () => {
        it('D-4(8)のstub除外、B-1のページ境界でstub / markerがあっても後続readableまで到達・重複なし', async () => {
          const first = await link({});
          await link({ redirectTo: `${PATH_PREFIX}elsewhere` });
          await link({ accessPolicyTransition: { operationId: new Types.ObjectId(), kind: 'k', fence: 'f', sourceDigestInputs: {} } });
          const second = await link({});
          const third = await link({});

          const page1 = await get(2, 0);
          expect(paths(page1)).toEqual([first, second]);
          expect(page1.body.hasNext).toBe(true);

          const page2 = await get(2, 2);
          expect(paths(page2)).toEqual([third]);
          expect(page2.body.hasNext).toBe(false);
        });
      });
    });
  });
});
