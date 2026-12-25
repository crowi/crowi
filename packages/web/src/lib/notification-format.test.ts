// @vitest-environment node
import * as m from '@paraglide/messages.js';
import { describe, expect, it } from 'vitest';
import { makeNotification, REDACTED_NOTIFICATION_TARGET } from '@/lib/test-utils/factories';
import { buildNotificationMessage } from './notification-format';

describe('buildNotificationMessage', () => {
  it('names the page by its short path segment for an ordinary target', () => {
    const message = buildNotificationMessage(makeNotification({ target: { _id: 'page-1', path: '/docs/guide/secret-plans', status: 'published' } }));
    expect(message).toContain('secret-plans');
    expect(message).not.toContain(m['notifications.redacted_page']());
  });

  it('renders the fixed redacted-page label for a redacted target', () => {
    for (const action of ['COMMENT', 'LIKE', 'MENTION', 'UPDATE'] as const) {
      const message = buildNotificationMessage(makeNotification({ action, target: REDACTED_NOTIFICATION_TARGET }));
      expect(message).toContain(m['notifications.redacted_page']());
      // The actor is still named, so the row keeps saying who did something.
      expect(message).toContain('Alice');
    }
  });
});

describe('buildNotificationMessage — deleted actors', () => {
  const gone = { _id: 'u-gone', username: '', name: '', email: '', createdAt: '2026-05-01T00:00:00.000Z', deleted: true as const };

  it('names a deleted first actor with the shared label, alone and among others', () => {
    const alone = buildNotificationMessage(makeNotification({ actionUsers: [gone] }));
    expect(alone).toContain(m['users.deleted_user']());
    const several = buildNotificationMessage(makeNotification({ actionUsers: [gone, { ...gone, _id: 'u-gone-2' }] }));
    expect(several).toContain(m['users.deleted_user']());
    expect(several).toContain('1');
  });
});
