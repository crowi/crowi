import { Types } from 'mongoose';

import { enrollTotpForTest } from 'src/test/mfa-fixtures';
import { crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';

import { acknowledgeBackupCodes, readTwoFactorStatus, resolveInstanceDisplayName } from './two-factor-self-service';

describe('service/two-factor-self-service', () => {
  const User = () => crowi.model('User');
  let userId: Types.ObjectId;
  let hashes: string[];
  let generatedAt: Date;

  beforeAll(async () => {
    const { user } = await createTestUser({ name: 'Self', username: 'mfa-self', email: 'mfa-self@example.com' });
    user.setPassword('correct horse 1!');
    await user.save();
    userId = user._id;
  });
  beforeEach(async () => {
    ({ backupCodeHashes: hashes } = await enrollTotpForTest(crowi, userId));
    generatedAt = (await User().findById(userId))!.mfa!.totp!.backupCodesGeneratedAt!;
  });

  const disable = () => User().collection.updateOne({ _id: userId }, { $unset: { mfa: '' } });

  it('reports the status without loading the secrets', async () => {
    const status = await readTwoFactorStatus(crowi, { userId });
    expect(status).toEqual({
      enabled: true,
      enabledAt: expect.any(String),
      backupCodesRemaining: 10,
      backupCodesConfirmed: false,
      hasPassword: true,
      encryptionAvailable: true,
    });
    expect(await readTwoFactorStatus(crowi, { userId: new Types.ObjectId() })).toBeNull();
  });

  it('confirms only the set the caller saw', async () => {
    const input = { userId, generatedAt, now: new Date() };
    expect(await acknowledgeBackupCodes(crowi, input)).toEqual({ ok: true, confirmed: true });
    expect(await acknowledgeBackupCodes(crowi, input)).toEqual({ ok: true, confirmed: true });

    await User().collection.updateOne(
      { _id: userId },
      { $set: { 'mfa.totp.backupCodesGeneratedAt': new Date(generatedAt.getTime() + 1000), 'mfa.totp.backupCodesConfirmedAt': null } },
    );
    expect(await acknowledgeBackupCodes(crowi, input)).toEqual({ ok: true, confirmed: false });
    expect((await User().findById(userId))!.mfa!.totp!.backupCodesConfirmedAt).toBeNull();

    await disable();
    expect(await acknowledgeBackupCodes(crowi, input)).toEqual({ ok: false, reason: 'not-enabled' });
  });

  it('falls back to Crowi when the instance has no title', () => {
    const config = jest.spyOn(crowi, 'getConfig');
    for (const [title, expected] of [
      ['Team Wiki', 'Team Wiki'],
      ['   ', 'Crowi'],
      [undefined, 'Crowi'],
    ] as const) {
      config.mockReturnValue({ crowi: { 'app:title': title } } as unknown as ReturnType<typeof crowi.getConfig>);
      expect(resolveInstanceDisplayName(crowi)).toBe(expected);
    }
    config.mockRestore();
  });
});
