/** Stops during the read-backs, at the last record, and runs that write nothing. */
import { injectFault, recoverDeadRun, registerPagesCase, stepIndexOf, stopAndResume } from 'src/test/import-run-faults';
import {
  composeTestContext,
  createImportRunFixture,
  type ImportRunFixture,
  importRunCounts,
  raw,
  removeImportRunFixture,
  reopenPageWrites,
} from 'src/test/import-run-fixture';
import { applyImport, verifyImport } from './maintenance';

const pages = registerPagesCase();
/** A bundle with nothing in it: its only step reads. */
let empty: ImportRunFixture;

beforeAll(async () => {
  empty = await createImportRunFixture(pages.fixture.world, []);
});
afterAll(() => removeImportRunFixture(empty));

describe('the step boundaries of the read-backs (AC-13)', () => {
  const kinds = ['page.verify', 'run.verify'] as const;
  const indexOf = (kind: (typeof kinds)[number]) => stepIndexOf(pages.fixture.plan, kind, kind === 'page.verify' ? 1 : 0);

  it.each(
    (['before-step', 'after-step', 'recorded', 'inside'] as const).flatMap((at) => kinds.map((kind) => [at, kind] as const)),
  )('finishes a run stopped %s %s', async (at, kind) => {
    await stopAndResume(pages.fixture, { at, index: indexOf(kind) }, pages.baseline);
  });
});

describe('a run that writes nothing, and reading a written run again (AC-13)', () => {
  it('goes from unstarted to written for an empty source', async () => {
    expect(empty.plan.steps.map((step) => step.kind)).toEqual(['run.verify']);
    const context = composeTestContext();
    const before = await importRunCounts();
    await expect(applyImport(empty.input, context)).resolves.toMatchObject({ kind: 'written' });
    expect(await raw('importRuns').findOne({})).toMatchObject({ state: 'written', completedSteps: 1 });
    expect(await importRunCounts()).toEqual(before);
    await expect(verifyImport(empty.input, context)).resolves.toMatchObject({ kind: 'verified' });
  });

  it.each(['after-step', 'recorded'] as const)('records an empty run stopped %s its last record', async (boundary) => {
    const injected = injectFault(composeTestContext(), { at: boundary, index: 0 });
    await applyImport(empty.input, injected.context);
    const context = composeTestContext();
    expect((await raw('importRuns').findOne({}))?.state).toBe(boundary === 'recorded' ? 'written' : 'unstarted');
    await recoverDeadRun(context, empty);
    if (boundary === 'recorded') await expect(verifyImport(empty.input, context)).resolves.toMatchObject({ kind: 'verified' });
    else await expect(applyImport(empty.input, context)).resolves.toMatchObject({ kind: 'written' });
  });

  it('stays written when a read-back of a written run stops, and can be read again', async () => {
    await expect(applyImport(pages.fixture.input, composeTestContext())).resolves.toMatchObject({ kind: 'written' });
    reopenPageWrites();
    const injected = injectFault(composeTestContext(), { at: 'port', port: 'pages', method: 'readEvidence', when: 'before' });
    await verifyImport(pages.fixture.input, injected.context);
    expect(injected.hit()).toBe(true);
    const context = composeTestContext();
    await recoverDeadRun(context, pages.fixture);
    expect(await raw('importRuns').findOne({})).toMatchObject({ state: 'written' });
    await expect(verifyImport(pages.fixture.input, context)).resolves.toMatchObject({ kind: 'verified' });
  });
});
