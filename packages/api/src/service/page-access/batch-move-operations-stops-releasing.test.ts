import * as gateModel from 'src/models/pointer-operation-gate';
import * as historyOperation from 'src/service/page-history/operation';
import * as transition from 'src/service/page-history/transition';
import { type Crash, both, childRecord, row, useBatchMoveExecution } from 'src/test/batch-move-execution-fixtures';
import * as searchIndex from 'src/util/page-search-index';

/** A batch that stops while it releases the Pages, before or after each write, finishes on a resend. */
describe('batch move execution stopped while it releases the Pages', () => {
  const { expectFinishesAfter } = useBatchMoveExecution();

  const crashes: Crash[] = [
    ...row('a released row', (input) => input.status === 'released'),
    ...row('a later released row', (input) => input.status === 'released', 2),
    ...both('a marker release', transition, 'exitJointTransition'),
    ...both('a later marker release', transition, 'exitJointTransition', 2),
    ...childRecord('a release record', 'released'),
    ...childRecord('a later release record', 'released', 3),
    ...childRecord('the removed stub cleanup record', 'cleanupDone'),
    ...childRecord('the removed stub search record', 'strictDone'),
    ...both('the gate release', gateModel, 'releasePointerOperationGate'),
    ...both('the strict reindex', searchIndex, 'indexPageInSearchByIdStrict', 1),
    ...both('the children completion', historyOperation, 'completeJointChildOperations'),
  ];

  it.each(crashes)('finishes to the same state after a stop at $label (AC-17 / AC-18 / AC-20)', async (point) => {
    await expectFinishesAfter(point);
  });
});
