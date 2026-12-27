import Debug from 'debug';
import { listSecurityEvents } from 'src/models/security-event';
import { releaseRegistrationIntent } from 'src/service/webauthn-challenge';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { enrollTotpForTest, totpCodeForTest } from 'src/test/mfa-fixtures';
import { withFixedDate } from 'src/test/fixed-date';
import {
  authenticator,
  authorizeRegistration,
  authorizeWithPassword,
  cookieOf,
  createPasskeyUser,
  exhaustBudget,
  finishRegistration,
  PASSKEY_ORIGIN,
  PASSKEY_PASSWORD,
  passkeyRows,
  registerPasskey,
  sessionFor,
  signInWithPasskey,
  startRegistration,
  usePublicWebUrl,
  webCall,
} from 'src/test/passkey-http';
import { clearPasswordSignInSettings, linkIdentity, setPasswordSignInScope, useUsableProviders } from 'src/test/password-sign-in';
import { app, crowi } from 'src/test/setup';
import { authHeaders, cookieAuthHeaders } from 'src/test/test-helpers';
import { claimsOf } from 'src/test/two-factor-http';
import { createJwtUtil } from 'src/util/jwt';
import * as loggerSink from 'src/util/logger-sink';
import request from 'supertest';

const list = (token: string) => webCall('get', '/me/passkeys', token);
const codeOf = (res: request.Response) => res.body.error?.code;
const intentRow = (userId: unknown) => crowi.model('WebAuthnChallenge').collection.findOne({ _id: `registration:${userId}` as never });

describe('/me/passkeys', () => {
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
  });

  beforeEach(() => {
    sendNotice = jest.spyOn(crowi.getMailer(), 'sendPasskeyNotice').mockResolvedValue(undefined);
  });

  afterEach(() => {
    sendNotice.mockRestore();
  });

  afterAll(async () => {
    crowi.federatedAuthPublicUrls = previousUrls;
    await restoreCrowiConfig(crowi, configSnapshot);
  });

  describe('a stolen token pair alone (AC-9)', () => {
    it('gets no creation options and cannot finish, however fresh the tokens', async () => {
      const user = await createPasskeyUser();
      const started = await startRegistration(user.accessToken);
      expect(started.status).toBe(200);
      expect(started.body.options).toBeUndefined();
      expect(started.body.proofOptions).toBeNull();
      const cookie = cookieOf(started, 'crowi.preauth')!;

      const guess = await finishRegistration(user.accessToken, cookie, {
        intentToken: started.body.intentToken,
        authorization: started.body.intentToken,
        response: authenticator().register({ challenge: 'x', user: { id: 'x' } }),
      });
      expect(guess.status).toBe(409);
      expect(codeOf(guess)).toBe('PASSKEY_INTENT_INVALID');

      // The refresh token buys nothing more.
      const refreshed = await request(app).post('/api/auth/refresh').send({ refreshToken: user.refreshToken });
      const again = await startRegistration(refreshed.body.accessToken, cookie);
      expect(again.body.options).toBeUndefined();

      const wrong = await authorizeRegistration(refreshed.body.accessToken, cookie, again.body.intentToken, { kind: 'password', password: 'not the password' });
      expect(codeOf(wrong)).toBe('CURRENT_PASSWORD_INVALID');
      expect(await intentRow(user.id)).toBeNull();
      expect((await passkeyRows(user.id)).passkeys).toEqual([]);
    });

    it('refuses a PAT, an OAuth token, the cookie fallback and a foreign Origin before writing anything', async () => {
      const user = await createPasskeyUser();
      const pat = await request(app)
        .post('/api/me/access-tokens')
        .set(authHeaders(user.accessToken))
        .send({ name: 'pat', scopes: ['profile:write'] });
      const doc = (await crowi.model('User').findById(user.id))!;
      const oauth = createJwtUtil(crowi).signOauthAccessToken({ user: doc, scopes: ['profile:write'], clientId: 'crowi-cli', apiCredentialVersion: 1 });

      for (const token of [pat.body.token, oauth]) {
        const res = await startRegistration(token);
        expect([res.status, codeOf(res)]).toEqual([403, 'FORBIDDEN']);
      }
      expect((await request(app).get('/api/me/passkeys').set(cookieAuthHeaders(user.accessToken))).status).toBe(401);
      for (const origin of ['http://evil.example', 'null']) {
        const res = await request(app).post('/api/me/passkeys/registration/start').set(authHeaders(user.accessToken)).set('Origin', origin).send({});
        expect([res.status, codeOf(res)]).toEqual([403, 'AUTH_REQUEST_REJECTED']);
      }
      const noOrigin = await request(app).post('/api/me/passkeys/registration/start').set(authHeaders(user.accessToken)).send({});
      expect(noOrigin.status).toBe(403);
      expect((await request(app).get('/api/me/passkeys').set(authHeaders(user.accessToken))).status).toBe(200);
      expect(await intentRow(user.id)).toBeNull();
    });
  });

  describe('password proof (AC-10)', () => {
    it('authorizes an account without two-factor on the password alone', async () => {
      const user = await createPasskeyUser();
      const { options } = await authorizeWithPassword(user.accessToken);
      expect(options).toMatchObject({ attestation: 'none', authenticatorSelection: { residentKey: 'required', userVerification: 'required' } });
      expect(options.pubKeyCredParams.map((p: { alg: number }) => p.alg)).toEqual([-7, -257, -8]);
      expect((await passkeyRows(user.id)).row.mfa.passkeyUserHandle).toBe(options.user.id);
    });

    it('asks a two-factor account for a code, spends it, and refuses it a second time', async () => {
      const user = await createPasskeyUser();
      const { secret, backupCodes } = await enrollTotpForTest(crowi, user.id);
      const session = await sessionFor(user.id, { amr: ['pwd', 'otp'] });

      const started = await startRegistration(session.accessToken);
      expect(started.body.totpEnabled).toBe(true);
      const bare = await authorizeRegistration(session.accessToken, cookieOf(started, 'crowi.preauth')!, started.body.intentToken, {
        kind: 'password',
        password: PASSKEY_PASSWORD,
      });
      expect(codeOf(bare)).toBe('TWO_FACTOR_CONFIRMATION_REQUIRED');

      const code = await totpCodeForTest(secret, new Date());
      const { cookie: browser } = await authorizeWithPassword(session.accessToken, { method: 'totp', code });
      const prove = async (factor: { method: 'totp' | 'backup_code'; code: string }) => {
        const next = await startRegistration(session.accessToken, browser);
        return authorizeRegistration(session.accessToken, cookieOf(next, 'crowi.preauth')!, next.body.intentToken, {
          kind: 'password',
          password: PASSKEY_PASSWORD,
          factor,
        });
      };
      expect(codeOf(await prove({ method: 'totp', code }))).toBe('TWO_FACTOR_CODE_INVALID');
      expect((await prove({ method: 'backup_code', code: backupCodes[0] })).status).toBe(200);
      expect(codeOf(await prove({ method: 'backup_code', code: backupCodes[0] }))).toBe('TWO_FACTOR_CODE_INVALID');
    });

    it('counts every proof against the account, without Redis', async () => {
      const user = await createPasskeyUser();
      const redis = crowi.redis;
      crowi.redis = null;
      try {
        await withFixedDate(async () => {
          for (let i = 0; i < 10; i += 1) {
            const started = await startRegistration(user.accessToken);
            const res = await authorizeRegistration(user.accessToken, cookieOf(started, 'crowi.preauth')!, started.body.intentToken, {
              kind: 'password',
              password: 'wrong password',
            });
            expect(codeOf(res)).toBe('CURRENT_PASSWORD_INVALID');
          }
          const started = await startRegistration(user.accessToken);
          const res = await authorizeRegistration(user.accessToken, cookieOf(started, 'crowi.preauth')!, started.body.intentToken, {
            kind: 'password',
            password: PASSKEY_PASSWORD,
          });
          expect(res.status).toBe(429);
          expect(res.body.error).toMatchObject({ code: 'PASSKEY_RATE_LIMITED', details: { retryAfterSeconds: expect.any(Number) } });
        });
      } finally {
        crowi.redis = redis;
      }
    });

    it('writes nothing when the password changes or the account is suspended between the check and the change', async () => {
      const interrupt = async (userId: unknown, change: Record<string, unknown>) => {
        await crowi.model('User').collection.updateOne({ _id: userId as never }, change);
      };
      for (const change of [{ $inc: { authVersion: 1, mfaFenceVersion: 1 } }, { $set: { status: 3 } }]) {
        const user = await createPasskeyUser();
        const ceremony = await authorizeWithPassword(user.accessToken);
        await interrupt(user.id, change);
        const res = await finishRegistration(user.accessToken, ceremony.cookie, {
          intentToken: ceremony.intentToken,
          authorization: ceremony.authorization,
          response: authenticator().register(ceremony.options),
        });
        expect([401, 403]).toContain(res.status);
        expect((await passkeyRows(user.id)).passkeys).toEqual([]);
      }

      // Between the middleware's check and the commit itself.
      const user = await createPasskeyUser();
      const ceremony = await authorizeWithPassword(user.accessToken);
      const User = crowi.model('User');
      const real = User.findOneAndUpdate.bind(User);
      const spy = jest.spyOn(User, 'findOneAndUpdate').mockImplementationOnce(((...args: Parameters<typeof real>) => {
        const query = real(...args);
        const exec = query.exec.bind(query);
        query.exec = (async () => {
          await interrupt(user.id, { $inc: { mfaFenceVersion: 1 } });
          return exec();
        }) as typeof query.exec;
        return query;
      }) as never);
      const res = await finishRegistration(user.accessToken, ceremony.cookie, {
        intentToken: ceremony.intentToken,
        authorization: ceremony.authorization,
        response: authenticator().register(ceremony.options),
      });
      spy.mockRestore();
      expect([res.status, codeOf(res)]).toEqual([409, 'PASSKEY_INTENT_INVALID']);
      expect((await passkeyRows(user.id)).passkeys).toEqual([]);
    });

    it('writes nothing when the password changes while the proof is being checked', async () => {
      const user = await createPasskeyUser();
      const started = await startRegistration(user.accessToken);
      const User = crowi.model('User');
      const real = User.updateOne.bind(User);
      const spy = jest.spyOn(User, 'updateOne').mockImplementationOnce(((...args: Parameters<typeof real>) => {
        const run = async () => {
          await User.collection.updateOne({ _id: user.id }, { $inc: { authVersion: 1 } });
          return real(...args);
        };
        return run() as never;
      }) as never);
      const res = await authorizeRegistration(user.accessToken, cookieOf(started, 'crowi.preauth')!, started.body.intentToken, {
        kind: 'password',
        password: PASSKEY_PASSWORD,
      });
      spy.mockRestore();
      expect([res.status, codeOf(res)]).toEqual([409, 'PASSKEY_INTENT_INVALID']);
      expect((await passkeyRows(user.id)).row.mfa?.passkeyUserHandle).toBeUndefined();
      expect(await intentRow(user.id)).toBeNull();
    });
  });

  describe('proof with an existing passkey (AC-11)', () => {
    it('authorizes with the account’s own key, and refuses another account’s, a new key and a foreign signature', async () => {
      const user = await createPasskeyUser();
      const first = await registerPasskey(user.accessToken);
      const other = await createPasskeyUser();
      const otherKey = (await registerPasskey(other.accessToken)).key;

      const attempt = async (respond: (options: { challenge: string }) => ReturnType<typeof first.key.assert>) => {
        const started = await startRegistration(first.accessToken);
        expect(started.body.proofOptions).toMatchObject({ userVerification: 'required', allowCredentials: [] });
        return authorizeRegistration(first.accessToken, cookieOf(started, 'crowi.preauth')!, started.body.intentToken, {
          kind: 'passkey',
          response: respond(started.body.proofOptions),
        });
      };

      const before = (await passkeyRows(user.id)).passkeys;
      for (const respond of [
        (o: { challenge: string }) => otherKey.assert(o),
        (o: { challenge: string }) => authenticator().assert(o, { userHandle: first.key.userHandle }),
        (o: { challenge: string }) => first.key.assert(o, { signer: authenticator() }),
        () => first.key.assert({ challenge: 'another-challenge' }),
      ]) {
        const res = await attempt(respond);
        expect([res.status, codeOf(res)]).toEqual([409, 'PASSKEY_INTENT_INVALID']);
        expect(res.body.options).toBeUndefined();
      }
      expect((await passkeyRows(user.id)).passkeys).toEqual(before);

      const ok = await attempt((o) => first.key.assert(o));
      expect(ok.status).toBe(200);
      expect(ok.body.options.excludeCredentials).toEqual([expect.objectContaining({ id: first.key.credentialId })]);
    });
  });

  describe('registration ceremony (AC-12)', () => {
    it.each(['ES256', 'RS256', 'EdDSA'] as const)('stores a %s key that then signs in', async (algorithm) => {
      const user = await createPasskeyUser();
      const { key, res } = await registerPasskey(user.accessToken, authenticator({ algorithm }), '  Laptop ');
      expect(res.body.passkeys).toEqual([expect.objectContaining({ name: 'Laptop', rpId: 'wiki.example.com', usableHere: true, lastUsedAt: null })]);
      const signedIn = await signInWithPasskey(key);
      expect(signedIn.status).toBe(200);
      expect(claimsOf(signedIn.body.accessToken)).toMatchObject({ amr: ['webauthn'] });
    });

    it('refuses a ceremony that lacks presence, verification, the right origin, RP, challenge, algorithm or attestation', async () => {
      const user = await createPasskeyUser();
      const cases: Parameters<ReturnType<typeof authenticator>['register']>[1][] = [
        { flags: { up: false } },
        { flags: { uv: false } },
        { origin: 'https://evil.example' },
        { rpId: 'evil.example' },
        { challenge: 'bm90LXRoZS1jaGFsbGVuZ2U' },
        { crossOrigin: true },
        { type: 'webauthn.get' },
        { fmt: 'packed', x5c: true },
        { fmt: 'fido-u2f' },
        { flags: { be: false, bs: true } },
      ];
      for (const overrides of cases) {
        const ceremony = await authorizeWithPassword(user.accessToken);
        const res = await finishRegistration(user.accessToken, ceremony.cookie, {
          intentToken: ceremony.intentToken,
          authorization: ceremony.authorization,
          response: authenticator().register(ceremony.options, overrides),
        });
        expect([JSON.stringify(overrides), res.status, codeOf(res)]).toEqual([JSON.stringify(overrides), 400, 'PASSKEY_INVALID']);
        await crowi.model('WebAuthnChallenge').deleteMany({ kind: 'budget' });
      }
      const ceremony = await authorizeWithPassword(user.accessToken);
      const unsupported = await finishRegistration(user.accessToken, ceremony.cookie, {
        intentToken: ceremony.intentToken,
        authorization: ceremony.authorization,
        response: authenticator({ algorithm: 'ES384' }).register(ceremony.options),
      });
      expect([unsupported.status, codeOf(unsupported)]).toEqual([400, 'PASSKEY_INVALID']);
      expect((await passkeyRows(user.id)).passkeys).toEqual([]);
    });

    it('accepts the self attestation without a certificate chain, and does not keep a transport it does not know', async () => {
      const user = await createPasskeyUser();
      const ceremony = await authorizeWithPassword(user.accessToken);
      const key = authenticator();
      const res = await finishRegistration(user.accessToken, ceremony.cookie, {
        intentToken: ceremony.intentToken,
        authorization: ceremony.authorization,
        response: key.register(ceremony.options, { fmt: 'packed', transports: ['internal', 'quantum-link'] }),
      });
      expect(res.status).toBe(200);
      expect((await passkeyRows(user.id)).passkeys[0].transports).toEqual(['internal']);
      expect((await signInWithPasskey(key)).status).toBe(200);
    });

    it('keeps the authorization through a schema error and burns it on a failed verification', async () => {
      const user = await createPasskeyUser();
      const ceremony = await authorizeWithPassword(user.accessToken);
      const body = { intentToken: ceremony.intentToken, authorization: ceremony.authorization };
      const malformed = await webCall('post', '/me/passkeys/registration/finish', user.accessToken, ceremony.cookie).send({ ...body, response: {} });
      expect(malformed.status).toBe(400);
      expect(codeOf(malformed)).toBe('VALIDATION_ERROR');
      const huge = await webCall('post', '/me/passkeys/registration/finish', user.accessToken, ceremony.cookie).send({ pad: 'x'.repeat(17 * 1024) });
      expect(huge.status).toBe(413);

      const bad = await finishRegistration(user.accessToken, ceremony.cookie, {
        ...body,
        response: authenticator().register(ceremony.options, { flags: { uv: false } }),
      });
      expect(codeOf(bad)).toBe('PASSKEY_INVALID');
      const retry = await finishRegistration(user.accessToken, ceremony.cookie, { ...body, response: authenticator().register(ceremony.options) });
      expect(codeOf(retry)).toBe('PASSKEY_INTENT_INVALID');
    });
  });

  describe('the registration slot (AC-13)', () => {
    it('excludes stored keys, refuses a duplicate credential and keeps the existing one', async () => {
      const user = await createPasskeyUser();
      const first = await registerPasskey(user.accessToken);
      const ceremony = await authorizeWithPassword(first.accessToken);
      expect(ceremony.options.excludeCredentials.map((c: { id: string }) => c.id)).toEqual([first.key.credentialId]);
      const res = await finishRegistration(first.accessToken, ceremony.cookie, {
        intentToken: ceremony.intentToken,
        authorization: ceremony.authorization,
        response: authenticator({ credentialId: first.key.credentialIdBytes }).register(ceremony.options),
      });
      expect([res.status, codeOf(res)]).toEqual([409, 'PASSKEY_DUPLICATE']);

      // The same credential on another account is stopped by the unique index.
      const other = await createPasskeyUser();
      const theirs = await authorizeWithPassword(other.accessToken);
      const clash = await finishRegistration(other.accessToken, theirs.cookie, {
        intentToken: theirs.intentToken,
        authorization: theirs.authorization,
        response: authenticator({ credentialId: first.key.credentialIdBytes }).register(theirs.options),
      });
      expect([clash.status, codeOf(clash)]).toEqual([409, 'PASSKEY_DUPLICATE']);
      expect((await passkeyRows(user.id)).passkeys).toHaveLength(1);
      expect((await signInWithPasskey(first.key)).status).toBe(200);
    });

    it('holds at most ten', async () => {
      const user = await createPasskeyUser();
      const stored = Array.from({ length: 10 }, (_, i) => ({ id: `id-${i}`, credentialId: `cred-${user.id}-${i}`, rpId: 'old.example.com', name: `${i}` }));
      await crowi.model('User').collection.updateOne({ _id: user.id }, { $set: { 'mfa.passkeys': stored } });
      const res = await startRegistration(user.accessToken);
      expect([res.status, codeOf(res)]).toEqual([409, 'PASSKEY_LIMIT_REACHED']);
    });

    it('replaces a waiting slot, refuses while one is being verified, and survives a token refresh', async () => {
      const user = await createPasskeyUser();
      const first = await startRegistration(user.accessToken);
      const cookie = cookieOf(first, 'crowi.preauth')!;
      const second = await startRegistration(user.accessToken, cookie);
      expect(second.status).toBe(200);
      const stale = await authorizeRegistration(user.accessToken, cookie, first.body.intentToken, { kind: 'password', password: PASSKEY_PASSWORD });
      expect(codeOf(stale)).toBe('PASSKEY_INTENT_INVALID');

      // The same intent goes on with a refreshed access token.
      const refreshed = await request(app).post('/api/auth/refresh').send({ refreshToken: user.refreshToken });
      const authorized = await authorizeRegistration(refreshed.body.accessToken, cookie, second.body.intentToken, {
        kind: 'password',
        password: PASSKEY_PASSWORD,
      });
      expect(authorized.status).toBe(200);
      const finish = (token: string) =>
        finishRegistration(token, cookie, {
          intentToken: second.body.intentToken,
          authorization: authorized.body.authorization,
          response: authenticator().register(authorized.body.options),
        });

      // Another sign-in of the same account is a different session.
      const elsewhere = await sessionFor(user.id, { authTime: Math.floor(Date.now() / 1000) - 60 });
      expect(codeOf(await finish(elsewhere.accessToken))).toBe('PASSKEY_INTENT_INVALID');
      const finished = await finish(refreshed.body.accessToken);
      expect(finished.status).toBe(200);

      // Adding the key moved the session generation; a slot opened after it cancels with a refreshed token too.
      const third = await startRegistration(finished.body.accessToken, cookie);
      const again = await request(app).post('/api/auth/refresh').send({ refreshToken: finished.body.refreshToken });
      const cancelled = await webCall('post', '/me/passkeys/registration/cancel', again.body.accessToken, cookie).send({ intentToken: third.body.intentToken });
      expect(cancelled.status).toBe(204);
      expect(await intentRow(user.id)).toBeNull();
      const fourth = await startRegistration(finished.body.accessToken, cookie);

      await crowi.model('WebAuthnChallenge').collection.updateOne({ _id: `registration:${user.id}` as never }, { $set: { phase: 'completing' } });
      const busy = await startRegistration(finished.body.accessToken, cookie);
      expect([busy.status, codeOf(busy)]).toEqual([409, 'PASSKEY_REGISTRATION_ACTIVE']);
      const cancelBusy = await webCall('post', '/me/passkeys/registration/cancel', finished.body.accessToken, cookie).send({
        intentToken: fourth.body.intentToken,
      });
      expect(codeOf(cancelBusy)).toBe('PASSKEY_REGISTRATION_ACTIVE');
    });

    it('lets another browser replace a slot still waiting for the proof, but not one already authorized', async () => {
      const user = await createPasskeyUser();
      const first = await startRegistration(user.accessToken);
      const other = await startRegistration(user.accessToken, 'B'.repeat(43));
      expect(other.status).toBe(200);
      const stale = await authorizeRegistration(user.accessToken, cookieOf(first, 'crowi.preauth')!, first.body.intentToken, {
        kind: 'password',
        password: PASSKEY_PASSWORD,
      });
      expect(codeOf(stale)).toBe('PASSKEY_INTENT_INVALID');

      const ceremony = await authorizeWithPassword(user.accessToken);
      const elsewhere = await startRegistration(user.accessToken, 'B'.repeat(43));
      expect([elsewhere.status, codeOf(elsewhere)]).toEqual([409, 'PASSKEY_REGISTRATION_ACTIVE']);
      // The same browser starting over, as after a reload.
      expect((await startRegistration(user.accessToken, ceremony.cookie)).status).toBe(200);
    });

    it('cancels its own slot only, and an expired one authorizes nothing', async () => {
      const user = await createPasskeyUser();
      const ceremony = await authorizeWithPassword(user.accessToken);
      const cancel = (cookie: string, intentToken = ceremony.intentToken) =>
        webCall('post', '/me/passkeys/registration/cancel', user.accessToken, cookie).send({ intentToken });
      expect(codeOf(await cancel('A'.repeat(43)))).toBe('PASSKEY_INTENT_INVALID');
      expect((await cancel(ceremony.cookie)).status).toBe(204);
      expect((await cancel(ceremony.cookie)).status).toBe(204);
      expect(await intentRow(user.id)).toBeNull();

      const next = await authorizeWithPassword(user.accessToken);
      await crowi
        .model('WebAuthnChallenge')
        .collection.updateOne({ _id: `registration:${user.id}` as never }, { $set: { expiresAt: new Date(Date.now() - 1) } });
      const res = await finishRegistration(user.accessToken, next.cookie, {
        intentToken: next.intentToken,
        authorization: next.authorization,
        response: authenticator().register(next.options),
      });
      expect(codeOf(res)).toBe('PASSKEY_INTENT_INVALID');
    });

    it('never lets a late release remove a newer slot', async () => {
      const user = await createPasskeyUser();
      await startRegistration(user.accessToken);
      expect(await releaseRegistrationIntent(crowi, { userId: user.id, intentId: 'an-older-intent' })).toBe(false);
      expect(await intentRow(user.id)).not.toBeNull();
    });
  });

  describe('sessions, management and recovery (AC-14 to AC-16, AC-22)', () => {
    it('moves the session generation on add and remove, keeps the assurance and the API credentials, not on rename', async () => {
      const user = await createPasskeyUser();
      const pat = await request(app)
        .post('/api/me/access-tokens')
        .set(authHeaders(user.accessToken))
        .send({ name: 'pat', scopes: ['profile:read'] });
      const added = await registerPasskey(user.accessToken);
      const claims = claimsOf(added.accessToken) as { av: number; amr: string[]; authTime: number };
      expect(claims).toMatchObject({ av: 1, amr: ['pwd'], authTime: user.authTime });
      expect((await request(app).get('/api/me').set(authHeaders(user.accessToken))).status).toBe(401);
      expect((await request(app).get('/api/me').set(authHeaders(pat.body.token))).status).toBe(200);
      expect(sendNotice).toHaveBeenCalledWith(user.email, expect.anything(), 'added');

      const listed = await list(added.accessToken);
      expect(listed.body).toMatchObject({ hasPassword: true, totpEnabled: false, capability: { available: true } });
      const [summary] = listed.body.passkeys;
      expect(Object.keys(summary).sort()).toEqual(['createdAt', 'id', 'lastUsedAt', 'name', 'rpId', 'usableHere']);
      expect(JSON.stringify(listed.body)).not.toContain(added.key.credentialId);

      const renamed = await webCall('patch', `/me/passkeys/${summary.id}`, added.accessToken).send({ name: 'Phone' });
      expect(renamed.body).toMatchObject({ id: summary.id, name: 'Phone' });
      expect((await passkeyRows(user.id)).row.authVersion).toBe(1);

      const removed = await webCall('delete', `/me/passkeys/${summary.id}`, added.accessToken);
      expect(removed.status).toBe(200);
      expect(removed.body.passkeys).toEqual([]);
      expect(claimsOf(removed.body.accessToken)).toMatchObject({ av: 2, amr: ['pwd'], authTime: user.authTime });
      expect((await request(app).get('/api/me').set(authHeaders(added.accessToken))).status).toBe(401);
      expect(sendNotice).toHaveBeenCalledWith(user.email, expect.anything(), 'removed');
      // The handle outlives the last key.
      expect((await passkeyRows(user.id)).row.mfa.passkeyUserHandle).toBe(added.key.userHandle);

      const missing = await webCall('delete', `/me/passkeys/${summary.id}`, removed.body.accessToken);
      expect([missing.status, codeOf(missing)]).toEqual([404, 'PASSKEY_NOT_FOUND']);
      const events = await listSecurityEvents(crowi, { userId: user.id, limit: 10 });
      expect(events.map((e) => e.kind)).toEqual(expect.arrayContaining(['passkey.registered', 'passkey.renamed', 'passkey.removed']));
    });

    it('asks for a recent local sign-in to rename or remove', async () => {
      const user = await createPasskeyUser();
      const added = await registerPasskey(user.accessToken);
      const [{ id }] = added.res.body.passkeys;
      const now = Math.floor(Date.now() / 1000);
      const stale = [
        { amr: ['pwd'], authTime: now - 400 },
        { amr: ['recovery'], authTime: now },
        { amr: ['ext'], authTime: now },
        { amr: ['activation'], authTime: now },
        { amr: ['invite'], authTime: now },
      ];
      for (const claims of stale) {
        const session = await sessionFor(user.id, claims);
        const res = await webCall('delete', `/me/passkeys/${id}`, session.accessToken);
        expect([claims.amr, res.status, codeOf(res)]).toEqual([claims.amr, 409, 'PASSKEY_RECENT_AUTH_REQUIRED']);
      }
      // The fixture replaces the whole of `mfa`, so the keys are put back.
      const { row } = await passkeyRows(user.id);
      await enrollTotpForTest(crowi, user.id);
      await crowi
        .model('User')
        .collection.updateOne(
          { _id: user.id },
          { $set: { 'mfa.passkeys': row.mfa.passkeys, 'mfa.passkeyUserHandle': row.mfa.passkeyUserHandle, mfaFenceVersion: row.mfaFenceVersion } },
        );
      const pwdOnly = await sessionFor(user.id, { amr: ['pwd'] });
      expect(codeOf(await webCall('patch', `/me/passkeys/${id}`, pwdOnly.accessToken).send({ name: 'x' }))).toBe('PASSKEY_RECENT_AUTH_REQUIRED');
      const assured = await sessionFor(user.id, { amr: ['pwd', 'otp'] });
      expect((await webCall('patch', `/me/passkeys/${id}`, assured.accessToken).send({ name: 'x' })).status).toBe(200);
      const passkeySession = await sessionFor(user.id, { amr: ['webauthn'] });
      expect((await webCall('delete', `/me/passkeys/${id}`, passkeySession.accessToken)).status).toBe(200);
    });

    it('keeps another public URL’s key listed and removable, and ignores the retired v1 sign-in keys', async () => {
      const user = await createPasskeyUser();
      const added = await registerPasskey(user.accessToken);
      await crowi.model('User').collection.updateOne({ _id: user.id }, { $set: { 'mfa.passkeys.0.rpId': 'old.example.com' } });
      const [summary] = (await list(added.accessToken)).body.passkeys;
      expect(summary).toMatchObject({ rpId: 'old.example.com', usableHere: false });
      expect((await signInWithPasskey(added.key)).status).toBe(401);

      crowi.getConfig().crowi['auth:disablePasswordAuth'] = true;
      crowi.getConfig().crowi['auth:requireThirdPartyAuth'] = true;
      try {
        const listed = await list(added.accessToken);
        expect(listed.body).not.toHaveProperty('localSignInAllowed');
        expect(listed.body).toMatchObject({ capability: { available: true }, passkeys: [{ id: summary.id }] });
        expect((await webCall('patch', `/me/passkeys/${summary.id}`, added.accessToken).send({ name: 'Kept' })).status).toBe(200);
        expect((await startRegistration(added.accessToken)).status).toBe(200);
        expect((await webCall('delete', `/me/passkeys/${summary.id}`, added.accessToken)).status).toBe(200);
      } finally {
        delete crowi.getConfig().crowi['auth:disablePasswordAuth'];
        delete crowi.getConfig().crowi['auth:requireThirdPartyAuth'];
      }
    });

    it('keeps the keys through a password change, a logout and a failed reset (R1 to R3, R7)', async () => {
      const user = await createPasskeyUser();
      const added = await registerPasskey(user.accessToken);
      const changed = await request(app)
        .put('/api/me/password')
        .set(authHeaders(added.accessToken))
        .send({ oldPassword: PASSKEY_PASSWORD, newPassword: 'Another-passw0rd!', newPasswordConfirm: 'Another-passw0rd!' });
      expect(changed.status).toBe(200);
      const logout = await request(app).post('/api/auth/logout').set(authHeaders(changed.body.accessToken)).send({});
      expect(([] as string[]).concat(logout.headers['set-cookie']).join('\n')).toContain('crowi.passkey-preauth=;');
      await request(app).post('/api/auth/forgot-password').send({ email: user.email });
      await request(app).get('/api/auth/reset-password?token=not-a-token');
      expect((await passkeyRows(user.id)).passkeys).toHaveLength(1);
      expect((await signInWithPasskey(added.key)).status).toBe(200);
    });

    it('succeeds when the audit write and the mail both fail, and logs no secret', async () => {
      const user = await createPasskeyUser();
      sendNotice.mockRejectedValue(new Error('smtp down'));
      const Model = (await import('mongoose')).default.model('SecurityEvent');
      const create = jest.spyOn(Model, 'create').mockRejectedValue(new Error('audit down') as never);
      // Both ways the server writes a line: the structured logger's sink and the `debug` namespaces.
      const lines: string[] = [];
      const sink = jest.spyOn(loggerSink, 'write').mockImplementation((record) => void lines.push(JSON.stringify(record)));
      const namespaces = Debug.disable();
      const debugLog = Debug.log;
      Debug.enable('crowi:*');
      Debug.log = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
      let added: Awaited<ReturnType<typeof registerPasskey>>;
      try {
        added = await registerPasskey(user.accessToken);
      } finally {
        Debug.log = debugLog;
        Debug.disable();
        Debug.enable(namespaces);
        sink.mockRestore();
        create.mockRestore();
      }
      const output = lines.join('\n');
      expect(added.res.status).toBe(200);
      // The capture is not empty: both failures wrote a line.
      expect(output).toContain('failed to send passkey notice');
      expect(output).toMatch(/failed to append .* passkey\.registered/);
      for (const secret of [added.key.credentialId, added.key.userHandle, PASSKEY_PASSWORD, added.accessToken]) expect(output).not.toContain(secret);
    });

    it('answers 503 from the settings routes when the public URL cannot carry passkeys', async () => {
      const user = await createPasskeyUser();
      usePublicWebUrl('http://wiki.example.com');
      try {
        for (const res of [await list(user.accessToken), await startRegistration(user.accessToken)]) {
          expect([res.status, codeOf(res)]).toEqual([503, 'PASSKEY_UNAVAILABLE']);
        }
      } finally {
        usePublicWebUrl(PASSKEY_ORIGIN);
      }
    });

    it('limits how often a slot can be started', async () => {
      const user = await createPasskeyUser();
      await exhaustBudget('register-start', String(user.id));
      expect((await startRegistration(user.accessToken)).status).toBe(429);
    });
  });
});

describe('/me/passkeys while password sign-in is for administrators only', () => {
  let previousUrls: typeof crowi.federatedAuthPublicUrls;
  const setupSession = async (userId: Parameters<typeof sessionFor>[0]) => sessionFor(userId, { amr: ['pwd', 'password_setup'] });

  beforeAll(() => {
    previousUrls = crowi.federatedAuthPublicUrls;
  });

  beforeEach(async () => {
    usePublicWebUrl(PASSKEY_ORIGIN);
    useUsableProviders('zeta');
    await setPasswordSignInScope('admins-only');
    jest.spyOn(crowi.getMailer(), 'sendPasskeyNotice').mockResolvedValue(undefined);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await clearPasswordSignInSettings();
  });

  afterAll(() => {
    crowi.federatedAuthPublicUrls = previousUrls;
  });

  it('replaces a setup session with an ordinary passkey one once a passkey is registered', async () => {
    const user = await createPasskeyUser();
    const session = await setupSession(user.id);
    const added = await registerPasskey(session.accessToken);
    expect(claimsOf(added.accessToken)).toMatchObject({ amr: ['webauthn'] });
  });

  it('asks a two-factor account for a code before a setup session can register', async () => {
    const user = await createPasskeyUser();
    const { backupCodes } = await enrollTotpForTest(crowi, user.id);
    const session = await setupSession(user.id);

    const started = await startRegistration(session.accessToken);
    const bare = await authorizeRegistration(session.accessToken, cookieOf(started, 'crowi.preauth')!, started.body.intentToken, {
      kind: 'password',
      password: PASSKEY_PASSWORD,
    });
    expect([bare.status, codeOf(bare)]).toEqual([409, 'TWO_FACTOR_CONFIRMATION_REQUIRED']);

    const proven = await authorizeWithPassword(session.accessToken, { method: 'backup_code', code: backupCodes[0] });
    const res = await finishRegistration(session.accessToken, proven.cookie, {
      intentToken: proven.intentToken,
      authorization: proven.authorization,
      response: authenticator().register(proven.options),
    });
    expect(res.status).toBe(200);
    expect(claimsOf(res.body.accessToken)).toMatchObject({ amr: ['webauthn'] });
  });

  it('refuses to remove the passkey that is the only way in, and removes it once an external account is linked', async () => {
    const user = await createPasskeyUser();
    const added = await registerPasskey(user.accessToken);
    const [{ id }] = added.res.body.passkeys;

    const refused = await webCall('delete', `/me/passkeys/${id}`, added.accessToken);
    expect([refused.status, codeOf(refused)]).toEqual([409, 'LAST_SIGN_IN_METHOD_REQUIRED']);
    expect((await passkeyRows(user.id)).passkeys).toHaveLength(1);

    await linkIdentity(user.id, 'zeta');
    expect((await webCall('delete', `/me/passkeys/${id}`, added.accessToken)).status).toBe(200);
  });
});
