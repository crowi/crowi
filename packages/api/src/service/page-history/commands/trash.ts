import { Types } from 'mongoose';

import Crowi from 'src/crowi';
import { type PageDocument, STATUS_DELETED } from 'src/models/page';
import type { PageHistoryEventSource } from 'src/models/page-history-event';
import type { PageHistoryOperationDocument } from 'src/models/page-history-operation';

import { hasOperationCompletionEvidence, type StrandedTransitionAction } from '../operation';
import { type PageTransitionOutcome, runPageTransition } from '../transition';
import { syncVacatedRevisionPaths, type VacatedRevisionPath } from './rename';
import type { UserDocument } from 'src/models/user';
import type { JointPageWriteContext } from 'src/models/page-write-site';
import { systemPageCreation } from 'src/service/page-authorization-write';

/**
 * RFC-0021 Phase 2c-2a — soft delete (move to `/trash/`) as a
 * history-producing command.
 *
 * Only the soft path runs through here. Hard delete removes the page outright
 * and belongs to a later phase along with its deletion record; it keeps calling
 * the model directly and produces no history.
 */

export interface TrashPageCommandInput {
  page: PageDocument;
  /**
   * Where the page started, and where it is going.
   *
   * Passed in rather than read off `page.path`: a resumed execution runs
   * against a page that has ALREADY moved, so deriving the paths there would
   * describe a second move out of the destination. These come from the
   * operation record, which is why the record stores them.
   */
  fromPath: string;
  toPath: string;
  fromStatus: string | null;
  fromStatusPresent: boolean;
  operationId: string;
  actor: Types.ObjectId | null;
  user: unknown;
  source: PageHistoryEventSource;
}

export type TrashPageCommandOutcome = PageTransitionOutcome & { redirectCreated?: boolean };

/**
 * The stub the vacated path needs, so links and bookmarks to a trashed page
 * still resolve. Mirrors what the legacy delete asked `rename` for.
 */
async function createRedirectStub(crowi: Crowi, fromPath: string, toPath: string, user: unknown): Promise<boolean> {
  const Page = crowi.model('Page');
  try {
    const occupant = await Page.findOne({ path: fromPath }).exec();
    if (occupant != null) return false;
    await Page.createPage(fromPath, `redirect ${toPath}`, user as UserDocument | null, {
      creation: systemPageCreation('redirect-stub'),
      redirectTo: toPath,
      allowNonExistentUserPage: true,
      contentType: 'markdown',
    });
    return true;
  } catch {
    return false;
  }
}

export async function trashPageCommand(crowi: Crowi, input: TrashPageCommandInput): Promise<TrashPageCommandOutcome> {
  const Page = crowi.model('Page');
  const Revision = crowi.model('Revision');
  const Share = crowi.model('Share');

  const { fromPath, toPath, fromStatus, fromStatusPresent } = input;
  let redirectCreated = false;

  const outcome = await runPageTransition(crowi, {
    pageId: input.page._id,
    operationId: input.operationId,
    kind: 'trash',
    fromPath,
    toPath,
    fromStatus,
    fromStatusPresent,
    toStatus: STATUS_DELETED,
    actor: input.actor,
    source: input.source,
    buildEvent: () => ({ kind: 'page_trashed' as const, payload: { fromPath, toPath } }),
    afterEnter: async ({ enteredEpoch }) => {
      // The entering write already dropped the checkpoint and advanced the epoch. The reload prompt and the journal
      // cleanup go first, right after that write, so a later throw here can neither suppress the prompt nor keep the
      // deleted lineage's rows around; the cleanup is bounded to the epochs the entering write superseded, so an
      // append that already carries the new epoch is never removed.
      Page.invalidateLiveCollabDoc(input.page._id, 'page-deleted');
      await Page.purgeCollabLineage(input.page._id, { previousEpoch: enteredEpoch - 1 });

      await Share.deleteByPageId(input.page._id);
      await Revision.updateRevisionListByPath(fromPath, { path: toPath });
    },
    settleVacatedPath: async () => {
      redirectCreated = await createRedirectStub(crowi, fromPath, toPath, input.user);
    },
  });

  // Deliberately no `pageEvent('update')` here, and no second reload prompt for
  // the stub: the user-facing signal for this operation is the `page-deleted`
  // invalidation above. The legacy path suppressed its internal `/trash/`
  // rename's own prompt for exactly this reason.
  return { ...outcome, redirectCreated };
}

/**
 * Finish a trash whose transition is still held by its operation, for the
 * operator's repair sweep. Rebuilds the command from the record rather than
 * from the page, which by then is already mid-move.
 */
export async function resumeTrashCommand(crowi: Crowi, operation: PageHistoryOperationDocument): Promise<StrandedTransitionAction> {
  const Page = crowi.model('Page');
  const page = (await Page.findById(operation.page).exec()) as PageDocument | null;
  if (page == null || operation.fromPath == null || operation.toPath == null) return 'blocked';

  const outcome = await trashPageCommand(crowi, {
    page,
    fromPath: operation.fromPath,
    toPath: operation.toPath,
    fromStatus: operation.fromStatus ?? null,
    fromStatusPresent: operation.fromStatusPresent === true,
    operationId: operation.operationId,
    actor: operation.actor,
    user: operation.actor,
    source: operation.source ?? 'system',
  });
  if (outcome.status !== 'committed' && outcome.status !== 'already-settled') return 'blocked';
  return (await hasOperationCompletionEvidence(crowi, operation)) ? 'resumed' : 'blocked';
}

/**
 * RFC-0026 L-1: what a trash does to the Page once a joint path operation moved it under its own marker. The Y.Doc
 * reset and the epoch's base + 1 land in one lifecycle-owner compare-and-set (only the captured epoch's queued rows
 * are removed, so a new append survives); then the reload prompt, the share links and the display-only revision path.
 * `already` when the reset had landed before (a resume). `conflict` when the Page is not at the sealed base any more.
 */
export async function runJointTrashEffects(
  crowi: Crowi,
  input: Omit<VacatedRevisionPath, 'pageId'> & { context: JointPageWriteContext; lineageAlreadyReset: boolean },
): Promise<'done' | 'conflict'> {
  const Page = crowi.model('Page');
  if (!input.lineageAlreadyReset && !(await resetJointLineage(crowi, input.context))) return 'conflict';
  Page.invalidateLiveCollabDoc(input.context.pageId, 'page-deleted');
  await crowi.model('Share').deleteByPageId(input.context.pageId);
  await syncVacatedRevisionPaths(crowi, [{ pageId: input.context.pageId, fromPath: input.fromPath, toPath: input.toPath }]);
  return 'done';
}

/** The lifecycle-owner reset, accepting a replay whose epoch already moved to the sealed base + 1. */
export async function resetJointLineage(crowi: Crowi, context: JointPageWriteContext): Promise<boolean> {
  const Page = crowi.model('Page');
  if ((await Page.purgeCollabLineage(context.pageId, { context })) === 'written') return true;
  const base = context.source.collabLifecycleVersion.present ? (context.source.collabLifecycleVersion.value ?? 0) : 0;
  const row = await Page.collection.findOne({ _id: context.pageId }, { projection: { collabLifecycleVersion: 1 }, readPreference: 'primary' });
  return row !== null && row.collabLifecycleVersion === base + 1;
}
