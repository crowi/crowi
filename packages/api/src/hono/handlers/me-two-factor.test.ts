import type { Server } from 'node:http';
import { createServer } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import type { Types } from 'mongoose';
import { buildHonoApp } from 'src/hono';
import { dispatchToHonoApp } from 'src/hono/path-rewrite';
import { listSecurityEvents } from 'src/models/security-event';
import * as enrollment from 'src/service/mfa-enrollment';
import { saveTwoFactorRequirement } from 'src/service/two-factor-requirement';
import { withFixedDate } from 'src/test/fixed-date';
import { enrollTotpForTest, totpCodeForTest } from 'src/test/mfa-fixtures';
import { app, crowi } from 'src/test/setup';
import { authHeaders, closeServer, cookieAuthHeaders, createTestUser } from 'src/test/test-helpers';
import { BAD_ORIGINS, claimsOf, userRow, withOrigin } from 'src/test/two-factor-http';
import { resetKeyProvider } from 'src/util/crypto';
import { createJwtUtil } from 'src/util/jwt';
import { timeStepOf } from 'src/util/totp';
import request from 'supertest';

const PASSWORD = 'correct horse 1!';

describe('/me/two-factor', () => {
  let sequence = 0;

  // A user per test: the rate limit bucket is per user.
  async function newUser(options: { password?: string | null; enrolled?: boolean } = {}) {
    sequence += 1;
    const name = `mfa-me-${sequence}`;
    const { user, accessToken } = await createTestUser({ name, username: name, email: `${name}@example.com` });
    const password = options.password === undefined ? PASSWORD : options.password;
    if (password === null) await crowi.model('User').collection.updateOne({ _id: user._id }, { $unset: { password: '' } });
    else {
      user.setPassword(password);
      await user.save();
    }
    const enrolled = options.enrolled ? await enrollTotpForTest(crowi, user._id) : undefined;
    return { id: user._id, email: user.email, token: accessToken, ...enrolled! };
  }

  type Method = 'get' | 'post' | 'delete';
  const call = (method: Method, path: string, token: string | null, body?: object, options: { origin?: string | null; server?: Server } = {}) => {
    const test = withOrigin(request(options.server ?? app)[method](`/api/me/two-factor${path}`), options.origin);
    if (token) test.set(authHeaders(token));
    return body ? test.send(body) : test;
  };

  const status = (token: string) => call('get', '', token);
  const PROBE = 'crowi.preauth-check=1';
  const setup = (token: string, password = PASSWORD) => call('post', '/setup', token, { password }).set('Cookie', PROBE);
  const setCookies = (res: request.Response) =>
    ([] as string[]).concat(res.headers['set-cookie'] ?? []).filter((line) => line.startsWith('crowi.preauth-check='));
  const confirm = (token: string, code: string) => call('post', '/setup/confirm', token, { code });
  const acknowledge = (token: string, backupCodesGeneratedAt: string) => call('post', '/backup-codes/acknowledge', token, { backupCodesGeneratedAt });
  const factor = (method: 'totp' | 'backup_code', code: string, password = PASSWORD) => ({ password, method, code });
  const regenerate = (token: string, body: object) => call('post', '/backup-codes/regenerate', token, body);
  const disable = (token: string, body: object) => call('delete', '', token, body);

  const currentCode = (secret: string) => totpCodeForTest(secret, new Date());
  const codeOf = (res: request.Response) => res.body.error?.code;

  async function issuePat(userId: Types.ObjectId): Promise<string> {
    // An enrolled account makes a token only from a session that just signed in with its second factor.
    const user = (await crowi.model('User').findById(userId))!;
    const { accessToken } = createJwtUtil(crowi).generateTokens(user, { amr: ['pwd', 'otp'], authTime: Math.floor(Date.now() / 1000) });
    const res = await request(app)
      .post('/api/me/access-tokens')
      .set(authHeaders(accessToken))
      .send({ name: 'pat', scopes: ['profile:read', 'profile:write'] });
    expect(res.status).toBe(201);
    return res.body.token;
  }

  async function issueOAuth(userId: Types.ObjectId) {
    const user = (await crowi.model('User').findById(userId))!;
    return createJwtUtil(crowi).signOauthAccessToken({
      user,
      scopes: ['profile:read'],
      clientId: 'crowi-cli',
      apiCredentialVersion: user.apiCredentialVersion ?? 0,
    });
  }

  const profileStatus = async (token: string) => (await request(app).get('/api/me').set(authHeaders(token))).status;

  describe('cookie round trip', () => {
    it('hands the probe cookie to an account without two-factor only', async () => {
      const [line] = setCookies(await status((await newUser()).token));
      expect(line).toContain('crowi.preauth-check=1; Path=/api; HttpOnly; SameSite=Strict');
      // A session cookie: a settings page left open must not be refused.
      expect(line).not.toContain('Max-Age');
      expect(setCookies(await status((await newUser({ enrolled: true })).token))).toEqual([]);
    });

    it('marks the probe Secure in production', async () => {
      const user = await newUser();
      const nodeEnv = crowi.node_env;
      crowi.node_env = 'production';
      try {
        expect(setCookies(await status(user.token))[0]).toContain('; Secure');
      } finally {
        crowi.node_env = nodeEnv;
      }
    });

    it('starts no enrollment until the cookie comes back', async () => {
      const user = await newUser();
      const refused = await call('post', '/setup', user.token, { password: PASSWORD });
      expect([refused.status, codeOf(refused)]).toEqual([409, 'TWO_FACTOR_COOKIE_BLOCKED']);
      expect(setCookies(refused)).toHaveLength(1);
      expect((await userRow(user.id)).mfa).toBeUndefined();
      expect((await setup(user.token)).status).toBe(200);
    });

    it('refuses a disallowed Origin before looking at the cookie', async () => {
      const user = await newUser();
      const res = await call('post', '/setup', user.token, { password: PASSWORD }, { origin: 'http://evil.example' });
      expect(res.status).toBe(403);
      expect(setCookies(res)).toEqual([]);
    });
  });

  describe('GET', () => {
    it('reports the state with one aggregation, without an Origin header', async () => {
      const user = await newUser({ enrolled: true });
      const aggregate = jest.spyOn(crowi.model('User'), 'aggregate');
      const res = await call('get', '', user.token, undefined, { origin: null });
      expect(aggregate).toHaveBeenCalledTimes(1);
      aggregate.mockRestore();
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).toEqual({
        enabled: true,
        enabledAt: expect.any(String),
        backupCodesRemaining: 10,
        backupCodesConfirmed: false,
        hasPassword: true,
        encryptionAvailable: true,
        required: false,
        setupRequired: false,
      });
    });

    it('is only for a web session sent in the Authorization header', async () => {
      const user = await newUser();
      const pat = await issuePat(user.id);
      for (const token of [pat, await issueOAuth(user.id)]) {
        const res = await status(token);
        expect([res.status, codeOf(res)]).toEqual([403, 'FORBIDDEN']);
      }
      expect((await call('get', '', null)).status).toBe(401);
      expect((await call('get', '', null).set(cookieAuthHeaders(user.token))).status).toBe(401);
    });
  });

  describe('setup', () => {
    it('refuses a wrong password, a missing password, an enabled account and a missing key without writing', async () => {
      const plain = await newUser();
      const federated = await newUser({ password: null });
      const enabled = await newUser({ enrolled: true });
      const before = await userRow(plain.id);

      const wrong = await setup(plain.token, 'nope');
      expect([wrong.status, codeOf(wrong)]).toEqual([400, 'CURRENT_PASSWORD_INVALID']);
      const none = await setup(federated.token);
      expect([none.status, codeOf(none)]).toEqual([409, 'TWO_FACTOR_PASSWORD_REQUIRED']);
      const already = await setup(enabled.token);
      expect([already.status, codeOf(already)]).toEqual([409, 'TWO_FACTOR_ALREADY_ENABLED']);

      const key = process.env.CROWI_ENCRYPTION_KEY;
      delete process.env.CROWI_ENCRYPTION_KEY;
      resetKeyProvider();
      try {
        const unavailable = await setup(plain.token);
        expect([unavailable.status, codeOf(unavailable)]).toEqual([503, 'TWO_FACTOR_ENCRYPTION_UNAVAILABLE']);
      } finally {
        process.env.CROWI_ENCRYPTION_KEY = key;
        resetKeyProvider();
      }
      expect(await userRow(plain.id)).toEqual(before);
    });

    it('returns the pending secret and names the instance in the URI', async () => {
      const user = await newUser();
      const config = crowi.getConfig();
      const original = config.crowi['app:title'];
      try {
        for (const [title, issuer] of [
          ['Crowi', 'Crowi'],
          ['Team Wiki', 'Team%20Wiki'],
          ['', 'Crowi'],
        ]) {
          config.crowi['app:title'] = title;
          const res = await setup(user.token);
          expect(res.status).toBe(200);
          expect(res.headers['cache-control']).toBe('no-store');
          expect(res.body.otpauthUri).toBe(
            `otpauth://totp/${issuer}:${encodeURIComponent(user.email)}?secret=${res.body.manualEntrySecret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`,
          );
          expect(new Date(res.body.expiresAt).getTime()).toBeGreaterThan(Date.now());
        }
      } finally {
        config.crowi['app:title'] = original;
      }
      expect((await userRow(user.id)).mfa.totp.enabledAt).toBeNull();
    });
  });

  describe('Origin', () => {
    const stateChanges = (body: ReturnType<typeof factor>): [Method, string, object][] => [
      ['post', '/setup', { password: PASSWORD }],
      ['post', '/setup/confirm', { code: body.code }],
      ['post', '/backup-codes/acknowledge', { backupCodesGeneratedAt: new Date().toISOString() }],
      ['post', '/backup-codes/regenerate', body],
      ['delete', '', body],
    ];

    it('refuses every state change from a disallowed origin and writes nothing', async () => {
      const user = await newUser({ enrolled: true });
      const before = await userRow(user.id);
      const body = factor('totp', await currentCode(user.secret));
      for (const [method, path, payload] of stateChanges(body)) {
        for (const origin of BAD_ORIGINS) {
          const res = await call(method, path, user.token, payload, { origin });
          expect([path, origin, res.status, codeOf(res)]).toEqual([path, origin, 403, 'AUTH_REQUEST_REJECTED']);
          expect(res.headers['set-cookie']).toBeUndefined();
        }
      }
      expect(await userRow(user.id)).toEqual(before);
    });

    it('requires https in production', async () => {
      const user = await newUser({ enrolled: true });
      const pending = await newUser();
      const before = await userRow(user.id);
      const body = factor('totp', await currentCode(user.secret));
      const nodeEnv = crowi.node_env;
      crowi.node_env = 'production';
      try {
        for (const [method, path, payload] of stateChanges(body)) {
          const res = await call(method, path, user.token, payload, { origin: 'http://wiki.test' });
          expect([path, res.status, codeOf(res)]).toEqual([path, 403, 'AUTH_REQUEST_REJECTED']);
        }
        expect(await userRow(user.id)).toEqual(before);
        const secure = await call('post', '/setup', pending.token, { password: PASSWORD }, { origin: 'https://wiki.test' }).set('Cookie', PROBE);
        expect(secure.status).toBe(200);
      } finally {
        crowi.node_env = nodeEnv;
      }
    });
  });

  describe('confirm and acknowledge', () => {
    it('enables with a code and confirms the codes the caller saw', async () => {
      const user = await newUser();
      const missing = await confirm(user.token, '000000');
      expect([missing.status, codeOf(missing)]).toEqual([409, 'TWO_FACTOR_ENROLLMENT_EXPIRED']);

      const started = await setup(user.token);
      const wrong = await confirm(user.token, 'abc');
      expect([wrong.status, codeOf(wrong)]).toEqual([400, 'TWO_FACTOR_CODE_INVALID']);

      const before = await userRow(user.id);
      const res = await confirm(user.token, await currentCode(started.body.manualEntrySecret));
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body.backupCodes).toHaveLength(10);
      expect(res.body).toMatchObject({ refreshToken: expect.any(String), expiresIn: expect.any(Number), user: { id: String(user.id) } });

      const row = await userRow(user.id);
      expect(row.mfa.totp.enabledAt).toBeInstanceOf(Date);
      expect(row.mfa.totp.backupCodesGeneratedAt.toISOString()).toBe(res.body.backupCodesGeneratedAt);
      expect(row.mfa.totp.backupCodesConfirmedAt).toBeNull();
      expect(row.mfaChallenges).toEqual([]);
      expect(row.authVersion).toBe((before.authVersion ?? 0) + 1);
      expect(row.mfaFenceVersion).toBe((before.mfaFenceVersion ?? 0) + 1);

      // A session without `amr` / `authTime` gets the defaults.
      const claims = claimsOf(res.body.accessToken);
      expect(claims.amr).toEqual([]);
      expect(Math.abs((claims.authTime ?? 0) - Date.now() / 1000)).toBeLessThan(60);
      expect(claims.av).toBe(row.authVersion);
      expect((await status(res.body.accessToken)).status).toBe(200);

      const events = (await listSecurityEvents(crowi, { userId: user.id, limit: 10 })).length;
      for (const attempt of [1, 2]) {
        const ack = await acknowledge(res.body.accessToken, res.body.backupCodesGeneratedAt);
        expect([attempt, ack.status, ack.body]).toEqual([attempt, 200, { backupCodesConfirmed: true }]);
      }
      const confirmed = await userRow(user.id);
      expect(confirmed.mfa.totp.backupCodesConfirmedAt).toBeInstanceOf(Date);
      expect([confirmed.authVersion, confirmed.mfaFenceVersion, confirmed.apiCredentialVersion]).toEqual([
        row.authVersion,
        row.mfaFenceVersion,
        row.apiCredentialVersion,
      ]);
      expect((await listSecurityEvents(crowi, { userId: user.id, limit: 10 })).length).toBe(events);

      // Another tab made a new set since this screen was drawn.
      await enrollment.replaceBackupCodes(crowi, { userId: user.id, now: new Date(Date.now() + 1000) });
      const fresh = createJwtUtil(crowi).generateTokens((await crowi.model('User').findById(user.id))!).accessToken;
      const stale = await acknowledge(fresh, res.body.backupCodesGeneratedAt);
      expect([stale.status, stale.body]).toEqual([200, { backupCodesConfirmed: false }]);
      expect((await userRow(user.id)).mfa.totp.backupCodesConfirmedAt).toBeNull();
    });

    it('refuses an expired, already enabled or undecryptable enrollment', async () => {
      const expired = await newUser();
      await setup(expired.token);
      await crowi.model('User').collection.updateOne({ _id: expired.id }, { $set: { 'mfa.totp.pendingEnrollment.expiresAt': new Date(0) } });
      const late = await confirm(expired.token, '000000');
      expect([late.status, codeOf(late)]).toEqual([409, 'TWO_FACTOR_ENROLLMENT_EXPIRED']);

      const broken = await newUser();
      await setup(broken.token);
      await crowi.model('User').collection.updateOne({ _id: broken.id }, { $set: { 'mfa.totp.pendingEnrollment.secretEncrypted': 'garbage' } });
      const unusable = await confirm(broken.token, '000000');
      expect([unusable.status, codeOf(unusable)]).toEqual([503, 'TWO_FACTOR_ENCRYPTION_UNAVAILABLE']);

      const enabled = await newUser({ enrolled: true });
      const again = await confirm(enabled.token, '000000');
      expect([again.status, codeOf(again)]).toEqual([409, 'TWO_FACTOR_ALREADY_ENABLED']);

      const off = await newUser();
      const notEnabled = await acknowledge(off.token, new Date().toISOString());
      expect([notEnabled.status, codeOf(notEnabled)]).toEqual([409, 'TWO_FACTOR_NOT_ENABLED']);
      expect((await acknowledge(off.token, 'yesterday')).status).toBe(400);
    });
  });

  describe.each([
    ['regenerate', regenerate],
    ['disable', disable],
  ])('%s', (_name, change) => {
    it('asks for the password and a factor', async () => {
      const user = await newUser({ enrolled: true });
      const federated = await newUser({ password: null, enrolled: true });
      const off = await newUser();
      const before = await userRow(user.id);

      const cases: [string, object, number, string][] = [
        [user.token, factor('totp', await currentCode(user.secret), 'nope'), 400, 'CURRENT_PASSWORD_INVALID'],
        [user.token, factor('totp', 'abc'), 400, 'TWO_FACTOR_CODE_INVALID'],
        [user.token, factor('backup_code', 'abc'), 400, 'TWO_FACTOR_CODE_INVALID'],
        [off.token, factor('totp', '000000'), 409, 'TWO_FACTOR_NOT_ENABLED'],
        [federated.token, factor('totp', '000000'), 409, 'TWO_FACTOR_PASSWORD_REQUIRED'],
      ];
      for (const [token, body, expectedStatus, expectedCode] of cases) {
        const res = await change(token, body);
        expect([res.status, codeOf(res)]).toEqual([expectedStatus, expectedCode]);
      }

      // A step already used is refused.
      await crowi.model('User').collection.updateOne({ _id: user.id }, { $set: { lastUsedTotpStep: timeStepOf(Date.now()) + 1 } });
      const replay = await change(user.token, factor('totp', await currentCode(user.secret)));
      expect([replay.status, codeOf(replay)]).toEqual([400, 'TWO_FACTOR_CODE_INVALID']);

      await crowi.model('User').collection.updateOne({ _id: user.id }, { $set: { 'mfa.totp.secretEncrypted': 'garbage' } });
      const unusable = await change(user.token, factor('totp', '000000'));
      expect([unusable.status, codeOf(unusable)]).toEqual([503, 'TWO_FACTOR_ENCRYPTION_UNAVAILABLE']);

      const after = await userRow(user.id);
      expect(after.mfa.totp.backupCodeHashes).toEqual(before.mfa.totp.backupCodeHashes);
      expect(after.authVersion).toBe(before.authVersion);
    });
  });

  it('regenerate replaces the codes, keeps the session assurance and leaves API credentials alive', async () => {
    const user = await newUser({ enrolled: true });
    const pat = await issuePat(user.id);
    const oauth = await issueOAuth(user.id);
    const session = createJwtUtil(crowi).generateTokens((await crowi.model('User').findById(user.id))!, {
      amr: ['pwd', 'otp'],
      authTime: 1_700_000_000,
    }).accessToken;
    const before = await userRow(user.id);

    const res = await regenerate(session, factor('totp', await currentCode(user.secret)));
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.backupCodes).toHaveLength(10);

    const row = await userRow(user.id);
    expect(row.mfa.totp.backupCodeHashes).toHaveLength(10);
    expect(row.mfa.totp.backupCodeHashes).not.toEqual(before.mfa.totp.backupCodeHashes);
    expect(row.mfa.totp.backupCodesConfirmedAt).toBeNull();
    expect(row.authVersion).toBe((before.authVersion ?? 0) + 1);
    expect(row.mfaFenceVersion).toBe(before.mfaFenceVersion + 1);
    expect(row.apiCredentialVersion).toBe(before.apiCredentialVersion);

    expect(claimsOf(res.body.accessToken)).toMatchObject({ amr: ['pwd', 'otp'], authTime: 1_700_000_000, av: row.authVersion });
    expect((await status(res.body.accessToken)).status).toBe(200);
    expect(await profileStatus(pat)).toBe(200);
    expect(await profileStatus(oauth)).toBe(200);
  });

  describe('while two-factor is required', () => {
    beforeEach(async () => {
      await saveTwoFactorRequirement(crowi, true);
    });
    afterEach(async () => {
      await saveTwoFactorRequirement(crowi, false);
    });

    const sessionOf = async (userId: Types.ObjectId, amr: string[]) =>
      createJwtUtil(crowi).generateTokens((await crowi.model('User').findById(userId))!, { amr, authTime: Math.floor(Date.now() / 1000) }).accessToken;

    it('refuses to turn it off without replace, spending no code', async () => {
      const user = await newUser({ enrolled: true });
      const before = await userRow(user.id);

      const res = await disable(user.token, factor('backup_code', user.backupCodes[0]));
      expect([res.status, codeOf(res)]).toEqual([409, 'TWO_FACTOR_REQUIRED']);
      expect((await disable(user.token, { ...factor('backup_code', user.backupCodes[0]), replace: false })).status).toBe(409);
      expect(await userRow(user.id)).toEqual(before);
    });

    it('turns it off with replace, after which the next password sign-in has to set it up', async () => {
      const user = await newUser({ enrolled: true });
      const res = await disable(user.token, { ...factor('backup_code', user.backupCodes[0]), replace: true });
      expect([res.status, res.body]).toEqual([200, { disabled: true }]);

      const fresh = await sessionOf(user.id, ['pwd']);
      expect((await status(fresh)).body).toMatchObject({ enabled: false, required: true, setupRequired: true });
      expect((await request(app).get('/api/me').set(authHeaders(fresh))).body.error.code).toBe('TWO_FACTOR_SETUP_REQUIRED');
    });

    it('reports setupRequired false for a passkey or external sign-in without two-factor', async () => {
      const user = await newUser();
      for (const amr of [['ext'], ['webauthn']]) {
        const res = await status(await sessionOf(user.id, amr));
        expect(res.body).toMatchObject({ enabled: false, required: true, setupRequired: false });
      }
    });
  });

  it('disable removes the secret, returns no token and leaves API credentials alive', async () => {
    const user = await newUser({ enrolled: true });
    const pat = await issuePat(user.id);
    const oauth = await issueOAuth(user.id);
    const before = await userRow(user.id);

    const res = await disable(user.token, factor('backup_code', user.backupCodes[0]));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ disabled: true });
    const row = await userRow(user.id);
    expect(row.mfa?.totp).toBeUndefined();
    expect(row.authVersion).toBe((before.authVersion ?? 0) + 1);
    expect(row.mfaFenceVersion).toBe(before.mfaFenceVersion + 1);
    expect(await profileStatus(pat)).toBe(200);
    expect(await profileStatus(oauth)).toBe(200);

    const fresh = createJwtUtil(crowi).generateTokens((await crowi.model('User').findById(user.id))!).accessToken;
    const again = await disable(fresh, factor('backup_code', user.backupCodes[1]));
    expect([again.status, codeOf(again)]).toEqual([409, 'TWO_FACTOR_NOT_ENABLED']);
  });

  it('disable succeeds when a concurrent request turned it off first', async () => {
    const user = await newUser({ enrolled: true });
    const spy = jest.spyOn(enrollment, 'disableTotp').mockResolvedValue({ ok: true, changed: false });
    const res = await disable(user.token, factor('backup_code', user.backupCodes[0]));
    spy.mockRestore();
    expect([res.status, res.body]).toEqual([200, { disabled: true }]);
  });

  it('lets one of two concurrent requests with the same backup code through', async () => {
    const user = await newUser({ enrolled: true });
    const body = factor('backup_code', user.backupCodes[0]);
    const [regenerated, disabled] = await Promise.all([regenerate(user.token, body), disable(user.token, body)]);

    const statuses = [regenerated.status, disabled.status];
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect([400, 401, 409]).toContain(statuses.find((s) => s !== 200));
    const totp = (await userRow(user.id)).mfa?.totp;
    if (disabled.status === 200) expect(totp).toBeUndefined();
    else expect(totp.backupCodeHashes).toHaveLength(10);
  });

  it('returns neither tokens nor codes when the session was revoked before the write', async () => {
    const bump = (userId: unknown) => crowi.model('User').collection.updateOne({ _id: userId as Types.ObjectId }, { $inc: { authVersion: 1 } });
    const { confirmTotpEnrollment, replaceBackupCodes } = enrollment;
    const confirmSpy = jest.spyOn(enrollment, 'confirmTotpEnrollment').mockImplementation(async (c, input) => {
      await bump(input.userId);
      return confirmTotpEnrollment(c, input);
    });
    const replaceSpy = jest.spyOn(enrollment, 'replaceBackupCodes').mockImplementation(async (c, input) => {
      await bump(input.userId);
      return replaceBackupCodes(c, input);
    });

    try {
      const pending = await newUser();
      const started = await setup(pending.token);
      const enabled = await newUser({ enrolled: true });
      const responses = [
        await confirm(pending.token, await currentCode(started.body.manualEntrySecret)),
        await regenerate(enabled.token, factor('backup_code', enabled.backupCodes[0])),
      ];
      for (const res of responses) {
        expect([res.status, codeOf(res)]).toEqual([401, 'AUTHENTICATION_REQUIRED']);
        expect(res.body).not.toHaveProperty('accessToken');
        expect(res.body).not.toHaveProperty('backupCodes');
      }
    } finally {
      confirmSpy.mockRestore();
      replaceSpy.mockRestore();
    }
  });

  it.each([
    ['the session is revoked', { $inc: { authVersion: 1 } }, 401],
    ['the account is suspended', { $set: { status: 3 } }, 401],
    ['the second factor generation moves', { $inc: { mfaFenceVersion: 1 } }, 400],
  ])('writes nothing when %s between the code check and the change', async (_label, interleave, expected) => {
    const run = (userId: unknown) => crowi.model('User').collection.updateOne({ _id: userId as Types.ObjectId }, interleave);
    const { confirmTotpEnrollment, replaceBackupCodes, disableTotp } = enrollment;
    const spies = [
      jest.spyOn(enrollment, 'confirmTotpEnrollment').mockImplementation(async (c, input) => {
        await run(input.userId);
        return confirmTotpEnrollment(c, input);
      }),
      jest.spyOn(enrollment, 'replaceBackupCodes').mockImplementation(async (c, input) => {
        await run(input.userId);
        return replaceBackupCodes(c, input);
      }),
      jest.spyOn(enrollment, 'disableTotp').mockImplementation(async (c, input) => {
        await run(input.userId);
        return disableTotp(c, input);
      }),
    ];
    try {
      const pending = await newUser();
      const started = await setup(pending.token);
      // Enrollment has no earlier second factor, so only the session and the account can go stale.
      if (expected === 401) {
        const res = await confirm(pending.token, await currentCode(started.body.manualEntrySecret));
        expect([res.status, codeOf(res)]).toEqual([401, 'AUTHENTICATION_REQUIRED']);
        expect((await userRow(pending.id)).mfa.totp.enabledAt).toBeNull();
      }
      for (const change of [regenerate, disable]) {
        const user = await newUser({ enrolled: true });
        const res = await change(user.token, factor('backup_code', user.backupCodes[0]));
        expect(res.status).toBe(expected);
        const totp = (await userRow(user.id)).mfa.totp;
        expect(totp.enabledAt).not.toBeNull();
        // Neither replaced nor spent.
        expect(totp.backupCodeHashes).toEqual(user.backupCodeHashes);
      }
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });

  describe('rate limit', () => {
    const attempt = (token: string, server?: Server) => call('post', '/setup/confirm', token, { code: '000000' }, { server });

    it('bounds the code checking routes per user and counts nothing else', async () => {
      const user = await newUser({ enrolled: true });
      const other = await newUser({ enrolled: true });
      const pat = await issuePat(user.id);

      for (let i = 0; i < 11; i++) {
        expect((await attempt(pat)).status).toBe(403);
        expect((await call('delete', '', user.token, factor('totp', 'abc'), { origin: null })).status).toBe(403);
      }
      for (let i = 0; i < 11; i++) {
        expect((await status(user.token)).status).toBe(200);
        expect((await setup(user.token)).status).toBe(409);
        expect((await acknowledge(user.token, new Date(0).toISOString())).status).toBe(200);
      }

      const bad = factor('totp', 'abc');
      await withFixedDate(async () => {
        for (let i = 0; i < 10; i++) {
          const send = [() => attempt(user.token), () => regenerate(user.token, bad), () => disable(user.token, bad)][i % 3];
          expect((await send()).status).not.toBe(429);
        }

        const before = await userRow(user.id);
        const good = factor('backup_code', user.backupCodes[0]);
        for (const res of [await attempt(user.token), await regenerate(user.token, good), await disable(user.token, good)]) {
          expect([res.status, codeOf(res)]).toEqual([429, 'TWO_FACTOR_RATE_LIMITED']);
          expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
        }
        expect(await userRow(user.id)).toEqual(before);
      });
      expect((await regenerate(other.token, bad)).status).toBe(400);
    });

    it('keeps counting in the process while Redis fails', async () => {
      const user = await newUser({ enrolled: true });
      const redis = crowi.redis;
      crowi.redis = { incr: () => Promise.reject(new Error('down')), pExpire: () => Promise.resolve() } as unknown as typeof crowi.redis;
      const hono = buildHonoApp(crowi);
      crowi.redis = redis;
      const server = createServer(getRequestListener((req, env) => dispatchToHonoApp(hono, req, env)));
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      try {
        await withFixedDate(async () => {
          for (let i = 0; i < 10; i++) expect((await attempt(user.token, server)).status).toBe(409);
          const res = await attempt(user.token, server);
          expect([res.status, codeOf(res)]).toEqual([429, 'TWO_FACTOR_RATE_LIMITED']);
        });
      } finally {
        await closeServer(server);
      }
    });
  });
});
