import { type AccessApi, type AccessDeps, parseConfirmations, runAccess } from './access';

/**
 * `crowi-admin access`: argument checks before anything loads, exit codes 0 / 1 / 2, JSON output, the runtime and the
 * CLI Crowi always torn down, and nothing but identifiers, closed codes and counts printed.
 */

const PAGE = '0123456789abcdef01234567';
const OTHER = '89abcdef0123456789abcdef';
const DIGEST = 'a'.repeat(64);
const SECRET = 'mongodb://root:hunter2@db.internal/crowi';

class CutoverError extends Error {
  readonly name = 'CutoverError';
  constructor(
    readonly code: string,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(`authorization cutover: ${code}`);
  }
}

function fakeApi(overrides: Partial<AccessApi> = {}) {
  const calls: string[] = [];
  const api: AccessApi = {
    Crowi: class {
      async initForCli() {
        calls.push('init');
      }
      async teardownForCli() {
        calls.push('teardown');
      }
    } as unknown as AccessApi['Crowi'],
    openCutoverMaintenanceRuntime: jest.fn(async () => {
      calls.push('runtime');
      return {
        close: async () => {
          calls.push('runtime-close');
        },
      };
    }),
    runCutoverMaintenanceSweep: jest.fn(async () => ({ complete: true, codes: [], next: null, pending: { total: 0, counts: {} } })),
    cancelCutoverCreation: jest.fn(async (_crowi: unknown, pageId: string) => ({ outcome: 'cancelled', pageId, replay: false })),
    iterateBackfillConfirmations: () =>
      (async function* () {
        yield [{ pageId: PAGE, digest: DIGEST, reason: 'no-actionable-manager' as const }];
        yield [{ pageId: OTHER, digest: DIGEST, reason: 'no-actionable-manager' as const }];
      })(),
    runCutoverBackfill: jest.fn(async () => ({ counts: { binding: 0, pointer: 0 }, samples: [], orphanSnapshots: 0, retained: {} })),
    runCutoverRollback: jest.fn(async () => ({ mode: 'legacy', version: 4 })),
    redactErrorReason: () => 'redacted',
    ...overrides,
  };
  return { api, calls };
}

function depsOf(api: AccessApi | null, files: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const deps: AccessDeps = {
    loadApi: () => api,
    readFile: (file) => {
      if (!(file in files)) throw new Error(`ENOENT ${file}`);
      return files[file];
    },
    cwd: () => '/runner',
    env: {},
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  };
  return { deps, out, err };
}

describe('access command', () => {
  // Case: AC-28
  describe('sweep/cancel-creation正当ID、invalid ID、0/1/2、JSON、DB終了処理、エラー秘匿、backfill確認JSONの全件stream/不正/重複/digest不一致/書込みゼロdry-run、rollback版必須/arm拒否', () => {
    it('sweeps with the runtime open, exits 0 when nothing is left and 2 with the next cursor and codes when work is left', async () => {
      const { api, calls } = fakeApi();
      const done = depsOf(api);
      expect(await runAccess('sweep', {}, { json: true }, done.deps)).toBe(0);
      expect(JSON.parse(done.out[0])).toEqual({ outcome: 'complete', codes: [], pending: { total: 0, counts: {} }, next: null });
      expect(calls).toEqual(['init', 'runtime', 'runtime-close', 'teardown']);

      const left = fakeApi({
        runCutoverMaintenanceSweep: jest.fn(async () => ({
          complete: false,
          codes: ['sweep-cursor-remaining', 'pending:pending-creation'],
          next: { operations: null },
          pending: { total: 1, counts: { 'pending-creation': 1 } },
        })),
      });
      const remaining = depsOf(left.api);
      expect(await runAccess('sweep', {}, { json: true }, remaining.deps)).toBe(2);
      expect(JSON.parse(remaining.out[0])).toMatchObject({ outcome: 'remaining', codes: ['sweep-cursor-remaining', 'pending:pending-creation'] });
    });

    it('cancels a creation by a valid id only, refusing an invalid id before anything loads, and exits 2 for a published one', async () => {
      const { api, calls } = fakeApi();
      for (const bad of [undefined, 'not-an-id', PAGE.toUpperCase(), `${PAGE}0`]) {
        const run = depsOf(api);
        expect(await runAccess('cancel-creation', { pageId: bad }, {}, run.deps)).toBe(2);
        expect(run.err[0]).toMatch(/invalid input \(pageId\)/);
      }
      expect(calls).toEqual([]);
      const ok = depsOf(api);
      expect(await runAccess('cancel-creation', { pageId: PAGE }, { json: true }, ok.deps)).toBe(0);
      expect(JSON.parse(ok.out[0])).toEqual({ outcome: 'cancelled', pageId: PAGE, replay: false });

      const published = fakeApi({ cancelCutoverCreation: jest.fn(async () => ({ outcome: 'published', pageId: PAGE })) });
      expect(await runAccess('cancel-creation', { pageId: PAGE }, {}, depsOf(published.api).deps)).toBe(2);
    });

    it('exits 1 without the api or on a setup failure, 2 on a closed refusal, and prints neither the raw error nor anything it carried', async () => {
      const missing = depsOf(null);
      expect(await runAccess('sweep', {}, {}, missing.deps)).toBe(1);

      const broken = fakeApi({
        Crowi: class {
          async initForCli() {
            throw new Error(SECRET);
          }
          async teardownForCli() {}
        } as unknown as AccessApi['Crowi'],
      });
      const setup = depsOf(broken.api);
      expect(await runAccess('sweep', {}, {}, setup.deps)).toBe(1);
      expect([...setup.out, ...setup.err].join('\n')).not.toContain('hunter2');

      const { api, calls } = fakeApi({
        runCutoverMaintenanceSweep: jest.fn(async () => {
          throw new Error(SECRET);
        }),
      });
      const failed = depsOf(api);
      expect(await runAccess('sweep', {}, {}, failed.deps)).toBe(1);
      expect([...failed.out, ...failed.err].join('\n')).not.toContain('hunter2');
      // The runtime and the Crowi are torn down on the failure path too.
      expect(calls).toEqual(['init', 'runtime', 'runtime-close', 'teardown']);

      const refused = fakeApi({
        openCutoverMaintenanceRuntime: jest.fn(async () => {
          throw new CutoverError('cutover-maintenance-required', { reason: 'invalidation-unavailable', message: SECRET });
        }),
      });
      const refusal = depsOf(refused.api);
      expect(await runAccess('sweep', {}, { json: true }, refusal.deps)).toBe(2);
      expect(JSON.parse(refusal.out[0])).toEqual({ outcome: 'refused', code: 'cutover-maintenance-required', reason: 'invalidation-unavailable' });
      expect(refused.calls).toEqual(['init', 'teardown']);
    });

    it('streams every page that needs a confirmation in a dry run as one JSON document and writes nothing', async () => {
      const { api } = fakeApi();
      const run = depsOf(api);
      expect(await runAccess('backfill', {}, { dryRun: true, json: true }, run.deps)).toBe(2);
      const document = JSON.parse(run.out.join(''));
      expect(document.confirmationsRequired).toEqual([
        { pageId: PAGE, digest: DIGEST, reason: 'no-actionable-manager' },
        { pageId: OTHER, digest: DIGEST, reason: 'no-actionable-manager' },
      ]);
      expect(api.runCutoverBackfill).toHaveBeenCalledWith(expect.anything(), { dryRun: true, confirmations: [] });
      expect(api.runCutoverBackfill).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ dryRun: false }));
    });

    it('reads the confirmation file as a closed DTO and refuses a malformed, duplicated or mixed one before anything loads', async () => {
      const good = [{ pageId: PAGE, digest: DIGEST, reason: 'no-actionable-manager' }];
      expect(parseConfirmations(JSON.stringify(good))).toEqual(good);
      for (const bad of [
        'not json',
        JSON.stringify({ pageId: PAGE }),
        JSON.stringify([{ pageId: PAGE, digest: 'short', reason: 'no-actionable-manager' }]),
        JSON.stringify([{ pageId: PAGE, digest: DIGEST, reason: 'other' }]),
        JSON.stringify([...good, ...good]),
        JSON.stringify([{ ...good[0], extra: 1 }]),
      ]) {
        expect(parseConfirmations(bad)).toBeNull();
      }
      const { api, calls } = fakeApi();
      const invalidFile = depsOf(api, { 'c.json': JSON.stringify([...good, ...good]) });
      expect(await runAccess('backfill', {}, { confirmations: 'c.json' }, invalidFile.deps)).toBe(2);
      expect(await runAccess('backfill', {}, { confirmations: 'missing.json' }, depsOf(api).deps)).toBe(2);
      expect(await runAccess('backfill', {}, { confirmations: 'c.json', dryRun: true }, invalidFile.deps)).toBe(2);
      expect(calls).toEqual([]);

      // A digest the backfill does not accept is its own closed refusal, before it wrote anything.
      const mismatch = fakeApi({
        runCutoverBackfill: jest.fn(async () => {
          throw new CutoverError('cutover-not-ready', { reason: 'confirmation-mismatch', ids: [PAGE] });
        }),
      });
      const run = depsOf(mismatch.api, { 'c.json': JSON.stringify(good) });
      expect(await runAccess('backfill', {}, { confirmations: 'c.json', json: true }, run.deps)).toBe(2);
      expect(JSON.parse(run.out[0])).toEqual({ outcome: 'refused', code: 'cutover-not-ready', reason: 'confirmation-mismatch', ids: [PAGE] });
      expect(mismatch.api.runCutoverBackfill).toHaveBeenCalledWith(expect.anything(), { dryRun: false, confirmations: good });
    });

    it('requires the expected version for a rollback and reports an enabled arm as a refusal', async () => {
      const { api, calls } = fakeApi();
      for (const expectedVersion of [undefined, '', '-1', '1.5', 'x']) {
        expect(await runAccess('rollback', {}, { expectedVersion }, depsOf(api).deps)).toBe(2);
      }
      expect(calls).toEqual([]);
      const ok = depsOf(api);
      expect(await runAccess('rollback', {}, { expectedVersion: '3', json: true }, ok.deps)).toBe(0);
      expect(api.runCutoverRollback).toHaveBeenCalledWith(expect.anything(), { expectedVersion: 3 });
      expect(JSON.parse(ok.out[0])).toEqual({ outcome: 'rolled-back', mode: 'legacy', version: 4 });

      const armed = fakeApi({
        runCutoverRollback: jest.fn(async () => {
          throw new CutoverError('cutover-order-invalid', { reason: 'rollback-arm-enabled' });
        }),
      });
      const refused = depsOf(armed.api);
      expect(await runAccess('rollback', {}, { expectedVersion: '3', json: true }, refused.deps)).toBe(2);
      expect(JSON.parse(refused.out[0])).toEqual({ outcome: 'refused', code: 'cutover-order-invalid', reason: 'rollback-arm-enabled' });
    });
  });
});
