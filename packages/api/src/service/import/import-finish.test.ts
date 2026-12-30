/** The finishing of a written run and the check of a finished one, against a real target. */
import os from 'node:os';
import mongoose from 'mongoose';
import { ImportRunRepositoryError } from 'src/repository/import-run-repository';
import { makeUser } from 'src/test/authorization-fixtures';
import { pageRecords } from 'src/test/import-access-fixtures';
import { stopRun } from 'src/test/import-run-faults';
import {
  composeTestContext,
  createImportRunFixture,
  createImportRunWorld,
  type ImportRunFixture,
  importRunMerged,
  importRunPeople,
  raw,
  readImportRunResult,
  removeImportRunFixture,
  reopenPageWrites,
  snapshotDatabase,
} from 'src/test/import-run-fixture';
import { crowi } from 'src/test/setup';
import { type ImportFinishChecks, listCheckActors } from './import-finish';
import type { CurrentImportPageEvidence } from './import-finish-checks';
import { buildImportFinishReport } from './import-finish-report';
import { buildImportRunReport } from './import-run-report';
import * as runSteps from './import-run-steps';
import { applyImport, finishImport, type ImportRunContext, verifyFinishedImport } from './maintenance';
import type { ImportPlan, TargetId } from './plan-types';
import * as targetPlan from './target-plan';

let full: ImportRunFixture;
/** Pages only the team can read, so that an active person outside it expects nothing. */
let teamOnly: ImportRunFixture;
let merged: ImportRunFixture;
let world: Awaited<ReturnType<typeof createImportRunWorld>>;
let outsiderId: TargetId;
/** Before any import, after `full` was applied, and after it was finished. */
let fresh: () => Promise<void>;
let written: () => Promise<void>;
let complete: () => Promise<void>;

const teamPage = { id: 'secret', policy: { access: { everyone: 'none', principals: { 'role/team': 'edit' } } } } as const;

beforeAll(async () => {
  world = await createImportRunWorld();
  outsiderId = (await makeUser(crowi))._id.toHexString();
  full = await createImportRunFixture(world);
  teamOnly = await createImportRunFixture(world, [...importRunPeople(), ...pageRecords([teamPage])]);
  merged = await createImportRunFixture(world, importRunMerged());
  fresh = await snapshotDatabase();
  await expect(applyImport(full.input, composeTestContext())).resolves.toMatchObject({ kind: 'written' });
  reopenPageWrites();
  written = await snapshotDatabase();
  await expect(finishImport(full.input, composeTestContext())).resolves.toMatchObject({ kind: 'complete' });
  reopenPageWrites();
  complete = await snapshotDatabase();
}, 180_000);
afterAll(async () => {
  for (const fixture of [full, teamOnly, merged]) await removeImportRunFixture(fixture);
});
afterEach(async () => {
  jest.restoreAllMocks();
  reopenPageWrites();
});

const runRow = () => raw('importRuns').findOne({});

const unreadRun = buildImportRunReport(null, { runId: 'a'.repeat(24), code: null, currentStop: null, claimState: null });

/** The context with some of the checks replaced; `real` is the composed one. */
function withChecks(override: (real: ImportFinishChecks) => Partial<ImportFinishChecks>, base: ImportRunContext = composeTestContext()): ImportRunContext {
  return {
    ...base,
    openFinishChecks: (input) => {
      const real = base.openFinishChecks(input);
      return { ...real, ...override(real) };
    },
  };
}

/** Every document but the times the run row was written at. */
async function dump() {
  const names = (await mongoose.connection.db!.listCollections({ type: 'collection' }).toArray())
    .map(({ name }) => name)
    .filter((n) => !n.startsWith('system.'));
  const rows: Record<string, unknown[]> = {};
  for (const name of names.sort()) {
    const found = await raw(name).find({}).sort({ _id: 1 }).toArray();
    rows[name] = name === 'importRuns' ? found.map(({ updatedAt: _updatedAt, ...row }) => row) : found;
  }
  return rows;
}

const failed = (code: string, subjectId: TargetId | null = null) => ({ kind: 'failed' as const, code: code as never, subjectId });

describe('refusals before anything is claimed (AC-6)', () => {
  const stoppedWith = async (context: ImportRunContext, code: string, fixture = full, run = finishImport) => {
    const result = await run(fixture.input, context);
    expect(result).toMatchObject({ kind: 'stopped', code, report: { startupEligible: false, checks: [], counts: null, steward: null } });
    return result;
  };

  it('needs the confirmation of stopped writers and a recorded run, and creates none', async () => {
    await fresh();
    await stoppedWith({ ...composeTestContext(), stoppedWritersConfirmed: false as never }, 'input-invalid');
    await stoppedWith(composeTestContext(), 'run-missing');
    await stoppedWith(composeTestContext(), 'run-missing', full, verifyFinishedImport);
    expect(await raw('importRuns').countDocuments({})).toBe(0);
  });

  it('refuses a run that is still writing', async () => {
    await fresh();
    const context = await stopRun(full, { at: 'mark-writing', when: 'after' });
    const before = await runRow();
    expect((await stoppedWith(context, 'not-written')).report.action).toBe('resume-writing');
    await stoppedWith(context, 'not-written', full, verifyFinishedImport);
    expect(await runRow()).toEqual(before);
  });

  it('refuses another plan, build, row or claim holder', async () => {
    await written();
    const context = composeTestContext();
    const original = await runRow();
    const changed = async (set: Record<string, unknown>, code: string, action: string) => {
      await raw('importRuns').updateOne({}, { $set: set });
      const before = await runRow();
      expect((await stoppedWith(context, code)).report.action).toBe(action);
      expect(await runRow()).toEqual(before);
      await raw('importRuns').replaceOne({}, original as never);
    };
    expect((await stoppedWith({ ...context, buildVersion: 'another-build' }, 'different-build')).report.action).toBe('repeat-final-check');
    await changed({ planDigest: 'f'.repeat(64) }, 'different-plan', 'restore-backup');
    await changed({ buildVersion: 'another-build' }, 'different-build', 'repeat-final-check');
    await changed({ 'summary.prefix': '/elsewhere' }, 'run-invalid', 'restore-backup');
    const claim = { active: true, token: '11111111-2222-4333-8444-555555555555', host: os.hostname(), pid: process.pid, processStartedAt: new Date() };
    await changed({ claim }, 'claim-held', 'recover-claim');
  });

  it('does not report a run as absent when the claim cannot be read', async () => {
    await written();
    const context = composeTestContext();
    const runs = { ...context.runs, claim: () => Promise.reject(new ImportRunRepositoryError('storage-error')) };
    const result = await finishImport(full.input, { ...context, runs });
    expect(result).toMatchObject({ kind: 'stopped', code: 'storage-error', report: { startupEligible: false, run: { state: 'unknown' } } });
  });
});

describe('the stages (AC-7)', () => {
  const stopAt = () => runRow().then((row) => row?.lastStop);
  const progressAt = () => runRow().then((row) => row?.finishProgress);

  it('records each stage and completes the run', async () => {
    await written();
    const context = composeTestContext();
    const mark = jest.fn(context.runs.markFinishProgress);
    const result = await finishImport(full.input, { ...context, runs: { ...context.runs, markFinishProgress: mark } });
    expect(result).toMatchObject({ kind: 'complete', report: { startupEligible: true, code: 'complete', action: 'render-and-start' } });
    expect(mark.mock.calls.map((call) => [call[5].backlink, call[5].search === 'pending'])).toEqual([
      ['done', true],
      ['done', false],
    ]);
    expect(result.report.checks.map((check) => check.result)).not.toContain('failed');
    expect(result.report.checks.map((check) => check.result)).not.toContain('pending');
    // The mongo driver of the test wiki reads the saved data, so V6 runs a real search.
    expect(result.report.checks.at(-1)).toMatchObject({ id: 'V6', result: 'passed' });
    expect(result.report.searchSample).toMatchObject({ nonReaderKind: 'active' });
    expect(result.report.progress).toMatchObject({ search: 'live-query' });
    expect(await runRow()).toMatchObject({ state: 'complete', claim: null, lastStop: null, finishProgress: { backlink: 'done', finalCheck: 'done' } });
  });

  it('stops in the middle of the backlinks and finishes on the next call', async () => {
    await written();
    const controller = new AbortController();
    const context = withChecks((real) => ({
      rebuildBacklinks: (options) => {
        controller.abort(new Error('stop'));
        return real.rebuildBacklinks(options);
      },
    }));
    const result = await finishImport({ ...full.input, stopSignal: controller.signal }, context);
    expect(result).toMatchObject({ kind: 'stopped', code: 'interrupted', report: { startupEligible: false, action: 'repeat-final-check' } });
    expect(await stopAt()).toEqual({ stepIndex: null, code: 'interrupted', stage: 'backlink' });
    expect(await progressAt()).toBeUndefined();

    reopenPageWrites();
    await expect(finishImport(full.input, composeTestContext())).resolves.toMatchObject({ kind: 'complete' });
  });

  it('records a failed backlink rebuild at its stage', async () => {
    await written();
    const context = withChecks(() => ({ rebuildBacklinks: () => Promise.reject(new Error('secret')) }));
    await expect(finishImport(full.input, context)).resolves.toMatchObject({ kind: 'stopped', code: 'backlink-failed' });
    expect(await stopAt()).toEqual({ stepIndex: null, code: 'backlink-failed', stage: 'backlink' });
  });

  it('keeps a finished backlink stage when the search rebuild fails, and resumes after it', async () => {
    await written();
    const context = withChecks(() => ({ rebuildSearch: async () => ({ kind: 'failed', code: 'search-failed' }) }));
    await expect(finishImport(full.input, context)).resolves.toMatchObject({ kind: 'stopped', code: 'search-failed' });
    expect(await stopAt()).toEqual({ stepIndex: null, code: 'search-failed', stage: 'search' });
    expect(await progressAt()).toEqual({ backlink: 'done', search: 'pending', finalCheck: 'pending' });

    reopenPageWrites();
    let rebuilt = 0;
    const again = withChecks((real) => ({
      rebuildBacklinks: (options) => {
        rebuilt++;
        return real.rebuildBacklinks(options);
      },
    }));
    await expect(finishImport(full.input, again)).resolves.toMatchObject({ kind: 'complete' });
    expect(rebuilt).toBe(0);
  });

  it.each<[string, string, Partial<ImportFinishChecks>, 'search' | 'backlink']>([
    ['a search that does not find the page', 'search-mismatch', { verifySearch: async () => failed('search-mismatch') }, 'search'],
    ['backlink rows that differ', 'backlink-mismatch', { verifyBacklinkRows: async () => failed('backlink-mismatch') }, 'backlink'],
    ['a search that fails in the check', 'search-failed', { verifySearch: async () => failed('search-failed') }, 'search'],
    ['a search backend that is down in the check', 'search-unavailable', { verifySearch: async () => failed('search-unavailable') }, 'search'],
  ])('sends the stage back to pending on %s and rebuilds it on the next call', async (_name, code, override, stage) => {
    await written();
    await expect(
      finishImport(
        full.input,
        withChecks(() => override),
      ),
    ).resolves.toMatchObject({ kind: 'stopped', code });
    expect(await stopAt()).toEqual({ stepIndex: null, code, stage: 'final-check' });
    expect((await progressAt())?.[stage]).toBe('pending');

    reopenPageWrites();
    const calls: string[] = [];
    const again = withChecks((real) => ({
      rebuildBacklinks: (options) => {
        calls.push('backlink');
        return real.rebuildBacklinks(options);
      },
      rebuildSearch: () => {
        calls.push('search');
        return real.rebuildSearch();
      },
    }));
    await expect(finishImport(full.input, again)).resolves.toMatchObject({ kind: 'complete' });
    expect(calls).toContain(stage);
  });

  it('keeps the stages when a check cannot be made', async () => {
    await written();
    await expect(
      finishImport(
        full.input,
        withChecks(() => ({ verifyBlob: async () => failed('check-unavailable') })),
      ),
    ).resolves.toMatchObject({
      code: 'check-unavailable',
    });
    expect(await progressAt()).toMatchObject({ backlink: 'done' });
    expect((await progressAt())?.search).not.toBe('pending');
  });

  it.each<[string, Partial<ImportFinishChecks>]>([
    ['the current links', { verifyCurrentPage: async () => failed('link-target-missing') }],
    ['the backlink rows', { verifyBacklinkRows: async () => failed('backlink-mismatch') }],
    ['the files', { verifyBlob: async () => failed('blob-mismatch') }],
    ['the lists', { verifyList: async () => failed('list-mismatch') }],
    ['the search', { verifySearch: async () => failed('search-failed') }],
    ['a check that throws', { verifyList: () => Promise.reject(new Error('secret')) }],
  ])('is not startup eligible and does not complete when %s fail', async (_name, override) => {
    await written();
    const context = withChecks(() => override);
    const completeRun = jest.fn(context.runs.completeImportRun);
    const result = await finishImport(full.input, { ...context, runs: { ...context.runs, completeImportRun: completeRun } });
    expect(result).toMatchObject({ kind: 'stopped', report: { startupEligible: false } });
    expect(completeRun).not.toHaveBeenCalled();
    expect(await runRow()).toMatchObject({ state: 'written', claim: null });
  });

  it.each<[string, 'conflict' | 'recovery-required', 'target-changed' | 'authority-invalid', string]>([
    ['differs', 'conflict', 'target-changed', 'target-changed'],
    ['cannot be read with the authority', 'recovery-required', 'authority-invalid', 'storage-error'],
  ])('stops at V1 and is not startup eligible when the written data %s', async (_name, kind, readBackCode, code) => {
    await written();
    const stepIndex = 3;
    jest.spyOn(runSteps, 'verifyWrittenImport').mockResolvedValue({ kind, code: readBackCode, targetId: full.plan.pages[0].pageId, stopIndex: stepIndex });
    const context = composeTestContext();
    const completeRun = jest.fn(context.runs.completeImportRun);
    const result = await finishImport(full.input, { ...context, runs: { ...context.runs, completeImportRun: completeRun } });
    expect(result).toMatchObject({ kind: 'stopped', code, report: { startupEligible: false, run: { currentStop: { stepIndex, code } } } });
    expect(result.report.checks[0]).toMatchObject({ id: 'V1', result: 'failed', reason: code });
    expect(result.report.checks.slice(1).map((check) => check.result)).toEqual(Array(5).fill('pending'));
    expect(completeRun).not.toHaveBeenCalled();
    expect(await runRow()).toMatchObject({ state: 'written', claim: null, lastStop: { stepIndex: null, code, stage: 'final-check' } });
  });

  it.each<[string, () => Promise<'mismatch'>, string]>([
    ['is refused', async () => 'mismatch', 'claim-lost'],
    ['cannot be written', () => Promise.reject(new ImportRunRepositoryError('storage-error')), 'storage-error'],
  ])('is not startup eligible when the completion %s', async (_name, completeImportRun, code) => {
    await written();
    const context = composeTestContext();
    const result = await finishImport(full.input, { ...context, runs: { ...context.runs, completeImportRun } });
    expect(result).toMatchObject({ kind: 'stopped', code, report: { startupEligible: false } });
  });
});

describe('a completed run (AC-8)', () => {
  it('is already complete without a claim or a change', async () => {
    await complete();
    const context = composeTestContext();
    const claim = jest.fn(context.runs.claim);
    const before = await runRow();
    const result = await finishImport(full.input, { ...context, runs: { ...context.runs, claim } });
    expect(result).toMatchObject({ kind: 'already-complete', report: { startupEligible: true, checks: [], counts: null } });
    expect(claim).not.toHaveBeenCalled();
    expect(await runRow()).toEqual(before);
  });

  it.each<[string, 'ok' | 'mismatch', Record<string, unknown>]>([
    ['is already complete once the claim is released', 'ok', { kind: 'already-complete', report: { startupEligible: true } }],
    ['is not startup eligible when the release is refused', 'mismatch', { kind: 'stopped', code: 'claim-lost', report: { startupEligible: false } }],
  ])('a run completed between the read and the claim %s', async (_name, released, expected) => {
    await complete();
    const done = (await runRow())!;
    await written();
    const context = composeTestContext();
    const { runs } = context;
    // The other finisher lands between the read and the claim.
    const claim: typeof runs.claim = async (runId, planDigest, _state, _steps, next) => {
      await raw('importRuns').replaceOne({}, done as never);
      return runs.claim(runId, planDigest, 'complete', done.completedSteps, next);
    };
    const release = jest.fn<ReturnType<typeof runs.release>, Parameters<typeof runs.release>>(async (...args) =>
      released === 'ok' ? runs.release(...args) : 'mismatch',
    );
    const completeRun = jest.fn(runs.completeImportRun);
    const result = await finishImport(full.input, { ...context, runs: { ...runs, claim, release, completeImportRun: completeRun } });
    expect(result).toMatchObject(expected);
    expect(release.mock.calls.map((args) => args[3])).toEqual(['keep']);
    expect(completeRun).not.toHaveBeenCalled();
    expect(await runRow()).toMatchObject({ state: 'complete', ...(released === 'ok' && { claim: null }) });
  });
});

describe('the handoff and the current pages (AC-19)', () => {
  const spies = () => ({
    validate: jest.spyOn(targetPlan, 'validateAcceptedImportInput'),
    verify: jest.spyOn(runSteps, 'verifyWrittenImport'),
  });

  /** The evidence each page was checked with, and the result of a finishing with `failing` pages refused. */
  const finishingWith = async (context: ImportRunContext, handoff?: Parameters<typeof finishImport>[2]) => {
    const seen = new Map<TargetId, CurrentImportPageEvidence>();
    const wrapped = withChecks(
      (real) => ({
        verifyCurrentPage: (evidence) => {
          seen.set(evidence.page.pageId, evidence);
          return real.verifyCurrentPage(evidence);
        },
      }),
      { ...context },
    );
    // A handoff is issued to one context, so it is given the one that ran the apply.
    Object.assign(context, { openFinishChecks: wrapped.openFinishChecks });
    return { result: await finishImport(full.input, context, handoff), seen };
  };
  /** A context whose methods can be replaced; the composed one is frozen. */
  const open = (): ImportRunContext => ({ ...composeTestContext() });

  it('skips the input check and the read-back with a handoff, and not without a usable one', async () => {
    await fresh();
    const context = open();
    const applied = await applyImport(full.input, context);
    const count = spies();
    const withHandoff = await finishingWith(context, applied.handoff);
    expect(withHandoff.result).toMatchObject({ kind: 'complete' });
    expect([count.validate.mock.calls.length, count.verify.mock.calls.length]).toEqual([0, 0]);
    expect(withHandoff.seen.size).toBe(full.plan.pages.length);
    const firstSeen = [...withHandoff.seen];

    // Without a handoff, and with one the same context has already used up.
    for (const [next, handoff] of [
      [open(), undefined],
      [context, applied.handoff],
    ] as const) {
      await written();
      reopenPageWrites();
      count.validate.mockClear();
      count.verify.mockClear();
      const other = await finishingWith(next, handoff);
      expect(other.result).toMatchObject({ kind: 'complete' });
      expect([count.validate.mock.calls.length, count.verify.mock.calls.length]).toEqual([1, 1]);
      expect([...other.seen]).toEqual(expect.arrayContaining(firstSeen));
      expect(other.seen.size).toBe(firstSeen.length);
    }
  });

  it('does not take a handoff of another context', async () => {
    await fresh();
    const applied = await applyImport(full.input, open());
    reopenPageWrites();
    const count = spies();
    await expect(finishImport(full.input, composeTestContext(), applied.handoff)).resolves.toMatchObject({ kind: 'complete' });
    expect([count.validate.mock.calls.length, count.verify.mock.calls.length]).toEqual([1, 1]);
  });

  it('reports the first failed page in the plan’s order on both paths', async () => {
    const failing = new Set(full.plan.pages.slice(1).map((page) => page.pageId));
    const refuseSome: (real: ImportFinishChecks) => Partial<ImportFinishChecks> = (real) => ({
      verifyCurrentPage: async (evidence) =>
        failing.has(evidence.page.pageId) ? failed('link-target-missing', evidence.page.pageId) : real.verifyCurrentPage(evidence),
    });
    const subjectOf = (result: Awaited<ReturnType<typeof finishImport>>) => result.report.checks.find((check) => check.id === 'V3');

    await fresh();
    const context = open();
    const applied = await applyImport(full.input, context);
    Object.assign(context, { openFinishChecks: withChecks(refuseSome, { ...context }).openFinishChecks });
    const withHandoff = await finishImport(full.input, context, applied.handoff);

    await written();
    reopenPageWrites();
    const without = await finishImport(full.input, withChecks(refuseSome));
    for (const result of [withHandoff, without]) {
      expect(subjectOf(result)).toMatchObject({ result: 'failed', count: failing.size, subjectId: full.plan.pages[1].pageId });
      expect(result.report.run.subject?.path).toBe(full.plan.pages[1].path);
    }
  });

  it('calls a page it could not check unavailable', async () => {
    await written();
    const context = withChecks(() => ({ verifyCurrentPage: () => Promise.reject(new Error('unreadable')) }));
    await expect(finishImport(full.input, context)).resolves.toMatchObject({ kind: 'stopped', code: 'check-unavailable' });
  });
});

describe('the page lists (AC-10)', () => {
  const listed = async (fixture: ImportRunFixture) => {
    const calls = new Map<TargetId, string[]>();
    await fresh();
    await expect(applyImport(fixture.input, composeTestContext())).resolves.toMatchObject({ kind: 'written' });
    reopenPageWrites();
    const context = withChecks((real) => ({
      verifyList: (actorId, expected) => {
        calls.set(actorId, [...expected].sort());
        return real.verifyList(actorId, expected);
      },
    }));
    await expect(finishImport(fixture.input, context)).resolves.toMatchObject({ kind: 'complete' });
    return calls;
  };
  const pageIdsOf = (fixture: ImportRunFixture, filter: (path: string) => boolean = () => true) =>
    fixture.plan.pages
      .filter((page) => filter(page.path))
      .map((page) => page.pageId)
      .sort();

  it('separates the pages of a restricted role, a person outside it and a person not yet active', async () => {
    const calls = await listed(full);
    // The guidance page at the prefix is for the steward alone.
    expect(calls.get(outsiderId)).toEqual(pageIdsOf(full, (path) => !path.endsWith('/secret') && path !== '/imported/'));
    expect([...calls.values()]).toContainEqual(pageIdsOf(full));
    expect([...calls.values()]).toContainEqual([]);
  });

  it('reads the list of an active person who is expected to see nothing', async () => {
    const calls = await listed(teamOnly);
    expect(calls.get(outsiderId)).toEqual([]);
    expect([...calls.values()]).toContainEqual(pageIdsOf(teamOnly));
    // The steward, a team member, the outsider, and one of the people who are not active.
    expect(calls.size).toBe(4);
  });

  it('chooses one active person per expectation, the empty one too, and one of the rest', () => {
    // The person who is not active sorts first; the group of the active one who sees nothing still is checked.
    expect(
      listCheckActors([
        { userId: '1', active: false, key: '' },
        { userId: '2', active: true, key: '' },
        { userId: '3', active: true, key: 'team' },
        { userId: '4', active: true, key: 'team' },
        { userId: '5', active: false, key: '' },
      ]),
    ).toEqual(['2', '3', '1']);
  });
});

describe('the check of a finished run (AC-17)', () => {
  it('passes on a completed run and changes nothing but the claim', async () => {
    await complete();
    const before = await dump();
    const context = withChecks(() => ({
      rebuildBacklinks: () => Promise.reject(new Error('rebuilt')),
      rebuildSearch: () => Promise.reject(new Error('rebuilt')),
    }));
    const result = await verifyFinishedImport(full.input, context);
    expect(result).toMatchObject({ kind: 'complete', report: { startupEligible: true, action: 'render-and-start' } });
    expect(await dump()).toEqual(before);
  });

  it('does not complete a written run that passes', async () => {
    await written();
    // Its stages are done and only the completion is missing.
    await finishImport(
      full.input,
      withChecks(() => ({ verifyBlob: async () => failed('check-unavailable') })),
    );
    reopenPageWrites();
    const before = await dump();
    const result = await verifyFinishedImport(full.input, composeTestContext());
    expect(result).toMatchObject({ kind: 'stopped', code: 'finish-incomplete', report: { startupEligible: false, action: 'repeat-final-check' } });
    expect(await dump()).toEqual(before);
  });

  it.each<[string, Partial<ImportFinishChecks>, string]>([
    ['a difference', { verifyList: async () => failed('list-mismatch') }, 'review-differences'],
    ['a check that could not be made', { verifySearch: async () => failed('search-unavailable') }, 'repeat-final-check'],
  ])('keeps the row and the data of a completed run on %s', async (_name, override, action) => {
    await complete();
    const before = await dump();
    const context = withChecks(() => override);
    const release = jest.fn(context.runs.release);
    const result = await verifyFinishedImport(full.input, { ...context, runs: { ...context.runs, release } });
    expect(result).toMatchObject({ kind: 'stopped', report: { startupEligible: false, action } });
    expect(release.mock.calls.map((call) => call[3])).toEqual(['keep']);
    expect(await dump()).toEqual(before);
  });

  it('is not startup eligible when the claim cannot be given up', async () => {
    await complete();
    const context = composeTestContext();
    const result = await verifyFinishedImport(full.input, { ...context, runs: { ...context.runs, release: async () => 'mismatch' as const } });
    expect(result).toMatchObject({ kind: 'stopped', code: 'claim-lost', report: { startupEligible: false } });
  });
});

describe('a second import into a finished wiki (AC-18)', () => {
  it('runs a different source into a different prefix through the finishing', async () => {
    await complete();
    const before = await readImportRunResult(full);
    const records = pageRecords([{ id: 'solo', author: null, policy: { access: { everyone: 'read' } } }]);
    const second = await createImportRunFixture(world, records, '/second', 'another', {
      helperAuthor: 'missing-person',
      accept: { missingAuthors: 'missing-person' },
    });
    try {
      await expect(applyImport(second.input, composeTestContext())).resolves.toMatchObject({ kind: 'written' });
      reopenPageWrites();
      await expect(finishImport(second.input, composeTestContext())).resolves.toMatchObject({ kind: 'complete' });
      expect(await raw('importRuns').countDocuments({ state: 'complete' })).toBe(2);
      expect((await readImportRunResult(full)).stored).toEqual(before.stored);
    } finally {
      await removeImportRunFixture(second);
    }
  });
});

describe('the values of the JSON report (AC-15)', () => {
  it('holds no body, no hash but the plan digest at the top, and no address', async () => {
    await written();
    const bodies: string[] = [];
    const context = withChecks((real) => ({
      verifyCurrentPage: (evidence) => {
        if (evidence.body) bodies.push(evidence.body);
        return real.verifyCurrentPage(evidence);
      },
    }));
    const { report } = await finishImport(full.input, context);
    const json = JSON.stringify(report);
    expect(report.code).toBe('complete');
    expect(bodies.length).toBeGreaterThan(0);
    // A short body can be part of a path, so the whole values are compared.
    const values: string[] = [];
    JSON.parse(json, (_key, value) => {
      if (typeof value === 'string') values.push(value);
      return value;
    });
    for (const body of bodies) expect(values).not.toContain(body);
    expect(Object.keys(report)).not.toContain('body');
    expect(json.match(/[0-9a-f]{64}/g)).toEqual([full.input.planDigest]);
    expect(report.planDigest).toBe(full.input.planDigest);
  });

  it('hides every name that holds an address, and names the account by its id', () => {
    const plan = structuredClone(full.plan) as unknown as {
      people: { step: { kind: string; userId?: string; name?: string; expected?: { userId: string; name: string } } }[];
      attachments: { attachmentId: string; fileName: string }[];
      permissions: { value: { details: { steward: { name: string }; facts: { actors: { name: string }[] } } } };
    };
    for (const { step } of plan.people) {
      if (step.expected) step.expected.name = 'person@example.com';
      else step.name = 'person@example.com';
    }
    for (const attachment of plan.attachments) attachment.fileName = 'file@example.com.png';
    plan.permissions.value.details.steward.name = 'steward@example.com';
    for (const actor of plan.permissions.value.details.facts.actors) actor.name = 'actor@example.com';
    const person = plan.people[0].step;
    const userId = (person.expected?.userId ?? person.userId) as TargetId;

    const build = (subjectId: TargetId) =>
      buildImportFinishReport({
        plan: plan as unknown as ImportPlan,
        planDigest: full.input.planDigest,
        manifest: null,
        buildVersion: 'b',
        code: 'list-mismatch',
        run: unreadRun,
        checks: [{ id: 'V5', result: 'failed', count: 1, reason: 'list-mismatch', subjectId }],
        sample: { pageId: full.plan.pages[0].pageId, readerId: userId, nonReaderId: userId, nonReaderKind: 'active' },
        claimed: true,
      });
    const account = build(userId);
    expect(account.run.subject).toMatchObject({ targetId: userId, name: null });
    expect(account.searchSample).toMatchObject({ readerName: userId, nonReaderName: userId });
    expect(account.steward?.name).toBe('');
    const file = build(plan.attachments[0].attachmentId as TargetId);
    expect(file.run.subject).toMatchObject({ name: null });
    for (const report of [account, file]) {
      const json = JSON.stringify(report);
      expect(json).not.toContain('@');
      expect(json.match(/[0-9a-f]{64}/g)).toEqual([full.input.planDigest]);
    }
  });
});

describe('people and roles mapped together (AC-22)', () => {
  it('finishes and verifies, and reads each list once', async () => {
    await fresh();
    await expect(applyImport(merged.input, composeTestContext())).resolves.toMatchObject({ kind: 'written' });
    reopenPageWrites();
    const listed: TargetId[] = [];
    const counting = () =>
      withChecks((real) => ({
        verifyList: (actorId, expected) => {
          listed.push(actorId);
          return real.verifyList(actorId, expected);
        },
      }));
    await expect(finishImport(merged.input, counting())).resolves.toMatchObject({ kind: 'complete' });
    expect(new Set(listed).size).toBe(listed.length);
    reopenPageWrites();
    listed.length = 0;
    await expect(verifyFinishedImport(merged.input, counting())).resolves.toMatchObject({ kind: 'complete' });
    expect(new Set(listed).size).toBe(listed.length);
  });
});
