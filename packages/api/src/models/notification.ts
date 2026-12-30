import Crowi from 'src/crowi';
import { Types, Document, Model, Schema, Query, model } from 'mongoose';
import Debug from 'debug';
import type { NotificationPayload } from '@crowi/plugin-api';
import { NotificationsChangedMessageSchema } from '@crowi/api-contract';
import ActivityDefine from 'src/util/activity-define';
import { DECISION_PAGE_FIELDS } from './page-read-evidence';
import { channelForUser } from 'src/notifications/channel';
import { resolveRedisKeyspace } from 'src/util/redis-keyspace';
import { countPendingAccessChangePlans } from './access-change-plan';
import { readPrimaryServerTime } from './authorization-operation';
import { ActivityDocument } from './activity';
import { UserDocument } from './user';

// Module-level logger for the module-scope helpers below
// (`publishNotificationsChange` / `forwardToNotifierPlugins`). The model
// factory has its own `debug` in closure scope; these helpers run outside
// it. Redis publish / notifier driver failures during teardown are
// expected noise, so they log at debug rather than warn.
const moduleDebug = Debug('crowi:models:notification');

const STATUS_UNREAD = 'UNREAD';
const STATUS_UNOPENED = 'UNOPENED';
const STATUS_OPENED = 'OPENED';
const STATUSES = [STATUS_UNREAD, STATUS_UNOPENED, STATUS_OPENED];
/** The User fields `toUserPublic` reads to describe who acted. */
const NOTIFICATION_ACTOR_FIELDS = 'username name email image introduction createdAt admin status';
// Proposal rows exist only here: `Activity` and `Watcher` do not accept them.
const ACTION_ACCESS_CHANGE = 'ACCESS_CHANGE';
const MODEL_ACCESS_CHANGE_PLAN = 'AccessChangePlan';

export interface NotificationReadOptions {
  /** Proposal rows are left out unless asked for, so a client that does not know them never receives one. */
  includeAccessChanges?: boolean;
}

export interface NotificationDocument extends Document {
  _id: Types.ObjectId;
  user: Types.ObjectId;
  targetModel: string;
  target: Types.ObjectId;
  action: string;
  activities: Types.ObjectId[];
  status: string;
  createdAt: Date;
}

export interface NotificationModel extends Model<NotificationDocument> {
  findLatestNotificationsByUser(user: Types.ObjectId, limit: number, offset: number, options?: NotificationReadOptions): Promise<NotificationDocument[]>;
  populateTargetPages(notifications: NotificationDocument[]): Promise<void>;
  createForAccessChange(input: { user: Types.ObjectId; planId: Types.ObjectId; createdAt: Date }): Promise<NotificationDocument>;
  upsertByActivity(user: Types.ObjectId, activity: ActivityDocument, createdAt?: Date | null): Promise<NotificationDocument | null>;
  removeActivity(activity: any): any;
  removeActivities(target: Types.ObjectId | string, activities: readonly { _id: Types.ObjectId; action: string }[]): Promise<void>;
  removeEmpty(filter: Record<string, unknown>): ReturnType<typeof Model.deleteMany>;
  read(user: UserDocument): ReturnType<typeof Model.updateMany>;
  open(user: UserDocument, id: Types.ObjectId): Promise<NotificationDocument | null>;
  getUnreadCountByUser(user: Types.ObjectId, options?: NotificationReadOptions): Promise<number | undefined>;

  STATUS_UNREAD: string;
  STATUS_UNOPENED: string;
  STATUS_OPENED: string;
}

export default (crowi: Crowi) => {
  const debug = Debug('crowi:models:notification');
  const notificationEvent = crowi.event('Notification');

  const notificationSchema = new Schema<NotificationDocument, NotificationModel>({
    user: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      index: true,
      required: true,
    },
    targetModel: {
      type: String,
      required: true,
      enum: [...ActivityDefine.getSupportTargetModelNames(), MODEL_ACCESS_CHANGE_PLAN],
    },
    target: {
      type: Schema.Types.Mixed,
      refPath: 'targetModel',
      required: true,
    },
    action: {
      type: String,
      required: true,
      enum: [...ActivityDefine.getSupportActionNames(), ACTION_ACCESS_CHANGE],
    },
    activities: [
      {
        type: Schema.Types.ObjectId,
        ref: 'Activity',
      },
    ],
    status: {
      type: String,
      default: STATUS_UNREAD,
      enum: STATUSES,
      index: true,
      required: true,
    },
    createdAt: {
      type: Date,
      default: Date.now,
    },
  });
  notificationSchema.virtual('actionUsers').get(function (this: NotificationDocument) {
    const Activity = crowi.model('Activity');
    return Activity.getActionUsersFromActivities(this.activities as any as ActivityDocument[]);
  });
  const transform = (doc, ret) => {
    // delete ret.activities
  };
  notificationSchema.set('toObject', { virtuals: true, transform });
  notificationSchema.set('toJSON', { virtuals: true, transform });
  notificationSchema.index({ user: 1, target: 1, action: 1, createdAt: 1 });
  // The unread badge counts `{ user, status }` and the list reads a user's rows newest first.
  notificationSchema.index({ user: 1, status: 1 });
  notificationSchema.index({ user: 1, createdAt: -1 });
  // Removing activities selects by the page and the action, across recipients.
  notificationSchema.index({ target: 1, action: 1 });

  notificationSchema.statics.findLatestNotificationsByUser = async function (user, limit, offset, options: NotificationReadOptions = {}) {
    limit = limit || 10;

    const notifications = await Notification.find(options.includeAccessChanges ? { user } : { user, action: { $ne: ACTION_ACCESS_CHANGE } })
      .sort({ createdAt: -1 })
      .skip(offset)
      .limit(limit)
      .populate({ path: 'activities', select: 'user', populate: { path: 'user', select: NOTIFICATION_ACTOR_FIELDS } })
      .exec();
    await Notification.populateTargetPages(notifications);
    return notifications;
  };

  // Only Page rows can be populated: the proposal model is private to its module.
  notificationSchema.statics.populateTargetPages = async function (notifications: NotificationDocument[]) {
    const pageRows = notifications.filter((notification) => notification.targetModel === ActivityDefine.MODEL_PAGE);
    if (pageRows.length > 0) await Notification.populate(pageRows, { path: 'target', select: DECISION_PAGE_FIELDS });
  };

  /** The one row a stored proposal gets. It is not forwarded to notifier drivers. */
  notificationSchema.statics.createForAccessChange = async function ({ user, planId, createdAt }) {
    const notification = await Notification.create({
      user,
      targetModel: MODEL_ACCESS_CHANGE_PLAN,
      target: planId,
      action: ACTION_ACCESS_CHANGE,
      activities: [],
      status: STATUS_UNREAD,
      createdAt,
    });
    notificationEvent.emit('update', user);
    return notification;
  };

  /**
   * Creates or extends the notification row for `user` and forwards it to every notifier driver.
   *
   * The caller guarantees `user` may read `activity.target`: the watcher fan-out and the mention dispatcher both
   * select recipients with `selectReadableRecipients` first. It is deliberately not judged again here, because
   * that would repeat the authorization reads on every activity for every recipient.
   */
  notificationSchema.statics.upsertByActivity = async function (user, activity, createdAt = null) {
    const { _id: activityId, targetModel, target, action } = activity;

    const now = createdAt || Date.now();
    // Calendar days in local time: subtracting 7 * 24h would drift by an hour across a DST switch.
    const lastWeek = new Date(now);
    lastWeek.setDate(lastWeek.getDate() - 7);
    const query = { user, target, action, createdAt: { $gt: lastWeek } };
    const parameters = {
      user,
      targetModel,
      target,
      action,
      status: STATUS_UNREAD,
      createdAt: now,
      $addToSet: { activities: activityId },
    };

    const options = {
      upsert: true,
      returnDocument: 'after' as const,
      setDefaultsOnInsert: true,
      runValidators: true,
    };

    const notification = await Notification.findOneAndUpdate(query, parameters, options);

    if (notification) {
      notificationEvent.emit('update', notification.user);
      // RFC-0002 Phase 8: forward to registered notifier plugins (Slack /
      // Webhook / ...). Fire-and-forget per-driver: a single misbehaving
      // driver must not block the upsert or other drivers. The plugin
      // manager may not be initialised in some test paths, so we guard.
      forwardToNotifierPlugins(crowi, notification, activity);
    }

    return notification;
  };

  notificationSchema.statics.removeActivity = async function (activity) {
    await Notification.removeActivities(activity.target, [activity]);
  };

  notificationSchema.statics.removeActivities = async function (
    target: Types.ObjectId | string,
    activities: readonly { _id: Types.ObjectId; action: string }[],
  ) {
    if (activities.length === 0) return;
    const query = { target, action: { $in: [...new Set(activities.map((activity) => activity.action))] } };

    // Capture the set of recipient users BEFORE the update so we can
    // emit a per-user `update` tick afterwards — once the $pull has
    // emptied the `activities` array, `removeEmpty()` will delete the
    // row and we'd lose the userId. The notifications affected by a
    // single un-comment / un-like can span multiple recipients (one
    // per watcher), so we dedup with a Set and emit once per user.
    const affected = await Notification.find(query, { user: 1 }).lean<{ user: Types.ObjectId }[]>();

    // Only the listed ids are pulled, so an activity added meanwhile stays.
    await Notification.updateMany(query, { $pull: { activities: { $in: activities.map((activity) => activity._id) } } });

    await Notification.removeEmpty(query);

    const recipientIds = new Set<string>();
    for (const row of affected) {
      if (row?.user != null) recipientIds.add(row.user.toString());
    }
    for (const userId of recipientIds) {
      notificationEvent.emit('update', userId);
    }
  };

  notificationSchema.statics.removeEmpty = function (filter) {
    return Notification.deleteMany({ ...filter, activities: { $size: 0 } });
  };

  // UNOPENED rows are included because lists highlight them the same way as
  // UNREAD ones: a highlight that stays after "mark all as read" looks like a failure.
  notificationSchema.statics.read = async function (user) {
    const query = { user, status: { $in: [STATUS_UNREAD, STATUS_UNOPENED] } };
    const parameters = { status: STATUS_OPENED };

    const result = await Notification.updateMany(query, parameters);
    // Emit even when `modifiedCount === 0` — the realtime invalidation
    // tick is cheap and a mark-all-as-read with nothing to flip should
    // still tell any other tab "your notifications view is fresh now".
    notificationEvent.emit('update', user._id);
    return result;
  };

  notificationSchema.statics.open = async function (user, id) {
    const query = { _id: id, user: user._id };
    const parameters = { status: STATUS_OPENED };
    const options = { returnDocument: 'after' as const };

    const notification = await Notification.findOneAndUpdate(query, parameters, options);
    if (notification) {
      notificationEvent.emit('update', notification.user);
    }
    return notification;
  };

  notificationSchema.statics.getUnreadCountByUser = async function (user, options: NotificationReadOptions = {}) {
    const query = { user, status: STATUS_UNREAD };

    try {
      const count = await Notification.countDocuments({ ...query, action: { $ne: ACTION_ACCESS_CHANGE } });
      if (!options.includeAccessChanges) return count;

      // A proposal counts only while it still waits for approval.
      const rows = await Notification.find({ ...query, action: ACTION_ACCESS_CHANGE }, { target: 1 }).lean<{ target: Types.ObjectId }[]>();
      if (rows.length === 0) return count;
      const planIds = rows.map((row) => row.target);
      return count + (await countPendingAccessChangePlans(crowi, planIds, await readPrimaryServerTime(crowi)));
    } catch (err) {
      debug('Error on getUnreadCountByUser', err);
      throw err;
    }
  };

  notificationEvent.on('update', (user) => {
    // Realtime invalidation fan-out: publish a per-user "changed" tick
    // on the user's notifications Redis channel so the browser's
    // `/notifications/<userId>` WebSocket can drop its 30-second
    // `useUnreadCount` polling loop. Subscribers (this process and
    // every other api replica) wake any locally-connected sockets;
    // the browser invalidates `notificationKeys.all` in react-query
    // and refetches via the existing REST endpoints.
    //
    // The `user` argument is whatever the caller emitted —
    // `Notification.upsertByActivity` and `Notification.read` pass an
    // ObjectId / UserDocument, depending on the call site — so we
    // normalise to a string id here before building the channel name.
    if (!user) return;
    const userId = userIdOf(user);
    if (!userId) return;
    publishNotificationsChange(crowi, userId);
  });

  const Notification = model<NotificationDocument, NotificationModel>('Notification', notificationSchema);

  // 静的プロパティをスキーマではなくモデルに直接割り当て
  Notification.STATUS_UNOPENED = STATUS_UNOPENED;
  Notification.STATUS_UNREAD = STATUS_UNREAD;
  Notification.STATUS_OPENED = STATUS_OPENED;

  return Notification;
};

/**
 * Normalise the `user` argument that `notificationEvent.emit('update', ...)`
 * receives into a string id. Different call sites historically passed
 * different shapes — an ObjectId, a UserDocument, or a populated user
 * subdocument — so we accept whichever and pick the canonical id.
 * Returns `null` if no usable id can be derived (defensive: never crash
 * the model on a malformed emit).
 */
function userIdOf(user: unknown): string | null {
  if (!user) return null;
  if (typeof user === 'string') return user;
  if (user instanceof Types.ObjectId) return user.toString();
  if (typeof user === 'object' && '_id' in user) {
    const id = (user as { _id: unknown })._id;
    if (typeof id === 'string') return id;
    if (id instanceof Types.ObjectId) return id.toString();
  }
  return null;
}

/**
 * Publish a `{type:'changed'}` invalidation tick on the user's
 * notifications channel. No-op when `crowi.redis` is null (degrade
 * mode: single-instance dev with `REDIS_URL` unset). Failures are
 * warn-only — the polling-removed UI degrades gracefully (the next
 * user action triggers a react-query refetch).
 *
 * The publish is fire-and-forget on purpose: the model statics that
 * invoke `notificationEvent.emit('update', ...)` are awaited by their
 * REST handlers, and we do not want a transient Redis publish failure
 * to surface as a 500 on the user's write request — the notification
 * itself succeeded.
 */
function publishNotificationsChange(crowi: Crowi, userId: string): void {
  const redis = crowi.redis as { publish?: (channel: string, message: string) => Promise<number> } | null | undefined;
  if (!redis || typeof redis.publish !== 'function') return;
  // Instance-scoped (feature-redis-key-prefix §1/§2) — `resolveRedisKeyspace`
  // only reads `crowi.getBaseUrl()`/`crowi.getEnv()`, both already resolvable
  // here since `crowi.redis` is non-null.
  const channel = channelForUser(userId, resolveRedisKeyspace(crowi));
  // Build the payload through the shared schema rather than as a hand-
  // rolled literal so a future evolution of the message contract is
  // caught at compile / parse time on both the publisher and the
  // subscriber. The attach handler validates the inbound side with the
  // same schema (`NotificationsServerMessageSchema`).
  const message = JSON.stringify(NotificationsChangedMessageSchema.parse({ type: 'changed' }));
  crowi.trackSideEffect(
    Promise.resolve()
      .then(() => redis.publish!(channel, message))
      .catch((err: unknown) => {
        const m = err instanceof Error ? err.message : String(err);
        moduleDebug('publish failed for user %s: %s', userId, m);
      }),
  );
}

/**
 * RFC-0002 Phase 8: forward an upserted notification to every active
 * notifier plugin (Slack / Webhook / ...). Driver `send()` is called
 * with a normalised `NotificationPayload`; each call is wrapped so a
 * single failing driver does not break the others.
 *
 * The plugin manager is bootstrapped during `Crowi.init()` and may be
 * absent on early-test code paths — we silently no-op then. Reading
 * `crowi.getPlugins()` would throw in that state; the optional access
 * pattern below keeps both the test and production paths simple.
 */
function forwardToNotifierPlugins(crowi: Crowi, notification: NotificationDocument, activity: ActivityDocument): void {
  const registries = (crowi as Crowi & { pluginRegistries?: { active: { notifiers: { send(p: NotificationPayload): Promise<void> }[] } } }).pluginRegistries;
  const notifiers = registries?.active?.notifiers ?? [];
  if (notifiers.length === 0) return;

  const payload: NotificationPayload = {
    title: `[${activity.action}] page=${String(notification.target)}`,
    body: `user=${String(notification.user)} activity=${String(activity._id)}`,
    event: `notification:${activity.action}`,
  };

  for (const driver of notifiers) {
    crowi.trackSideEffect(
      Promise.resolve()
        .then(() => driver.send(payload))
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          moduleDebug('notifier driver send failed: %s', message);
        }),
    );
  }
}
