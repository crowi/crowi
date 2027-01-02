/**
 * RFC-0006 Phase 4 Batch 3 — `notification` resource Hono port.
 *
 * Replaces `packages/api/src/routes/ts-rest/notification.ts`. Four
 * endpoints, all behind `createJwtAuth(crowi)` applied broadly to
 * `/notifications/*`:
 *
 *   GET  /notifications            — paginated list (newest first)
 *   POST /notifications/read       — mark all UNREAD / UNOPENED as OPENED
 *   GET  /notifications/status     — unread count
 *   POST /notifications/:id/open   — set status=OPENED
 *
 * Wire-format parity with the ts-rest era is preserved. Notable:
 *
 *  - `/notifications/status` is registered BEFORE `/notifications/:id/open`
 *    so the literal path matches first.
 *  - Foreign-user notification ids surface 404 (not 403) so the API
 *    does not leak the existence of another user's notifications.
 *  - The list endpoint over-fetches by +1 to derive `pager.next`
 *    without a second count query.
 *  - A notification's target page is judged against the caller at
 *    response time. One the caller can no longer read, or that no longer
 *    exists, is serialized as the redacted `{ _id: '', path: '', status: null }`
 *    — an id alone would still let the caller probe for the page. The
 *    notification row itself (actors, action, time) is returned as is.
 *  - A feed notification is judged the same way against the feed's visibility, and redacted to `{ _id: '', name: '' }`.
 *  - A permission-change proposal's row is returned only to a caller that
 *    sends `includeAccessChanges=true`. Its target has the redacted shape and
 *    what it is about rides in `accessChange`, judged the same way.
 */
import {
  type FeedRef,
  getNotificationsTokenRoute,
  getUnreadCountRoute,
  listNotificationsRoute,
  markAllAsReadRoute,
  type Notification,
  openNotificationRoute,
  type NotificationAccessChange,
  type PageRef,
  type UserPublic,
} from '@crowi/api-contract';
import Debug from 'debug';
import { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import type { NotificationDocument } from 'src/models/notification';
import type { PageDocument } from 'src/models/page';
import { canViewFeed, type FeedViewer } from 'src/service/feed';
import type { FeedRoleReader } from 'src/service/feed-role-reader';
import { readProposalNotificationViews } from 'src/service/page-access/access-change-notification';
import { authorizePagesRead } from 'src/service/page-authorization-read';
import { createNotificationsTokenUtil } from 'src/util/notifications-token';
import { pagerFromHasNext } from 'src/util/pagination';
import {
  isDeletedUserStatus,
  isPopulatedUserRef,
  isValidObjectId,
  type PopulatedUserRef,
  toISOStringOrNull,
  toStringId,
  toUserPublic,
} from 'src/util/ts-rest-helpers';
import { credentialRefOf } from 'src/util/ws-credential';

import type { CrowiRouteApp } from '../app';
import { createJwtAuth } from '../middleware/auth';
import { applyScope } from '../middleware/require-scope';

import { INTERNAL_ERROR_BODY } from './_helpers/errors';

const debug = Debug('crowi:hono:handlers:notification');

const NOTIFICATION_NOT_FOUND_BODY = {
  error: { code: 'NOTIFICATION_NOT_FOUND' as const, message: 'Notification not found' as const },
};

const invalidIdBody = () => ({
  error: { code: 'INVALID_REQUEST' as const, message: 'Invalid notification id' },
});

interface PopulatedPageLike {
  _id: Types.ObjectId | string;
  path: string;
  status?: string | null;
}

interface PopulatedActivityLike {
  _id: Types.ObjectId | string;
  user?: PopulatedUserRef | Types.ObjectId | string | null;
}

interface NotificationLike {
  _id: Types.ObjectId | string;
  user: PopulatedUserRef | Types.ObjectId | string;
  targetModel: string;
  target: PopulatedPageLike | Types.ObjectId | string | null;
  action: string;
  status: string;
  activities?: (PopulatedActivityLike | Types.ObjectId | string)[];
  actionUsers?: (PopulatedUserRef | Types.ObjectId | string)[];
  createdAt?: Date;
  itemCount?: number | null;
  truncated?: boolean | null;
}

interface PopulatedFeedLike {
  _id: Types.ObjectId | string;
  name: string;
  visibility: string;
  ownerId: Types.ObjectId | string;
  sharedWith?: { userIds?: Types.ObjectId[]; roleIds?: Types.ObjectId[] };
}

const isPopulatedFeed = (value: unknown): value is PopulatedFeedLike => {
  return !!value && typeof value === 'object' && '_id' in value && 'ownerId' in value && 'name' in value;
};

const isPopulatedUserLike = (value: unknown): value is PopulatedUserRef => {
  if (!isPopulatedUserRef(value)) return false;
  return isDeletedUserStatus(value.status) || ('username' in value && 'email' in value);
};

const isPopulatedPage = (value: unknown): value is PopulatedPageLike => {
  return !!value && typeof value === 'object' && '_id' in value && 'path' in value;
};

const isPopulatedActivity = (value: unknown): value is PopulatedActivityLike => {
  return !!value && typeof value === 'object' && '_id' in value && 'user' in value;
};

const toPageRef = (page: PopulatedPageLike): PageRef => ({
  _id: toStringId(page._id),
  path: page.path,
  status: (page.status as 'wip' | 'published' | 'deleted' | 'deprecated' | 'draft' | null | undefined) ?? null,
});

const REDACTED_PAGE_REF: PageRef = { _id: '', path: '', status: null };
const REDACTED_FEED_REF: FeedRef = { _id: '', name: '' };

const toFeedRef = (target: unknown, viewer: FeedViewer): FeedRef => {
  if (!isPopulatedFeed(target)) return REDACTED_FEED_REF;
  const feed = {
    visibility: target.visibility,
    ownerId: toStringId(target.ownerId),
    sharedWith: { userIds: target.sharedWith?.userIds?.map(toStringId) ?? [], roleIds: target.sharedWith?.roleIds?.map(toStringId) ?? [] },
  };
  return canViewFeed(feed, viewer) ? { _id: toStringId(target._id), name: target.name } : REDACTED_FEED_REF;
};

/** The recipient as a feed viewer. Their Roles are read, once, only when a target is a restricted feed. */
const feedViewerOf = async (
  roleReader: Pick<FeedRoleReader, 'readViewerRoleIds'>,
  docs: readonly NotificationDocument[],
  userId: string,
): Promise<FeedViewer> => {
  const restricted = docs.some((doc) => {
    const target = doc.target as unknown;
    return doc.targetModel === 'Feed' && isPopulatedFeed(target) && target.visibility === 'restricted';
  });
  return { userId, roleIds: restricted ? await roleReader.readViewerRoleIds(userId) : [] };
};

/**
 * The ids of the populated target Pages the recipient may read. Everything else — unreadable, deleted, or
 * never populated — is redacted by `notificationToResponse`. A failed decision reads nobody, so the list still
 * answers (with every target redacted) rather than failing for a reason the recipient cannot act on.
 */
const readableTargetIds = async (crowi: Crowi, docs: readonly NotificationDocument[], actorId: Types.ObjectId): Promise<ReadonlySet<string>> => {
  const pages = docs
    .filter((doc) => doc.targetModel === 'Page')
    .map((doc) => doc.target as unknown)
    .filter((target): target is PageDocument => isPopulatedPage(target));
  if (pages.length === 0) return new Set();
  try {
    const decisions = await authorizePagesRead(crowi, pages, actorId);
    return new Set([...decisions].filter(([, decision]) => decision === 'allow').map(([pageId]) => pageId));
  } catch (err) {
    debug('Error authorizing notification targets:', (err as Error).message);
    return new Set();
  }
};

/** The plan of each proposal row, described for this reader. */
const accessChangeViews = (crowi: Crowi, docs: readonly NotificationDocument[], reader: { _id: Types.ObjectId; admin?: boolean }) =>
  readProposalNotificationViews(
    crowi,
    { userId: reader._id, admin: reader.admin === true },
    docs.filter((doc) => doc.targetModel === 'AccessChangePlan').map((doc) => doc.target),
  );

/**
 * Build the actionUsers array from a (possibly populated) notification.
 * Prefer the virtual `actionUsers` when populated, otherwise derive from
 * `activities[].user`. Duplicates are removed by user id.
 */
const buildActionUsers = (notification: NotificationLike): UserPublic[] => {
  const candidates: PopulatedUserRef[] = [];

  if (Array.isArray(notification.actionUsers)) {
    for (const u of notification.actionUsers) {
      if (isPopulatedUserLike(u)) candidates.push(u);
    }
  }

  if (candidates.length === 0 && Array.isArray(notification.activities)) {
    for (const a of notification.activities) {
      if (isPopulatedActivity(a) && isPopulatedUserLike(a.user)) {
        candidates.push(a.user);
      }
    }
  }

  const seen = new Set<string>();
  const result: UserPublic[] = [];
  for (const u of candidates) {
    const id = toStringId(u._id);
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(toUserPublic(u));
  }
  return result;
};

const notificationToResponse = (
  doc: NotificationDocument,
  readableTargets: ReadonlySet<string>,
  viewer: FeedViewer,
  proposals: ReadonlyMap<string, NotificationAccessChange>,
): Notification => {
  const obj = doc.toObject({ virtuals: true }) as unknown as NotificationLike;

  const userId = isPopulatedUserLike(obj.user) ? toStringId(obj.user._id) : toStringId(obj.user as Types.ObjectId | string);

  const base = {
    _id: toStringId(obj._id),
    user: userId,
    status: obj.status as 'UNREAD' | 'UNOPENED' | 'OPENED',
    actionUsers: buildActionUsers(obj),
    createdAt: toISOStringOrNull(obj.createdAt) ?? new Date(0).toISOString(),
  };

  if (obj.targetModel === 'Feed') {
    return {
      ...base,
      targetModel: 'Feed',
      target: toFeedRef(obj.target, viewer),
      action: obj.action as 'FEED' | 'FEED_PAUSED',
      itemCount: obj.itemCount ?? null,
      truncated: obj.truncated ?? null,
    };
  }

  if (obj.targetModel === 'AccessChangePlan') {
    const accessChange = proposals.get(toStringId(obj.target as Types.ObjectId));
    return { ...base, targetModel: 'AccessChangePlan', target: REDACTED_PAGE_REF, action: 'ACCESS_CHANGE', ...(accessChange ? { accessChange } : {}) };
  }

  const target = isPopulatedPage(obj.target) && readableTargets.has(toStringId(obj.target._id)) ? toPageRef(obj.target) : REDACTED_PAGE_REF;
  return { ...base, targetModel: 'Page', target, action: obj.action as 'COMMENT' | 'LIKE' | 'MENTION' | 'UPDATE' };
};

export const registerNotificationRoutes = (app: CrowiRouteApp, crowi: Crowi, feedRoleReader: Pick<FeedRoleReader, 'readViewerRoleIds'>) => {
  const Notification = crowi.model('Notification');

  // Resolve / sign helper once per server (closure-captures the secret).
  // Same construction-time-capture caveat as `presence.ts`: tests pin
  // `WS_TOKEN_SECRET` before importing `src/test/setup`.
  const notificationsTokenUtil = createNotificationsTokenUtil();

  app.use('/notifications/*', createJwtAuth(crowi));
  app.use('/notifications', createJwtAuth(crowi));

  // RFC-0010 — mark-read / open mutate read-state, so they are
  // notifications:write; listing / count / token are read.
  applyScope(app, listNotificationsRoute, 'notifications:read');
  applyScope(app, getUnreadCountRoute, 'notifications:read');
  applyScope(app, getNotificationsTokenRoute, 'notifications:read');
  applyScope(app, markAllAsReadRoute, 'notifications:write');
  applyScope(app, openNotificationRoute, 'notifications:write');

  return (
    app
      .openapi(listNotificationsRoute, async (c) => {
        const user = c.get('user');
        const { limit, offset, includeAccessChanges } = c.req.valid('query');

        debug('listNotifications called with:', { limit, offset, userId: user._id });

        try {
          const requestLimit = limit + 1;
          const fetched = (await Notification.findLatestNotificationsByUser(user._id, requestLimit, offset, {
            includeAccessChanges: includeAccessChanges === 'true',
          })) as NotificationDocument[];

          const sliced = fetched.slice(0, limit);
          const hasNext = fetched.length > limit;

          const readableTargets = await readableTargetIds(crowi, sliced, user._id);
          const feedViewer = await feedViewerOf(feedRoleReader, sliced, user._id.toString());
          const proposals = await accessChangeViews(crowi, sliced, user);

          return c.json(
            {
              notifications: sliced.map((doc) => notificationToResponse(doc, readableTargets, feedViewer, proposals)),
              pager: pagerFromHasNext({ offset, limit, hasNext }),
            },
            200,
          );
        } catch (err) {
          debug('Error listing notifications:', (err as Error).message);
          return c.json(INTERNAL_ERROR_BODY, 500);
        }
      })
      .openapi(markAllAsReadRoute, async (c) => {
        const user = c.get('user');

        debug('markAllAsRead called by:', { userId: user._id });

        try {
          await Notification.read(user);
          return c.json({ ok: true as const }, 200);
        } catch (err) {
          debug('Error marking notifications as read:', (err as Error).message);
          return c.json(INTERNAL_ERROR_BODY, 500);
        }
      })
      // `/notifications/token` is another literal path that MUST
      // register before `/notifications/:id/open` so the template
      // never shadows it. Same first-match-wins ordering as
      // `/notifications/status`.
      .openapi(getNotificationsTokenRoute, async (c) => {
        const user = c.get('user');
        const userId = user._id.toString();

        debug('getNotificationsToken called by:', { userId });

        try {
          const { token, expiresAt } = notificationsTokenUtil.signNotificationsToken({ selfUserId: userId, cred: credentialRefOf(c) });
          return c.json(
            {
              token,
              selfUserId: userId,
              expiresAt: expiresAt.toISOString(),
            },
            200,
          );
        } catch (err) {
          debug('notifications token signing failed:', (err as Error).message);
          return c.json(INTERNAL_ERROR_BODY, 500);
        }
      })
      // `/notifications/status` MUST be registered before
      // `/notifications/:id/open` so the literal-path route wins.
      .openapi(getUnreadCountRoute, async (c) => {
        const user = c.get('user');

        debug('getUnreadCount called by:', { userId: user._id });

        const includeAccessChanges = c.req.valid('query').includeAccessChanges === 'true';

        try {
          const count = (await Notification.getUnreadCountByUser(user._id, { includeAccessChanges })) ?? 0;
          return c.json({ count }, 200);
        } catch (err) {
          debug('Error counting unread notifications:', (err as Error).message);
          return c.json(INTERNAL_ERROR_BODY, 500);
        }
      })
      .openapi(openNotificationRoute, async (c) => {
        const user = c.get('user');
        const { id } = c.req.valid('param');

        debug('openNotification called with:', { id, userId: user._id });

        if (!isValidObjectId(id)) {
          return c.json(invalidIdBody(), 400);
        }

        try {
          const updated = await Notification.open(user, new Types.ObjectId(id));
          if (!updated) {
            return c.json(NOTIFICATION_NOT_FOUND_BODY, 404);
          }

          const populated = await Notification.findById(updated._id)
            .populate('user')
            .populate({ path: 'activities', populate: { path: 'user' } })
            .exec();

          if (!populated) {
            return c.json(NOTIFICATION_NOT_FOUND_BODY, 404);
          }

          await Notification.populateTargets([populated]);
          const readableTargets = await readableTargetIds(crowi, [populated], user._id);
          const feedViewer = await feedViewerOf(feedRoleReader, [populated], user._id.toString());
          const proposals = await accessChangeViews(crowi, [populated], user);

          return c.json({ notification: notificationToResponse(populated, readableTargets, feedViewer, proposals) }, 200);
        } catch (err) {
          debug('Error opening notification:', (err as Error).message);
          return c.json(INTERNAL_ERROR_BODY, 500);
        }
      })
  );
};
