import type { FeedDigestFailureCode } from './feed-digest';

export interface FeedChannel {
  readonly id: string;
  /** Without the leading `#`. */
  readonly name: string;
  /** Whether the app is in the channel. It cannot post to a public channel it has not joined. */
  readonly isMember: boolean;
}

export type FeedChannelListResult =
  /** `truncated`: the directory holds more channels than it returned. */
  Readonly<{ ok: true; channels: readonly FeedChannel[]; truncated: boolean }> | Readonly<{ ok: false; code: FeedDigestFailureCode }>;

export interface FeedChannelDirectory {
  /** The channels a digest can be addressed to. Return the outcome instead of throwing. */
  listChannels(): Promise<FeedChannelListResult>;
}

export interface FeedChannelRegistry {
  register(target: string, directory: FeedChannelDirectory): void;
}
