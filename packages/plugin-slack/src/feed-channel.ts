import type { FeedChannel, FeedChannelDirectory, FeedDigestFailureCode, PluginLogger } from '@crowi/plugin-api';
import { mapSlackSendError } from './feed-digest';
import { botUserId, inspectChannelInfo, listPrivateChannelsForUser, listPublicChannels, lookupSlackUserIdByEmail } from './slack-client';

/** The send mapping, except that a list has no destination to be unavailable. */
export function mapSlackListError(error: unknown): FeedDigestFailureCode {
  const { code } = mapSlackSendError(error);
  return code === 'channel-unavailable' ? 'rejected' : code;
}

/** Slack's own trouble or setup, which says nothing about the channel asked for. */
const isSlackFailure = (code: FeedDigestFailureCode): boolean => code === 'not-configured' || code === 'rate-limited' || code === 'transient';

type ViewerPrivateResult =
  | Readonly<{ kind: 'ok'; channels: readonly FeedChannel[]; truncatedCode: 'rate-limited' | 'unsupported' | null }>
  | Readonly<{ kind: 'none'; state: 'no-email' | 'no-slack-user' }>
  | Readonly<{ kind: 'failed'; state: 'app-update-needed' | 'unavailable'; code: FeedDigestFailureCode }>;

export function createSlackFeedChannelDirectory({ log }: { log: PluginLogger }): FeedChannelDirectory {
  /** The private channels the viewer shares with the app. Never throws; the address is not logged. */
  const viewerPrivateChannels = async (viewerEmail: string | null): Promise<ViewerPrivateResult> => {
    if (viewerEmail === null) return { kind: 'none', state: 'no-email' };
    try {
      const userId = await lookupSlackUserIdByEmail(viewerEmail);
      if (userId === null || userId === (await botUserId())) return { kind: 'none', state: 'no-slack-user' };
      const { channels, truncatedBy } = await listPrivateChannelsForUser(userId);
      return { kind: 'ok', channels, truncatedCode: truncatedBy === 'limit' ? 'unsupported' : truncatedBy };
    } catch (error) {
      const code = mapSlackListError(error);
      log.warn('slack private channel list failed', { code });
      return { kind: 'failed', state: code === 'unsupported' ? 'app-update-needed' : 'unavailable', code };
    }
  };

  return {
    listChannels: async ({ viewerEmail }) => {
      let listed: Awaited<ReturnType<typeof listPublicChannels>>;
      try {
        listed = await listPublicChannels();
      } catch (error) {
        const code = mapSlackListError(error);
        log.warn('slack channel list failed', { code });
        return { ok: false, code };
      }
      const own = await viewerPrivateChannels(viewerEmail);
      return {
        ok: true,
        channels: [...listed.channels, ...(own.kind === 'ok' ? own.channels : [])],
        truncated: listed.truncated || (own.kind === 'ok' && own.truncatedCode !== null),
        privateChannels: own.kind === 'ok' ? 'included' : own.state,
      };
    },

    resolveChannel: async ({ id, viewerEmail }) => {
      const notSelectable = { ok: false, code: 'not-selectable' } as const;
      let info: Awaited<ReturnType<typeof inspectChannelInfo>>;
      try {
        info = await inspectChannelInfo(id);
      } catch (error) {
        // Anything that is not Slack's own trouble reads as "cannot be chosen", so that an id cannot be probed.
        const code = mapSlackListError(error);
        log.warn('slack channel lookup failed', { code });
        return isSlackFailure(code) ? { ok: false, code } : notSelectable;
      }
      if (info.isIm || info.isMpim || info.name === '' || info.isArchived) return notSelectable;
      if (!info.isPrivate) return { ok: true, channel: { id, name: info.name, isMember: info.isMember, isPrivate: false } };
      const own = await viewerPrivateChannels(viewerEmail);
      if (own.kind === 'none') return notSelectable;
      if (own.kind === 'failed') return isSlackFailure(own.code) ? { ok: false, code: own.code } : notSelectable;
      const channel = own.channels.find((candidate) => candidate.id === id);
      if (channel) return { ok: true, channel };
      // A cut-off list cannot say the channel is not there.
      return own.truncatedCode ? { ok: false, code: own.truncatedCode } : notSelectable;
    },

    inspectChannel: async ({ id }) => {
      try {
        const info = await inspectChannelInfo(id);
        if (info.name === '') return { ok: false, code: 'rejected' };
        return { ok: true, channel: { id, name: info.name, isMember: info.isPrivate || info.isMember, isPrivate: info.isPrivate } };
      } catch (error) {
        const code = mapSlackListError(error);
        log.warn('slack channel lookup failed', { code });
        return { ok: false, code };
      }
    },
  };
}
