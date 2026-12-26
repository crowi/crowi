import type { Notification } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
vi.mock('@/lib/use-notifications', () => ({
  useUnreadCount: () => ({ data: listState.unreadCount }),
  useNotifications: () => ({ data: { notifications: listState.notifications }, isLoading: false }),
  useMarkAllAsRead: () => ({ mutate: vi.fn(), isPending: false }),
  useOpenNotification: () => ({ mutateAsync }),
}));
vi.mock('@/components/ui/avatar', async (importOriginal) => avatarImageMockModule(await importOriginal<typeof import('@/components/ui/avatar')>()));

import { SCROLL_TARGETS } from '@/lib/scroll-to-section';
import { NotificationBell } from './notification-bell';

beforeEach(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  // Radix dropdown primitives call these in jsdom, which lacks them.
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.setPointerCapture ??= () => {};
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  listState.unreadCount = 1;
});

/**
 * Opens the bell dropdown, click the row whose text matches, and wait until the click handler has run to its end.
 * `opened` is what the open request answers with (an Error makes it fail); it defaults to the row as listed.
 */
async function clickRow(notification: Notification, rowText: string, opened: Notification | Error = notification) {
  listState.notifications = [notification];
  mutateAsync.mockImplementation(async () => {
    if (opened instanceof Error) throw opened;
    return opened;
  });
  render(<NotificationBell />);
  // Radix opens the menu on pointerdown; jsdom needs an explicit PointerEvent.
  fireEvent.pointerDown(screen.getByLabelText(m['header.notifications_aria']()), { button: 0, ctrlKey: false, pointerType: 'mouse' });
  fireEvent.click(await screen.findByText(rowText));
  await waitFor(() => expect(mutateAsync).toHaveBeenCalledWith(notification._id));
  // The handler closes the menu right after marking the notification opened, and navigates (if it ever does)
  // in the same tick, so once the menu is gone there is nothing left that could still call push or scroll.
  await waitFor(() => expect(screen.queryByText(rowText)).not.toBeInTheDocument());
}

describe('NotificationBell — opening a notification', () => {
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

  it('lists a feed notification and opens its feed', async () => {
    await clickRow(makeFeedNotification(), 'Daily reports');

    expect(push).toHaveBeenCalledWith('/_feeds/feed-1', { scroll: true });
    expect(scrollToSectionWhenReady).not.toHaveBeenCalled();
  });

  it('navigates to the page and scrolls to the comments for an ordinary COMMENT notification', async () => {
    await clickRow(makeNotification(), 'guide');

    expect(push).toHaveBeenCalledWith(`/docs/guide#${SCROLL_TARGETS.COMMENTS}`, { scroll: false });
    expect(scrollToSectionWhenReady).toHaveBeenCalledWith(SCROLL_TARGETS.COMMENTS);
  });
});

describe('NotificationBell — mark all as read', () => {
  it('is available while a listed row still shows the dot, even with nothing unread', async () => {
    listState.unreadCount = 0;
    for (const [status, disabled] of [
      ['UNOPENED', false],
      ['OPENED', true],
    ] as const) {
      listState.notifications = [makeNotification({ status })];
      render(<NotificationBell />);
      fireEvent.pointerDown(screen.getByLabelText(m['header.notifications_aria']()), { button: 0, ctrlKey: false, pointerType: 'mouse' });
      const button = await screen.findByText<HTMLButtonElement>(m['notifications.mark_all_read']());
      expect(button.disabled, status).toBe(disabled);
      cleanup();
    }
  });
});
