/** A run stopped around any write of a page is finished by the same plan. */
import { childPageStep, type Point, registerPagesCase, stepIndexOf, stopAndResume, stopRun, topPageStep } from 'src/test/import-run-faults';
import { importRunCounts, raw } from 'src/test/import-run-fixture';
import { applyImport, verifyImport } from './maintenance';

const pages = registerPagesCase();

describe('the page step boundaries (AC-11)', () => {
  it.each(['before-step', 'after-step', 'recorded'] as const)('finishes a run stopped %s page.create', async (at) => {
    await stopAndResume(pages.fixture, { at, index: topPageStep(pages.fixture.plan) }, pages.baseline);
  });
});

describe('the writes inside a page step (AC-11)', () => {
  const around = (policy: 'own' | 'inherit', methods: readonly string[]) =>
    methods.flatMap((method) => (['before', 'after'] as const).map((when) => [policy, method, when] as const));

  it.each([
    ...around('own', ['prepare', 'ensureOwnPolicy', 'publish', 'settleSeed', 'settleAudit']),
    ...around('inherit', ['prepare', 'publish', 'settleSeed', 'settleAudit']),
  ])('finishes a page with %s access stopped around %s (%s)', async (policy, method, when) => {
    const index = (policy === 'own' ? topPageStep : childPageStep)(pages.fixture.plan);
    await stopAndResume(pages.fixture, { at: 'port', port: 'pages', method, when, index }, pages.baseline);
  });

  it.each<[string, () => Point]>([
    ['published but not released', () => ({ at: 'port', port: 'pages', method: 'publish', when: 'after', index: topPageStep(pages.fixture.plan) })],
    ['moved to a later version', () => ({ at: 'port', port: 'history', method: 'movePointer', when: 'after' })],
    ['finished but not recorded', () => ({ at: 'after-step', index: stepIndexOf(pages.fixture.plan, 'revision.append') })],
  ])('reads back a run with a page %s as not written, changing nothing', async (_name, point) => {
    const context = await stopRun(pages.fixture, point());
    const before = { counts: await importRunCounts(), row: await raw('importRuns').findOne({}) };
    await expect(verifyImport(pages.fixture.input, context)).resolves.toMatchObject({ kind: 'stopped', code: 'not-written' });
    const row = await raw('importRuns').findOne({});
    expect({ lastStop: row?.lastStop, completedSteps: row?.completedSteps }).toEqual({
      lastStop: before.row?.lastStop,
      completedSteps: before.row?.completedSteps,
    });
    expect(await importRunCounts()).toEqual(before.counts);
    await expect(applyImport(pages.fixture.input, context)).resolves.toMatchObject({ kind: 'written' });
  });
});
