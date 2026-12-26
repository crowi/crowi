import type { FeedChannelDirectory } from '@crowi/plugin-api';

import type { FeedNotificationRecord } from 'src/repository/feed-notification-repository';
import type { FeedRecord } from 'src/repository/feed-repository';

import { createFeedNotificationServices, type FeedNotificationDependencies } from './feed-notification';

const OWNER = '0'.repeat(23) + '1';
const FEED = '0'.repeat(23) + '2';

const channel = (id: string, name: string) => ({ id, name, isPrivate: false });

const settingsOf = (current: ReturnType<typeof channel>): FeedNotificationRecord => ({
  id: 'n1',
  feedId: FEED,
  enabled: false,
  channel: current,
  timing: 'daily',
  timeOfDay: '09:00',
  timeZone: 'UTC',
  content: 'title_and_excerpt',
  pageScope: 'everyone',
  enabledAt: null,
  scheduleChangedAt: null,
  cursor: null,
  lastSentAt: null,
  paused: null,
  consecutiveFailures: 0,
  consecutivePermanentFailures: 0,
  retryNotBefore: null,
  lastFailure: null,
  lastTestAt: null,
});

describe('turning a feed on while its channel is being replaced', () => {
  it('reads again, resolves the new channel and never writes the old one over it', async () => {
    let row = settingsOf(channel('C0000001', 'first'));
    const updateChannelPrivacy = jest.fn(async ({ channelId }: { channelId: string }) => {
      if (row.channel?.id === channelId) return true;
      return false;
    });
    const saveSettings = jest.fn(async () => row);
    const resolveChannel = jest.fn<ReturnType<FeedChannelDirectory['resolveChannel']>, [{ id: string }]>(async ({ id }) => {
      // Someone else saves another channel while Slack is being asked about the first one.
      if (id === 'C0000001') row = settingsOf(channel('C0000002', 'second'));
      return { ok: true, channel: { id, name: `live-${id}`, isMember: true, isPrivate: id === 'C0000002' } };
    });
    const services = createFeedNotificationServices({
      feeds: { findById: async () => ({ id: FEED, ownerId: OWNER, visibility: 'private' }) as FeedRecord },
      settings: { findByFeed: async () => row, updateChannelPrivacy, saveSettings } as never,
      prefs: { findByUserAndFeed: async () => null } as never,
      users: { findByIds: async () => [] },
      readUserLang: async () => null,
      getSlackDriver: () => null,
      getSlackChannelDirectory: () => ({ resolveChannel }) as unknown as FeedChannelDirectory,
      roleReader: { readViewerRoleIds: async () => [] },
    } as unknown as FeedNotificationDependencies);

    const result = await services.updateSlackSettings({ actorId: OWNER, feedId: FEED, request: { enabled: true }, viewerEmail: null, now: new Date() });

    expect(result.kind).toBe('ok');
    expect(resolveChannel.mock.calls.map(([input]) => input.id)).toEqual(['C0000001', 'C0000002']);
    expect(updateChannelPrivacy.mock.calls.map(([input]) => input.channelId)).toEqual(['C0000001', 'C0000002']);
    expect(saveSettings).toHaveBeenCalledTimes(1);
    expect(saveSettings.mock.calls[0]).toEqual([expect.objectContaining({ set: expect.not.objectContaining({ channel: expect.anything() }) })]);
  });
});
