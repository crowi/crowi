import type { FeedDeliveryReason } from 'src/models/feed-delivery';

export type FeedDeliveryRecord = Readonly<{
  id: string;
  feedId: string;
  target: 'slack' | 'crowi';
  slotKey: string;
  attempts: number;
}>;

/** A claimed row as its claimant knows it: a later claim changes `attempts`, so the old claimant's writes miss. */
export type FeedDeliveryClaim = Readonly<{ id: string; leaseOwner: string; attempts: number; now: Date }>;

export type FeedDeliveryRepository = Readonly<{
  /** Creates the pending row of a slot; a no-op when the slot exists or the feed already has an unfinished row. */
  ensurePending: (input: { feedId: string; target: 'slack' | 'crowi'; slotKey: string; runAt: Date }) => Promise<void>;
  /** A due pending row, else a claimed one whose lease ran out and that has attempts left. */
  claimNext: (input: { leaseOwner: string; now: Date }) => Promise<FeedDeliveryRecord | null>;
  /** Fails, one at a time, up to `limit` rows whose lease ran out with no attempts left, and returns them. */
  sweepExhausted: (input: { now: Date; limit: number }) => Promise<readonly FeedDeliveryRecord[]>;
  markSent: (input: FeedDeliveryClaim & { itemCount: number }) => Promise<boolean>;
  markSkipped: (input: FeedDeliveryClaim & { reason: FeedDeliveryReason }) => Promise<boolean>;
  markRetry: (input: FeedDeliveryClaim & { runAt: Date }) => Promise<boolean>;
  markFailed: (input: FeedDeliveryClaim & { reason: FeedDeliveryReason }) => Promise<boolean>;
  removeByFeed: (feedId: string) => Promise<void>;
}>;
