import type { FeedNotification, Notification, NotificationAccessChange as AccessChange } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { formatPlanTime, type PlanSubject, planTitle } from './access-change-plan-title';
import { formatDistanceToNow } from './date-utils';
import { isRedactedNotificationTarget } from './notification-href';
import { displayUserName } from './page-display-user';
import { pageDisplayName } from './page-path';

export const formatRelativeTime = formatDistanceToNow;

/**
 * Build a human-readable notification text. The two templates differ in
 * arity (single user vs many) so both keys exist as separate messages — the
 * pluralisation rules (in JA there's nothing to do; in EN "others" carries
 * count) live inside the message strings.
 */
export function buildNotificationMessage(notification: Notification): string {
  if (notification.targetModel === 'Feed') return buildFeedMessage(notification);
  if (notification.targetModel === 'AccessChangePlan') return buildAccessChangeMessage(notification.accessChange);
  const { actionUsers, target, action } = notification;
  const firstUser = actionUsers[0];
  const user = firstUser ? displayUserName(firstUser) : m['notifications.unknown_user']();
  // Show the page's short name (trailing path segment, date-run aware) like
  // the page list does — the full path overflowed the bell popover and hid
  // the action verb. Fall back to the raw path for the root page ('/').
  const path = isRedactedNotificationTarget(target) ? m['notifications.redacted_page']() : pageDisplayName(target.path) || target.path;

  // UPDATE uses a dedicated template: the shared "...「{path}」に{action}します"
  // (JA) reads unnaturally as "に更新しました". The verb is baked into the
  // UPDATE template instead ("「{path}」を更新しました" / "updated \"{path}\"").
  if (action === 'UPDATE') {
    if (actionUsers.length > 1) {
      return m['notifications.message_multi_users_update']({ user, others: actionUsers.length - 1, path });
    }
    return m['notifications.message_one_user_update']({ user, path });
  }

  const actionLabel = resolveActionLabel(action);
  if (actionUsers.length > 1) {
    return m['notifications.message_multi_users']({ user, others: actionUsers.length - 1, path, action: actionLabel });
  }
  return m['notifications.message_one_user']({ user, path, action: actionLabel });
}

// A feed notification has no actor: it names the feed and, for new pages, how many.
function buildFeedMessage({ target, action, itemCount, truncated }: FeedNotification): string {
  if (isRedactedNotificationTarget(target)) return m['notifications.message_feed_redacted']();
  const name = target.name;
  if (action === 'FEED_PAUSED') return m['notifications.message_feed_paused']({ name });
  const count = itemCount ?? 0;
  return truncated ? m['notifications.message_feed_truncated']({ name, count }) : m['notifications.message_feed']({ name, count });
}

const accessChangeOf = (notification: Notification): AccessChange | undefined =>
  notification.targetModel === 'AccessChangePlan' ? notification.accessChange : undefined;

/** The title of the proposal, or only its kind when the reader is told none of its names. */
function accessChangeTitle({ kind, path, roleName, userName, userDeleted }: AccessChange): string {
  if ((kind === 'page-policy.replace' || kind === 'page-policy.inherit') && path === null) return m['notifications.access_plan_page']();
  if ((kind === 'role.create' || kind === 'role.update' || kind === 'role.delete') && roleName === null) return m['notifications.access_plan_role']();
  if ((kind === 'membership.add' || kind === 'membership.remove') && roleName === null && userName === null && !userDeleted)
    return m['notifications.access_plan_membership']();
  const subject: PlanSubject = { kind, path, roleName, userName: userDeleted ? m['users.deleted_user']() : userName };
  return planTitle(subject);
}

const ACCESS_CHANGE_STATES: Record<Exclude<AccessChange['state'], 'proposed'>, () => string> = {
  executing: () => m['notifications.access_plan_executing'](),
  completed: () => m['notifications.access_plan_completed'](),
  failed: () => m['notifications.access_plan_failed'](),
  expired: () => m['notifications.access_plan_expired'](),
  rejected: () => m['notifications.access_plan_rejected'](),
  stale: () => m['notifications.access_plan_stale'](),
};

/** Plain text, without bold markers: a path or a name may hold `**` itself. */
function buildAccessChangeMessage(accessChange: AccessChange | undefined): string {
  if (!accessChange) return m['access_plan.title_generic']();
  const title = accessChangeTitle(accessChange);
  if (accessChange.state === 'proposed') return m['notifications.access_plan_pending']({ title });
  return m['notifications.access_plan_state']({ state: ACCESS_CHANGE_STATES[accessChange.state](), title });
}

/** The second line of a row: when it happened, and for a waiting proposal whose it is and until when it can be approved. */
export function notificationMeta(notification: Notification): string {
  const { createdAt } = notification;
  const accessChange = accessChangeOf(notification);
  if (!accessChange) return formatRelativeTime(createdAt);
  const when =
    accessChange.state === 'proposed' ? m['notifications.access_plan_until']({ at: formatPlanTime(accessChange.expiresAt) }) : formatRelativeTime(createdAt);
  return `${m['access_plan.by_you']()} · ${when}`;
}

/**
 * Split a notification message into alternating plain / bold runs. The
 * message templates wrap the page name and the action verb in `**...**`
 * markers (a markdown-bold convention the translators control per locale,
 * one matched pair each); odd-indexed split results are the marked (bold)
 * runs, which the UI renders as `<strong>`.
 */
export function splitMessageSegments(message: string): Array<{ text: string; bold: boolean }> {
  return message
    .split('**')
    .map((text, i) => ({ text, bold: i % 2 === 1 }))
    .filter((segment) => segment.text.length > 0);
}

export function resolveActionLabel(action: Exclude<Notification['action'], 'ACCESS_CHANGE'>): string {
  switch (action) {
    case 'COMMENT':
      return m['notifications.action_comment']();
    case 'LIKE':
      return m['notifications.action_like']();
    case 'MENTION':
      return m['notifications.action_mention']();
    case 'UPDATE':
      return m['notifications.action_update']();
    case 'FEED':
      return m['notifications.action_feed']();
    case 'FEED_PAUSED':
      return m['notifications.action_feed_paused']();
    default: {
      // Exhaustiveness check — if a new NotificationAction is added to
      // the contract but this switch isn't updated, TS will fail to
      // narrow `_unreachable` to `never` and flag the missing case.
      const _unreachable: never = action;
      return _unreachable;
    }
  }
}

/**
 * Returns true when the notification has not been opened by the user yet.
 * UNREAD: never seen in any list. UNOPENED: seen in a list but not opened.
 * OPENED: viewed (target page navigated to).
 * A proposal that no longer waits for approval is never marked.
 */
export function isUnopenedNotification(notification: Notification): boolean {
  if (notification.targetModel === 'AccessChangePlan' && notification.accessChange?.state !== 'proposed') return false;
  return notification.status === 'UNREAD' || notification.status === 'UNOPENED';
}
