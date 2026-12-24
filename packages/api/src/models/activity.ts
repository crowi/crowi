import Debug from 'debug';
import { Document, Model, model, Schema, Types } from 'mongoose';
import Crowi from 'src/crowi';
import type { CommentDocument } from 'src/models/comment';
import ActivityDefine from 'src/util/activity-define';
import { selectReadableRecipients } from 'src/util/notification-recipients';
import { createLogger } from 'src/util/logger';

export interface ActivityDocument extends Document {
  _id: Types.ObjectId;
  user: Types.ObjectId | any;
  targetModel: string;
  // Stored as `Schema.Types.Mixed` under `refPath: 'targetModel'`; for page
  // activities the value is the page's ObjectId (see `createByPageLike` etc.),
  // so the type must admit ObjectId as well as string for query filters.
  target: Types.ObjectId | string;
  action: string;
  event: Types.ObjectId;
  eventModel: string;
  createdAt: Date;

  getNotificationTargetUsers(): Promise<any[]>;
}

export interface ActivityModel extends Model<ActivityDocument> {
  createByParameters(parameters: any): Promise<ActivityDocument>;
  removeByParameters(parameters: any): any;
  createByPageComment(comment: any): Promise<ActivityDocument>;
  /** Saves a COMMENT like `createByPageComment`, but leaves starting the watcher fan-out to the caller (`startWatcherFanOut`). */
  createCommentForService(source: Pick<CommentDocument, '_id' | 'page' | 'creator'>): Promise<ActivityDocument>;
  removeByPageCommentDelete(comment: any): Promise<{ deletedCount: number }>;
  createByPageLike(page: any, user: any): Promise<ActivityDocument>;
  removeByPageUnlike(page: any, user: any): Promise<{ deletedCount: number }>;
  /** Saves a LIKE like `createByPageLike`, but leaves starting the watcher fan-out to the caller (`startWatcherFanOut`). */
  createLikeForService(pageId: Types.ObjectId, actorId: Types.ObjectId): Promise<ActivityDocument>;
  /** Starts the notification fan-out of a saved Activity; returns at once, the work is tracked as a side effect. */
  startWatcherFanOut(activity: ActivityDocument): void;
  createByPageUpdate(page: any, user: any): Promise<ActivityDocument>;
  createByPageMention(page: any, mentionedUser: any, author: any): Promise<ActivityDocument>;
  removeByPage(page: any): Promise<{ deletedCount: number }>;
  findByUser(user: any): Promise<ActivityDocument[]>;
  getActionUsersFromActivities(activities: ActivityDocument[]): any[];
}

/** The fields of a Comment the COMMENT Activity row is derived from; they are used as stored (a ref may be populated or missing). */
export type PageCommentActivitySource = Readonly<{ _id: Types.ObjectId; page?: unknown; creator?: unknown }>;

/** The COMMENT Activity row of a Comment: shared by its creation, its explicit save, its lookup and its removal. */
export const pageCommentParameters = (comment: PageCommentActivitySource) => ({
  // A stored ref may be populated or missing; the value is handed to the query as it is, which casts it.
  user: comment.creator as Types.ObjectId,
  targetModel: ActivityDefine.MODEL_PAGE,
  target: comment.page as Types.ObjectId,
  eventModel: ActivityDefine.MODEL_COMMENT,
  event: comment._id,
  action: ActivityDefine.ACTION_COMMENT,
});

export default (crowi: Crowi) => {
  const debug = Debug('crowi:models:activity');
  const activityEvent = crowi.event('Activity');

  // TODO: add revision id
  const activitySchema = new Schema<ActivityDocument, ActivityModel>({
    user: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      index: true,
      required: true,
    },
    targetModel: {
      type: String,
      required: true,
      enum: ActivityDefine.getSupportTargetModelNames(),
    },
    target: {
      type: Schema.Types.Mixed,
      refPath: 'targetModel',
      required: true,
    },
    action: {
      type: String,
      required: true,
      enum: ActivityDefine.getSupportActionNames(),
    },
    event: {
      type: Schema.Types.ObjectId,
      refPath: 'eventModel',
    },
    eventModel: {
      type: String,
      enum: ActivityDefine.getSupportEventModelNames(),
    },
    createdAt: {
      type: Date,
      default: Date.now,
    },
  });
  activitySchema.index({ target: 1, action: 1 });
  activitySchema.index({ user: 1, createdAt: -1 });

  /**
   * Saves an Activity without the post-save fan-out. The flag lives only on this Document instance, for this save, and
   * is never stored.
   */
  const saveForService = async (activity: ActivityDocument): Promise<ActivityDocument> => {
    activity.$locals.skipServiceWatcherFanOut = true;
    try {
      return await activity.save();
    } finally {
      delete activity.$locals.skipServiceWatcherFanOut;
    }
  };

  /**
   * @param {object} parameters
   * @return {Promise}
   */
  activitySchema.statics.createByParameters = function (parameters) {
    return Activity.create(parameters);
  };

  /**
   * @param {object} parameters
   */
  activitySchema.statics.removeByParameters = async function (parameters) {
    // Every matching row leaves the notifications that reference it, not only the first: rows that piled up while an
    // earlier delete did not match would otherwise stay referenced after the deleteMany below removes them.
    const activities = await Activity.find(parameters);
    for (const activity of activities) {
      activityEvent.emit('remove', activity);
    }

    // Delete exactly the rows announced above, so a row created in between keeps its notification.
    return Activity.deleteMany({ _id: { $in: activities.map((activity) => activity._id) } }).exec();
  };

  /**
   * @param {Comment} comment
   * @return {Promise}
   */
  activitySchema.statics.createByPageComment = function (comment) {
    return this.createByParameters(pageCommentParameters(comment));
  };

  /**
   * The service-owned comment: the same row `createByPageComment` saves, without the post-save fan-out. The service
   * starts the fan-out itself once the save has returned.
   */
  activitySchema.statics.createCommentForService = function (source) {
    return saveForService(new Activity(pageCommentParameters(source)));
  };

  /**
   * @param {Comment} comment
   * @return {Promise}
   */
  activitySchema.statics.removeByPageCommentDelete = function (comment) {
    return this.removeByParameters(pageCommentParameters(comment));
  };

  /**
   * @param {Page} page
   * @param {User} user
   * @return {Promise}
   */
  activitySchema.statics.createByPageLike = function (page, user) {
    const parameters = {
      user: user._id,
      targetModel: ActivityDefine.MODEL_PAGE,
      // `target` is a Mixed path: a document stored here is not cast to its id for the watcher lookup or the unlike query.
      target: page._id,
      action: ActivityDefine.ACTION_LIKE,
    };

    return this.createByParameters(parameters);
  };

  /**
   * @param {Page} page
   * @param {User} user
   * @return {Promise}
   */
  activitySchema.statics.removeByPageUnlike = function (page, user) {
    const parameters = {
      user: user._id,
      targetModel: ActivityDefine.MODEL_PAGE,
      target: page._id,
      action: ActivityDefine.ACTION_LIKE,
    };

    return this.removeByParameters(parameters);
  };

  /**
   * The service-owned like: the same row `createByPageLike` saves, without the post-save fan-out. The service starts the
   * fan-out itself once the save has returned. The flag lives only on this Document instance and is never stored.
   */
  activitySchema.statics.createLikeForService = async function (pageId, actorId) {
    return saveForService(
      new Activity({
        user: actorId,
        targetModel: ActivityDefine.MODEL_PAGE,
        target: pageId,
        action: ActivityDefine.ACTION_LIKE,
      }),
    );
  };

  /**
   * feature-page-update-notification: record a page body update (a new
   * revision was created). Fanned out to every page watcher by the
   * `Activity.post('save')` hook below — the same path COMMENT / LIKE
   * use — so the editor (excluded as `actionUser`) does not get notified
   * of their own save.
   *
   * @param {Page} page page document whose body was updated
   * @param {User} user user who authored the new revision
   * @return {Promise<ActivityDocument>}
   */
  activitySchema.statics.createByPageUpdate = function (page, user) {
    const parameters = {
      user: user._id,
      targetModel: ActivityDefine.MODEL_PAGE,
      target: page._id,
      action: ActivityDefine.ACTION_UPDATE,
    };

    return this.createByParameters(parameters);
  };

  /**
   * RFC-0002 Phase 8: record a `@username` mention on a page save.
   *
   * Unlike comment / like, MENTION is dispatched per mentioned-user from
   * `events/mention-dispatch.ts` — the `Activity.post('save')` watcher
   * fan-out path is intentionally skipped (see hook below) because a
   * mention has a single intended recipient.
   *
   * @param {Page} page page document being mentioned in
   * @param {User} mentionedUser user resolved from the `@username` token
   * @param {User} author user who authored the revision
   * @return {Promise<ActivityDocument>}
   */
  activitySchema.statics.createByPageMention = function (page, mentionedUser, author) {
    const parameters = {
      user: author._id,
      targetModel: ActivityDefine.MODEL_PAGE,
      target: page._id,
      action: ActivityDefine.ACTION_MENTION,
    };

    return this.createByParameters(parameters);
  };

  /**
   * @param {Page} page
   * @return {Promise}
   */
  activitySchema.statics.removeByPage = async function (page) {
    const activities = await Activity.find({ target: page }).select('_id target action');
    if (activities.length > 0) {
      try {
        await crowi.model('Notification').removeActivities(activities[0].target, activities);
      } catch (err) {
        debug(err);
      }
    }
    // Delete exactly the rows cleaned up above, so a row created in between keeps its notification.
    return Activity.deleteMany({ _id: { $in: activities.map((activity) => activity._id) } }).exec();
  };

  /**
   * @param {User} user
   * @return {Promise}
   */
  activitySchema.statics.findByUser = function (user) {
    return Activity.find({ user: user }).sort({ createdAt: -1 }).exec();
  };

  activitySchema.statics.getActionUsersFromActivities = function (activities) {
    return activities.map(({ user }) => user).filter((user, i, self) => self.indexOf(user) === i);
  };

  /**
   * feature-watch-autosubscribe — watcher-only notification fan-out.
   *
   * The notification audience is now exactly the explicit WATCH watchers
   * minus the IGNORE opt-outs, minus the action user, minus inactive
   * users. The legacy implicit set (page creator + comment authors +
   * revision authors via `Page.getNotificationTargetUsers()`) is no
   * longer mixed in — participation now materialises a real WATCH row
   * via `autoWatchPage` (events/page.ts + comment handler), so the
   * watcher collection is the single source of truth for "who gets
   * notified". This makes `getWatchStatus` exact and lets anyone
   * plainly unwatch.
   *
   * Watchers who cannot read the page are dropped last (see
   * `selectReadableRecipients`): every user returned here is handed to
   * `Notification.upsertByActivity`, which creates the row and forwards it
   * to notifier drivers without judging readability itself.
   */
  activitySchema.methods.getNotificationTargetUsers = async function () {
    const User = crowi.model('User');
    const Watcher = crowi.model('Watcher');
    const { user: actionUser, target } = this;

    const [watchUsers, ignoreUsers] = await Promise.all([
      Watcher.getWatchers(target as any as Types.ObjectId),
      Watcher.getIgnorers(target as any as Types.ObjectId),
    ]);

    const unique = (array) => Object.values(array.reduce((objects, object) => ({ ...objects, [object.toString()]: object }), {}));
    const filter = (array, pull) => {
      const ids = pull.map((object) => object.toString());
      return array.filter((object) => !ids.includes(object.toString()));
    };
    const notificationUsers = filter(unique(watchUsers), [...ignoreUsers, actionUser]);
    const activeNotificationUsers = await User.find({
      _id: { $in: notificationUsers },
      status: User.STATUS_ACTIVE,
    }).distinct('_id');
    return selectReadableRecipients(crowi, target, activeNotificationUsers);
  };

  /**
   * saved hook
   *
   * For COMMENT / LIKE we fan-out a notification to every page watcher
   * via `getNotificationTargetUsers()` (the legacy behaviour). For
   * MENTION the dispatcher in `events/mention-dispatch.ts` calls
   * `Notification.upsertByActivity` directly for the single mentioned
   * user, so we MUST skip the fan-out here — otherwise watchers would
   * receive spurious MENTION notifications they were not the target of.
   */
  const startWatcherFanOut = (savedActivity: ActivityDocument): void => {
    const Notification = crowi.model('Notification');

    crowi.trackSideEffect(
      Promise.resolve()
        .then(() => {
          // Skip the deferred fan-out once the connection is no longer
          // `connected` — it would only throw teardown-noise. Normal
          // operation (readyState === 1) is unaffected.
          if (!crowi.isMongoConnected()) return;
          return savedActivity
            .getNotificationTargetUsers()
            .then((notificationUsers) => Promise.all(notificationUsers.map((user) => Notification.upsertByActivity(user, savedActivity))));
        })
        .catch((err) => {
          debug(err);
          createLogger('crowi:models:activity').warn('the notifications of an activity could not be created', {
            activityId: String(savedActivity._id),
            errorName: err instanceof Error ? err.name : 'unknown',
          });
        }),
    );
  };
  activitySchema.statics.startWatcherFanOut = startWatcherFanOut;

  activitySchema.post('save', (savedActivity: ActivityDocument) => {
    if (savedActivity.action === ActivityDefine.ACTION_MENTION || savedActivity.$locals.skipServiceWatcherFanOut === true) {
      return;
    }
    startWatcherFanOut(savedActivity);
  });

  // because mongoose's 'remove' hook fired only when remove by a method of Document (not by a Model method)
  // move 'save' hook from mongoose's events to activityEvent if I have a time.
  activityEvent.on('remove', (activity: ActivityDocument) => {
    const Notification = crowi.model('Notification');

    crowi.trackSideEffect(
      Promise.resolve()
        .then(() => Notification.removeActivity(activity))
        .catch((err) => {
          debug(err);
        }),
    );
  });

  const Activity = model<ActivityDocument, ActivityModel>('Activity', activitySchema);

  return Activity;
};
