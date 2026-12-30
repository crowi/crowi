import { z } from '@hono/zod-openapi';
import { AccessChangeCommandSchema, AccessChangePlanStateSchema } from './access-change-plans';
import { WsCredentialRefSchema } from './collab';
import { PageSchema, PagerSchema } from './page';
import { UserPublicSchema } from './user-public';

// Notification status enum - matches Notification model constants
// (packages/api/src/models/notification.ts)
export const NotificationStatusSchema = z.enum(['UNREAD', 'UNOPENED', 'OPENED']);
export const NotificationStatusEnum = {
  UNREAD: 'UNREAD',
  UNOPENED: 'UNOPENED',
  OPENED: 'OPENED',
} as const;
export type NotificationStatus = z.infer<typeof NotificationStatusSchema>;

// Notification action enum - matches activityDefine.ts
// COMMENT / LIKE / MENTION / UPDATE are wired on the server side
// (CREATE / MODIFY / DELETE are reserved but not yet emitted).
// MENTION is dispatched by RFC-0002 Phase 8 mention-dispatch listener.
// UPDATE is fanned out to watchers on a page body revision
// (feature-page-update-notification).
// FEED (new pages of a saved feed) and FEED_PAUSED (its Slack delivery stopped) target a Feed.
// ACCESS_CHANGE tells a proposer that a permission change waits for approval; only a caller that asks with
// `includeAccessChanges` ever receives it.
const PageNotificationActionSchema = z.enum(['COMMENT', 'LIKE', 'MENTION', 'UPDATE']);
const FeedNotificationActionSchema = z.enum(['FEED', 'FEED_PAUSED']);
const AccessChangeNotificationActionSchema = z.literal('ACCESS_CHANGE');
export const NotificationActionSchema = z.enum([
  ...PageNotificationActionSchema.options,
  ...FeedNotificationActionSchema.options,
  AccessChangeNotificationActionSchema.value,
]);
export const NotificationActionEnum = {
  COMMENT: 'COMMENT',
  LIKE: 'LIKE',
  MENTION: 'MENTION',
  UPDATE: 'UPDATE',
  FEED: 'FEED',
  FEED_PAUSED: 'FEED_PAUSED',
  ACCESS_CHANGE: 'ACCESS_CHANGE',
} as const;
export type NotificationAction = z.infer<typeof NotificationActionSchema>;

// Notification target model enum
export const NotificationTargetModelSchema = z.enum(['Page', 'Feed', 'AccessChangePlan']);
export const NotificationTargetModelEnum = {
  PAGE: 'Page',
  FEED: 'Feed',
  ACCESS_CHANGE_PLAN: 'AccessChangePlan',
} as const;
export type NotificationTargetModel = z.infer<typeof NotificationTargetModelSchema>;

// Lightweight Page reference for notification payloads.
// The legacy controller populates the full Page document, but the UI only needs
// _id / path / status to render the link. Sending the full Page schema would
// bloat list responses considerably, so we derive a minimal projection here.
export const PageRefSchema = PageSchema.pick({
  _id: true,
  path: true,
  status: true,
});
export type PageRef = z.infer<typeof PageRefSchema>;

// Lightweight Feed reference; both fields are empty when the reader can no longer see the feed.
export const FeedRefSchema = z.object({ _id: z.string(), name: z.string() }).strict();
export type FeedRef = z.infer<typeof FeedRefSchema>;

// What an ACCESS_CHANGE row says about its proposal, as the reader may see it now. A name the reader may not see is `null`.
export const NotificationAccessChangeSchema = z.object({
  planId: z.string(),
  kind: z.enum(AccessChangeCommandSchema.options.map((option) => option.shape.kind.value)),
  state: AccessChangePlanStateSchema,
  expiresAt: z.string(),
  path: z.string().nullable(),
  roleName: z.string().nullable(),
  userName: z.string().nullable(),
  userDeleted: z.boolean(),
});
export type NotificationAccessChange = z.infer<typeof NotificationAccessChangeSchema>;

const notificationBase = {
  _id: z.string(),
  user: z.string(),
  status: NotificationStatusSchema,
  actionUsers: z.array(UserPublicSchema),
  createdAt: z.string(),
};

// Notification schema - matches NotificationDocument shape with target populated
// to a lightweight reference and actionUsers virtual resolved to UserPublicSchema[].
export const PageNotificationSchema = z.object({
  ...notificationBase,
  targetModel: z.literal('Page'),
  target: PageRefSchema,
  action: PageNotificationActionSchema,
});
export type PageNotification = z.infer<typeof PageNotificationSchema>;

export const FeedNotificationSchema = z.object({
  ...notificationBase,
  targetModel: z.literal('Feed'),
  target: FeedRefSchema,
  action: FeedNotificationActionSchema,
  // Null for FEED_PAUSED. `truncated` means `itemCount` is a lower bound.
  itemCount: z.number().int().nullable(),
  truncated: z.boolean().nullable(),
});
export type FeedNotification = z.infer<typeof FeedNotificationSchema>;

export const AccessChangeNotificationSchema = z.object({
  ...notificationBase,
  targetModel: z.literal('AccessChangePlan'),
  // Always the empty reference: what the row is about is in `accessChange`, absent when the proposal could not be read.
  target: PageRefSchema,
  action: AccessChangeNotificationActionSchema,
  accessChange: NotificationAccessChangeSchema.optional(),
});
export type AccessChangeNotification = z.infer<typeof AccessChangeNotificationSchema>;

export const NotificationSchema = z.discriminatedUnion('targetModel', [PageNotificationSchema, FeedNotificationSchema, AccessChangeNotificationSchema]);
export type Notification = z.infer<typeof NotificationSchema>;

// Proposal notifications are returned and counted only when asked for, so a client that does not know the kind never gets one.
const IncludeAccessChangesSchema = z.enum(['true', 'false']).optional();

// GET /notifications?limit&offset&includeAccessChanges
export const ListNotificationsRequestSchema = z.object({
  limit: z.coerce.number().optional().default(10),
  offset: z.coerce.number().optional().default(0),
  includeAccessChanges: IncludeAccessChangesSchema,
});
export type ListNotificationsRequest = z.infer<typeof ListNotificationsRequestSchema>;

// GET /notifications response - paginated list with bookmark-style pager
export const ListNotificationsResponseSchema = z.object({
  notifications: z.array(NotificationSchema),
  pager: PagerSchema,
});
export type ListNotificationsResponse = z.infer<typeof ListNotificationsResponseSchema>;

// POST /notifications/read
export const MarkAllAsReadResponseSchema = z.object({
  ok: z.literal(true),
});
export type MarkAllAsReadResponse = z.infer<typeof MarkAllAsReadResponseSchema>;

// POST /notifications/:id/open
export const OpenNotificationParamSchema = z.object({
  id: z.string(),
});
export type OpenNotificationParam = z.infer<typeof OpenNotificationParamSchema>;

export const OpenNotificationResponseSchema = z.object({
  notification: NotificationSchema,
});
export type OpenNotificationResponse = z.infer<typeof OpenNotificationResponseSchema>;

// GET /notifications/status?includeAccessChanges
export const NotificationStatusRequestSchema = z.object({
  includeAccessChanges: IncludeAccessChangesSchema,
});
export const NotificationStatusResponseSchema = z.object({
  count: z.number(),
});
export type NotificationStatusResponse = z.infer<typeof NotificationStatusResponseSchema>;

// Errors specific to notification
export const NotificationNotFoundErrorSchema = z.object({
  error: z.object({
    code: z.literal('NOTIFICATION_NOT_FOUND'),
    message: z.literal('Notification not found'),
  }),
});
export type NotificationNotFoundError = z.infer<typeof NotificationNotFoundErrorSchema>;

/**
 * Response body of `GET /api/notifications/token`.
 *
 * Used by the browser to authenticate the `/notifications/<userId>` WebSocket
 * handshake that fans out per-user notification invalidation signals
 * (the spec's "data is still fetched via REST, only the *invalidation
 * signal* is pushed" design). Same shape as `PresenceTokenResponse`
 * minus the page scoping — notifications are scoped to the requesting
 * user instead.
 *
 *   - `token`      — short-lived JWT (60s) the browser presents on the
 *                    WebSocket connect (`?token=<jwt>`).
 *   - `selfUserId` — the requesting user's `_id`. The handshake rejects
 *                    a token whose `selfUserId` does not match the
 *                    `/notifications/<userId>` path segment.
 *   - `expiresAt`  — ISO 8601 timestamp; clients refresh proactively
 *                    before the WebSocket would otherwise be torn down.
 */
export const NotificationsTokenResponseSchema = z.object({
  token: z.string(),
  selfUserId: z.string(),
  expiresAt: z.string(),
});
export type NotificationsTokenResponse = z.infer<typeof NotificationsTokenResponseSchema>;

/**
 * Decoded payload of the short-lived notifications token JWT. The api
 * signs this with `SECRET_TOKEN` (shared with collab + presence) but
 * uses a distinct `iss` claim (`crowi-notifications`) so a leaked
 * collab/presence token can never be replayed against the notifications
 * channel and vice versa.
 */
export const NotificationsTokenPayloadSchema = z.object({
  selfUserId: z.string(),
  cred: WsCredentialRefSchema,
  // Random UUID mixed into every signed token so two tokens minted
  // within the same second still produce byte-different JWT strings.
  // The browser uses the token as a React effect dependency to drive
  // the WebSocket reconnect — without `jti`, the iat/exp pair is
  // identical at second granularity and the dep stays stable.
  jti: z.string().uuid(),
  iat: z.number().int(),
  exp: z.number().int(),
});
export type NotificationsTokenPayload = z.infer<typeof NotificationsTokenPayloadSchema>;

/**
 * The `changed` signal on `/notifications/<userId>` — the browser uses it to
 * invalidate its `notificationKeys.all` react-query cache, then re-fetches via
 * the existing REST endpoints. The payload itself carries no notification
 * data, keeping the message size constant regardless of unread count.
 */
export const NotificationsChangedMessageSchema = z.object({
  type: z.literal('changed'),
});
export type NotificationsChangedMessage = z.infer<typeof NotificationsChangedMessageSchema>;

export const NotificationsFeedChangedMessageSchema = z
  .object({
    type: z.literal('feed-changed'),
    feedId: z.string(),
  })
  .strict()
  .describe('A feed the recipient owns was updated or deleted. It carries the id only; the feed is read again over REST.');
export type NotificationsFeedChangedMessage = z.infer<typeof NotificationsFeedChangedMessageSchema>;

/** Server → client message on `/notifications/<userId>`. */
export const NotificationsServerMessageSchema = z.discriminatedUnion('type', [NotificationsChangedMessageSchema, NotificationsFeedChangedMessageSchema]);
export type NotificationsServerMessage = z.infer<typeof NotificationsServerMessageSchema>;
