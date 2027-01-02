import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { NotificationsFeedChangedMessageSchema, NotificationsServerMessageSchema } from './notification';

const accepts = (message: unknown) => NotificationsServerMessageSchema.safeParse(message).success;

describe('notifications server message', () => {
  it('accepts both signals', () => {
    assert.ok(accepts({ type: 'changed' }));
    assert.ok(accepts({ type: 'feed-changed', feedId: 'a'.repeat(24) }));
  });

  it('refuses a feed signal without a string id or with anything more, and an unknown type', () => {
    assert.ok(!accepts({ type: 'feed-changed' }));
    assert.ok(!accepts({ type: 'feed-changed', feedId: 1 }));
    assert.ok(!accepts({ type: 'other' }));
    assert.ok(!NotificationsFeedChangedMessageSchema.safeParse({ type: 'feed-changed', feedId: 'a', name: 'secret' }).success);
    assert.ok(!accepts({ type: 'feed-changed', feedId: 'a', name: 'secret' }));
  });
});
