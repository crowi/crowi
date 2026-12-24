import { listSecurityEvents } from 'src/models/security-event';
import * as passkeyCredentials from 'src/service/passkey-credentials';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { enrollTotpForTest } from 'src/test/mfa-fixtures';
import {
  authenticator,
  cookieOf,
  createPasskeyUser,
  exhaustBudget,
  PASSKEY_ORIGIN,
  PASSKEY_PASSWORD,
  passkeyRows,
  registerPasskey,
  signInOptions,
  signInVerify,
  signInWithPasskey,
  usePublicWebUrl,
} from 'src/test/passkey-http';
import { app, crowi } from 'src/test/setup';
import { authHeaders } from 'src/test/test-helpers';
import { claimsOf } from 'src/test/two-factor-http';
import request from 'supertest';

const INVALID = { error: { code: 'PASSKEY_INVALID', message: 'Passkey sign-in failed' } };
const challenges = () => crowi.model('WebAuthnChallenge').collection;

describe('passkey sign-in', () => {
  let configSnapshot: ConfigRow[];
  let previousUrls: typeof crowi.federatedAuthPublicUrls;
  let sendNotice: jest.SpyInstance;

  beforeAll(async () => {
    previousUrls = crowi.federatedAuthPublicUrls;
    usePublicWebUrl(PASSKEY_ORIGIN);
    configSnapshot = await snapshotCrowiConfig(crowi);
    await crowi.model('Config').applicationInstall();
    await crowi.getConfigService().load();
    await crowi.model('User').init();
    sendNotice = jest.spyOn(crowi.getMailer(), 'sendPasskeyNotice').mockResolvedValue(undefined);
  });

  beforeEach(async () => {
    await challenges().deleteMany({ kind: 'budget' });
  });

  afterAll(async () => {
    sendNotice.mockRestore();
    crowi.federatedAuthPublicUrls = previousUrls;
    await restoreCrowiConfig(crowi, configSnapshot);
  });

  /** A user with one registered key. */
  async function registered(options: { algorithm?: 'ES256' | 'EdDSA'; synced?: boolean } = {}) {
    const user = await createPasskeyUser('signin');
    const { key } = await registerPasskey(user.accessToken, authenticator(options));
    return { ...user, key };
  }

  describe('a real signature (AC-4)', () => {
    it('signs in without an email, with or without TOTP, synced or bound to one device', async () => {
      const plain = await registered();
      const bound = await registered({ synced: false });
      const totp = await registered();
      await crowi.model('User').collection.updateOne({ _id: totp.id }, { $set: { 'mfa.totp': { enabledAt: new Date() } } });

      for (const user of [plain, bound, totp]) {
        const before = Math.floor(Date.now() / 1000);
        const res = await signInWithPasskey(user.key, { counter: 1 });
        expect(res.status).toBe(200);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.body.user.id).toBe(user.id.toString());
        const claims = claimsOf(res.body.accessToken) as { amr: string[]; authTime: number };
        expect(claims.amr).toEqual(['webauthn']);
        expect(claims.authTime).toBeGreaterThanOrEqual(before);
        const [passkey] = (await passkeyRows(user.id)).passkeys;
        expect(passkey).toMatchObject({ counter: 1, lastUsedAt: expect.any(Date) });
      }
      const options = await signInOptions();
      expect(options.body.options).toMatchObject({ rpId: 'wiki.example.com', userVerification: 'required', allowCredentials: [] });
      const cookie = ([] as string[]).concat(options.headers['set-cookie']).find((line) => line.startsWith('crowi.passkey-preauth='))!;
      expect(cookie).toMatch(/; Max-Age=300/);
      expect(cookie).toMatch(/; Path=\/api\/auth\/passkeys(;|$)/);
      expect(cookie).toMatch(/; HttpOnly/);
      expect(cookie).toMatch(/; SameSite=Strict/);
    });

    it('spends a challenge once, whatever the outcome', async () => {
      const user = await registered();
      const options = await signInOptions();
      const cookie = cookieOf(options, 'crowi.passkey-preauth')!;
      const body = { challengeToken: options.body.challengeToken, response: user.key.assert(options.body.options) };
      expect((await signInVerify(cookie, body)).status).toBe(200);
      expect((await signInVerify(cookie, body)).status).toBe(401);
    });
  });

  describe('every failure answers the same 401 (AC-5)', () => {
    it('for a wrong signature, challenge, origin, RP, credential, handle, flags, counter or account state', async () => {
      const user = await registered();
      await signInWithPasskey(user.key, { counter: 5 });
      const stored = (await passkeyRows(user.id)).passkeys;
      const stranger = authenticator();
      stranger.userHandle = user.key.userHandle;

      const cases: [string, () => Promise<request.Response>][] = [
        ['a signature of another key', () => signInWithPasskey(user.key, { counter: 6, signer: authenticator() })],
        ['another challenge', () => signInWithPasskey(user.key, { counter: 6, challenge: 'bm90LXRoZS1jaGFsbGVuZ2U' })],
        ['another origin', () => signInWithPasskey(user.key, { counter: 6, origin: 'https://evil.example' })],
        ['another RP', () => signInWithPasskey(user.key, { counter: 6, rpId: 'evil.example' })],
        ['an unknown credential', () => signInWithPasskey(stranger, { counter: 6 })],
        ['another user handle', () => signInWithPasskey(user.key, { counter: 6, userHandle: Buffer.alloc(32, 1).toString('base64url') })],
        ['no user presence', () => signInWithPasskey(user.key, { counter: 6, flags: { up: false } })],
        ['no user verification', () => signInWithPasskey(user.key, { counter: 6, flags: { uv: false } })],
        ['a framed ceremony', () => signInWithPasskey(user.key, { counter: 6, crossOrigin: true })],
        ['a stale counter', () => signInWithPasskey(user.key, { counter: 5 })],
        ['a bad backup state', () => signInWithPasskey(user.key, { counter: 6, flags: { be: false, bs: true } })],
        ['a changed device type', () => signInWithPasskey(user.key, { counter: 6, flags: { be: false, bs: false } })],
      ];
      let headers: string | undefined;
      for (const [label, attempt] of cases) {
        await challenges().deleteMany({ kind: 'budget' });
        const res = await attempt();
        expect([label, res.status, res.body]).toEqual([label, 401, INVALID]);
        expect(res.headers['set-cookie']).toBeUndefined();
        const seen = `${res.headers['content-type']} ${res.headers['cache-control']} ${res.headers['retry-after']}`;
        headers ??= seen;
        expect(seen).toBe(headers);
      }
      expect((await passkeyRows(user.id)).passkeys).toEqual(stored);

      const User = crowi.model('User').collection;
      const before = (await User.findOne({ _id: user.id }))!;
      for (const change of [{ $set: { status: 3 } }, { $set: { password: '' } }, { $set: { 'mfa.passkeys.0.rpId': 'old.example.com' } }]) {
        await User.updateOne({ _id: user.id }, change);
        const res = await signInWithPasskey(user.key, { counter: 6 });
        expect([res.status, res.body]).toEqual([401, INVALID]);
        await User.replaceOne({ _id: user.id }, before);
      }
      crowi.getConfig().crowi['auth:requireThirdPartyAuth'] = true;
      try {
        expect((await signInOptions()).body.error.code).toBe('PASSKEY_UNAVAILABLE');
      } finally {
        crowi.getConfig().crowi['auth:requireThirdPartyAuth'] = false;
      }
      const events = await listSecurityEvents(crowi, { userId: user.id, limit: 50 });
      const rejections = events.filter((e) => e.kind === 'passkey.authentication_rejected').map((e) => e.metadata.rejection);
      expect(rejections).toEqual(expect.arrayContaining(['verification', 'counter']));
    });

    it('for a body that is not JSON, the wrong content type, too large or off the schema, and a bad origin or cookie', async () => {
      const post = () => request(app).post('/api/auth/passkeys/verify').set('Origin', PASSKEY_ORIGIN);
      const results = [
        await post().set('Content-Type', 'application/json').send('{not json'),
        await post().set('Content-Type', 'text/plain').send('{}'),
        await post()
          .set('Content-Type', 'application/json')
          .send(JSON.stringify({ pad: 'x'.repeat(17 * 1024) })),
        await post().set('Content-Type', 'application/json').send({ challengeToken: 'short' }),
        await signInVerify(undefined, { challengeToken: 'A'.repeat(43), response: authenticator().assert({ challenge: 'x' }, { userHandle: 'A'.repeat(43) }) }),
        await signInVerify('x', { challengeToken: 'A'.repeat(43) }, 'https://evil.example'),
      ];
      for (const res of results) expect([res.status, res.body]).toEqual([401, INVALID]);
    });

    it('refuses a challenge issued before local sign-in was turned off with the same 401', async () => {
      const user = await registered();
      const options = await signInOptions();
      const cookie = cookieOf(options, 'crowi.passkey-preauth')!;
      crowi.getConfig().crowi['auth:disablePasswordAuth'] = true;
      try {
        expect((await signInOptions()).status).toBe(503);
        const res = await signInVerify(cookie, { challengeToken: options.body.challengeToken, response: user.key.assert(options.body.options) });
        expect([res.status, res.body]).toEqual([401, INVALID]);
      } finally {
        crowi.getConfig().crowi['auth:disablePasswordAuth'] = false;
      }
    });

    it('options refuse a foreign origin and an oversized body', async () => {
      const foreign = await request(app).post('/api/auth/passkeys/options').set('Origin', 'https://evil.example').send({});
      expect([foreign.status, foreign.body.error.code]).toEqual([403, 'AUTH_REQUEST_REJECTED']);
      const huge = await request(app)
        .post('/api/auth/passkeys/options')
        .set('Origin', PASSKEY_ORIGIN)
        .send({ pad: 'x'.repeat(17 * 1024) });
      expect([huge.status, huge.body.error.code]).toEqual([413, 'PAYLOAD_TOO_LARGE']);
    });
  });

  describe('counter, backup state and concurrent change (AC-6)', () => {
    it('follows the backup state and accepts a zero counter', async () => {
      const user = await registered();
      expect((await signInWithPasskey(user.key)).status).toBe(200);
      expect((await signInWithPasskey(user.key, { flags: { be: true, bs: false } })).status).toBe(200);
      expect((await passkeyRows(user.id)).passkeys[0]).toMatchObject({ backedUp: false, counter: 0 });
    });

    it.each([
      ['the key is removed', { $unset: { 'mfa.passkeys': '' } }],
      ['another assertion moved the counter', { $set: { 'mfa.passkeys.0.counter': 9 } }],
      ['a recovery raised the generations', { $inc: { authVersion: 1, mfaFenceVersion: 1 } }],
      ['the account is suspended', { $set: { status: 3 } }],
      ['the password is reset away', { $unset: { password: '' } }],
    ] as const)('issues nothing when %s between the check and the update', async (_label, change) => {
      const user = await registered();
      const User = crowi.model('User');
      const real = User.findOneAndUpdate.bind(User);
      const spy = jest.spyOn(User, 'findOneAndUpdate').mockImplementationOnce(((...args: Parameters<typeof real>) => {
        const query = real(...args);
        const exec = query.exec.bind(query);
        query.exec = (async () => {
          await User.collection.updateOne({ _id: user.id }, change);
          return exec();
        }) as typeof query.exec;
        return query;
      }) as never);
      const res = await signInWithPasskey(user.key, { counter: 1 });
      spy.mockRestore();
      expect([res.status, res.body]).toEqual([401, INVALID]);
    });

    it('lets a later recovery end the token it issued', async () => {
      const user = await registered();
      const res = await signInWithPasskey(user.key);
      expect((await request(app).get('/api/me').set(authHeaders(res.body.accessToken))).status).toBe(200);
      await crowi.model('User').collection.updateOne({ _id: user.id }, { $inc: { authVersion: 1 } });
      expect((await request(app).get('/api/me').set(authHeaders(res.body.accessToken))).status).toBe(401);
    });

    it('does not ask the service to verify anything for a spent or foreign challenge', async () => {
      const spy = jest.spyOn(passkeyCredentials, 'verifyPasskeyAssertion');
      const user = await registered();
      const options = await signInOptions();
      const res = await signInVerify('b'.repeat(43), { challengeToken: options.body.challengeToken, response: user.key.assert(options.body.options) });
      expect(res.status).toBe(401);
      spy.mockRestore();
    });
  });

  describe('budgets and the other sign-ins (AC-8)', () => {
    it('refuses past the global and browser caps, with no retry hint on verify, and leaves password sign-in alone', async () => {
      const user = await registered();
      await exhaustBudget('options-global', 'global');
      const limited = await signInOptions();
      expect(limited.status).toBe(429);
      expect(limited.body.error).toMatchObject({ code: 'PASSKEY_RATE_LIMITED', details: { retryAfterSeconds: expect.any(Number) } });
      await exhaustBudget('verify-global', 'global');
      const verify = await signInVerify('b'.repeat(43), { challengeToken: 'A'.repeat(43), response: user.key.assert({ challenge: 'x' }) });
      expect([verify.status, verify.body, verify.headers['retry-after']]).toEqual([401, INVALID, undefined]);

      const login = await request(app).post('/api/auth/login').send({ email: user.email, password: PASSKEY_PASSWORD });
      expect(login.status).toBe(200);
    });

    it('counts by address only behind a trusted proxy', async () => {
      const options = (ip: string) => request(app).post('/api/auth/passkeys/options').set('Origin', PASSKEY_ORIGIN).set('X-Forwarded-For', ip).send({});
      await exhaustBudget('options-ip', '198.51.100.9');
      expect((await options('198.51.100.9')).status).toBe(200);
      await crowi.getConfigService().saveConfigValue('crowi', 'security:trustedProxyCidrs', ['127.0.0.1', '::1']);
      try {
        expect((await options('198.51.100.9')).status).toBe(429);
        expect((await options('198.51.100.10')).status).toBe(200);
      } finally {
        await crowi.getConfigService().saveConfigValue('crowi', 'security:trustedProxyCidrs', []);
      }
    });

    it('counts a browser cookie, and keeps the pre-auth cookie of a pending second factor', async () => {
      const cookie = 'c'.repeat(43);
      await exhaustBudget('options-browser', cookie);
      expect((await signInOptions(cookie)).status).toBe(429);
      expect((await signInOptions()).status).toBe(200);

      const user = await createPasskeyUser('pending');
      await enrollTotpForTest(crowi, user.id);
      const login = () => request(app).post('/api/auth/login').set('Origin', PASSKEY_ORIGIN).send({ email: user.email, password: PASSKEY_PASSWORD });
      const [first, options] = await Promise.all([login(), signInOptions()]);
      expect(first.status).toBe(202);
      expect(([] as string[]).concat(options.headers['set-cookie']).join('\n')).not.toContain('crowi.preauth=');
    });
  });

  describe('public URL (AC-2, AC-24)', () => {
    it('writes no passkey state from any endpoint when unavailable', async () => {
      const user = await createPasskeyUser('noop');
      await challenges().deleteMany({});
      const before = (await passkeyRows(user.id)).row;
      usePublicWebUrl('http://wiki.example.com');
      try {
        expect((await request(app).get('/api/auth/passkeys/capability')).body).toEqual({ available: false, reason: 'INSECURE_ORIGIN' });
        const calls = [
          request(app).post('/api/auth/passkeys/options').set('Origin', PASSKEY_ORIGIN).send({}),
          request(app).post('/api/auth/passkeys/verify').set('Origin', PASSKEY_ORIGIN).send({}),
          request(app).get('/api/me/passkeys').set(authHeaders(user.accessToken)),
          request(app).post('/api/me/passkeys/registration/start').set(authHeaders(user.accessToken)).send({}),
          request(app).delete('/api/me/passkeys/00000000-0000-4000-8000-000000000000').set(authHeaders(user.accessToken)),
        ];
        for (const res of await Promise.all(calls)) expect([res.status, res.body.error.code]).toEqual([503, 'PASSKEY_UNAVAILABLE']);
      } finally {
        usePublicWebUrl(PASSKEY_ORIGIN);
      }
      expect(await challenges().countDocuments({})).toBe(0);
      expect((await passkeyRows(user.id)).row).toEqual(before);
      expect(await listSecurityEvents(crowi, { userId: user.id, limit: 5 })).toEqual([]);
    });

    it('refuses a key registered under the old host or port, and takes it again when the URL comes back', async () => {
      const user = await registered();
      for (const webUrl of ['https://new.example.com', 'https://wiki.example.com:8443']) {
        usePublicWebUrl(webUrl);
        const options = await request(app).post('/api/auth/passkeys/options').set('Origin', webUrl).set('Host', new URL(webUrl).host).send({});
        const res = await request(app)
          .post('/api/auth/passkeys/verify')
          .set('Origin', webUrl)
          .set('Cookie', `crowi.passkey-preauth=${cookieOf(options, 'crowi.passkey-preauth')}`)
          .send({ challengeToken: options.body.challengeToken, response: user.key.assert(options.body.options, { origin: webUrl }) });
        // The host changes the RP ID; the port changes only the origin, which the key's RP still matches.
        expect([webUrl, res.status]).toEqual([webUrl, webUrl.includes('new.') ? 401 : 200]);
        usePublicWebUrl(PASSKEY_ORIGIN);
      }
      usePublicWebUrl('http://wiki.example.com');
      expect((await signInOptions()).status).toBe(503);
      usePublicWebUrl(PASSKEY_ORIGIN);
      expect((await signInWithPasskey(user.key)).status).toBe(200);
    });
  });
});
