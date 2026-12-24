import mongoose, { Types } from 'mongoose';
import request from 'supertest';

import { listSecurityEvents } from 'src/models/security-event';
import { enrollTotpForTest } from 'src/test/mfa-fixtures';
import { app, crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';

import { resetAllCredentials } from './mfa-reset';

describe('service/mfa-reset', () => {
  const User = () => crowi.model('User');
  const seed = async (tag: string) => (await createTestUser({ name: tag, username: tag, email: `${tag}@example.com` })).user;
  const row = async (_id: Types.ObjectId) => (await User().collection.findOne({ _id }))!;
  const status = async (token: string) => (await request(app).get('/api/me').set('Authorization', `Bearer ${token}`)).status;

  async function issueCredentials(user: Awaited<ReturnType<typeof seed>>) {
    const jwtUtil = createJwtUtil(crowi);
    const web = jwtUtil.generateTokens(user);
    const PAT = crowi.model('PersonalAccessToken');
    const RefreshToken = crowi.model('OAuthRefreshToken');
    const pat = PAT.generateToken();
    await PAT.create({ tokenHash: pat.tokenHash, userId: user._id, name: 'cli', scopes: ['profile:read'], apiCredentialVersion: 1 });
    const refresh = RefreshToken.generateToken();
    await RefreshToken.create({
      tokenHash: refresh.tokenHash,
      userId: user._id,
      clientId: 'crowi-cli',
      scopes: ['profile:read'],
      expiresAt: new Date(Date.now() + 60_000),
      familyId: `family-${user._id}`,
      apiCredentialVersion: 1,
    });
    const oauth = jwtUtil.signOauthAccessToken({ user, scopes: ['profile:read'], clientId: 'crowi-cli', apiCredentialVersion: 1 });
    const bearers = [web.accessToken, pat.token, oauth];
    const refreshWeb = async () => (await request(app).post('/api/auth/refresh').send({ refreshToken: web.refreshToken })).status;
    const refreshOauth = async () =>
      (await request(app).post('/api/oauth/token').send({ grant_type: 'refresh_token', refresh_token: refresh.token, client_id: 'crowi-cli' })).status;
    return { bearers, refreshWeb, refreshOauth };
  }

  it('moves five fences, removes the second factor and ends every credential', async () => {
    const user = await seed('mfa-reset');
    await enrollTotpForTest(crowi, user._id);
    await User().collection.updateOne({ _id: user._id }, { $set: { lastUsedTotpStep: 5, mfaChallenges: [{ tokenHash: 'h' }] } });
    const { bearers, refreshWeb, refreshOauth } = await issueCredentials(user);
    for (const token of bearers) expect(await status(token)).toBe(200);

    const result = await resetAllCredentials(crowi, { userId: user._id, reason: 'lost device', operationId: 'op-1' });

    expect(result).toMatchObject({ ok: true, auditRecorded: true });
    const after = await row(user._id);
    expect(after).toMatchObject({
      authVersion: 1,
      mfaFenceVersion: 1,
      passwordResetGeneration: 1,
      activationGeneration: 1,
      apiCredentialVersion: 2,
      mfaChallenges: [],
      lastUsedTotpStep: null,
    });
    expect(after.mfa?.totp).toBeUndefined();
    for (const token of bearers) expect(await status(token)).toBe(401);
    expect(await refreshWeb()).toBe(401);
    expect(await refreshOauth()).toBe(400);
    expect(await listSecurityEvents(crowi, { userId: user._id, limit: 10 })).toEqual([
      expect.objectContaining({ kind: 'two_factor.admin_reset', actorId: null, reason: 'lost device', operationId: 'op-1' }),
    ]);
  });

  it('counts a missing apiCredentialVersion as 1, without Redis and with an unreadable secret', async () => {
    const user = await seed('mfa-reset-legacy');
    await User().collection.updateOne(
      { _id: user._id },
      { $unset: { apiCredentialVersion: '' }, $set: { 'mfa.totp': { enabledAt: new Date(), secretEncrypted: 'garbage' } } },
    );
    const { bearers } = await issueCredentials(user);
    const redis = crowi.redis;
    crowi.redis = null;
    try {
      expect(await resetAllCredentials(crowi, { userId: user._id, reason: 'key lost', actorId: user._id })).toMatchObject({ ok: true, auditRecorded: true });
    } finally {
      crowi.redis = redis;
    }
    expect((await row(user._id)).apiCredentialVersion).toBe(2);
    for (const token of bearers) expect(await status(token)).toBe(401);
  });

  it('reports a reset whose audit row cannot be written as done but unrecorded', async () => {
    const user = await seed('mfa-reset-no-audit');
    await enrollTotpForTest(crowi, user._id);
    // The model is compiled on first use.
    await listSecurityEvents(crowi, { userId: user._id, limit: 1 });
    const create = jest.spyOn(mongoose.model('SecurityEvent'), 'create').mockRejectedValue(new Error('append failed'));
    try {
      expect(await resetAllCredentials(crowi, { userId: user._id, reason: 'lost device' })).toMatchObject({ ok: true, auditRecorded: false });
      expect(create).toHaveBeenCalled();
    } finally {
      create.mockRestore();
    }
    expect((await row(user._id)).authVersion).toBe(1);
  });

  it('writes nothing for an account with neither two-factor nor a passkey', async () => {
    const user = await seed('mfa-reset-nothing');
    const before = await row(user._id);
    const revokePats = jest.spyOn(crowi.model('PersonalAccessToken'), 'revokeAllByUser');

    expect(await resetAllCredentials(crowi, { userId: user._id, reason: 'x' })).toEqual({ ok: false, reason: 'nothing-to-reset' });

    expect(await row(user._id)).toEqual(before);
    expect(revokePats).not.toHaveBeenCalled();
    expect(await listSecurityEvents(crowi, { userId: user._id, limit: 10 })).toEqual([]);
    revokePats.mockRestore();
  });

  it('does nothing for an unknown user, and refuses a blank reason', async () => {
    const userId = new Types.ObjectId();
    const revokePats = jest.spyOn(crowi.model('PersonalAccessToken'), 'revokeAllByUser');
    const revokeRefresh = jest.spyOn(crowi.model('OAuthRefreshToken'), 'revokeAllByUser');

    expect(await resetAllCredentials(crowi, { userId, reason: 'x' })).toEqual({ ok: false, reason: 'user-not-found' });
    await expect(resetAllCredentials(crowi, { userId, reason: ' ' })).rejects.toThrow(RangeError);

    expect(revokePats).not.toHaveBeenCalled();
    expect(revokeRefresh).not.toHaveBeenCalled();
    expect(await listSecurityEvents(crowi, { userId, limit: 10 })).toEqual([]);
  });
});
