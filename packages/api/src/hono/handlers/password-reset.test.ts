process.env.WS_TOKEN_SECRET = process.env.WS_TOKEN_SECRET ?? 'test-ws-token-secret-base64-32bytes-=';

import crypto from 'node:crypto';

import type { Types } from 'mongoose';
import request from 'supertest';
import { app, crowi, Fixture } from 'src/test/setup';
import { listSecurityEvents } from 'src/models/security-event';
import type { UserDocument } from 'src/models/user';
import { enrollTotpForTest, totpCodeForTest } from 'src/test/mfa-fixtures';
import { PASSKEY_ORIGIN, PASSKEY_RP_ID, usePublicWebUrl } from 'src/test/passkey-http';
import { clearPasswordSignInSettings, linkIdentity, setPasswordSignInScope, useUsableProviders } from 'src/test/password-sign-in';
import { BAD_ORIGINS, claimsOf, ORIGIN, preauthCookie, userRow, verifySecondFactor, withOrigin } from 'src/test/two-factor-http';
import { createJwtUtil } from 'src/util/jwt';
import { createMailTokenUtil } from 'src/util/mail-token';

const jsonHeaders = { 'Content-Type': 'application/json' };

const createActiveUser = async (email: string): Promise<UserDocument> => {
  const User = crowi.model('User');
  const [user] = (await Fixture.generate('User', [
    { name: 'PW User', username: `pw_${Date.now()}_${Math.floor(Math.random() * 1e6)}`, email },
  ])) as UserDocument[];
  user.status = User.STATUS_ACTIVE;
  user.setPassword('original-password');
  await user.save();
  return user;
};

/**
 * Mint a reset link exactly the way `forgot-password` does — including the
 * `resetGeneration` binding that makes it single-use.
 */
const resetTokenFor = (user: UserDocument, email: string): string =>
  createMailTokenUtil().signMailToken({
    purpose: 'reset',
    userId: user._id.toString(),
    email,
    resetGeneration: user.passwordResetGeneration ?? 0,
  }).token;

describe('Routes /api/auth password reset (Hono)', () => {
  // `/auth/login` answers 503 until the application is installed.
  beforeAll(async () => {
    await crowi.model('Config').applicationInstall();
    await crowi.getConfigService().load();
  });

  describe('POST /api/auth/forgot-password', () => {
    it('returns 200 for an existing account', async () => {
      await createActiveUser('exists@example.com');
      const res = await request(app).post('/api/auth/forgot-password').set(jsonHeaders).send({ email: 'exists@example.com' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });
    });

    it('returns 200 for an unknown account (anti-enumeration)', async () => {
      const res = await request(app).post('/api/auth/forgot-password').set(jsonHeaders).send({ email: 'nobody@example.com' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });
    });
  });

  describe('GET /api/auth/reset-password', () => {
    it('validates a good token', async () => {
      const user = await createActiveUser('validate@example.com');
      const token = resetTokenFor(user, 'validate@example.com');
      const res = await request(app).get('/api/auth/reset-password').query({ token });
      expect(res.status).toBe(200);
    });

    it('rejects a bad token with 401', async () => {
      const res = await request(app).get('/api/auth/reset-password').query({ token: 'nope' });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_RESET_TOKEN');
    });

    it('rejects a token minted for an address the account no longer uses', async () => {
      // Mirrors the POST's binding check so the reset form is not shown for
      // a link the POST would only reject after a password has been typed.
      const user = await createActiveUser('validate-old@example.com');
      const token = resetTokenFor(user, 'validate-old@example.com');

      user.email = 'validate-new@example.com';
      await user.save();

      const res = await request(app).get('/api/auth/reset-password').query({ token });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_RESET_TOKEN');
    });
  });

  describe('POST /api/auth/reset-password', () => {
    it('sets a new password and signs the user in', async () => {
      const user = await createActiveUser('reset@example.com');
      const token = resetTokenFor(user, 'reset@example.com');

      const res = await request(app).post('/api/auth/reset-password').set(jsonHeaders).send({ token, password: 'brand-new-pw' });
      expect(res.status).toBe(200);
      expect(res.body.accessToken).toBeTruthy();
      expect(res.body.refreshToken).toBeTruthy();

      // The stored password is the new one (password is select:false).
      const User = crowi.model('User');
      const reloaded = await User.findById(user._id).select('+password');
      expect(reloaded?.isPasswordValid('brand-new-pw')).toBe(true);
      expect(reloaded?.isPasswordValid('original-password')).toBe(false);
      expect(reloaded?.emailConfirmedAt?.getTime()).toBeGreaterThan(Date.now() - 60_000);
    });

    it('rejects an invalid token with 401', async () => {
      const res = await request(app).post('/api/auth/reset-password').set(jsonHeaders).send({ token: 'bogus', password: 'whatever123' });
      expect(res.status).toBe(401);
    });

    it('is single-use: the same token cannot be replayed', async () => {
      const user = await createActiveUser('replay@example.com');
      const token = resetTokenFor(user, 'replay@example.com');

      const first = await request(app).post('/api/auth/reset-password').set(jsonHeaders).send({ token, password: 'owner-chosen-pw' });
      expect(first.status).toBe(200);

      // Same token, still inside its 1h TTL: whoever got hold of the link
      // afterwards must not be able to take the account over.
      const second = await request(app).post('/api/auth/reset-password').set(jsonHeaders).send({ token, password: 'attacker-pw' });
      expect(second.status).toBe(401);
      expect(second.body.accessToken).toBeUndefined();

      const User = crowi.model('User');
      const reloaded = await User.findById(user._id).select('+password');
      expect(reloaded?.isPasswordValid('owner-chosen-pw')).toBe(true);
      expect(reloaded?.isPasswordValid('attacker-pw')).toBe(false);
    });

    it('evicts sessions that existed before the reset', async () => {
      // A reset is the "I have lost control of this account" door, so it has
      // to strand whoever else is already holding a session — otherwise the
      // owner regains their password while the attacker keeps their access.
      const user = await createActiveUser('evict@example.com');
      const jwtUtil = createJwtUtil(crowi);
      const attackerToken = jwtUtil.generateTokens(user).accessToken;

      // The attacker's token works right up until the reset.
      const before = await request(app)
        .get('/api/me')
        .set({ Authorization: `Bearer ${attackerToken}` });
      expect(before.status).toBe(200);

      const token = resetTokenFor(user, 'evict@example.com');
      const reset = await request(app).post('/api/auth/reset-password').set(jsonHeaders).send({ token, password: 'owner-regained-pw' });
      expect(reset.status).toBe(200);

      const after = await request(app)
        .get('/api/me')
        .set({ Authorization: `Bearer ${attackerToken}` });
      expect(after.status).toBe(401);

      // ...while the pair minted by the reset itself is usable.
      const fresh = await request(app)
        .get('/api/me')
        .set({ Authorization: `Bearer ${reset.body.accessToken}` });
      expect(fresh.status).toBe(200);
    });

    it('revokes OAuth sign-ins and personal access tokens held before the reset', async () => {
      const user = await createActiveUser('evict-credentials@example.com');
      const OAuthRefreshToken = crowi.model('OAuthRefreshToken');
      const PersonalAccessToken = crowi.model('PersonalAccessToken');

      const refresh = OAuthRefreshToken.generateToken();
      await OAuthRefreshToken.create({
        tokenHash: refresh.tokenHash,
        clientId: 'crowi-cli',
        userId: user._id,
        scopes: ['pages:read'],
        expiresAt: new Date(Date.now() + 86_400_000),
        familyId: crypto.randomUUID(),
      });
      const pat = PersonalAccessToken.generateToken();
      await PersonalAccessToken.create({ tokenHash: pat.tokenHash, userId: user._id, name: 'cli', scopes: ['profile:read'] });

      const patBefore = await request(app)
        .get('/api/me')
        .set({ Authorization: `Bearer ${pat.token}` });
      expect(patBefore.status).toBe(200);

      const token = resetTokenFor(user, 'evict-credentials@example.com');
      const reset = await request(app).post('/api/auth/reset-password').set(jsonHeaders).send({ token, password: 'owner-regained-pw' });
      expect(reset.status).toBe(200);

      const refreshAfter = await request(app)
        .post('/api/oauth/token')
        .send({ grant_type: 'refresh_token', refresh_token: refresh.token, client_id: 'crowi-cli' });
      expect(refreshAfter.status).toBe(400);
      expect(refreshAfter.body.access_token).toBeUndefined();

      const patAfter = await request(app)
        .get('/api/me')
        .set({ Authorization: `Bearer ${pat.token}` });
      expect(patAfter.status).toBe(401);
    });

    it.each([
      ['a user created after the migration', false],
      ['a row without the version field', true],
    ])('ends OAuth access tokens issued before the reset and stores the new hash (%s)', async (_label, legacyRow) => {
      const email = `evict-oauth-${legacyRow}@example.com`;
      const user = await createActiveUser(email);
      const User = crowi.model('User');
      if (legacyRow) await User.collection.updateOne({ _id: user._id }, { $unset: { apiCredentialVersion: '' } });
      const oauthToken = createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user, scopes: ['profile:read'], clientId: 'crowi-cli' });
      const call = () =>
        request(app)
          .get('/api/me')
          .set({ Authorization: `Bearer ${oauthToken}` });
      expect((await call()).status).toBe(200);

      const token = resetTokenFor(user, email);
      const reset = await request(app).post('/api/auth/reset-password').set(jsonHeaders).send({ token, password: 'owner-regained-pw' });
      expect(reset.status).toBe(200);

      expect((await call()).status).toBe(401);
      const row = await User.collection.findOne({ _id: user._id });
      expect(row?.apiCredentialVersion).toBe(2);
      // A pipeline reads a bare `$2...` string as a field path, which would have erased the password.
      expect(row?.password).toMatch(/^\$2/);
      expect((await request(app).post('/api/auth/login').set(jsonHeaders).send({ email, password: 'owner-regained-pw' })).status).toBe(200);
      expect((await request(app).post('/api/auth/login').set(jsonHeaders).send({ email, password: 'original-password' })).status).toBe(401);
    });

    it('keeps the link usable when revoking credentials fails', async () => {
      const user = await createActiveUser('evict-retry@example.com');
      const PersonalAccessToken = crowi.model('PersonalAccessToken');
      const token = resetTokenFor(user, 'evict-retry@example.com');

      const spy = jest.spyOn(PersonalAccessToken, 'revokeAllByUser').mockRejectedValueOnce(new Error('db down'));
      const failed = await request(app).post('/api/auth/reset-password').set(jsonHeaders).send({ token, password: 'owner-regained-pw' });
      expect(failed.status).toBe(500);
      spy.mockRestore();

      const retried = await request(app).post('/api/auth/reset-password').set(jsonHeaders).send({ token, password: 'owner-regained-pw' });
      expect(retried.status).toBe(200);
    });

    it('does not revoke anything when an already-used link is replayed', async () => {
      const user = await createActiveUser('evict-replay@example.com');
      const PersonalAccessToken = crowi.model('PersonalAccessToken');
      const token = resetTokenFor(user, 'evict-replay@example.com');

      const first = await request(app).post('/api/auth/reset-password').set(jsonHeaders).send({ token, password: 'owner-regained-pw' });
      expect(first.status).toBe(200);

      // A token the owner creates after regaining the account.
      const pat = PersonalAccessToken.generateToken();
      // Stamped with the raised version, as the issuing route does.
      await PersonalAccessToken.create({ tokenHash: pat.tokenHash, userId: user._id, name: 'new', scopes: ['profile:read'], apiCredentialVersion: 2 });

      const replay = await request(app).post('/api/auth/reset-password').set(jsonHeaders).send({ token, password: 'attacker-pw' });
      expect(replay.status).toBe(401);

      const res = await request(app)
        .get('/api/me')
        .set({ Authorization: `Bearer ${pat.token}` });
      expect(res.status).toBe(200);
    });

    it('rejects a token minted for an address the account no longer uses', async () => {
      // The link was delivered to old@; the account then moved to new@
      // inside the link's 1h TTL. Whoever still controls the old mailbox
      // must not be able to set the password of an account that has moved
      // on.
      const user = await createActiveUser('old-mailbox@example.com');
      const token = resetTokenFor(user, 'old-mailbox@example.com');

      user.email = 'new-mailbox@example.com';
      await user.save();

      const res = await request(app).post('/api/auth/reset-password').set(jsonHeaders).send({ token, password: 'stale-mailbox-pw' });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_RESET_TOKEN');

      const User = crowi.model('User');
      const reloaded = await User.findById(user._id).select('+password');
      expect(reloaded?.isPasswordValid('stale-mailbox-pw')).toBe(false);
      expect(reloaded?.isPasswordValid('original-password')).toBe(true);
    });

    it('rejects a token of the wrong purpose (invite token) with 401', async () => {
      const user = await createActiveUser('wrongpurpose@example.com');
      const inviteToken = createMailTokenUtil().signMailToken({ purpose: 'invite', userId: user._id.toString(), email: 'wrongpurpose@example.com' }).token;
      const res = await request(app).post('/api/auth/reset-password').set(jsonHeaders).send({ token: inviteToken, password: 'whatever123' });
      expect(res.status).toBe(401);
    });
  });

  describe('when two-factor changes while the reset of an account without it is running', () => {
    it.each([
      ['is enabled', (userId: Types.ObjectId) => enrollTotpForTest(crowi, userId)],
      ['bumps the credential fence', (userId: Types.ObjectId) => crowi.model('User').collection.updateOne({ _id: userId }, { $inc: { mfaFenceVersion: 1 } })],
    ] as const)('writes no password when two-factor %s', async (label, interleave) => {
      const email = `reset-race-${label.split(' ')[0]}@example.com`;
      const user = await createActiveUser(email);
      const before = await userRow(user._id);
      const spy = jest.spyOn(crowi.model('PersonalAccessToken'), 'revokeAllByUser').mockImplementationOnce((async () => {
        await interleave(user._id);
      }) as never);
      try {
        const res = await request(app)
          .post('/api/auth/reset-password')
          .set(jsonHeaders)
          .send({ token: resetTokenFor(user, email), password: 'raced-password' });
        expect(res.status).toBe(401);
        const after = await userRow(user._id);
        expect(after.password).toBe(before.password);
        expect(after.passwordResetGeneration).toBe(before.passwordResetGeneration);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('with two-factor enabled', () => {
    const User = () => crowi.model('User');

    const enrolledUser = async (email: string) => {
      const user = await createActiveUser(email);
      const enrolled = await enrollTotpForTest(crowi, user._id);
      const fresh = (await User().findById(user._id)) as UserDocument;
      return { user: fresh, ...enrolled, token: resetTokenFor(fresh, email) };
    };
    const reset = (token: string, origin: string | null = ORIGIN) =>
      withOrigin(request(app).post('/api/auth/reset-password'), origin).send({ token, password: 'staged-password' });

    const addPasskeys = (userId: Types.ObjectId) =>
      User().collection.updateOne(
        { _id: userId },
        {
          $set: {
            'mfa.passkeys': ['here', 'elsewhere'].map((id) => ({ id, credentialId: `${userId}-${id}`, rpId: `${id}.example.com` })),
            'mfa.passkeyUserHandle': `handle-${userId}`,
          },
        },
      );
    const recoveries = async (userId: Types.ObjectId) =>
      (await listSecurityEvents(crowi, { userId, limit: 10 })).filter((event) => event.kind === 'passkey.recovery');

    it.each(['totp', 'backup_code'] as const)('removes every passkey of every RP only once the second factor succeeds (%s)', async (method) => {
      const { user, secret, backupCodes, token } = await enrolledUser(`reset-pk-${method}@example.com`);
      await addPasskeys(user._id);
      const notice = jest.spyOn(crowi.getMailer(), 'sendPasskeyNotice').mockResolvedValue(undefined);
      try {
        const res = await reset(token);
        expect(res.status).toBe(202);
        expect((await userRow(user._id)).mfa.passkeys).toHaveLength(2);
        const code = method === 'totp' ? await totpCodeForTest(secret, new Date()) : backupCodes[0];
        const verified = await verifySecondFactor({ challengeToken: res.body.challengeToken, cookie: preauthCookie(res).value, method, code });
        expect(verified.status).toBe(200);
        const after = await userRow(user._id);
        expect(after.mfa.passkeys).toBeUndefined();
        expect(after.mfa.passkeyUserHandle).toBe(`handle-${user._id}`);
        expect(claimsOf(verified.body.accessToken)).toMatchObject({ av: after.authVersion });
        expect(notice).toHaveBeenCalledTimes(1);
        expect(notice).toHaveBeenCalledWith(user.email, expect.anything(), 'removed');
        expect((await recoveries(user._id)).map((event) => event.metadata)).toEqual([expect.objectContaining({ source: 'web' })]);
      } finally {
        notice.mockRestore();
      }
    });

    it('removes the passkeys and ends the sessions on a reset without two-factor', async () => {
      const user = await createActiveUser('reset-pk-plain@example.com');
      await addPasskeys(user._id);
      const before = (await User().findById(user._id)) as UserDocument;
      const session = createJwtUtil(crowi).generateTokens(before).accessToken;
      const notice = jest.spyOn(crowi.getMailer(), 'sendPasskeyNotice').mockResolvedValue(undefined);
      let res: request.Response;
      try {
        res = await request(app)
          .post('/api/auth/reset-password')
          .send({ token: resetTokenFor(before, user.email), password: 'another-password' });
        expect(res.status).toBe(200);
        expect(notice).toHaveBeenCalledTimes(1);
        expect(notice).toHaveBeenCalledWith(user.email, expect.anything(), 'removed');
      } finally {
        notice.mockRestore();
      }
      expect((await recoveries(user._id)).map((event) => event.metadata)).toEqual([expect.objectContaining({ source: 'web' })]);
      const after = await userRow(user._id);
      expect(after.mfa.passkeys).toBeUndefined();
      for (const counter of ['authVersion', 'mfaFenceVersion', 'passwordResetGeneration']) expect([counter, after[counter]]).toEqual([counter, 1]);
      expect(
        (
          await request(app)
            .get('/api/me')
            .set({ Authorization: `Bearer ${session}` })
        ).status,
      ).toBe(401);
      expect(
        (
          await request(app)
            .get('/api/me')
            .set({ Authorization: `Bearer ${res.body.accessToken}` })
        ).status,
      ).toBe(200);
    });

    const grantsOf = async (userId: Types.ObjectId) => ({
      pats: await crowi.model('PersonalAccessToken').find({ userId }).lean(),
      refresh: await crowi.model('OAuthRefreshToken').find({ userId }).lean(),
    });

    it.each(['totp', 'backup_code'] as const)('changes nothing until the second factor succeeds, then applies everything (%s)', async (method) => {
      const { user, secret, backupCodes, token } = await enrolledUser(`reset-mfa-${method}@example.com`);
      const pat = crowi.model('PersonalAccessToken').generateToken();
      await crowi.model('PersonalAccessToken').create({ tokenHash: pat.tokenHash, userId: user._id, name: 'cli', scopes: ['profile:read'] });
      const refresh = crowi.model('OAuthRefreshToken').generateToken();
      await crowi.model('OAuthRefreshToken').create({
        tokenHash: refresh.tokenHash,
        clientId: 'crowi-cli',
        userId: user._id,
        scopes: ['pages:read'],
        expiresAt: new Date(Date.now() + 86_400_000),
        familyId: crypto.randomUUID(),
      });
      const notice = jest.spyOn(crowi.getMailer(), 'sendPasswordChangedNotice').mockResolvedValue(undefined);
      try {
        const before = await userRow(user._id);
        const grantsBefore = await grantsOf(user._id);

        const res = await reset(token);
        expect(res.status).toBe(202);
        expect(res.body).toEqual({ status: 'two_factor_required', expiresIn: 300, methods: ['totp', 'backup_code'], challengeToken: expect.any(String) });
        const { mfaChallenges, ...rest } = await userRow(user._id);
        const { mfaChallenges: _none, ...restBefore } = before;
        expect(rest).toEqual(restBefore);
        expect(mfaChallenges).toHaveLength(1);
        expect(await grantsOf(user._id)).toEqual(grantsBefore);
        expect(notice).not.toHaveBeenCalled();

        const code = method === 'totp' ? await totpCodeForTest(secret, new Date()) : backupCodes[0];
        const verified = await verifySecondFactor({ challengeToken: res.body.challengeToken, cookie: preauthCookie(res).value, method, code });
        expect(verified.status).toBe(200);
        expect(claimsOf(verified.body.accessToken)).toMatchObject({ amr: method === 'totp' ? ['recovery', 'otp'] : ['recovery'] });

        const after = await userRow(user._id);
        for (const counter of ['passwordResetGeneration', 'authVersion', 'mfaFenceVersion', 'apiCredentialVersion']) {
          expect([counter, after[counter]]).toEqual([counter, (before[counter] ?? (counter === 'apiCredentialVersion' ? 1 : 0)) + 1]);
        }
        const reloaded = await User().findById(user._id).select('+password');
        expect(reloaded?.isPasswordValid('staged-password')).toBe(true);
        const revoked = await grantsOf(user._id);
        expect(revoked.refresh.map((row) => row.revokedAt)).toEqual([expect.any(Date)]);
        const bearer = await request(app)
          .get('/api/me')
          .set({ Authorization: `Bearer ${pat.token}` });
        expect(bearer.status).toBe(401);
        expect(notice).toHaveBeenCalledTimes(1);
      } finally {
        notice.mockRestore();
      }
    });

    it('issues no new challenge from a link that was already used', async () => {
      const { secret, token } = await enrolledUser('reset-mfa-replay@example.com');
      const res = await reset(token);
      const verified = await verifySecondFactor({
        challengeToken: res.body.challengeToken,
        cookie: preauthCookie(res).value,
        code: await totpCodeForTest(secret, new Date()),
      });
      expect(verified.status).toBe(200);

      const replay = await reset(token);
      expect(replay.status).toBe(401);
      expect(replay.body.error.code).toBe('INVALID_RESET_TOKEN');
    });

    it('refuses a disallowed Origin without consuming the link or writing anything', async () => {
      const { user, token } = await enrolledUser('reset-mfa-origin@example.com');
      const before = await userRow(user._id);

      for (const origin of BAD_ORIGINS) {
        const res = await reset(token, origin);
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('AUTH_REQUEST_REJECTED');
        expect(res.headers['set-cookie']).toBeUndefined();
      }
      expect(await userRow(user._id)).toEqual(before);
      expect((await reset(token)).status).toBe(202);
    });

    it('refuses an http Origin in production', async () => {
      const { user, token } = await enrolledUser('reset-mfa-production@example.com');
      const before = await userRow(user._id);
      const nodeEnv = crowi.node_env;
      crowi.node_env = 'production';
      try {
        const res = await reset(token);
        expect(res.status).toBe(403);
        expect(res.headers['set-cookie']).toBeUndefined();
        expect(await userRow(user._id)).toEqual(before);
      } finally {
        crowi.node_env = nodeEnv;
      }
    });
  });

  it('signs an account without two-factor in from any Origin, recording a recovery sign-in', async () => {
    for (const [index, origin] of BAD_ORIGINS.entries()) {
      const email = `reset-any-origin-${index}@example.com`;
      const user = await createActiveUser(email);
      const res = await withOrigin(request(app).post('/api/auth/reset-password'), origin).send({
        token: resetTokenFor(user, email),
        password: 'owner-regained-pw',
      });
      expect(res.status).toBe(200);
      expect(claimsOf(res.body.accessToken)).toMatchObject({ amr: ['recovery'] });
    }
  });
});

describe('POST /api/auth/reset-password while password sign-in is for administrators only', () => {
  let previousUrls: typeof crowi.federatedAuthPublicUrls;
  const reset = (token: string) => withOrigin(request(app).post('/api/auth/reset-password')).send({ token, password: 'brand-new-pw' });
  const addPasskey = (userId: Types.ObjectId) =>
    crowi.model('User').collection.updateOne({ _id: userId }, { $set: { 'mfa.passkeys': [{ id: 'k', rpId: PASSKEY_RP_ID, credentialId: `c-${userId}` }] } });
  const account = async (email: string, setup: { linked?: boolean; passkey?: boolean; totp?: boolean }) => {
    const user = await createActiveUser(email);
    if (setup.linked) await linkIdentity(user._id, 'zeta');
    if (setup.passkey) await addPasskey(user._id);
    const secret = setup.totp ? (await enrollTotpForTest(crowi, user._id)).secret : '';
    const fresh = (await crowi.model('User').findById(user._id)) as UserDocument;
    return { user: fresh, secret, token: resetTokenFor(fresh, email) };
  };
  const passwordIs = async (userId: Types.ObjectId, password: string) =>
    (await crowi.model('User').findById(userId).select('+password'))?.isPasswordValid(password);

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

  it('changes the password of an account with another way in but issues no session', async () => {
    const { user, token } = await account('reset-linked@example.com', { linked: true });
    const res = await reset(token);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ user: expect.objectContaining({ email: 'reset-linked@example.com' }), signInMethodRequired: true });
    expect(await passwordIs(user._id, 'brand-new-pw')).toBe(true);
  });

  it('gives an account with no way in, including one whose passkeys the reset removed, a setup session', async () => {
    for (const passkey of [false, true]) {
      const { token } = await account(`reset-setup-${passkey}@example.com`, { passkey });
      const res = await reset(token);
      expect(res.status).toBe(200);
      expect(res.body.signInSetupRequired).toBe(true);
      expect(claimsOf(res.body.accessToken)).toMatchObject({ amr: ['recovery', 'password_setup'] });
    }
  });

  it.each([
    { linked: true, passkey: false },
    { linked: false, passkey: true },
  ])('judges a two-factor reset after the second factor, on the account as committed (%o)', async (setup) => {
    const email = `reset-mfa-scope-${setup.linked}@example.com`;
    const { user, secret, token } = await account(email, { ...setup, totp: true });
    const pending = await reset(token);
    expect(pending.status).toBe(202);
    const verified = await verifySecondFactor({
      challengeToken: pending.body.challengeToken,
      cookie: preauthCookie(pending).value,
      code: await totpCodeForTest(secret, new Date()),
    });
    expect(verified.status).toBe(200);
    expect(await passwordIs(user._id, 'brand-new-pw')).toBe(true);
    if (setup.linked) {
      expect(verified.body).toEqual({ user: expect.objectContaining({ email }), signInMethodRequired: true });
    } else {
      expect(verified.body.signInSetupRequired).toBe(true);
      expect(claimsOf(verified.body.accessToken)).toMatchObject({ amr: ['recovery', 'password_setup', 'otp'] });
    }
  });
});
