import type { Notification } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeFeedNotification, makeNotification, REDACTED_NOTIFICATION_TARGET } from '@/lib/test-utils/factories';
import { avatarImageMockModule, nextNavigationMockModule } from '@/lib/test-utils/mocks';

const { push, scrollToSectionWhenReady, mutateAsync, listState } = vi.hoisted(() => ({
  push: vi.fn(),
  scrollToSectionWhenReady: vi.fn(),
  mutateAsync: vi.fn(),
  listState: { notifications: [] as Notification[], unreadCount: 1 },
}));

vi.mock('next/navigation', () => nextNavigationMockModule({ push }));
vi.mock('@/lib/scroll-to-section', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/scroll-to-section')>()),
  scrollToSectionWhenReady,
}));
vi.mock('@/lib/use-page-title', () => ({ usePageTitle: vi.fn() }));
vi.mock('@/lib/use-notifications', () => ({
  useUnreadCount: () => ({ data: listState.unreadCount }),
  useNotificationsInfinite: () => ({
    data: { pages: [{ notifications: listState.notifications, pager: { prev: null, next: null, offset: 0 } }] },
    isLoading: false,
    error: null,
    fetchNextPage: vi.fn(),
    hasNextPage: false,
    isFetchingNextPage: false,
  }),
  useMarkAllAsRead: () => ({ mutate: vi.fn(), isPending: false }),
  useOpenNotification: () => ({ mutateAsync }),
}));
vi.mock('@/components/ui/avatar', async (importOriginal) => avatarImageMockModule(await importOriginal<typeof import('@/components/ui/avatar')>()));

import { SCROLL_TARGETS } from '@/lib/scroll-to-section';
import { NotificationList } from './notification-list';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  listState.unreadCount = 1;
});

/**
 * Click the row whose text matches and wait for the click handler to run to its end. The handler has no visible
 * end state, so the open mutation being awaited and one more macrotask stand in for it: any navigation or scroll
 * it were going to make follows the awaited mutation within the same task. `opened` is what the open request
 * answers with (an Error makes it fail); it defaults to the row as listed.
 */
async function clickRow(notification: Notification, rowText: string, opened: Notification | Error = notification) {
  listState.notifications = [notification];
  mutateAsync.mockImplementation(async () => {
    if (opened instanceof Error) throw opened;
    return opened;
  });
  render(<NotificationList />);
  fireEvent.click(screen.getByText(rowText));
  await waitFor(() => expect(mutateAsync).toHaveBeenCalledWith(notification._id));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('NotificationList — opening a notification', () => {
  it('marks a redacted notification opened without navigating or scrolling', async () => {
    // COMMENT is the action that scrolls to the comments section after navigating, so both must stay put.
    for (const action of ['LIKE', 'COMMENT'] as const) {
      await clickRow(makeNotification({ _id: `redacted-${action}`, action, target: REDACTED_NOTIFICATION_TARGET }), m['notifications.redacted_page']());

      expect(mutateAsync, action).toHaveBeenCalledWith(`redacted-${action}`);
      expect(push, action).not.toHaveBeenCalled();
      expect(scrollToSectionWhenReady, action).not.toHaveBeenCalled();

      cleanup();
      vi.clearAllMocks();
    }
  });

  it('follows the open response rather than the row the list showed', async () => {
    const listed = makeNotification();

    await clickRow(listed, 'guide', { ...listed, status: 'OPENED', target: REDACTED_NOTIFICATION_TARGET });

    expect(mutateAsync).toHaveBeenCalledWith(listed._id);
    expect(push).not.toHaveBeenCalled();
    expect(scrollToSectionWhenReady).not.toHaveBeenCalled();
  });

  it('navigates by the row as listed when the open request fails', async () => {
    await clickRow(makeNotification(), 'guide', new Error('Failed to open notification'));

    expect(push).toHaveBeenCalledWith(`/docs/guide#${SCROLL_TARGETS.COMMENTS}`, { scroll: false });
    expect(scrollToSectionWhenReady).toHaveBeenCalledWith(SCROLL_TARGETS.COMMENTS);
  });

  it('opens the feed of a feed notification, and nothing when it is redacted', async () => {
    const feed = makeFeedNotification();
    await clickRow(feed, 'Daily reports');
    expect(push).toHaveBeenCalledWith('/_feeds/feed-1', { scroll: true });
    expect(scrollToSectionWhenReady).not.toHaveBeenCalled();

    cleanup();
    vi.clearAllMocks();
    await clickRow({ ...feed, target: { _id: '', name: '' } }, m['notifications.message_feed_redacted']());
    expect(push).not.toHaveBeenCalled();
  });

  it('navigates to the page and scrolls to the comments for an ordinary COMMENT notification', async () => {
    await clickRow(makeNotification(), 'guide');

    expect(push).toHaveBeenCalledWith(`/docs/guide#${SCROLL_TARGETS.COMMENTS}`, { scroll: false });
    expect(scrollToSectionWhenReady).toHaveBeenCalledWith(SCROLL_TARGETS.COMMENTS);
  });
});

describe('NotificationList — mark all as read', () => {
  it('is available while a listed row is still highlighted, even with nothing unread', () => {
    listState.unreadCount = 0;
    for (const [status, disabled] of [
      ['UNOPENED', false],
      ['OPENED', true],
    ] as const) {
      listState.notifications = [makeNotification({ status })];
      render(<NotificationList />);
      expect(screen.getByRole<HTMLButtonElement>('button', { name: m['notifications.mark_all_read']() }).disabled, status).toBe(disabled);
      cleanup();
    }
  });
});
