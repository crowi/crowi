import type { FeedDigestLocale } from '@crowi/plugin-api';

export interface SlackDigestCopy {
  test: string;
  /** For a count of one. */
  pagesOne: string;
  pages: string;
  pagesAtLeast: string;
  more: string;
  moreAtLeast: string;
  readAll: string;
}

/**
 * The fixed wording of a digest, `{count}` standing for a formatted number. The web app's sample message repeats
 * `pages` and `readAll` (`feeds.notify.preview.*`).
 */
export const SLACK_DIGEST_COPY: Record<FeedDigestLocale, SlackDigestCopy> = {
  ja: {
    test: '試しの送信です',
    pagesOne: '新しいページが {count} 件あります',
    pages: '新しいページが {count} 件あります',
    pagesAtLeast: '新しいページが {count} 件以上あります',
    more: 'ほかに {count} 件',
    moreAtLeast: 'ほかに {count} 件以上',
    readAll: 'Crowi でまとめて読む',
  },
  en: {
    test: 'This is a test message',
    pagesOne: '{count} new page',
    pages: '{count} new pages',
    pagesAtLeast: '{count}+ new pages',
    more: '…and {count} more',
    moreAtLeast: '…and {count}+ more',
    readAll: 'Read them all in Crowi',
  },
};
