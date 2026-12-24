import { userMfaState } from 'src/migration/migrations/user-mfa-state';
import { MigrationRunner } from 'src/migration/runner';
import { enrollTotpForTest } from 'src/test/mfa-fixtures';
import { crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';

import { isTotpEnabled } from './user-authentication-state';

describe('models/user two-factor fields', () => {
  const User = () => crowi.model('User');
  const seed = async (tag: string) => (await createTestUser({ name: tag, username: tag, email: `${tag}@example.com` })).user;

  it('stamps explicit zeroes on a new user, without schema defaults', async () => {
    const user = await seed('mfa-new');
    const row = await User().collection.findOne({ _id: user._id });
    expect(row).toMatchObject({ mfaFenceVersion: 0, activationGeneration: 0 });
    for (const field of ['mfaChallenges', 'mfaAttempts', 'lastUsedTotpStep']) expect(row).not.toHaveProperty(field);
    for (const path of ['mfaFenceVersion', 'activationGeneration'])
      expect((User().schema.path(path) as unknown as { defaultValue?: unknown }).defaultValue).toBeUndefined();
    expect(await new MigrationRunner(crowi).isPending(userMfaState)).toBe(false);
  });

  it('keeps secrets out of default queries and out of serialization of documents that selected them', async () => {
    const user = await seed('mfa-secrets');
    await enrollTotpForTest(crowi, user._id);
    await User().collection.updateOne(
      { _id: user._id },
      { $set: { 'mfa.totp.pendingEnrollment': { secretEncrypted: 'enc:v1:a:b:c', expiresAt: new Date() }, mfaChallenges: [{ tokenHash: 'h' }] } },
    );
    const secretsOf = (object: Record<string, any>) => [
      object.mfaChallenges,
      object.mfa?.totp?.secretEncrypted,
      object.mfa?.totp?.backupCodeHashes,
      object.mfa?.totp?.pendingEnrollment?.secretEncrypted,
    ];
    const absent = [undefined, undefined, undefined, undefined];

    const plain = await User().findById(user._id);
    expect([
      plain?.mfaChallenges,
      plain?.mfa?.totp?.secretEncrypted,
      plain?.mfa?.totp?.backupCodeHashes,
      plain?.mfa?.totp?.pendingEnrollment?.secretEncrypted,
    ]).toEqual(absent);

    const selected = await User()
      .findById(user._id)
      .select('+mfa.totp.secretEncrypted +mfa.totp.backupCodeHashes +mfa.totp.pendingEnrollment.secretEncrypted +mfaChallenges');
    expect(selected?.mfa?.totp?.secretEncrypted).toBeDefined();
    expect(selected?.mfaChallenges).toHaveLength(1);
    for (const serialized of [selected!.toJSON(), selected!.toObject()]) {
      expect(secretsOf(serialized)).toEqual(absent);
      expect((serialized as any).mfa.totp.enabledAt).toBeInstanceOf(Date);
    }
  });

  it('reads an enrolled user as enrolled although the secret is not selected', async () => {
    const user = await seed('mfa-enrolled');
    await enrollTotpForTest(crowi, user._id);
    const found = (await User().findById(user._id))!;
    for (const doc of [found, await found.populateSecrets()]) expect(isTotpEnabled(doc)).toBe(true);
    expect(isTotpEnabled(await seed('mfa-not-enrolled'))).toBe(false);
  });

  it('indexes challenge token hashes without a unique constraint', async () => {
    await User().init();
    const index = (await User().collection.indexes()).find((i) => i.key['mfaChallenges.tokenHash'] === 1);
    expect(index).toBeDefined();
    expect(index?.unique).toBeFalsy();
  });
});

describe('models/user passkey fields', () => {
  const User = () => crowi.model('User');
  const seed = async (tag: string) => (await createTestUser({ name: tag, username: tag, email: `${tag}@example.com` })).user;
  const passkey = (credentialId: string) => ({ id: credentialId, credentialId, publicKey: Buffer.from('k'), rpId: 'wiki.example.com', name: 'n' });

  beforeAll(async () => {
    await User().init();
  });

  it('reads a row without them as unregistered, and keeps them out of default queries and serialization', async () => {
    const user = await seed('pk-hidden');
    expect((await User().findById(user._id).select('+mfa.passkeys +mfa.passkeyUserHandle'))?.mfa?.passkeys).toBeUndefined();
    await User().collection.updateOne({ _id: user._id }, { $set: { 'mfa.passkeys': [passkey('cred-zzz')], 'mfa.passkeyUserHandle': 'handle' } });
    const plain = await User().findById(user._id);
    expect([plain?.mfa?.passkeys, plain?.mfa?.passkeyUserHandle]).toEqual([undefined, undefined]);
    const selected = (await User().findById(user._id).select('+mfa.passkeys +mfa.passkeyUserHandle'))!;
    expect(selected.mfa?.passkeys).toHaveLength(1);
    for (const serialized of [selected.toJSON(), selected.toObject()]) expect(JSON.stringify(serialized)).not.toContain('cred-zzz');
    for (const serialized of [selected.toJSON(), selected.toObject()]) expect(JSON.stringify(serialized)).not.toContain('passkeyUserHandle');
  });

  it('serves the credential id lookup of a sign-in from the index', async () => {
    const plan = await User()
      .find({ 'mfa.passkeys.credentialId': { $eq: 'some-credential', $type: 'string' } })
      .explain('queryPlanner');
    const winning = JSON.stringify((plan as unknown as { queryPlanner: { winningPlan: unknown } }).queryPlanner.winningPlan);
    expect(winning).toContain('user_passkey_credential_unique');
    expect(winning).not.toContain('COLLSCAN');
  });

  it('keeps a credential id and a user handle unique across accounts, without folding case', async () => {
    const [first, second, third] = [await seed('pk-first'), await seed('pk-second'), await seed('pk-third')];
    const set = (id: unknown, update: Record<string, unknown>) => User().collection.updateOne({ _id: id as never }, { $set: update });
    await set(first._id, { 'mfa.passkeys': [passkey('same')], 'mfa.passkeyUserHandle': 'h1' });
    await expect(set(second._id, { 'mfa.passkeys': [passkey('same')] })).rejects.toMatchObject({ code: 11000 });
    await expect(set(second._id, { 'mfa.passkeyUserHandle': 'h1' })).rejects.toMatchObject({ code: 11000 });
    await set(second._id, { 'mfa.passkeys': [passkey('SAME')], 'mfa.passkeyUserHandle': 'H1' });
    // Rows without them, and empty lists, do not collide.
    await set(third._id, { 'mfa.passkeys': [] });
    await set((await seed('pk-fourth'))._id, { 'mfa.passkeys': [] });
    // MongoDB accepts a repeat within one document, so the registration filter is what stops it.
    await set(third._id, { 'mfa.passkeys': [passkey('twice'), passkey('twice')] });
  });
});
