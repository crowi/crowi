import type { FeedDigest, FeedDigestItem } from '@crowi/plugin-api';
import { SLACK_DIGEST_COPY } from './digest-copy';
import { escapeSlackLinkUrl, escapeSlackText, truncateGraphemes } from './slack-text';

export const SLACK_DIGEST_LIMITS = {
  /** Well under the 40,000 characters at which Slack cuts a message. */
  maxTextChars: 8_000,
  maxTitleGraphemes: 200,
  maxExcerptGraphemes: 300,
  maxAuthorGraphemes: 80,
  maxFeedNameGraphemes: 100,
  maxUrlChars: 600,
} as const;

/** A relative URL (no base URL configured) or an oversized one cannot be a link; it is shown as text. */
const isLinkable = (url: string): boolean => /^https?:\/\//.test(url) && url.length <= SLACK_DIGEST_LIMITS.maxUrlChars;

const link = (url: string, label: string): string => (isLinkable(url) ? `<${escapeSlackLinkUrl(url)}|${label}>` : label);

const clip = (text: string, max: number): string => escapeSlackText(truncateGraphemes(text, max));

/** One line, so that a line break in wiki text cannot leave the block it belongs to. */
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

function renderItem(item: FeedDigestItem): string {
  const title = clip(oneLine(item.title) || item.path, SLACK_DIGEST_LIMITS.maxTitleGraphemes);
  const lines = [`*${link(item.url, title)}*`];
  if (item.author) lines.push(clip(oneLine(item.author), SLACK_DIGEST_LIMITS.maxAuthorGraphemes));
  if (item.excerpt) lines.push(`> ${clip(oneLine(item.excerpt), SLACK_DIGEST_LIMITS.maxExcerptGraphemes)}`);
  return lines.join('\n');
}

/** The mrkdwn `text` of one digest message. */
export function buildDigestMessage(digest: FeedDigest): string {
  const copy = SLACK_DIGEST_COPY[digest.locale];
  const format = new Intl.NumberFormat(digest.locale);
  const withCount = (template: string, count: number): string => template.replace('{count}', format.format(count));

  const name = clip(oneLine(digest.feed.name), SLACK_DIGEST_LIMITS.maxFeedNameGraphemes);
  const headline = digest.truncated ? copy.pagesAtLeast : digest.totalItems === 1 ? copy.pagesOne : copy.pages;
  const head = [...(digest.test ? [copy.test] : []), `*${name}*: ${withCount(headline, digest.totalItems)}`];
  const readAll = isLinkable(digest.feedUrl) ? link(digest.feedUrl, copy.readAll) : `${copy.readAll}: ${escapeSlackText(escapeSlackLinkUrl(digest.feedUrl))}`;

  const compose = (blocks: readonly string[]): string => {
    // With no items at all (a test send that matched nothing) there is nothing to be "more" than.
    const more = digest.items.length > 0 ? digest.totalItems - blocks.length : 0;
    return [...head, ...blocks, ...(more > 0 ? [withCount(digest.truncated ? copy.moreAtLeast : copy.more, more)] : []), readAll].join('\n');
  };

  const blocks = digest.items.map(renderItem);
  while (blocks.length > 0 && compose(blocks).length > SLACK_DIGEST_LIMITS.maxTextChars) blocks.pop();
  return compose(blocks);
}
