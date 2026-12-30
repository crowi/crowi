import type { AccessChangeNotification, FeedNotification, Notification, PageNotification } from '@crowi/api-contract';
import { NotificationActionEnum } from '@crowi/api-contract';
import { pagePathToHref } from './page-path';
import { SCROLL_TARGETS } from './scroll-to-section';

/**
 * The API replaces the target of a notification the reader may no longer
 * open (the page became unreadable or was deleted) with an empty page
 * reference. The empty `_id` is the marker: a real page always has one.
 */
export function isRedactedNotificationTarget(target: Pick<Notification['target'], '_id'>): boolean {
  return target._id === '';
}

/**
 * Build the in-app href to navigate to when a notification is opened.
 * COMMENT notifications append the comments-section hash so the page
 * scrolls straight to the discussion that triggered the notification;
 * other actions land on the page top as before. The hash uses the same
 * `SCROLL_TARGETS.COMMENTS` id the comments heading renders with, so
 * page-body's hash-watching MutationObserver picks it up once the
 * AST has rendered. A feed notification opens the feed's reading screen,
 * or its notification settings when the delivery was paused.
 *
 * A permission-change proposal (`accessChange`) leads to its review screen.
 * Its target has the redacted shape, so it is looked at first.
 *
 * Returns `null` for a redacted target (`_id === ''`, see `isRedactedNotificationTarget`):
 * the page or feed is not one the reader may open, and an empty path must not be
 * turned into a link to the root page.
 */
export function resolveNotificationHref(
  notification:
    | Pick<PageNotification, 'targetModel' | 'action' | 'target'>
    | Pick<FeedNotification, 'targetModel' | 'action' | 'target'>
    | Pick<AccessChangeNotification, 'targetModel' | 'action' | 'target' | 'accessChange'>,
): string | null {
  if (notification.targetModel === 'AccessChangePlan') return notification.accessChange ? `/_access-change-plans/${notification.accessChange.planId}` : null;
  if (isRedactedNotificationTarget(notification.target)) return null;
  if (notification.targetModel === 'Feed') {
    const href = `/_feeds/${encodeURIComponent(notification.target._id)}`;
    return notification.action === NotificationActionEnum.FEED_PAUSED ? `${href}/notify` : href;
  }
  const href = pagePathToHref(notification.target.path);
  if (notification.action === NotificationActionEnum.COMMENT) {
    return `${href}#${SCROLL_TARGETS.COMMENTS}`;
  }
  return href;
}
