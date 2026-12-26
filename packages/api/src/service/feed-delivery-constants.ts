import { FEED_NOTIFICATION_LIMITS } from '@crowi/api-contract';

export const FEED_DELIVERY_POLL_MS = 30_000;
/** Longer than the send deadline, so a running send is never taken over. */
export const FEED_DELIVERY_LEASE_MS = 120_000;
export const FEED_DELIVERY_DEADLINE_MS = 60_000;
/** How long the channel is checked before a send; what it takes comes out of the send deadline. */
export const FEED_DELIVERY_INSPECT_TIMEOUT_MS = 10_000;
export const FEED_DELIVERY_MAX_ATTEMPTS = 3;
export const FEED_DELIVERY_RETRY_BACKOFF_MS = 60_000;
export const FEED_DELIVERY_MAX_CONSECUTIVE_FAILURES = FEED_NOTIFICATION_LIMITS.maxConsecutiveFailures;
/** Failure codes that will not go away by waiting: they are the only ones that pause a feed. */
export const FEED_DELIVERY_PERMANENT_CODES: ReadonlySet<string> = new Set(['not-configured', 'channel-unavailable', 'rejected', 'unsupported']);
export const FEED_DELIVERY_BACKOFF_BASE_MS = 300_000;
export const FEED_DELIVERY_BACKOFF_MAX_MS = 3_600_000;
export const FEED_DELIVERY_MAX_CLAIMS_PER_TICK = 20;
export const FEED_DELIVERY_MAX_FEEDS_PER_TICK = 200;
export const FEED_DELIVERY_SCAN_LIMIT = FEED_NOTIFICATION_LIMITS.scanLimit;
export const FEED_DELIVERY_MAX_SCAN_ROWS = 500;
/** Longer than the longest time one slot stays due (a week that ends a daylight saving shift). */
export const FEED_DELIVERY_RETENTION_DAYS = 8;
export const FEED_DELIVERY_SHUTDOWN_WAIT_MS = 2_000;
export const CROWI_DELIVERY_TARGET = 'crowi';
