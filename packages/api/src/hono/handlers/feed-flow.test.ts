import { FeedResponseSchema } from '@crowi/api-contract';
import { FEED_WORKSPACE_NOTICE } from 'src/service/feed';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createPageViaApi, createTestUser } from 'src/test/test-helpers';
import request from 'supertest';

const definition = { schemaVersion: 1, match: [{ field: 'path', op: 'prefix', values: ['/feed-flow'] }], sort: { by: 'updatedAt', dir: 'desc' } };

describe('customized feeds end to end over HTTP with personal access tokens', () => {
  let ownerToken: string;
  let readerToken: string;

  const issueToken = async (webToken: string, scopes: string[]): Promise<string> => {
    const res = await request(app).post('/api/me/access-tokens').set(authHeaders(webToken)).send({ name: 'feed flow', scopes });
    expect(res.status).toBe(201);
    return res.body.token;
  };

  beforeAll(async () => {
    const owner = await createTestUser({ name: 'Flow Owner', username: 'feedFlowOwner', email: 'feed-flow-owner@example.com' });
    const reader = await createTestUser({ name: 'Flow Reader', username: 'feedFlowReader', email: 'feed-flow-reader@example.com' });
    await crowi.model('Feed').deleteMany({});
    await createPageViaApi(owner.accessToken, '/feed-flow/public', 'public');
    await createPageViaApi(owner.accessToken, '/feed-flow/private', 'private', 4);
    ownerToken = await issueToken(owner.accessToken, ['pages:read', 'feeds:read', 'feeds:write']);
    readerToken = await issueToken(reader.accessToken, ['pages:read', 'feeds:read']);
  });

  it('creates, previews, shares, reads under each caller access and deletes', async () => {
    const as = (token: string) => authHeaders(token);
    const paths = (res: request.Response) => res.body.items.map((item: { path: string }) => item.path).sort();

    const created = await request(app).post('/api/feeds').set(as(ownerToken)).send({ name: 'flow', definition });
    expect(created.status).toBe(201);
    expect(created.body.notice).toBeUndefined();
    const id = created.body.feed.id;
    const items = (token: string) => request(app).get(`/api/feeds/${id}/items`).set(as(token));

    const previewed = await request(app).post('/api/feeds/preview').set(as(ownerToken)).send({ definition });
    expect(paths(previewed)).toEqual(['/feed-flow/private', '/feed-flow/public']);
    expect((await items(readerToken)).status).toBe(404);

    const shared = await request(app).patch(`/api/feeds/${id}`).set(as(ownerToken)).send({ visibility: 'workspace' });
    expect(FeedResponseSchema.safeParse(shared.body).success).toBe(true);
    expect(shared.body.notice).toBe(FEED_WORKSPACE_NOTICE);

    expect(paths(await items(ownerToken))).toEqual(['/feed-flow/private', '/feed-flow/public']);
    expect(paths(await items(readerToken))).toEqual(['/feed-flow/public']);

    expect((await request(app).delete(`/api/feeds/${id}`).set(as(ownerToken))).status).toBe(200);
    for (const res of [await items(ownerToken), await items(readerToken), await request(app).get(`/api/feeds/${id}`).set(as(ownerToken))]) {
      expect(res.status).toBe(404);
    }
  });
});
