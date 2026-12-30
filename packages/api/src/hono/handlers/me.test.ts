import { Types } from 'mongoose';
import request from 'supertest';

import { app, crowi } from 'src/test/setup';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import type { UserDocument } from 'src/models/user';
import { createJwtUtil } from 'src/util/jwt';
import * as pageResponse from 'src/util/page-response';

import { PROFILE_PICTURE_MAX_BYTES } from './attachment';

/**
 * RFC-0006 Phase 4 Batch 2 — integration tests for the migrated `me`
 * resource (8 endpoints behind `createJwtAuth`).
 *
 * Wire-format parity with the ts-rest era is the explicit AC. We cover
 * the auth boundary (401 without Bearer), the happy path for read /
 * mutate / delete endpoints, and the structured-error envelope for
 * password + profile-update failure paths. Picture upload is exercised
 * with a synthetic in-memory PNG so the multipart parsing + temp-file
 * pipeline runs end-to-end.
 */

// Minimal 1x1 transparent PNG (signature + IHDR + IDAT + IEND), shared by
// every picture-upload test that just needs a valid image payload.
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000005000119cce9be0000000049454e44ae426082',
  'hex',
);

const seedActiveUser = async (info: { name: string; username: string; email: string; password: string }) => {
  const User = crowi.model('User');
  await User.deleteMany({ $or: [{ email: info.email }, { username: info.username }] });
  return new Promise<{ user: UserDocument; accessToken: string }>((resolve, reject) => {
    User.createUserByEmailAndPassword(info.name, info.username, info.email, info.password, 'en', async (err, user) => {
      if (err) return reject(err);
      user.status = User.STATUS_ACTIVE;
      await user.save();
      const accessToken = createJwtUtil(crowi).generateTokens(user).accessToken;
      resolve({ user, accessToken });
    });
  });
};

describe('Routes /api/me (Hono)', () => {
  const Config = () => crowi.model('Config');
  const User = () => crowi.model('User');
  let configSnapshot: ConfigRow[];

  beforeAll(async () => {
    // Snapshot the shared crowi config BEFORE wiping it, so afterAll can
    // restore the namespace to its as-discovered (installed) state instead of
    // leaving it empty for the next file (the cross-file seed-401 flake).
    configSnapshot = await snapshotCrowiConfig(crowi);
    // /auth/login + /auth/register checks rely on `applicationInstall()`
    // having been called, but `/me/*` is auth-only. We still seed the
    // install flag so the test setup mirrors a real deployment.
    await Config().deleteMany({ ns: 'crowi' });
    await Config().applicationInstall();
    await crowi.getConfigService().load();
  });

  afterAll(async () => {
    await restoreCrowiConfig(crowi, configSnapshot);
  });

  describe('GET /me', () => {
    const EMAIL = 'me-get@example.com';
    let accessToken: string;

    beforeAll(async () => {
      const seeded = await seedActiveUser({ name: 'Me Get', username: 'me-get', email: EMAIL, password: 'Password!1' });
      accessToken = seeded.accessToken;
    });
    afterAll(async () => {
      await User().deleteMany({ email: EMAIL });
    });

    it('returns the current user profile when authenticated', async () => {
      const res = await request(app).get('/api/me').set('Authorization', `Bearer ${accessToken}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        username: 'me-get',
        name: 'Me Get',
        email: EMAIL,
        hasPassword: true,
        createdAt: expect.any(String),
        // Schema default — existing rows without an explicit theme read back
        // 'system' from the Mongoose default.
        theme: 'system',
        // AC-5: no linked UserIdentity row for this user.
        federated: false,
      });
    });

    it('returns 401 AUTHENTICATION_REQUIRED without a bearer token', async () => {
      const res = await request(app).get('/api/me');
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });
  });

  describe('PUT /me', () => {
    const EMAIL = 'me-put@example.com';
    let accessToken: string;
    let user: UserDocument;

    beforeAll(async () => {
      const seeded = await seedActiveUser({ name: 'Me Put', username: 'me-put', email: EMAIL, password: 'Password!1' });
      user = seeded.user;
      accessToken = seeded.accessToken;
    });
    afterAll(async () => {
      await User().deleteMany({ $or: [{ email: EMAIL }, { email: 'me-put-new@example.com' }] });
    });

    it('updates name + lang and returns the updated profile', async () => {
      const res = await request(app)
        .put('/api/me')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ userForm: { name: 'Me Put (renamed)', email: EMAIL, lang: 'ja' } });
      expect(res.status).toBe(200);
      // AC-5: no linked UserIdentity row for this user.
      expect(res.body).toMatchObject({ name: 'Me Put (renamed)', lang: 'ja', federated: false });

      const reread = await User().findById(user._id);
      expect(reread?.name).toBe('Me Put (renamed)');
    });

    // AC-4: a non-federated user's email-change request is unaffected by the
    // lock — it still goes through the confirm-by-email flow untouched.
    it('AC-4: requests a real email change and returns emailChangePending, leaving User.email unchanged until confirmed', async () => {
      const sendSpy = jest.spyOn(crowi.getMailer(), 'send').mockResolvedValue(undefined);
      try {
        const res = await request(app)
          .put('/api/me')
          .set('Authorization', `Bearer ${accessToken}`)
          .send({ userForm: { name: 'Me Put (renamed)', email: 'me-put-new@example.com', lang: 'en' } });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ emailChangePending: true, federated: false });

        const reread = await User().findById(user._id);
        expect(reread?.email).toBe(EMAIL);
        expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ to: 'me-put-new@example.com', htmlTemplate: 'emailChange' }));
      } finally {
        sendSpy.mockRestore();
      }
    });

    it('returns 400 with errors[] when email collides with another user', async () => {
      const OTHER = 'me-put-collide@example.com';
      const other = await seedActiveUser({ name: 'Other', username: 'me-put-other', email: OTHER, password: 'Password!1' });

      const res = await request(app)
        .put('/api/me')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ userForm: { name: 'Me Put', email: OTHER, lang: 'en' } });

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        status: 'error',
        errors: ['It can not be changed to that mail address'],
      });

      await User().deleteOne({ _id: other.user._id });
    });
  });

  describe('PUT /me — federated identity email lock', () => {
    const EMAIL = 'me-put-federated@example.com';
    const NEW_EMAIL = 'me-put-federated-new@example.com';
    let accessToken: string;
    let user: UserDocument;

    beforeAll(async () => {
      const seeded = await seedActiveUser({ name: 'Me Put Federated', username: 'me-put-federated', email: EMAIL, password: 'Password!1' });
      user = seeded.user;
      accessToken = seeded.accessToken;
      await crowi.model('UserIdentity').create({ userId: user._id, provider: 'google', providerUserId: `sub-${user._id.toString()}` });
    });
    afterAll(async () => {
      await User().deleteMany({ $or: [{ email: EMAIL }, { email: NEW_EMAIL }] });
      await crowi.model('UserIdentity').deleteMany({ userId: user._id });
    });

    it('AC-1: refuses the email change with 400 EMAIL_LOCKED_BY_FEDERATED_IDENTITY, leaving User.email unchanged and sending no confirmation mail', async () => {
      const sendSpy = jest.spyOn(crowi.getMailer(), 'send');
      try {
        const res = await request(app)
          .put('/api/me')
          .set('Authorization', `Bearer ${accessToken}`)
          .send({ userForm: { name: 'Attempted Rename', email: NEW_EMAIL, lang: 'en' } });

        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ status: 'error', code: 'EMAIL_LOCKED_BY_FEDERATED_IDENTITY' });

        const reread = await User().findById(user._id);
        expect(reread?.email).toBe(EMAIL);
        // AC-2: name/lang from the same (rejected) request were not
        // applied either — the whole request is refused, not just email.
        expect(reread?.name).toBe('Me Put Federated');
        expect(reread?.lang).toBe('en');
        expect(sendSpy).not.toHaveBeenCalled();
      } finally {
        sendSpy.mockRestore();
      }
    });

    it('AC-3: a resubmission of the SAME email still saves name/lang and returns 200', async () => {
      const res = await request(app)
        .put('/api/me')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ userForm: { name: 'Renamed OK', email: EMAIL, lang: 'ja' } });

      expect(res.status).toBe(200);
      // AC-5: the response reports the real state even though this PUT
      // carried no email change.
      expect(res.body).toMatchObject({ name: 'Renamed OK', lang: 'ja', federated: true });
      expect(res.body.emailChangePending).toBeUndefined();

      const reread = await User().findById(user._id);
      expect(reread?.name).toBe('Renamed OK');
      expect(reread?.lang).toBe('ja');
      expect(reread?.email).toBe(EMAIL);
    });

    // AC-5 + the performance contract in one place: a same-email PUT pays
    // for the identity lookup that keeps `federated` honest, but pays for it
    // by skipping the duplicate-email pre-check — which the unique index on
    // `email` makes a foregone "no collision" when the address is the
    // caller's own. Net query count is the same as before the lock existed.
    it('AC-5: a same-email PUT reports federated: true and swaps the duplicate pre-check for the identity lookup', async () => {
      const findOneSpy = jest.spyOn(User(), 'findOne');
      const existsSpy = jest.spyOn(crowi.model('UserIdentity'), 'exists');
      try {
        const res = await request(app)
          .put('/api/me')
          .set('Authorization', `Bearer ${accessToken}`)
          .send({ userForm: { name: 'Renamed Again', email: EMAIL, lang: 'en' } });

        expect(res.status).toBe(200);
        expect(res.body.federated).toBe(true);
        // Mongoose's `findById` delegates to `findOne({ _id })`, and both the
        // auth middleware and `populateSecrets()` go through it — so count
        // only the calls that actually carry an `email` predicate.
        const emailLookups = findOneSpy.mock.calls.filter(([filter]) => filter != null && typeof filter === 'object' && 'email' in filter);
        expect(emailLookups).toHaveLength(0);
        expect(existsSpy).toHaveBeenCalledTimes(1);
      } finally {
        findOneSpy.mockRestore();
        existsSpy.mockRestore();
      }
    });

    it('AC-5: GET /me also reports federated: true for this user', async () => {
      const res = await request(app).get('/api/me').set('Authorization', `Bearer ${accessToken}`);
      expect(res.status).toBe(200);
      expect(res.body.federated).toBe(true);
    });
  });

  describe('PATCH /me/theme', () => {
    const EMAIL = 'me-theme@example.com';
    let accessToken: string;
    let user: UserDocument;

    beforeAll(async () => {
      const seeded = await seedActiveUser({ name: 'Me Theme', username: 'me-theme', email: EMAIL, password: 'Password!1' });
      user = seeded.user;
      accessToken = seeded.accessToken;
    });
    afterAll(async () => {
      await User().deleteMany({ email: EMAIL });
    });

    it('persists the theme and echoes it back', async () => {
      const res = await request(app).patch('/api/me/theme').set('Authorization', `Bearer ${accessToken}`).send({ theme: 'dark' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'ok', theme: 'dark' });

      const reread = await User().findById(user._id);
      expect(reread?.theme).toBe('dark');
    });

    it('round-trips the new theme on GET /me', async () => {
      await request(app).patch('/api/me/theme').set('Authorization', `Bearer ${accessToken}`).send({ theme: 'light' });
      const res = await request(app).get('/api/me').set('Authorization', `Bearer ${accessToken}`);
      expect(res.status).toBe(200);
      expect(res.body.theme).toBe('light');
    });

    it('returns 400 on an invalid theme value', async () => {
      const res = await request(app).patch('/api/me/theme').set('Authorization', `Bearer ${accessToken}`).send({ theme: 'sepia' });
      expect(res.status).toBe(400);
    });

    it('returns 401 without a bearer token', async () => {
      const res = await request(app).patch('/api/me/theme').send({ theme: 'dark' });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });
  });

  describe('PUT /me/password session claims', () => {
    const EMAIL = 'me-password-session@example.com';

    afterAll(async () => {
      await User().deleteMany({ email: EMAIL });
    });

    const change = async (accessToken: string, oldPassword: string, newPassword: string) => {
      const res = await request(app)
        .put('/api/me/password')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ oldPassword, newPassword, newPasswordConfirm: newPassword });
      expect([res.status, res.body.message]).toEqual([200, 'Password updated']);
      return createJwtUtil(crowi).verifyToken(res.body.accessToken, 'access') as { amr: string[]; authTime: number };
    };

    it('voids pending challenges, keeps API credentials and carries how the session signed in', async () => {
      const { user } = await seedActiveUser({ name: 'Me Session', username: 'me-session', email: EMAIL, password: 'Password!1' });
      const before = (await User().collection.findOne({ _id: user._id }))!;
      const jwtUtil = createJwtUtil(crowi);

      const claimed = jwtUtil.generateTokens(user, { amr: ['pwd', 'otp'], authTime: 1_700_000_000 }).accessToken;
      expect(await change(claimed, 'Password!1', 'Password!2')).toMatchObject({ amr: ['pwd', 'otp'], authTime: 1_700_000_000 });

      const after = (await User().collection.findOne({ _id: user._id }))!;
      for (const counter of ['authVersion', 'passwordResetGeneration', 'mfaFenceVersion']) {
        expect([counter, after[counter]]).toEqual([counter, (before[counter] ?? 0) + 1]);
      }
      expect(after.apiCredentialVersion).toBe(before.apiCredentialVersion);

      // A session from before the claims existed gets no MFA assurance.
      const current = (await User().findById(user._id)) as UserDocument;
      const unclaimed = await change(jwtUtil.generateTokens(current).accessToken, 'Password!2', 'Password!3');
      expect(unclaimed.amr).toEqual([]);
      expect(unclaimed.authTime).toBeGreaterThan(1_700_000_000);
    });
  });

  describe('PUT /me/password', () => {
    const EMAIL = 'me-password@example.com';
    let accessToken: string;

    beforeAll(async () => {
      const seeded = await seedActiveUser({ name: 'Me Pwd', username: 'me-pwd', email: EMAIL, password: 'Password!1' });
      accessToken = seeded.accessToken;
    });
    afterAll(async () => {
      await User().deleteMany({ email: EMAIL });
    });

    it('updates the password on valid old + new pair', async () => {
      const res = await request(app)
        .put('/api/me/password')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ oldPassword: 'Password!1', newPassword: 'NewPwd!2', newPasswordConfirm: 'NewPwd!2' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: 'ok', message: 'Password updated' });
      // The change revoked every earlier session, this one included, so
      // carry on with the replacement pair the response handed back (the
      // web client does the same via `storeTokens`).
      expect(res.body.accessToken).toBeTruthy();
      accessToken = res.body.accessToken;
    });

    it.each([
      ['the session is revoked', { $inc: { authVersion: 1 } }],
      ['the account is suspended', { $set: { status: 3 } }],
    ])('writes nothing and issues no session when %s after authentication', async (label, interleave) => {
      const email = `me-pwd-race-${label.split(' ')[1]}@example.com`;
      const seeded = await seedActiveUser({ name: 'Me Race', username: `me-pwd-race-${label.split(' ')[1]}`, email, password: 'Password!1' });
      const before = (await User().collection.findOne({ email }))!;
      const original = User().prototype.populateSecrets;
      const spy = jest.spyOn(User().prototype, 'populateSecrets').mockImplementationOnce(async function (this: UserDocument) {
        const loaded = await original.call(this);
        await User().collection.updateOne({ email }, interleave);
        return loaded;
      });
      try {
        const res = await request(app)
          .put('/api/me/password')
          .set('Authorization', `Bearer ${seeded.accessToken}`)
          .send({ oldPassword: 'Password!1', newPassword: 'NewPwd!2', newPasswordConfirm: 'NewPwd!2' });
        expect(res.status).toBe(400);
        expect(res.body.accessToken).toBeUndefined();
        expect((await User().collection.findOne({ email }))!.password).toBe(before.password);
      } finally {
        spy.mockRestore();
        await User().deleteMany({ email });
      }
    });

    it('leaves PAT and OAuth access tokens issued before the change working', async () => {
      const user = await User().findOne({ email: EMAIL });
      const Pat = crowi.model('PersonalAccessToken');
      const { token: pat, tokenHash } = Pat.generateToken();
      await Pat.create({ tokenHash, userId: user._id, name: 'kept', scopes: ['profile:read'], apiCredentialVersion: 1 });
      const oauth = createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user, scopes: ['profile:read'], clientId: 'crowi-cli' });

      const changed = await request(app)
        .put('/api/me/password')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ oldPassword: 'NewPwd!2', newPassword: 'NewPwd!3', newPasswordConfirm: 'NewPwd!3' });
      expect(changed.status).toBe(200);
      accessToken = changed.body.accessToken;
      for (const token of [pat, oauth]) expect((await request(app).get('/api/me').set('Authorization', `Bearer ${token}`)).status).toBe(200);
      expect((await User().findById(user._id))?.apiCredentialVersion).toBe(1);

      // Put the password back for the cases that follow.
      const restored = await request(app)
        .put('/api/me/password')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ oldPassword: 'NewPwd!3', newPassword: 'NewPwd!2', newPasswordConfirm: 'NewPwd!2' });
      accessToken = restored.body.accessToken;
    });

    it('returns 400 status=error when oldPassword is wrong', async () => {
      // Password is already 'NewPwd!2' from the previous spec; use the
      // wrong old to trigger the guard.
      const res = await request(app)
        .put('/api/me/password')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ oldPassword: 'Password!1', newPassword: 'AnotherPwd!3', newPasswordConfirm: 'AnotherPwd!3' });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ status: 'error', errors: ['Wrong current password'] });
    });

    it('revokes sessions minted before the change and returns a fresh pair', async () => {
      const REVOKE_EMAIL = 'me-password-revoke@example.com';
      const seeded = await seedActiveUser({ name: 'Me Pwd Revoke', username: 'me-pwd-revoke', email: REVOKE_EMAIL, password: 'Password!1' });
      const staleToken = seeded.accessToken;

      const res = await request(app)
        .put('/api/me/password')
        .set('Authorization', `Bearer ${staleToken}`)
        .send({ oldPassword: 'Password!1', newPassword: 'NewPwd!2', newPasswordConfirm: 'NewPwd!2' });
      expect(res.status).toBe(200);

      // The whole point of changing a password: a session an attacker
      // already holds must stop working.
      const stale = await request(app).get('/api/me').set('Authorization', `Bearer ${staleToken}`);
      expect(stale.status).toBe(401);

      // ...but the caller's own tab keeps working, on the pair the
      // response just handed back.
      expect(res.body.accessToken).toBeTruthy();
      expect(res.body.refreshToken).toBeTruthy();
      const fresh = await request(app).get('/api/me').set('Authorization', `Bearer ${res.body.accessToken}`);
      expect(fresh.status).toBe(200);

      await User().deleteMany({ email: REVOKE_EMAIL });
    });
  });

  // Personal access token management (`/me/access-tokens`, replacing the
  // legacy `/me/apiToken`) is covered in `access-token.test.ts`.

  describe('GET /me/recently-viewed-pages', () => {
    const EMAIL = 'me-rvp@example.com';
    let accessToken: string;

    beforeAll(async () => {
      const seeded = await seedActiveUser({ name: 'Me Rvp', username: 'me-rvp', email: EMAIL, password: 'Password!1' });
      accessToken = seeded.accessToken;
    });
    afterAll(async () => {
      await User().deleteMany({ email: EMAIL });
    });

    it('returns an empty list when lru has no entries', async () => {
      const res = await request(app).get('/api/me/recently-viewed-pages').set('Authorization', `Bearer ${accessToken}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ pages: [] });
    });

    it('recently viewed pages need profile:read and pages:read', async () => {
      const user = await User().findOne({ email: EMAIL });
      const get = (...scopes: ('profile:read' | 'pages:read' | 'read')[]) => {
        const token = createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user: user as UserDocument, scopes, clientId: 'crowi-cli' });
        return request(app).get('/api/me/recently-viewed-pages').set('Authorization', `Bearer ${token}`);
      };

      for (const refused of [await get('profile:read'), await get('pages:read')]) {
        expect(refused.status).toBe(403);
        expect(refused.body.error.code).toBe('INSUFFICIENT_SCOPE');
      }
      expect((await get('profile:read', 'pages:read')).status).toBe(200);
      expect((await get('read')).status).toBe(200);
    });

    // AC-4/D-2 — the final (ordered, capped-at-5) page set is enriched in
    // ONE batched call, and each page carries its own real likerCount/isLiked.
    it('AC-4: batch-enriches the final recently-viewed set with real likerCount/isLiked, in one call', async () => {
      const authHeader = { Authorization: `Bearer ${accessToken}` };
      const PATH_PREFIX = '/hono-me-rvp-test/';
      const pageA = await request(app)
        .post('/api/pages')
        .set(authHeader)
        .send({ path: `${PATH_PREFIX}a`, body: '# a' });
      const pageB = await request(app)
        .post('/api/pages')
        .set(authHeader)
        .send({ path: `${PATH_PREFIX}b`, body: '# b' });
      expect(pageA.status).toBe(200);
      expect(pageB.status).toBe(200);

      const Like = crowi.model('Like');
      await Like.add(new Types.ObjectId(pageA.body.page._id), new Types.ObjectId(pageA.body.page.creator._id));

      // `crowi.lru` is Redis-backed and may be unwired in this test
      // environment — stub the read directly so the test exercises the
      // handler's enrichment/ordering logic without depending on live Redis.
      const lruGetSpy = jest.spyOn(crowi.lru, 'get').mockResolvedValueOnce([pageA.body.page._id, pageB.body.page._id]);
      const populatePageRelationData = jest.spyOn(pageResponse, 'populatePageRelationData');
      try {
        const res = await request(app).get('/api/me/recently-viewed-pages').set(authHeader);
        expect(res.status).toBe(200);
        expect(populatePageRelationData).toHaveBeenCalledTimes(1);

        const byId = new Map<string, { likerCount: number; isLiked: boolean }>(
          res.body.pages.map((p: { _id: string; likerCount: number; isLiked: boolean }) => [p._id, p]),
        );
        expect(byId.get(pageA.body.page._id)?.likerCount).toBe(1);
        expect(byId.get(pageA.body.page._id)?.isLiked).toBe(true);
        expect(byId.get(pageB.body.page._id)?.likerCount).toBe(0);
      } finally {
        lruGetSpy.mockRestore();
        populatePageRelationData.mockRestore();
        await crowi.model('Page').deleteMany({ path: { $regex: `^${PATH_PREFIX}` } });
      }
    });

    it('AC-SC-6: surfaces the artifact hint (RFC-0020 §1)', async () => {
      const authHeader = { Authorization: `Bearer ${accessToken}` };
      const PATH_PREFIX = '/hono-me-rvp-artifact-test/';
      const Page = crowi.model('Page');
      const created = await request(app)
        .post('/api/pages')
        .set(authHeader)
        .send({ path: `${PATH_PREFIX}a`, body: '<html></html>' });
      expect(created.status).toBe(200);
      await Page.updateOne({ _id: created.body.page._id }, { $set: { contentType: 'artifact' } });

      const lruGetSpy = jest.spyOn(crowi.lru, 'get').mockResolvedValueOnce([created.body.page._id]);
      try {
        const res = await request(app).get('/api/me/recently-viewed-pages').set(authHeader);
        expect(res.status).toBe(200);
        const found = res.body.pages.find((p: { _id: string }) => p._id === created.body.page._id);
        expect(found?.contentType).toBe('artifact');
      } finally {
        lruGetSpy.mockRestore();
        await Page.deleteMany({ path: { $regex: `^${PATH_PREFIX}` } });
      }
    });

    describe('B-4 の失権・LRU・root・最大5・例外空200', () => {
      describe('drops Pages the caller can no longer read, keeps the list order, skips the root and caps at five', () => {
        it('B-4 の失権・LRU・root・最大5・例外空200', async () => {
          const authHeader = { Authorization: `Bearer ${accessToken}` };
          const PATH_PREFIX = '/hono-me-rvp-read/';
          const Page = crowi.model('Page');
          const raw = async (slug: string, fields: Record<string, unknown> = {}) => {
            const _id = new Types.ObjectId();
            await Page.collection.insertOne({ _id, path: `${PATH_PREFIX}${slug}`, status: 'published', grant: 1, redirectTo: null, ...fields });
            return _id.toString();
          };
          const root = new Types.ObjectId();
          await Page.collection.insertOne({ _id: root, path: '/', status: 'published', grant: 1, redirectTo: null });
          const revoked = await raw('revoked', { grant: 4, creator: new Types.ObjectId() });
          const marked = await raw('marked', { accessPolicyTransition: { operationId: new Types.ObjectId(), kind: 'k', fence: 'f', sourceDigestInputs: {} } });
          const readable = [await raw('a'), await raw('b'), await raw('c', { status: 'deleted' }), await raw('d'), await raw('e'), await raw('f')];
          const lru = [readable[0], revoked, root.toString(), readable[1], marked, readable[2], readable[3], readable[4], readable[5]];

          const lruGetSpy = jest.spyOn(crowi.lru, 'get').mockImplementationOnce(async (_key: string, count: number) => lru.slice(0, count));
          try {
            const res = await request(app).get('/api/me/recently-viewed-pages').set(authHeader);
            expect(res.status).toBe(200);
            // The list keeps six ids; of those only the readable non-root ones remain, in order.
            expect(res.body.pages.map((p: { _id: string }) => p._id)).toEqual([readable[0], readable[1], readable[2]]);
          } finally {
            lruGetSpy.mockRestore();
          }

          const cappedSpy = jest.spyOn(crowi.lru, 'get').mockResolvedValueOnce(readable);
          try {
            const res = await request(app).get('/api/me/recently-viewed-pages').set(authHeader);
            expect(res.body.pages.map((p: { _id: string }) => p._id)).toEqual(readable.slice(0, 5));
          } finally {
            cappedSpy.mockRestore();
            await Page.deleteMany({ $or: [{ path: { $regex: `^${PATH_PREFIX}` } }, { _id: root }] });
          }
        });
      });

      describe('answers an empty list when authorizing the list fails', () => {
        it('B-4 の失権・LRU・root・最大5・例外空200', async () => {
          const authHeader = { Authorization: `Bearer ${accessToken}` };
          const readAdapter = await import('src/service/page-authorization-read');
          const Page = crowi.model('Page');
          const _id = new Types.ObjectId();
          await Page.collection.insertOne({ _id, path: '/hono-me-rvp-throw/a', status: 'published', grant: 1, redirectTo: null });
          const lruGetSpy = jest.spyOn(crowi.lru, 'get').mockResolvedValueOnce([_id.toString()]);
          const failing = jest.spyOn(readAdapter, 'authorizePagesRead').mockRejectedValueOnce(new Error('authorization down'));
          try {
            const res = await request(app).get('/api/me/recently-viewed-pages').set(authHeader);
            expect(res.status).toBe(200);
            expect(res.body).toEqual({ pages: [] });
            expect(failing).toHaveBeenCalledTimes(1);
          } finally {
            lruGetSpy.mockRestore();
            failing.mockRestore();
            await Page.deleteMany({ _id });
          }
        });
      });
    });
  });

  describe('POST + DELETE /me/picture', () => {
    const EMAIL = 'me-pic@example.com';
    let accessToken: string;
    let user: UserDocument;

    beforeAll(async () => {
      const seeded = await seedActiveUser({ name: 'Me Pic', username: 'me-pic', email: EMAIL, password: 'Password!1' });
      accessToken = seeded.accessToken;
      user = seeded.user;
    });
    afterAll(async () => {
      await User().deleteMany({ email: EMAIL });
    });

    it('rejects non-image uploads with 400 status=error', async () => {
      const res = await request(app)
        .post('/api/me/picture')
        .set('Authorization', `Bearer ${accessToken}`)
        .attach('file', Buffer.from('not an image'), { filename: 'note.txt', contentType: 'text/plain' });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ status: 'error', errors: expect.arrayContaining([expect.stringContaining('File type error')]) });
    });

    it('uploads a tiny PNG and updates the user image url', async () => {
      const png = TINY_PNG;
      const res = await request(app)
        .post('/api/me/picture')
        .set('Authorization', `Bearer ${accessToken}`)
        .attach('file', png, { filename: 'pixel.png', contentType: 'image/png' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: true, url: expect.any(String) });

      // Must be the STABLE by-key proxy path — never a time-limited
      // signed URL (those expire and 403 once persisted in user.image).
      expect(res.body.url).toMatch(/^\/api\/attachments\/by-key\//);
      expect(res.body.url).not.toContain('X-Amz-Signature');

      const reread = await User().findById(user._id);
      expect(reread?.image).toEqual(res.body.url);
    });

    it('gives a replaced picture a new url that still serves the file', async () => {
      const upload = () =>
        request(app)
          .post('/api/me/picture')
          .set('Authorization', `Bearer ${accessToken}`)
          .attach('file', TINY_PNG, { filename: 'pixel.png', contentType: 'image/png' });
      const first = await upload();
      const second = await upload();
      expect(second.status).toBe(200);
      expect(second.body.url).not.toBe(first.body.url);

      const served = await request(app).get(second.body.url).set('Authorization', `Bearer ${accessToken}`);
      expect(served.status).toBe(200);
      expect(served.headers['content-type']).toContain('image/png');
    });

    it('clears the user image on DELETE /me/picture', async () => {
      const res = await request(app).delete('/api/me/picture').set('Authorization', `Bearer ${accessToken}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: 'ok', message: 'Deleted profile picture' });

      const reread = await User().findById(user._id);
      expect(reread?.image).toBeNull();
    });
  });

  describe('POST /me/picture — undeclared MIME, finite allow-list, size cap', () => {
    const EMAIL = 'me-pic-policy@example.com';
    let accessToken: string;
    const png = TINY_PNG;

    beforeAll(async () => {
      const seeded = await seedActiveUser({ name: 'Me Pic Policy', username: 'me-pic-policy', email: EMAIL, password: 'Password!1' });
      accessToken = seeded.accessToken;
    });
    afterAll(async () => {
      await User().deleteMany({ email: EMAIL });
    });

    it('AC-4: accepts a PNG with no declared Content-Type, resolving the type from the filename', async () => {
      // `application/octet-stream` is what an undeclared multipart part
      // actually carries on the wire (there is no way to send a part with no
      // Content-Type at all). Omitting supertest's `contentType` option
      // instead would make it infer `image/png` from the filename, which
      // simulates a DECLARED PNG and would pass even without this fix.
      const res = await request(app)
        .post('/api/me/picture')
        .set('Authorization', `Bearer ${accessToken}`)
        .attach('file', png, { filename: 'pixel.png', contentType: 'application/octet-stream' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: true, url: expect.any(String) });
    });

    it('AC-5: still rejects a file whose extension is not recognised as an image, even with no declared type', async () => {
      const res = await request(app)
        .post('/api/me/picture')
        .set('Authorization', `Bearer ${accessToken}`)
        .attach('file', Buffer.from('not an image'), { filename: 'note.unknownext', contentType: 'application/octet-stream' });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ status: 'error', errors: expect.arrayContaining([expect.stringContaining('File type error')]) });
    });

    it('AC-6: an explicitly declared image/jpeg upload is unaffected', async () => {
      const res = await request(app)
        .post('/api/me/picture')
        .set('Authorization', `Bearer ${accessToken}`)
        .attach('file', png, { filename: 'pixel.jpg', contentType: 'image/jpeg' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: true, url: expect.any(String) });
    });

    it('AC-13: rejects an image/* type outside the finite profile-picture allow-list (image/tiff)', async () => {
      const res = await request(app)
        .post('/api/me/picture')
        .set('Authorization', `Bearer ${accessToken}`)
        .attach('file', png, { filename: 'pixel.tiff', contentType: 'image/tiff' });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ status: 'error', errors: expect.arrayContaining([expect.stringContaining('File type error')]) });
    });

    it('AC-12: rejects a declared image/png upload larger than PROFILE_PICTURE_MAX_BYTES', async () => {
      const oversized = Buffer.alloc(PROFILE_PICTURE_MAX_BYTES + 1);
      const res = await request(app)
        .post('/api/me/picture')
        .set('Authorization', `Bearer ${accessToken}`)
        .attach('file', oversized, { filename: 'huge.png', contentType: 'image/png' });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ status: 'error', errors: expect.arrayContaining([expect.stringContaining('too large')]) });
    });
  });

  describe('auth boundary', () => {
    it('returns 401 AUTHENTICATION_REQUIRED for PUT /me/password without a bearer token', async () => {
      const res = await request(app).put('/api/me/password').send({ newPassword: 'NewPwd!2', newPasswordConfirm: 'NewPwd!2' });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });
  });

  describe('R-3: a PAT / OAuth token cannot set the password or change the email', () => {
    const EMAIL = 'me-webonly@example.com';
    const TAKEN = 'me-webonly-taken@example.com';
    const NEW = 'me-webonly-new@example.com';
    let user: UserDocument;
    let webToken: string;
    let pat: string;
    const oauth = (scopes: string[]) =>
      createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user: { _id: user._id } as never, scopes: scopes as never, clientId: 'crowi-cli' });
    const rowOf = () => User().findById(user._id).lean<{ password?: string; authVersion?: number; email: string; name: string; lang: string }>();

    beforeAll(async () => {
      const seeded = await seedActiveUser({ name: 'Me WebOnly', username: 'me-webonly', email: EMAIL, password: 'Password!1' });
      user = seeded.user;
      webToken = seeded.accessToken;
      await seedActiveUser({ name: 'Taken', username: 'me-webonly-taken', email: TAKEN, password: 'Password!1' });
      const PersonalAccessToken = crowi.model('PersonalAccessToken');
      const generated = PersonalAccessToken.generateToken();
      await PersonalAccessToken.create({ tokenHash: generated.tokenHash, userId: user._id, name: 'webonly', scopes: ['profile:write'], expiresAt: null });
      pat = generated.token;
    });
    afterAll(async () => {
      await User().deleteMany({ email: { $in: [EMAIL, TAKEN, NEW] } });
      await crowi.model('PersonalAccessToken').deleteMany({ userId: user._id });
    });

    const put = (path: string, token: string, body: unknown) =>
      request(app)
        .put(path)
        .set('Authorization', `Bearer ${token}`)
        .send(body as object);
    const passwordBody = { oldPassword: 'Password!1', newPassword: 'NewPwd!2', newPasswordConfirm: 'NewPwd!2' };

    it('refuses PUT /me/password to every token kind with 403, leaving the password and authVersion unchanged and issuing no pair', async () => {
      const before = await rowOf();
      for (const token of [pat, oauth(['profile:write']), oauth(['write'])]) {
        const res = await put('/api/me/password', token, passwordBody);
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('FORBIDDEN');
        expect(res.body.accessToken).toBeUndefined();
        expect(res.body.refreshToken).toBeUndefined();
      }
      const after = await rowOf();
      expect({ password: after?.password, authVersion: after?.authVersion }).toEqual({ password: before?.password, authVersion: before?.authVersion });
    });

    it('lets a password-less (federated) user set a password from a Web session but not from a token', async () => {
      await User().collection.updateOne({ _id: user._id }, { $unset: { password: '' } });
      const refused = await put('/api/me/password', oauth(['profile:write']), { newPassword: 'NewPwd!2', newPasswordConfirm: 'NewPwd!2' });
      expect(refused.status).toBe(403);
      expect((await rowOf())?.password).toBeUndefined();
      const allowed = await put('/api/me/password', webToken, { newPassword: 'NewPwd!2', newPasswordConfirm: 'NewPwd!2' });
      expect(allowed.status).toBe(200);
      expect(allowed.body.accessToken).toBeTruthy();
      // The change revoked the earlier session; carry on with the pair it handed back.
      webToken = allowed.body.accessToken;
    });

    it('refuses an email change from a token before the allowlist and duplicate checks, sending no mail, while name / lang still update', async () => {
      const sendSpy = jest.spyOn(crowi.getMailer(), 'send').mockResolvedValue(undefined);
      const exists = jest.spyOn(User(), 'findOne');
      try {
        for (const token of [pat, oauth(['profile:write']), oauth(['write'])]) {
          for (const email of [NEW, TAKEN]) {
            const res = await put('/api/me', token, { userForm: { name: 'Hijack', email, lang: 'en' } });
            expect(res.status).toBe(403);
            expect(res.body.error.code).toBe('FORBIDDEN');
          }
        }
        expect(exists.mock.calls.filter(([filter]) => filter && 'email' in (filter as object))).toEqual([]);
        expect(sendSpy).not.toHaveBeenCalled();
        expect((await rowOf())?.name).not.toBe('Hijack');

        const current = (await rowOf())?.email as string;
        const renamed = await put('/api/me', pat, { userForm: { name: 'Token Rename', email: current, lang: 'ja' } });
        expect(renamed.status).toBe(200);
        expect(await rowOf()).toMatchObject({ name: 'Token Rename', lang: 'ja' });

        const web = await put('/api/me', webToken, { userForm: { name: 'Web Rename', email: NEW, lang: 'en' } });
        expect(web.status).toBe(200);
        expect(web.body).toMatchObject({ emailChangePending: true });
        expect(sendSpy).toHaveBeenCalledTimes(1);
      } finally {
        sendSpy.mockRestore();
        exists.mockRestore();
      }
    });
  });
});
