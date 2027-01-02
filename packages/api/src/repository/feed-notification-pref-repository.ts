import type { FeedPosition } from 'src/service/feed-cursor';

export type FeedNotificationPrefRecord = Readonly<{
  id: string;
  userId: string;
  feedId: string;
  enabled: boolean;
  enabledAt: Date | null;
  cursor: FeedPosition | null;
  lastNotifiedAt: Date | null;
}>;

export type FeedNotificationPrefRepository = Readonly<{
  findByUserAndFeed: (userId: string, feedId: string) => Promise<FeedNotificationPrefRecord | null>;
  /** Turning on stamps `enabledAt` and drops the cursor; sending the current value again changes nothing. */
  setEnabled: (input: { userId: string; feedId: string; enabled: boolean; now: Date }) => Promise<void>;
  /** The enabled rows of one feed in `_id` order. */
  findEnabledByFeed: (feedId: string) => Promise<readonly FeedNotificationPrefRecord[]>;
  listEnabledFeedIds: () => Promise<readonly string[]>;
  /** Moves the cursor only while it is still `from`. */
  advanceCursor: (input: { userId: string; feedId: string; from: FeedPosition | null; to: FeedPosition }) => Promise<boolean>;
  markNotified: (input: { userId: string; feedId: string; at: Date }) => Promise<void>;
  removeByFeed: (feedId: string) => Promise<void>;
}>;
