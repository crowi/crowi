import { FeedItemsResponseSchema, FeedReadAllResponseSchema, FeedUnreadCountsResponseSchema } from '@crowi/api-contract';
import { Types } from 'mongoose';
import { FeedPageQueryTimeoutError } from 'src/repository/page-repository';
import { buildFeedServices, withSearchDriver } from 'src/test/feed-services';
import { app, crowi } from 'src/test/setup';
import { authHeaders, bearerAuthHeaders, createPageViaApi, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import request from 'supertest';

const sort = { by: 'updatedAt', dir: 'desc' };
const definitionOf = (prefix: string) => ({ schemaVersion: 1, match: [{ field: 'path', op: 'prefix', values: [prefix] }], sort });
const webCredential = { kind: 'web' as const, scopes: new Set<string>() } as never;

describe('feed read state', () => {
  let writer: Awaited<ReturnType<typeof createTestUser>>;
  let reader: Awaited<ReturnType<typeof createTestUser>>;
  let actorId: string;

  beforeAll(async () => {
    writer = await createTestUser({ name: 'Read Writer', username: 'feedReadWriter', email: 'feed-read-writer@example.com' });
    reader = await createTestUser({ name: 'Read Reader', username: 'feedReadReader', email: 'feed-read-reader@example.com' });
    actorId = reader.user._id.toString();
  });

  beforeEach(async () => {
    await Promise.all([crowi.model('Feed').deleteMany({}), crowi.model('PageRead').deleteMany({}), crowi.model('PageReadBaseline').deleteMany({})]);
  });

  const headers = (token: string) => authHeaders(token);
  const api = (method: 'get' | 'post' | 'put', url: string, token = reader.accessToken) => request(app)[method](`/api${url}`).set(headers(token));
  const createFeed = async (prefix: string, definition: object = definitionOf(prefix)) => {
    const feed = await crowi.model('Feed').create({ ownerId: reader.user._id, name: prefix, visibility: 'private', definition });
    return feed._id.toString();
  };
  /** Pages the writer made, so the reader has read none of them. */
  const makePages = async (prefix: string, names: string[]) => {
    const made: string[] = [];
    for (const name of names) made.push((await createPageViaApi(writer.accessToken, `${prefix}/${name}`, name))._id);
    await crowi.drainSideEffects();
    return made;
  };
  const touch = async (pageId: string) => {
    const page = await crowi.model('Page').findById(pageId).lean();
    const res = await api('put', '/pages', writer.accessToken).send({ page_id: pageId, body: 'newer', revision_id: String(page?.revision) });
    expect(res.status).toBe(200);
  };
  const itemsOf = async (feedId: string, query = '') => {
    const res = await api('get', `/feeds/${feedId}/items${query}`);
    expect(res.status).toBe(200);
    return res.body as {
      items: { id?: string; _id?: string; path: string; read?: { unread: boolean; lastReadRevisionId: string | null } }[];
      nextCursor?: string;
    };
  };
  const pathsOf = (body: { items: { path: string }[] }) => body.items.map((item) => item.path);
  const readState = async (feedId: string) => Object.fromEntries((await itemsOf(feedId)).items.map((item) => [item.path, item.read?.unread]));
  const markRead = (feedId: string, pageIds: string[]) => api('post', `/feeds/${feedId}/read`).send({ page_ids: pageIds });

  it('shares what is read between feeds, and a new revision makes it unread again', async () => {
    const [one] = await makePages('/fr-share', ['one']);
    const a = await createFeed('/fr-share');
    const b = await createFeed('/fr-share', definitionOf('/fr-share'));

    expect(await readState(b)).toEqual({ '/fr-share/one': true });
    expect((await markRead(a, [one])).body).toEqual({ results: [{ pageId: one, marked: true }] });
    expect(await readState(b)).toEqual({ '/fr-share/one': false });
    await touch(one);
    expect(await readState(b)).toEqual({ '/fr-share/one': true });
  });

  it('answers per requested page, hiding a page the reader cannot read like a missing one', async () => {
    const [open] = await makePages('/fr-mixed', ['open']);
    const hidden = (await createPageViaApi(writer.accessToken, '/fr-mixed/hidden', 'x', 4))._id;
    const missing = new Types.ObjectId().toString();
    const feed = await createFeed('/fr-mixed');

    const res = await markRead(feed, [hidden, open, missing, 'nope']);
    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([
      { pageId: hidden, marked: false },
      { pageId: open, marked: true },
      { pageId: missing, marked: false },
      { pageId: 'nope', marked: false },
    ]);
    expect(await crowi.model('PageRead').countDocuments({ user: reader.user._id })).toBe(1);
    expect((await markRead(feed, [])).status).toBe(400);
  });

  it('marks everything read with the revisions seen, and undoes it', async () => {
    const ids = await makePages('/fr-all', ['a', 'b', 'c']);
    const feed = await createFeed('/fr-all');
    const first = await api('post', `/feeds/${feed}/read-all`).send({});
    expect(first.status).toBe(200);
    expect(FeedReadAllResponseSchema.safeParse(first.body).success).toBe(true);
    expect(first.body).toMatchObject({ count: 3, truncated: false });
    expect(Object.values(await readState(feed))).toEqual([false, false, false]);

    await touch(ids[0]);
    expect((await readState(feed))['/fr-all/a']).toBe(true);

    const undone = await api('post', `/feeds/${feed}/read-all/undo`).send({ changes: first.body.changes });
    expect(undone.body).toEqual({ restored: 3 });
    expect(Object.values(await readState(feed))).toEqual([true, true, true]);
    expect((await crowi.model('PageRead').find({ user: reader.user._id }).lean()).every((row) => row.lastReadRevisionId === null && row.readAt === null)).toBe(
      true,
    );

    // The body may be left out altogether.
    const second = await request(app).post(`/api/feeds/${feed}/read-all`).set(bearerAuthHeaders(reader.accessToken));
    expect(second.body.count).toBe(3);
  });

  it('continues marking from the cursor a stopped scan returned', async () => {
    await makePages('/fr-next', ['a', 'b', 'c']);
    const feed = await createFeed('/fr-next');
    let batches = 0;
    const stoppingAfterTwo = buildFeedServices(undefined, (pages) => ({
      ...pages,
      findFeedPageRevisions: async (input) => {
        if (batches++ > 0) throw new FeedPageQueryTimeoutError('slow');
        return pages.findFeedPageRevisions({ ...input, limit: 2 });
      },
    }));
    const first = await stoppingAfterTwo.markFeedAllRead({ actorId, hasRolesReadScope: false, feedId: feed, request: {}, now: new Date() });
    if (first.kind !== 'ok') throw new Error(first.kind);
    expect(first.response).toMatchObject({ count: 2, truncated: true, nextCursor: expect.any(String) });

    const second = await api('post', `/feeds/${feed}/read-all`).send({ cursor: first.response.nextCursor });
    expect(second.body).toMatchObject({ count: 1, truncated: false });
    expect(Object.values(await readState(feed))).toEqual([false, false, false]);
  });

  it('restores an earlier state exactly and refuses a half-null change', async () => {
    const [one] = await makePages('/fr-undo', ['one']);
    const feed = await createFeed('/fr-undo');
    await markRead(feed, [one]);
    const earlier = await crowi.model('PageRead').findOne({ user: reader.user._id, page: one }).lean();
    await touch(one);
    const all = await api('post', `/feeds/${feed}/read-all`).send({});
    expect(all.body.changes[0]).toMatchObject({ previousRevisionId: String(earlier?.lastReadRevisionId), previousReadAt: earlier?.readAt?.toISOString() });

    await api('post', `/feeds/${feed}/read-all/undo`).send({ changes: all.body.changes });
    const restored = await crowi.model('PageRead').findOne({ user: reader.user._id, page: one }).lean();
    expect([String(restored?.lastReadRevisionId), restored?.readAt?.getTime()]).toEqual([String(earlier?.lastReadRevisionId), earlier?.readAt?.getTime()]);

    const half = await api('post', `/feeds/${feed}/read-all/undo`).send({ changes: [{ pageId: one, previousRevisionId: null, previousReadAt: new Date() }] });
    expect([half.status, half.body.error.code]).toEqual([400, 'VALIDATION_ERROR']);
  });

  it('refuses a broken definition and an unusable keyword search', async () => {
    const broken = await createFeed('/fr-broken', { schemaVersion: 1, match: [], sort });
    const res = await api('post', `/feeds/${broken}/read-all`).send({});
    expect([res.status, res.body.error.code]).toEqual([400, 'VALIDATION_ERROR']);
    expect((await api('post', `/feeds/${new Types.ObjectId()}/read-all`).send({})).status).toBe(404);

    const keyword = await createFeed('/fr-keyword', { schemaVersion: 1, match: [{ field: 'text', query: 'x' }], sort });
    await withSearchDriver(null, async () => {
      expect((await api('post', `/feeds/${keyword}/read-all`).send({})).status).toBe(503);
      const counts = await api('get', '/feeds/unread-counts');
      expect(counts.status).toBe(200);
      expect(counts.body).toEqual({ counts: [], truncated: true });
    });
  });

  it('pages through the unread items without missing any', async () => {
    const ids = await makePages('/fr-unread', ['a', 'b', 'c', 'd']);
    const feed = await createFeed('/fr-unread');
    await markRead(feed, [ids[1], ids[3]]);

    const seen: string[] = [];
    let cursor = '';
    for (let step = 0; step < 6; step++) {
      const body = await itemsOf(feed, `?unread=true&limit=1${cursor}`);
      seen.push(...pathsOf(body));
      if (!body.nextCursor) break;
      cursor = `&cursor=${body.nextCursor}`;
    }
    expect(seen).toEqual(['/fr-unread/c', '/fr-unread/a']);
    expect(pathsOf(await itemsOf(feed, '?unread=false'))).toHaveLength(4);
  });

  it('answers what it found with a cursor past the deadline, and 503 when a batch times out', async () => {
    const ids = await makePages('/fr-deadline', ['a', 'b']);
    const feed = await createFeed('/fr-deadline');
    await markRead(feed, ids);
    const input = { actorId, hasRolesReadScope: false, credential: webCredential, feedId: feed, query: { limit: 1, unread: true } };

    const stopped = await buildFeedServices().listFeedItems({ ...input, now: new Date(Date.now() - 60_000) });
    expect(stopped).toMatchObject({ kind: 'ok', response: { items: [], nextCursor: expect.any(String) } });

    const timingOut = buildFeedServices(undefined, (pages) => ({
      ...pages,
      findFeedPage: async () => {
        throw new FeedPageQueryTimeoutError('slow');
      },
    }));
    expect(await timingOut.listFeedItems({ ...input, now: new Date() })).toEqual({ kind: 'unavailable' });
  });

  it('reports read state on items, not on a preview', async () => {
    await makePages('/fr-item', ['one']);
    const feed = await createFeed('/fr-item');
    const body = await itemsOf(feed);
    expect(FeedItemsResponseSchema.safeParse(body).success).toBe(true);
    expect(body.items[0].read).toEqual({ unread: true, lastReadRevisionId: null, readAt: null });

    const preview = await api('post', '/feeds/preview').send({ definition: definitionOf('/fr-item') });
    expect(preview.body.items[0]).not.toHaveProperty('read');
  });

  it('counts unread pages per feed, leaving out a broken one, and drops all past the budget', async () => {
    const ids = await makePages('/fr-count', ['a', 'b', 'c']);
    const feed = await createFeed('/fr-count');
    await createFeed('/fr-count-broken', { schemaVersion: 1, match: [], sort });
    await markRead(feed, [ids[0]]);

    const res = await api('get', '/feeds/unread-counts');
    expect(res.status).toBe(200);
    expect(FeedUnreadCountsResponseSchema.safeParse(res.body).success).toBe(true);
    expect(res.body).toEqual({
      counts: [{ feedId: feed, count: 2, truncated: false, latest: expect.objectContaining({ path: '/fr-count/c' }) }],
      truncated: true,
    });

    const late = await buildFeedServices().countUnreadForVisibleFeeds({ actorId, hasRolesReadScope: false, now: new Date(Date.now() - 60_000) });
    expect(late).toEqual({ counts: [], truncated: true });
  });

  it('leaves a page the reader cannot read out of counts and unread items', async () => {
    await makePages('/fr-private', ['open']);
    await createPageViaApi(writer.accessToken, '/fr-private/mine', 'x', 4);
    const feed = await createFeed('/fr-private');

    expect(pathsOf(await itemsOf(feed, '?unread=true'))).toEqual(['/fr-private/open']);
    expect((await api('get', '/feeds/unread-counts')).body.counts).toEqual([
      { feedId: feed, count: 1, truncated: false, latest: expect.objectContaining({ path: '/fr-private/open' }) },
    ]);
  });

  it('needs reading scopes only', async () => {
    const [one] = await makePages('/fr-scope', ['one']);
    const feed = await createFeed('/fr-scope');
    const tokenFor = (scopes: string[]) =>
      bearerAuthHeaders(createJwtUtil(crowi).signOauthAccessToken({ user: reader.user, scopes: scopes as never, clientId: 'crowi-cli' }));
    const post = (scopes: string[]) =>
      request(app)
        .post(`/api/feeds/${feed}/read`)
        .set(tokenFor(scopes))
        .send({ page_ids: [one] });

    for (const scopes of [
      ['feeds:read', 'pages:read'],
      ['feeds:write', 'pages:read'],
      ['feeds:read', 'pages:write'],
    ]) {
      expect((await post(scopes)).status).toBe(200);
    }
    const writeOnly = await post(['feeds:write']);
    expect([writeOnly.status, writeOnly.body.error.details]).toEqual([403, { requiredScope: 'pages:read' }]);
    expect((await post(['profile:read'])).status).toBe(403);

    const others = await Promise.all([
      request(app)
        .get('/api/feeds/unread-counts')
        .set(tokenFor(['feeds:write'])),
      request(app)
        .post(`/api/feeds/${feed}/read-all`)
        .set(tokenFor(['feeds:write']))
        .send({}),
      request(app)
        .post(`/api/feeds/${feed}/read-all/undo`)
        .set(tokenFor(['feeds:write']))
        .send({ changes: [{ pageId: one, previousRevisionId: null, previousReadAt: null }] }),
    ]);
    expect(others.map((res) => [res.status, res.body.error.details])).toEqual(Array(3).fill([403, { requiredScope: 'pages:read' }]));
  });

  it('never touches the public seen-by record', async () => {
    const [one] = await makePages('/fr-seen', ['one']);
    const feed = await createFeed('/fr-seen');
    const seen = () => crowi.model('Seen').countDocuments({ page: one });
    const before = await seen();

    await markRead(feed, [one]);
    await api('post', '/pages/unread').send({ page_id: one });
    await api('post', `/feeds/${feed}/read-all`).send({});
    await api('post', '/pages/read').send({ page_id: one });
    await api('get', `/feeds/${feed}/items`);

    expect(await seen()).toBe(before);
    const page = await api('get', `/pages?page_id=${one}`);
    expect(page.body.page.seenUsersCount ?? 0).toBe(before);
  });
});
