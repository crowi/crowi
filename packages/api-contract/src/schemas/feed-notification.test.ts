import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { FEED_NOTIFICATION_LIMITS, UpdateFeedCrowiNotificationRequestSchema, UpdateFeedSlackNotificationRequestSchema } from './feed-notification';

const parse = (value: unknown) => UpdateFeedSlackNotificationRequestSchema.safeParse(value);
const pathsOf = (value: unknown) => {
  const result = parse(value);
  assert.equal(result.success, false);
  return result.success ? [] : result.error.issues.map((issue) => issue.path[0]);
};
const channel = { id: 'C0123456', name: 'daily' };

describe('schemas/feed-notification', () => {
  it('accepts HH:MM only', () => {
    for (const timeOfDay of ['00:00', '09:30', '23:59']) assert.ok(parse({ timeOfDay }).success);
    for (const timeOfDay of ['24:00', '9:00', '09:60', '09:00:00']) assert.deepEqual(pathsOf({ timeOfDay }), ['timeOfDay']);
  });

  it('accepts IANA zone names only', () => {
    for (const timeZone of ['UTC', 'Asia/Tokyo', 'America/New_York']) assert.ok(parse({ timeZone }).success);
    for (const timeZone of ['', 'Mars/Olympus', 'x'.repeat(65)]) assert.ok(pathsOf({ timeZone }).every((key) => key === 'timeZone'));
  });

  it('bounds the channel', () => {
    assert.ok(parse({ channel }).success);
    assert.ok(parse({ channel: null }).success);
    const bad = [
      { id: 'D0123456', name: 'a' },
      { id: `C${'A'.repeat(FEED_NOTIFICATION_LIMITS.maxChannelIdLength)}`, name: 'a' },
      { id: 'C0123456', name: '' },
      { id: 'C0123456', name: 'a\u0007' },
      { id: 'C0123456', name: 'a'.repeat(FEED_NOTIFICATION_LIMITS.maxChannelNameLength + 1) },
      { ...channel, extra: true },
    ];
    for (const value of bad) assert.ok(pathsOf({ channel: value }).every((key) => key === 'channel'));
  });

  it('refuses unknown keys, resume, unknown enum values and enabling without a channel', () => {
    for (const value of [{ resume: true }, { nope: 1 }]) assert.equal(parse(value).success, false);
    for (const key of ['timing', 'content', 'pageScope']) assert.deepEqual(pathsOf({ [key]: 'nope' }), [key]);
    assert.deepEqual(pathsOf({ enabled: true, channel: null }), ['channel']);
    assert.ok(parse({ enabled: true }).success);
    assert.ok(parse({ enabled: false, channel: null }).success);
  });

  it('takes exactly { enabled } for the Crowi switch', () => {
    assert.ok(UpdateFeedCrowiNotificationRequestSchema.safeParse({ enabled: true }).success);
    for (const value of [{}, { enabled: 'yes' }, { enabled: true, extra: 1 }]) {
      assert.equal(UpdateFeedCrowiNotificationRequestSchema.safeParse(value).success, false);
    }
  });
});
