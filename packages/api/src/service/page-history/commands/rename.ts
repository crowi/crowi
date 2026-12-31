import { Types } from 'mongoose';

import Crowi from 'src/crowi';
import type { PageDocument } from 'src/models/page';
import type { PageHistoryEventSource } from 'src/models/page-history-event';
import type { PageHistoryOperationDocument } from 'src/models/page-history-operation';

import { allocateContentSequence, readHistoryTrackingState } from '../content-sequence';
import { hasOperationCompletionEvidence, type StrandedTransitionAction } from '../operation';
import { type PageTransitionOutcome, runPageTransition } from '../transition';
import type { UserDocument } from 'src/models/user';
import { systemPageCreation } from 'src/service/page-authorization-write';
import { indexPageInSearchById } from 'src/util/page-search-index';

/**
 * RFC-0021 Phase 2c-2a — rename as a history-producing command.
 *
 * Everything about *how* the move is made safe lives in the shared runner; this
 * module only supplies the three rename-specific pieces: what to do once the
 * page is claimed, what to do with the path it left, and what the event says.
 *
 * Deliberately NOT the replacement for `Page.rename`. Soft delete, restore,
 * and user-page activation keep using it directly; subtree rename delegates
 * each sealed member to this command. User activation in particular must not go through a transition: it
 * creates the canonical user page only after the rename resolves, so a stalled
 * transition there would leave `/user/<name>` missing entirely.
 */

export interface RenamePageCommandInput {
  page: PageDocument;
  /**
   * Where the page started. Passed in rather than read off `page.path`: a
   * resumed execution runs against a page that has ALREADY moved, so deriving
   * it there would describe a second move out of the destination. It comes from
   * the operation record, which is why the record stores it.
   */
  fromPath: string;
  toPath: string;
  fromStatus: string | null;
  fromStatusPresent: boolean;
  operationId: string;
  /** Which operation the event is filed under; defaults to `operationId`. See `PageTransitionInput`. */
  eventOperationId?: string;
  /** Set by subtree rename so the event says the move was part of one. */
  subtree?: boolean;
  actor: Types.ObjectId | null;
  user: unknown;
  source: PageHistoryEventSource;
  createRedirectPage: boolean;
}

export type RenamePageCommandOutcome = PageTransitionOutcome & { redirectCreated?: boolean };

/** The fields the promotion step's own fresh read needs — never `input.page` (see the call site's doc comment). */
interface UntrackedPromotionSnapshot {
  path?: string | null;
  revision?: Types.ObjectId | null;
  historyTracking?: { state?: 'untracked' | 'migrating' | 'ready' | null } | null;
}

/**
 * Create the redirect stub the old path may need.
 *
 * A stub that cannot be created does not fail the rename: the page has already
 * moved, and refusing at this point would mean reporting failure for a move
 * that is durably done. The event records what actually happened instead.
 */
async function createRedirectStub(crowi: Crowi, fromPath: string, toPath: string, user: unknown): Promise<boolean> {
  const Page = crowi.model('Page');
  try {
    // The old path can have been taken by an unrelated page in the meantime —
    // overwriting it would destroy that page, so leaving the stub uncreated is
    // the only safe answer.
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

/**
 * RFC-0021 rename-promotion step, shared by the history rename and the joint path move (RFC-0026 J-5): an untracked
 * Page whose current Revision is its own is promoted to tracked history in place before it moves, so its move gets a
 * `page_renamed` event like any other. A missing or foreign Revision leaves it untracked. `proceed` means the move may
 * go on (promoted, or nothing to promote); `contended` means the promotion has not finished and the same request
 * should be sent again.
 *
 * Never `input.page` from here on: the first delivery of a single-page rename hands the command a
 * `Page.populatePageData`-processed page, whose `revision` is a populated `Revision` Document rather than the raw
 * pointer the allocator's CAS filter compares against. A dedicated primary read sidesteps that, and its `path` check
 * stands in for "is this a first entry, not a resume".
 */
export async function promoteUntrackedSource(
  crowi: Crowi,
  input: { pageId: Types.ObjectId; fromPath: string },
): Promise<'proceed' | 'contended' | 'page-missing'> {
  const Page = crowi.model('Page');
  const Revision = crowi.model('Revision');
  try {
    const fresh = (await Page.findById(input.pageId)
      .select('path revision historyTracking')
      .read('primary')
      .lean()
      .exec()) as UntrackedPromotionSnapshot | null;
    if (fresh == null) return 'page-missing';
    const freshRevision = fresh.revision;
    const isFirstEntry = fresh.path === input.fromPath;
    const stillUntracked = readHistoryTrackingState(fresh) === 'untracked';
    if (!stillUntracked || !isFirstEntry || freshRevision == null) return 'proceed';
    // Ownership, not mere existence: an orphan or foreign Revision would otherwise be "promoted" by a CAS that never
    // checks ownership itself. `== null` because `Model.exists()` returns `{ _id }` or `null`, never `false`.
    const owned = await Revision.exists({ _id: freshRevision, page: input.pageId }).read('primary');
    if (owned == null) return 'proceed';
    const promotion = await allocateContentSequence(crowi, input.pageId, freshRevision, { promotionOnly: true });
    const proceeds = (promotion.allocated && promotion.materialized) || (!promotion.allocated && promotion.reason === 'not-eligible');
    return proceeds ? 'proceed' : 'contended';
  } catch {
    return 'contended';
  }
}

/**
 * RFC-0026 L-3: the redirect stub a joint path move leaves at the path it vacated. The existing rules decide whether
 * one is made and what it is (the acting user as creator, public, through the redirect-stub system creation); the
 * typed adapter inserts it with a fixed id and its pointer initialized in the same insert — the source's original
 * pointer and authorization path under model authority, no pointer and the vacated path under legacy authority. An
 * occupant that is not this stub is never overwritten: the move records that it left no stub. An unknown answer is
 * read back by the fixed id. Never re-enters the hierarchy creation protocol: a stub is not a creation.
 */
export async function createJointRedirectStub(
  crowi: Crowi,
  input: {
    stubId: Types.ObjectId;
    fromPath: string;
    toPath: string;
    user: unknown;
    authority: 'legacy' | 'model';
    sourcePointer: Types.ObjectId | null;
    sourceAuthorizationPath: string | null;
  },
): Promise<boolean> {
  const Page = crowi.model('Page');
  const occupant = (await Page.findOne({ path: input.fromPath }).read('primary').exec()) as PageDocument | null;
  if (occupant && (!occupant._id.equals(input.stubId) || occupant.revision)) return occupant._id.equals(input.stubId);
  const create = () =>
    Page.createPage(input.fromPath, `redirect ${input.toPath}`, input.user as UserDocument | null, {
      creation: systemPageCreation('redirect-stub'),
      redirectTo: input.toPath,
      allowNonExistentUserPage: true,
      contentType: 'markdown',
      redirectStub: {
        stubId: input.stubId,
        effectiveAccessPolicyId: input.authority === 'model' ? input.sourcePointer : null,
        authorizationPath: input.authority === 'model' ? (input.sourceAuthorizationPath ?? input.fromPath) : input.fromPath,
      },
    });
  try {
    await create();
    return true;
  } catch {
    const readBack = (await Page.findById(input.stubId).read('primary').exec()) as PageDocument | null;
    if (readBack === null || readBack.path !== input.fromPath || readBack.redirectTo !== input.toPath) return false;
    // One more try gives a stub a stopped call inserted its first Revision. A stub without one is still this move's
    // stub: failing here would leave the moved Page sealed with nothing that can resume it.
    if (!readBack.revision) await create().catch(() => undefined);
    return true;
  }
}

/**
 * RFC-0026: what a rename does to the Page once a joint path operation moved it under its own marker (the epoch moved
 * with the path in the same write): the reload prompt, and the display-only `revision.path` sync. Idempotent.
 */
export async function runJointRenameEffects(crowi: Crowi, input: VacatedRevisionPath): Promise<void> {
  crowi.model('Page').invalidateLiveCollabDoc(input.pageId, 'page-renamed');
  await syncVacatedRevisionPaths(crowi, [input]);
}

/** One moved Page's display path sync. */
export interface VacatedRevisionPath {
  pageId: Types.ObjectId;
  fromPath: string;
  toPath: string;
}

/**
 * The display-only `revision.path` of moved Pages, in one write. By Page too (an old Revision may name none): a resume,
 * or a drive that lost its lease, may run this after a redirect stub or another Page has arrived at `fromPath`, whose
 * Revisions keep the path they name.
 */
export async function syncVacatedRevisionPaths(crowi: Crowi, moves: readonly VacatedRevisionPath[]): Promise<void> {
  if (moves.length === 0) return;
  await crowi.model('Revision').bulkWrite(
    moves.map(({ pageId, fromPath, toPath }) => ({
      updateMany: { filter: { path: fromPath, page: { $in: [pageId, null] } }, update: { $set: { path: toPath } } },
    })),
    { ordered: false },
  );
}

export async function renamePageCommand(crowi: Crowi, input: RenamePageCommandInput): Promise<RenamePageCommandOutcome> {
  const Revision = crowi.model('Revision');
  const pageEvent = crowi.event('Page');

  const { fromPath, fromStatus, fromStatusPresent } = input;
  let redirectCreated = false;

  // Gated on the SNAPSHOT `input.page` carries (no DB read yet): `ready`/`migrating` never demote back to
  // `untracked`, so a stale-but-not-`untracked` snapshot is never a wrong direction to skip this on, and skipping it
  // is what keeps a `ready`-page rename at zero extra queries.
  if (readHistoryTrackingState(input.page) === 'untracked') {
    const promoted = await promoteUntrackedSource(crowi, { pageId: input.page._id, fromPath: input.fromPath });
    if (promoted === 'page-missing') return { status: 'page-missing' };
    if (promoted === 'contended') return { status: 'contended', redirectCreated: false };
  }

  const outcome = await runPageTransition(crowi, {
    pageId: input.page._id,
    operationId: input.operationId,
    eventOperationId: input.eventOperationId,
    kind: 'rename',
    fromPath,
    toPath: input.toPath,
    fromStatus,
    fromStatusPresent,
    // The page returns to the status it had; `renaming` is only ever worn
    // between the two CASes.
    toStatus: fromStatus,
    actor: input.actor,
    source: input.source,
    // `redirectCreated` reports what step 2 actually did, not what the request
    // asked for — the old path can be occupied, and the event must record the
    // outcome rather than the intention.
    buildEvent: () => ({
      kind: 'page_renamed' as const,
      payload: { fromPath, toPath: input.toPath, redirectCreated, subtree: input.subtree === true },
    }),
    afterEnter: async () => {
      // The entering write advanced the epoch: tell the live documents first, so a failing path sync below can never
      // suppress it. Runs on the first entry and on a resume of this same operation, never for a rename that did not
      // enter.
      crowi.model('Page').invalidateLiveCollabDoc(input.page._id, 'page-renamed');
      // Display-only sync of the denormalised `revision.path`. Idempotent, and
      // re-run on resume: history retrieval resolves the owning page through
      // the immutable `revision.page`, so a stale path here is cosmetic.
      await Revision.updateRevisionListByPath(fromPath, { path: input.toPath });
    },
    settleVacatedPath: async () => {
      redirectCreated = input.createRedirectPage ? await createRedirectStub(crowi, fromPath, input.toPath, input.user) : false;
    },
  });

  if (outcome.status === 'committed') {
    // Same condition as the legacy path: creating a redirect returns early
    // there and never emits. Dropping this for the no-redirect case would
    // leave search and backlinks pointing at the old path.
    if (!redirectCreated) {
      pageEvent.emit('update', outcome.page, input.user);
    } else {
      // A move keeps `updatedAt`, so the index has to learn the new path for keyword search to find the Page under it.
      crowi.trackSideEffect(indexPageInSearchById(crowi, String(input.page._id)));
    }
    return { ...outcome, redirectCreated };
  }

  return { ...outcome, redirectCreated };
}

/**
 * Finish a rename whose transition is still held by its operation, for the
 * operator's repair sweep. The command's input is rebuilt from the record, not
 * from the page — by then the page is already at the destination, so reading
 * intent off it would describe the move as already done.
 */
export async function resumeRenameCommand(crowi: Crowi, operation: PageHistoryOperationDocument): Promise<StrandedTransitionAction> {
  const Page = crowi.model('Page');
  const page = (await Page.findById(operation.page).exec()) as PageDocument | null;
  if (page == null || operation.fromPath == null || operation.toPath == null) return 'blocked';

  const outcome = await renamePageCommand(crowi, {
    page,
    fromPath: operation.fromPath,
    toPath: operation.toPath,
    fromStatus: operation.fromStatus ?? null,
    fromStatusPresent: operation.fromStatusPresent === true,
    operationId: operation.operationId,
    actor: operation.actor,
    user: operation.actor,
    source: operation.source ?? 'system',
    createRedirectPage: operation.createRedirect === true,
  });
  if (outcome.status !== 'committed' && outcome.status !== 'already-settled') return 'blocked';
  return (await hasOperationCompletionEvidence(crowi, operation)) ? 'resumed' : 'blocked';
}
