// @vitest-environment node
import * as m from '@paraglide/messages.js';
import { describe, expect, it } from 'vitest';
import { makeNotification, REDACTED_NOTIFICATION_TARGET } from '@/lib/test-utils/factories';
import { buildNotificationMessage, isUnopenedNotification, notificationMeta } from './notification-format';
import { resolveNotificationHref } from './notification-href';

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

describe('permission-change proposal rows', () => {
  type AccessChange = NonNullable<Parameters<typeof notificationMeta>[0]['accessChange']>;
  const row = (change: Partial<AccessChange> = {}) =>
    makeNotification({
      targetModel: 'AccessChangePlan',
      action: 'ACCESS_CHANGE',
      target: REDACTED_NOTIFICATION_TARGET,
      actionUsers: [],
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
    });

  it('says a waiting proposal waits, by its title, until when, and is marked unread', () => {
    const waiting = row();
    expect(buildNotificationMessage(waiting)).toBe(m['notifications.access_plan_pending']({ title: m['access_plan.title_role_create']({ role: '経理' }) }));
    expect(notificationMeta(waiting)).toContain(m['access_plan.by_you']());
    expect(isUnopenedNotification(waiting)).toBe(true);
  });

  it.each(['executing', 'completed', 'failed', 'expired', 'rejected', 'stale'] as const)('names the %s state and drops the unread mark', (state) => {
    const settled = row({ state });
    const title = m['access_plan.title_role_create']({ role: '経理' });
    expect(buildNotificationMessage(settled)).toBe(m['notifications.access_plan_state']({ state: m[`notifications.access_plan_${state}`](), title }));
    expect(isUnopenedNotification(settled)).toBe(false);
  });

  it('says only the kind when no name is told', () => {
    const hidden = { roleName: null };
    expect(buildNotificationMessage(row(hidden))).toContain(m['notifications.access_plan_role']());
    expect(buildNotificationMessage(row({ ...hidden, kind: 'page-policy.inherit' }))).toContain(m['notifications.access_plan_page']());
    expect(buildNotificationMessage(row({ ...hidden, kind: 'membership.add' }))).toContain(m['notifications.access_plan_membership']());
    expect(buildNotificationMessage(row({ ...hidden, kind: 'membership.add', userDeleted: true }))).toContain(m['users.deleted_user']());
  });

  it('leads to the review screen although the target is redacted', () => {
    expect(resolveNotificationHref(row({ state: 'completed' }))).toBe('/_access-change-plans/plan-1');
  });
});
