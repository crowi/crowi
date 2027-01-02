import request from 'supertest';
import { app } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';

describe('Routes /api/admin/auth/* (Hono)', () => {
  let userToken: string;

  beforeAll(async () => {
    const normal = await createTestUser({ name: 'Auth Normal', username: 'authNormal', email: 'auth-normal@example.com', admin: false });
    userToken = normal.accessToken;
  });

  it.each([
    ['get', '/api/admin/auth/providers'],
    ['patch', '/api/admin/auth/providers/google'],
    ['get', '/api/admin/auth/providers/google/external-roles'],
    ['post', '/api/admin/auth/providers/google/sync-runs'],
    ['post', '/api/admin/auth/providers/google/test-sign-in'],
  ] as const)('%s %s answers 401 without a session and 403 to a member', async (method, path) => {
    expect((await request(app)[method](path)).status).toBe(401);
    const res = await request(app)[method](path).set(authHeaders(userToken));
    expect([res.status, res.body.error.code]).toEqual([403, 'ADMIN_REQUIRED']);
  });
});
