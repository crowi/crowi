import { PageReadResponseSchema } from '@crowi/api-contract';
import { Types } from 'mongoose';
import { app, crowi } from 'src/test/setup';
import { authHeaders, bearerAuthHeaders, createPageViaApi, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import request from 'supertest';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('page read state', () => {
  let writer: Awaited<ReturnType<typeof createTestUser>>;
  let reader: Awaited<ReturnType<typeof createTestUser>>;

  beforeAll(async () => {
    writer = await createTestUser({ name: 'Page Writer', username: 'pageReadWriter', email: 'page-read-writer@example.com' });
    reader = await createTestUser({ name: 'Page Reader', username: 'pageReadReader', email: 'page-read-reader@example.com' });
  });

  const post = (url: string, body: object, token = reader.accessToken) => request(app).post(`/api${url}`).set(authHeaders(token)).send(body);
  const makePage = async (path: string) => {
    const { _id } = await createPageViaApi(writer.accessToken, path, 'body');
    await crowi.drainSideEffects();
    return _id;
  };
  const revisionOf = async (pageId: string) => String((await crowi.model('Page').findById(pageId).lean())?.revision);

  it('records the current revision and reports the earlier one, ignoring a screen showing another', async () => {
    const pageId = await makePage('/page-read/current');
    const revisionId = await revisionOf(pageId);

    const stale = await post('/pages/read', { page_id: pageId, revision_id: new Types.ObjectId().toString() });
    expect(stale.body).toEqual({ pageId, marked: false, revisionId, previousRevisionId: null, readAt: null });
    expect(await crowi.model('PageRead').countDocuments({ user: reader.user._id, page: pageId })).toBe(0);

    const first = await post('/pages/read', { page_id: pageId, revision_id: revisionId });
    expect(PageReadResponseSchema.safeParse(first.body).success).toBe(true);
    expect(first.body).toMatchObject({ marked: true, revisionId, previousRevisionId: null });

    const again = await post('/pages/read', { page_id: pageId });
    expect(again.body).toMatchObject({ marked: true, previousRevisionId: revisionId });
    expect(await crowi.model('PageRead').countDocuments({ user: reader.user._id, page: pageId })).toBe(1);
    expect((await post('/pages/read', { page_id: pageId, revision_id: 'nope' })).status).toBe(400);
    expect((await post('/pages/read', { page_id: 'nope' })).status).toBe(400);
  });

  it('answers one 404 for an unreadable and a missing page, and serves what the page screen shows', async () => {
    const hidden = (await createPageViaApi(writer.accessToken, '/page-read/hidden', 'x', 4))._id;
    const missing = new Types.ObjectId().toString();
    const answers = [
      await post('/pages/read', { page_id: hidden }),
      await post('/pages/read', { page_id: missing }),
      await post('/pages/unread', { page_id: hidden }),
      await post('/pages/unread', { page_id: missing }),
    ];
    expect(answers.map((res) => res.status)).toEqual([404, 404, 404, 404]);
    expect(new Set(answers.map((res) => JSON.stringify(res.body))).size).toBe(1);

    for (const status of ['deleted', 'wip', 'deprecated']) {
      const pageId = await makePage(`/page-read/${status}`);
      await crowi.model('Page').collection.updateOne({ _id: new Types.ObjectId(pageId) }, { $set: { status } });
      expect((await post('/pages/read', { page_id: pageId })).status).toBe(200);
    }
  });

  it('makes a page unread, also one older than the baseline, and creates no baseline itself', async () => {
    const pageId = await makePage('/page-read-unread/old');
    await crowi.model('Page').collection.updateOne({ _id: new Types.ObjectId(pageId) }, { $set: { updatedAt: new Date(Date.now() - 30 * DAY_MS) } });

    await post('/pages/read', { page_id: pageId });
    const res = await post('/pages/unread', { page_id: pageId });
    expect(res.body).toEqual({ pageId, previousRevisionId: await revisionOf(pageId) });
    const row = await crowi.model('PageRead').findOne({ user: reader.user._id, page: pageId }).lean();
    expect([row?.lastReadRevisionId, row?.readAt]).toEqual([null, null]);
    expect(await crowi.model('PageReadBaseline').countDocuments({ user: reader.user._id })).toBe(0);

    const feed = await crowi.model('Feed').create({
      ownerId: reader.user._id,
      name: 'old',
      visibility: 'private',
      definition: { schemaVersion: 1, match: [{ field: 'path', op: 'prefix', values: ['/page-read-unread'] }], sort: { by: 'updatedAt', dir: 'desc' } },
    });
    const items = await request(app).get(`/api/feeds/${feed._id}/items?unread=true`).set(authHeaders(reader.accessToken));
    expect(items.body.items.map((item: { path: string; read: { unread: boolean } }) => [item.path, item.read.unread])).toEqual([
      ['/page-read-unread/old', true],
    ]);
  });

  it('answers 401 without a token', async () => {
    const body = { page_id: new Types.ObjectId().toString() };
    const responses = [await request(app).post('/api/pages/read').send(body), await request(app).post('/api/pages/unread').send(body)];
    expect(responses.map((res) => res.status)).toEqual([401, 401]);
  });

  it('needs pages:read only', async () => {
    const pageId = await makePage('/page-read/scopes');
    const send = (scopes: string[]) =>
      request(app)
        .post('/api/pages/read')
        .set(bearerAuthHeaders(createJwtUtil(crowi).signOauthAccessToken({ user: reader.user, scopes: scopes as never, clientId: 'crowi-cli' })))
        .send({ page_id: pageId });

    expect((await send(['pages:read'])).status).toBe(200);
    expect((await send(['pages:write'])).status).toBe(200);
    expect((await send(['feeds:read'])).status).toBe(403);
  });
});
