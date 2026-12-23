import { ValidationErrorSchema } from '@crowi/api-contract';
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
    const gated = { ...definition, match: [{ field: 'text', query: 'secret-keyword' }] };
    const unknownKey = { ...definition, match: [{ field: 'depth', max: 3, extra: 'secret-keyword' }] };
    for (const path of ['/feeds', '/feeds/preview']) {
      const body = path === '/feeds' ? { name: 'x', definition: gated } : { definition: gated };
      const res = await post(path, body);
      expect(invalid(res).fieldErrors.definition[0]).toBe('definition.match.0.field: text is not available until keyword feeds are enabled');
      expect(res.text).not.toContain('secret-keyword');

      const strict = await post(path, path === '/feeds' ? { name: 'x', definition: unknownKey } : { definition: unknownKey });
      expect(invalid(strict).fieldErrors.definition[0]).toMatch(/^definition\.match\.0/);
      expect(strict.text).not.toContain('secret-keyword');
    }
  });

  it('names the offending query parameter', async () => {
    for (const path of ['/feeds?limit=0', '/feeds/507f1f77bcf86cd799439011/items?limit=0']) {
      const res = await request(app).get(`/api${path}`).set(authHeaders(token));
      expect(invalid(res).fieldErrors.limit[0]).toMatch(/^limit:/);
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
