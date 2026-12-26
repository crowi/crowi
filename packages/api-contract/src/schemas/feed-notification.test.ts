import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  FEED_NOTIFICATION_LIMITS,
  FeedSlackChannelSchema,
  FeedSlackChannelViewSchema,
  UpdateFeedCrowiNotificationRequestSchema,
  UpdateFeedSlackNotificationRequestSchema,
} from './feed-notification';

const parse = (value: unknown) => UpdateFeedSlackNotificationRequestSchema.safeParse(value);
const pathsOf = (value: unknown) => {
  const result = parse(value);
  assert.equal(result.success, false);
  return result.success ? [] : result.error.issues.map((issue) => issue.path[0]);
};
const channel = { id: 'C0123456' };

describe('schemas/feed-notification', () => {
  it('accepts HH:MM only', () => {
    for (const timeOfDay of ['00:00', '09:30', '23:59']) assert.ok(parse({ timeOfDay }).success);
    for (const timeOfDay of ['24:00', '9:00', '09:60', '09:00:00']) assert.deepEqual(pathsOf({ timeOfDay }), ['timeOfDay']);
  });

  it('accepts IANA zone names only', () => {
    for (const timeZone of ['UTC', 'Asia/Tokyo', 'America/New_York']) assert.ok(parse({ timeZone }).success);
    for (const timeZone of ['', 'Mars/Olympus', 'x'.repeat(65)]) assert.ok(pathsOf({ timeZone }).every((key) => key === 'timeZone'));
  });

  it('takes a channel by id only', () => {
    assert.ok(parse({ channel }).success);
    assert.ok(parse({ channel: null }).success);
    const bad = [{ id: 'D0123456' }, { id: `C${'A'.repeat(FEED_NOTIFICATION_LIMITS.maxChannelIdLength)}` }, { ...channel, name: 'daily' }];
    for (const value of bad) assert.ok(pathsOf({ channel: value }).every((key) => key === 'channel'));
  });

  it('bounds the stored channel', () => {
    const stored = { id: 'C0123456', name: 'daily', isPrivate: false };
    assert.ok(FeedSlackChannelSchema.safeParse(stored).success);
    for (const value of [
      { ...stored, name: '' },
      { ...stored, name: 'a\u0007' },
      { ...stored, name: 'a'.repeat(FEED_NOTIFICATION_LIMITS.maxChannelNameLength + 1) },
      { id: stored.id, name: stored.name },
      { ...stored, extra: true },
    ]) {
      assert.equal(FeedSlackChannelSchema.safeParse(value).success, false);
    }
  });

  it('shows a channel with its id and name hidden or not', () => {
    for (const value of [
      { id: null, name: null, isPrivate: true },
      { id: 'C0123456', name: 'daily', isPrivate: false },
    ]) {
      assert.ok(FeedSlackChannelViewSchema.safeParse(value).success);
    }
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
