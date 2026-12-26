import mongoose, { Types } from 'mongoose';

import { listSecurityEvents } from 'src/models/security-event';
import type { UserDocument } from 'src/models/user';
import { isTotpEnabled } from 'src/models/user-authentication-state';
import { challengeFixture, enrollTotpForTest, totpCodeForTest } from 'src/test/mfa-fixtures';
import { crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';
import { timeStepOf, verifyTotp } from 'src/util/totp';

import { consumeBackupChallenge, consumeTotpChallenge, issueChallenge, spendAttempt } from './mfa-challenge';

// 60 characters in bcrypt's shape; the `$` prefix is what a pipeline would read as a field path.
const PASSWORD_HASH = `$2b$10$${'a'.repeat(53)}`;

describe('service/mfa-challenge', () => {
  const User = () => crowi.model('User');
  let userId: Types.ObjectId;
  let secret: string;
  let backupCodeHashes: string[];

  beforeAll(async () => {
    ({
      user: { _id: userId },
    } = await createTestUser({ name: 'Challenge', username: 'mfa-challenge', email: 'mfa-challenge@example.com' }));
  });

  beforeEach(async () => {
    ({ secret, backupCodeHashes } = await enrollTotpForTest(crowi, userId));
    await User().collection.updateOne({ _id: userId }, { $unset: { apiCredentialVersion: '', authVersion: '', passwordResetGeneration: '' } });
    await crowi.getMongo().connection.collection('securityevents').deleteMany({});
  });

  const row = async () => (await User().collection.findOne({ _id: userId }))!;
  const spend = (c: { token: string; bindingSecret: string }, now = new Date()) => spendAttempt(crowi, { token: c.token, bindingSecret: c.bindingSecret, now });
  const totp = (c: { tokenHash: string; fenceVersion: number }, matchedStep: number, extra: { commit?: ConsumeCommit; now?: Date } = {}) =>
    consumeTotpChallenge(crowi, { userId, tokenHash: c.tokenHash, fenceVersion: c.fenceVersion, matchedStep, now: new Date(), ...extra });
  const backup = (c: { tokenHash: string; fenceVersion: number }, backupCodeHash: string, commit?: ConsumeCommit) =>
    consumeBackupChallenge(crowi, { userId, tokenHash: c.tokenHash, fenceVersion: c.fenceVersion, backupCodeHash, commit, now: new Date() });
  const bumpFence = () => User().collection.updateOne({ _id: userId }, { $inc: { mfaFenceVersion: 1 } });

  it('spends no attempt on a challenge from before a credential change', async () => {
    const c = await challengeFixture(crowi, userId);
    await bumpFence();
    expect(await spend(c)).toEqual({ ok: false, reason: 'challenge-not-found' });
    expect((await row()).mfaAttempts?.count ?? 0).toBe(0);
  });

  it.each(['totp', 'backup_code'] as const)('consumes nothing for an account suspended after the attempt was spent (%s)', async (method) => {
    const c = await challengeFixture(crowi, userId);
    expect((await spend(c)).ok).toBe(true);
    await User().collection.updateOne({ _id: userId }, { $set: { status: User().STATUS_SUSPENDED } });
    try {
      const commit = { passwordHash: PASSWORD_HASH, emailConfirmedAt: new Date() };
      const result = method === 'totp' ? await totp(c, timeStepOf(new Date()), { commit }) : await backup(c, backupCodeHashes[0], commit);
      expect(result).toEqual({ ok: false, reason: 'challenge-gone' });
      const stored = await row();
      expect(stored.password).not.toBe(PASSWORD_HASH);
      expect(stored.mfa.totp.backupCodeHashes).toEqual(backupCodeHashes);
    } finally {
      await User().collection.updateOne({ _id: userId }, { $set: { status: User().STATUS_ACTIVE } });
    }
  });

  it('stores only hashes and returns the token once', async () => {
    const c = await challengeFixture(crowi, userId);
    const stored = JSON.stringify((await row()).mfaChallenges);
    expect(stored).not.toContain(c.token);
    expect(stored).not.toContain(c.bindingSecret);
    expect(c.challenge).toMatchObject({ purpose: 'login', firstFactorAmr: ['pwd'], fenceVersion: 0, stagedPasswordHash: null });
  });

  it('keeps the sign-in method setup marker as a first factor', async () => {
    const issued = await issueChallenge(crowi, {
      userId,
      purpose: 'login',
      firstFactorAmr: ['pwd', 'password_setup'],
      fenceVersion: 0,
      bindingSecret: 'b',
      now: new Date(),
    });
    expect(issued.ok).toBe(true);
    const stored = await crowi.model('User').findById(userId).select('+mfaChallenges');
    expect(stored?.mfaChallenges?.at(-1)?.firstFactorAmr).toEqual(['pwd', 'password_setup']);
  });

  it('refuses unknown users, amr values and non-bcrypt staged passwords', async () => {
    const input = { userId, purpose: 'login' as const, firstFactorAmr: ['pwd'], fenceVersion: 0, bindingSecret: 'b', now: new Date() };
    expect(await issueChallenge(crowi, { ...input, userId: new Types.ObjectId() })).toEqual({ ok: false, reason: 'user-not-found' });
    for (const bad of [{ firstFactorAmr: [] }, { firstFactorAmr: ['totp'] }, { stagedPasswordHash: 'plain' }]) {
      await expect(issueChallenge(crowi, { ...input, ...bad })).rejects.toThrow(RangeError);
    }
  });

  it('hands out the decrypted secret, hashes and the challenge, but no fence value of its own', async () => {
    const c = await challengeFixture(crowi, userId);
    const result = await spend(c);
    expect(result).toMatchObject({ ok: true, userId, totpSecret: secret, totpSecretUnavailable: null, backupCodeHashes });
    expect(result).not.toHaveProperty('fenceVersion');
    expect(await spend({ token: c.token, bindingSecret: 'other' })).toEqual({ ok: false, reason: 'challenge-not-found' });
  });

  it.each([
    ['plaintext', 'JBSWY3DPEHPK3PXP', 'not-encrypted'],
    ['malformed', 'enc:v1:abc', 'malformed'],
    ['under another key', 'enc:v1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA==:AAAA', 'undecryptable'],
    ['missing', undefined, 'not-encrypted'],
  ])('fails closed on a secret that is %s, while backup codes keep working', async (_label, value, reason) => {
    await User().collection.updateOne(
      { _id: userId },
      value === undefined ? { $unset: { 'mfa.totp.secretEncrypted': '' } } : { $set: { 'mfa.totp.secretEncrypted': value } },
    );
    const c = await challengeFixture(crowi, userId);
    expect(isTotpEnabled((await User().findById(userId))!)).toBe(true);
    expect(await spend(c)).toMatchObject({ ok: true, totpSecret: null, totpSecretUnavailable: reason, backupCodeHashes });
    expect((await backup(c, backupCodeHashes[0])).ok).toBe(true);
  });

  it('allows five attempts per window, rejects the sixth and resets after the window', async () => {
    const start = new Date();
    const c = await challengeFixture(crowi, userId, { now: start });
    for (let i = 0; i < 5; i++) expect((await spend(c, start)).ok).toBe(true);
    expect(await spend(c, start)).toEqual({ ok: false, reason: 'budget-exhausted' });
    expect((await row()).mfaAttempts.count).toBe(5);

    // A challenge issued late outlives the window that was spent.
    const later = new Date(start.getTime() + 5 * 60_000);
    const fresh = await challengeFixture(crowi, userId, { now: later });
    expect((await spend(fresh, later)).ok).toBe(true);
    expect((await row()).mfaAttempts).toEqual({ windowStartedAt: later, count: 1 });
  });

  it('keeps five challenges and drops only the oldest', async () => {
    const hashes: string[] = [];
    for (let i = 0; i < 6; i++) hashes.push((await challengeFixture(crowi, userId)).tokenHash);
    expect((await row()).mfaChallenges.map((c: { tokenHash: string }) => c.tokenHash)).toEqual(hashes.slice(1));
  });

  it('never accepts a consumed step again, but still accepts the step after it', async () => {
    const now = new Date();
    const step = timeStepOf(now.getTime());
    const previous = new Date(now.getTime() - 30_000);
    const first = await verifyTotp(secret, await totpCodeForTest(secret, previous), now);
    expect(first).toEqual({ matchedStep: step - 1 });
    expect((await totp(await challengeFixture(crowi, userId), step - 1)).ok).toBe(true);

    const again = await challengeFixture(crowi, userId);
    expect(await totp(again, step - 1)).toEqual({ ok: false, reason: 'replay' });
    const consumed = await totp(again, step);
    expect(consumed.ok).toBe(true);
    expect((await row()).mfaChallenges).toEqual([]);
    expect(await totp(await challengeFixture(crowi, userId), step)).toEqual({ ok: false, reason: 'replay' });
    expect(await totp(again, step + 1)).toEqual({ ok: false, reason: 'challenge-gone' });
    // Signing in does not move the fence.
    expect((await row()).mfaFenceVersion).toBe(0);
  });

  it('rejects an expired challenge at query time', async () => {
    const past = new Date(Date.now() - 5 * 60_000);
    const c = await challengeFixture(crowi, userId, { now: past });
    expect(await spend(c)).toEqual({ ok: false, reason: 'challenge-not-found' });
    expect(await totp(c, timeStepOf(Date.now()))).toEqual({ ok: false, reason: 'challenge-gone' });
    expect(await backup(c, backupCodeHashes[0])).toEqual({ ok: false, reason: 'challenge-gone' });
  });

  it('rejects a challenge issued before the fence moved, even with the current value', async () => {
    const c = await challengeFixture(crowi, userId);
    const spent = await spend(c);
    expect(spent.ok && spent.challenge.fenceVersion).toBe(0);
    await bumpFence();
    for (const fenceVersion of [0, 1]) {
      const stale = { ...c, fenceVersion };
      expect(await totp(stale, timeStepOf(Date.now()))).toEqual({ ok: false, reason: 'fence-mismatch' });
      expect(await backup(stale, backupCodeHashes[0])).toEqual({ ok: false, reason: 'fence-mismatch' });
    }
  });

  it('consumes a backup code once, records it, and leaves the TOTP step alone', async () => {
    const [hash] = backupCodeHashes;
    expect((await backup(await challengeFixture(crowi, userId), hash)).ok).toBe(true);
    expect(await backup(await challengeFixture(crowi, userId), hash)).toEqual({ ok: false, reason: 'backup-code-mismatch' });
    const after = await row();
    expect(after.mfa.totp.backupCodeHashes).toHaveLength(9);
    expect(after).not.toHaveProperty('lastUsedTotpStep');
    expect(after.mfaFenceVersion).toBe(0);
    const events = await listSecurityEvents(crowi, { userId, limit: 10 });
    expect(events).toEqual([expect.objectContaining({ kind: 'two_factor.backup_code_used', actorId: userId, metadata: { factor: 'backup' } })]);
  });

  it('still consumes the backup code when the audit row cannot be written', async () => {
    // The model is compiled on first use.
    await listSecurityEvents(crowi, { userId, limit: 1 });
    const create = jest.spyOn(mongoose.model('SecurityEvent'), 'create').mockRejectedValue(new Error('append failed'));
    try {
      expect((await backup(await challengeFixture(crowi, userId), backupCodeHashes[0])).ok).toBe(true);
      expect(create).toHaveBeenCalled();
    } finally {
      create.mockRestore();
    }
    expect((await row()).mfa.totp.backupCodeHashes).toHaveLength(9);
  });

  it.each(['totp', 'backup'] as const)('applies a staged password with the %s factor and ends every credential', async (factor) => {
    const PAT = crowi.model('PersonalAccessToken');
    const RefreshToken = crowi.model('OAuthRefreshToken');
    const pat = await PAT.create({ tokenHash: PAT.generateToken().tokenHash, userId, name: 'cli', scopes: ['pages:read'] });
    const refresh = await RefreshToken.create({
      tokenHash: RefreshToken.generateToken().tokenHash,
      userId,
      clientId: 'crowi-cli',
      expiresAt: new Date(Date.now() + 60_000),
      familyId: `family-${factor}`,
    });
    const c = await challengeFixture(crowi, userId, { stagedPasswordHash: PASSWORD_HASH });
    const sibling = await challengeFixture(crowi, userId);
    expect(c.challenge.stagedPasswordHash).toBe(PASSWORD_HASH);
    await spend(c);

    const commit = { passwordHash: PASSWORD_HASH, emailConfirmedAt: new Date() };
    const step = timeStepOf(Date.now());
    const result = factor === 'totp' ? await totp(c, step, { commit }) : await backup(c, backupCodeHashes[0], commit);

    expect(result.ok).toBe(true);
    const after = await row();
    expect(after).toMatchObject({
      password: PASSWORD_HASH,
      emailConfirmedAt: commit.emailConfirmedAt,
      passwordResetGeneration: 1,
      authVersion: 1,
      mfaFenceVersion: 1,
      apiCredentialVersion: 2,
      mfaChallenges: [],
      mfaAttempts: { windowStartedAt: null, count: 0 },
    });
    expect((await PAT.findById(pat._id))?.revokedAt).not.toBeNull();
    expect((await RefreshToken.findById(refresh._id))?.revokedAt).not.toBeNull();
    expect((await totp(sibling, step + 1)).ok).toBe(false);
    if (factor === 'totp') {
      expect(after.lastUsedTotpStep).toBe(step);
    } else {
      expect(after).not.toHaveProperty('lastUsedTotpStep');
      expect(after.mfa.totp.backupCodeHashes).toEqual(backupCodeHashes.slice(1));
      for (const again of [undefined, commit]) {
        expect(await backup({ ...(await challengeFixture(crowi, userId)) }, backupCodeHashes[0], again)).toEqual({
          ok: false,
          reason: 'backup-code-mismatch',
        });
      }
    }
  });

  it('returns a user without secrets', async () => {
    const result = await backup(await challengeFixture(crowi, userId), backupCodeHashes[0]);
    const user = (result as { user: UserDocument }).user;
    expect(user.mfa?.totp?.secretEncrypted).toBeUndefined();
  });
});
