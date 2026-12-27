import { ALL_CAPABILITIES, AppInfoResponseSchema, CapabilitySchema } from '@crowi/api-contract';
import type { SearchDriver } from '@crowi/plugin-api';
import request from 'supertest';
import { readRequestAuthority, setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import * as readAdapter from 'src/service/page-authorization-read';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';

/** Mirrors `search.test.ts`'s local helper — duplicated, not shared. */
const withMockDriver = async (driver: SearchDriver | null, fn: () => Promise<void>) => {
  if (!crowi.pluginRegistries) {
    throw new Error('pluginRegistries not initialized — Crowi.init() must run first');
  }
  const original = crowi.pluginRegistries.active.search;
  crowi.pluginRegistries.active.search = driver;
  try {
    await fn();
  } finally {
    crowi.pluginRegistries.active.search = original;
  }
};

/**
 * RFC-0006 Phase 3 — integration test for the migrated `app` resource.
 *
 * `GET /api/app/info` is now served by Hono (see
 * `packages/api/src/hono/handlers/app.ts`). The wire format is
 * `{ title: string | null, confidential: string | null, version: string,
 * apiVersion: string, capabilities: Capability[] }` where `title` is `null`
 * when the operator has not customised it (the `'Crowi'` seed value counts
 * as "not customised") and `confidential` is `null` when the
 * confidentiality notice (`app:confidential`) is unset/empty. `version` /
 * `apiVersion` / `capabilities` are the version-skew / feature-detection
 * signal read by the `@crowi/cli` end-user CLI. `capabilities` is validated
 * against the known `Capability` vocabulary (`STATIC_CAPABILITIES` +
 * `DYNAMIC_CAPABILITIES`, `@crowi/api-contract`'s `app-capabilities.ts`) —
 * see the `capabilities enum (Capability vocabulary)` describe block below.
 * `apiVersion` deliberately stays a plain `z.string()` rather than a
 * `z.literal` (see the doc comment on `AppInfoResponseSchema` in
 * `@crowi/api-contract`'s `schemas/app.ts`): the CLI's WARN-ONLY
 * version-skew probe parses this response with
 * `AppInfoResponseSchema.partial().safeParse(...)`, and a literal would make
 * that safeParse reject the whole body — not just the field — the moment a
 * future server advertises a different surface version, defeating the
 * warning it exists to produce.
 */
describe('GET /api/app/info (Hono)', () => {
  let Config: ReturnType<typeof crowi.model<'Config'>>;
  const APP_KEYS = ['app:title', 'app:confidential', 'security:registrationMode', 'security:linkCardEnabled', 'security:htmlSanitizationEnabled'];

  const reloadConfigCache = async () => {
    await crowi.getConfigService().load();
  };

  beforeAll(async () => {
    Config = crowi.model('Config');
  });

  afterEach(async () => {
    await Config.deleteMany({ ns: 'crowi', key: { $in: APP_KEYS } });
    await reloadConfigCache();
  });

  it('responds 200 without authentication (public route)', async () => {
    const res = await request(app).get('/api/app/info');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
  });

  it('returns title=null when the seed default is in place', async () => {
    await Config.updateConfig('crowi', 'app:title', 'Crowi');
    await reloadConfigCache();

    const res = await request(app).get('/api/app/info');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ title: null, confidential: null });
  });

  it('returns title=null when no app:title row exists', async () => {
    const res = await request(app).get('/api/app/info');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ title: null, confidential: null });
  });

  it('returns the configured title when the operator has customised it', async () => {
    await Config.updateConfig('crowi', 'app:title', 'My Wiki');
    await reloadConfigCache();

    const res = await request(app).get('/api/app/info');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ title: 'My Wiki', confidential: null });
  });

  it('returns confidential=null when the notice is empty', async () => {
    await Config.updateConfig('crowi', 'app:confidential', '');
    await reloadConfigCache();

    const res = await request(app).get('/api/app/info');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ title: null, confidential: null });
  });

  it('returns the confidentiality notice when the operator has set it', async () => {
    await Config.updateConfig('crowi', 'app:confidential', 'For employees only');
    await reloadConfigCache();

    const res = await request(app).get('/api/app/info');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ title: null, confidential: 'For employees only' });
  });

  it('reports the server version-skew / feature-detection signal', async () => {
    const res = await request(app).get('/api/app/info');
    expect(res.status).toBe(200);

    // `version` is the running @crowi/api package version (a non-empty
    // string); `apiVersion` is the API surface version.
    expect(typeof res.body.version).toBe('string');
    expect(res.body.version.length).toBeGreaterThan(0);
    expect(res.body.version).toBe(crowi.version);
    expect(res.body.apiVersion).toBe('v2');

    // `capabilities` is a non-empty list that always advertises the
    // statically-compiled subsystems the CLI relies on. `link-card`
    // (feature-renderer-plugin-boundary Phase 3) is default-on, so it is
    // present here too (no `security:linkCardEnabled` row seeded yet).
    expect(Array.isArray(res.body.capabilities)).toBe(true);
    expect(res.body.capabilities).toEqual(expect.arrayContaining(['oauth', 'pages', 'comments', 'bookmarks', 'attachments', 'notifications', 'link-card']));

    // `rendererStylesheets` (feature-renderer-plugin-boundary Phase 1) is
    // always an array. Phase 1's own loaded plugin set never registers one
    // (KaTeX's real `addStylesheet` call lands in Phase 2 — see
    // `registry.test.ts` for a synthetic-plugin isolation test of the
    // commit/drop mechanics), so it is empty here.
    expect(res.body.rendererStylesheets).toEqual([]);

    // The full response parses against the strict (non-partial)
    // AppInfoResponseSchema — every advertised capability is a known
    // Capability vocabulary member.
    expect(() => AppInfoResponseSchema.parse(res.body)).not.toThrow();
  });

  // The public bootstrap
  // slice of the artifact delivery policy (§R 表). The harness never sets
  // CROWI_ARTIFACT_ORIGIN and same-origin delivery isn't enabled, so R-4
  // (nothing configured) applies by default; the other modes are
  // reproduced via a `getArtifactDeliveryEnv` spy, matching
  // `artifact/policy.test.ts`'s own approach.
  describe('artifactDelivery', () => {
    afterEach(async () => {
      await Config.deleteMany({ ns: 'crowi', key: 'artifact:policy' });
      await reloadConfigCache();
      jest.restoreAllMocks();
    });

    it('is { enabled: false, origin: null } by default (R-4: nothing configured)', async () => {
      const res = await request(app).get('/api/app/info');
      expect(res.status).toBe(200);
      expect(res.body.artifactDelivery).toEqual({ enabled: false, origin: null });
    });

    it('is { enabled: true, origin: artifactOrigin } for a Mode A (separate-origin) snapshot', async () => {
      jest.spyOn(crowi, 'getArtifactDeliveryEnv').mockReturnValue({ artifactOrigin: 'https://artifacts.example.net', crowiOrigin: 'https://wiki.example.com' });

      const res = await request(app).get('/api/app/info');
      expect(res.status).toBe(200);
      expect(res.body.artifactDelivery).toEqual({ enabled: true, origin: 'https://artifacts.example.net' });
    });

    it('is { enabled: true, origin: crowiOrigin } for a Mode B (same-origin) snapshot', async () => {
      await crowi.getConfigService().saveConfig('crowi', {
        'artifact:policy': { sameOriginEnabled: true, allowWebFonts: false, maxBytes: 2 * 1024 * 1024 },
      });
      jest.spyOn(crowi, 'getArtifactDeliveryEnv').mockReturnValue({ artifactOrigin: null, crowiOrigin: 'https://wiki.example.com' });

      const res = await request(app).get('/api/app/info');
      expect(res.status).toBe(200);
      expect(res.body.artifactDelivery).toEqual({ enabled: true, origin: 'https://wiki.example.com' });
    });

    it('advertises page-access:propose', async () => {
      const res = await request(app).get('/api/app/info');
      expect(res.status).toBe(200);
      expect(res.body.capabilities).toContain('page-access:propose');
    });

    it('does not change the capabilities value set', async () => {
      const res = await request(app).get('/api/app/info');
      expect(res.status).toBe(200);
      expect(res.body.capabilities).toEqual(expect.arrayContaining(['oauth', 'pages', 'comments', 'bookmarks', 'attachments', 'notifications', 'link-card']));
    });
  });

  // AC: "capabilities フィールドが既知 vocabulary(STATIC_CAPABILITIES + 動的3値)の
  // enum として wire schema 上で検証される。未知の文字列を含む body が...厳密な parse で
  // 失敗することを unit test で示す。"
  describe('capabilities enum (Capability vocabulary)', () => {
    it('parses every STATIC_CAPABILITIES + DYNAMIC_CAPABILITIES value against CapabilitySchema', () => {
      expect(ALL_CAPABILITIES.length).toBeGreaterThan(0);
      for (const capability of ALL_CAPABILITIES) {
        expect(CapabilitySchema.safeParse(capability).success).toBe(true);
      }
    });

    it('rejects an unknown capability tag via CapabilitySchema', () => {
      expect(CapabilitySchema.safeParse('not-a-real-capability').success).toBe(false);
    });

    it('rejects a body with an unknown capability via the strict AppInfoResponseSchema parse', async () => {
      const res = await request(app).get('/api/app/info');
      expect(res.status).toBe(200);

      const bodyWithUnknownCapability = { ...res.body, capabilities: [...res.body.capabilities, 'not-a-real-capability'] };
      expect(AppInfoResponseSchema.safeParse(bodyWithUnknownCapability).success).toBe(false);
    });
  });

  // `canSelfRegister` is the public UX hint that lets the unauthenticated
  // login / register pages hide the registration form up front when the
  // operator has closed self-service registration. It is the single
  // `security:registrationMode !== 'Closed'` decision, so it stays true
  // for both Open and the (typo'd) `Resricted` value and only flips false
  // for `Closed`.
  describe('canSelfRegister', () => {
    it('is true for the Open registration mode', async () => {
      await Config.updateConfig('crowi', 'security:registrationMode', 'Open');
      await reloadConfigCache();

      const res = await request(app).get('/api/app/info');
      expect(res.status).toBe(200);
      expect(res.body.canSelfRegister).toBe(true);
    });

    it('is true for the Restricted registration mode (self-register allowed, pending approval)', async () => {
      // The stored value is the historical `Resricted` typo; the boolean
      // must not depend on that spelling.
      await Config.updateConfig('crowi', 'security:registrationMode', 'Resricted');
      await reloadConfigCache();

      const res = await request(app).get('/api/app/info');
      expect(res.status).toBe(200);
      expect(res.body.canSelfRegister).toBe(true);
    });

    it('is false for the Closed registration mode (invite-only)', async () => {
      await Config.updateConfig('crowi', 'security:registrationMode', 'Closed');
      await reloadConfigCache();

      const res = await request(app).get('/api/app/info');
      expect(res.status).toBe(200);
      expect(res.body.canSelfRegister).toBe(false);
    });
  });

  // `link-card` (feature-renderer-plugin-boundary Phase 3) mirrors
  // `canSelfRegister`'s missing/non-boolean/explicit-value coverage
  // pattern for the `security:linkCardEnabled` toggle.
  describe('search capability', () => {
    it('D-6 の不在/未設定/false/trueで search capability と search handler gate の一致、probe の adapter/query未呼出、他 capability維持', async () => {
      const { accessToken } = await createTestUser({ name: 'App Info Search', username: 'appInfoSearch', email: 'app-info-search@example.com' });
      const resolve = jest.spyOn(readAdapter, 'readSearchViewer');
      const driverWith = (supportsAuthorizationFilter: boolean | undefined) => {
        const driver: SearchDriver = {
          async index() {},
          async remove() {},
          query: jest.fn(async () => ({ total: 0, hits: [] })),
        };
        if (supportsAuthorizationFilter !== undefined) driver.supportsAuthorizationFilter = supportsAuthorizationFilter;
        return driver;
      };
      const cases: Array<[string, SearchDriver | null, boolean]> = [
        ['absent', null, false],
        ['unset', driverWith(undefined), false],
        ['false', driverWith(false), false],
        ['true', driverWith(true), true],
      ];
      try {
        for (const [label, driver, searchable] of cases) {
          await withMockDriver(driver, async () => {
            const info = await request(app).get('/api/app/info');
            expect(info.status).toBe(200);
            // The probe reads the registered driver object only.
            expect(resolve).not.toHaveBeenCalled();
            if (driver) expect(driver.query).not.toHaveBeenCalled();
            expect({ label, search: info.body.capabilities.includes('search') }).toEqual({ label, search: searchable });
            expect(info.body.capabilities).toEqual(
              expect.arrayContaining(['oauth', 'pages', 'comments', 'bookmarks', 'attachments', 'notifications', 'collab', 'link-card']),
            );

            // The search route agrees with the probe.
            const res = await request(app).get('/api/search').set(authHeaders(accessToken)).query({ q: 'probe' });
            expect({ label, status: res.status }).toEqual({ label, status: searchable ? 200 : 503 });
            resolve.mockClear();
          });
        }
      } finally {
        resolve.mockRestore();
      }
    });
  });

  describe('link-card capability', () => {
    it('is present when no security:linkCardEnabled row exists (default-on)', async () => {
      const res = await request(app).get('/api/app/info');
      expect(res.status).toBe(200);
      expect(res.body.capabilities).toContain('link-card');
    });

    it('is present when the stored value is a hand-edited non-boolean (defends to default-on)', async () => {
      await Config.updateOne({ ns: 'crowi', key: 'security:linkCardEnabled' }, { $set: { value: '"on"' } }, { upsert: true }).exec();
      await reloadConfigCache();

      const res = await request(app).get('/api/app/info');
      expect(res.status).toBe(200);
      expect(res.body.capabilities).toContain('link-card');
    });

    it('is present when explicitly true', async () => {
      await crowi.getConfigService().saveConfigValue('crowi', 'security:linkCardEnabled', true);

      const res = await request(app).get('/api/app/info');
      expect(res.status).toBe(200);
      expect(res.body.capabilities).toContain('link-card');
    });

    it('is absent when explicitly false', async () => {
      await crowi.getConfigService().saveConfigValue('crowi', 'security:linkCardEnabled', false);

      const res = await request(app).get('/api/app/info');
      expect(res.status).toBe(200);
      expect(res.body.capabilities).not.toContain('link-card');
    });
  });
  describe('U-4: app-info の authorityMode は両 mode で readRequestAuthority と一致し Page/policy 情報を含まない', () => {
    afterEach(() => setRequestAuthorityForTests(crowi, null));

    it.each(['legacy', 'model'] as const)('%s: reports the authority the server decides with and nothing about any Page or policy', async (mode) => {
      if (mode === 'model') setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const res = await request(app).get('/api/app/info');
      expect(res.status).toBe(200);
      expect(res.body.authorityMode).toBe(mode);
      expect(res.body.authorityMode).toBe(readRequestAuthority(crowi).mode);
      expect(Object.keys(res.body).sort()).toEqual(
        [
          'apiVersion',
          'artifactDelivery',
          'authorityMode',
          'canSelfRegister',
          'registration',
          'capabilities',
          'confidential',
          'htmlSanitizationEnabled',
          'passwordSignIn',
          'rendererStylesheets',
          'title',
          'version',
        ].sort(),
      );
      expect(JSON.stringify(res.body)).not.toMatch(/policy|pageId|bindings|everyone/i);
      expect(() => AppInfoResponseSchema.parse(res.body)).not.toThrow();
    });
  });

  describe('passwordSignIn', () => {
    const KEY = 'auth:passwordSignInScope';
    const setRaw = async (value: string) => {
      await Config.updateOne({ ns: 'crowi', key: KEY }, { $set: { value } }, { upsert: true }).exec();
      await reloadConfigCache();
    };

    afterEach(async () => {
      await Config.deleteMany({ ns: 'crowi', key: KEY });
      await reloadConfigCache();
    });

    it('is all without a row and follows the stored value', async () => {
      expect((await request(app).get('/api/app/info')).body.passwordSignIn).toBe('all');
      await setRaw('"admins-only"');
      expect((await request(app).get('/api/app/info')).body.passwordSignIn).toBe('admins-only');
    });

    it('fails instead of guessing when the stored value cannot be read', async () => {
      await setRaw('"true"');
      expect((await request(app).get('/api/app/info')).status).toBe(500);
    });
  });

  describe('public-html-policy', () => {
    const KEY = 'security:htmlSanitizationEnabled';
    const setRaw = async (value: string) => {
      await Config.updateOne({ ns: 'crowi', key: KEY }, { $set: { value } }, { upsert: true }).exec();
      await reloadConfigCache();
    };

    it('is true without authentication when no row exists, and the response is not cacheable', async () => {
      const res = await request(app).get('/api/app/info');
      expect(res.status).toBe(200);
      expect(res.body.htmlSanitizationEnabled).toBe(true);
      expect(res.headers['cache-control']).toBe('no-store');
    });

    it.each(['null', '"false"', '0'])('is true for the malformed stored value %s', async (raw) => {
      await setRaw(raw);
      const res = await request(app).get('/api/app/info');
      expect(res.body.htmlSanitizationEnabled).toBe(true);
    });

    it('is false only for an explicit stored false', async () => {
      await crowi.getConfigService().saveConfigValue('crowi', KEY, false);
      const res = await request(app).get('/api/app/info');
      expect(res.body.htmlSanitizationEnabled).toBe(false);
      expect(AppInfoResponseSchema.safeParse(res.body).success).toBe(true);
    });

    it('exposes no other security setting', async () => {
      await crowi.getConfigService().saveConfig('crowi', { 'security:registrationWhiteList': ['secret@example.com'] });
      const res = await request(app).get('/api/app/info');
      expect(JSON.stringify(res.body)).not.toContain('secret@example.com');
      expect(res.body).not.toHaveProperty('registrationWhiteList');
    });
  });
});
