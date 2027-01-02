import { ValidationErrorSchema } from '@crowi/api-contract';
import { withSearchDriver } from 'src/test/feed-services';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import request from 'supertest';

const sort = { by: 'updatedAt', dir: 'desc' };
const definition = { schemaVersion: 1, match: [{ field: 'depth', max: 3 }], sort };

describe('feed request validation', () => {
  let token: string;

  beforeAll(async () => {
    token = (await createTestUser({ name: 'Feed Validator', username: 'feedValidator', email: 'feed-validator@example.com' })).accessToken;
    await crowi.model('Feed').deleteMany({});
  });

  const post = (path: string, body: object) => request(app).post(`/api${path}`).set(authHeaders(token)).send(body);

  const invalid = (res: request.Response) => {
    expect(res.status).toBe(400);
    expect(ValidationErrorSchema.safeParse(res.body).success).toBe(true);
    expect(res.body.error.message).toBe('Request validation failed');
    return res.body.error.details as { fieldErrors: Record<string, string[]>; formErrors: string[] };
  };

  it('names the offending clause of a definition without repeating the value', async () => {
    const misplaced = { ...definition, exclude: [{ field: 'text', query: 'secret-keyword' }] };
    const unknownKey = { ...definition, match: [{ field: 'depth', max: 3, extra: 'secret-keyword' }] };
    for (const path of ['/feeds', '/feeds/preview']) {
      const body = (given: object) => (path === '/feeds' ? { name: 'x', definition: given } : { definition: given });
      const res = await post(path, body(misplaced));
      expect(invalid(res).fieldErrors.definition[0]).toBe('definition.exclude.0.field: text may appear only in match');
      expect(res.text).not.toContain('secret-keyword');

      const strict = await post(path, body(unknownKey));
      expect(invalid(strict).fieldErrors.definition[0]).toMatch(/^definition\.match\.0/);
      expect(strict.text).not.toContain('secret-keyword');

      const unsupported = await withSearchDriver({ supportsAuthorizationFilter: true }, () =>
        post(path, body({ ...definition, match: [...definition.match, { field: 'text', query: 'secret-keyword' }] })),
      );
      expect(invalid(unsupported).fieldErrors.definition).toEqual(['definition.match.1.field: The active search driver does not support keyword feeds.']);
      expect(unsupported.body.error.keywordUnavailableCode).toBe('unsupported');
      expect(unsupported.text).not.toContain('secret-keyword');
    }
  });

  it('refuses role conditions under the legacy authority on every write and on evaluation, keeping the other fields usable', async () => {
    const roles = { ...definition, exclude: [{ field: 'author', roles: ['secret-role'] }] };
    const expected = ['definition.exclude.0.roles: Role conditions require page access policies.'];
    const plain = await post('/feeds', { name: 'role-free', definition });
    expect(plain.status).toBe(201);
    const url = `/api/feeds/${plain.body.feed.id}`;

    for (const res of [
      await post('/feeds', { name: 'x', definition: roles }),
      await post('/feeds/preview', { definition: roles }),
      await request(app).patch(url).set(authHeaders(token)).send({ definition: roles }),
    ]) {
      expect(invalid(res).fieldErrors.definition).toEqual(expected);
      expect(res.text).not.toContain('secret-role');
    }

    // A definition saved under the policy model stays readable once the authority is legacy again.
    const roleId = 'c'.repeat(24);
    await crowi.model('Feed').updateOne({ _id: plain.body.feed.id }, { $set: { 'definition.exclude': [{ field: 'author', roles: [roleId] }] } });
    const detail = await request(app).get(url).set(authHeaders(token));
    expect(detail.status).toBe(200);
    expect(detail.body.feed.definition.exclude).toEqual([{ field: 'author', roles: [{ hidden: true }] }]);
    expect(detail.body.feed.degraded).toEqual({ clauses: ['exclude.0.roles'], roleConditionsUnavailable: true });
    expect(detail.text).not.toContain(roleId);

    const items = await request(app).get(`${url}/items`).set(authHeaders(token));
    expect(invalid(items).fieldErrors.definition).toEqual(expected);

    const renamed = await request(app).patch(url).set(authHeaders(token)).send({ description: 'kept' });
    expect(renamed.status).toBe(200);
    expect((await crowi.model('Feed').findById(plain.body.feed.id).lean())?.definition).toHaveProperty('exclude');
  });

  it('refuses a hidden role marker in a request', async () => {
    const hidden = { ...definition, match: [{ field: 'author', roles: [{ hidden: true }] }] };
    expect(invalid(await post('/feeds/preview', { definition: hidden })).fieldErrors.definition[0]).toMatch(/^definition\.match\.0\.roles\.0: /);
  });

  it('names the offending query parameter', async () => {
    for (const path of ['/feeds?limit=0', '/feeds/507f1f77bcf86cd799439011/items?limit=0']) {
      const res = await request(app).get(`/api${path}`).set(authHeaders(token));
      expect(invalid(res).fieldErrors.limit[0]).toMatch(/^limit:/);
    }
  });

  it('refuses an audience that does not fit the visibility, and a restricted feed that names nobody', async () => {
    const audience = { users: ['feedValidator'], roles: [] };
    for (const [extra, message] of [
      [{ visibility: 'workspace', audience }, 'audience: only for a restricted feed'],
      [{ audience }, 'audience: only for a restricted feed'],
      [{ visibility: 'restricted' }, 'audience: needs at least one user or role'],
      [{ visibility: 'restricted', audience: { users: [], roles: [] } }, 'audience: needs at least one user or role'],
    ] as const) {
      expect(invalid(await post('/feeds', { name: 'x', definition, ...extra })).fieldErrors).toEqual({ audience: [message] });
    }
  });

  it('treats an empty PATCH as a no-op and refuses unknown keys', async () => {
    const created = await post('/feeds', { name: 'kept', definition });
    const url = `/api/feeds/${created.body.feed.id}`;

    const noop = await request(app).patch(url).set(authHeaders(token)).send({});
    expect([noop.status, noop.body.feed.name, noop.body.feed.updatedAt]).toEqual([200, 'kept', created.body.feed.updatedAt]);

    const res = await request(app).patch(url).set(authHeaders(token)).send({ x: 1 });
    expect(invalid(res).formErrors.length).toBeGreaterThan(0);
  });
});
