import type Crowi from 'src/crowi';
import type { MongooseActivityStorage } from 'src/repository/mongoose/activity-repository';
import type { EmitRemovedLikeActivity, StartLikeNotifications } from 'src/service/page-like';

/**
 * The two Activity side effects of a like, on the Document the repository saved or found: starting the watcher
 * notifications, and announcing a deletion so the notifications that name the Activity are updated. Neither waits for
 * the work, which the Activity model tracks as a side effect.
 */
export const createPageLikeEffects = (
  crowi: Crowi,
  activityStorage: MongooseActivityStorage,
): Readonly<{ startLikeNotifications: StartLikeNotifications; emitRemovedLikeActivity: EmitRemovedLikeActivity }> => {
  const Activity = crowi.model('Activity');
  return {
    startLikeNotifications: (activity) => Activity.startWatcherFanOut(activityStorage.get(activity)),
    emitRemovedLikeActivity: (activity) => {
      crowi.event('Activity').emit('remove', activityStorage.get(activity));
    },
  };
};
