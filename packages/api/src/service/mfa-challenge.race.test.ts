import type { Types } from 'mongoose';

import { challengeFixture, enrollTotpForTest } from 'src/test/mfa-fixtures';
import { crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';
import { timeStepOf } from 'src/util/totp';

import { consumeBackupChallenge, consumeTotpChallenge, spendAttempt } from './mfa-challenge';

describe('service/mfa-challenge concurrency', () => {
  let userId: Types.ObjectId;
  let backupCodeHashes: string[];
  const parallel = <T>(run: () => Promise<T>) => Promise.all(Array.from({ length: 12 }, run));

  beforeAll(async () => {
    ({
      user: { _id: userId },
    } = await createTestUser({ name: 'Race', username: 'mfa-race', email: 'mfa-race@example.com' }));
  });
  beforeEach(async () => {
    ({ backupCodeHashes } = await enrollTotpForTest(crowi, userId));
  });

  it('never spends more than the cap', async () => {
    const c = await challengeFixture(crowi, userId);
    const results = await parallel(() => spendAttempt(crowi, { token: c.token, bindingSecret: c.bindingSecret, now: new Date() }));
    expect(results.filter((r) => r.ok)).toHaveLength(5);
    expect((await crowi.model('User').collection.findOne({ _id: userId }))?.mfaAttempts.count).toBe(5);
  });

  it('lets only one TOTP consume of a challenge succeed', async () => {
    const c = await challengeFixture(crowi, userId);
    let step = timeStepOf(Date.now());
    // Distinct, increasing steps, so only the challenge itself can stop a second success.
    const results = await parallel(() =>
      consumeTotpChallenge(crowi, { userId, tokenHash: c.tokenHash, fenceVersion: c.fenceVersion, matchedStep: step++, now: new Date() }),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it('lets only one backup consume of a challenge succeed', async () => {
    const c = await challengeFixture(crowi, userId);
    let i = 0;
    // Distinct codes, for the same reason.
    const results = await parallel(() =>
      consumeBackupChallenge(crowi, {
        userId,
        tokenHash: c.tokenHash,
        fenceVersion: c.fenceVersion,
        backupCodeHash: backupCodeHashes[i++ % backupCodeHashes.length],
        now: new Date(),
      }),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });
});
