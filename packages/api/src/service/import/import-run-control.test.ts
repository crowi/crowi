import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Types } from 'mongoose';
import { createImportRunReadContext } from 'src/adapters/mongoose/import-maintenance';
import type { ImportRunState } from 'src/repository/import-run-repository';
import {
  acquireImportRunClaim,
  discardUnstartedImport,
  type ImportRunIdentity,
  probeImportClaim,
  readImportStatus,
  recoverImportClaim,
} from 'src/service/import/maintenance';
import { crowi, MONGO_URI } from 'src/test/setup';

const API_PACKAGE_DIR = path.resolve(__dirname, '..', '..', '..');

const digest = (char: string) => char.repeat(64);
const hex = () => new Types.ObjectId().toHexString();
let sources = 0;

const identity = (overrides: Partial<ImportRunIdentity> = {}): ImportRunIdentity => ({
  runId: hex(),
  sourceIdentityDigest: (++sources).toString(16).padStart(64, '0'),
  bundleDigest: digest('b'),
  planDigest: digest('c'),
  buildVersion: '2.6.0',
  summary: {
    prefix: '/imported',
    adapter: { name: 'markdown', version: '1.0' },
    totalSteps: 3,
    counts: { people: 1, roles: 0, memberships: 0, pages: 2, revisions: 2, files: 0 },
  },
  ...overrides,
});

const collection = () => crowi.model('ImportRun').collection;
const context = () => createImportRunReadContext(crowi);
const rows = () => collection().find({}).sort({ _id: 1 }).toArray();
const patch = (runId: string, fields: Record<string, unknown>) => collection().updateOne({ _id: new Types.ObjectId(runId) }, { $set: fields });

async function claimed(target: ImportRunIdentity) {
  const result = await acquireImportRunClaim(target, context());
  if (result.kind !== 'claimed') throw new Error(`refused: ${result.code}`);
  return result;
}

/** A run with no claim in the given state. Seeded through the repository, past the checks under test. */
async function releasedRun(state: ImportRunState = 'unstarted', overrides: Partial<ImportRunIdentity> = {}): Promise<ImportRunIdentity> {
  const target = identity(overrides);
  const token = randomUUID();
  const claim = { active: true as const, token, host: os.hostname(), pid: process.pid, processStartedAt: new Date().toISOString() };
  await context().runs.insert({ ...target, state: 'unstarted', completedSteps: 0, claim, lastStop: null });
  await context().runs.release(target.runId, token, 0, null);
  const completedSteps = state === 'written' || state === 'complete' ? 3 : state === 'writing' ? 1 : 0;
  const finished = state === 'complete' ? { finishProgress: { backlink: 'done', search: 'rebuilt', finalCheck: 'done' } } : {};
  await patch(target.runId, { state, completedSteps, ...finished });
  return target;
}

/** A run claimed by a process described by `claim`. */
async function heldRun(claim: Record<string, unknown>, state: ImportRunState = 'unstarted') {
  const target = await releasedRun(state);
  const token = randomUUID();
  await patch(target.runId, { claim: { active: true, token, host: os.hostname(), pid: process.pid, processStartedAt: new Date(), ...claim } });
  return { target, token };
}

const failKill = (code: string) =>
  jest.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error(code), { code });
  });

const recover = (runId: string, oldToken: string) => recoverImportClaim({ runId, oldToken, confirmProcessEnded: true }, context());

beforeEach(async () => {
  await collection().deleteMany({});
});

describe('acquiring the claim (AC-1)', () => {
  it('inserts an unstarted run, and claims the same plan again after a release', async () => {
    const target = identity();
    const first = await claimed(target);
    expect(first.row).toMatchObject({ runId: target.runId, state: 'unstarted', completedSteps: 0 });
    expect(first.row.claim).toMatchObject({ token: first.token, host: os.hostname(), pid: process.pid });
    await context().runs.release(target.runId, first.token, 0, null);
    const again = await claimed(target);
    expect(again.token).not.toBe(first.token);
    expect(await rows()).toHaveLength(1);
  });

  it.each([
    ['source-already-used', (t: ImportRunIdentity) => identity({ sourceIdentityDigest: t.sourceIdentityDigest })],
    ['different-plan', (t: ImportRunIdentity) => ({ ...t, planDigest: digest('d'), buildVersion: 'other' })],
    ['different-build', (t: ImportRunIdentity) => ({ ...t, buildVersion: 'other', bundleDigest: digest('d') })],
    ['run-invalid', (t: ImportRunIdentity) => ({ ...t, bundleDigest: digest('d') })],
    ['run-invalid', (t: ImportRunIdentity) => ({ ...t, sourceIdentityDigest: digest('e') })],
    ['run-invalid', (t: ImportRunIdentity) => ({ ...t, summary: { ...t.summary, prefix: '/elsewhere' } })],
  ] as const)('refuses with %s and leaves the row as it was', async (code, change) => {
    const target = await releasedRun();
    const before = await rows();
    const result = await acquireImportRunClaim(change(target), context());
    expect(result).toMatchObject({ kind: 'stopped', code, holder: { runId: target.runId } });
    expect(await rows()).toEqual(before);
  });

  it('refuses a held run before looking at the other runs', async () => {
    const { target } = await heldRun({});
    const before = await rows();
    await expect(acquireImportRunClaim(target, context())).resolves.toMatchObject({ code: 'claim-held', holder: { runId: target.runId } });
    expect(await rows()).toEqual(before);
  });

  it('classifies a write that did not apply from a fresh read', async () => {
    const holder = identity();
    await claimed(holder);
    await expect(acquireImportRunClaim(identity(), context())).resolves.toMatchObject({ code: 'claim-held', holder: { runId: holder.runId } });

    await collection().deleteMany({});
    const repository = context().runs;
    const target = identity();
    const rival = identity({ sourceIdentityDigest: target.sourceIdentityDigest });
    const raced = {
      runs: {
        ...repository,
        insert: async () => {
          const { token } = await claimed(rival);
          await repository.release(rival.runId, token, 0, null);
          return 'mismatch' as const;
        },
      },
    };
    await expect(acquireImportRunClaim(target, raced)).resolves.toMatchObject({ code: 'source-already-used', holder: { runId: rival.runId } });
    const lost = { runs: { ...repository, claim: async () => 'mismatch' as const } };
    await expect(acquireImportRunClaim(rival, lost)).resolves.toEqual({ kind: 'stopped', code: 'claim-lost', holder: null });
  });

  it('refuses with run-invalid when a broken row keeps the list from being read', async () => {
    await collection().insertOne({ sourceIdentityDigest: 'broken' });
    await expect(acquireImportRunClaim(identity(), context())).resolves.toEqual({ kind: 'stopped', code: 'run-invalid', holder: null });
    expect(await rows()).toHaveLength(1);
  });
});

describe('an unfinished run keeps the others out (AC-2)', () => {
  it.each(['writing', 'written'] as const)('while another run is %s', async (state) => {
    const waiting = await releasedRun();
    const running = await releasedRun(state);
    const before = await rows();

    for (const target of [identity(), waiting]) {
      await expect(acquireImportRunClaim(target, context())).resolves.toMatchObject({
        code: 'other-run-unfinished',
        holder: { runId: running.runId, state, summary: running.summary, completedSteps: state === 'written' ? 3 : 1 },
      });
    }
    expect(await rows()).toEqual(before);
    await expect(claimed(running)).resolves.toMatchObject({ row: { state } });
  });
});

describe('a killed process (AC-3)', () => {
  it('leaves its claim, which is recovered so that only the same plan continues', async () => {
    const target = identity();
    const env = { ...process.env, MONGO_URI, CROWI_IMPORT_CLAIM_INPUT: JSON.stringify(target) };
    delete env.REDIS_URL;
    delete env.DEBUG;
    const child = spawn(process.execPath, ['--import', require.resolve('tsx'), path.join('src', 'test', 'import-claim-worker.ts')], {
      cwd: API_PACKAGE_DIR,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    const token = await new Promise<string>((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
        const line = /^@@claimed (\S+)$/m.exec(stdout);
        if (line) resolve(line[1]);
      });
      child.once('exit', (code) => reject(new Error(`claim worker exited with ${code}: ${stderr}`)));
    });

    try {
      await expect(acquireImportRunClaim(target, context())).resolves.toMatchObject({ code: 'claim-held' });
      await expect(recover(target.runId, token)).resolves.toMatchObject({ kind: 'stopped', code: 'claim-held' });
    } finally {
      child.kill('SIGKILL');
      await exited;
    }

    const status = await readImportStatus({ runId: target.runId }, context());
    expect(status.runs).toMatchObject([{ code: 'claim-abandoned', claim: { pid: child.pid, processState: 'ended', oldToken: token } }]);
    await expect(recover(target.runId, token)).resolves.toMatchObject({
      kind: 'recovered',
      report: { claim: null, lastStop: { stepIndex: 0, code: 'claim-abandoned' } },
    });
    await expect(acquireImportRunClaim({ ...target, planDigest: digest('d') }, context())).resolves.toMatchObject({ code: 'different-plan' });
    await expect(claimed(target)).resolves.toMatchObject({ row: { runId: target.runId } });
  }, 60_000);
});

describe('claim liveness and recovery (AC-4)', () => {
  it.each([
    ['EPERM', 'running', 'claim-held'],
    ['EINVAL', 'unknown', 'claim-unknown'],
  ] as const)('keeps a claim when the probe answers %s', async (errno, processState, code) => {
    const { target, token } = await heldRun({ pid: 4242 });
    const before = await rows();
    failKill(errno);
    expect(probeImportClaim({ active: true, token, host: os.hostname(), pid: 4242, processStartedAt: new Date().toISOString() })).toBe(processState);
    await expect(recover(target.runId, token)).resolves.toMatchObject({ kind: 'stopped', code });
    await expect(acquireImportRunClaim(target, context())).resolves.toMatchObject({ code });
    expect(await rows()).toEqual(before);
  });

  it('reads a claim from before the last restart as ended, whatever its PID is now', async () => {
    const claimedAt = Date.now();
    const { target, token } = await heldRun({ processStartedAt: new Date(claimedAt) });
    const bootedAfterClaim = (ms: number) => jest.spyOn(os, 'uptime').mockReturnValue((Date.now() - claimedAt - ms) / 1000);
    // This process is alive, so only the restart can end the claim.
    bootedAfterClaim(59_000);
    await expect(recover(target.runId, token)).resolves.toMatchObject({ kind: 'stopped', code: 'claim-held' });
    bootedAfterClaim(61_000);
    await expect(acquireImportRunClaim(target, context())).resolves.toMatchObject({ code: 'claim-abandoned' });
    await expect(recover(target.runId, token)).resolves.toMatchObject({ kind: 'recovered' });
  });

  it('frees a claim of another host only on the confirmed token', async () => {
    const { target, token } = await heldRun({ host: `${os.hostname()}-elsewhere` });
    const before = await rows();
    await expect(acquireImportRunClaim(target, context())).resolves.toMatchObject({ code: 'claim-unknown' });
    await expect(recover(target.runId, randomUUID())).resolves.toMatchObject({ code: 'claim-lost' });
    const unconfirmed = { runId: target.runId, oldToken: token, confirmProcessEnded: false as unknown as true };
    await expect(recoverImportClaim(unconfirmed, context())).resolves.toMatchObject({ code: 'input-invalid' });
    expect(await rows()).toEqual(before);
    await expect(recover(target.runId, token)).resolves.toMatchObject({ kind: 'recovered' });
    await expect(recover(target.runId, token)).resolves.toMatchObject({ code: 'claim-lost' });
    await expect(recover(hex(), token)).resolves.toMatchObject({ code: 'run-missing' });
  });

  it('keeps the state of a written run it recovers', async () => {
    const { target, token } = await heldRun({ host: 'elsewhere' }, 'written');
    await expect(recover(target.runId, token)).resolves.toMatchObject({
      kind: 'recovered',
      report: { state: 'written', finishingNeeded: true, lastStop: { stepIndex: null, code: 'claim-abandoned' } },
    });
    expect((await rows())[0]).toMatchObject({ state: 'written', completedSteps: 3, claim: null });
  });
});

describe('a completed run', () => {
  it('is reported as complete, needs no finishing, and lets another run start', async () => {
    const target = await releasedRun('complete');
    await expect(readImportStatus({ runId: target.runId }, context())).resolves.toMatchObject({
      runs: [{ state: 'complete', completedSteps: 3, totalSteps: 3, finishingNeeded: false, claim: null, code: null }],
    });
    await expect(acquireImportRunClaim(identity(), context())).resolves.toMatchObject({ kind: 'claimed' });
  });

  it('is claimed again for a re-check, and stays complete when the claim is released', async () => {
    const target = await releasedRun('complete');
    const again = await claimed(target);
    expect(again.row.state).toBe('complete');
    await expect(context().runs.release(target.runId, again.token, 3, null)).resolves.toBe('ok');
    expect((await rows())[0]).toMatchObject({ state: 'complete', completedSteps: 3, claim: null, lastStop: null });
  });

  it('frees the claim a dead process left on it', async () => {
    const { target, token } = await heldRun({ host: 'elsewhere' }, 'complete');
    await expect(recover(target.runId, token)).resolves.toMatchObject({
      kind: 'recovered',
      report: { state: 'complete', finishingNeeded: false, claim: null, lastStop: { stepIndex: null, code: 'claim-abandoned' } },
    });
    expect((await rows())[0]).toMatchObject({ state: 'complete', claim: null });
    await expect(readImportStatus({ runId: target.runId }, context())).resolves.toMatchObject({ runs: [{ state: 'complete', code: null }] });
  });
});

describe('discarding (AC-5)', () => {
  it('removes only the named unstarted run', async () => {
    const kept = await releasedRun();
    const target = await releasedRun();
    const before = (await rows()).filter((row) => row._id.toString() === kept.runId);
    await expect(discardUnstartedImport({ runId: target.runId }, context())).resolves.toMatchObject({
      kind: 'discarded',
      report: { runId: target.runId, state: 'absent', claim: null, totalSteps: 3, summary: target.summary },
    });
    expect(await rows()).toEqual(before);
    await expect(discardUnstartedImport({ runId: target.runId }, context())).resolves.toMatchObject({ code: 'run-missing' });
  });

  it.each(['writing', 'written', 'complete'] as const)('never touches a %s run, claimed or not', async (state) => {
    const released = await releasedRun(state);
    const { target: held } = await heldRun({ host: 'elsewhere' }, state);
    const before = await rows();
    for (const { runId } of [released, held]) {
      await expect(discardUnstartedImport({ runId }, context())).resolves.toMatchObject({ kind: 'stopped', code: 'restore-required' });
    }
    expect(await rows()).toEqual(before);
  });

  it.each([
    [{}, 'claim-held'],
    [{ host: 'elsewhere' }, 'claim-unknown'],
  ] as const)('never touches a claimed unstarted run (%o)', async (claim, code) => {
    const { target } = await heldRun(claim);
    const before = await rows();
    await expect(discardUnstartedImport({ runId: target.runId }, context())).resolves.toMatchObject({ kind: 'stopped', code });
    expect(await rows()).toEqual(before);
  });
});

describe('status (AC-6)', () => {
  it('lists nothing, every run by id, or the one asked for, and writes nothing', async () => {
    await expect(readImportStatus({}, context())).resolves.toEqual({ runs: [] });
    const later = await releasedRun('writing', { runId: 'f'.repeat(24) });
    const earlier = await releasedRun('unstarted', { runId: '1'.repeat(24) });
    const before = await rows();

    const all = await readImportStatus({}, context());
    expect(all.runs.map((run) => run.runId)).toEqual([earlier.runId, later.runId]);
    expect(all.runs[1]).toMatchObject({ state: 'writing', completedSteps: 1, totalSteps: 3, code: null, counts: null });
    await expect(readImportStatus({ runId: later.runId }, context())).resolves.toEqual({ runs: [all.runs[1]] });
    await expect(readImportStatus({ runId: '2'.repeat(24) }, context())).resolves.toMatchObject({
      runs: [{ runId: '2'.repeat(24), state: 'absent', code: 'run-missing' }],
    });
    expect(await rows()).toEqual(before);
  });

  it('reports one unreadable entry for a list with a broken row', async () => {
    await releasedRun();
    await collection().insertOne({ sourceIdentityDigest: 'broken' });
    const before = await rows();
    await expect(readImportStatus({}, context())).resolves.toMatchObject({
      runs: [{ runId: null, state: 'unknown', code: 'run-invalid', summary: null, completedSteps: null }],
    });
    expect(await rows()).toEqual(before);
  });
});

describe('no write authority (AC-11)', () => {
  it('issues no authority and never moves a run on', async () => {
    // `maintenance.ts` also runs accepted plans; `authority.unit.test.ts` keeps it the only caller of the issuer.
    for (const file of ['service/import/import-run-report.ts', 'adapters/mongoose/import-maintenance.ts', 'repository/mongoose/import-read-context.ts']) {
      const source = await readFile(path.join(API_PACKAGE_DIR, 'src', file), 'utf8');
      expect(source).not.toMatch(/openImportAuthority|markWriting\(|\.advance\(|\.finish\(/);
    }
  });
});
