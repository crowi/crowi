import { SecuritySettingsSchema, UpdateSecuritySettingsRequestSchema } from '@crowi/api-contract';
import request from 'supertest';
import { clearPasswordSignInSettings, setPasswordSignInScope } from 'src/test/password-sign-in';
import { app, crowi } from 'src/test/setup';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { enrollTotpForTest } from 'src/test/mfa-fixtures';
import { saveTwoFactorRequirement } from 'src/service/two-factor-requirement';
import { BAD_ORIGINS, withOrigin } from 'src/test/two-factor-http';
import { resetKeyProvider } from 'src/util/crypto';
import { isHtmlSanitizationEnabled } from 'src/util/admin-config';
import { createJwtUtil } from 'src/util/jwt';

/**
 * Reset the registration-related security:* keys back to defaults between
 * tests so each case starts from a known state. We can't simply rely on
 * `applicationInstall` because the test setup boots the app once; instead we
 * directly poke the config service / collection.
 */
const resetSecurityConfig = async () => {
  const configService = crowi.getConfigService();
  await configService.saveConfig('crowi', {
    'security:registrationMode': 'Open',
    'security:registrationWhiteList': [],
  });
  await configService.saveConfigValue('crowi', 'security:linkCardEnabled', true);
  // The HTML policy key is normally absent; deleting it keeps every case starting from "never saved".
  await crowi.model('Config').deleteMany({ ns: 'crowi', key: 'security:htmlSanitizationEnabled' }).exec();
  await configService.load();
};

describe('Routes /api/admin/security (Hono)', () => {
  let adminToken: string;
  let userToken: string;
  let configSnapshot: ConfigRow[];

  beforeAll(async () => {
    // These tests mutate the shared `security:*` registration config via
    // saveConfig. Snapshot the namespace up front so afterAll restores the
    // exact as-discovered (installed) state — a concurrent worker reading
    // registration/security config while this file has it mutated must not see
    // a transient value leak across files.
    configSnapshot = await snapshotCrowiConfig(crowi);

    const admin = await createTestUser({
      name: 'Security Admin',
      username: 'securityAdmin',
      email: 'security-admin@example.com',
      admin: true,
    });
    adminToken = admin.accessToken;

    const normal = await createTestUser({
      name: 'Security Normal',
      username: 'securityNormal',
      email: 'security-normal@example.com',
      admin: false,
    });
    userToken = normal.accessToken;
  });

  afterAll(async () => {
    await restoreCrowiConfig(crowi, configSnapshot);
  });

  beforeEach(async () => {
    await resetSecurityConfig();
  });

  describe('GET /api/admin/security', () => {
    it('returns 401 without auth', async () => {
      const res = await request(app).get('/api/admin/security');
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns 403 for a non-admin user', async () => {
      const res = await request(app).get('/api/admin/security').set(authHeaders(userToken));
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ADMIN_REQUIRED');
    });

    it('returns the current security:* settings for an admin', async () => {
      const res = await request(app).get('/api/admin/security').set(authHeaders(adminToken));

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        registrationMode: 'Open',
        registrationWhiteList: [],
        linkCardEnabled: true,
        htmlSanitizationEnabled: true,
        trustedProxyCidrs: [],
        registrationMethods: 'all',
      });
    });

    it('reflects values previously written via configService', async () => {
      await crowi.getConfigService().saveConfig('crowi', {
        'security:registrationMode': 'Resricted',
        'security:registrationWhiteList': ['allowed@example.com', 'team@example.org'],
      });

      const res = await request(app).get('/api/admin/security').set(authHeaders(adminToken));

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        registrationMode: 'Resricted',
        registrationWhiteList: ['allowed@example.com', 'team@example.org'],
        linkCardEnabled: true,
        htmlSanitizationEnabled: true,
        trustedProxyCidrs: [],
        registrationMethods: 'all',
      });
    });

    describe('linkCardEnabled default (spec §6.2: missing / non-boolean -> true)', () => {
      it('reads true when the security:linkCardEnabled row is entirely missing', async () => {
        await crowi.model('Config').deleteMany({ ns: 'crowi', key: 'security:linkCardEnabled' }).exec();
        await crowi.getConfigService().load();

        const res = await request(app).get('/api/admin/security').set(authHeaders(adminToken));
        expect(res.status).toBe(200);
        expect(res.body.linkCardEnabled).toBe(true);
      });

      it('reads true when the stored value is a hand-edited non-boolean', async () => {
        await crowi
          .model('Config')
          .updateOne({ ns: 'crowi', key: 'security:linkCardEnabled' }, { $set: { value: '"on"' } }, { upsert: true })
          .exec();
        await crowi.getConfigService().load();

        const res = await request(app).get('/api/admin/security').set(authHeaders(adminToken));
        expect(res.status).toBe(200);
        expect(res.body.linkCardEnabled).toBe(true);
      });

      it('reflects an explicit false written via configService', async () => {
        await crowi.getConfigService().saveConfigValue('crowi', 'security:linkCardEnabled', false);

        const res = await request(app).get('/api/admin/security').set(authHeaders(adminToken));
        expect(res.status).toBe(200);
        expect(res.body.linkCardEnabled).toBe(false);
      });
    });
  });

  describe('PUT /api/admin/security', () => {
    const validBody = {
      registrationMode: 'Closed' as const,
      registrationWhiteList: ['user@example.com'],
      linkCardEnabled: true,
    };

    it('returns 401 without auth', async () => {
      const res = await request(app).put('/api/admin/security').send(validBody);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns 403 for a non-admin user', async () => {
      const res = await request(app).put('/api/admin/security').set(authHeaders(userToken)).send(validBody);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ADMIN_REQUIRED');
    });

    it('returns 400 when registrationMode is outside the enum', async () => {
      const res = await request(app)
        .put('/api/admin/security')
        .set(authHeaders(adminToken))
        .send({
          ...validBody,
          registrationMode: 'Restricted', // correct spelling - intentionally rejected
        });
      expect(res.status).toBe(400);
    });

    it('returns 400 when registrationWhiteList is not an array', async () => {
      const res = await request(app)
        .put('/api/admin/security')
        .set(authHeaders(adminToken))
        .send({
          ...validBody,
          registrationWhiteList: 'allowed@example.com',
        });
      expect(res.status).toBe(400);
    });

    it('accepts a body without linkCardEnabled and keeps the stored value', async () => {
      await crowi.getConfigService().saveConfigValue('crowi', 'security:linkCardEnabled', false);
      const { linkCardEnabled: _omit, ...bodyWithoutLinkCard } = validBody;
      const res = await request(app).put('/api/admin/security').set(authHeaders(adminToken)).send(bodyWithoutLinkCard);
      expect(res.status).toBe(200);
      expect(res.body.linkCardEnabled).toBe(false);
      expect(res.body.registrationMode).toBe('Closed');
    });

    it('returns 400 when linkCardEnabled is not a boolean', async () => {
      const res = await request(app)
        .put('/api/admin/security')
        .set(authHeaders(adminToken))
        .send({ ...validBody, linkCardEnabled: 'true' });
      expect(res.status).toBe(400);
    });

    it('persists the registration security:* keys and returns the updated settings', async () => {
      const res = await request(app)
        .put('/api/admin/security')
        .set(authHeaders(adminToken))
        .send({
          registrationMode: 'Resricted',
          registrationWhiteList: ['user@example.com'],
          linkCardEnabled: false,
        });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        registrationMode: 'Resricted',
        registrationWhiteList: ['user@example.com'],
        linkCardEnabled: false,
        htmlSanitizationEnabled: true,
        trustedProxyCidrs: [],
        registrationMethods: 'all',
      });

      // Round-trip via GET to verify the in-memory cache and the persisted
      // values are in sync.
      const getRes = await request(app).get('/api/admin/security').set(authHeaders(adminToken));
      expect(getRes.status).toBe(200);
      expect(getRes.body.registrationMode).toBe('Resricted');
      expect(getRes.body.registrationWhiteList).toEqual(['user@example.com']);
      expect(getRes.body.linkCardEnabled).toBe(false);
    });

    it('trims whitespace and drops empty entries from registrationWhiteList', async () => {
      const res = await request(app)
        .put('/api/admin/security')
        .set(authHeaders(adminToken))
        .send({
          registrationMode: 'Resricted',
          registrationWhiteList: ['  user@example.com  ', '', '   ', 'team@example.org'],
          linkCardEnabled: true,
        });

      expect(res.status).toBe(200);
      expect(res.body.registrationWhiteList).toEqual(['user@example.com', 'team@example.org']);
    });

    it('does not touch unrelated keys in the crowi namespace', async () => {
      // Seed an unrelated config value first.
      await crowi.getConfigService().saveConfig('crowi', {
        'app:title': 'Custom Crowi Title',
      });

      const res = await request(app).put('/api/admin/security').set(authHeaders(adminToken)).send(validBody);
      expect(res.status).toBe(200);

      const cfg = crowi.getConfig();
      expect(cfg.crowi['app:title']).toBe('Custom Crowi Title');
      expect(cfg.crowi['security:registrationMode']).toBe('Closed');
    });

    /**
     * feature-config-write-durability AC-4/AC-6 — `linkCardEnabled`
     * writes via its own `saveConfigValue` call BEFORE the
     * registration-settings batch write, so a Mongo failure on
     * linkCardEnabled 500s the whole PUT and leaves both linkCardEnabled
     * and registration fields unpersisted (batch never runs). This order
     * ensures failed linkCardEnabled prevents the batch from running (AC-6
     * regression). Injected at the model layer (`Config.updateByParams`),
     * not by mocking `ConfigService` itself — a `ConfigService.prototype`
     * mock would pass even without this feature's `models/config.ts` fix,
     * since the handler's own try/catch alone already turns any rejection
     * into a 500.
     */
    describe('linkCardEnabled write failure propagation', () => {
      afterEach(() => {
        jest.restoreAllMocks();
      });

      it('a rejected Mongo write for linkCardEnabled 500s the response and persists NEITHER linkCardEnabled NOR the registration fields', async () => {
        const Config = crowi.model('Config');
        const originalUpdateByParams = Config.updateByParams.bind(Config);
        const updateByParamsSpy = jest.spyOn(Config, 'updateByParams').mockImplementation(async (ns: string, key: string, value: string) => {
          if (key === 'security:linkCardEnabled') {
            throw new Error('mongo write failed');
          }
          return originalUpdateByParams(ns, key, value);
        });

        const res = await request(app)
          .put('/api/admin/security')
          .set(authHeaders(adminToken))
          .send({
            registrationMode: 'Closed',
            registrationWhiteList: ['nope@example.com'],
            linkCardEnabled: false,
          });

        expect(res.status).toBe(500);
        // Only the linkCardEnabled write was even attempted — the
        // registration-settings batch write never started.
        expect(updateByParamsSpy).toHaveBeenCalledTimes(1);
        expect(updateByParamsSpy).toHaveBeenCalledWith('crowi', 'security:linkCardEnabled', false);

        // Nothing from this failed PUT was persisted — GET still shows
        // the pre-PUT (reset) defaults.
        const getRes = await request(app).get('/api/admin/security').set(authHeaders(adminToken));
        expect(getRes.status).toBe(200);
        expect(getRes.body).toEqual({
          registrationMode: 'Open',
          registrationWhiteList: [],
          linkCardEnabled: true,
          htmlSanitizationEnabled: true,
          trustedProxyCidrs: [],
          registrationMethods: 'all',
        });
      });
    });

    describe('html-policy-write-contract', () => {
      const KEY = 'security:htmlSanitizationEnabled';
      const rowFor = (key: string) => crowi.model('Config').findOne({ ns: 'crowi', key }).lean().exec();
      const put = (body: unknown) =>
        request(app)
          .put('/api/admin/security')
          .set(authHeaders(adminToken))
          .send(body as object);

      afterEach(() => {
        jest.restoreAllMocks();
      });

      it('rejects unauthenticated, non-admin, PAT and OAuth callers without touching the Config row', async () => {
        const jwtUtil = createJwtUtil(crowi);
        const { user } = await createTestUser({ name: 'Sec OAuth Admin', username: 'secOauthAdmin', email: 'sec-oauth-admin@example.com', admin: true });
        const oauthToken = jwtUtil.signOauthAccessToken({ apiCredentialVersion: 1, user, scopes: ['read'], clientId: 'crowi-cli' });
        const body = { htmlSanitizationEnabled: false };

        expect((await request(app).put('/api/admin/security').send(body)).status).toBe(401);
        expect((await request(app).put('/api/admin/security').set(authHeaders(userToken)).send(body)).status).toBe(403);
        expect((await request(app).put('/api/admin/security').set('Authorization', `Bearer ${oauthToken}`).send(body)).status).toBe(403);
        expect(await rowFor(KEY)).toBeNull();
      });

      it('saves false explicitly and reads it back from GET and the response', async () => {
        const res = await put({ htmlSanitizationEnabled: false });
        expect(res.status).toBe(200);
        expect(res.body.htmlSanitizationEnabled).toBe(false);
        expect((await rowFor(KEY))?.value).toBe('false');
        const getRes = await request(app).get('/api/admin/security').set(authHeaders(adminToken));
        expect(getRes.body).toEqual(res.body);
      });

      it('each field alone updates only that field and never creates the omitted keys', async () => {
        const res = await put({ registrationMode: 'Closed' });
        expect(res.status).toBe(200);
        expect(await rowFor(KEY)).toBeNull();
        expect(res.body).toMatchObject({ registrationMode: 'Closed', registrationWhiteList: [], linkCardEnabled: true, htmlSanitizationEnabled: true });

        expect((await put({ registrationWhiteList: [' a@example.com ', ''] })).body).toMatchObject({
          registrationMode: 'Closed',
          registrationWhiteList: ['a@example.com'],
        });
        expect((await put({ registrationWhiteList: [] })).body.registrationWhiteList).toEqual([]);

        const linkCard = await put({ linkCardEnabled: false });
        expect(linkCard.body).toMatchObject({ registrationMode: 'Closed', linkCardEnabled: false, htmlSanitizationEnabled: true });
        expect(await rowFor(KEY)).toBeNull();
      });

      it('an empty object is a 200 no-op that neither saves nor notifies', async () => {
        const configService = crowi.getConfigService();
        const saveConfig = jest.spyOn(configService, 'saveConfig');
        const saveConfigValue = jest.spyOn(configService, 'saveConfigValue');
        const notify = jest.spyOn(configService, 'notifyUpdated');

        const res = await put({});
        expect(res.status).toBe(200);
        expect(res.body).toEqual({
          registrationMode: 'Open',
          registrationWhiteList: [],
          linkCardEnabled: true,
          htmlSanitizationEnabled: true,
          trustedProxyCidrs: [],
          registrationMethods: 'all',
        });
        expect(saveConfig).not.toHaveBeenCalled();
        expect(saveConfigValue).not.toHaveBeenCalled();
        expect(notify).not.toHaveBeenCalled();
      });

      it('a toggle-only PUT does not roll back a registration change made by another admin', async () => {
        await crowi.getConfigService().saveConfig('crowi', { 'security:registrationMode': 'Closed' });
        const res = await put({ htmlSanitizationEnabled: false });
        expect(res.status).toBe(200);
        expect(res.body.registrationMode).toBe('Closed');
      });

      it('skips the registration batch when no registration field is present', async () => {
        const saveConfig = jest.spyOn(crowi.getConfigService(), 'saveConfig');
        expect((await put({ linkCardEnabled: false, htmlSanitizationEnabled: false })).status).toBe(200);
        expect(saveConfig).not.toHaveBeenCalled();
      });

      it('writes only the present registration keys in the batch', async () => {
        const saveConfig = jest.spyOn(crowi.getConfigService(), 'saveConfig');
        expect((await put({ registrationMode: 'Resricted' })).status).toBe(200);
        expect(saveConfig).toHaveBeenCalledWith('crowi', { 'security:registrationMode': 'Resricted' });
      });

      it('a failed linkCardEnabled save leaves the new key untouched', async () => {
        const Config = crowi.model('Config');
        const original = Config.updateByParams.bind(Config);
        jest.spyOn(Config, 'updateByParams').mockImplementation(async (ns: string, key: string, value: string) => {
          if (key === 'security:linkCardEnabled') throw new Error('mongo write failed');
          return original(ns, key, value);
        });
        const res = await put({ linkCardEnabled: false, htmlSanitizationEnabled: false });
        expect(res.status).toBe(500);
        expect(await rowFor(KEY)).toBeNull();
      });

      it('a failed registration save leaves the new key untouched and keeps the earlier link-card save', async () => {
        jest.spyOn(crowi.getConfigService(), 'saveConfig').mockRejectedValue(new Error('batch failed'));
        const res = await put({ linkCardEnabled: false, registrationMode: 'Closed', htmlSanitizationEnabled: false });
        expect(res.status).toBe(500);
        expect(await rowFor(KEY)).toBeNull();
        jest.restoreAllMocks();
        const getRes = await request(app).get('/api/admin/security').set(authHeaders(adminToken));
        expect(getRes.body).toMatchObject({ registrationMode: 'Open', linkCardEnabled: false, htmlSanitizationEnabled: true });
      });

      it('a failed write of the new key is a 500 that keeps the previous value', async () => {
        await crowi.getConfigService().saveConfigValue('crowi', KEY, true);
        const configService = crowi.getConfigService();
        const original = configService.saveConfigValue.bind(configService);
        jest.spyOn(configService, 'saveConfigValue').mockImplementation(async (ns: string, key: string, value: unknown) => {
          if (key === KEY) throw new Error('mongo write failed');
          return original(ns, key, value);
        });
        const res = await put({ linkCardEnabled: false, htmlSanitizationEnabled: false });
        expect(res.status).toBe(500);
        jest.restoreAllMocks();
        const getRes = await request(app).get('/api/admin/security').set(authHeaders(adminToken));
        expect(getRes.body).toMatchObject({ linkCardEnabled: false, htmlSanitizationEnabled: true });
      });

      it('a notify failure after the database write is a 500 but the new value is stored', async () => {
        jest.spyOn(crowi.getConfigService(), 'notifyUpdated').mockRejectedValueOnce(new Error('notify failed'));
        const res = await put({ htmlSanitizationEnabled: false });
        expect(res.status).toBe(500);
        expect((await rowFor(KEY))?.value).toBe('false');
        const getRes = await request(app).get('/api/admin/security').set(authHeaders(adminToken));
        expect(getRes.body.htmlSanitizationEnabled).toBe(false);
      });
    });

    describe('trustedProxyCidrs', () => {
      const put = (trustedProxyCidrs: string[]) =>
        request(app).put('/api/admin/security').set(authHeaders(adminToken)).send({ trustedProxyCidrs, registrationMode: 'Closed' });
      const get = () => request(app).get('/api/admin/security').set(authHeaders(adminToken));

      it('stores trimmed addresses and ranges, and clears them with an empty list', async () => {
        const res = await put([' 10.0.0.0/8 ', '', 'fd00::1']);
        expect(res.status).toBe(200);
        expect(res.body.trustedProxyCidrs).toEqual(['10.0.0.0/8', 'fd00::1']);
        expect((await get()).body.trustedProxyCidrs).toEqual(['10.0.0.0/8', 'fd00::1']);
        expect((await put([])).body.trustedProxyCidrs).toEqual([]);
      });

      it('rejects an entry that is not an address or range, saving nothing', async () => {
        const res = await put(['10.0.0.0/8', 'proxy.internal', ' 10.0.0.1/99 ']);
        expect(res.status).toBe(400);
        expect(res.body.error).toMatchObject({
          code: 'VALIDATION_ERROR',
          details: { fieldErrors: { trustedProxyCidrs: ['proxy.internal', '10.0.0.1/99'] }, formErrors: [] },
        });
        expect((await get()).body).toMatchObject({ trustedProxyCidrs: [], registrationMode: 'Open' });
      });
    });

    describe('html-policy-schema-shape', () => {
      const put = (body: unknown) =>
        request(app)
          .put('/api/admin/security')
          .set(authHeaders(adminToken))
          .send(body as object);

      it('GET and PUT 200 bodies carry all six fields with the right types', async () => {
        const shape = {
          registrationMode: expect.any(String),
          registrationWhiteList: expect.any(Array),
          linkCardEnabled: expect.any(Boolean),
          htmlSanitizationEnabled: expect.any(Boolean),
          trustedProxyCidrs: expect.any(Array),
          registrationMethods: 'all',
        };
        const getRes = await request(app).get('/api/admin/security').set(authHeaders(adminToken));
        expect(getRes.body).toEqual(shape);
        expect((await put({})).body).toEqual(shape);
        expect((await put({ registrationMode: 'Open', registrationWhiteList: [], linkCardEnabled: true })).body).toEqual(shape);
        expect(SecuritySettingsSchema.safeParse(getRes.body).success).toBe(true);
        expect(UpdateSecuritySettingsRequestSchema.safeParse({}).success).toBe(true);
      });

      it.each([
        { htmlSanitizationEnabled: null },
        { htmlSanitizationEnabled: 'false' },
        { htmlSanitizationEnabled: 0 },
        { linkCardEnabled: null },
        { registrationWhiteList: [1] },
      ])('rejects the invalid value %j with 400 and saves nothing', async (body) => {
        const res = await put(body);
        expect(res.status).toBe(400);
        const row = await crowi.model('Config').findOne({ ns: 'crowi', key: 'security:htmlSanitizationEnabled' }).lean().exec();
        expect(row).toBeNull();
      });
    });

    describe('html-policy-defaults', () => {
      const KEY = 'security:htmlSanitizationEnabled';
      const readFlag = async () => (await request(app).get('/api/admin/security').set(authHeaders(adminToken))).body.htmlSanitizationEnabled;
      const setRaw = async (value: string) => {
        await crowi.model('Config').updateOne({ ns: 'crowi', key: KEY }, { $set: { value } }, { upsert: true }).exec();
        await crowi.getConfigService().load();
      };

      it('reads true when the row is missing', async () => {
        expect(await readFlag()).toBe(true);
      });

      it.each(['null', '"false"', '0', '"off"'])('reads true for the non-boolean stored value %s', async (raw) => {
        await setRaw(raw);
        expect(await readFlag()).toBe(true);
      });

      it('reads false only for a stored boolean false and true for true', async () => {
        await setRaw('false');
        expect(await readFlag()).toBe(false);
        await setRaw('true');
        expect(await readFlag()).toBe(true);
      });

      it('isHtmlSanitizationEnabled falls back to true when the config cannot be read', () => {
        const broken = {
          getConfig: () => {
            throw new Error('boom');
          },
        } as unknown as typeof crowi;
        expect(isHtmlSanitizationEnabled(broken)).toBe(true);
      });
    });
  });

  describe('two-factor requirement', () => {
    const PATH = '/api/admin/security/two-factor-requirement';
    const PROBE = 'crowi.preauth-check=1';
    const User = () => crowi.model('User');
    let sequence = 0;

    afterEach(async () => {
      await saveTwoFactorRequirement(crowi, false);
    });

    /** An admin with a password; `enrolled` turns two-factor on and `confirmed` says the backup codes were saved. */
    async function newAdmin(options: { enrolled?: boolean; confirmed?: boolean } = {}) {
      sequence += 1;
      const name = `tfr-admin-${sequence}`;
      const { user } = await createTestUser({ name, username: name, email: `${name}@example.com`, admin: true });
      user.setPassword('correct horse 1!');
      await user.save();
      if (options.enrolled) {
        await enrollTotpForTest(crowi, user._id);
        if (options.confirmed) await User().collection.updateOne({ _id: user._id }, { $set: { 'mfa.totp.backupCodesConfirmedAt': new Date() } });
      }
      return user._id;
    }

    const tokenFor = async (userId: unknown, amr?: string[], ageSeconds = 0) => {
      const user = await User().findById(userId);
      const claims = amr ? { amr, authTime: Math.floor(Date.now() / 1000) - ageSeconds } : undefined;
      return createJwtUtil(crowi).generateTokens(user, claims).accessToken;
    };

    const stored = async () => (await crowi.model('Config').findOne({ ns: 'crowi', key: 'security:twoFactorRequired' }).lean().exec())?.value ?? null;

    const read = (token: string) => request(app).get(PATH).set(authHeaders(token));
    const put = (token: string, required: unknown, options: { cookie?: string | null; origin?: string | null } = {}) => {
      const req = withOrigin(request(app).put(PATH), options.origin).set(authHeaders(token));
      if (options.cookie !== null) req.set('Cookie', options.cookie ?? PROBE);
      return req.send({ required });
    };

    it('reports the conditions and the number of accounts that will be asked, and issues the probe cookie', async () => {
      const admin = await newAdmin();
      const before = await read(await tokenFor(admin, ['ext'], 3600));
      expect(before.status).toBe(200);
      expect(before.headers['cache-control']).toBe('no-store');
      expect(before.headers['set-cookie']?.[0]).toContain('crowi.preauth-check=1');
      expect(before.body).toMatchObject({ required: false, conditions: { encryption: true, twoFactor: false, backupCodes: false, recentSignIn: false } });

      // One more account with a password and no two-factor is counted; one without a password and one enrolled are not.
      const counted = before.body.usersToBeAsked;
      await newAdmin();
      await newAdmin({ enrolled: true });
      const external = await newAdmin();
      await User().collection.updateOne({ _id: external }, { $unset: { password: '' } });
      expect((await read(await tokenFor(admin, ['ext'], 3600))).body.usersToBeAsked).toBe(counted + 1);
    });

    it('turns it on only when every condition holds, and saves nothing on a refusal', async () => {
      const notEnrolled = await tokenFor(await newAdmin(), ['pwd']);
      const unconfirmed = await tokenFor(await newAdmin({ enrolled: true }), ['pwd', 'otp']);
      const readyId = await newAdmin({ enrolled: true, confirmed: true });
      const ready = await tokenFor(readyId, ['pwd', 'otp']);
      const stale = await tokenFor(readyId, ['pwd', 'otp'], 3600);

      for (const [token, unmet] of [
        [notEnrolled, ['twoFactor', 'backupCodes']],
        [unconfirmed, ['backupCodes']],
        [stale, ['recentSignIn']],
      ] as const) {
        const res = await put(token, true);
        expect([res.status, res.body.error.code, res.body.error.details.unmet]).toEqual([409, 'TWO_FACTOR_REQUIREMENT_NOT_MET', unmet]);
      }

      const key = process.env.CROWI_ENCRYPTION_KEY;
      delete process.env.CROWI_ENCRYPTION_KEY;
      resetKeyProvider();
      try {
        const res = await put(ready, true);
        expect(res.body.error.details.unmet).toEqual(['encryption']);
      } finally {
        process.env.CROWI_ENCRYPTION_KEY = key;
        resetKeyProvider();
      }

      const noCookie = await put(ready, true, { cookie: null });
      expect([noCookie.status, noCookie.body.error.code]).toEqual([409, 'TWO_FACTOR_COOKIE_BLOCKED']);
      expect(noCookie.headers['set-cookie']?.[0]).toContain('crowi.preauth-check=1');
      for (const origin of BAD_ORIGINS) {
        const res = await put(ready, true, { origin });
        expect([res.status, res.body.error.code]).toEqual([403, 'AUTH_REQUEST_REJECTED']);
      }
      expect(await stored()).not.toBe('true');

      const on = await put(ready, true);
      expect([on.status, on.body.required]).toEqual([200, true]);
      expect(await stored()).toBe('true');
    });

    it('turns it off for an exempt session with no condition met, but not for an unenrolled password session', async () => {
      const admin = await newAdmin();
      const external = await tokenFor(admin, ['ext'], 3600);
      const password = await tokenFor(admin);

      await saveTwoFactorRequirement(crowi, true);
      const refused = await put(password, false);
      expect([refused.status, refused.body.error.code]).toEqual([403, 'TWO_FACTOR_SETUP_REQUIRED']);
      expect(await stored()).toBe('true');

      const key = process.env.CROWI_ENCRYPTION_KEY;
      delete process.env.CROWI_ENCRYPTION_KEY;
      resetKeyProvider();
      try {
        const off = await put(external, false, { cookie: null, origin: null });
        expect([off.status, off.body.required]).toEqual([200, false]);
        expect(off.body.conditions).toEqual({ encryption: false, twoFactor: false, backupCodes: false, recentSignIn: false });
        expect(await stored()).toBe('false');
      } finally {
        process.env.CROWI_ENCRYPTION_KEY = key;
        resetKeyProvider();
      }
    });

    it('is for web administrators only, and PUT /admin/security does not change it', async () => {
      expect((await read(userToken)).body.error.code).toBe('ADMIN_REQUIRED');
      expect((await put(userToken, false)).body.error.code).toBe('ADMIN_REQUIRED');

      const admin = await newAdmin();
      const PersonalAccessToken = crowi.model('PersonalAccessToken');
      const { token, tokenHash } = PersonalAccessToken.generateToken();
      const user = await User().findById(admin);
      await PersonalAccessToken.create({
        tokenHash,
        userId: admin,
        name: 'pat',
        scopes: ['profile:read'],
        apiCredentialVersion: user?.apiCredentialVersion ?? 0,
      });
      expect((await read(token)).body.error.code).toBe('ADMIN_REQUIRED');

      expect((await put(await tokenFor(admin, ['ext']), 'true')).status).toBe(400);
      await request(app)
        .put('/api/admin/security')
        .set(authHeaders(adminToken))
        .send({ required: true, twoFactorRequired: true, 'security:twoFactorRequired': true });
      expect(await stored()).not.toBe('true');
    });
  });
});

describe('PUT /api/admin/security while password sign-in is for administrators only', () => {
  let adminToken: string;
  let configSnapshot: ConfigRow[];
  const put = (body: object) => request(app).put('/api/admin/security').set(authHeaders(adminToken)).send(body);

  beforeAll(async () => {
    configSnapshot = await snapshotCrowiConfig(crowi);
    ({ accessToken: adminToken } = await createTestUser({
      name: 'Security Scope Admin',
      username: 'securityScopeAdmin',
      email: 'security-scope@example.com',
      admin: true,
    }));
  });

  beforeEach(async () => {
    await setPasswordSignInScope('admins-only');
    await crowi.getConfigService().saveConfig('crowi', { 'security:registrationMethods': 'external-only', 'security:linkCardEnabled': true });
  });

  afterAll(async () => {
    await clearPasswordSignInSettings();
    await restoreCrowiConfig(crowi, configSnapshot);
  });

  it('keeps registration limited to external accounts and saves no other field of a refused request', async () => {
    const res = await put({ registrationMethods: 'all', linkCardEnabled: false });
    expect([res.status, res.body.error.code]).toEqual([409, 'PASSWORD_SIGN_IN_ADMINS_ONLY']);
    const current = await request(app).get('/api/admin/security').set(authHeaders(adminToken));
    expect(current.body).toMatchObject({ registrationMethods: 'external-only', linkCardEnabled: true });
  });

  it('still saves a partial update that does not name the registration methods', async () => {
    const res = await put({ linkCardEnabled: false });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ registrationMethods: 'external-only', linkCardEnabled: false });
  });
});
