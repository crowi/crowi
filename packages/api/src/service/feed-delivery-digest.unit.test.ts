import { buildFeedDigest, digestLocaleOf, type DigestSourceItem, orderDigestItems } from './feed-delivery-digest';

const item = (n: number, extra: Partial<DigestSourceItem> = {}): DigestSourceItem => ({
  pageId: String(n).padStart(24, '0'),
  path: `/a/page ${n}`,
  updatedAt: new Date(Date.UTC(2026, 0, 1, 0, n)),
  author: 'Ann',
  excerpt: null,
  ...extra,
});

const build = (baseUrl: string | null, items: DigestSourceItem[]) =>
  buildFeedDigest({
    locale: 'ja',
    feed: { id: 'f1', name: 'Daily' },
    baseUrl,
    destination: { id: 'C0123456', name: 'daily' },
    items,
    totalItems: 12,
    truncated: true,
    slotKey: 'daily:2026-01-01:abcdef01',
    scheduledAt: new Date('2026-01-01T09:00:00Z'),
    test: false,
  });

describe('digest items', () => {
  it('lists each page once, newest first, up to ten', () => {
    const items = orderDigestItems([item(1), item(3), item(3), ...Array.from({ length: 12 }, (_, i) => item(i + 10))]);
    expect(items).toHaveLength(10);
    expect(items[0].pageId).toBe(item(21).pageId);
    expect(orderDigestItems([item(1), item(3), item(3)]).map((i) => i.pageId)).toEqual([item(3).pageId, item(1).pageId]);
  });

  it('carries every field with absolute URLs', () => {
    expect(build('https://wiki.example.com/', [item(1, { excerpt: 'Opening' })])).toEqual({
      locale: 'ja',
      feed: { id: 'f1', name: 'Daily' },
      feedUrl: 'https://wiki.example.com/_feeds/f1',
      destination: { id: 'C0123456', name: 'daily' },
      items: [
        {
          pageId: item(1).pageId,
          title: 'page 1',
          path: '/a/page 1',
          url: 'https://wiki.example.com/a/page+1',
          updatedAt: '2026-01-01T00:01:00.000Z',
          author: 'Ann',
          excerpt: 'Opening',
        },
      ],
      totalItems: 12,
      truncated: true,
      slotKey: 'daily:2026-01-01:abcdef01',
      scheduledAt: '2026-01-01T09:00:00.000Z',
      test: false,
    });
  });

  it('uses relative URLs without a base URL', () => {
    const digest = build(null, [item(1)]);
    expect([digest.feedUrl, digest.items[0].url]).toEqual(['/_feeds/f1', '/a/page+1']);
  });

  it.each([
    ['ja', 'ja'],
    ['ja-JP', 'ja'],
    ['JA', 'ja'],
    ['en', 'en'],
    ['fr', 'en'],
    [undefined, 'en'],
    [null, 'en'],
  ])('writes %s in %s', (lang, expected) => {
    expect(digestLocaleOf(lang)).toBe(expected);
  });
});
