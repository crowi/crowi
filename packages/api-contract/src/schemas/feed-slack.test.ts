import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { FeedSummarySchema } from './feed';
import { SlackChannelListReasonSchema, SlackChannelListResponseSchema } from './feed-slack';

describe('SlackChannelListResponseSchema', () => {
  const list = {
    available: true,
    reason: null,
    channels: [{ id: 'C0000001', name: 'general', isMember: true, isPrivate: false }],
    truncated: false,
    privateChannels: 'included',
  };

  it('accepts a list and a refusal', () => {
    assert.equal(SlackChannelListResponseSchema.safeParse(list).success, true);
    assert.equal(
      SlackChannelListResponseSchema.safeParse({ available: false, reason: 'unsupported', channels: [], truncated: false, privateChannels: 'unavailable' })
        .success,
      true,
    );
    assert.equal(SlackChannelListResponseSchema.safeParse({ ...list, truncated: true }).success, true);
  });

  it('refuses reasons outside the list and unknown keys', () => {
    assert.deepEqual(SlackChannelListReasonSchema.options, ['not-configured', 'unsupported', 'rate-limited', 'transient', 'rejected']);
    assert.equal(SlackChannelListResponseSchema.safeParse({ ...list, reason: 'channel-unavailable' }).success, false);
    assert.equal(SlackChannelListResponseSchema.safeParse({ ...list, extra: 1 }).success, false);
    assert.equal(SlackChannelListResponseSchema.safeParse({ ...list, truncated: undefined }).success, false);
    assert.equal(SlackChannelListResponseSchema.safeParse({ ...list, privateChannels: 'other' }).success, false);
    assert.equal(SlackChannelListResponseSchema.safeParse({ ...list, privateChannels: undefined }).success, false);
    assert.equal(SlackChannelListResponseSchema.safeParse({ ...list, channels: [{ ...list.channels[0], topic: 'x' }] }).success, false);
  });
});

describe('FeedSummary.slack', () => {
  const summary = {
    id: 'f1',
    owner: { id: 'u1', username: 'a', name: 'A' },
    name: 'Daily',
    description: null,
    visibility: 'private',
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
  };
  const parse = (slack: unknown) => FeedSummarySchema.safeParse({ ...summary, slack }).success;

  it('is a setting, null, or absent', () => {
    assert.equal(FeedSummarySchema.safeParse(summary).success, true);
    assert.equal(parse(null), true);
    assert.equal(parse({ channelName: null, timing: 'on_update', timeOfDay: '09:00' }), true);
    assert.equal(parse({ channelName: 'general', timing: 'daily', timeOfDay: '09:00' }), true);
    assert.equal(parse({ channelName: null, channelPrivate: true, timing: 'daily', timeOfDay: '09:00' }), true);
  });

  it('refuses an unknown timing or key', () => {
    assert.equal(parse({ channelName: 'general', timing: 'hourly', timeOfDay: '09:00' }), false);
    assert.equal(parse({ channelName: 'general', timing: 'daily', timeOfDay: '09:00', channelId: 'C1' }), false);
  });
});
