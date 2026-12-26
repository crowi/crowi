import { FeedItemsResponseSchema, FeedUnreadCountsResponseSchema } from '@crowi/api-contract';
import { Types } from 'mongoose';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createPageViaApi, createTestUser } from 'src/test/test-helpers';
import request from 'supertest';

const definitionOf = (prefix: string) => ({
  schemaVersion: 1,
  match: [{ field: 'path', op: 'prefix', values: [prefix] }],
  sort: { by: 'updatedAt', dir: 'desc' },
});

type Item = { path: string; excerpt?: string };

describe('feed item excerpts and latest pages', () => {
  let token: string;
  let otherToken: string;
  let feedId: string;
  let staleRevisionId: string;

  const revisionIdOf = async (pageId: string): Promise<Types.ObjectId> => {
    const page = await crowi.model('Page').collection.findOne({ _id: new Types.ObjectId(pageId) });
    return (page as unknown as { revision: Types.ObjectId }).revision;
  };
  const createFeed = async (name: string, prefix: string) => {
    const res = await request(app)
      .post('/api/feeds')
      .set(authHeaders(token))
      .send({ name, definition: definitionOf(prefix) });
    return res.body.feed.id as string;
  };

  beforeAll(async () => {
    token = (await createTestUser({ name: 'Summary Reader', username: 'summaryReader', email: 'summary-reader@example.com' })).accessToken;
    otherToken = (await createTestUser({ name: 'Summary Other', username: 'summaryOther', email: 'summary-other@example.com' })).accessToken;
    await crowi.model('Feed').deleteMany({});

    await createPageViaApi(token, '/feed-summary/prose', '# Title\n\nHello [the team](https://example.com/secret) `code`.');
    await createPageViaApi(token, '/feed-summary/daily', '# Daily\n\n## Done\n\n- shipped the thing\n- more');
    const artifact = await createPageViaApi(token, '/feed-summary/artifact', 'html page');
    const stale = await createPageViaApi(token, '/feed-summary/stale', 'no tree');
    await createPageViaApi(otherToken, '/feed-summary/private', 'private words', 4);

    const revisions = crowi.model('Revision').collection;
    const artifactRevision = await revisionIdOf(artifact._id);
    const staleRevision = await revisionIdOf(stale._id);
    staleRevisionId = staleRevision.toHexString();
    await revisions.updateOne({ _id: artifactRevision }, { $set: { contentType: 'artifact' } });
    await revisions.updateOne({ _id: staleRevision }, { $unset: { renderedAst: 1 } });

    feedId = await createFeed('summary', '/feed-summary');
    await createFeed('empty', '/feed-summary-none');
  });

  const listItems = () => request(app).get(`/api/feeds/${feedId}/items`).set(authHeaders(token));

  it('gives Markdown items an excerpt, and none to an HTML page or a revision without a tree', async () => {
    const res = await listItems();
    expect(res.status).toBe(200);
    expect(FeedItemsResponseSchema.safeParse(res.body).success).toBe(true);
    const excerpts = Object.fromEntries((res.body.items as Item[]).map((item) => [item.path, item.excerpt ?? null]));
    expect(excerpts).toEqual({
      '/feed-summary/prose': 'Hello the team .',
      '/feed-summary/daily': 'shipped the thing',
      '/feed-summary/artifact': null,
      '/feed-summary/stale': null,
    });
    expect(res.text).not.toContain('private words');
    expect(res.text).not.toContain('renderedAst');

    const stored = await crowi.model('Revision').collection.findOne({ _id: new Types.ObjectId(staleRevisionId) });
    expect(stored).not.toHaveProperty('renderedAst');
  });

  it('returns the newest readable page of each feed', async () => {
    const res = await request(app).get('/api/feeds/unread-counts').set(authHeaders(token));
    expect(res.status).toBe(200);
    expect(FeedUnreadCountsResponseSchema.safeParse(res.body).success).toBe(true);
    const byId = new Map(res.body.counts.map((entry: { feedId: string; latest: unknown }) => [entry.feedId, entry.latest]));
    expect(byId.get(feedId)).toMatchObject({ path: '/feed-summary/stale', title: 'stale', updatedBy: { username: 'summaryReader' } });
    expect([...byId.values()]).toContain(null);
  });
});
