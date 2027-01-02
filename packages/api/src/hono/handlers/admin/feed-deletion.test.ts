import { collectionOf, joinRole, makeRole } from 'src/test/authorization-fixtures';
import { asModelAuthority } from 'src/test/feed-services';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import request from 'supertest';

const NOT_FOUND = { error: { code: 'NOT_FOUND', message: 'Feed not found' } };
const definition = { schemaVersion: 1, match: [{ field: 'depth', max: 1 }], sort: { by: 'updatedAt', dir: 'desc' } };

describe('Routes /api/admin/feeds (Hono)', () => {
  let admin: Awaited<ReturnType<typeof createTestUser>>;
  let member: Awaited<ReturnType<typeof createTestUser>>;

  beforeAll(async () => {
    admin = await createTestUser({ name: 'Feed Admin', username: 'feedAdmin', email: 'feed-admin@example.com', admin: true });
    member = await createTestUser({ name: 'Feed Member', username: 'feedMember', email: 'feed-member@example.com', admin: false });
    await createTestUser({ name: 'Feed Outsider', username: 'feedOutsider', email: 'feed-outsider@example.com' });
    await crowi.model('Feed').deleteMany({});
  });

  const createFeed = async (visibility: 'private' | 'workspace') => {
    const res = await request(app).post('/api/feeds').set(authHeaders(member.accessToken)).send({ name: visibility, visibility, definition });
    return res.body.feed.id as string;
  };
  const remove = (id: string, token: string) => request(app).delete(`/api/admin/feeds/${id}`).set(authHeaders(token));

  it('lets an admin web session delete a workspace feed once', async () => {
    const id = await createFeed('workspace');
    const res = await remove(id, admin.accessToken);
    expect([res.status, res.body]).toEqual([200, { ok: true }]);
    expect((await request(app).get(`/api/feeds/${id}`).set(authHeaders(member.accessToken))).status).toBe(404);
    expect((await remove(id, admin.accessToken)).body).toEqual(NOT_FOUND);
  });

  it('answers the same 404 for private, unknown and malformed ids', async () => {
    const hidden = await createFeed('private');
    for (const id of [hidden, '507f1f77bcf86cd799439011', 'not-an-id']) {
      const res = await remove(id, admin.accessToken);
      expect([res.status, res.text]).toEqual([404, JSON.stringify(NOT_FOUND)]);
    }
    expect(await crowi.model('Feed').exists({ _id: hidden })).not.toBeNull();
  });

  const restricted = async (token: string, audience: { users: string[]; roles: string[] }) => {
    const res = await request(app).post('/api/feeds').set(authHeaders(token)).send({ name: 'restricted', visibility: 'restricted', audience, definition });
    expect(res.status).toBe(201);
    return res.body.feed.id as string;
  };
  const exists = async (id: string) => (await crowi.model('Feed').exists({ _id: id })) !== null;

  it('deletes a restricted feed only when it is shared with the administrator, and their own workspace feed', async () => {
    const shared = await restricted(member.accessToken, { users: ['feedAdmin'], roles: [] });
    const notShared = await restricted(member.accessToken, { users: ['feedOutsider'], roles: [] });
    const own = await restricted(admin.accessToken, { users: ['feedMember'], roles: [] });
    const ownWorkspace = (await request(app).post('/api/feeds').set(authHeaders(admin.accessToken)).send({ name: 'own', visibility: 'workspace', definition }))
      .body.feed.id as string;

    expect((await remove(shared, admin.accessToken)).status).toBe(200);
    expect((await remove(ownWorkspace, admin.accessToken)).status).toBe(200);
    for (const id of [notShared, own]) {
      expect((await remove(id, admin.accessToken)).body).toEqual(NOT_FOUND);
      expect(await exists(id)).toBe(true);
    }
  });

  it('counts a shared Role of the administrator, but not for a restricted feed of their own', async () => {
    const role = await makeRole(crowi, 'feed-admins');
    const roleName = (await collectionOf('roles').findOne({ _id: role }))?.displayName as string;
    await joinRole(crowi, role, admin.user._id);
    await joinRole(crowi, role, member.user._id);

    await asModelAuthority(async () => {
      const theirs = await restricted(member.accessToken, { users: [], roles: [roleName] });
      const own = await restricted(admin.accessToken, { users: [], roles: [roleName] });
      expect((await remove(theirs, admin.accessToken)).status).toBe(200);
      expect((await remove(own, admin.accessToken)).body).toEqual(NOT_FOUND);
      expect(await exists(own)).toBe(true);
      expect((await request(app).delete(`/api/feeds/${own}`).set(authHeaders(admin.accessToken))).status).toBe(200);
      expect(await exists(own)).toBe(false);
    });
  });

  it('deletes nothing when the feed stops being shared with the administrator before the delete', async () => {
    const id = await restricted(member.accessToken, { users: ['feedAdmin'], roles: [] });
    const Feed = crowi.model('Feed');
    const findById = Feed.findById.bind(Feed);
    const spy = jest.spyOn(Feed, 'findById').mockImplementationOnce(((feedId: never) => {
      const query = findById(feedId);
      const exec = query.exec.bind(query);
      query.exec = (async () => {
        const row = await exec();
        await Feed.collection.updateOne({ _id: feedId }, { $set: { 'sharedWith.userIds': [] } });
        return row;
      }) as typeof query.exec;
      return query;
    }) as never);
    try {
      expect((await remove(id, admin.accessToken)).body).toEqual(NOT_FOUND);
    } finally {
      spy.mockRestore();
    }
    expect(await exists(id)).toBe(true);
  });

  it('refuses tokens of an admin and non-admin sessions before looking the feed up', async () => {
    const hidden = await createFeed('private');
    const Pat = crowi.model('PersonalAccessToken');
    const { token: pat, tokenHash } = Pat.generateToken();
    await Pat.create({ tokenHash, userId: admin.user._id, name: 'admin pat', scopes: ['feeds:read', 'feeds:write'] });
    const oauth = createJwtUtil(crowi).signOauthAccessToken({ user: admin.user, scopes: ['feeds:write'], clientId: 'crowi-cli' });

    for (const token of [pat, oauth, member.accessToken]) {
      const res = await remove(hidden, token);
      expect([res.status, res.body.error.code]).toEqual([403, 'ADMIN_REQUIRED']);
    }
    expect((await request(app).delete(`/api/admin/feeds/${hidden}`)).status).toBe(401);
  });
});
