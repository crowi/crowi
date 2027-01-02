import type { Types } from 'mongoose';
import request from 'supertest';

import type { UserDocument } from 'src/models/user';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { enrollTotpForTest, totpCodeForTest } from 'src/test/mfa-fixtures';
import { app, crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';
import { BAD_ORIGINS, claimsOf, ORIGIN, preauthCookie, userRow, verifySecondFactor, withOrigin } from 'src/test/two-factor-http';
import { createJwtUtil } from 'src/util/jwt';
import * as loggerModule from 'src/util/logger';
import { createMailTokenUtil } from 'src/util/mail-token';

const PASSWORD = 'Password!1';
const EMAIL = 'two-factor@example.com';
const PLAIN_EMAIL = 'two-factor-plain@example.com';
const INVALID_BODY = { error: { code: 'TWO_FACTOR_INVALID', message: 'The verification code was not accepted' } };

describe('two-factor sign-in over HTTP', () => {
  const User = () => crowi.model('User');
  let userId: Types.ObjectId;
  let secret: string;
  let backupCodes: string[];
  let configSnapshot: ConfigRow[];

  const seed = async (username: string, email: string): Promise<UserDocument> => {
    const { user } = await createTestUser({ name: username, username, email });
    user.setPassword(PASSWORD);
    await user.save();
    return user;
  };

  beforeAll(async () => {
    configSnapshot = await snapshotCrowiConfig(crowi);
    await crowi.model('Config').applicationInstall();
    await crowi.getConfigService().load();
    userId = (await seed('two-factor', EMAIL))._id;
    await seed('two-factor-plain', PLAIN_EMAIL);
  });

  afterAll(async () => {
    await restoreCrowiConfig(crowi, configSnapshot);
  });

  beforeEach(async () => {
    ({ secret, backupCodes } = await enrollTotpForTest(crowi, userId));
    await User().collection.updateOne({ _id: userId }, { $set: { status: User().STATUS_ACTIVE, authVersion: 0 } });
  });

  const login = (email = EMAIL, password = PASSWORD, origin: string | null = ORIGIN, cookie?: string) => {
    const req = withOrigin(request(app).post('/api/auth/login'), origin);
    if (cookie) req.set('Cookie', `crowi.preauth=${cookie}`);
    return req.send({ email, password });
  };
  const pending = async (cookie?: string) => {
    const res = await login(EMAIL, PASSWORD, ORIGIN, cookie);
    expect(res.status).toBe(202);
    return { challengeToken: res.body.challengeToken as string, cookie: preauthCookie(res).value, res };
  };
  const code = () => totpCodeForTest(secret, new Date());

  describe('POST /auth/login', () => {
    it('answers 202 with a challenge and the binding cookie, and no token', async () => {
      const { res } = await pending();

      expect(res.body).toEqual({ status: 'two_factor_required', expiresIn: 300, methods: ['totp', 'backup_code'], challengeToken: expect.any(String) });
      expect(res.headers['cache-control']).toBe('no-store');
      const { header } = preauthCookie(res);
      expect(header).toMatch(/; HttpOnly/);
      expect(header).toMatch(/; SameSite=Strict/);
      expect(header).toMatch(/; Path=\/api(;|$)/);
      expect(header).toMatch(/; Max-Age=300/);
      expect(header).not.toMatch(/Domain=|Secure/);
    });

    it('signs an account without two-factor in from any Origin', async () => {
      for (const origin of BAD_ORIGINS) {
        const res = await login(PLAIN_EMAIL, PASSWORD, origin);
        expect(res.status).toBe(200);
        expect(claimsOf(res.body.accessToken)).toMatchObject({ amr: ['pwd'] });
      }
    });

    it('refuses a two-factor account from a disallowed Origin, leaving nothing behind', async () => {
      const before = await userRow(userId);
      for (const origin of BAD_ORIGINS) {
        const res = await login(EMAIL, PASSWORD, origin);
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('AUTH_REQUEST_REJECTED');
        expect(res.headers['set-cookie']).toBeUndefined();
      }
      expect(await userRow(userId)).toEqual(before);
      expect((await login()).status).toBe(202);
    });

    it('sets the cookie again for a second challenge, so it verifies after the first one would have expired', async () => {
      const start = Date.now();
      jest.useFakeTimers({
        now: start,
        doNotFake: [
          'hrtime',
          'nextTick',
          'performance',
          'queueMicrotask',
          'setImmediate',
          'clearImmediate',
          'setInterval',
          'clearInterval',
          'setTimeout',
          'clearTimeout',
        ],
      });
      try {
        const first = await pending();
        jest.setSystemTime(start + 200_000);
        const second = await pending(first.cookie);
        expect(second.cookie).toBe(first.cookie);
        expect(preauthCookie(second.res).header).toMatch(/; Max-Age=300/);

        jest.setSystemTime(start + 350_000);
        const res = await verifySecondFactor({ challengeToken: second.challengeToken, cookie: second.cookie, code: await code() });
        expect(res.status).toBe(200);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('refresh of a passkey session', () => {
    it('keeps amr webauthn and the sign-in time', async () => {
      const user = (await User().findById(userId))!;
      const authTime = Math.floor(Date.now() / 1000) - 100;
      const { refreshToken } = createJwtUtil(crowi).generateTokens(user, { amr: ['webauthn'], authTime });
      const res = await request(app).post('/api/auth/refresh').send({ refreshToken });
      expect(res.status).toBe(200);
      expect(claimsOf(res.body.accessToken)).toMatchObject({ amr: ['webauthn'], authTime });
    });
  });

  describe('POST /auth/two-factor/verify', () => {
    it('signs in with a TOTP code once, advancing the replay watermark', async () => {
      const challenge = await pending();
      const before = Math.floor(Date.now() / 1000);
      const totp = await code();

      const res = await verifySecondFactor({ ...challenge, code: totp });
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body.user.id).toBe(userId.toString());
      const claims = claimsOf(res.body.accessToken) as { amr: string[]; authTime: number };
      expect(claims.amr).toEqual(['pwd', 'otp']);
      expect(claims.authTime).toBeGreaterThanOrEqual(before);
      expect((await userRow(userId)).lastUsedTotpStep).toEqual(expect.any(Number));

      expect((await verifySecondFactor({ ...challenge, code: totp })).status).toBe(401);
    });

    it('signs in with a backup code', async () => {
      const challenge = await pending();
      const res = await verifySecondFactor({ ...challenge, method: 'backup_code', code: backupCodes[0] });
      expect(res.status).toBe(200);
      expect(claimsOf(res.body.accessToken)).toMatchObject({ amr: ['pwd', 'recovery'] });
    });

    it('answers every failure with the same body and no Retry-After', async () => {
      const failures: request.Response[] = [];
      const wrong = await pending();
      failures.push(await verifySecondFactor({ ...wrong, code: '000000x' }));
      failures.push(await verifySecondFactor({ ...wrong, challengeToken: 'unknown', code: await code() }));
      failures.push(await verifySecondFactor({ ...wrong, cookie: 'a'.repeat(43), code: await code() }));
      failures.push(await verifySecondFactor({ ...wrong, cookie: '', code: await code() }));
      failures.push(await verifySecondFactor({ ...wrong, method: 'backup_code', code: 'AAAA-BBBB' }));

      await User().collection.updateOne({ _id: userId }, { $set: { 'mfaChallenges.$[].expiresAt': new Date(Date.now() - 1000) } });
      failures.push(await verifySecondFactor({ ...wrong, code: await code() }));

      await enrollTotpForTest(crowi, userId);
      const exhausted = await pending();
      await User().collection.updateOne({ _id: userId }, { $set: { mfaAttempts: { windowStartedAt: new Date(), count: 5 } } });
      failures.push(await verifySecondFactor({ ...exhausted, code: await code() }));

      for (const res of failures) {
        expect(res.status).toBe(401);
        expect(res.body).toEqual(INVALID_BODY);
        expect(res.headers['retry-after']).toBeUndefined();
      }
    });

    it('fails closed on an unreadable secret and logs why, without the code', async () => {
      const challenge = await pending();
      await User().collection.updateOne({ _id: userId }, { $set: { 'mfa.totp.secretEncrypted': 'not-encrypted' } });
      const warn = jest.fn();
      jest.spyOn(loggerModule, 'createLogger').mockReturnValue({ warn, info: jest.fn(), error: jest.fn(), debug: jest.fn() });
      let res: request.Response;
      try {
        res = await verifySecondFactor({ ...challenge, code: '123456' });
      } finally {
        jest.restoreAllMocks();
      }

      expect(res.body).toEqual(INVALID_BODY);
      // The whole record, so no secret, code or address can ride along.
      expect(warn.mock.calls).toEqual([['two-factor secret is unavailable', { userId: userId.toString(), reason: 'not-encrypted' }]]);
    });

    it('lets one of two parallel challenges succeed without breaking the other', async () => {
      const first = await pending();
      const second = await pending(first.cookie);

      const firstRes = await verifySecondFactor({ ...first, method: 'backup_code', code: backupCodes[0] });
      expect(firstRes.status).toBe(200);
      expect(firstRes.headers['set-cookie']).toBeUndefined();
      expect((await verifySecondFactor({ ...second, code: await code() })).status).toBe(200);
    });

    it('refuses a user suspended after the challenge was issued', async () => {
      const challenge = await pending();
      await User().collection.updateOne({ _id: userId }, { $set: { status: User().STATUS_SUSPENDED } });
      const res = await verifySecondFactor({ ...challenge, code: await code() });
      expect(res.status).toBe(401);
      expect(res.body).toEqual(INVALID_BODY);
      expect((await userRow(userId)).mfaChallenges).toHaveLength(1);
    });

    it('writes no staged password for a user suspended during a password reset', async () => {
      const user = (await User().findById(userId)) as UserDocument;
      const { token } = createMailTokenUtil().signMailToken({
        purpose: 'reset',
        userId: userId.toString(),
        email: EMAIL,
        resetGeneration: user.passwordResetGeneration ?? 0,
      });
      const pendingReset = await withOrigin(request(app).post('/api/auth/reset-password')).send({ token, password: 'staged-password' });
      expect(pendingReset.status).toBe(202);
      await User().collection.updateOne({ _id: userId }, { $set: { status: User().STATUS_SUSPENDED } });
      const before = await userRow(userId);

      const res = await verifySecondFactor({ challengeToken: pendingReset.body.challengeToken, cookie: preauthCookie(pendingReset).value, code: await code() });
      expect(res.status).toBe(401);
      expect(res.body).toEqual(INVALID_BODY);
      const after = await userRow(userId);
      expect(after.password).toBe(before.password);
      expect(after.passwordResetGeneration).toBe(before.passwordResetGeneration);
      expect(after.authVersion).toBe(before.authVersion);
      expect(after.mfaChallenges).toHaveLength(1);
    });

    it('rejects a disallowed Origin or a non-JSON body before validation, without spending an attempt', async () => {
      const challenge = await pending();
      const responses = [];
      for (const origin of BAD_ORIGINS) {
        const req = withOrigin(request(app).post('/api/auth/two-factor/verify'), origin);
        responses.push(await req.set('Cookie', `crowi.preauth=${challenge.cookie}`).send({ junk: true }));
      }
      responses.push(await withOrigin(request(app).post('/api/auth/two-factor/verify')).set('Content-Type', 'text/plain').send('challengeToken=1'));
      responses.push(await withOrigin(request(app).post('/api/auth/two-factor/verify'), 'http://wiki.test:8080').send({}));

      for (const res of responses) {
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('AUTH_REQUEST_REJECTED');
      }
      expect((await userRow(userId)).mfaAttempts).toBeUndefined();
      const invalid = await withOrigin(request(app).post('/api/auth/two-factor/verify')).send({});
      expect(invalid.status).toBe(400);
      expect(invalid.body.error.code).toBe('VALIDATION_ERROR');
    });
  });

  describe('production', () => {
    it('refuses an http Origin for both the challenge and the verification, and accepts https', async () => {
      const challenge = await pending();
      const nodeEnv = crowi.node_env;
      crowi.node_env = 'production';
      try {
        const refused = await login();
        expect(refused.status).toBe(403);
        expect(refused.headers['set-cookie']).toBeUndefined();
        expect((await verifySecondFactor({ ...challenge, code: await code() })).status).toBe(403);
        expect((await userRow(userId)).mfaAttempts).toBeUndefined();

        const accepted = await login(EMAIL, PASSWORD, 'https://wiki.test');
        expect(accepted.status).toBe(202);
        expect(preauthCookie(accepted).header).toMatch(/; Secure/);
        const res = await verifySecondFactor({ ...challenge, code: await code(), origin: 'https://wiki.test' });
        expect(res.status).toBe(200);
        expect((await login(PLAIN_EMAIL)).status).toBe(200);
      } finally {
        crowi.node_env = nodeEnv;
      }
    });
  });

  describe('POST /auth/refresh', () => {
    const refresh = (refreshToken: string) => request(app).post('/api/auth/refresh').send({ refreshToken });

    it('keeps amr and authTime without prompting for a second factor', async () => {
      const user = (await User().findById(userId)) as UserDocument;
      const { refreshToken } = createJwtUtil(crowi).generateTokens(user, { amr: ['pwd', 'otp'], authTime: 1_700_000_000 });

      const res = await refresh(refreshToken);
      expect(res.status).toBe(200);
      expect(claimsOf(res.body.accessToken)).toMatchObject({ amr: ['pwd', 'otp'], authTime: 1_700_000_000 });
    });

    it('refuses a stale session and a token without the sign-in claims', async () => {
      const user = (await User().findById(userId)) as UserDocument;
      const jwtUtil = createJwtUtil(crowi);
      const unclaimed = jwtUtil.generateTokens(user).refreshToken;
      const stale = jwtUtil.generateTokens(user, { amr: ['pwd'], authTime: 1_700_000_000 }).refreshToken;
      await User().collection.updateOne({ _id: userId }, { $inc: { authVersion: 1 } });
      const current = (await User().findById(userId)) as UserDocument;

      for (const token of [stale, unclaimed, jwtUtil.generateTokens(current).refreshToken]) {
        const res = await refresh(token);
        expect(res.status).toBe(401);
        expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
      }
    });
  });

  it('POST /auth/logout drops the pre-auth cookies and leaves the access token cookie alone', async () => {
    const { user } = await createTestUser({ name: 'Out', username: 'two-factor-out', email: 'two-factor-out@example.com' });
    const { accessToken } = createJwtUtil(crowi).generateTokens(user);

    const res = await request(app).post('/api/auth/logout').set('Authorization', `Bearer ${accessToken}`).send({});

    expect(res.status).toBe(200);
    const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
    expect(cookies).toHaveLength(2);
    expect(cookies[0]).toMatch(/^crowi\.preauth=;.*Max-Age=0.*Path=\/api$/);
    expect(cookies[1]).toMatch(/^crowi\.passkey-preauth=;.*Max-Age=0.*Path=\/api\/auth\/passkeys$/);
  });

  describe('per-IP limit', () => {
    const attempt = (ip: string) =>
      withOrigin(request(app).post('/api/auth/two-factor/verify')).set('X-Forwarded-For', ip).send({ challengeToken: 'x', method: 'totp', code: '000000' });

    afterAll(async () => {
      await crowi.getConfigService().saveConfigValue('crowi', 'security:trustedProxyCidrs', []);
    });

    it('is off until a proxy is trusted, then answers the 21st attempt with the generic 401', async () => {
      // With nothing trusted these are not counted, so the header cannot fill a bucket.
      for (let i = 0; i < 21; i += 1) expect((await attempt('198.51.100.1')).status).toBe(401);
      // A valid challenge tells "not limited" apart from the limit's identical 401.
      // A backup code leaves the TOTP replay watermark for the verification below.
      const unlimited = await pending();
      const accepted = await verifySecondFactor({ ...unlimited, method: 'backup_code', code: backupCodes[0] }).set('X-Forwarded-For', '198.51.100.1');
      expect(accepted.status).toBe(200);

      await crowi.getConfigService().saveConfigValue('crowi', 'security:trustedProxyCidrs', ['127.0.0.1', '::1']);
      const challenge = await pending();
      for (let i = 0; i < 20; i += 1) await attempt('198.51.100.1');
      const verify = (ip: string, totp: string) => verifySecondFactor({ ...challenge, code: totp }).set('X-Forwarded-For', ip);

      const limited = await verify('198.51.100.1', await code());
      expect(limited.status).toBe(401);
      expect(limited.body).toEqual(INVALID_BODY);
      expect(limited.headers['retry-after']).toBeUndefined();
      expect((await verify('198.51.100.2', await code())).status).toBe(200);
    });
  });
});
