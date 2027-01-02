import * as renameCommand from 'src/service/page-history/commands/rename';
import * as deletion from 'src/service/page-history/deletion';
import * as transition from 'src/service/page-history/transition';
import { type Crash, both, childRecord, row, useBatchMoveExecution } from 'src/test/batch-move-execution-fixtures';
import * as hierarchy from './hierarchy-operations';

/** A batch that stops while it moves the Pages, before or after each write, finishes on a resend. */
describe('batch move execution stopped while it moves the Pages', () => {
  const { expectFinishesAfter } = useBatchMoveExecution();

  const crashes: Crash[] = [
    ...both('a stub removal', hierarchy, 'removeSealedStub'),
    // `before` the record of the second is the stop where the stub is gone and its child does not say so.
    ...both('the physical stub removal', deletion, 'deletePageWithMode'),
    ...childRecord('the stub removal record', 'deleted'),
    ...row('the stub row', (input) => input.role === 'stub'),
    ...both('the first path write', transition, 'enterJointTransition'),
    ...both('a later path write', transition, 'enterJointTransition', 2),
    ...both('the move effects', renameCommand, 'runJointRenameEffects'),
    ...both('the redirect stub', renameCommand, 'createJointRedirectStub'),
    ...row('the first moved row', (input) => input.status === 'moved'),
    ...row('a later moved row', (input) => input.status === 'moved', 2),
    ...childRecord('the redirect decision', 'stubCreated'),
    ...childRecord('a later redirect decision', 'stubCreated', 2),
  ];

  it.each(crashes)('finishes to the same state after a stop at $label (AC-17 / AC-18 / AC-20)', async (point) => {
    await expectFinishesAfter(point);
  });
});
