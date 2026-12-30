import { classifyBodyDestination, enumerateBodyDestinations, IMPORT_LIMITS, type LinkClassification, validateBodyDestinations } from '@crowi/import-contract';

import { buildNfcIndex, derivedRef, type FileEntry, IndexAccount, type Inventory } from './folder';
import { prepareMarkdownBody, relativeKey, resolveFileEvidence, targetFile } from './references';

const code = (expected: string) => expect.objectContaining({ code: expected });

const stamp = { dev: 1n, ino: 1n, size: 0n, mtimeNs: 0n, ctimeNs: 0n };
const file = (key: string): [string, FileEntry] => [key, { key, stamp, markdown: /\.(md|markdown)$/.test(key) }];
const inventory: Inventory = {
  root: '/nowhere',
  files: new Map(
    ['a/b/current.md', 'a/b/sibling.md', 'a/b/with space.md', 'a/b/a+b.md', 'a/b/é.md', 'a/b/image.png', 'a/top.md', 'root.md', 'files/doc.pdf', 'Case.md'].map(
      file,
    ),
  ),
  directories: new Map(),
  excludedKeys: [],
  nfcKeys: new Map(),
};
inventory.nfcKeys = buildNfcIndex(inventory.files, new IndexAccount(IMPORT_LIMITS.indexBudgetBytes));
const current = inventory.files.get('a/b/current.md') as FileEntry;
const pages = new Map(
  [...inventory.files.values()].filter((f) => f.markdown).map((f) => [f.key, { kind: 'page', ref: `page/${encodeURIComponent(f.key)}` } as never]),
);
const pageRef = (key: string) => `page/${encodeURIComponent(key)}`;
const attachmentRef = (key: string) => derivedRef('attachment', [pageRef(current.key), key], IMPORT_LIMITS);

const revision = { ref: 'revision/r', page: pageRef(current.key) } as never;

/** Each destination of `body` as `[kind, address, what it was classified as]`. */
function classify(body: string): Array<[string, string, string]> {
  const { destinations } = prepareMarkdownBody(body, IMPORT_LIMITS);
  return destinations.map((destination) => {
    const evidence = resolveFileEvidence(destination, current, inventory, pages, IMPORT_LIMITS);
    const { link } = classifyBodyDestination(revision, destination, evidence);
    return [destination.kind, destination.address, describe_(link.classification)];
  });
}

function describe_(classification: LinkClassification): string {
  if (classification.type === 'source') return classification.ref;
  return classification.type === 'external' ? 'external' : 'unresolved';
}

const only = (body: string): string => {
  const found = classify(body);
  expect(found).toHaveLength(1);
  return found[0][2];
};

describe('relative references', () => {
  test.each([
    ['sibling.md', 'a/b/sibling.md'],
    ['./sibling.md', 'a/b/sibling.md'],
    ['../top.md', 'a/top.md'],
    ['../../root.md', 'root.md'],
    ['../b/../b/sibling.md', 'a/b/sibling.md'],
    ['with%20space.md', 'a/b/with space.md'],
    ['a+b.md', 'a/b/a+b.md'],
    ['%C3%A9.md', 'a/b/é.md'],
    ['sibling.md?x=1#part', 'a/b/sibling.md'],
    ['%2e%2e/top.md', 'a/top.md'],
  ])('reads %s as %s', (address, key) => {
    expect(relativeKey(address, current.key)).toBe(key);
  });

  test.each([
    '',
    '#x',
    '?q=1',
    '/a/top.md',
    '//host/a/top.md',
    'file:///etc/passwd',
    '../../../root.md',
    '%2e%2e/%2e%2e/%2e%2e/root.md',
    '..%2F..%2Froot.md',
    '..%5C..%5Croot.md',
    '..\\..\\root.md',
    'sibling.md%00',
    '%zz.md',
    '%ff.md',
    'sibling.md/',
    '.',
    '..',
    'x//sibling.md',
  ])('names no file for %j', (address) => {
    expect(relativeKey(address, current.key)).toBeNull();
  });

  test('keeps the case as written, and takes another Unicode form only when no name is written exactly', () => {
    expect(only('[x](../../case.md)')).toBe('unresolved');
    expect(only('[x](../../Case.md)')).toBe(pageRef('Case.md'));
    expect(only('[x](e%CC%81.md)')).toBe(pageRef('a/b/é.md'));
  });

  /** The key `address` in the page `from` lands on, in a folder of `keys`. */
  const target = (keys: string[], address: string, from = 'current.md'): string | null => {
    const files = new Map(keys.map(file));
    const nfcKeys = buildNfcIndex(files, new IndexAccount(IMPORT_LIMITS.indexBudgetBytes));
    const [destination] = prepareMarkdownBody(`[x](${address})`, IMPORT_LIMITS).destinations;
    return targetFile(destination, file(from)[1], { ...inventory, files, nfcKeys })?.key ?? null;
  };
  const nfc = (text: string) => text.normalize('NFC');
  const nfd = (text: string) => text.normalize('NFD');

  test.each<[string, string, string, string]>([
    ['an NFD page named in NFC', nfd('ガイド.md'), nfc('ガイド.md'), 'current.md'],
    ['an NFD image named in NFC', nfd('が.png'), nfc('が.png'), 'current.md'],
    ['an NFC page named in NFD', nfc('ガイド.md'), nfd('ガイド.md'), 'current.md'],
    ['an NFC page named in percent-encoded NFD', nfc('ガイド.md'), encodeURIComponent(nfd('ガイド.md')), 'current.md'],
    ['a sibling in an NFD folder named in NFC', `${nfd('が')}/${nfd('ぎ')}.md`, nfc('ぎ.md'), `${nfd('が')}/current.md`],
  ])('finds %s', (_name, key, address, from) => {
    expect(target([key], address, from)).toBe(key);
  });

  test('takes the name written exactly, and none when several others answer or the case differs', () => {
    expect(target([nfc('が.md'), nfd('が.md')], nfc('が.md'))).toBe(nfc('が.md'));
    expect(target([nfc('が.md'), nfd('が.md')], nfd('が.md'))).toBe(nfd('が.md'));
    // Three spellings of one letter: a link in the third is not either of the other two.
    const composed = '\u1ec7.md';
    const decomposed = 'e\u0323\u0302.md';
    const half = '\u00ea\u0323.md';
    expect(target([composed, decomposed], half)).toBeNull();
    expect(target([decomposed, 'e\u0302\u0323.md'], half)).toBeNull();
    expect(target([nfd('É.md')], nfc('é.md'))).toBeNull();
  });

  test('keeps query and fragment on the record', () => {
    const [destination] = prepareMarkdownBody('[x](sibling.md?v=2#part)', IMPORT_LIMITS).destinations;
    expect(destination.destination).toMatchObject({ query: 'v=2', fragment: 'part' });
  });

  test('tells pages, attachments, anchors and external addresses apart', () => {
    expect(classify('[p](sibling.md) ![i](image.png) [f](../../files/doc.pdf) [n](missing.md) [a](#here) ![q](sibling.md)')).toEqual([
      ['link', 'sibling.md', pageRef('a/b/sibling.md')],
      ['image', 'image.png', attachmentRef('a/b/image.png')],
      ['link', '../../files/doc.pdf', attachmentRef('files/doc.pdf')],
      ['link', 'missing.md', 'unresolved'],
      ['link', '#here', pageRef(current.key)],
      ['image', 'sibling.md', 'unresolved'],
    ]);
    expect(classify('[e](https://example.com/?page=2&tokens=3) <mailto:a@example.com> [d](C:/x.md)')).toEqual([
      ['link', 'https://example.com/?page=2&tokens=3', 'external'],
      ['link', 'mailto:a@example.com', 'external'],
      // A drive path is not a URL to keep, and names nothing in the folder.
      ['link', 'C:/x.md', 'unresolved'],
    ]);
  });

  test('reads raw HTML, and lists nothing written in code or as text', () => {
    const body = '<a href="sibling.md">a</a> <img src="image.png">';
    expect(classify(body).map(([kind, , as]) => [kind, as])).toEqual([
      ['html-link', pageRef('a/b/sibling.md')],
      ['html-image', attachmentRef('a/b/image.png')],
    ]);
    expect(classify('---\nkey: "[x](image.png)"\n---\n\n`[x](sibling.md)`\n\n```\n![x](image.png)\n```\n\nsibling.md and ../top.md\n')).toEqual([]);
  });

  test('keeps mentions and wikilinks unresolved', () => {
    expect(classify('@alice and [[/sibling]]').map(([kind, , as]) => [kind, as])).toEqual([
      ['mention', 'unresolved'],
      ['wikilink', 'unresolved'],
    ]);
  });
});

describe('definitions', () => {
  test('only one that something uses brings its file', () => {
    const used = '[x][r]\n\n![y][i]\n\n[r]: ../../files/doc.pdf\n[i]: image.png\n';
    expect(classify(used).map(([, , as]) => as)).toEqual([attachmentRef('files/doc.pdf'), attachmentRef('a/b/image.png')]);
    expect(classify('[r]: image.png\n[p]: sibling.md\n').map(([, , as]) => as)).toEqual(['unresolved', pageRef('a/b/sibling.md')]);
    // The first definition wins; the later one is listed and never used.
    expect(classify('![y][i]\n\n[i]: image.png\n[i]: ../../files/doc.pdf\n').map(([, , as]) => as)).toEqual([attachmentRef('a/b/image.png'), 'unresolved']);
  });

  test('one used both as a link and as an image may only be an attachment', () => {
    expect(classify('[x][r] ![y][r]\n\n[r]: sibling.md\n').map(([, , as]) => as)).toEqual(['unresolved']);
    expect(classify('[x][r] ![y][r]\n\n[r]: image.png\n').map(([, , as]) => as)).toEqual([attachmentRef('a/b/image.png')]);
  });
});

describe('credentials in URLs', () => {
  test.each([
    '[x](https://user:pass@example.com/)',
    '[x](https://user@example.com/)',
    '[x](//user@example.com/)',
    '<https://user:pass@example.com/>',
    '[x](https:\\\\user@example.com)',
    // A browser drops every extra slash before a host.
    '[x](///user:pass@example.com/)',
    '<a href="/\\/user:pass@example.com/">a</a>',
    '![x](<\\\\\\\\\\\\user:pass@example.com/a.png>)',
    '![x](https://example.com/i.png?access_token=abc)',
    '[x](sibling.md?token=1)',
    '[x](sibling.md?token=)',
    '[x](sibling.md?a=1&Access_Token=2)',
    '[x](sibling.md?%74oken=1)',
    '[x](sibling.md?a=1&amp;sig=2)',
    '[x](https://s3.example.com/k?X-Amz-Signature=abc)',
    '[unused]: https://example.com/?api_key=1',
    '[r]: sibling.md\n[r]: sibling.md?password=1',
    '<a href="https://user:pass@example.com/">a</a>',
    '<img src="image.png?sessionid=1">',
    '<a href="javascript://u@h/">a</a>',
    '[[sibling?auth=1]]',
  ])('stops on %j', (body) => {
    expect(() => prepareMarkdownBody(body, IMPORT_LIMITS)).toThrow(code('import.source.credential_in_content'));
  });

  test('lets ordinary queries, addresses and prose through', () => {
    const body = '[x](sibling.md?page=2&mytoken=1) <mailto:a@example.com> `https://u:p@example.com` [y](sibling.md#?token=1) token=abc';
    expect(() => prepareMarkdownBody(body, IMPORT_LIMITS)).not.toThrow();
  });
});

describe('linked images', () => {
  const rewrite = (body: string) => prepareMarkdownBody(body, IMPORT_LIMITS);
  const valid = (body: string) => {
    const links = rewrite(body).destinations.map(
      (destination) => classifyBodyDestination(revision, destination, resolveFileEvidence(destination, current, inventory, pages, IMPORT_LIMITS)).link,
    );
    validateBodyDestinations({ ...(revision as object), body: rewrite(body).body } as never, links);
  };

  test('are rewritten as HTML with both addresses, both titles and escaped values', () => {
    const body = 'Before [![a "b" <c>](image.png "img & title")](sibling.md "link <title>") after [s](root.md)';
    const result = rewrite(body);
    expect(result.body).toBe(
      'Before <a href="sibling.md" title="link &lt;title&gt;"><img src="image.png" alt="a &quot;b&quot; &lt;c&gt;" title="img &amp; title"></a> after [s](root.md)',
    );
    expect(result.convertedImageLinks).toBe(1);
    expect(result.destinations.map((d) => [d.kind, d.address])).toEqual([
      ['html-link', 'sibling.md'],
      ['html-image', 'image.png'],
      ['link', 'root.md'],
    ]);
    valid(body);
  });

  test('handles several of them, a BOM, CRLF, lists and line breaks in the alt text', () => {
    const body = '﻿- [![one](image.png)](sibling.md)\r\n- [![two\r\nlines|x](image.png)](<with space.md>)\r\n';
    const result = rewrite(body);
    expect(result.convertedImageLinks).toBe(2);
    expect(result.body).toBe(
      '﻿- <a href="sibling.md"><img src="image.png" alt="one"></a>\r\n- <a href="with space.md"><img src="image.png" alt="two&#13;&#10;lines&#124;x"></a>\r\n',
    );
    valid(body);
  });

  test('leaves a body without them byte for byte, including one in code', () => {
    const body = '﻿---\ntitle: x\n---\r\n\r\n```\n[![a](image.png)](sibling.md)\n```\n';
    expect(rewrite(body)).toMatchObject({ body, convertedImageLinks: 0, destinations: [] });
  });

  test('stops on an overlap that is not one image alone in a link', () => {
    expect(() => rewrite('[text ![a](image.png)](sibling.md)')).toThrow(code('import.link.overlap'));
  });

  test('stops when the rewrite would not mean the same', () => {
    expect(() => rewrite('[![a](< image.png >)](sibling.md)')).toThrow(code('import.link.destination_mismatch'));
  });

  test('stops on a body the parser cannot take', () => {
    const body = `${'>'.repeat(30_000)} x`;
    expect(() => enumerateBodyDestinations(body)).toThrow(code('import.link.parse_failed'));
    expect(() => rewrite(body)).toThrow(code('import.link.parse_failed'));
  });

  test('stops when the rewrite takes the body over its limit', () => {
    const body = '[![a](image.png)](sibling.md)';
    expect(() => prepareMarkdownBody(body, { ...IMPORT_LIMITS, bodyBytes: 40 } as never)).toThrow(code('import.bound.exceeded'));
  });
});
