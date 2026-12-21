import Debug from 'debug';

import type { ActivityReference, ActivityRepository } from 'src/repository/activity-repository';
import type { CommentRepository, CommentWriteReference, PageCommentRow } from 'src/repository/comment-repository';
import type { PageRepository } from 'src/repository/page-repository';
import type { AuthorizePageComment, AuthorizePageCommentDelete } from 'src/service/page-comment-authorizer';

const debug = Debug('crowi:service:page-comment-write');

export type AddPageCommentInput = Readonly<{ pageId: string; revisionId: string; actorId: string; comment: string; commentPosition: number }>;
export type AddPageCommentResult = Readonly<{ kind: 'hidden' }> | Readonly<{ kind: 'ok'; row: PageCommentRow; newlyWatching: boolean }>;
export type AddPageComment = (input: AddPageCommentInput) => Promise<AddPageCommentResult>;

/** What a saved Comment starts. Every member returns at once; none of the work is awaited. */
export type CommentPostEffects = Readonly<{
  startCommentCount: (reference: CommentWriteReference) => void;
  /** Runs `job` as a tracked side effect, skipped once the database is no longer connected; a failure is logged there. */
  trackCommentActivity: (job: () => Promise<void>) => void;
  startWatcherFanOut: (activity: ActivityReference) => void;
  emitCommentAdded: (reference: CommentWriteReference) => void;
}>;

/**
 * Starts, in this order, the count recalculation, the COMMENT Activity (and, only once it is saved, its notification
 * fan-out) and, for a Comment saved for the first time, the `add` event.
 */
export const startCommentPostEffects = (
  reference: CommentWriteReference,
  wasNew: boolean,
  effects: CommentPostEffects,
  saveActivity: () => Promise<ActivityReference>,
): void => {
  effects.startCommentCount(reference);
  effects.trackCommentActivity(async () => {
    const activity = await saveActivity();
    effects.startWatcherFanOut(activity);
  });
  if (wasNew) effects.emitCommentAdded(reference);
};

export type AddPageCommentDependencies = Readonly<{
  authorizer: AuthorizePageComment;
  pages: Pick<PageRepository, 'readCommentPostSnapshot'>;
  comments: Pick<CommentRepository, 'insertForPost' | 'discardPost' | 'populatePostCreator' | 'readPostRow'>;
  activities: Pick<ActivityRepository, 'savePageComment'>;
  effects: CommentPostEffects;
  autoWatch: (pageId: string, actorId: string) => Promise<{ newlyWatching: boolean }>;
}>;

/**
 * Posts a comment in a fixed order: authorize once, insert the row, compare the Page's status and path with what was
 * authorized (taking back only this row when they differ), start the effects, populate the creator, auto-watch the
 * page, and read the row back. The effects are not awaited.
 */
export const createPageCommentWriteService =
  (deps: AddPageCommentDependencies): AddPageComment =>
  async ({ pageId, revisionId, actorId, comment, commentPosition }) => {
    const authorized = await deps.authorizer({ pageId, revisionId, actorId });
    if (authorized.kind === 'hidden') return { kind: 'hidden' };

    const reference = await deps.comments.insertForPost({ pageId: authorized.pageId, revisionId: authorized.revisionId, actorId, comment, commentPosition });

    // The Page may have been trashed, renamed or deleted between the authorization and the insert.
    const current = await deps.pages.readCommentPostSnapshot(authorized.pageId);
    if (current === null || (current.status ?? null) !== (authorized.snapshot.status ?? null) || current.path !== authorized.snapshot.path) {
      await deps.comments.discardPost(reference);
      return { kind: 'hidden' };
    }

    startCommentPostEffects(reference, true, deps.effects, () => deps.activities.savePageComment(authorized.pageId, actorId, reference.id));
    await deps.comments.populatePostCreator(reference);

    // Done before answering so `newlyWatching` is exact. A failure with a message must not fail the comment; anything
    // else (a rejection with no message to read) propagates.
    let newlyWatching = false;
    try {
      newlyWatching = (await deps.autoWatch(authorized.pageId, actorId)).newlyWatching;
    } catch (watchErr) {
      debug('Error auto-watching page on comment:', (watchErr as Error).message);
    }

    return { kind: 'ok', row: deps.comments.readPostRow(reference), newlyWatching };
  };

export type DeletePageCommentInput = Readonly<{ pageId: string; commentId: string; actorId: string }>;
export type DeletePageCommentResult = Readonly<{ kind: 'ok' | 'hidden' | 'forbidden' }>;
export type DeletePageComment = (input: DeletePageCommentInput) => Promise<DeletePageCommentResult>;

/** What a removed Comment starts. Every member returns at once; none of the work is awaited. */
export type CommentDeleteEffects = Readonly<{
  startCommentCount: CommentPostEffects['startCommentCount'];
  /** Runs `job` as a tracked side effect; a failure is logged there, never thrown. */
  trackCommentActivityRemoval: (job: () => Promise<void>) => void;
  /** Announces the removal of an Activity, so the notifications that name it are updated. */
  emitRemovedActivity: (activity: ActivityReference) => void;
  /** Emits the `remove` event of the Comment, for the listeners other than the effects started here. */
  emitCommentRemoved: (reference: CommentWriteReference) => void;
}>;

/**
 * Starts, in this order, the removal of the Comment's Activities (found, each announced, then deleted exactly as found),
 * the count recalculation and, for `emitRemove`, the `remove` event. The one job is not awaited.
 */
export const startCommentDeleteEffects = (
  reference: CommentWriteReference,
  effects: CommentDeleteEffects,
  findActivities: () => Promise<readonly ActivityReference[]>,
  deleteActivities: (found: readonly ActivityReference[]) => Promise<void>,
  emitRemove: boolean,
): void => {
  effects.trackCommentActivityRemoval(async () => {
    const found = await findActivities();
    if (found.length === 0) return;
    for (const activity of found) effects.emitRemovedActivity(activity);
    await deleteActivities(found);
  });
  effects.startCommentCount(reference);
  if (emitRemove) effects.emitCommentRemoved(reference);
};

export type DeletePageCommentDependencies = Readonly<{
  authorizer: AuthorizePageCommentDelete;
  comments: Pick<CommentRepository, 'findForDelete' | 'removeForDelete'>;
  activities: Pick<ActivityRepository, 'findPageCommentActivities' | 'deletePageCommentActivities'>;
  effects: CommentDeleteEffects;
}>;

/**
 * Removes a comment in a fixed order: read the Page, find the Comment on it, decide the removal on the same Page
 * snapshot (`comment` for the author, `manage` for anyone else), delete the row and start the effects. The effects are
 * not awaited, and none starts unless the delete succeeded.
 */
export const createPageCommentDeleteService =
  (deps: DeletePageCommentDependencies): DeletePageComment =>
  async ({ pageId, commentId, actorId }) => {
    const scope = await deps.authorizer.read({ pageId, actorId });
    if (scope.kind === 'hidden') return { kind: 'hidden' };

    const candidate = await deps.comments.findForDelete(scope.pageId, commentId);
    if (candidate === null) return { kind: 'hidden' };

    const decision = await deps.authorizer.authorizeRemoval(scope, candidate.creatorId !== null && candidate.creatorId === actorId ? 'comment' : 'manage');
    if (decision !== 'allow') return { kind: decision };

    // The row may have been removed since it was found; the removal still answers ok and starts nothing.
    const removed = await deps.comments.removeForDelete(candidate.id);
    if (removed !== null) {
      startCommentDeleteEffects(
        removed.reference,
        deps.effects,
        () => deps.activities.findPageCommentActivities(removed.subject),
        (found) => deps.activities.deletePageCommentActivities(found),
        true,
      );
    }
    return { kind: 'ok' };
  };
