import mongoose from 'mongoose';

import { crowi } from 'src/test/setup';

import { MigrationRunner } from '../runner';
import { allMigrations } from './index';
import { userMfaState } from './user-mfa-state';

describe('migration/user-mfa-state', () => {
  const users = () => mongoose.connection.collection('users');

  it('is a boot migration registered in the barrel', () => {
    expect(userMfaState).toMatchObject({ layer: 'boot' });
    expect(allMigrations).toContain(userMfaState);
  });

  it('sets explicit zeroes where the counters are missing or not numbers, once, and touches nothing else', async () => {
    const insert = async (extra: Record<string, unknown>) => {
      const _id = new mongoose.Types.ObjectId();
      await users().insertOne({ _id, email: `${_id.toHexString()}@example.com`, username: `u${_id.toHexString()}`, ...extra });
      return _id;
    };
    const missing = await insert({ authVersion: 3 });
    const nulled = await insert({ mfaFenceVersion: null, activationGeneration: '1' });
    const raised = await insert({ mfaFenceVersion: 4, activationGeneration: 2 });
    const row = (_id: mongoose.Types.ObjectId) => users().findOne({ _id });
    const runner = new MigrationRunner(crowi);
    expect(await runner.isPending(userMfaState)).toBe(true);

    expect((await runner.apply(userMfaState)).result).toBe('applied');

    expect(await row(missing)).toMatchObject({ mfaFenceVersion: 0, activationGeneration: 0, authVersion: 3 });
    expect(await row(missing)).not.toHaveProperty('passwordResetGeneration');
    expect(await row(nulled)).toMatchObject({ mfaFenceVersion: 0, activationGeneration: 0 });
    expect(await row(raised)).toMatchObject({ mfaFenceVersion: 4, activationGeneration: 2 });
    expect(await runner.isPending(userMfaState)).toBe(false);
    for (const stage of userMfaState.stages) {
      expect(await stage.fn({ db: mongoose.connection.db!, dryRun: false, logger: console } as never)).toMatchObject({ transformed: 0 });
    }
  });
});
