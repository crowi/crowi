import Debug from 'debug';

import type { ActivityReference, ActivityRepository } from 'src/repository/activity-repository';
import type { LikeRepository } from 'src/repository/like-repository';
import type { PageMutationRow, PageRepository } from 'src/repository/page-repository';
import type { SeenRepository } from 'src/repository/seen-repository';
import { readPageRelationCounts, type PageListRelationCounts } from 'src/service/page-list-relations';
import { authorizeRelatedPageScope, type PageMutationReadScope, type PageReadAuthorizer } from 'src/service/page-read-authorizer';

const debug = Debug('crowi:service:page-like');

export type PageLikeInput = Readonly<{ pageId: string; actorId: string; liked: boolean }>;
export type PageLikeResult = Readonly<{ kind: 'hidden' }> | Readonly<{ kind: 'ok'; row: PageMutationRow; relations: PageListRelationCounts }>;
export type SetPageLike = (input: PageLikeInput) => Promise<PageLikeResult>;

/** Starts the notifications of a saved LIKE Activity and returns at once; the work is not awaited. */
export type StartLikeNotifications = (activity: ActivityReference) => void;
/** Announces that a LIKE Activity is about to be deleted, so the notifications that name it are updated. Returns at once. */
export type EmitRemovedLikeActivity = (activity: ActivityReference) => void;

export type PageLikeDependencies = Readonly<{
  authorizer: PageReadAuthorizer<PageMutationReadScope>;
  pages: Pick<PageRepository, 'existsForRelationWrite' | 'readMutationResponse'>;
  likes: Pick<LikeRepository, 'add' | 'remove' | 'existsByPageAndUser' | 'countByPageIds' | 'findLikedPageIds'>;
  seen: Pick<SeenRepository, 'countByPageIds'>;
  activities: Pick<ActivityRepository, 'savePageLike' | 'findPageLikes' | 'deletePageLikes'>;
  startLikeNotifications: StartLikeNotifications;
  emitRemovedLikeActivity: EmitRemovedLikeActivity;
}>;

/**
 * Likes or unlikes a Page the actor may read, in a fixed order: authorize once, write the like row, confirm the Page
 * still exists (compensating a like the delete raced), then, only for a like this call really added and that is still
 * there, save its Activity and start the notifications; for an unlike that really removed a row, announce and delete the
 * actor's LIKE Activities of the page. The response is read back, never inferred from the write.
 */
export const createPageLikeService =
  (deps: PageLikeDependencies): SetPageLike =>
  async ({ pageId, actorId, liked }) => {
    const scope = await authorizeRelatedPageScope(deps.authorizer, { pageId, actorId });
    if (scope.kind === 'hidden') return { kind: 'hidden' };
    const page = scope.pageId;

    const added = liked ? await deps.likes.add(page, actorId) : null;
    const removed = liked ? null : await deps.likes.remove(page, actorId);

    // A hard delete can race the write above, whether or not the row was new: take back a row this call may have left.
    if (!(await deps.pages.existsForRelationWrite(page))) {
      if (added?.rowPresent) await deps.likes.remove(page, actorId);
      throw new Error(liked ? 'Page not found (deleted during like)' : 'Page not found (deleted during unlike)');
    }

    if (added?.inserted) {
      // Narrows the like/unlike interleaving window: an unlike that raced ahead leaves nothing to notify about.
      if (await deps.likes.existsByPageAndUser(page, actorId)) {
        try {
          const activity = await deps.activities.savePageLike(page, actorId);
          deps.startLikeNotifications(activity);
        } catch (err) {
          debug('Activity create (like) failed:', (err as Error).message);
        }
      }
    } else if (removed?.removed) {
      try {
        const found = await deps.activities.findPageLikes(page, actorId);
        if (found.length > 0) {
          for (const activity of found) deps.emitRemovedLikeActivity(activity);
          await deps.activities.deletePageLikes(page, actorId, found);
        }
      } catch (err) {
        debug('Activity remove (unlike) failed:', (err as Error).message);
      }
    }

    // Neither read uses the other's result, so both start now, after every write and side effect above has finished.
    const [row, relationsOf] = await Promise.all([
      deps.pages.readMutationResponse(scope),
      readPageRelationCounts({ likes: deps.likes, seen: deps.seen }, [page], actorId),
    ]);
    return { kind: 'ok', row, relations: relationsOf(page) };
  };
