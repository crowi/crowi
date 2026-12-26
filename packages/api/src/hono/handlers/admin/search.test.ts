import request from 'supertest';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';

describe('Routes /api/admin/search (Hono)', () => {
  let adminToken: string;
  let userToken: string;

  beforeAll(async () => {
    const admin = await createTestUser({
      name: 'Search Admin',
      username: 'searchAdmin',
      email: 'search-admin@example.com',
      admin: true,
    });
    adminToken = admin.accessToken;

    const normal = await createTestUser({
      name: 'Search Normal',
      username: 'searchNormal',
      email: 'search-normal@example.com',
      admin: false,
    });
    userToken = normal.accessToken;
  });

  describe('GET /api/admin/search', () => {
    it('returns 401 without auth', async () => {
      const res = await request(app).get('/api/admin/search');
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns 403 for a non-admin user', async () => {
      const res = await request(app).get('/api/admin/search').set(authHeaders(userToken));
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ADMIN_REQUIRED');
    });

    it('returns 200 with the active driver and the registered driver list for an admin', async () => {
      const res = await request(app).get('/api/admin/search').set(authHeaders(adminToken));

      expect(res.status).toBe(200);
      // The exact list depends on which plugins the test boot loaded.
      // Assert structural shape rather than specific names so the test
      // stays stable as the implicit-default plugin set evolves.
      expect(Array.isArray(res.body.drivers)).toBe(true);
      for (const driver of res.body.drivers) {
        expect(typeof driver.driverName).toBe('string');
        expect(typeof driver.pluginName).toBe('string');
        expect(typeof driver.isActive).toBe('boolean');
        expect(typeof driver.supportsRebuild).toBe('boolean');
      }

      // Exactly one (or zero) driver may be marked active.
      const activeCount = res.body.drivers.filter((d: { isActive: boolean }) => d.isActive).length;
      expect(activeCount).toBeLessThanOrEqual(1);

      // When `active` is non-null, it must reference one of the entries
      // and that entry's isActive flag must be true. Aligns the two
      // shapes so the UI can rely on either source of truth.
      if (res.body.active !== null) {
        expect(typeof res.body.active.driverName).toBe('string');
        expect(typeof res.body.active.pluginName).toBe('string');
        expect(typeof res.body.active.supportsRebuild).toBe('boolean');
        const matching = res.body.drivers.find((d: { driverName: string }) => d.driverName === res.body.active.driverName);
        expect(matching).toBeDefined();
        expect(matching.isActive).toBe(true);
        expect(matching.supportsRebuild).toBe(res.body.active.supportsRebuild);
      }
    });

    it.each([
      ['an available driver', { capabilities: async () => ({ timeSort: true, indexLagMs: 10_000 }) }, { available: true, indexLagMs: 10_000 }],
      [
        'an old index',
        { capabilities: async () => ({ timeSort: false, timeSortUnavailableReason: 'rebuild-required' as const }) },
        { available: false, unavailableCode: 'rebuild-required' },
      ],
      ['a driver without time sort', {}, { available: false, unavailableCode: 'unsupported' }],
      [
        'an unreachable engine',
        {
          capabilities: async () => {
            throw new Error('down');
          },
        },
        { available: false, unavailableCode: 'unreachable' },
      ],
    ])('reports keyword feeds for %s as the active driver', async (_label, extra, keywordFeeds) => {
      const driver = { supportsAuthorizationFilter: true, ...extra };
      const original = crowi.pluginRegistries;
      const entry = { driverName: 'fake', plugin: 'fake-plugin' };
      crowi.pluginRegistries = {
        ...original,
        active: { ...original?.active, search: driver },
        search: { list: () => [entry], get: () => driver },
      } as never;
      try {
        const res = await request(app).get('/api/admin/search').set(authHeaders(adminToken));
        expect(res.status).toBe(200);
        expect(res.body.active.keywordFeeds).toEqual(keywordFeeds);
      } finally {
        crowi.pluginRegistries = original;
      }
    });
  });
});
