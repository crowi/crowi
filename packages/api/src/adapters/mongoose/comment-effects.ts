import Debug from 'debug';

import type Crowi from 'src/crowi';
import type { CommentDeleteEffects, CommentPostEffects } from 'src/service/page-comment-write';

import type { MongooseActivityStorage } from 'src/repository/mongoose/activity-repository';
import type { MongooseCommentStorage } from 'src/repository/mongoose/comment-repository';

const debug = Debug('crowi:repository:comment-effects');

/**
 * The effects of a saved or removed Comment, on the Documents the repositories saved or found: the count recalculation,
 * the COMMENT Activity job with its fan-out, the `add` event, the removal of the Activities, and the `remove` event. Each
 * only starts its work; none of it is awaited.
 */
export const createMongooseCommentEffects = (
  crowi: Crowi,
  commentStorage: MongooseCommentStorage,
  activityStorage: MongooseActivityStorage,
): CommentPostEffects & CommentDeleteEffects => {
  const Comment = crowi.model('Comment');
  const Activity = crowi.model('Activity');
  return {
    startCommentCount: (reference) => Comment.startCommentCountRecalculation(commentStorage.get(reference).page),
    trackCommentActivity: (job) => {
      crowi.trackSideEffect(
        Promise.resolve()
          .then(() => {
            if (!crowi.isMongoConnected()) return;
            return job();
          })
          .catch((err) => {
            debug('Failed to create comment Activity', err);
          }),
      );
    },
    startWatcherFanOut: (activity) => Activity.startWatcherFanOut(activityStorage.get(activity)),
    trackCommentActivityRemoval: (job) => {
      crowi.trackSideEffect(
        Promise.resolve()
          .then(job)
          .catch((err) => {
            debug('Failed to remove comment Activities', err);
          }),
      );
    },
    emitRemovedActivity: (activity) => {
      crowi.event('Activity').emit('remove', activityStorage.get(activity));
    },
    emitCommentRemoved: (reference) => {
      const document = commentStorage.get(reference);
      // The listeners that start the removal effects stand down for this emit only; the flag is never stored.
      document.$locals.skipServiceCommentRemoveEffects = true;
      try {
        crowi.event('Comment').emit('remove', document);
      } finally {
        delete document.$locals.skipServiceCommentRemoveEffects;
      }
    },
    emitCommentAdded: (reference) => {
      crowi.event('Comment').emit('add', commentStorage.get(reference));
    },
  };
};
