import Debug from 'debug';

import type Crowi from 'src/crowi';
import type { CommentPostEffects } from 'src/service/page-comment-write';

import type { MongooseActivityStorage } from './activity-repository';
import type { MongooseCommentStorage } from './comment-repository';

const debug = Debug('crowi:repository:comment-effects');

/**
 * The effects of a saved Comment, on the Documents the repositories saved: the count recalculation, the COMMENT Activity
 * job with its fan-out, and the `add` event. Each only starts its work; none of it is awaited.
 */
export const createMongooseCommentEffects = (
  crowi: Crowi,
  commentStorage: MongooseCommentStorage,
  activityStorage: MongooseActivityStorage,
): CommentPostEffects => {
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
    emitCommentAdded: (reference) => {
      crowi.event('Comment').emit('add', commentStorage.get(reference));
    },
  };
};
