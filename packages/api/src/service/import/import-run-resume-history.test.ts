/** A run stopped around any write of a later version is finished by the same plan. */
import * as materialize from 'src/service/page-history/materialize';
import { registerPagesCase, stepIndexOf, stopAndResume } from 'src/test/import-run-faults';
import { raw } from 'src/test/import-run-fixture';

const pages = registerPagesCase();

describe('the step boundaries of a later version (AC-12)', () => {
  it.each(['before-step', 'after-step', 'recorded'] as const)('finishes a run stopped %s revision.append', async (at) => {
    await stopAndResume(pages.fixture, { at, index: stepIndexOf(pages.fixture.plan, 'revision.append') }, pages.baseline);
  });
});

describe('the writes inside a later version step (AC-12)', () => {
  it.each(
    ['stage', 'movePointer', 'publishStage', 'allocateSequence'].flatMap((method) => (['before', 'after'] as const).map((when) => [method, when] as const)),
  )('finishes a later version stopped around %s (%s)', async (method, when) => {
    await stopAndResume(pages.fixture, { at: 'port', port: 'history', method, when }, pages.baseline);
  });

  /** The outbox is normally settled inside the allocation, so only a failure there leaves it to `settleOutbox`. */
  it.each(['before', 'after'] as const)('finishes a later version stopped around settleOutbox (%s)', async (when) => {
    const original = materialize.materializePendingEntry;
    let failed = false;
    jest.spyOn(materialize, 'materializePendingEntry').mockImplementation(async (crowi, pageId) => {
      const page = await raw('pages').findOne({ _id: pageId });
      if (!failed && page?.pendingHistoryEntry?.sequence === 2) {
        failed = true;
        throw new Error('injected failure of the outbox');
      }
      return original(crowi, pageId);
    });
    await stopAndResume(pages.fixture, { at: 'port', port: 'history', method: 'settleOutbox', when }, pages.baseline);
  });
});
