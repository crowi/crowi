import type { FeedNotificationSettingsResponse } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { describe, expect, it } from 'vitest';
import { buildSlackPatch, feedNotifyFormOf, filterSlackChannels, slackFailureMessage, slackSummaryText, testSendFailureMessage } from './feed-notify';

const settings: FeedNotificationSettingsResponse = {
  feedId: 'feed-1',
  owner: { id: 'u1', name: 'Alice' },
  messageLocale: 'en',
  canEdit: true,
  slack: {
    available: true,
    enabled: false,
    channel: null,
    timing: 'daily',
    timeOfDay: '09:00',
    timeZone: 'UTC',
    content: 'title_and_excerpt',
    pageScope: 'everyone',
  },
  crowi: { enabled: false },
};
const initial = feedNotifyFormOf(settings);
const channel = { id: 'C0123456', name: 'dev', isPrivate: false };
const enable = { enabling: true, browserZone: 'Asia/Tokyo' };

describe('buildSlackPatch', () => {
  it('sends nothing when no Slack field changed, even if the Crowi switch did', () => {
    expect(buildSlackPatch(initial, { ...initial, crowiEnabled: true }, enable)).toBeNull();
  });

  it('sends only the changed fields, without a zone when not turning Slack on', () => {
    expect(buildSlackPatch(initial, { ...initial, timeOfDay: '10:30', content: 'title_only' }, { ...enable, enabling: false })).toEqual({
      timeOfDay: '10:30',
      content: 'title_only',
    });
  });

  it("adds the browser's zone when turning Slack on at the UTC default", () => {
    expect(buildSlackPatch(initial, { ...initial, enabled: true, channel }, enable)).toEqual({
      enabled: true,
      channel: { id: channel.id },
      timeZone: 'Asia/Tokyo',
    });
  });

  it('names a channel by id only, and sends none when the id is unchanged', () => {
    expect(buildSlackPatch(initial, { ...initial, channel: null }, { ...enable, enabling: false })).toBeNull();
    const stored = { ...initial, channel };
    expect(buildSlackPatch(stored, { ...stored, channel: { ...channel, name: 'renamed', isPrivate: true } }, { ...enable, enabling: false })).toBeNull();
    expect(buildSlackPatch(stored, { ...stored, channel: null }, { ...enable, enabling: false })).toEqual({ channel: null });
  });

  it.each([
    ['a stored zone', { ...initial, timeZone: 'Europe/Paris' }, 'Asia/Tokyo'],
    ['no browser zone', initial, undefined],
    ['a browser in UTC', initial, 'UTC'],
  ])('keeps the stored zone with %s', (_label, from, browserZone) => {
    expect(buildSlackPatch(from, { ...from, enabled: true }, { enabling: true, browserZone })).toEqual({ enabled: true });
  });
});

describe('filterSlackChannels', () => {
  const channels = Array.from({ length: 2000 }, (_, i) => ({ id: `C${i}`, name: `team-${i}`, isMember: true, isPrivate: false }));

  it('matches part of a name, ignoring case and a leading #', () => {
    expect(filterSlackChannels(channels, '#TEAM-1999').options.map((found) => found.name)).toEqual(['team-1999']);
  });

  it('gives at most fifty and says when there are more', () => {
    const all = filterSlackChannels(channels, '');
    expect(all.options).toHaveLength(50);
    expect(all.hasMore).toBe(true);
    expect(filterSlackChannels(channels.slice(0, 50), '').hasMore).toBe(false);
    expect(filterSlackChannels([], 'x')).toEqual({ options: [], hasMore: false });
  });
});

describe('slackSummaryText', () => {
  it('names a private channel to the owner, and only says it is private to others', () => {
    const timing = m['feeds.notify.summary_on_update']();
    const slack = { timing: 'on_update', timeOfDay: '09:00', channelPrivate: true } as const;
    expect(slackSummaryText({ ...slack, channelName: 'leads' })).toBe(m['feeds.notify.summary']({ channel: '#leads', timing }));
    expect(slackSummaryText({ ...slack, channelName: null })).toBe(m['feeds.notify.summary']({ channel: m['feeds.notify.summary_private_channel'](), timing }));
  });

  it.each([
    ['daily', () => m['feeds.notify.summary_daily']({ time: '9:00' })],
    ['weekly', () => m['feeds.notify.summary_weekly']({ time: '9:00' })],
    ['on_update', () => m['feeds.notify.summary_on_update']()],
  ] as const)('names the channel and the %s timing', (timing, words) => {
    expect(slackSummaryText({ channelName: 'dev', timing, timeOfDay: '09:00' })).toBe(m['feeds.notify.summary']({ channel: '#dev', timing: words() }));
  });
});

describe('failure copy', () => {
  it.each([
    ['not-configured', 'not_configured'],
    ['channel-unavailable', 'channel_unavailable'],
    ['rate-limited', 'rate_limited'],
    ['transient', 'transient'],
    ['rejected', 'rejected'],
    ['unsupported', 'unsupported'],
    ['attempts-exhausted', 'attempts_exhausted'],
    ['evaluation-unavailable', 'evaluation_unavailable'],
    ['definition-invalid', 'definition_invalid'],
  ] as const)('words %s', (code, key) => {
    expect(slackFailureMessage(code)).toBe(m[`feeds.notify.failure.${key}`]());
  });

  it.each(['something-new', 'toString', undefined, null])('falls back for %s', (code) => {
    expect(slackFailureMessage(code)).toBe(m['feeds.notify.failure.unknown']());
  });

  it('says a test failed and why', () => {
    expect(testSendFailureMessage('channel-unavailable')).toContain(m['feeds.notify.failure.channel_unavailable']());
  });
});
