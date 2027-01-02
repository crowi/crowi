/** The shape of one digest handed to a plugin. No I/O: the caller has already decided what the reader may see. */
import { FEED_NOTIFICATION_LIMITS, pageDisplayName, pagePathToSafeHref } from '@crowi/api-contract';
import type { FeedDigest, FeedDigestDestination, FeedDigestLocale } from '@crowi/plugin-api';

export type DigestSourceItem = Readonly<{ pageId: string; path: string; updatedAt: Date; author: string | null; excerpt: string | null }>;

export type BuildFeedDigestInput = Readonly<{
  locale: FeedDigestLocale;
  feed: Readonly<{ id: string; name: string }>;
  baseUrl: string | null;
  destination: FeedDigestDestination;
  items: readonly DigestSourceItem[];
  totalItems: number;
  truncated: boolean;
  slotKey: string;
  scheduledAt: Date;
  test: boolean;
}>;

/** Same rule as transactional mail: Japanese for a `ja` language, English for everything else. */
export const digestLocaleOf = (lang: string | null | undefined): FeedDigestLocale => (lang?.toLowerCase().startsWith('ja') ? 'ja' : 'en');

export const digestTitleOf = (path: string): string => pageDisplayName(path) || path;

const originOf = (baseUrl: string | null): string => baseUrl?.replace(/\/+$/, '') ?? '';

export const feedReaderUrl = (baseUrl: string | null, feedId: string): string => `${originOf(baseUrl)}/_feeds/${feedId}`;

export const pageUrlOf = (baseUrl: string | null, path: string): string => {
  let href: string;
  try {
    href = pagePathToSafeHref(path, null);
  } catch {
    // A lone surrogate cannot be encoded; the wiki root is the closest link.
    href = '/';
  }
  return `${originOf(baseUrl)}${href}`;
};

/** Newest first, one entry per page, the first `maxItemsPerDigest` of them. */
export const orderDigestItems = <T extends Readonly<{ pageId: string; updatedAt: Date }>>(items: readonly T[]): T[] => {
  const byPage = new Map<string, T>();
  for (const item of items) if (!byPage.has(item.pageId)) byPage.set(item.pageId, item);
  return [...byPage.values()]
    .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || (a.pageId < b.pageId ? 1 : -1))
    .slice(0, FEED_NOTIFICATION_LIMITS.maxItemsPerDigest);
};

export const buildFeedDigest = (input: BuildFeedDigestInput): FeedDigest => ({
  locale: input.locale,
  feed: { id: input.feed.id, name: input.feed.name },
  feedUrl: feedReaderUrl(input.baseUrl, input.feed.id),
  destination: { id: input.destination.id, name: input.destination.name },
  items: orderDigestItems(input.items).map((item) => ({
    pageId: item.pageId,
    title: digestTitleOf(item.path),
    path: item.path,
    url: pageUrlOf(input.baseUrl, item.path),
    updatedAt: item.updatedAt.toISOString(),
    author: item.author,
    excerpt: item.excerpt,
  })),
  totalItems: input.totalItems,
  truncated: input.truncated,
  slotKey: input.slotKey,
  scheduledAt: input.scheduledAt.toISOString(),
  test: input.test,
});
