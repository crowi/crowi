import { FeedResponseSchema } from '@crowi/api-contract';
import { FEED_WORKSPACE_NOTICE } from 'src/service/feed';
import { collectionOf, joinRole, makeRole } from 'src/test/authorization-fixtures';
import { asModelAuthority } from 'src/test/feed-services';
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

describe('every route of a restricted feed', () => {
  type Seeded = Awaited<ReturnType<typeof createTestUser>>;
  let owner: Seeded;
  let direct: Seeded;
  let member: Seeded;
  let outsider: Seeded;
  let admin: Seeded;
  let roleName: string;
  let pageId: string;

  beforeAll(async () => {
    const make = (username: string, isAdmin = false) => createTestUser({ name: username, username, email: `${username}@example.com`, admin: isAdmin });
    owner = await make('flowAudOwner');
    direct = await make('flowAudDirect');
    member = await make('flowAudMember');
    outsider = await make('flowAudOutsider');
    admin = await make('flowAudAdmin', true);
    const role = await makeRole(crowi, 'flow-audience');
    roleName = (await collectionOf('roles').findOne({ _id: role }))?.displayName as string;
    await joinRole(crowi, role, owner.user._id);
    await joinRole(crowi, role, member.user._id);
    pageId = (await createPageViaApi(owner.accessToken, '/feed-flow/restricted', 'body'))._id;
  });

  const call = (who: Seeded, method: 'get' | 'post' | 'patch', path: string, body?: object) =>
    request(app)[method](`/api${path}`).set(authHeaders(who.accessToken)).send(body);

  /** The statuses of every route that reads the feed or the caller's own state of it, and whether it is listed and counted. */
  const reach = async (who: Seeded, id: string) => {
    const responses = [
      await call(who, 'get', `/feeds/${id}`),
      await call(who, 'get', `/feeds/${id}/items`),
      await call(who, 'post', `/feeds/${id}/read`, { page_ids: [pageId] }),
      await call(who, 'post', `/feeds/${id}/read-all`, {}),
      await call(who, 'post', `/feeds/${id}/read-all/undo`, { changes: [{ pageId, previousRevisionId: null, previousReadAt: null }] }),
      await call(who, 'get', `/feeds/${id}/notify`),
      await call(who, 'patch', `/feeds/${id}/notify/crowi`, { enabled: true }),
    ];
    const listed = (await call(who, 'get', '/feeds')).body.feeds.some((feed: { id: string }) => feed.id === id);
    const counted = (await call(who, 'get', '/feeds/unread-counts')).body.counts.some((count: { feedId: string }) => count.feedId === id);
    return { statuses: [...new Set(responses.map((res) => res.status))], listed, counted };
  };
  const VISIBLE = { statuses: [200], listed: true, counted: true };
  const HIDDEN = { statuses: [404], listed: false, counted: false };

  it('serves the people and Roles it is shared with, and nobody else', async () => {
    await asModelAuthority(async () => {
      const created = await call(owner, 'post', '/feeds', {
        name: 'restricted flow',
        definition,
        visibility: 'restricted',
        audience: { users: ['flowAudDirect'], roles: [roleName] },
      });
      expect(created.status).toBe(201);
      const id = created.body.feed.id as string;

      for (const who of [owner, direct, member]) expect(await reach(who, id)).toEqual(VISIBLE);
      for (const who of [outsider, admin]) expect(await reach(who, id)).toEqual(HIDDEN);

      // A restricted feed that names nobody cannot be written through the API.
      await crowi.model('Feed').updateOne({ _id: id }, { $set: { 'sharedWith.userIds': [], 'sharedWith.roleIds': [] } });
      expect(await reach(owner, id)).toEqual(VISIBLE);
      for (const who of [direct, member, outsider, admin]) expect(await reach(who, id)).toEqual(HIDDEN);
    });
  });
});
