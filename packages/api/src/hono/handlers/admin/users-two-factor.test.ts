import mongoose, { Types } from 'mongoose';
import { listSecurityEvents } from 'src/models/security-event';
import type { UserDocument } from 'src/models/user';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { enrollTotpForTest } from 'src/test/mfa-fixtures';
import { sessionFor } from 'src/test/passkey-http';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import request from 'supertest';

const PASSWORD = 'correct horse 1!';

let sequence = 0;

async function newUser(options: { admin?: boolean; password?: boolean; lang?: string; status?: 'suspended' | 'deleted' | 'invited' } = {}) {
  sequence += 1;
  const name = `tfr-${sequence}`;
  const { user } = await createTestUser({ name, username: name, email: `${name}@example.com`, admin: options.admin });
  if (options.password) user.setPassword(PASSWORD);
  if (options.lang) user.lang = options.lang;
  if (options.status) {
    const User = crowi.model('User');
    user.status = { suspended: User.STATUS_SUSPENDED, deleted: User.STATUS_DELETED, invited: User.STATUS_INVITED }[options.status];
  }
  await user.save();
  return user;
}

/** A keys-only factor: the list and the reset read no more of a passkey than that it exists. */
const addPasskey = (userId: Types.ObjectId) =>
  crowi
    .model('User')
    .collection.updateOne({ _id: userId }, { $set: { 'mfa.passkeys': [{ id: 'k', credentialId: `cred-${userId}`, name: 'Secret key name' }] } });

async function enrolledUser(options: Parameters<typeof newUser>[0] = {}) {
  const user = await newUser(options);
  await enrollTotpForTest(crowi, user._id);
  return user;
}

const adminSession = async (admin: UserDocument, amr: string[] = ['pwd'], ageSeconds = 0) =>
  (await sessionFor(admin._id, { amr, authTime: Math.floor(Date.now() / 1000) - ageSeconds })).accessToken;

const reset = (token: string | null, id: unknown, body: object = { reason: 'lost phone' }) => {
  const test = request(app).post(`/api/admin/users/${id}/reset-two-factor`);
  if (token) test.set(authHeaders(token));
  return test.send(body);
};

const rowOf = (userId: Types.ObjectId) => crowi.model('User').collection.findOne({ _id: userId });
const eventsOf = (userId: Types.ObjectId) => listSecurityEvents(crowi, { userId, limit: 10 });

describe('POST /api/admin/users/{id}/reset-two-factor', () => {
  let admin: UserDocument;
  let token: string;
  let send: jest.SpyInstance;
  let configured: jest.SpyInstance;
  let configSnapshot: ConfigRow[];

  // Password sign-in answers 503 until the application is installed.
  beforeAll(async () => {
    configSnapshot = await snapshotCrowiConfig(crowi);
    await crowi.model('Config').deleteMany({ ns: 'crowi' });
    await crowi.model('Config').applicationInstall();
    await crowi.getConfigService().load();
    admin = await newUser({ admin: true });
  });

  beforeEach(async () => {
    token = await adminSession(admin);
    configured = jest.spyOn(crowi.getMailer(), 'isConfigured').mockReturnValue(true);
    send = jest.spyOn(crowi.getMailer(), 'send').mockResolvedValue(undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(() => restoreCrowiConfig(crowi, configSnapshot));

  describe('refusals', () => {
    let target: UserDocument;
    let before: unknown;

    beforeAll(async () => {
      target = await enrolledUser();
      await crowi.model('PersonalAccessToken').create({ tokenHash: `h-${target._id}`, userId: target._id, name: 'p', scopes: ['pages:read'] });
      before = await rowOf(target._id);
    });

    afterEach(async () => {
      expect(await rowOf(target._id)).toEqual(before);
      expect(await crowi.model('PersonalAccessToken').countDocuments({ userId: target._id, revokedAt: null })).toBe(1);
      expect(await eventsOf(target._id)).toEqual([]);
      expect(send).not.toHaveBeenCalled();
    });

    it('401 without a session and 403 for a non-administrator', async () => {
      expect((await reset(null, target._id)).status).toBe(401);
      const res = await reset((await createTestUser({ name: 'tfr-plain', username: 'tfr-plain', email: 'tfr-plain@example.com' })).accessToken, target._id);
      expect([res.status, res.body.error.code]).toEqual([403, 'ADMIN_REQUIRED']);
    });

    it('400 for a malformed request, before asking the administrator to sign in again', async () => {
      const stale = createJwtUtil(crowi).generateTokens(admin).accessToken;
      const cases = [
        reset(stale, 'nope'),
        reset(stale, String(admin._id).toUpperCase()),
        reset(stale, target._id, { reason: '   ' }),
        reset(stale, target._id, { reason: 'x'.repeat(501) }),
        reset(stale, target._id, {}),
        request(app).post(`/api/admin/users/${target._id}/reset-two-factor`).set('Authorization', `Bearer ${stale}`),
      ];
      for (const res of await Promise.all(cases)) expect([res.status, res.body.error.code]).toEqual([400, 'VALIDATION_ERROR']);
    });

    it('409 CANNOT_RESET_SELF for the administrator themself, before the recent sign-in check', async () => {
      const res = await reset(createJwtUtil(crowi).generateTokens(admin).accessToken, admin._id);
      expect([res.status, res.body.error.code]).toEqual([409, 'CANNOT_RESET_SELF']);
    });

    it.each([
      ['a session with no sign-in time', () => createJwtUtil(crowi).generateTokens(admin).accessToken],
      ['a sign-in older than five minutes', () => adminSession(admin, ['pwd'], 6 * 60)],
      ['an external provider sign-in', () => adminSession(admin, ['google'])],
    ])('409 for %s, without reading the target', async (_label, sessionOf) => {
      const session = await sessionOf();
      for (const id of [target._id, new Types.ObjectId()]) {
        const res = await reset(session, id);
        expect([res.status, res.body.error.code]).toEqual([409, 'PASSKEY_RECENT_AUTH_REQUIRED']);
      }
    });

    it('asks an administrator with two-factor for the second factor too', async () => {
      const guarded = await enrolledUser({ admin: true });
      const res = await reset(await adminSession(guarded, ['pwd']), target._id);
      expect([res.status, res.body.error.code]).toEqual([409, 'PASSKEY_RECENT_AUTH_REQUIRED']);
      const missing = await reset(await adminSession(guarded, ['pwd', 'otp']), new Types.ObjectId());
      expect(missing.status).toBe(404);
    });

    it('404 for an unknown or deleted account', async () => {
      const deleted = await enrolledUser({ status: 'deleted' });
      const untouched = await rowOf(deleted._id);
      for (const id of [new Types.ObjectId(), deleted._id]) {
        const res = await reset(token, id);
        expect([res.status, res.body.error.code]).toEqual([404, 'NOT_FOUND']);
      }
      expect(await rowOf(deleted._id)).toEqual(untouched);
    });
  });

  it('ends every credential and factor, keeps the password, identities and admin flag, and records who and why', async () => {
    const target = await enrolledUser({ admin: true, password: true });
    await addPasskey(target._id);
    await crowi.model('UserIdentity').create({ userId: target._id, provider: 'google', providerUserId: `g-${target._id}` });
    const session = await adminSession(target, ['pwd', 'otp']);
    const pat = await request(app)
      .post('/api/me/access-tokens')
      .set(authHeaders(session))
      .send({ name: 'pat', scopes: ['profile:read'] });
    const current = (await crowi.model('User').findById(target._id))!;
    const oauth = createJwtUtil(crowi).signOauthAccessToken({
      user: current,
      scopes: ['profile:read'],
      clientId: 'crowi-cli',
      apiCredentialVersion: current.apiCredentialVersion ?? 0,
    });
    const status = async (bearer: string) => (await request(app).get('/api/me').set(authHeaders(bearer))).status;
    expect([await status(session), await status(pat.body.token), await status(oauth)]).toEqual([200, 200, 200]);

    const res = await reset(token, target._id, { reason: '  lost phone  ' });

    expect([res.status, res.body]).toEqual([200, { removed: true, auditRecorded: true, mail: 'sent', linkedProviders: ['google'] }]);
    expect([await status(session), await status(pat.body.token), await status(oauth)]).toEqual([401, 401, 401]);
    const login = await request(app).post('/api/auth/login').send({ email: target.email, password: PASSWORD });
    expect(login.status).toBe(200);
    expect(login.body.accessToken).toEqual(expect.any(String));
    const after = await crowi.model('User').findById(target._id);
    expect(after?.admin).toBe(true);
    expect(await crowi.model('UserIdentity').countDocuments({ userId: target._id })).toBe(1);
    const recorded = (await eventsOf(target._id)).find((event) => event.kind === 'two_factor.admin_reset');
    expect(recorded).toMatchObject({ reason: 'lost phone' });
    expect(String(recorded?.actorId)).toBe(String(admin._id));
  });

  it('lets one of two concurrent requests remove, with one record and one mail', async () => {
    const target = await enrolledUser();
    const other = await newUser({ admin: true });

    const responses = await Promise.all([reset(token, target._id), reset(await adminSession(other), target._id)]);

    expect(responses.map((res) => res.status)).toEqual([200, 200]);
    expect(responses.map((res) => res.body.removed).sort()).toEqual([false, true]);
    expect((await eventsOf(target._id)).filter((event) => event.kind === 'two_factor.admin_reset')).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(['suspended', undefined] as const)('removes the factors of a %s account and leaves its status', async (state) => {
    const target = await enrolledUser({ status: state });

    expect((await reset(token, target._id)).body).toMatchObject({ removed: true });
    expect((await rowOf(target._id))?.status).toBe(target.status);

    const again = await reset(token, target._id);
    expect([again.status, again.body]).toEqual([200, { removed: false }]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(['invited', undefined] as const)('answers removed: false for a %s account with nothing to remove', async (state) => {
    const target = await newUser({ status: state });
    const before = await rowOf(target._id);

    const res = await reset(token, target._id);

    expect([res.status, res.body]).toEqual([200, { removed: false }]);
    expect(await rowOf(target._id)).toEqual(before);
    expect(send).not.toHaveBeenCalled();
  });

  describe('the notice', () => {
    it("goes once to the owner's address in their language, with the passkey guidance only when a key went", async () => {
      const plain = await enrolledUser({ lang: 'ja' });
      const keyed = await newUser();
      await addPasskey(keyed._id);

      await reset(token, plain._id);
      await reset(token, keyed._id);

      expect(send.mock.calls.map(([options]) => [options.to, options.htmlTemplate, options.lang])).toEqual([
        [plain.email, 'twoFactorRemoved', 'ja'],
        [keyed.email, 'twoFactorRemovedWithPasskeys', 'en'],
      ]);
    });

    it('reports a failed or unconfigured mail without undoing the removal', async () => {
      send.mockRejectedValueOnce(new Error('smtp down'));
      const failed = await enrolledUser();
      expect((await reset(token, failed._id)).body).toMatchObject({ removed: true, mail: 'failed' });

      configured.mockReturnValue(false);
      const unconfigured = await enrolledUser();
      expect((await reset(token, unconfigured._id)).body).toMatchObject({ removed: true, mail: 'failed' });

      expect((await rowOf(failed._id))?.mfa?.totp).toBeUndefined();
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('stops waiting after ten seconds for a mail server that does not answer', async () => {
      send.mockReturnValue(new Promise(() => {}));
      const realSetTimeout = global.setTimeout;
      const delays: number[] = [];
      jest.spyOn(global, 'setTimeout').mockImplementation(((handler: () => void, ms?: number) => {
        if (ms !== 10_000) return realSetTimeout(handler, ms);
        delays.push(ms);
        return realSetTimeout(handler, 0);
      }) as typeof setTimeout);
      const target = await enrolledUser();

      const res = await reset(token, target._id);

      expect(res.body).toMatchObject({ removed: true, mail: 'failed' });
      expect(delays).toEqual([10_000]);
    });
  });

  it('keeps the removal when the record cannot be saved', async () => {
    const target = await enrolledUser();
    jest.spyOn(mongoose.model('SecurityEvent'), 'create').mockRejectedValue(new Error('down') as never);

    const res = await reset(token, target._id);

    expect([res.status, res.body]).toEqual([200, expect.objectContaining({ removed: true, auditRecorded: false })]);
    expect((await rowOf(target._id))?.mfa?.totp).toBeUndefined();
  });
});

describe('GET /api/admin/users twoFactor', () => {
  it('shows each account state with one aggregation and nothing secret', async () => {
    const admin = await newUser({ admin: true });
    const none = await newUser();
    const unsaved = await enrolledUser();
    const saved = await enrolledUser();
    await crowi.model('User').collection.updateOne({ _id: saved._id }, { $set: { 'mfa.totp.backupCodesConfirmedAt': new Date() } });
    const keyed = await newUser();
    await addPasskey(keyed._id);
    const aggregate = jest.spyOn(crowi.model('User'), 'aggregate');

    const res = await request(app)
      .get('/api/admin/users?limit=100')
      .set(authHeaders(createJwtUtil(crowi).generateTokens(admin).accessToken));

    expect(res.status).toBe(200);
    expect(aggregate).toHaveBeenCalledTimes(1);
    aggregate.mockRestore();
    const byId = new Map((res.body.users as Array<{ id: string; twoFactor: unknown }>).map((user) => [user.id, user.twoFactor]));
    expect(byId.get(String(none._id))).toEqual({ enabled: false, passkeyCount: 0, backupCodesSaved: null });
    expect(byId.get(String(unsaved._id))).toEqual({ enabled: true, passkeyCount: 0, backupCodesSaved: false });
    expect(byId.get(String(saved._id))).toEqual({ enabled: true, passkeyCount: 0, backupCodesSaved: true });
    expect(byId.get(String(keyed._id))).toEqual({ enabled: false, passkeyCount: 1, backupCodesSaved: null });
    const body = JSON.stringify(res.body);
    for (const secret of ['secretEncrypted', 'backupCodeHashes', 'credentialId', 'publicKey', 'Secret key name', `cred-${keyed._id}`]) {
      expect(body).not.toContain(secret);
    }
  });
});
