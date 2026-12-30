import { type BodyDestination, enumerateBodyDestinations } from './body-destinations';
import { ImportBundleError } from './errors';
import { IMPORT_LIMITS } from './limits';

/** `[kind, expectedText, raw]` per destination, after checking each location against the body. */
const list = (body: string): Array<[string, string, string]> =>
  enumerateBodyDestinations(body).map((d) => {
    expect(d.expectedText).toBe(body.slice(d.location.start, d.location.end));
    return [d.kind, d.expectedText, d.destination.raw];
  });

const only = (body: string): BodyDestination => {
  const found = enumerateBodyDestinations(body);
  expect(found).toHaveLength(1);
  return found[0];
};

const failure = (body: string): ImportBundleError => {
  try {
    enumerateBodyDestinations(body);
  } catch (error) {
    return error as ImportBundleError;
  }
  throw new Error('expected a failure');
};

describe('Markdown destinations', () => {
  it('records the written destination token of every syntax', () => {
    expect(list('[a](/x?q=1#f "t") ![i](<a b.png>) [e]() <http://x.example> www.x.example foo@bar.example')).toEqual([
      ['link', '[a](/x?q=1#f "t")', '/x?q=1#f'],
      ['image', '![i](<a b.png>)', 'a b.png'],
      ['link', '[e]()', ''],
      ['link', '<http://x.example>', 'http://x.example'],
      ['link', 'www.x.example', 'www.x.example'],
      ['link', 'foo@bar.example', 'foo@bar.example'],
    ]);
    expect(list('[a](/p\\(1\\)) [b](a_(b).png)')).toEqual([
      ['link', '[a](/p\\(1\\))', '/p\\(1\\)'],
      ['link', '[b](a_(b).png)', 'a_(b).png'],
    ]);
  });

  it('splits query and fragment from the parsed address', () => {
    expect(only('[w](/a?q#f)').destination).toEqual({ raw: '/a?q#f', query: 'q', fragment: 'f' });
    expect(only('[w](/a?#)').destination).toEqual({ raw: '/a?#', query: '', fragment: '' });
    for (const body of ['[a](&#35;intro)', '[a](&num;intro)']) expect(only(body).destination).toMatchObject({ query: null, fragment: 'intro' });
    expect(only('[w](x%23y%3F)').destination).toEqual({ raw: 'x%23y%3F', query: null, fragment: null });
    expect(only('[w](/a&#63;b)').destination).toMatchObject({ query: 'b' });
  });

  it('lists every definition and records its image and link uses on the first one', () => {
    const found = enumerateBodyDestinations('[r][id] ![s][ID]\n\n[id]: http://d.example/1\n[id]: http://d.example/2\n[u]: /u');
    expect(found.map((d) => [d.kind, d.destination.raw, d.definitionUses])).toEqual([
      ['definition', 'http://d.example/1', ['link', 'image']],
      ['definition', 'http://d.example/2', []],
      ['definition', '/u', []],
    ]);
  });

  it('reads links in footnotes and ignores code and frontmatter', () => {
    expect(list('x [^1]\n\n[^1]: see [n](/n)')).toEqual([['link', '[n](/n)', '/n']]);
    expect(list('---\nk: [a](/b)\n---\n\n`[a](/c)`\n\n```\n[a](/c)\n```\n\n\\[a](/c)')).toEqual([]);
  });

  it('counts UTF-16 offsets of the body as given, BOM and CRLF included', () => {
    expect(only('あ😀 [a](/x)\r\ntext').location).toEqual({ start: 4, end: 11, unit: 'utf16' });
    expect(only('﻿[a](/x)').location).toEqual({ start: 1, end: 8, unit: 'utf16' });
  });
});

describe('raw HTML destinations', () => {
  it('lists a[href], img[src] and iframe[src], with or without quotes, including rejected URLs', () => {
    expect(list('a\n\n<a href=\'/x\'>x</a> <img src=y.png> <a href="javascript:alert(1)">j</a>')).toEqual([
      ['html-link', "href='/x'", '/x'],
      ['html-image', 'src=y.png', 'y.png'],
      ['html-link', 'href="javascript:alert(1)"', 'javascript:alert(1)'],
    ]);
    expect(list('<iframe src="report.html"></iframe>')).toEqual([['html-frame', 'src="report.html"', 'report.html']]);
    expect(list('<img src="confluence-attachment:123" alt="図">')).toEqual([['html-image', 'src="confluence-attachment:123"', 'confluence-attachment:123']]);
  });

  it('takes the first of duplicate attributes and keeps the source spelling of references', () => {
    expect(list('<a href="/one" href="/two">d</a>')).toEqual([['html-link', 'href="/one"', '/one']]);
    expect(only('<a href="/x?a=1&amp;b=2">x</a>')).toMatchObject({ address: '/x?a=1&b=2', destination: { raw: '/x?a=1&amp;b=2', query: 'a=1&b=2' } });
  });

  it('lists nothing that the sanitizer treats as text or drops', () => {
    for (const body of [
      '<script><a href="/no">x</a></script>',
      '<textarea><a href="/no">x</a></textarea>',
      '<!-- <a href="/no">x</a> -->',
      '<exampletag>\n<a href="/wrong">X</a>\n</exampletag>',
      '<select><a href="/sel">x</a></select>',
    ]) {
      expect(list(body)).toEqual([]);
    }
    expect(list('<example-tag>\n<a href="/wrong">X</a>\n</example-tag>')).toEqual([['html-link', 'href="/wrong"', '/wrong']]);
    expect(list('<div><textarea><a href="/other">x</a></div>')).toEqual([['html-link', 'href="/other"', '/other']]);
  });

  it('finds multi-line HTML in quotes and lists, and fails when an attribute is not contiguous', () => {
    expect(list('> <a\n> href="/q">q</a>\n\n- <div>\n  <a href="/l">l</a>\n  </div>')).toEqual([
      ['html-link', 'href="/q"', '/q'],
      ['html-link', 'href="/l"', '/l'],
    ]);
    expect(failure('> <a href="/x\n> y">z</a>')).toMatchObject({ code: 'import.link.unlocated_destination' });
  });

  it.each(['```\ncode\n```', '```js\ncode\n```', '```zzz\ncode\n```'])('keeps an anchor around a fenced block: %j', (fence) => {
    expect(list(`<a href="/wrong">\n\n${fence}\n\n</a>`)).toEqual([['html-link', 'href="/wrong"', '/wrong']]);
  });

  it('lists an attribute the parser copies into the next block once', () => {
    expect(list('<p><a href="/x">one</p><p>two</p>')).toEqual([['html-link', 'href="/x"', '/x']]);
  });

  it('reads tags of one raw run that Markdown split into several nodes', () => {
    expect(list('<a href="/open">\n\ntext\n\n</a>\n\n<!-- c -->\n\n<img src="/run.png">')).toEqual([
      ['html-link', 'href="/open"', '/open'],
      ['html-image', 'src="/run.png"', '/run.png'],
    ]);
  });

  it('unites the parser profiles', () => {
    // With the math plugin the second `$` closes math, so the link is inside it.
    expect(list('$a [x](/y) b$').map(([kind]) => kind)).toEqual(['link']);
  });
});

describe('Crowi notations', () => {
  it('lists wikilinks, raw-space links and mentions with their written parts', () => {
    expect(list('[[/a\\|B]] @y me@example.com')).toEqual([
      ['wikilink', '[[/a\\|B]]', '/a'],
      ['mention', '@y', '@y'],
      ['link', 'me@example.com', 'me@example.com'],
    ]);
    expect(list('| a |\n|---|\n| [[/a\\|B]] |')).toEqual([['wikilink', '[[/a\\|B]]', '/a']]);
    expect(list('[[/a|@x]]')).toEqual([['wikilink', '[[/a|@x]]', '/a']]);
    expect(list('[x](/a b)')).toEqual([['raw-space-link', '[x](/a b)', '/a b']]);
    expect(list('[see [[/a]] @q](/b)')).toEqual([
      ['link', '[see [[/a]] @q](/b)', '/b'],
      ['wikilink', '[[/a]]', '/a'],
    ]);
    expect(list('[[a [l](/x y) b]]')).toEqual([['raw-space-link', '[l](/x y)', '/x y']]);
    expect(list('@[card](http://c.example)')).toEqual([['link', '[card](http://c.example)', 'http://c.example']]);
  });

  it('reads query and fragment from the wikilink href, not from a relative page name', () => {
    const [relative, absolute, escaped, literal] = enumerateBodyDestinations('[[./road?map#intro]] [[/road?map#intro]] [[./A&#63;B]] [[./a%20b]]');
    expect(relative.destination).toMatchObject({ query: null, fragment: 'intro' });
    expect(absolute.destination).toMatchObject({ query: 'map', fragment: 'intro' });
    expect(escaped.destination.query).toBeNull();
    expect(literal.address).toBe('./a%20b');
  });

  it('locates links GFM makes without a position, and the text around them', () => {
    expect(list('interval [0, 1) https://a.example @bob')).toEqual([
      ['link', 'https://a.example', 'https://a.example'],
      ['mention', '@bob', '@bob'],
    ]);
    expect(list('[http://a.example/x @bob [[/p]]').map(([kind]) => kind)).toEqual(['link', 'mention', 'wikilink']);
    expect(list('interval [0, 1) https://a.example \\[x](/a b)').map(([kind, text]) => [kind, text])).toEqual([
      ['link', 'https://a.example'],
      ['raw-space-link', '\\[x](/a b)'],
    ]);
    expect(list('[x http://a.example \\[label\\](/a b)').map(([kind]) => kind)).toEqual(['link', 'raw-space-link']);
    expect(list('[x http://a.example/@bob @d').map(([, text]) => text)).toEqual(['http://a.example/@bob', '@d']);
  });

  it('decides raw-space escapes exactly as the renderer does with a BOM', () => {
    expect(list('﻿\\[x](/a b)')).toEqual([['raw-space-link', '\\[x](/a b)', '/a b']]);
    expect(list('\\[x](/a b)')).toEqual([]);
  });

  it('consumes recognised image attributes and leaves unrecognised ones', () => {
    expect(list('![alt](foo){width=60% foo=@bob}')).toEqual([['image', '![alt](foo)', 'foo']]);
    expect(list('![alt](foo){foo=@bob}').map(([kind]) => kind)).toEqual(['image', 'mention']);
  });

  it('finds a mention inside a reference link but not inside an inline link', () => {
    expect(list('[@a][r] [@b](/x)\n\n[r]: /y').map(([kind, text]) => [kind, text])).toEqual([
      ['mention', '@a'],
      ['link', '[@b](/x)'],
      ['definition', '[r]: /y'],
    ]);
  });

  it('keeps an escape in the range of a construct', () => {
    expect(list('\\@alice hi')).toEqual([['mention', '\\@alice', '\\@alice']]);
  });

  it.each([
    '&#64;alice と @alice',
    '&#97;@bob &#64;alice',
    'a\\@alice &#64;bob',
    '&#64;alice x&#65;@bob',
    '&#64;alice a\\@bob',
  ])('fails rather than guessing for %j', (body) => {
    expect(failure(body)).toMatchObject({ code: 'import.link.unlocated_destination', context: { offset: 0 } });
  });
});

describe('limits and errors', () => {
  // Each unclosed `<a>` is reopened in the paragraphs after it, and every copy stands for all links with that address.
  it('lists many unclosed links to one address without repeating the lookup for every copy', () => {
    const block = '<p><a href="/x">one</p>\n\ntwo\n\n';
    const startedAt = performance.now();
    const found = enumerateBodyDestinations(block.repeat(200));
    expect(performance.now() - startedAt).toBeLessThan(5_000);
    expect(found.map((d) => d.location.start)).toEqual(Array.from({ length: 200 }, (_, i) => i * block.length + block.indexOf('href')));
    expect(new Set(found.map((d) => `${d.kind} ${d.expectedText} ${d.address}`))).toEqual(new Set(['html-link href="/x" /x']));
  });

  it('refuses an oversize body before parsing it', () => {
    expect(failure('a'.repeat(IMPORT_LIMITS.bodyBytes + 1))).toMatchObject({ code: 'import.bound.exceeded' });
  });

  it('reports a parser failure without any body content', () => {
    const error = failure(`${'>'.repeat(60_000)} secret`);
    expect(error.code).toBe('import.link.parse_failed');
    expect(`${error.message} ${JSON.stringify(error.context)}`).not.toContain('secret');
  });
});
