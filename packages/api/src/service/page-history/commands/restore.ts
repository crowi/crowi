import { Types } from 'mongoose';

import Crowi from 'src/crowi';
import { type PageDocument, STATUS_PUBLISHED } from 'src/models/page';
import type { PageHistoryEventSource } from 'src/models/page-history-event';
import type { PageHistoryOperationDocument } from 'src/models/page-history-operation';

import type { JointPageWriteContext } from 'src/models/page-write-site';
import type { UserDocument } from 'src/models/user';

import { type StrandedTransitionAction, hasOperationCompletionEvidence } from '../operation';
import { type PageTransitionOutcome, runPageTransition } from '../transition';
import { resetJointLineage } from './trash';

/**
 * RFC-0021 Phase 2c-2a — restore from the trash as a history-producing command.
 *
 * Not the mirror image of trash. Trash leaves a stub behind as it goes; restore
 * has to REMOVE the stub sitting on the path it wants back, and that removal is
 * destructive and happens before the move. It therefore lives in the handler's
 * first-delivery validation rather than in a hook here — see the spec's DC-2.
 * By the time this command runs, the destination is already clear.
 */

export interface RestorePageCommandInput {
  page: PageDocument;
  /** From the operation record, not from the page: a resumed run sees a page that has already moved. */
  fromPath: string;
  toPath: string;
  fromStatus: string | null;
  fromStatusPresent: boolean;
  operationId: string;
  actor: Types.ObjectId | null;
  source: PageHistoryEventSource;
}

export type RestorePageCommandOutcome = PageTransitionOutcome;

export async function restorePageCommand(crowi: Crowi, input: RestorePageCommandInput): Promise<RestorePageCommandOutcome> {
  const Page = crowi.model('Page');
  const { fromPath, toPath, fromStatus, fromStatusPresent } = input;

  // The epoch the entering write left the Page at: the commit's cleanup is bounded by it and never reads it again.
  let enteredEpoch: number | null = null;
  const outcome = await runPageTransition(crowi, {
    pageId: input.page._id,
    operationId: input.operationId,
    kind: 'restore',
    fromPath,
    toPath,
    fromStatus,
    fromStatusPresent,
    toStatus: STATUS_PUBLISHED,
    actor: input.actor,
    source: input.source,
    buildEvent: () => ({ kind: 'page_restored' as const, payload: { fromPath, toPath } }),
    // Nothing to settle on the vacated `/trash/` path — the legacy restore asks for no redirect stub there.
    afterEnter: async (entered) => {
      enteredEpoch = entered.enteredEpoch;
    },
  });

  if (outcome.status === 'committed' && enteredEpoch !== null) {
    // Storage reclamation only: the entering write already dropped the checkpoint and advanced the epoch, which is
    // what makes the pre-restore lineage unreplayable. Bounded to the epochs it superseded, so a checkpoint or an
    // append of the new epoch that landed meanwhile is never touched. A failure leaves the rows to the TTL and never
    // reports the restore as failed.
    try {
      await Page.purgeCollabLineage(input.page._id, { previousEpoch: enteredEpoch - 1 });
    } catch {
      // Storage only; the TTL sweeps what is left.
    }
  }

  return outcome;
}

/** Finish a restore whose transition is still held by its operation, for the repair sweep. */
export async function resumeRestoreCommand(crowi: Crowi, operation: PageHistoryOperationDocument): Promise<StrandedTransitionAction> {
  const Page = crowi.model('Page');
  const page = (await Page.findById(operation.page).exec()) as PageDocument | null;
  if (page == null || operation.fromPath == null || operation.toPath == null) return 'blocked';

  const outcome = await restorePageCommand(crowi, {
    page,
    fromPath: operation.fromPath,
    toPath: operation.toPath,
    fromStatus: operation.fromStatus ?? null,
    fromStatusPresent: operation.fromStatusPresent === true,
    operationId: operation.operationId,
    actor: operation.actor,
    source: operation.source ?? 'system',
  });
  if (outcome.status !== 'committed' && outcome.status !== 'already-settled') return 'blocked';
  return (await hasOperationCompletionEvidence(crowi, operation)) ? 'resumed' : 'blocked';
}

/**
 * RFC-0026 L-2: the stub a restore replaces is removed alone. The stub at the original path is the one this Page's
 * own trash left (it redirects to the trash path); removing it must not also remove the other redirects that point at
 * the original path — a Page returning to that path is exactly what they lead to. So the removal is the single-row
 * removal, never the hard delete that walks the inbound chain.
 */
export async function removeRestoreOccupantStub(crowi: Crowi, occupant: PageDocument, user: UserDocument): Promise<void> {
  await crowi.model('Page').removePage(occupant, {
    invalidation: { mode: 'skip', reason: 'revert-deleted' },
    deletion: { mode: 'redirect_stub_cleanup', actor: user._id },
  });
}

/**
 * RFC-0026 L-1: what a restore does to the Page once a joint path operation moved it back under its own marker: the
 * lifecycle-owner Y.Doc reset with the epoch's base + 1, then the display-only revision path.
 */
export async function runJointRestoreEffects(
  crowi: Crowi,
  input: { context: JointPageWriteContext; fromPath: string; toPath: string; lineageAlreadyReset: boolean },
): Promise<'done' | 'conflict'> {
  if (!input.lineageAlreadyReset && !(await resetJointLineage(crowi, input.context))) return 'conflict';
  await crowi.model('Revision').updateRevisionListByPath(input.fromPath, { path: input.toPath });
  return 'done';
}
