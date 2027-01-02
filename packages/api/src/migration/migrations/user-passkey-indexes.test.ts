import mongoose from 'mongoose';

import { crowi } from 'src/test/setup';

import { MigrationRunner } from '../runner';
import { allMigrations } from './index';
import { userPasskeyIndexes } from './user-passkey-indexes';

describe('migration/user-passkey-indexes', () => {
  const users = () => mongoose.connection.collection('users');
  const challenges = () => mongoose.connection.collection('webauthnchallenges');
  const names = async (collection: ReturnType<typeof users>) => (await collection.indexes()).map((index) => index.name);
  const dropAll = async () => {
    for (const [collection, name] of [
      [users(), 'user_passkey_credential_unique'],
      [users(), 'user_passkey_user_handle_unique'],
      [challenges(), 'expiresAt_1'],
    ] as const) {
      await collection.dropIndex(name).catch(() => undefined);
    }
  };
  const apply = () => new MigrationRunner(crowi).apply(userPasskeyIndexes);

  beforeAll(async () => {
    await crowi.model('User').init();
    await crowi.model('WebAuthnChallenge').init();
  });

  it('is a boot migration registered in the barrel', () => {
    expect(userPasskeyIndexes).toMatchObject({ layer: 'boot' });
    expect(allMigrations).toContain(userPasskeyIndexes);
  });

  it('builds the three indexes on a database without them, once, and leaves old rows as they are', async () => {
    await dropAll();
    await users().insertOne({ email: 'old@example.com', username: 'old', mfa: { passkeys: [] } });
    const runner = new MigrationRunner(crowi);
    expect(await runner.isPending(userPasskeyIndexes)).toBe(true);
    expect((await apply()).result).toMatch(/applied/);
    expect(await names(users())).toEqual(expect.arrayContaining(['user_passkey_credential_unique', 'user_passkey_user_handle_unique']));
    expect((await challenges().indexes()).find((index) => index.name === 'expiresAt_1')).toMatchObject({ expireAfterSeconds: 0 });
    expect(await runner.isPending(userPasskeyIndexes)).toBe(false);
    expect((await apply()).result).toMatch(/applied/);
    expect(await users().findOne({ username: 'old' })).not.toHaveProperty('mfa.passkeyUserHandle');
  });

  it('fails with the index named when the data holds a duplicate', async () => {
    await dropAll();
    const row = (name: string) => ({ email: `${name}@example.com`, username: name, mfa: { passkeys: [{ credentialId: 'same' }] } });
    await users().insertMany([row('dup-a'), row('dup-b')]);
    await expect(apply()).rejects.toThrow(/user_passkey_credential_unique/);
    await users().deleteMany({ username: { $in: ['dup-a', 'dup-b'] } });
  });

  it('fails when an index of that name has another definition', async () => {
    await dropAll();
    await users().createIndex({ 'mfa.passkeys.credentialId': 1 }, { name: 'user_passkey_credential_unique' });
    await expect(apply()).rejects.toThrow(/user_passkey_credential_unique/);
    await dropAll();
    expect((await apply()).result).toMatch(/applied/);
  });
});
