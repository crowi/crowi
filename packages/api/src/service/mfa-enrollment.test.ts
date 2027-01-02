import { Types } from 'mongoose';

import { listSecurityEvents } from 'src/models/security-event';
import { crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';
import { totpCodeForTest } from 'src/test/mfa-fixtures';
import { canonicalizeBackupCode, hashBackupCode } from 'src/util/backup-code';
import { resetKeyProvider } from 'src/util/crypto';
import { decryptMfaSecret } from 'src/util/mfa-secret-crypto';

import { beginTotpEnrollment, confirmTotpEnrollment, disableTotp, replaceBackupCodes } from './mfa-enrollment';
import { resetAllCredentials } from './mfa-reset';

describe('service/mfa-enrollment', () => {
  const User = () => crowi.model('User');
  let userId: Types.ObjectId;

  beforeAll(async () => {
    ({
      user: { _id: userId },
    } = await createTestUser({ name: 'Enroll', username: 'mfa-enroll', email: 'mfa-enroll@example.com' }));
  });
  beforeEach(async () => {
    await User().collection.updateOne({ _id: userId }, { $unset: { mfa: '', lastUsedTotpStep: '' }, $set: { authVersion: 0, mfaFenceVersion: 0 } });
    await crowi.getMongo().connection.collection('securityevents').deleteMany({});
  });

  const row = async () => (await User().collection.findOne({ _id: userId }))!;
  const kinds = async () => (await listSecurityEvents(crowi, { userId, limit: 10 })).map((e) => e.kind);

  async function enroll() {
    const now = new Date();
    const begun = await beginTotpEnrollment(crowi, { userId, now });
    if (!begun.ok) throw new Error(begun.reason);
    const code = await totpCodeForTest(begun.secret, now);
    const confirmed = await confirmTotpEnrollment(crowi, { userId, code, now });
    return { secret: begun.secret, code, now, confirmed };
  }

  it('writes nothing when there is no encryption key', async () => {
    const original = process.env.CROWI_ENCRYPTION_KEY;
    delete process.env.CROWI_ENCRYPTION_KEY;
    resetKeyProvider();
    try {
      const before = await row();
      expect(await beginTotpEnrollment(crowi, { userId, now: new Date() })).toEqual({ ok: false, reason: 'encryption-unavailable' });
      expect(await row()).toEqual(before);
    } finally {
      process.env.CROWI_ENCRYPTION_KEY = original;
      resetKeyProvider();
    }
  });

  it('enables only once a code from the stored pending secret verifies', async () => {
    const now = new Date();
    const begun = await beginTotpEnrollment(crowi, { userId, now });
    if (!begun.ok) throw new Error(begun.reason);
    const stored = await User().findById(userId).select('+mfa.totp.pendingEnrollment.secretEncrypted');
    expect(decryptMfaSecret(stored?.mfa?.totp?.pendingEnrollment?.secretEncrypted)).toBe(begun.secret);
    expect(stored?.mfa?.totp?.enabledAt).toBeNull();
    await User().collection.updateOne({ _id: userId }, { $set: { mfaChallenges: [{ tokenHash: 'h' }] } });
    const code = await totpCodeForTest(begun.secret, now);
    expect(await confirmTotpEnrollment(crowi, { userId, code: '12345', now })).toEqual({ ok: false, reason: 'invalid-code' });

    const confirmed = await confirmTotpEnrollment(crowi, { userId, code, now });

    if (!confirmed.ok) throw new Error(confirmed.reason);
    expect(confirmed.auditRecorded).toBe(true);
    const after = await row();
    expect(after).toMatchObject({ authVersion: 1, mfaFenceVersion: 1, mfaChallenges: [], lastUsedTotpStep: Math.floor(now.getTime() / 30_000) });
    expect(after.mfa.totp.enabledAt).toEqual(now);
    expect(after.mfa.totp).not.toHaveProperty('pendingEnrollment');
    expect(decryptMfaSecret(after.mfa.totp.secretEncrypted)).toBe(begun.secret);
    expect(after.mfa.totp.backupCodeHashes).toEqual(confirmed.backupCodes.map((c) => hashBackupCode(canonicalizeBackupCode(c))));
    expect(await kinds()).toEqual(['two_factor.enabled']);
    expect(await confirmTotpEnrollment(crowi, { userId, code, now })).toEqual({ ok: false, reason: 'already-enabled' });
    expect(await beginTotpEnrollment(crowi, { userId, now })).toEqual({ ok: false, reason: 'already-enabled' });
  });

  it('rejects a pending enrollment after ten minutes, and one that cannot be decrypted', async () => {
    const now = new Date();
    const begun = await beginTotpEnrollment(crowi, { userId, now });
    if (!begun.ok) throw new Error(begun.reason);
    const later = new Date(now.getTime() + 10 * 60_000);
    const code = await totpCodeForTest(begun.secret, later);
    expect(await confirmTotpEnrollment(crowi, { userId, code, now: later })).toEqual({ ok: false, reason: 'enrollment-expired' });

    await User().collection.updateOne({ _id: userId }, { $set: { 'mfa.totp.pendingEnrollment.secretEncrypted': 'plain' } });
    expect(await confirmTotpEnrollment(crowi, { userId, code, now })).toEqual({ ok: false, reason: 'secret-unusable' });
    await User().collection.updateOne({ _id: userId }, { $unset: { mfa: '' } });
    expect(await confirmTotpEnrollment(crowi, { userId, code, now })).toEqual({ ok: false, reason: 'no-pending-enrollment' });
  });

  it('disables by removing the state and moving the fences, idempotently', async () => {
    await enroll();
    await User().collection.updateOne({ _id: userId }, { $set: { mfaChallenges: [{ tokenHash: 'h' }], mfaAttempts: { count: 3 } } });

    const disabled = await disableTotp(crowi, { userId, now: new Date() });

    expect(disabled).toMatchObject({ ok: true, changed: true, auditRecorded: true });
    const after = await row();
    expect(after.mfa?.totp).toBeUndefined();
    expect(after).toMatchObject({
      authVersion: 2,
      mfaFenceVersion: 2,
      mfaChallenges: [],
      lastUsedTotpStep: null,
      mfaAttempts: { windowStartedAt: null, count: 0 },
    });
    expect(await kinds()).toContain('two_factor.disabled');
    expect(await disableTotp(crowi, { userId, now: new Date() })).toEqual({ ok: true, changed: false });
    expect(await disableTotp(crowi, { userId: new Types.ObjectId(), now: new Date() })).toEqual({ ok: false, reason: 'user-not-found' });
    expect(await beginTotpEnrollment(crowi, { userId: new Types.ObjectId(), now: new Date() })).toEqual({ ok: false, reason: 'user-not-found' });
  });

  it('replaces backup codes without touching API credentials', async () => {
    for (const id of [userId, new Types.ObjectId()]) {
      expect(await replaceBackupCodes(crowi, { userId: id, now: new Date() })).toEqual({ ok: false, reason: 'not-enabled' });
    }
    const { confirmed } = await enroll();
    if (!confirmed.ok) throw new Error(confirmed.reason);
    await User().collection.updateOne({ _id: userId }, { $set: { mfaChallenges: [{ tokenHash: 'h' }] } });
    const before = await row();

    const replaced = await replaceBackupCodes(crowi, { userId, now: new Date() });

    if (!replaced.ok) throw new Error(replaced.reason);
    const after = await row();
    expect(replaced.backupCodes).toHaveLength(10);
    expect(after.mfa.totp.backupCodeHashes).toEqual(replaced.backupCodes.map((c) => hashBackupCode(canonicalizeBackupCode(c))));
    expect(after.mfa.totp.backupCodeHashes).not.toEqual(before.mfa.totp.backupCodeHashes);
    expect(after).toMatchObject({ authVersion: 2, mfaFenceVersion: 2, mfaChallenges: [], apiCredentialVersion: before.apiCredentialVersion });
    expect(await kinds()).toContain('two_factor.backup_codes_regenerated');
  });

  it.each([
    ['disable', () => disableTotp(crowi, { userId, now: new Date() })],
    ['a credential reset', () => resetAllCredentials(crowi, { userId, reason: 'test' })],
  ])('can enroll again after %s', async (_label, remove) => {
    await enroll();
    expect((await remove()).ok).toBe(true);
    expect((await enroll()).confirmed.ok).toBe(true);
  });
});
