// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { NotificationActionEnum } from '@crowi/api-contract';
import { makeFeedNotification } from '@/lib/test-utils/factories';
import { resolveNotificationHref } from './notification-href';
import { SCROLL_TARGETS } from './scroll-to-section';

describe('resolveNotificationHref', () => {
  const target = { _id: 'page-id', path: '/foo/bar' };

  it('appends the comments-section hash for COMMENT notifications', () => {
    const href = resolveNotificationHref({ targetModel: 'Page', action: NotificationActionEnum.COMMENT, target });
    expect(href).toBe(`/foo/bar#${SCROLL_TARGETS.COMMENTS}`);
  });

  it('returns the bare target path for LIKE notifications', () => {
    const href = resolveNotificationHref({ targetModel: 'Page', action: NotificationActionEnum.LIKE, target });
    expect(href).toBe('/foo/bar');
  });

  it('returns the bare target path for MENTION notifications', () => {
    const href = resolveNotificationHref({ targetModel: 'Page', action: NotificationActionEnum.MENTION, target });
    expect(href).toBe('/foo/bar');
  });

  it('returns null for a redacted target and the page href otherwise', () => {
    const redacted = { _id: '', path: '' };
    expect(resolveNotificationHref({ targetModel: 'Page', action: NotificationActionEnum.COMMENT, target: redacted })).toBeNull();
    expect(resolveNotificationHref({ targetModel: 'Page', action: NotificationActionEnum.LIKE, target: redacted })).toBeNull();
    expect(resolveNotificationHref({ targetModel: 'Page', action: NotificationActionEnum.MENTION, target: redacted })).toBeNull();
    // A real target keeps producing its href, so `null` is not a general fallback.
    expect(resolveNotificationHref({ targetModel: 'Page', action: NotificationActionEnum.LIKE, target })).toBe('/foo/bar');
  });

  it('opens a feed, its notification settings when paused, and nothing for a feed the reader cannot see', () => {
    const feed = makeFeedNotification();
    expect(resolveNotificationHref(feed)).toBe('/_feeds/feed-1');
    expect(resolveNotificationHref({ ...feed, action: 'FEED_PAUSED' })).toBe('/_feeds/feed-1/notify');
    expect(resolveNotificationHref({ ...feed, target: { _id: '', name: '' } })).toBeNull();
  });
});
