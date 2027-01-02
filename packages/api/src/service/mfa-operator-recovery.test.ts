import { type ChildProcessByStdio, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { Readable } from 'node:stream';

import mongoose, { Types } from 'mongoose';

import { listSecurityEvents } from 'src/models/security-event';
import { enrollTotpForTest } from 'src/test/mfa-fixtures';
import { crowi, MONGO_URI } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';
import { checkWsCredential } from 'src/util/ws-credential';

import {
  classifyTwoFactorRecoveryIdentifier,
  disableTwoFactorByOperator,
  purgePasskeysWhileStopped,
  resolveTwoFactorRecoveryTarget,
  TWO_FACTOR_RECOVERY_USER_PROJECTION,
} from './mfa-operator-recovery';
import * as mfaReset from './mfa-reset';

const User = () => crowi.model('User');
const seed = async (tag: string, { username, admin = false }: { username?: string; admin?: boolean } = {}) => {
  const { user } = await createTestUser({ name: tag, username: tag, email: `${tag}@example.com`, admin });
  // Written past validation: an older installer allowed names the schema now rejects.
  if (username) await crowi.model('User').collection.updateOne({ _id: user._id }, { $set: { username } });
  return user;
};
const enrolled = async (tag: string, options?: { username?: string; admin?: boolean }) => {
  const user = await seed(tag, options);
  await enrollTotpForTest(crowi, user._id);
  return user;
};
const row = async (_id: Types.ObjectId) => (await User().collection.findOne({ _id }))!;
const events = (userId: Types.ObjectId) => listSecurityEvents(crowi, { userId, limit: 10 });
const disable = (userId: Types.ObjectId, reason = 'lost device') => disableTwoFactorByOperator(crowi, { userId: String(userId), reason });

const FENCES = ['authVersion', 'mfaFenceVersion', 'passwordResetGeneration', 'activationGeneration', 'apiCredentialVersion'] as const;
const fencesOf = (doc: Record<string, unknown>) => Object.fromEntries(FENCES.map((field) => [field, (doc[field] as number | undefined) ?? 0]));

/** Every fence moved by one and the second factor is gone. */
function expectReset(before: Record<string, unknown>, after: Record<string, any>) {
  const previous = fencesOf(before);
  // A row without `apiCredentialVersion` counts as 1.
  previous.apiCredentialVersion = (before.apiCredentialVersion as number | undefined) ?? 1;
  expect(fencesOf(after)).toEqual(Object.fromEntries(FENCES.map((field) => [field, previous[field] + 1])));
  expect(after.mfa?.totp).toBeUndefined();
  expect(after.mfaChallenges).toEqual([]);
  expect(after.lastUsedTotpStep).toBeNull();
}

describe('service/mfa-operator-recovery', () => {
  it('names the linked sign-in accounts that survive the reset, and succeeds when they cannot be read', async () => {
    const linked = await enrolled('recover-linked');
    await crowi.model('UserIdentity').create([
      { userId: linked._id, provider: 'google', providerUserId: 'recover-linked-g' },
      { userId: linked._id, provider: 'github', providerUserId: 'recover-linked-h' },
    ]);
    expect(await disable(linked._id)).toMatchObject({ ok: true, changed: true, linkedProviders: ['github', 'google'] });

    const unreadable = await enrolled('recover-unreadable');
    const spy = jest.spyOn(crowi.model('UserIdentity'), 'find').mockImplementationOnce(() => {
      throw new Error('down');
    });
    try {
      expect(await disable(unreadable._id)).toMatchObject({ ok: true, changed: true, linkedProviders: null });
    } finally {
      spy.mockRestore();
    }
  });

  it('classifies an identifier by its shape', () => {
    expect(classifyTwoFactorRecoveryIdentifier('0123456789ABCDEF01234567')).toBe('id');
    expect(classifyTwoFactorRecoveryIdentifier('a@example.com')).toBe('email');
    expect(classifyTwoFactorRecoveryIdentifier('first.last')).toBe('username');
    expect(classifyTwoFactorRecoveryIdentifier('0123456789abcdef0123456')).toBe('username');
    expect(classifyTwoFactorRecoveryIdentifier('')).toBeNull();
    expect(classifyTwoFactorRecoveryIdentifier('   ')).toBeNull();
  });

  it('resolves by id, or by email / username in any casing', async () => {
    const user = await seed('recover-resolve', { username: 'first.last' });
    const target = {
      userId: String(user._id),
      username: 'first.last',
      email: 'recover-resolve@example.com',
      name: 'recover-resolve',
      status: 'active',
      lang: 'en',
      twoFactorEnabled: false,
      passkeyCount: 0,
    };
    for (const identifier of [String(user._id), 'Recover-Resolve@Example.COM', 'First.Last']) {
      expect(await resolveTwoFactorRecoveryTarget(crowi, { identifier })).toEqual({ ok: true, target });
    }
    for (const identifier of [String(new Types.ObjectId()), 'nobody@example.com', 'nobody']) {
      expect(await resolveTwoFactorRecoveryTarget(crowi, { identifier })).toEqual({ ok: false, reason: 'user-not-found' });
    }
    expect(await disableTwoFactorByOperator(crowi, { userId: 'nope', reason: 'x' })).toEqual({ ok: false, reason: 'user-not-found' });
    expect(await disable(new Types.ObjectId())).toEqual({ ok: false, reason: 'user-not-found' });

    const findOne = jest.spyOn(User(), 'findOne');
    const findById = jest.spyOn(User(), 'findById');
    expect(await resolveTwoFactorRecoveryTarget(crowi, { identifier: '  ' })).toEqual({ ok: false, reason: 'invalid-identifier' });
    expect(findOne).not.toHaveBeenCalled();
    expect(findById).not.toHaveBeenCalled();
    findOne.mockRestore();
    findById.mockRestore();
  });

  it('prefers the id over a username that looks like one', async () => {
    const owner = await seed('recover-id-owner');
    await seed('recover-hex-name', { username: String(owner._id) });

    expect(await resolveTwoFactorRecoveryTarget(crowi, { identifier: String(owner._id) })).toMatchObject({ target: { userId: String(owner._id) } });
  });

  it('resets the only administrator without Redis, records one event, and does nothing on a rerun', async () => {
    await User().updateMany({}, { $set: { admin: false } });
    const user = await enrolled('recover-admin', { admin: true });
    await User().collection.updateOne({ _id: user._id }, { $set: { lastUsedTotpStep: 5, mfaChallenges: [{ tokenHash: 'h' }] } });
    const before = await row(user._id);
    expect(crowi.redis).toBeNull();

    expect(await disable(user._id)).toEqual({ ok: true, changed: true, auditRecorded: true, linkedProviders: [], passkeysRemoved: 0 });

    expectReset(before, await row(user._id));
    expect(await events(user._id)).toEqual([expect.objectContaining({ kind: 'two_factor.admin_reset', actorId: null, reason: 'lost device' })]);
    const fresh = (await User().findById(user._id))!;
    expect(fresh.authVersion).toBe((before.authVersion ?? 0) + 1);

    // A web realtime connection opened before the reset is closed by the next recheck.
    const web = (authVersion: number) => checkWsCredential(crowi, String(user._id), { kind: 'web', authVersion }, 'pages:read');
    expect(await web(before.authVersion ?? 0)).toBe('revoked');
    expect(await web(fresh.authVersion!)).toBe('live');

    const after = await row(user._id);
    expect(await disable(user._id)).toEqual({ ok: true, changed: false });
    expect(await row(user._id)).toEqual(after);
    expect(await events(user._id)).toHaveLength(1);
  });

  it.each([
    ['admin', String(new Types.ObjectId())],
    ['operator', undefined],
  ] as const)('records a removed passkey as done by the %s', async (source, actorId) => {
    const user = await enrolled(`recover-source-${source}`);
    await User().collection.updateOne({ _id: user._id }, { $set: { 'mfa.passkeys': [{ id: 'k', credentialId: `source-${source}` }] } });

    expect(await disableTwoFactorByOperator(crowi, { userId: String(user._id), reason: 'lost device', actorId })).toMatchObject({ passkeysRemoved: 1 });

    const recovery = (await events(user._id)).find((event) => event.kind === 'passkey.recovery');
    expect(recovery?.metadata).toMatchObject({ source });
    expect(String(recovery?.actorId ?? null)).toBe(String(actorId ?? null));
  });

  it('succeeds when the stored secret cannot be decrypted', async () => {
    const user = await enrolled('recover-broken-secret');
    await User().collection.updateOne({ _id: user._id }, { $set: { 'mfa.totp.secretEncrypted': 'enc:v1:broken' } });

    expect(await disable(user._id)).toMatchObject({ ok: true, changed: true });
  });

  it('writes nothing for an account without two-factor, pending enrollment included', async () => {
    const plain = await seed('recover-plain');
    const pending = await seed('recover-pending');
    await User().collection.updateOne(
      { _id: pending._id },
      { $set: { 'mfa.totp': { enabledAt: null, pendingEnrollment: { secretEncrypted: 'enc:v1:pending', expiresAt: new Date(Date.now() + 60_000) } } } },
    );
    for (const user of [plain, pending]) {
      const before = await row(user._id);

      expect(await disable(user._id)).toEqual({ ok: true, changed: false });

      expect(await row(user._id)).toEqual(before);
      expect(await events(user._id)).toEqual([]);
    }
  });

  it('rejects a reason outside 1 to 500 characters before reading or writing', async () => {
    const user = await enrolled('recover-reason');
    const before = await row(user._id);

    for (const reason of ['', '   ', 'x'.repeat(501)]) {
      expect(await disable(user._id, reason)).toEqual({ ok: false, reason: 'invalid-reason' });
    }

    expect(await row(user._id)).toEqual(before);
    expect(await events(user._id)).toEqual([]);
  });

  it('never loads the two-factor secrets', async () => {
    const user = await enrolled('recover-projection');
    await User().collection.updateOne(
      { _id: user._id },
      {
        $set: {
          'mfa.totp.secretEncrypted': 'secret-sentinel',
          'mfa.totp.backupCodeHashes': ['hash-sentinel'],
          'mfa.totp.pendingEnrollment': { secretEncrypted: 'pending-sentinel' },
          mfaChallenges: [{ tokenHash: 'challenge-sentinel' }],
        },
      },
    );

    const read = (await User().findById(user._id).select(TWO_FACTOR_RECOVERY_USER_PROJECTION))!.toObject({ transform: false });
    expect(Object.keys(read.mfa!.totp!)).toEqual(['enabledAt']);
    expect(JSON.stringify(read)).not.toContain('sentinel');

    const select = jest.spyOn(mongoose.Query.prototype, 'select');
    await resolveTwoFactorRecoveryTarget(crowi, { identifier: String(user._id) });
    await resolveTwoFactorRecoveryTarget(crowi, { identifier: 'recover-projection' });
    await disableTwoFactorByOperator(crowi, { userId: String(new Types.ObjectId()), reason: 'x' });
    // Mongoose calls `select` with no projection of its own; only ours are strings.
    const selected = select.mock.calls.map(([projection]) => projection).filter((projection) => typeof projection === 'string');
    expect(selected).toEqual(Array.from({ length: 3 }, () => TWO_FACTOR_RECOVERY_USER_PROJECTION));
    select.mockRestore();
  });

  describe('passkeys', () => {
    const withKeys = async (tag: string, rpIds: string[], options: { totp?: boolean; status?: number } = {}) => {
      const user = options.totp ? await enrolled(tag) : await seed(tag);
      const passkeys = rpIds.map((rpId, i) => ({ id: `${i}`, credentialId: `${tag}-${i}`, rpId }));
      await User().collection.updateOne(
        { _id: user._id },
        { $set: { 'mfa.passkeys': passkeys, 'mfa.passkeyUserHandle': `${tag}-handle`, ...(options.status ? { status: options.status } : {}) } },
      );
      return user;
    };

    it.each([
      ['passkeys only', { totp: false }],
      ['two-factor and passkeys', { totp: true }],
    ])('resets an account with %s once, counting the keys without loading them', async (label, { totp }) => {
      const user = await withKeys(`recover-pk-${label.replaceAll(' ', '-')}`, ['a.example.com', 'b.example.com'], { totp });
      const before = await row(user._id);
      expect(await resolveTwoFactorRecoveryTarget(crowi, { identifier: String(user._id) })).toMatchObject({
        target: { twoFactorEnabled: totp, passkeyCount: 2 },
      });

      expect(await disable(user._id)).toMatchObject({ ok: true, changed: true, passkeysRemoved: 2 });

      const after = await row(user._id);
      expectReset(before, after);
      expect(after.mfa).toEqual({ passkeyUserHandle: expect.any(String) });
      expect((await events(user._id)).map((e) => e.kind).sort()).toEqual(['passkey.recovery', 'two_factor.admin_reset']);
      expect(await disable(user._id)).toEqual({ ok: true, changed: false });
    });

    it('neither mails nor boots plugins itself: the CLI sends the notice after it returns', async () => {
      const user = await withKeys('recover-pk-quiet', ['a.example.com']);
      const plugins = jest.spyOn(crowi, 'setupPlugins');
      const notice = jest.spyOn(crowi.getMailer(), 'sendPasskeyNotice');

      expect(await disable(user._id)).toMatchObject({ changed: true, passkeysRemoved: 1 });

      expect(plugins).not.toHaveBeenCalled();
      expect(notice).not.toHaveBeenCalled();
      plugins.mockRestore();
      notice.mockRestore();
    });

    it('reports no change when the factors went away between the check and the reset', async () => {
      const user = await withKeys('recover-pk-raced', ['a.example.com']);
      const reset = jest.spyOn(mfaReset, 'resetAllCredentials').mockResolvedValueOnce({ ok: false, reason: 'nothing-to-reset' });
      expect(await disable(user._id)).toEqual({ ok: true, changed: false });
      reset.mockRestore();
    });

    it('purges every key of every account and every challenge, and only touches accounts that had keys', async () => {
      await User().updateMany({}, { $unset: { 'mfa.passkeys': '' } });
      const active = await withKeys('purge-active', ['a.example.com', 'b.example.com'], { totp: true });
      const suspended = await withKeys('purge-suspended', ['a.example.com'], { status: User().STATUS_SUSPENDED });
      const untouched = await seed('purge-none');
      await crowi.model('WebAuthnChallenge').collection.insertOne({ _id: 'x' as never, kind: 'budget', expiresAt: new Date() });
      const before = await Promise.all([row(active._id), row(suspended._id), row(untouched._id)]);

      const fail = jest.spyOn(User(), 'updateMany').mockRejectedValueOnce(new Error('down') as never);
      await expect(purgePasskeysWhileStopped(crowi)).rejects.toThrow('down');
      fail.mockRestore();
      expect((await row(active._id)).mfa.passkeys).toHaveLength(2);

      expect(await purgePasskeysWhileStopped(crowi)).toEqual({ affectedAccounts: 2, remainingPasskeys: 0, remainingChallenges: 0 });
      const after = await Promise.all([row(active._id), row(suspended._id), row(untouched._id)]);
      for (const index of [0, 1]) {
        expect(after[index].mfa.passkeys).toBeUndefined();
        expect(after[index].authVersion).toBe((before[index].authVersion ?? 0) + 1);
        expect(after[index].mfaFenceVersion).toBe((before[index].mfaFenceVersion ?? 0) + 1);
        expect(after[index].mfa.passkeyUserHandle).toBe(before[index].mfa.passkeyUserHandle);
        expect(after[index].password).toBe(before[index].password);
      }
      expect(after[0].mfa.totp).toEqual(before[0].mfa.totp);
      expect(after[2]).toEqual(before[2]);
      // Run again, and again after an older build reset something and the wiki was upgraded.
      await User().collection.updateOne({ _id: active._id }, { $inc: { authVersion: 1 } });
      expect(await purgePasskeysWhileStopped(crowi)).toEqual({ affectedAccounts: 0, remainingPasskeys: 0, remainingChallenges: 0 });
    });
  });

  describe('boot without Config (separate process)', () => {
    const API_PACKAGE_DIR = path.resolve(__dirname, '..', '..');
    const WORKER_PATH = path.join('src', 'test', 'mfa-recovery-boot-worker.ts');
    const CONFIG_KEY = 'mfa-recovery-boot:sealed';
    const base64 = (bytes: number) => randomBytes(bytes).toString('base64');

    beforeAll(async () => {
      await crowi.model('Config').collection.insertOne({ ns: 'crowi', key: CONFIG_KEY, value: `enc:v1:${base64(12)}:${base64(16)}:${base64(24)}` });
    });
    afterAll(async () => {
      await crowi.model('Config').collection.deleteOne({ key: CONFIG_KEY });
    });

    function runWorker(encryptionKey: string | null, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
      const env: NodeJS.ProcessEnv = { ...process.env, MONGO_URI };
      // Empty rather than unset would do the same, but the point is a deployment that lost the variable.
      delete env.CROWI_ENCRYPTION_KEY;
      if (encryptionKey !== null) env.CROWI_ENCRYPTION_KEY = encryptionKey;
      return new Promise((resolve, reject) => {
        const child: ChildProcessByStdio<null, Readable, Readable> = spawn(process.execPath, ['--import', require.resolve('tsx'), WORKER_PATH, ...args], {
          cwd: API_PACKAGE_DIR,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        child.once('error', reject);
        child.once('close', (code) => resolve({ code, stdout, stderr }));
      });
    }

    it.each([
      ['no key', null],
      ['another key', Buffer.alloc(32, 0x11).toString('base64')],
    ])('resets an account with %s', async (label, key) => {
      const user = await enrolled(`recover-boot-${label.replace(' ', '-')}`);
      const before = await row(user._id);

      const { code, stdout, stderr } = await runWorker(key, ['without-config', String(user._id)]);

      expect({ code, stderr: code === 0 ? '' : stderr }).toEqual({ code: 0, stderr: '' });
      // The boot itself prints nothing to stdout, which `--json` of the command relies on.
      const report = JSON.parse(stdout.trim());
      expect(report).toMatchObject({ resolved: { ok: true }, result: { ok: true, changed: true } });
      expectReset(before, await row(user._id));
      expect(await events(user._id)).toEqual([expect.objectContaining({ kind: 'two_factor.admin_reset' })]);
    });

    it('resets a passkey-only account and purges, without a key', async () => {
      const user = await seed('recover-boot-passkey');
      await User().collection.updateOne({ _id: user._id }, { $set: { 'mfa.passkeys': [{ id: 'k', credentialId: 'boot-key' }] } });
      const reset = await runWorker(null, ['without-config', String(user._id)]);
      expect({ code: reset.code, stderr: reset.code === 0 ? '' : reset.stderr }).toEqual({ code: 0, stderr: '' });
      expect(JSON.parse(reset.stdout.trim())).toMatchObject({ result: { ok: true, changed: true, passkeysRemoved: 1 } });

      await User().collection.updateOne({ _id: user._id }, { $set: { 'mfa.passkeys': [{ id: 'k', credentialId: 'boot-key' }] } });
      const purged = await runWorker(null, ['without-config', 'purge']);
      expect({ code: purged.code, stderr: purged.code === 0 ? '' : purged.stderr }).toEqual({ code: 0, stderr: '' });
      expect(JSON.parse(purged.stdout.trim())).toMatchObject({ purged: { remainingPasskeys: 0, remainingChallenges: 0 } });
    });

    it('sends the passkey notice from a directory that is not the api package and has no templates', async () => {
      const Config = crowi.model('Config').collection;
      const sealed = (await Config.findOne({ key: CONFIG_KEY }))!;
      await Config.deleteOne({ key: CONFIG_KEY });
      await crowi.getConfigService().saveConfigValue('crowi', 'mail:from', 'wiki@example.com');
      try {
        const { code, stdout, stderr } = await runWorker(null, ['default', 'notice']);

        expect({ code, stderr: code === 0 ? '' : stderr }).toEqual({ code: 0, stderr: '' });
        const report = JSON.parse(stdout.trim().split('\n').at(-1)!);
        expect(report.outcome).toBe('sent');
        expect(report.html).toContain('<html');
      } finally {
        await Config.deleteOne({ ns: 'crowi', key: 'mail:from' });
        await Config.insertOne(sealed);
      }
    });

    it('control: the default CLI boot fails on the encrypted Config row without a key', async () => {
      const { code, stderr } = await runWorker(null, ['default']);

      expect(code).toBe(1);
      expect(stderr).toContain('CROWI_ENCRYPTION_KEY is not configured');
    });
  });
});
