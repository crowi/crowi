/** Language of the fixed wording of a digest. */
export type FeedDigestLocale = 'en' | 'ja';

export type FeedDigestFailureCode = 'not-configured' | 'channel-unavailable' | 'rate-limited' | 'transient' | 'rejected' | 'unsupported';

export interface FeedDigestDestination {
  readonly id: string;
  readonly name: string;
}

export interface FeedDigestItem {
  readonly pageId: string;
  readonly title: string;
  readonly path: string;
  /** Absolute, or relative when the wiki has no base URL. */
  readonly url: string;
  /** ISO 8601. */
  readonly updatedAt: string;
  /** Display name of the last updater. */
  readonly author: string | null;
  /** Plain text; null for a title-only digest and for pages that have none. */
  readonly excerpt: string | null;
}

export interface FeedDigest {
  readonly locale: FeedDigestLocale;
  readonly feed: { readonly id: string; readonly name: string };
  readonly feedUrl: string;
  readonly destination: FeedDigestDestination;
  readonly items: readonly FeedDigestItem[];
  readonly totalItems: number;
  /** True when the scan stopped at a limit, so `totalItems` is a lower bound. */
  readonly truncated: boolean;
  readonly slotKey: string;
  readonly scheduledAt: string;
  readonly test: boolean;
}

export type FeedDigestSendResult = Readonly<{ ok: true }> | Readonly<{ ok: false; code: FeedDigestFailureCode; retryable: boolean }>;

export interface FeedDigestDriver {
  /**
   * Post one digest. Return the outcome instead of throwing: `retryable` decides whether the same delivery is tried
   * again shortly, `code` whether repeated failures pause the feed's notification.
   */
  sendDigest(digest: FeedDigest): Promise<FeedDigestSendResult>;
}

export interface FeedDigestRegistry {
  register(target: string, driver: FeedDigestDriver): void;
}
