import { type BodyRenderedEntry, type BodyRewriteSite, enumerateBodyDestinations, enumerateBodyRewriteSites } from './body-destinations';
import { ImportBundleError } from './errors';
import * as htmlTags from './html-tags';
import * as index from './index';
import { IMPORT_LIMITS } from './limits';
import * as markdownParser from './markdown-parser';
import type { BodyLocation } from './schemas';

/** The body text of a location, or `null`. */
const cut = (body: string, location: BodyLocation | null): string | null => (location ? body.slice(location.start, location.end) : null);

const inventory = (body: string) => {
  const result = enumerateBodyRewriteSites(body);
  expect(result.sites.map((site) => site.destination)).toStrictEqual(enumerateBodyDestinations(body));
  return result;
};

/** A site with every location replaced by the text it covers. */
const summary = (body: string, site: BodyRewriteSite) => ({
  kind: site.destination.kind,
  at: cut(body, site.destination.location),
  label: site.label,
  destinationToken: cut(body, site.destinationToken),
  labelToken: cut(body, site.labelToken),
  title: site.title,
  titleTokens: site.titleTokens.map((token) => [cut(body, token.location), token.value]),
  identifier: site.identifier,
  identifierToken: cut(body, site.identifierToken),
  elementLocation: cut(body, site.elementLocation),
});

const sites = (body: string) => inventory(body).sites.map((site) => summary(body, site));

/** The entries of one configuration, as `[tagName, text, source]`. */
const entriesOf = (body: string, configuration = 'core/source/plain/flat/strict'): BodyRenderedEntry[] =>
  inventory(body).rendered.filter((entry) => entry.configuration === configuration);

const elementsOf = (body: string, tagName: string, configuration?: string) => entriesOf(body, configuration).filter((entry) => entry.tagName === tagName);

const failure = (body: string): ImportBundleError => {
  try {
    enumerateBodyRewriteSites(body);
  } catch (error) {
    return error as ImportBundleError;
  }
  throw new Error('expected a failure');
};

const EMPTY = { destinationToken: null, labelToken: null, title: null, titleTokens: [], identifier: null, identifierToken: null, elementLocation: null };

describe('AC-1: sites, tables, code and offsets', () => {
  it('lists the destinations of the existing enumeration, for every notation and for `$` bodies', () => {
    for (const body of [
      '[a](/a) ![b](/b) <http://c.example> www.d.example [e][f] [[/g|G]] [h](/h i) @j <a href="/k">k</a> <img src="/l">\n\n[f]: /m',
      '$[a](/m)$ @k and $$\n[b](/n)\n$$\n\n$x$ [c](/c)',
      '| [a](/a) |\n|---|\n| [[/b]] |',
      '',
    ]) {
      inventory(body);
    }
  });

  it('records table rows and cells, and the cell of a site', () => {
    const body = 'x\n\n| [a](/a) | b |\n|---|---|\n| <a href="/c">c</a> | [[/d]] |\n\n<table><tr><td><a href="/e">e</a></td></tr></table>';
    const result = inventory(body);
    expect(result.tables).toHaveLength(1);
    expect(result.tables[0].profile).toBe('core');
    expect(result.tables[0].rows.map((row) => row.cells.map((cell) => cut(body, cell)))).toEqual([
      ['| [a](/a) ', '| b |'],
      ['| <a href="/c">c</a> ', '| [[/d]] |'],
    ]);
    expect(result.sites.map((site) => [site.destination.address, cut(body, site.tableCell)])).toEqual([
      ['/a', '| [a](/a) '],
      ['/c', '| <a href="/c">c</a> '],
      ['/d', '| [[/d]] |'],
      ['/e', null],
    ]);
  });

  it('records the tables of each profile and every code range once', () => {
    const body = '$x$\n\n```js\na\n```\n\n    indented\n\n`inline`\n\n| a |\n|---|\n| b |';
    const result = inventory(body);
    expect(result.tables.map((table) => table.profile)).toEqual(['core', 'katex']);
    expect(result.codeRanges.map(({ kind, location }) => [kind, cut(body, location)])).toEqual([
      ['code', '```js\na\n```'],
      ['code', '    indented'],
      ['inlineCode', '`inline`'],
    ]);
  });

  it('does not report the code a frontmatter is replaced by', () => {
    expect(inventory(`---\n${'k'.repeat(40_000)}: v\n---\n`).codeRanges).toEqual([]);
  });

  it('counts a BOM, CRLF and astral characters', () => {
    const body = '﻿a 🎉\r\n\r\n| [c](/d) |\r\n|---|\r\n| x |\r\n\r\n`e`\r\n';
    const result = inventory(body);
    const [site] = result.sites;
    expect(site.destination.location.start).toBe(body.indexOf('[c]'));
    expect(cut(body, site.destinationToken)).toBe('/d');
    expect(cut(body, result.codeRanges[0].location)).toBe('`e`');
    expect(cut(body, result.tables[0].location)).toBe('| [c](/d) |\r\n|---|\r\n| x |');
    const link = result.rendered.find((entry) => entry.tagName === 'a') as BodyRenderedEntry;
    expect(cut(body, link.location)).toBe('[c](/d)');
  });
});

describe('AC-2: Markdown sites and references', () => {
  it('records the tokens of inline links and images', () => {
    const body = '[a *b* `c`](/x "t&amp;") ![i](<a b.png>) [e]() ![f]() [](u) [g](<>)';
    expect(sites(body)).toEqual([
      {
        ...EMPTY,
        kind: 'link',
        at: '[a *b* `c`](/x "t&amp;")',
        label: 'a b c',
        destinationToken: '/x',
        labelToken: 'a *b* `c`',
        title: 't&',
        titleTokens: [['"t&amp;"', 't&']],
      },
      { ...EMPTY, kind: 'image', at: '![i](<a b.png>)', label: 'i', destinationToken: '<a b.png>', labelToken: 'i' },
      { ...EMPTY, kind: 'link', at: '[e]()', label: 'e', labelToken: 'e' },
      { ...EMPTY, kind: 'image', at: '![f]()', label: 'f', labelToken: 'f' },
      { ...EMPTY, kind: 'link', at: '[](u)', label: '', destinationToken: 'u' },
      { ...EMPTY, kind: 'link', at: '[g](<>)', label: 'g', destinationToken: '<>', labelToken: 'g' },
    ]);
  });

  it('has no tokens for autolinks and bare URLs', () => {
    expect(sites('<http://x.example> www.x.example foo@bar.example')).toEqual(
      ['<http://x.example>', 'www.x.example', 'foo@bar.example'].map((at) => ({
        ...EMPTY,
        kind: 'link',
        at,
        label: at.replace(/[<>]/g, ''),
      })),
    );
  });

  it('shows image alts, code and nothing of HTML in a label', () => {
    expect(sites('[![i](/i.png) `c` <b>h</b>](/x)').map((site) => [site.kind, site.label])).toEqual([
      ['link', 'i c h'],
      ['image', 'i'],
    ]);
  });

  it('reads the three title quotes and table escapes', () => {
    const body = '[a](/a "d") [b](/b \'s\') [c](/c (p))';
    expect(sites(body).map((site) => site.titleTokens)).toEqual([[['"d"', 'd']], [["'s'", 's']], [['(p)', 'p']]]);
    const table = '| [a\\|b](/x "t\\|u") |\n|---|\n| y |';
    expect(sites(table)[0]).toMatchObject({ label: 'a|b', labelToken: 'a\\|b', title: 't|u', titleTokens: [['"t\\|u"', 't|u']] });
  });

  it('records the uses of a definition: full, collapsed, shortcut and image references', () => {
    const body = "[r][id] [id][] [id] ![s][ID] [a `x` <b>h</b>][id]\n\n[id]: <http://d.example/1> 'ti'\n[id]: http://d.example/2\n[no]: /u";
    const result = inventory(body);
    const [first, duplicate, unused] = result.sites;
    expect(summary(body, first)).toEqual({
      ...EMPTY,
      kind: 'definition',
      at: "[id]: <http://d.example/1> 'ti'",
      label: null,
      destinationToken: '<http://d.example/1>',
      title: 'ti',
      titleTokens: [["'ti'", 'ti']],
      identifier: 'id',
      identifierToken: 'id',
    });
    expect(first.referenceUses.map((use) => [use.kind, cut(body, use.location), use.label, use.identifier, cut(body, use.identifierToken)])).toEqual([
      ['link', '[r][id]', 'r', 'id', 'id'],
      ['link', '[id][]', 'id', 'id', 'id'],
      ['link', '[id]', 'id', 'id', 'id'],
      ['image', '![s][ID]', 's', 'id', 'ID'],
      ['link', '[a `x` <b>h</b>][id]', 'a x h', 'id', 'id'],
    ]);
    expect(duplicate.referenceUses).toEqual([]);
    expect(unused.referenceUses).toEqual([]);
  });

  it('puts a reference in every definition a profile binds it to', () => {
    const body = '$$\n\n[id]: /in-math\n\n$$\n\n[id]: /plain\n\n[x][id]';
    const uses = inventory(body).sites.map((site) => [site.destination.address, site.referenceUses.map((use) => cut(body, use.location))]);
    expect(uses).toEqual([
      ['/in-math', ['[x][id]']],
      ['/plain', ['[x][id]']],
    ]);
  });

  it('keeps the values of the core profile and each reference once', () => {
    const body = '[a $x$ b](/x) [r][i]\n\n[i]: /i';
    const [link, definition] = inventory(body).sites;
    expect(link.label).toBe('a $x$ b');
    expect(definition.referenceUses).toHaveLength(1);
  });

  it('records the cell of a reference', () => {
    const body = '| [r][i] |\n|---|\n| y |\n\n[i]: /i';
    const [definition] = inventory(body).sites;
    expect(cut(body, definition.referenceUses[0].tableCell)).toBe('| [r][i] |');
  });
});

describe("AC-3: Crowi's notations", () => {
  it('records wikilinks and mentions without tokens', () => {
    expect(sites('[[/a]] [[/a|表示]] @name')).toEqual([
      { ...EMPTY, kind: 'wikilink', at: '[[/a]]', label: '/a' },
      { ...EMPTY, kind: 'wikilink', at: '[[/a|表示]]', label: '表示' },
      { ...EMPTY, kind: 'mention', at: '@name', label: '@name' },
    ]);
    const [a] = inventory('[[/a]] @name').sites;
    expect([a.titleTokens, a.referenceUses]).toEqual([[], []]);
  });

  it('records the label and destination of a raw-space link, escapes and notations included', () => {
    expect(sites('[x @q](/a b) [e\\*](/p q)')).toEqual([
      expect.objectContaining({ kind: 'raw-space-link', label: 'x @q', labelToken: 'x @q', destinationToken: '/a b' }),
      expect.objectContaining({ kind: 'raw-space-link', label: 'e*', labelToken: 'e\\*', destinationToken: '/p q' }),
    ]);
    // A label that starts with a character reference has no rewritable range.
    expect(sites('[&amp;x](/a b)')).toEqual([expect.objectContaining({ label: '&x', labelToken: null, destinationToken: '/a b' })]);
  });

  it('reads notations inside the label of a link', () => {
    expect(sites('[[[/z]] @w](/o)').map((site) => [site.kind, site.label])).toEqual([
      ['link', '[[/z]] @w'],
      ['wikilink', '/z'],
    ]);
  });
});

describe('AC-4: HTML sites', () => {
  it('records every title, repeats and unquoted values included', () => {
    const body = '<a href="/x" title="a&amp;b" title=c title>t</a>';
    expect(sites(body)).toEqual([
      {
        ...EMPTY,
        kind: 'html-link',
        at: 'href="/x"',
        label: 't',
        title: 'a&b',
        titleTokens: [
          ['title="a&amp;b"', 'a&b'],
          ['title=c', 'c'],
          ['title', ''],
        ],
      },
    ]);
  });

  it('has no title tokens when one is split across quoted lines', () => {
    const body = '> <a href="/q" title="a\n> b">m</a>';
    expect(sites(body)).toEqual([{ ...EMPTY, kind: 'html-link', at: 'href="/q"', label: 'm', title: 'a\nb' }]);
  });

  it('labels links with their text, images with their alt and frames with their title', () => {
    const body = '<a href="/a">one <b>two</b></a> <img src=/i.png alt="al&quot;"> <img src=/j.png>\n\n<iframe src="https://ok.example/e" title="T"></iframe>';
    expect(sites(body).map((site) => [site.kind, site.label, site.elementLocation])).toEqual([
      ['html-link', 'one two', null],
      ['html-image', 'al"', null],
      ['html-image', null, null],
      ['html-frame', 'T', '<iframe src="https://ok.example/e" title="T"></iframe>'],
    ]);
  });

  it('takes the label from a link the parser reopens', () => {
    expect(sites('<p><a href="/x">one</p><p>two</p>')[0].label).toBe('one');
    expect(sites('<p><a href="/x"></p><p>two</p>')[0].label).toBe('two');
    expect(sites('<a href="/x"><p>one</a>two</p>')[0].label).toBe('one');
    expect(sites('<a href="/x"></a>')[0].label).toBe('');
  });

  it('covers an iframe up to the first closing tag, and lists no unclosed one', () => {
    const body = '<iframe src="https://ok.example/1">a </IFRAME > b\n\n<iframe src="https://ok.example/2">';
    expect(sites(body)).toEqual([
      { ...EMPTY, kind: 'html-frame', at: 'src="https://ok.example/1"', label: null, elementLocation: '<iframe src="https://ok.example/1">a </IFRAME >' },
    ]);
  });
});

describe('AC-5: the rendered projection', () => {
  it('has entries for a body of Markdown only', () => {
    const body = 'a **b** [c](/c)';
    expect(entriesOf(body).map((entry) => [entry.tagName, entry.text, cut(body, entry.location), cut(body, entry.linkLocation)])).toEqual([
      [null, 'a ', 'a ', null],
      [null, 'b', 'b', null],
      [null, ' ', ' ', null],
      ['a', 'c', '[c](/c)', '[c](/c)'],
      [null, 'c', 'c', '[c](/c)'],
    ]);
  });

  it('keeps a refused link and shows the alt of a refused image', () => {
    const body = '<a href="javascript:x">j</a> <img src="x:y" alt="nope">';
    const [link] = elementsOf(body, 'a');
    expect([link.href, link.text]).toEqual([null, 'j']);
    expect(entriesOf(body).some((entry) => entry.tagName === null && entry.text.includes('nope'))).toBe(true);
    expect(elementsOf(body, 'img')).toEqual([]);
  });

  it('records elements with a title inside a link', () => {
    const body = '<a href="/z"><span title="st">in</span></a>';
    const [span] = elementsOf(body, 'span');
    expect([span.title, cut(body, span.location), cut(body, span.linkLocation)]).toEqual(['st', '<span title="st">', '<a href="/z">']);
  });

  it('gives each cell of nested raw tables its own text', () => {
    const body = '<table><tr><td><table><tr><td>in</td></tr></table>out</td></tr></table>';
    expect(elementsOf(body, 'td').map((entry) => entry.text)).toEqual(['out', 'in']);
  });

  it('succeeds for a raw table alone, with and without its implied elements', () => {
    for (const body of ['<table><tr><td>x</td></tr></table>', '<table><td>x</td></table>']) {
      expect(elementsOf(body, 'td').map((entry) => [entry.text, cut(body, entry.location)])).toEqual([['x', '<td>']]);
    }
  });

  it('places a reopened link where it was opened', () => {
    const body = '<p><a href="/x">one</p><p>two</p>';
    const links = elementsOf(body, 'a').filter((entry) => entry.text === 'two');
    expect(links.map((entry) => [cut(body, entry.location), cut(body, entry.linkLocation)])).toEqual([['<a href="/x">', '<a href="/x">']]);
  });

  it('gives a copy the parser made without a position the location of the element it repeats', () => {
    const body = '<a href="/x"><p>one</a>two</p>';
    const links = elementsOf(body, 'a');
    expect(links.map((entry) => [entry.text, cut(body, entry.linkLocation)])).toEqual([
      ['', '<a href="/x">'],
      ['one', '<a href="/x">'],
    ]);
  });

  it('spans every node a merged text comes from', () => {
    // The unrecovered raw-space link splits the text in two; the parser merges it again.
    const body = 'a \\[x](/a b) c';
    const [text] = entriesOf(body);
    expect([text.text, cut(body, text.location)]).toEqual(['a [x](/a b) c', body]);
    const raw = 'a<font>b</font>c';
    expect(entriesOf(raw).map((entry) => [entry.text, cut(raw, entry.location)])).toEqual([['abc', 'a<font>b</font>c']]);
  });

  it('records an image a figure is made around, and not the figure', () => {
    const body = '![p](/p.png){align=center}';
    const entries = entriesOf(body);
    expect(entries.map((entry) => entry.tagName)).toEqual(['img']);
    expect(cut(body, entries[0].location)).toBe('![p](/p.png)');
  });

  it('gives a heading id only to headings Markdown made', () => {
    const body = '# H\n\n<h2 id="raw">raw</h2>\n\n##v1\n\ntext[^1]\n\n[^1]: f';
    const headings = (configuration: string) =>
      entriesOf(body, configuration)
        .filter((entry) => /^h\d$/.test(entry.tagName ?? ''))
        .map((entry) => [entry.tagName, entry.text, entry.headingId, cut(body, entry.location)]);
    expect(headings('core/source/plain/flat/strict')).toEqual([
      ['h1', 'H', 'h', '# H'],
      ['h2', 'raw', null, '<h2 id="raw">'],
    ]);
    expect(headings('core/v1/plain/section/strict')).toEqual([
      ['h1', 'H', 'h', '# H'],
      ['h2', 'raw', null, '<h2 id="raw">'],
      ['h2', 'v1', null, '##v1'],
    ]);
  });

  it('locates the links of the notations, which the parser gave no position', () => {
    const body = 'see [[/a|A]] and @b and www.c.example';
    expect(elementsOf(body, 'a').map((entry) => [entry.text, cut(body, entry.location)])).toEqual([
      ['A', '[[/a|A]]'],
      ['@b', '@b'],
      ['www.c.example', 'www.c.example'],
    ]);
  });

  it('projects highlighted code in both forms', () => {
    const body = '```js\nc\n```\n\ntail';
    const configurations = new Set(inventory(body).rendered.map((entry) => entry.configuration));
    expect(configurations).toContain('core/source/plain/flat/strict');
    expect(configurations).toContain('core/source/generated/flat/relaxed');
    expect(entriesOf(body).map((entry) => [entry.tagName, entry.text])).toEqual([
      ['code', ''],
      [null, 'c\n'],
      [null, 'tail'],
    ]);
    // Nothing of the highlighted block is the author's.
    expect(entriesOf(body, 'core/source/generated/flat/strict').map((entry) => entry.text)).toEqual(['tail']);
  });

  it('projects both profiles of a body with a `$`', () => {
    const configurations = new Set(inventory('$x$ # h').rendered.map((entry) => entry.configuration.split('/')[0]));
    expect([...configurations]).toEqual(['core', 'katex']);
  });
});

describe('AC-7: reads are proportional to the number of items', () => {
  afterEach(() => jest.restoreAllMocks());

  /** Counts what the listing reads of `body`. */
  function measure(body: string) {
    const written: string[] = [];
    const real = markdownParser.requireEsm;
    jest.spyOn(markdownParser, 'requireEsm').mockImplementation((id) => {
      if (id !== 'parse5') return real(id);
      const parse5 = real(id) as { Tokenizer: new (...args: unknown[]) => { write(chunk: string, isLast: boolean): void } };
      class Recording extends parse5.Tokenizer {
        write(chunk: string, isLast: boolean): void {
          written.push(chunk);
          super.write(chunk, isLast);
        }
      }
      return { ...parse5, Tokenizer: Recording };
    });
    const read = jest.spyOn(htmlTags, 'readStartTag');
    const indexed = jest.spyOn(htmlTags, 'indexClosingTags');
    const find = jest.spyOn(htmlTags, 'findClosingTag');
    const { rendered } = enumerateBodyRewriteSites(body);
    const result = {
      read: read.mock.calls.length,
      find: find.mock.calls.length,
      indexed: indexed.mock.calls.map(([value], i) => ({ value, found: (indexed.mock.results[i].value as number[]).length })),
      written,
      rendered: rendered.length,
      text: rendered.reduce((total, entry) => total + entry.text.length, 0),
    };
    jest.restoreAllMocks();
    return result;
  }

  it.each([
    ['unclosed links across paragraphs', (n: number) => '<p><a href="/x">one</p>\n\ntwo\n\n'.repeat(n), '<a href="/x">'],
    ['frames in one html node', (n: number) => '<iframe src="https://e.example/"></iframe>'.repeat(n), '<iframe src="https://e.example/">'],
  ])('for %s', (_name, make, longestTag) => {
    const n = 40;
    const small = measure(make(n));
    const body = make(2 * n);
    const large = measure(body);
    for (const key of ['read', 'find', 'rendered', 'text'] as const) expect(large[key]).toBeLessThanOrEqual(2 * small[key] + 100);
    for (const { value, found } of large.indexed) expect(found).toBe(value.split('</iframe').length - 1);
    expect(new Set(large.indexed.map((entry) => entry.value)).size).toBe(large.indexed.length);
    for (const chunk of large.written) expect(chunk.length).toBeLessThanOrEqual(longestTag.length);
    expect(large.written.reduce((total, chunk) => total + chunk.length, 0)).toBeLessThanOrEqual(2 * body.length);
  });
});

describe('AC-8: errors and exports', () => {
  afterEach(() => jest.restoreAllMocks());

  it('refuses a body over the limit', () => {
    const error = failure('x'.repeat(IMPORT_LIMITS.bodyBytes + 1));
    expect([error.code, error.context]).toEqual(['import.bound.exceeded', { limit: IMPORT_LIMITS.bodyBytes }]);
  });

  it('carries nothing of the body when the parser fails', () => {
    jest.spyOn(markdownParser, 'createCrowiProfileProcessor').mockImplementation(() => {
      throw new Error('secret body');
    });
    const error = failure('secret body');
    expect(error.code).toBe('import.link.parse_failed');
    expect(`${error.message} ${error.stack} ${JSON.stringify(error.context)}`).not.toContain('secret');
  });

  it('fails where the existing enumeration cannot locate a destination', () => {
    expect(failure('&#64;alice と @alice').code).toBe('import.link.unlocated_destination');
  });

  it('exports the function and no helper', () => {
    expect(typeof index.enumerateBodyRewriteSites).toBe('function');
    for (const name of ['enumerateProfileDestinations', 'readStartTag', 'scanStartTag', 'indexClosingTags', 'findClosingTag', 'createRenderedProjection']) {
      expect(Object.keys(index)).not.toContain(name);
    }
  });
});
