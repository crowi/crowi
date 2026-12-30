/** A run stopped around any write of a file, or stopped on request, is finished by the same plan. */
import { type Point, stepIndexOf, stopAndResume } from 'src/test/import-run-faults';
import {
  composeTestContext,
  createImportRunFixture,
  createImportRunWorld,
  type ImportRunBaseline,
  type ImportRunFixture,
  importRunWithFile,
  readImportRunResult,
  removeImportRunFixture,
  reopenPageWrites,
  snapshotDatabase,
} from 'src/test/import-run-fixture';
import { applyImport } from './maintenance';

let fixture: ImportRunFixture;
let baseline: ImportRunBaseline;
let restore: () => Promise<void>;

beforeAll(async () => {
  fixture = await createImportRunFixture(await createImportRunWorld(), importRunWithFile());
  restore = await snapshotDatabase();
  await expect(applyImport(fixture.input, composeTestContext())).resolves.toMatchObject({ kind: 'written' });
  baseline = await readImportRunResult(fixture);
  reopenPageWrites();
  await restore();
});
afterAll(() => removeImportRunFixture(fixture));
afterEach(async () => {
  jest.restoreAllMocks();
  reopenPageWrites();
  await restore();
});

describe('the writes of a file (AC-9, AC-10)', () => {
  it.each(['before-step', 'after-step', 'recorded'] as const)('finishes a run stopped %s attachment.store', async (at) => {
    await stopAndResume(fixture, { at, index: stepIndexOf(fixture.plan, 'attachment.store') }, baseline);
  });

  it.each(
    ['putOriginal', 'prepareDisplay', 'insert'].flatMap((method) =>
      (['before', 'after'] as const).map((when): Point => ({ at: 'port', port: 'attachment', method, when })),
    ),
  )('finishes a run stopped around %o', async (point) => {
    await stopAndResume(fixture, point, baseline);
  });
});

describe('stopping on request (AC-8)', () => {
  /** Aborts when the named call of the run port is made. */
  const abortingAt = (predicate: (method: string, completed: number) => boolean) => {
    const context = composeTestContext();
    const controller = new AbortController();
    let completed = 0;
    const runs = Object.fromEntries(
      Object.entries(context.runs).map(([name, method]) => [
        name,
        async (...args: unknown[]) => {
          const result = await (method as (...a: unknown[]) => Promise<unknown>)(...args);
          if (name === 'assertClaim') completed = (result as { completedSteps: number }).completedSteps;
          if (predicate(name, completed)) controller.abort(new Error('stopped by the operator'));
          return result;
        },
      ]),
    ) as unknown as typeof context.runs;
    return { context: { ...context, runs }, input: { ...fixture.input, stopSignal: controller.signal } };
  };

  const stopsAt = async (predicate: (method: string, completed: number) => boolean, stepIndex: number) => {
    const { context, input } = abortingAt(predicate);
    const result = await applyImport(input, context);
    expect(result).toMatchObject({ kind: 'stopped', code: 'interrupted', report: { lastStop: { stepIndex, code: 'interrupted' }, claim: null } });
    await expect(applyImport(fixture.input, context)).resolves.toMatchObject({ kind: 'written' });
  };

  it('stops before the first step when asked before it', async () => {
    await stopsAt((method) => method === 'claim' || method === 'insert', 0);
  });

  it('finishes the step it is writing, then stops', async () => {
    const index = stepIndexOf(fixture.plan, 'attachment.store');
    await stopsAt((method, completed) => method === 'assertClaim' && completed === index, index + 1);
  });

  it('stops between the leaves of the read-back of the whole run', async () => {
    const index = stepIndexOf(fixture.plan, 'run.verify');
    await stopsAt((method, completed) => method === 'assertClaim' && completed === index, index);
  });

  it('ignores a stop after the last record', async () => {
    const { context, input } = abortingAt((method) => method === 'finish');
    await expect(applyImport(input, context)).resolves.toMatchObject({ kind: 'written' });
  });
});
