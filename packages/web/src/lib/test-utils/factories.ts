/**
 * Shared data factories for web unit tests.
 *
 * Keep factories here when the same fixture shape appears in 3 or more
 * test files. Two occurrences (makePage ×2, makeMeta ×2) follow the DAMP
 * principle and stay local — centralise on the 3rd copy.
 */

import type { AccessChangeNotification, Attachment, FeedNotification, NotificationAccessChange, Page, PageNotification } from '@crowi/api-contract';

/**
 * Build a minimal `Page` fixture (a list row: no revision, no grant).
 * The same shape is still written inline in page-list-item.test.tsx,
 * page-display-user.test.ts and user-subpages.test.tsx — prefer this one.
 * Give rows that share a list distinct `_id`s — list components key on it.
 */
export function makePage(overrides: Partial<Page> = {}): Page {
  return {
    _id: 'page-1',
    path: '/docs/example',
    commentCount: 0,
    createdAt: '2026-05-01T00:00:00.000Z',
    updatedAt: '2026-05-01T00:00:00.000Z',
    likerCount: 0,
    seenUsersCount: 0,
    isLiked: false,
    ...overrides,
  } as Page;
}

/**
 * Build a minimal `Attachment` fixture.  Centralised here because the same
 * definition appeared identically in:
 *   - attachment-detail-modal.test.tsx
 *   - attachment-list.test.tsx
 *   - attachment-usage-view.test.tsx
 */
export function makeAttachment(overrides: Partial<Attachment> = {}): Attachment {
  return {
    _id: 'att-1',
    page: 'page-1',
    creator: { _id: 'u1', username: 'alice', name: 'Alice', email: 'a@example.com', createdAt: '2026-01-01T00:00:00.000Z' },
    filePath: 'attachment/page-1/att-1.png',
    fileName: 'att-1.png',
    originalName: 'diagram.png',
    fileFormat: 'image/png',
    fileSize: 2048,
    createdAt: '2026-05-01T09:30:00.000Z',
    url: '/api/attachments/att-1',
    originalUrl: '/api/attachments/att-1/original',
    inUse: true,
    ...overrides,
  };
}

/**
 * The page reference the API serves for a notification whose target the
 * reader can no longer open (unreadable or deleted).
 */
export const REDACTED_NOTIFICATION_TARGET: PageNotification['target'] = { _id: '', path: '', status: null };

/**
 * Build a `Notification` fixture: a COMMENT by alice on `/docs/guide`.
 */
export function makeNotification(overrides: Partial<PageNotification> = {}): PageNotification {
  return {
    _id: 'n-1',
    user: 'recipient',
    targetModel: 'Page',
    target: { _id: 'page-1', path: '/docs/guide', status: 'published' },
    action: 'COMMENT',
    status: 'UNREAD',
    actionUsers: [{ _id: 'u-1', username: 'alice', name: 'Alice', email: 'alice@example.com', createdAt: '2026-05-01T00:00:00.000Z' }],
    createdAt: '2026-05-01T00:00:00.000Z',
    ...overrides,
  };
}

/**
 * Build a permission-change proposal `Notification` fixture: a Role waiting to be created.
 */
export function makeAccessChangeNotification(change: Partial<NotificationAccessChange> = {}): AccessChangeNotification {
  return {
    _id: 'n-plan-1',
    user: 'recipient',
    targetModel: 'AccessChangePlan',
    target: REDACTED_NOTIFICATION_TARGET,
    action: 'ACCESS_CHANGE',
    status: 'UNREAD',
    actionUsers: [],
    createdAt: '2026-05-01T00:00:00.000Z',
    accessChange: {
      planId: 'plan-1',
      kind: 'role.create',
      state: 'proposed',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      path: null,
      roleName: '経理',
      userName: null,
      userDeleted: false,
      ...change,
    },
  };
}

/**
 * Build a feed `Notification` fixture: three new pages in the feed "Daily reports".
 */
export function makeFeedNotification(overrides: Partial<FeedNotification> = {}): FeedNotification {
  return {
    _id: 'n-feed-1',
    user: 'recipient',
    targetModel: 'Feed',
    target: { _id: 'feed-1', name: 'Daily reports' },
    action: 'FEED',
    status: 'UNREAD',
    actionUsers: [],
    createdAt: '2026-05-01T00:00:00.000Z',
    itemCount: 3,
    truncated: false,
    ...overrides,
  };
}
