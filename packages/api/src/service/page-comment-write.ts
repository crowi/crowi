import Debug from 'debug';

import type { ActivityReference, ActivityRepository } from 'src/repository/activity-repository';
import type { CommentRepository, CommentWriteReference, PageCommentRow } from 'src/repository/comment-repository';
import type { PageRepository } from 'src/repository/page-repository';
import type { AuthorizePageComment } from 'src/service/page-comment-authorizer';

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
