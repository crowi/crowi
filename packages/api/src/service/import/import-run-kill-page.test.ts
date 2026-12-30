/** A maintenance process killed right after a page is published, a pointer is moved or the run is recorded written. */
import { createImportRunRepository } from 'src/repository/mongoose/import-run-repository';
import { expireLeases } from 'src/test/import-page-helpers';
import { registerPagesCase, topPageStep } from 'src/test/import-run-faults';
import { compareImportRunResult, composeTestContext, raw, spawnImportRunWorker, TEST_BUILD } from 'src/test/import-run-fixture';
import { makeImportRunProject } from 'src/test/import-run-project';
import type { ImportRunStop } from 'src/test/import-run-worker';
import { crowi } from 'src/test/setup';
import { applyImport, recoverImportClaim, verifyImport } from './maintenance';

const pages = registerPagesCase();

async function kill(stop: ImportRunStop): Promise<void> {
  const project = await makeImportRunProject(pages.fixture.dir);
  const running = spawnImportRunWorker(project, { buildVersion: TEST_BUILD, input: pages.fixture.input, stop });
  await running.reached;
  running.kill('SIGKILL');
  expect((await running.ended).signal).toBe('SIGKILL');
}

async function recover(): Promise<void> {
  const runs = createImportRunRepository(crowi);
  const row = await runs.read(pages.fixture.plan.runId);
  if (!row?.claim) return;
  await expect(recoverImportClaim({ runId: row.runId, oldToken: row.claim.token, confirmProcessEnded: true }, { runs })).resolves.toMatchObject({
    kind: 'recovered',
  });
  await expireLeases();
}

describe('a killed process around a page (AC-11, AC-12, AC-13)', () => {
  it('accepts a published page not yet recorded, and finishes it under the same ids', async () => {
    // The nth publication is the top page's: the root helper page is published first.
    await kill({ port: 'pages', method: 'publish', when: 'after', nth: 2 });
    expect((await raw('importRuns').findOne({}))?.completedSteps).toBe(topPageStep(pages.fixture.plan));
    await recover();
    const context = composeTestContext();
    await expect(verifyImport(pages.fixture.input, context)).resolves.toMatchObject({ kind: 'stopped', code: 'not-written' });
    await expect(applyImport(pages.fixture.input, context)).resolves.toMatchObject({ kind: 'written' });
    await expect(verifyImport(pages.fixture.input, context)).resolves.toMatchObject({ kind: 'verified' });
    await compareImportRunResult(pages.fixture, pages.baseline);
  });

  it('finishes a later version whose pointer had moved', async () => {
    await kill({ port: 'history', method: 'movePointer', when: 'after' });
    await recover();
    const context = composeTestContext();
    await expect(applyImport(pages.fixture.input, context)).resolves.toMatchObject({ kind: 'written' });
    await compareImportRunResult(pages.fixture, pages.baseline);
  });

  it('is written once the last record landed, though its process never heard of it', async () => {
    await kill({ port: 'runs', method: 'finish', when: 'after' });
    expect(await raw('importRuns').findOne({})).toMatchObject({ state: 'written', claim: null });
    await recover();
    await expect(verifyImport(pages.fixture.input, composeTestContext())).resolves.toMatchObject({ kind: 'verified' });
  });
});
