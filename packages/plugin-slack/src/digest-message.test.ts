import type { FeedDigest, FeedDigestItem } from '@crowi/plugin-api';
import { buildDigestMessage, SLACK_DIGEST_LIMITS } from './digest-message';

const item = (n: number, over: Partial<FeedDigestItem> = {}): FeedDigestItem => ({
  pageId: `p${n}`,
  title: `Title ${n}`,
  path: `/team/title-${n}`,
  url: `https://wiki.example.com/p${n}`,
  updatedAt: '2026-12-25T00:00:00.000Z',
  author: `Author ${n}`,
  excerpt: `Excerpt ${n}`,
  ...over,
});

const digest = (over: Partial<FeedDigest> = {}): FeedDigest => ({
  locale: 'en',
  feed: { id: 'f1', name: 'Daily' },
  feedUrl: 'https://wiki.example.com/_feeds/f1',
  destination: { id: 'C0000001', name: 'general' },
  items: [item(1), item(2)],
  totalItems: 2,
  truncated: false,
  slotKey: 'slot',
  scheduledAt: '2026-12-25T09:00:00.000Z',
  test: false,
  ...over,
});

const lines = (over: Partial<FeedDigest> = {}) => buildDigestMessage(digest(over)).split('\n');

describe('buildDigestMessage — shape', () => {
  it('writes the headline, each item and the link to the feed, without any date', () => {
    expect(lines()).toEqual([
      '*Daily*: 2 new pages',
      '*<https://wiki.example.com/p1|Title 1>*',
      'Author 1',
      '> Excerpt 1',
      '*<https://wiki.example.com/p2|Title 2>*',
      'Author 2',
      '> Excerpt 2',
      '<https://wiki.example.com/_feeds/f1|Read them all in Crowi>',
    ]);
    expect(buildDigestMessage(digest())).not.toContain('2026');
  });

  it('omits the author and excerpt lines when there is none', () => {
    expect(lines({ items: [item(1, { author: null, excerpt: null })], totalItems: 1 })).toEqual([
      '*Daily*: 1 new page',
      '*<https://wiki.example.com/p1|Title 1>*',
      '<https://wiki.example.com/_feeds/f1|Read them all in Crowi>',
    ]);
  });

  it('counts the pages not listed, as a lower bound when the scan was truncated', () => {
    expect(lines({ totalItems: 1_234 })).toEqual(expect.arrayContaining(['*Daily*: 1,234 new pages', '…and 1,232 more']));
    expect(lines({ totalItems: 50, truncated: true })).toEqual(expect.arrayContaining(['*Daily*: 50+ new pages', '…and 48+ more']));
  });

  it('keeps only the headline and the link when nothing matched', () => {
    expect(lines({ items: [], totalItems: 0 })).toEqual(['*Daily*: 0 new pages', '<https://wiki.example.com/_feeds/f1|Read them all in Crowi>']);
  });

  it('writes the fixed wording in Japanese for ja, leaving wiki text alone', () => {
    const result = lines({ locale: 'ja', test: true, totalItems: 3 });
    expect(result.slice(0, 3)).toEqual(['試しの送信です', '*Daily*: 新しいページが 3 件あります', '*<https://wiki.example.com/p1|Title 1>*']);
    expect(result.slice(-2)).toEqual(['ほかに 1 件', '<https://wiki.example.com/_feeds/f1|Crowi でまとめて読む>']);
    expect(lines({ locale: 'ja', totalItems: 3, truncated: true })).toEqual(
      expect.arrayContaining(['*Daily*: 新しいページが 3 件以上あります', 'ほかに 1 件以上']),
    );
    expect(lines({ test: true })[0]).toBe('This is a test message');
  });

  it('shows relative URLs as text instead of links', () => {
    expect(lines({ items: [item(1, { url: '/p1' })], totalItems: 1, feedUrl: '/_feeds/f1' })).toEqual(
      expect.arrayContaining(['*Title 1*', 'Read them all in Crowi: /_feeds/f1']),
    );
  });
});

describe('buildDigestMessage — Slack markup in wiki text', () => {
  const hostile = '<!channel> <!here> <!everyone> <!subteam^S123|team> <@U123> <https://evil.example|click> a&b';

  it('escapes it, so it can form neither a mention nor a link', () => {
    const text = buildDigestMessage(
      digest({ feed: { id: 'f1', name: hostile }, items: [item(1, { title: hostile, author: hostile, excerpt: hostile })], totalItems: 1 }),
    );

    expect(text).toContain('&lt;!channel&gt; &lt;!here&gt; &lt;!everyone&gt; &lt;!subteam^S123|team&gt; &lt;@U123&gt;');
    expect(text).toContain('&lt;https://evil.example|click&gt; a&amp;b');
    // The only raw angle brackets are those of the digest's own two links and the quote marker.
    expect(text.match(/<[^>]*>/g)).toEqual([expect.stringContaining('https://wiki.example.com/p1|'), expect.stringContaining('/_feeds/f1|')]);
  });

  it('percent-encodes the characters that would end or split a link URL', () => {
    const text = buildDigestMessage(digest({ items: [item(1, { url: 'https://wiki.example.com/a|b <c>' })], totalItems: 1 }));
    expect(text).toContain('<https://wiki.example.com/a%7Cb%20%3Cc%3E|Title 1>');
  });

  it('keeps multi-line wiki text on its own line', () => {
    expect(lines({ items: [item(1, { excerpt: 'one\n<!channel>\ntwo' })], totalItems: 1 })).toContain('> one &lt;!channel&gt; two');
  });
});

describe('buildDigestMessage — length', () => {
  const long = (char: string) => char.repeat(1_000);

  it('cuts the name, title, author and excerpt', () => {
    const text = buildDigestMessage(
      digest({ feed: { id: 'f1', name: long('n') }, items: [item(1, { title: long('t'), author: long('a'), excerpt: long('e') })], totalItems: 1 }),
    );

    expect(text).toContain(`*${'n'.repeat(100)}…*`);
    expect(text).toContain(`|${'t'.repeat(200)}…>`);
    expect(text).toContain(`\n${'a'.repeat(80)}…\n`);
    expect(text).toContain(`> ${'e'.repeat(300)}…\n`);
  });

  it('cuts between graphemes', () => {
    const family = '👨‍👩‍👧';
    const text = buildDigestMessage(digest({ items: [item(1, { title: family.repeat(201) })], totalItems: 1 }));
    expect(text).toContain(`|${family.repeat(200)}…>`);
  });

  it('drops trailing items to stay under the limit and counts them in the remainder', () => {
    const items = Array.from({ length: 10 }, (_, n) =>
      item(n, { title: long('&'), author: long('&'), excerpt: long('&'), url: `https://wiki.example.com/${'u'.repeat(500)}` }),
    );
    const text = buildDigestMessage(digest({ items, totalItems: 12 }));

    expect(text.length).toBeLessThanOrEqual(SLACK_DIGEST_LIMITS.maxTextChars);
    const listed = text.split('\n').filter((line) => line.startsWith('> ')).length;
    expect(listed).toBeGreaterThan(0);
    expect(listed).toBeLessThan(10);
    expect(text).toContain(`…and ${12 - listed} more`);
    expect(text).toContain('Read them all in Crowi');
  });

  it('can drop every item and still keep the headline and the link', () => {
    // Each title expands past the limit once escaped, within its grapheme cap.
    const huge = `a${'́'.repeat(9_000)}`;
    expect(lines({ items: [item(1, { title: huge })], totalItems: 1 })).toEqual([
      '*Daily*: 1 new page',
      '…and 1 more',
      '<https://wiki.example.com/_feeds/f1|Read them all in Crowi>',
    ]);
  });
});
