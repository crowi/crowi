import * as historyOperation from 'src/service/page-history/operation';
import { type Crash, both, useBatchMoveExecution } from 'src/test/batch-move-execution-fixtures';
import * as operations from './authorization-operations';
import * as hierarchy from './hierarchy-operations';
import * as pageTransition from './page-transition';

/** A batch that stops while it seals and records its progress, before or after each write, finishes on a resend. */
describe('batch move execution stopped while it seals and records its progress', () => {
  const { expectFinishesAfter } = useBatchMoveExecution();

  const crashes: Crash[] = [
    ...both('the seal of a member', pageTransition, 'setPageAccessTransition', 1),
    ...both('the history root and member records', historyOperation, 'createJointChildOperation', 2),
    ...both('the sealing of a source', historyOperation, 'sealJointChildSource', 1),
    ...both('the marking of a redirect stub', hierarchy, 'markRedirectStub'),
    ...[0, 1, 2, 3, 4, 5, 6].flatMap((call) => both(`progress write ${call}`, operations, 'advanceOperationProgress', call)),
  ];

  it.each(crashes)('finishes to the same state after a stop at $label (AC-17 / AC-18 / AC-20)', async (point) => {
    await expectFinishesAfter(point);
  });
});
