/** A maintenance process killed or interrupted in the middle of its writes, and the next process finishing its run. */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createImportRunRepository } from 'src/repository/mongoose/import-run-repository';
import { expireLeases } from 'src/test/import-page-helpers';
import { stepIndexOf } from 'src/test/import-run-faults';
import {
  compareImportRunResult,
  composeTestContext,
  createImportRunFixture,
  createImportRunWorld,
  type ImportRunBaseline,
  type ImportRunFixture,
  raw,
  readImportRunResult,
  removeImportRunFixture,
  reopenPageWrites,
  snapshotDatabase,
  spawnImportRunWorker,
  TEST_BUILD,
} from 'src/test/import-run-fixture';
import { makeImportRunProject } from 'src/test/import-run-project';
import type { ImportRunStop } from 'src/test/import-run-worker';
import { crowi } from 'src/test/setup';
import { applyImport, recoverImportClaim } from './maintenance';

let fixture: ImportRunFixture;
let restore: () => Promise<void>;
let baseline: ImportRunBaseline;

beforeAll(async () => {
  fixture = await createImportRunFixture(await createImportRunWorld());
  restore = await snapshotDatabase();
});
afterAll(() => removeImportRunFixture(fixture));
afterEach(async () => {
  reopenPageWrites();
  await restore();
});

const child = (project: string, stop?: ImportRunStop) =>
  spawnImportRunWorker(project, { buildVersion: TEST_BUILD, input: fixture.input, ...(stop && { stop }) });

async function finishInChild(project: string): Promise<void> {
  const { report } = await child(project).ended;
  expect(report).toEqual({ kind: 'written', code: null });
}

/** Finishes the run on the test's own Crowi, which costs no process start. */
async function finishHere(): Promise<void> {
  await expect(applyImport(fixture.input, composeTestContext())).resolves.toMatchObject({ kind: 'written' });
}

/** Kills the child at the stop, frees its claim as an operator does, and finishes the run. */
async function killAndResume(stop: ImportRunStop, finish: (project: string) => Promise<void> = finishHere): Promise<string> {
  const project = await makeImportRunProject(fixture.dir);
  const running = child(project, stop);
  await running.reached;
  running.kill('SIGKILL');
  expect((await running.ended).signal).toBe('SIGKILL');

  const runs = createImportRunRepository(crowi);
  const row = await runs.read(fixture.plan.runId);
  await expect(
    recoverImportClaim({ runId: fixture.plan.runId, oldToken: row?.claim?.token as string, confirmProcessEnded: true }, { runs }),
  ).resolves.toMatchObject({ kind: 'recovered' });
  await expireLeases();
  await finish(project);
  await compareImportRunResult(fixture, baseline);
  expect(await raw('importRuns').countDocuments({ state: 'written' })).toBe(1);
  return project;
}

describe('import run in a maintenance process (AC-6)', () => {
  it('takes every kind of step to written on the lightweight Crowi', async () => {
    await finishInChild(await makeImportRunProject(fixture.dir));
    expect(await raw('importRuns').countDocuments({ state: 'written' })).toBe(1);
    baseline = await readImportRunResult(fixture);
  });
});

describe('a killed process (AC-9, AC-10)', () => {
  it('finishes a membership whose operation was still pending', async () => {
    // The first audit row is the Role's; the second is the first membership's, before its operation settles.
    await killAndResume({ port: 'write', collection: 'authorizationauditevents', method: 'updateOne', when: 'before', nth: 2 });
  });

  it('finishes a step written but not yet recorded', async () => {
    await killAndResume({ port: 'runs', method: 'advance', when: 'before', nth: stepIndexOf(fixture.plan, 'membership.add') + 1 });
  });

  it('puts the file again after a stop between the put and the row, in the runner directory', async () => {
    const project = await killAndResume({ port: 'attachment', method: 'insert', when: 'before' }, finishInChild);
    const [attachment] = fixture.plan.attachments;
    // The configured directory is relative, so it is found under the runner directory the process was started in.
    await expect(readFile(path.join(project, 'data', 'uploads', attachment.blobKey), 'utf8')).resolves.toBe('bytes');
    const read = await spawnImportRunWorker(project, { buildVersion: TEST_BUILD, input: fixture.input, read: attachment.blobKey }).ended;
    expect(read.report).toEqual({ kind: 'read', code: null, content: 'bytes' });
  });
});

describe('SIGINT (AC-8)', () => {
  it('finishes the step it is writing and stops there', async () => {
    const project = await makeImportRunProject(fixture.dir);
    const running = child(project, { port: 'attachment', method: 'putOriginal', when: 'after' });
    await running.reached;
    running.kill('SIGINT');
    const { report } = await running.ended;
    expect(report).toEqual({ kind: 'stopped', code: 'interrupted' });
    const index = stepIndexOf(fixture.plan, 'attachment.store');
    expect(await raw('importRuns').findOne({})).toMatchObject({
      completedSteps: index + 1,
      claim: null,
      lastStop: { stepIndex: index + 1, code: 'interrupted' },
    });
    await finishHere();
    await compareImportRunResult(fixture, baseline);
  });
});
