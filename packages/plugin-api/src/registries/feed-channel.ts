import type { FeedDigestFailureCode } from './feed-digest';

export interface FeedChannel {
  readonly id: string;
  /** Without the leading `#`. */
  readonly name: string;
  /** Whether the app is in the channel. It cannot post to a public channel it has not joined. Always true for a private channel. */
  readonly isMember: boolean;
  /** A private channel the app is in. */
  readonly isPrivate: boolean;
}

/** Why private channels are, or are not, part of a list. */
export type FeedChannelPrivateChannels = 'included' | 'app-update-needed' | 'no-email' | 'no-slack-user' | 'unavailable';

export type FeedChannelListResult =
  /** `truncated`: the directory holds more channels than it returned. */
  | Readonly<{ ok: true; channels: readonly FeedChannel[]; truncated: boolean; privateChannels: FeedChannelPrivateChannels }>
  | Readonly<{ ok: false; code: FeedDigestFailureCode }>;

export type FeedChannelResolveResult = Readonly<{ ok: true; channel: FeedChannel }> | Readonly<{ ok: false; code: 'not-selectable' | FeedDigestFailureCode }>;

export type FeedChannelInspectResult = Readonly<{ ok: true; channel: FeedChannel }> | Readonly<{ ok: false; code: FeedDigestFailureCode }>;

/**
 * Return the outcome instead of throwing. `viewerEmail` is the confirmed address of the person asking, or null: private
 * channels are only offered to the member who shares them with the app. Never put it in a result, a log or an error.
 */
export interface FeedChannelDirectory {
  /** The channels a digest can be addressed to. */
  listChannels(input: { viewerEmail: string | null }): Promise<FeedChannelListResult>;
  /** The current name and visibility of a channel about to be saved, refused when the viewer may not choose it. */
  resolveChannel(input: { id: string; viewerEmail: string | null }): Promise<FeedChannelResolveResult>;
  /** The current name and visibility of a saved channel, checked before a send. Archived channels are reported too. */
  inspectChannel(input: { id: string }): Promise<FeedChannelInspectResult>;
}

export interface FeedChannelRegistry {
  register(target: string, directory: FeedChannelDirectory): void;
}
