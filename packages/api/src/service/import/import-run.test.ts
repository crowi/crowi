/** What a run refuses before writing, what it proves after writing, and what it reports. */
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { blobPath } from '@crowi/import-contract';
import mongoose, { Types } from 'mongoose';
import { composeImportRunContext, createImportRunContext } from 'src/adapters/mongoose/import-maintenance';
import Crowi from 'src/crowi';
import { setPageWriteBoundaryMode } from 'src/models/page-write-boundary';
import { ImportRunRepositoryError } from 'src/repository/import-run-repository';
import * as peopleRolesRepository from 'src/repository/mongoose/import-people-roles-repository';
import * as targetRepository from 'src/repository/mongoose/import-plan-target-repository';
import * as readContext from 'src/repository/mongoose/import-read-context';
import { closeImportAuthority, openImportAuthority } from 'src/service/import/authority';
import * as bodyPreparation from 'src/service/import/body-preparation';
import * as bodyProvider from 'src/service/import/body-provider';
import * as recordIndex from 'src/service/import/import-record-index';
import * as peopleRoles from 'src/service/import/people-roles';
import { makeRole, makeUser, newId } from 'src/test/authorization-fixtures';
import { injectFault, type Point, recoverDeadRun, stepIndexOf, stopRun } from 'src/test/import-run-faults';
import {
  composeTestContext,
  createImportRunFixture,
  createImportRunWorld,
  type ImportRunFixture,
  importRunCounts,
  importRunMerged,
  importRunPages,
  importRunPeople,
  raw,
  removeImportRunFixture,
  reopenPageWrites,
  snapshotDatabase,
  TEST_BUILD,
} from 'src/test/import-run-fixture';
import { crowi } from 'src/test/setup';
import { createImportAccessProjection, projectPageAccessCoverage, projectPageCreationAccess } from './import-run-projection';
import { formatImportRunReport } from './import-run-report';
import { type ImportRunSession, projectImportSteps, verifyWrittenImport } from './import-run-steps';
import { applyImport, discardUnstartedImport, type ImportRunContext, takeImportFinishHandoff, verifyImport } from './maintenance';
import type { PlannedRole } from './people-roles';

let full: ImportRunFixture;
/** The same source planned a second time: another run of the same data. */
let again: ImportRunFixture;
/** Planned below a prefix of two levels, so that there is a place above it where a page can appear. */
let nested: ImportRunFixture;
/** Two people and two Roles of the source mapped to one account and one Role. */
let merged: ImportRunFixture;
let restore: () => Promise<void>;

beforeAll(async () => {
  const world = await createImportRunWorld();
  full = await createImportRunFixture(world);
  again = await createImportRunFixture(world);
  nested = await createImportRunFixture(world, importRunPages(), '/wiki/imported');
  merged = await createImportRunFixture(world, importRunMerged());
  restore = await snapshotDatabase();
});
afterAll(async () => {
  await removeImportRunFixture(full);
  await removeImportRunFixture(again);
  await removeImportRunFixture(nested);
  await removeImportRunFixture(merged);
});
afterEach(async () => {
  jest.restoreAllMocks();
  reopenPageWrites();
  await restore();
});

const apply = (context = composeTestContext(), fixture = full) => applyImport(fixture.input, context);
const runRow = () => raw('importRuns').findOne({});

/** A context whose reader's methods can be spied on; the composed one is frozen. */
function spyableContext(): ImportRunContext {
  const create = targetRepository.createImportPlanTargetReader;
  const spy = jest.spyOn(targetRepository, 'createImportPlanTargetReader').mockImplementation((...args) => ({ ...create(...args) }));
  const context = composeTestContext();
  spy.mockRestore();
  return context;
}

/** The refusal and that nothing but the run record may have appeared. */
async function refused(code: string, context: ImportRunContext = composeTestContext(), fixture = full) {
  const before = await importRunCounts();
  await expect(applyImport(fixture.input, context)).resolves.toMatchObject({ kind: 'stopped', code });
  expect(await importRunCounts()).toEqual(before);
}

describe('the installation (AC-1)', () => {
  const filter = { ns: 'import', key: 'installationId' };

  it.each<[string, () => Promise<unknown>]>([
    ['has no id', () => raw('configs').deleteOne(filter)],
    ['has another id', () => raw('configs').updateOne(filter, { $set: { value: JSON.stringify('0f0e0d0c-0b0a-4908-8706-050403020100') } })],
  ])('refuses a target that %s, without writing a config row', async (_name, breakIt) => {
    await breakIt();
    const before = await raw('configs').find({}).toArray();
    await refused('target-changed');
    expect(await raw('configs').find({}).toArray()).toEqual(before);
    expect(await runRow()).toBeNull();
  });
});

describe('the claim and the build (AC-2)', () => {
  /** A run stopped before its first write, its claim freed: the row every identity is compared with. */
  const startedRun = () => stopRun(full, { at: 'before-step', index: stepIndexOf(full.plan, 'role.create') });

  it('reads the run indexes before the row', async () => {
    await raw('importRuns').dropIndexes();
    const context = composeTestContext();
    const read = jest.spyOn(context.runs, 'read');
    await refused('target-unusable', context);
    expect(read).not.toHaveBeenCalled();
    await crowi.model('ImportRun').createIndexes();
  });

  it('refuses another run, plan, source or build once a run is recorded, writing nothing', async () => {
    const context = await startedRun();
    await refused('source-already-used', context, again);
    await refused('different-build', { ...context, buildVersion: 'another-build' });
    await raw('importRuns').updateOne({}, { $set: { buildVersion: 'another-build' } });
    await refused('different-build', context);
    await raw('importRuns').updateOne({}, { $set: { buildVersion: TEST_BUILD, planDigest: 'f'.repeat(64) } });
    await refused('different-plan', context);
  });

  it('refuses while another run has started writing', async () => {
    const context = await stopRun(full, { at: 'mark-writing', when: 'after' });
    const row = await runRow();
    await raw('importRuns').deleteMany({});
    await raw('importRuns').insertOne({ ...row, _id: newId(), sourceIdentityDigest: 'e'.repeat(64) } as never);
    await refused('other-run-unfinished', context);
  });

  it('does not take a damaged written run for its own', async () => {
    await expect(apply()).resolves.toMatchObject({ kind: 'written' });
    reopenPageWrites();
    await expect(apply()).resolves.toMatchObject({ kind: 'stopped', code: 'already-written' });
    await raw('importRuns').updateOne({}, { $set: { 'summary.prefix': '/elsewhere' } });
    await refused('run-invalid');
    await raw('importRuns').updateOne({}, { $set: { 'summary.prefix': full.plan.prefix, lastStop: { stepIndex: null, code: 'unheard-of' } } });
    await refused('run-invalid');
  });

  it('answers run-missing to a verify without creating a row', async () => {
    await expect(verifyImport(full.input, composeTestContext())).resolves.toMatchObject({ kind: 'stopped', code: 'run-missing' });
    expect(await runRow()).toBeNull();
  });
});

describe('the writes of the run row (AC-3)', () => {
  it('finishes with the total and the state the steps call for', async () => {
    const context = composeTestContext();
    const finish = jest.spyOn(context.runs, 'finish');
    await expect(apply(context)).resolves.toMatchObject({ kind: 'written' });
    const total = full.plan.steps.length;
    expect(finish).toHaveBeenCalledWith(full.plan.runId, expect.any(String), total - 1, total, 'writing');
  });

  it('writes nothing more once the claim is taken away, and starts no further step', async () => {
    const context = composeTestContext();
    const index = stepIndexOf(full.plan, 'attachment.store');
    const advance = context.runs.advance;
    const runs = {
      ...context.runs,
      advance: async (...args: Parameters<typeof advance>) => {
        if (args[2] === index) await raw('importRuns').updateOne({}, { $set: { 'claim.token': '11111111-2222-4333-8444-555555555555' } });
        return advance(...args);
      },
    };
    await expect(apply({ ...context, runs })).resolves.toMatchObject({ kind: 'stopped', code: 'claim-lost' });
    expect(await runRow()).toMatchObject({ completedSteps: index, lastStop: null });
    expect(await raw('pages').countDocuments({ _id: new Types.ObjectId(full.plan.pages.find((page) => page.ref === 'page/top')?.pageId) })).toBe(0);
  });

  it.each(['markWriting', 'advance', 'finish'] as const)('keeps the claim and writes no row when %s cannot answer', async (method) => {
    const context = composeTestContext();
    const release = jest.fn(context.runs.release);
    const runs = {
      ...context.runs,
      release,
      [method]: async () => {
        throw new ImportRunRepositoryError('storage-error');
      },
    };
    await expect(apply({ ...context, runs })).resolves.toMatchObject({ kind: 'stopped', code: 'storage-error' });
    expect(release).not.toHaveBeenCalled();
    expect(await runRow()).toMatchObject({ claim: { token: expect.any(String) }, lastStop: null });
  });

  it('records a claim that could not be read during a step as a storage failure', async () => {
    const context = composeTestContext();
    const index = stepIndexOf(full.plan, 'membership.add');
    const assertClaim = context.runs.assertClaim;
    let failures = 0;
    let completed = 0;
    const runs = {
      ...context.runs,
      assertClaim: async (...args: Parameters<typeof assertClaim>) => {
        if (completed === index && failures++ === 0) throw new Error('the database did not answer');
        const row = await assertClaim(...args);
        completed = row.completedSteps;
        return row;
      },
    };
    await expect(apply({ ...context, runs })).resolves.toMatchObject({ kind: 'stopped', code: 'storage-error' });
    expect(await runRow()).toMatchObject({ lastStop: { stepIndex: index, code: 'storage-error' }, claim: null });
  });
});

describe('a source mapped many to one', () => {
  it('writes and reads back two people and two Roles that share one account and one Role', async () => {
    const context = composeTestContext();
    const roleSteps = merged.plan.steps.filter((step) => step.kind === 'role.map');
    expect(new Set(roleSteps.map((step) => step.targetId)).size).toBe(roleSteps.length - 1);
    await expect(apply(context, merged)).resolves.toMatchObject({ kind: 'written' });
    await expect(verifyImport(merged.input, context)).resolves.toMatchObject({ kind: 'verified' });
  });
});

describe('a claim whose outcome is not known', () => {
  it('does not report a recorded run as absent', async () => {
    const context = await stopRun(full, { at: 'before-step', index: stepIndexOf(full.plan, 'membership.add') });
    const claim = async () => {
      throw new ImportRunRepositoryError('storage-error');
    };
    const result = await apply({ ...context, runs: { ...context.runs, claim } });
    expect(result).toMatchObject({ kind: 'stopped', code: 'storage-error', report: { state: 'unknown', runId: full.plan.runId } });
  });
});

describe('the input and the target (AC-5)', () => {
  it('refuses a caller that did not confirm the writers stopped, before and at composition', async () => {
    const context = composeTestContext();
    await refused('input-invalid', { ...context, stoppedWritersConfirmed: false as never });
    expect(() =>
      composeImportRunContext(crowi, {
        buildVersion: TEST_BUILD,
        configuredStorageDriver: 'local',
        configuredSearchDriver: 'mongo',
        stoppedWritersConfirmed: false,
      }),
    ).toThrow(expect.objectContaining({ reason: 'writers-not-stopped' }));
    expect(await runRow()).toBeNull();
  });

  it('refuses a plan file or a bundle other than the accepted ones', async () => {
    const context = composeTestContext();
    await expect(applyImport({ ...full.input, planDigest: '0'.repeat(64) }, context)).resolves.toMatchObject({ code: 'input-invalid' });
    await expect(applyImport({ ...full.input, bundleDir: full.dir }, context)).resolves.toMatchObject({ code: 'input-invalid' });
    expect(await runRow()).toBeNull();
  });

  it('refuses a wiki that is no longer under the model authority', async () => {
    const context = composeTestContext();
    await raw('authorizationactivationstates').updateOne({}, { $set: { 'arms.model-authority': false } });
    await refused('page-permission-model-required', context);
  });

  it('refuses a plan with files when no storage driver is registered, before taking a claim', async () => {
    await refused('target-unusable', { ...composeTestContext(), storageRegistered: false });
    expect(await runRow()).toBeNull();
  });
});

describe('the composition (AC-6)', () => {
  it('closes the generic Page write boundary before handing the context out', async () => {
    setPageWriteBoundaryMode(crowi, 'compatibility');
    composeTestContext();
    expect(() => crowi.model('Page').create({ path: '/after-composition' } as never)).toThrow('closed-mode-write');
  });

  it('tears the Crowi down when the composition fails, and refuses an unconfirmed call before building it', async () => {
    const teardown = jest.fn(async () => undefined);
    const prepare = jest.spyOn(readContext, 'prepareImportReadContext').mockResolvedValue({
      crowi: { teardownForCli: teardown } as unknown as Crowi,
      configuredStorageDriver: 'local',
      configuredSearchDriver: 'mongo',
    });
    const input = { rootDir: '.', projectDir: '.', env: {}, buildVersion: '', stoppedWritersConfirmed: true };
    await expect(createImportRunContext(input)).rejects.toMatchObject({ reason: 'build' });
    expect(teardown).toHaveBeenCalled();
    prepare.mockClear();
    await expect(createImportRunContext({ ...input, stoppedWritersConfirmed: false })).rejects.toMatchObject({ reason: 'writers-not-stopped' });
    expect(prepare).not.toHaveBeenCalled();
  });

  it('writes the planned order, ids, dates and access', async () => {
    const context = composeTestContext();
    const order: string[] = [];
    const advance = context.runs.advance;
    const runs = {
      ...context.runs,
      advance: async (...args: Parameters<typeof advance>) => {
        order.push(full.plan.steps[args[2]].kind);
        return advance(...args);
      },
    };
    await expect(apply({ ...context, runs })).resolves.toMatchObject({ kind: 'written' });
    expect(order).toEqual(full.plan.steps.slice(0, -1).map((step) => step.kind));

    const projection = createImportAccessProjection(
      full.plan,
      projectImportSteps(full.plan, () => undefined),
    );
    for (const page of full.plan.pages) {
      const { parentScope, policy } = projectPageCreationAccess(projection, page.ref);
      const row = await raw('pages').findOne({ _id: new Types.ObjectId(page.pageId) });
      const policyId = policy.kind === 'own' ? policy.allocation.policyId : parentScope.policyId;
      expect(row?.effectiveAccessPolicyId.toHexString()).toBe(policyId);
      expect(row?.createdAt.toISOString()).toBe(page.createdAt);
      expect(row?.revision.toHexString()).toBe(page.currentRevisionId);
      expect(parentScope).toMatchObject({ authorizationEpoch: expect.any(Number), manifestDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
      const coverage = projectPageAccessCoverage(projection, page.pageId);
      expect(coverage.policyDigest).toBe(policy.kind === 'own' ? policy.digest : parentScope.manifestDigest);
      expect(coverage.principals.map((principal) => principal.mode).sort()).toEqual(expect.arrayContaining(['active', 'future-active']));
    }
  });
});

describe('the pending work, the region and the reserved values (AC-7)', () => {
  /** Stopped before the given step, so that the next run resumes from it. */
  const resumedFrom = (index: number) => stopRun(full, { at: 'before-step', index });
  const person = () => full.plan.people.find((entry) => entry.step.kind === 'person.create')?.step as { username: string };

  it('asks for pending work only in the resume check and the last read-back, and reads no completed step again', async () => {
    await resumedFrom(stepIndexOf(full.plan, 'membership.add', 1));
    const context = spyableContext();
    const pending = jest.spyOn(context.target, 'assertResumePending');
    const scan = jest.spyOn(context.target, 'scanRegion');
    const migration = jest.spyOn(context.target, 'assertNoPendingImportMigration');
    const insert = jest.spyOn(peopleRolesRepository, 'createImportPeopleRolesRepository');
    await expect(apply(context)).resolves.toMatchObject({ kind: 'written' });
    // The resume check and run.verify.
    expect([pending.mock.calls.length, scan.mock.calls.length, migration.mock.calls.length]).toEqual([2, 2, 2]);
    expect(insert).not.toHaveBeenCalled();
  });

  /** A page shaped as this wiki holds them: a copy of the root page the run has published, under another id and path. */
  const insertPage = async (path: string, _id: Types.ObjectId = newId()) => {
    const { creationReceipt: _receipt, ...published } = (await raw('pages').findOne({ path: '/imported/' })) as Record<string, unknown>;
    await raw('pages').insertOne({ ...published, _id, path, authorizationPath: path } as never);
  };
  const topPageId = () => new Types.ObjectId(full.plan.pages.find((page) => page.ref === 'page/top')?.pageId);
  const username = () => person().username;

  it.each<[string, string, () => Promise<unknown>]>([
    ['foreign pending work', 'target-operation-busy', () => raw('pagehistoryoperations').insertOne({ operationId: newId().toHexString(), result: null })],
    ['a page it did not plan under the prefix', 'page-path-conflict', () => insertPage('/imported/other')],
    ['a page id the plan reserved', 'target-changed', () => insertPage('/outside', topPageId())],
  ])('stops a resume on %s, writing nothing', async (_name, code, breakIt) => {
    // The root page of the prefix is published, so the run is writing and has steps ahead of it.
    const context = await stopRun(full, { at: 'recorded', index: stepIndexOf(full.plan, 'page.create') });
    await breakIt();
    await refused(code, context);
  });

  it('stops a resume on a username the plan reserved', async () => {
    const context = await stopRun(full, { at: 'mark-writing', when: 'after' });
    await raw('users').updateOne({ _id: (await makeUser(crowi))._id }, { $set: { username: username() } });
    await refused('identity-taken', context);
  });

  it('stops a resume on a reserved Role name', async () => {
    const context = await stopRun(full, { at: 'mark-writing', when: 'after' });
    const role = full.plan.roles.find((entry) => entry.step.kind === 'role.create')?.step as { normalizedName: string };
    await makeRole(crowi);
    await raw('roles').updateOne({ normalizedName: { $regex: '^fixture-role' } }, { $set: { normalizedName: role.normalizedName } });
    await refused('role-name-taken', context);
  });

  it.each<[string, string, () => Promise<unknown>, (() => ImportRunFixture)?]>([
    ['a held pointer gate', 'target-operation-busy', () => raw('pointeroperationgates').insertOne({ _id: 'global' as never, epoch: 2, operationId: newId() })],
    ['a changed root policy', 'target-changed', () => raw('pageaccesspolicies').updateOne({ scopeKey: 'root' }, { $inc: { authorizationEpoch: 1 } })],
    ['a path that is taken', 'page-path-conflict', () => raw('pages').insertOne({ path: '/imported/top', status: 'published' })],
    [
      'left the model stage of the permission switch',
      'page-permission-model-required',
      () => raw('authorizationactivationstates').updateOne({}, { $set: { 'cutover.mode': 'compatibility' } }),
    ],
    ['a new page above the prefix', 'target-changed', () => raw('pages').insertOne({ path: '/wiki', status: 'published' }), () => nested],
  ])('refuses a creation when the target has %s by then, reading only that path', async (_name, code, breakIt, of = () => full) => {
    const fixture = of();
    const context = spyableContext();
    const open = context.openSession;
    let scans = 0;
    let before: Awaited<ReturnType<typeof importRunCounts>> | undefined;
    const wrapped: ImportRunContext = {
      ...context,
      async openSession(...args) {
        const session = await open(...args);
        const assertCreationTarget = session.authorityInput.assertCreationTarget;
        return {
          ...session,
          authorityInput: {
            ...session.authorityInput,
            async assertCreationTarget(step, completed) {
              if (step.page.ref === 'page/top') {
                await breakIt();
                before = await importRunCounts();
                const scan = jest.spyOn(context.target, 'scanRegion');
                const pending = jest.spyOn(context.target, 'assertResumePending');
                try {
                  await assertCreationTarget(step, completed);
                } finally {
                  scans += scan.mock.calls.length + pending.mock.calls.length;
                }
              } else await assertCreationTarget(step, completed);
            },
          },
        };
      },
    };
    const index = fixture.plan.steps.find((step) => step.ref === 'page/top' && step.kind === 'page.create')?.index;
    await expect(apply(wrapped, fixture)).resolves.toMatchObject({ kind: 'stopped', code, report: { lastStop: { stepIndex: index, code } } });
    expect(scans).toBe(0);
    expect(await importRunCounts()).toEqual(before);
  });

  const unplanned: readonly (readonly [string, () => Promise<unknown>])[] = [
    ['an unfinished history operation', () => raw('pagehistoryoperations').insertOne({ operationId: newId().toHexString(), result: null })],
    [
      'a marker on the page',
      () => raw('pages').updateOne({ _id: topPageId() }, { $set: { accessPolicyTransition: { operationId: newId(), kind: 'access-change' } } }),
    ],
  ];

  it.each<[string, () => Point]>([
    ['before', () => ({ at: 'before-step', index: stepIndexOf(full.plan, 'revision.append') })],
    ['inside', () => ({ at: 'port', port: 'history', method: 'movePointer', when: 'after' })],
  ])('owns no pending row when stopped %s a later version, and refuses what it did not plan', async (_name, point) => {
    await stopRun(full, point());
    const stopped = await snapshotDatabase();
    for (const [name, breakIt] of unplanned) {
      await stopped();
      await breakIt();
      const context = spyableContext();
      const pending = jest.spyOn(context.target, 'assertResumePending');
      const before = await importRunCounts();
      const result = await applyImport(full.input, context);
      reopenPageWrites();
      expect({ name, result }).toMatchObject({ name, result: { kind: 'stopped', code: 'target-operation-busy' } });
      expect(await importRunCounts()).toEqual(before);
      expect(pending).toHaveBeenCalledWith(expect.anything(), { pageIds: [], operationIds: [] });
    }
  });
});

describe('a mapped person who changes while the run is stopped (C5)', () => {
  it.each<[string, string, () => Promise<unknown>]>([
    ['is gone', 'target-missing', () => raw('users').deleteOne({ _id: full.world.mappedUser })],
    ['has another email', 'target-changed', () => raw('users').updateOne({ _id: full.world.mappedUser }, { $set: { email: 'moved@example.invalid' } })],
  ])('stops before the leaf when the person %s', async (_name, code, breakIt) => {
    const index = stepIndexOf(full.plan, 'person.map');
    const context = await stopRun(full, { at: 'before-step', index });
    await breakIt();
    const leaf = jest.spyOn(peopleRoles, 'executePersonStep');
    await expect(apply(context)).resolves.toMatchObject({ kind: 'stopped', code, report: { lastStop: { stepIndex: index, code } } });
    expect(leaf).not.toHaveBeenCalled();
  });
});

describe('the start of writing (AC-14)', () => {
  it('can discard a run stopped before its first write and plan again', async () => {
    const context = await stopRun(full, { at: 'mark-writing', when: 'before' });
    expect(await runRow()).toMatchObject({ state: 'unstarted' });
    await expect(discardUnstartedImport({ runId: full.plan.runId }, context)).resolves.toMatchObject({ kind: 'discarded' });
    await expect(apply(context, again)).resolves.toMatchObject({ kind: 'written' });
  });

  it('keeps a run that may have written, until the backup is restored', async () => {
    const context = await stopRun(full, { at: 'mark-writing', when: 'after' });
    await expect(discardUnstartedImport({ runId: full.plan.runId }, context)).resolves.toMatchObject({ kind: 'stopped', code: 'restore-required' });
    await refused('source-already-used', context, again);
    await restore();
    await expect(apply(composeTestContext(), again)).resolves.toMatchObject({ kind: 'written' });
  });
});

describe('the read-back of a run (AC-15, AC-17)', () => {
  let written: () => Promise<void>;

  beforeEach(async () => {
    await expect(apply()).resolves.toMatchObject({ kind: 'written' });
    reopenPageWrites();
    written = await snapshotDatabase();
  });

  const topPage = () => ({ _id: new Types.ObjectId(full.plan.pages.find((page) => page.ref === 'page/top')?.pageId) });
  const mapped = () => ({ _id: full.world.mappedUser });

  /** Every stored document but the run row, whose claim a verify takes and gives back. */
  const contents = async () => {
    const collections = await mongoose.connection.db!.listCollections({ type: 'collection' }).toArray();
    const names = collections.map(({ name }) => name).filter((name) => name !== 'importRuns' && !name.startsWith('system.'));
    return Promise.all(names.sort().map(async (name) => [name, await raw(name).find({}).sort({ _id: 1 }).toArray()]));
  };

  const drifts: readonly (readonly [string, () => Promise<unknown>])[] = [
    ['a missing page', () => raw('pages').deleteOne(topPage())],
    ...(
      [
        ['commentCount', 1],
        ['metadata', { a: 1 }],
        ['collabLifecycleVersion', 1],
        ['yjsState', new mongoose.mongo.Binary(Buffer.from('x'))],
        ['yjsCheckpointAt', new Date()],
        ['historyTransition', { kind: 'rename' }],
        ['currentRevision', new Types.ObjectId()],
      ] as const
    ).map(([field, value]) => [`a changed ${field}`, () => raw('pages').updateOne(topPage(), { $set: { [field]: value } })] as const),
    [
      'a changed body',
      () => {
        const revision = full.plan.pages.find((page) => page.ref === 'page/top')?.currentRevisionId;
        return raw('revisions').updateOne({ _id: new Types.ObjectId(revision) }, { $set: { body: 'edited' } });
      },
    ],
    [
      'an extra page',
      async () => {
        const { creationReceipt: _receipt, ...published } = (await raw('pages').findOne(topPage())) as Record<string, unknown>;
        await raw('pages').insertOne({ ...published, _id: newId(), path: '/imported/extra', authorizationPath: '/imported/extra' } as never);
      },
    ],
    ['a changed permission', () => raw('userauthorizationstates').updateOne({ userId: full.world.admin }, { $set: { roleIds: [] } })],
    ['a changed email of a mapped person', () => raw('users').updateOne(mapped(), { $set: { email: 'moved@example.invalid' } })],
  ];

  it('finds every drift without writing, and leaves the last stop as it was', async () => {
    const codes: Record<string, string> = {};
    for (const [name, drift] of drifts) {
      await written();
      await drift();
      const stored = async () => {
        const { updatedAt: _at, ...row } = (await runRow()) as Record<string, unknown>;
        return row;
      };
      const before = { contents: await contents(), row: await stored() };
      const result = await verifyImport(full.input, composeTestContext());
      reopenPageWrites();
      codes[name] = 'code' in result ? result.code : result.kind;
      expect({ name, contents: await contents() }).toEqual({ name, contents: before.contents });
      expect(await stored()).toEqual(before.row);
    }
    expect(codes).toEqual({
      'a missing page': 'receipt-conflict',
      'a changed commentCount': 'target-changed',
      'a changed metadata': 'target-changed',
      'a changed collabLifecycleVersion': 'target-changed',
      'a changed yjsState': 'target-changed',
      'a changed yjsCheckpointAt': 'target-changed',
      'a changed historyTransition': 'target-changed',
      'a changed currentRevision': 'target-changed',
      'a changed body': 'revision-stage-conflict',
      'an extra page': 'page-path-conflict',
      'a changed permission': 'page-access-mismatch',
      'a changed email of a mapped person': 'target-changed',
    });
  });

  it('reads the uses of each Role once in a read-back of the whole run', async () => {
    const reads: string[] = [];
    const create = peopleRolesRepository.createImportPeopleRolesRepository;
    jest.spyOn(peopleRolesRepository, 'createImportPeopleRolesRepository').mockImplementation((given) => {
      const repository = create(given);
      return {
        ...repository,
        readMappedRoleUses: (roleId: string) => {
          reads.push(roleId);
          return repository.readMappedRoleUses(roleId);
        },
      };
    });
    await expect(verifyImport(full.input, composeTestContext())).resolves.toMatchObject({ kind: 'verified' });
    expect(reads.length).toBe(new Set(reads).size);
    expect(reads.length).toBeGreaterThan(0);
  });

  it('builds the body builder and the record index once, and prepares each version once', async () => {
    const builder = jest.spyOn(bodyProvider, 'createBodyInputBuilder');
    const index = jest.spyOn(recordIndex, 'openImportRecordIndex');
    const prepare = jest.spyOn(bodyPreparation, 'prepareImportedRevision');
    await expect(verifyImport(full.input, composeTestContext())).resolves.toMatchObject({ kind: 'verified' });
    expect([builder.mock.calls.length, index.mock.calls.length]).toEqual([1, 1]);
    expect(prepare.mock.calls.length).toBeLessThanOrEqual(full.plan.revisions.filter((revision) => revision.selected).length);
  });

  it('keeps the run row the same size whatever the number of steps', async () => {
    const size = mongoose.mongo.BSON.calculateObjectSize((await runRow()) as never);
    expect(size).toBeLessThan(1024);
  });

  it('gives a verify no authority to write, and no authority after the run has ended', async () => {
    const execute = jest.spyOn(peopleRoles, 'executePersonStep');
    await expect(verifyImport(full.input, composeTestContext())).resolves.toMatchObject({ kind: 'verified' });
    const [step, authority, mode] = execute.mock.calls[0];
    expect(mode).toBe('verify');
    await expect(peopleRoles.executePersonStep(step, authority, 'verify')).resolves.toMatchObject({ code: 'authority-invalid' });
  });
});

describe('the authority of a session (AC-17)', () => {
  it('writes neither a later step, nor under a verify, nor without the claim', async () => {
    const context = composeTestContext();
    const index = stepIndexOf(full.plan, 'role.create');
    let session: ImportRunSession | undefined;
    let held = 0;
    const open = context.openSession;
    const advance = context.runs.advance;

    /** The role step through an authority of the session's own, which may write nothing it is refused. */
    const attempt = async (input: ImportRunSession['authorityInput'], code = 'authority-invalid') => {
      const authority = openImportAuthority(input);
      const step = (await input.readAcceptedStep(index)) as PlannedRole;
      const before = await importRunCounts();
      const answered = await peopleRoles.executeRoleStep(step, authority, 'apply').catch((error: unknown) => error);
      expect(answered).toMatchObject({ code });
      expect(await importRunCounts()).toEqual(before);
      closeImportAuthority(authority);
    };

    await expect(
      apply({
        ...context,
        async openSession(...args) {
          session = await open(...args);
          return session;
        },
        runs: {
          ...context.runs,
          advance: async (...args: Parameters<typeof advance>) => {
            if (args[2] === 0) {
              const input = session!.authorityInput;
              // The claim is held and the run stands at step 0, so the role step is a later one.
              await attempt(input);
              // A verify standing at the role step itself only reads: it finds nothing written and writes nothing.
              await attempt({ ...input, assertClaim: async () => ({ completedSteps: index, verifyOnly: true }) }, 'operation-missing');
              held++;
            }
            return advance(...args);
          },
        },
      }),
    ).resolves.toMatchObject({ kind: 'written' });
    expect(held).toBe(1);
    // The claim was released with the last record.
    await attempt(session!.authorityInput);
  });
});

describe('the read-back of an unfinished run (AC-15)', () => {
  it('accepts a second membership of a person that was written but not recorded', async () => {
    // alice's two memberships: the second is written when the run stops, its progress not.
    const alice = full.plan.memberships.map((entry) => entry.step.userId).find((id, i, all) => all.indexOf(id) !== i) as string;
    const second = full.plan.steps.filter((step) => step.kind === 'membership.add' && step.targetId === alice)[1].index;
    const context = await stopRun(full, { at: 'after-step', index: second });
    await expect(verifyImport(full.input, context)).resolves.toMatchObject({ kind: 'stopped', code: 'not-written' });
  });

  it('takes an account the run did not create as no difference', async () => {
    const context = await stopRun(full, { at: 'before-step', index: stepIndexOf(full.plan, 'membership.add') });
    await makeUser(crowi);
    await expect(verifyImport(full.input, context)).resolves.toMatchObject({ kind: 'stopped', code: 'not-written' });
  });
});

describe('the report (AC-16)', () => {
  it('names the counts, the step and the subject of a stop', async () => {
    const context = composeTestContext();
    const open = context.openSession;
    const blob = path.join(full.bundleDir, blobPath(full.plan.attachments[0].sha256));
    const result = await apply({
      ...context,
      async openSession(...args) {
        const session = await open(...args);
        return { ...session, authorityInput: { ...session.authorityInput, bundle: { ...session.authorityInput.bundle, dir: path.dirname(blob) } } };
      },
    });
    const index = stepIndexOf(full.plan, 'attachment.store');
    expect(result).toMatchObject({ kind: 'stopped', code: 'bundle-damaged', report: { lastStop: { stepIndex: index, code: 'bundle-damaged' } } });
    const page = full.plan.pages.find((found) => found.ref === 'page/top');
    expect(result.report.subject).toMatchObject({ path: page?.path });
    expect(result.report.counts).toMatchObject({ people: { done: 2, total: 2 }, files: { done: 0, total: 1 } });
    expect(formatImportRunReport(result.report, 'ja')).toContain('取り込みデータ (bundle) が壊れているか欠けています');
  });

  it('says nothing was written when the target of an unstarted run has changed', async () => {
    const context = await stopRun(full, { at: 'mark-writing', when: 'before' });
    await raw('users').updateOne({ _id: full.world.mappedUser }, { $set: { name: 'renamed' } });
    const result = await apply(context);
    expect(result).toMatchObject({ code: 'target-changed', report: { lastStop: { stepIndex: null, code: 'target-changed' } } });
    expect(formatImportRunReport(result.report, 'en')).toContain('Nothing has been written');
  });

  it('knows nothing about another holder’s counts and subject', async () => {
    const context = await stopRun(full, { at: 'mark-writing', when: 'after' });
    const result = await applyImport(again.input, context);
    expect(result.report).toMatchObject({ counts: null, subject: null, code: 'source-already-used' });
  });
});

describe('the handoff and the current pages (AC-20)', () => {
  const key = (context: ImportRunContext) => ({ planDigest: full.input.planDigest, ctx: context });

  it('gives the content once, to the same plan and context only', async () => {
    const context = composeTestContext();
    const result = await apply(context);
    const handoff = result.handoff!;
    expect(takeImportFinishHandoff(handoff, { ...key(context), planDigest: '0'.repeat(64) })).toBeNull();
    expect(takeImportFinishHandoff(handoff, { ...key(context), ctx: { ...context } })).toBeNull();
    expect(takeImportFinishHandoff(handoff, key(context))).toMatchObject({ verified: true });
    expect(takeImportFinishHandoff(handoff, key(context))).toBeNull();

    reopenPageWrites();
    const second = await apply(context);
    expect(second).toMatchObject({ code: 'already-written' });
    expect(takeImportFinishHandoff(second.handoff!, key(context))).toMatchObject({ verified: false });
  });

  it('takes no claim for a finished run, and reads a finishing stop', async () => {
    await expect(apply()).resolves.toMatchObject({ kind: 'written' });
    reopenPageWrites();
    await raw('importRuns').updateOne(
      {},
      {
        $set: {
          state: 'complete',
          finishProgress: { backlink: 'done', search: 'rebuilt', finalCheck: 'done' },
          lastStop: { stepIndex: null, code: 'search-failed' },
        },
      },
    );
    const context = composeTestContext();
    const claim = jest.spyOn(context.runs, 'claim');
    await expect(apply(context)).resolves.toMatchObject({ kind: 'stopped', code: 'already-written' });
    expect(claim).not.toHaveBeenCalled();
    await expect(verifyImport(full.input, context)).resolves.toMatchObject({ kind: 'verified' });
    expect(await runRow()).toMatchObject({ state: 'complete', claim: null });
  });

  it('calls back once for the current version of every page', async () => {
    const context = composeTestContext();
    await expect(apply(context)).resolves.toMatchObject({ kind: 'written' });
    const session = await context.openSession(
      full.plan,
      {
        dir: full.bundleDir,
        manifest: (await import('@crowi/import-contract').then((m) => m.readManifest(full.bundleDir))).manifest,
        bundleDigest: full.plan.bundleDigest,
      },
      async () => ({
        completedSteps: full.plan.steps.length,
        verifyOnly: true,
      }),
    );
    const authority = openImportAuthority(session.authorityInput);
    const seen: string[] = [];
    const result = await verifyWrittenImport(session, authority, async (evidence) => {
      seen.push(evidence.currentRevisionId);
      expect(evidence.body).not.toBe(undefined);
    });
    expect(result.kind).toBe('already-applied');
    expect(seen.sort()).toEqual(full.plan.pages.map((page) => page.currentRevisionId).sort());
  });
});
