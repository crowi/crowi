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
