import type { FeedChannelDirectory, FeedDigestFailureCode, PluginLogger } from '@crowi/plugin-api';
import { mapSlackSendError } from './feed-digest';
import { listPublicChannels } from './slack-client';

/** The send mapping, except that a list has no destination to be unavailable. */
export function mapSlackListError(error: unknown): FeedDigestFailureCode {
  const { code } = mapSlackSendError(error);
  return code === 'channel-unavailable' ? 'rejected' : code;
}

export function createSlackFeedChannelDirectory({ log }: { log: PluginLogger }): FeedChannelDirectory {
  return {
    listChannels: async () => {
      try {
        return { ok: true, channels: await listPublicChannels() };
      } catch (error) {
        const code = mapSlackListError(error);
        log.warn('slack channel list failed', { code });
        return { ok: false, code };
      }
    },
  };
}
