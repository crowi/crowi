import { Types } from 'mongoose';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createPageViaApi, createTestUser } from 'src/test/test-helpers';
import request from 'supertest';

describe('marking feed pages read with revision_ids', () => {
  let writer: Awaited<ReturnType<typeof createTestUser>>;
  let reader: Awaited<ReturnType<typeof createTestUser>>;
  let feedId: string;

  beforeAll(async () => {
    writer = await createTestUser({ name: 'Rev Writer', username: 'feedRevWriter', email: 'feed-rev-writer@example.com' });
    reader = await createTestUser({ name: 'Rev Reader', username: 'feedRevReader', email: 'feed-rev-reader@example.com' });
    const feed = await crowi.model('Feed').create({
      ownerId: reader.user._id,
      name: 'revisions',
      visibility: 'private',
      definition: { schemaVersion: 1, match: [{ field: 'path', op: 'prefix', values: ['/fr-rev'] }], sort: { by: 'updatedAt', dir: 'desc' } },
    });
    feedId = feed._id.toString();
  });

  const api = (method: 'post' | 'put', url: string, token: string) => request(app)[method](`/api${url}`).set(authHeaders(token));
  const makePage = async (name: string, grant?: number) => {
    const page = await createPageViaApi(writer.accessToken, `/fr-rev/${name}`, name, grant);
    const stored = await crowi.model('Page').findById(page._id).lean();
    return { pageId: page._id, revisionId: String(stored?.revision) };
  };
  const readRows = async () =>
    (await crowi.model('PageRead').find({ user: reader.user._id }).lean())
      .map((row) => [String(row.page), String(row.lastReadRevisionId)])
      .sort(([a], [b]) => a.localeCompare(b));
  const markRead = (body: object) => api('post', `/feeds/${feedId}/read`, reader.accessToken).send(body);

  it('writes only pages still at the given revision, and says nothing about unreadable ones', async () => {
    const same = await makePage('same');
    const stale = await makePage('stale');
    const unlisted = await makePage('unlisted');
    const hidden = await makePage('hidden', 4);
    const missing = new Types.ObjectId().toString();
    const edited = await api('put', '/pages', writer.accessToken).send({ page_id: stale.pageId, body: 'newer', revision_id: stale.revisionId });
    expect(edited.status).toBe(200);
    await crowi.drainSideEffects();

    const res = await markRead({
      page_ids: [same.pageId, stale.pageId, unlisted.pageId, hidden.pageId, missing],
      revision_ids: {
        [same.pageId]: same.revisionId,
        [stale.pageId]: stale.revisionId,
        [hidden.pageId]: same.revisionId,
        [missing]: same.revisionId,
      },
    });
    expect(res.status).toBe(200);
    expect(res.body.results).toStrictEqual([
      { pageId: same.pageId, marked: true },
      { pageId: stale.pageId, marked: false, updated: true },
      { pageId: unlisted.pageId, marked: true },
      { pageId: hidden.pageId, marked: false },
      { pageId: missing, marked: false },
    ]);
    const expected = [
      [same.pageId, same.revisionId],
      [unlisted.pageId, unlisted.revisionId],
    ].sort(([a], [b]) => a.localeCompare(b));
    expect(await readRows()).toEqual(expected);

    // Without revision_ids the current revision is written, as before.
    const plain = await markRead({ page_ids: [stale.pageId] });
    expect(plain.body).toStrictEqual({ results: [{ pageId: stale.pageId, marked: true }] });
    expect(await readRows()).toHaveLength(3);

    const unknownKey = await markRead({ page_ids: [same.pageId], revision_ids: { [missing]: same.revisionId } });
    expect([unknownKey.status, unknownKey.body.error.code]).toEqual([400, 'VALIDATION_ERROR']);
  });
});
