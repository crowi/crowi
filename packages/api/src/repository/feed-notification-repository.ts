import type { FeedNotificationContent, FeedNotificationPageScope, FeedNotificationTiming, FeedSlackChannel, FeedSlackFailureCode } from '@crowi/api-contract';

import type { FeedPosition } from 'src/service/feed-cursor';

export type FeedNotificationRecord = Readonly<{
  id: string;
  feedId: string;
  enabled: boolean;
  channel: FeedSlackChannel | null;
  timing: FeedNotificationTiming;
  timeOfDay: string;
  timeZone: string;
  content: FeedNotificationContent;
  pageScope: FeedNotificationPageScope;
  enabledAt: Date | null;
  scheduleChangedAt: Date | null;
  /** The newest page already delivered. */
  cursor: FeedPosition | null;
  lastSentAt: Date | null;
  paused: Readonly<{ reason: 'failed'; at: Date }> | null;
  consecutiveFailures: number;
  consecutivePermanentFailures: number;
  retryNotBefore: Date | null;
  lastFailure: Readonly<{ at: Date; code: FeedSlackFailureCode }> | null;
  lastTestAt: Date | null;
}>;

/** The fields a settings write may set; absent ones are left as they are. */
export type FeedNotificationSettingsWrite = Partial<
  Pick<
    FeedNotificationRecord,
    | 'enabled'
    | 'channel'
    | 'timing'
    | 'timeOfDay'
    | 'timeZone'
    | 'content'
    | 'pageScope'
    | 'enabledAt'
    | 'scheduleChangedAt'
    | 'cursor'
    | 'paused'
    | 'consecutiveFailures'
    | 'consecutivePermanentFailures'
    | 'retryNotBefore'
    | 'lastFailure'
  >
>;

export type FeedNotificationRepository = Readonly<{
  findByFeed: (feedId: string) => Promise<FeedNotificationRecord | null>;
  /** The rows of these feeds, in one read. Feeds without one are absent. */
  findByFeeds: (feedIds: readonly string[]) => Promise<readonly FeedNotificationRecord[]>;
  /** Writes only while `enabled` is still `expectedEnabled`; creates the row if there is none. Null when another write got in first. */
  saveSettings: (input: { feedId: string; expectedEnabled: boolean; set: FeedNotificationSettingsWrite }) => Promise<FeedNotificationRecord | null>;
  /**
   * Records the visibility of the channel read from Slack, and its name when given. False when the row no longer points at
   * `channelId`.
   */
  updateChannelPrivacy: (input: { feedId: string; channelId: string; isPrivate: boolean; name?: string }) => Promise<boolean>;
  /** Enabled, unpaused rows in `_id` order, after `afterId`. */
  findEnabled: (input: { afterId: string | null; limit: number }) => Promise<readonly FeedNotificationRecord[]>;
  /** Moves the cursor only while it is still `from`. */
  advanceCursor: (input: { feedId: string; from: FeedPosition | null; to: FeedPosition }) => Promise<boolean>;
  /** Counts a failed delivery, spaces out the next one, and pauses the feed after `pauseAfter` permanent ones. */
  recordFailure: (input: {
    feedId: string;
    code: FeedSlackFailureCode;
    at: Date;
    permanent: boolean;
    pauseAfter: number;
    retryNotBeforeFor: (consecutiveFailures: number) => Date;
  }) => Promise<{ pausedNow: boolean }>;
  /** Shows the owner why nothing is sent, without counting a failure. */
  recordProblem: (input: { feedId: string; code: FeedSlackFailureCode; at: Date }) => Promise<void>;
  clearFailure: (input: { feedId: string; sentAt: Date }) => Promise<void>;
  /** False when a test was sent less than `cooldownMs` ago. */
  claimTestSend: (input: { feedId: string; now: Date; cooldownMs: number }) => Promise<boolean>;
  /** Null when the feed has no row. */
  resume: (input: { feedId: string; now: Date }) => Promise<FeedNotificationRecord | null>;
  removeByFeed: (feedId: string) => Promise<void>;
}>;
