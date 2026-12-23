import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { recordSearch, SEARCH_RECORDING_ENABLED_KEY, SEARCH_RECORDING_RETENTION_DAYS_KEY } from 'src/service/search-miss-recording';
import request from 'supertest';

const DAY_MS = 86_400_000;
const BASE = '/api/admin/search-misses';

describe('/api/admin/search-misses', () => {
  let adminToken: string;
  let userToken: string;
  let snapshot: ConfigRow[];

  const get = (path: string, token: string | null = adminToken) => {
    const req = request(app).get(path);
    return token ? req.set(authHeaders(token)) : req;
  };
  const put = (body: object, token: string | null = adminToken) => {
    const req = request(app).put(BASE);
    return (token ? req.set(authHeaders(token)) : req).send(body);
  };
  const del = (token: string | null = adminToken) => {
    const req = request(app).delete(`${BASE}/queries`);
    return token ? req.set(authHeaders(token)) : req;
  };

  const insertRow = (normalized: string, resultCount: number, ageDays: number) => {
    const createdAt = new Date(Date.now() - ageDays * DAY_MS);
    return crowi.model('SearchQueryRecord').insertOne({
      query: normalized,
      normalized,
      resultCount,
      source: 'web',
      createdAt,
      expiresAt: new Date(createdAt.getTime() + 90 * DAY_MS),
    });
  };
  const expiryDays = async (query: string) => {
    const row = await crowi.model('SearchQueryRecord').findOne({ query }).lean();
    if (!row) throw new Error(`no row for ${query}`);
    return (row.expiresAt.getTime() - row.createdAt.getTime()) / DAY_MS;
  };

  beforeAll(async () => {
    snapshot = await snapshotCrowiConfig(crowi);
    adminToken = (await createTestUser({ name: 'Miss Admin', username: 'missAdmin', email: 'miss-admin@example.com', admin: true })).accessToken;
    userToken = (await createTestUser({ name: 'Miss Normal', username: 'missNormal', email: 'miss-normal@example.com' })).accessToken;
  });

  afterEach(async () => {
    await crowi.model('SearchQueryRecord').deleteMany({});
    const service = crowi.getConfigService();
    await service.saveConfigValue('crowi', SEARCH_RECORDING_ENABLED_KEY, false);
    await service.saveConfigValue('crowi', SEARCH_RECORDING_RETENTION_DAYS_KEY, 90);
  });

  afterAll(async () => {
    await restoreCrowiConfig(crowi, snapshot);
  });

  it('refuses a missing token and a non-admin on every route', async () => {
    const calls = [
      (token: string | null) => get(BASE, token),
      (token: string | null) => put({ enabled: true }, token),
      (token: string | null) => get(`${BASE}/queries`, token),
      (token: string | null) => del(token),
    ];
    for (const call of calls) {
      expect((await call(null)).status).toBe(401);
      const forbidden = await call(userToken);
      expect(forbidden.status).toBe(403);
      expect(forbidden.body.error.code).toBe('ADMIN_REQUIRED');
    }
  });

  it('reads the defaults and updates only the given fields', async () => {
    await insertRow('a', 0, 1);
    expect((await get(BASE)).body).toEqual({ enabled: false, retentionDays: 90, storedCount: 1 });

    const enabled = await put({ enabled: true });
    expect(enabled.status).toBe(200);
    expect(enabled.body).toEqual({ enabled: true, retentionDays: 90, storedCount: 1 });

    const days = await put({ retentionDays: 30 });
    expect(days.body).toEqual({ enabled: true, retentionDays: 30, storedCount: 1 });
  });

  it('rejects an invalid value with 400 and writes nothing', async () => {
    for (const body of [{ retentionDays: 0 }, { retentionDays: 3651 }, { retentionDays: 1.5 }, { enabled: 'yes' }]) {
      const res = await put(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect((await get(BASE)).body).toMatchObject({ enabled: false, retentionDays: 90 });
  });

  it('drops old rows from the count and list on a shorter period, and keeps them on a longer one', async () => {
    await insertRow('old', 0, 40);
    await insertRow('new', 0, 1);

    const lowered = await put({ retentionDays: 30 });
    expect(lowered.body.storedCount).toBe(1);
    expect((await get(`${BASE}/queries`)).body.data.map((g: { query: string }) => g.query)).toEqual(['new']);
    expect(await expiryDays('new')).toBe(30);

    // `old` is past its new expiry, so the TTL monitor may remove it at any time; only `new` is asserted from here.
    const raised = await put({ retentionDays: 365 });
    expect(raised.status).toBe(200);
    expect(await expiryDays('new')).toBe(365);
  });

  it('answers 500 when moving the expiries fails, keeps the setting, and a repeated save fixes the rows', async () => {
    await insertRow('a', 0, 1);
    const spy = jest.spyOn(crowi.model('SearchQueryRecord'), 'updateMany').mockImplementationOnce(() => {
      throw new Error('boom: secret query text');
    });

    const failed = await put({ retentionDays: 30 });
    spy.mockRestore();
    expect(failed.status).toBe(500);
    expect(failed.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
    expect((await get(BASE)).body.retentionDays).toBe(30);
    expect(await expiryDays('a')).toBe(90);

    expect((await put({ retentionDays: 30 })).status).toBe(200);
    expect(await expiryDays('a')).toBe(30);
  });

  it('stops new records when turned off, keeps the old ones, and deletes them all', async () => {
    await put({ enabled: true });
    await recordSearch(crowi, { query: 'kept', resultCount: 0, source: 'web', preview: false, page: 1 });
    await put({ enabled: false });
    await recordSearch(crowi, { query: 'ignored', resultCount: 0, source: 'web', preview: false, page: 1 });
    expect((await get(BASE)).body.storedCount).toBe(1);

    const res = await del();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deleted: 1 });
    expect((await del()).body).toEqual({ deleted: 0 });
  });

  it('lists zero-result queries by default, newest first, with the same totals as the full list', async () => {
    await insertRow('recovered', 0, 3);
    await insertRow('recovered', 5, 2);
    await insertRow('missing', 0, 4);
    await insertRow('missing', 0, 1);
    await insertRow('gone', 0, 2);

    const zero = await get(`${BASE}/queries`);
    expect(zero.status).toBe(200);
    expect(zero.body.meta).toEqual({ groups: 2, truncated: false });
    expect(zero.body.data.map((g: { query: string; count: number }) => [g.query, g.count])).toEqual([
      ['missing', 2],
      ['gone', 1],
    ]);

    const all = await get(`${BASE}/queries?zeroOnly=false`);
    expect(all.body.data.map((g: { query: string }) => g.query)).toEqual(['missing', 'gone', 'recovered']);
    expect(all.body.data[0]).toEqual(zero.body.data[0]);
    expect(new Date(all.body.data[0].lastAt).toISOString()).toBe(all.body.data[0].lastAt);

    const limited = await get(`${BASE}/queries?limit=1`);
    expect(limited.body.meta).toEqual({ groups: 1, truncated: true });
    expect((await get(`${BASE}/queries?limit=201`)).status).toBe(400);
  });
});
