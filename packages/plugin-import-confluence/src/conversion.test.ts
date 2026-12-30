import { ImportDiagnosticSchema, ImportSourceFailureError } from '@crowi/import-contract';

import { scrubText } from './scrub';
import { context, convert, convertAndLink, limits, page, type Run, readBack, type Shape, textOf, xml } from './test-fixtures';

const shapes = (storage: string): Shape[] => readBack(convertAndLink(storage).body);
const p = (...runs: Run[]): Shape => ({ type: 'p', runs });
const t = (text: string, m = '', l?: string): Run => ({ t: text, m, ...(l === undefined ? {} : { l }) });
const messages = (storage: string): string[] => convert(storage).diagnostics.map((diagnostic) => diagnostic.message);
const macro = (name: string, inner = '') => `<ac:structured-macro ac:name="${name}">${inner}</ac:structured-macro>`;
const param = (name: string, value: string) => `<ac:parameter ac:name="${name}">${value}</ac:parameter>`;
const rich = (inner: string) => `<ac:rich-text-body>${inner}</ac:rich-text-body>`;
const plain = (inner: string) => `<ac:plain-text-body><![CDATA[${inner}]]></ac:plain-text-body>`;

describe('text and formatting', () => {
  test('headings, marks, breaks, rules and quotes', () => {
    expect(
      shapes(
        '<h1>One</h1><h6>Six</h6><p><strong>b</strong> <b>b2</b> <em>i</em> <i>i2</i> <s>s</s> <del>d</del> <code>c</code> <tt>t</tt></p><hr/><blockquote><p>q</p></blockquote><p>a<br/>b</p>',
      ),
    ).toEqual([
      { type: 'h', depth: 1, runs: [t('One')] },
      { type: 'h', depth: 6, runs: [t('Six')] },
      p(
        t('b', 'b'),
        t(' '),
        t('b2', 'b'),
        t(' '),
        t('i', 'i'),
        t(' '),
        t('i2', 'i'),
        t(' '),
        t('s', 's'),
        t(' '),
        t('d', 's'),
        t(' '),
        t('c', 'c'),
        t(' '),
        t('t', 'c'),
      ),
      { type: 'hr' },
      { type: 'quote', alert: null, children: [p(t('q'))] },
      p(t('a\nb')),
    ]);
  });

  test('collapses whitespace outside pre and CDATA, and keeps a non-breaking space', () => {
    expect(shapes('<p>\n  a \n\t b&nbsp; c  <br/>  d  </p>')).toEqual([p(t('a b\u00a0 c\nd'))]);
    expect(shapes('<p><![CDATA[a   b]]></p>')).toEqual([p(t('a   b'))]);
  });

  test('a strikethrough span, and spans without a style say nothing', () => {
    expect(shapes('<p><span style="text-decoration: line-through;">x</span></p>')).toEqual([p(t('x', 's'))]);
    expect(messages('<p><span>x</span></p><p><span style="text-decoration: line-through">y</span></p>')).toEqual([]);
    expect(messages('<p><span style="color: red">x</span><u>y</u><sup>z</sup></p>')).toHaveLength(3);
  });

  test('headings and line breaks in a heading', () => {
    expect(shapes('<h2>a<br/>b</h2>')).toEqual([{ type: 'h', depth: 2, runs: [t('a\nb')] }]);
  });
});

describe('lists, tasks and layout', () => {
  test('two ol of start 1 and a ul stay three lists; start sets the number', () => {
    const result = shapes('<ol start="1"><li>a</li></ol><ol start="1"><li>b</li></ol><ul><li>c</li></ul><ol start="7"><li>d</li><li>e</li></ol>');
    expect(result.filter((shape) => shape.type === 'list').map((shape) => shape.type === 'list' && [shape.ordered, shape.start, shape.items.length])).toEqual([
      [true, 1, 1],
      [true, 1, 1],
      [false, null, 1],
      [true, 7, 2],
    ]);
  });

  test('the first inline run is the item line and other blocks are indented in the item', () => {
    expect(shapes('<ul><li><p>a</p><p>b</p><ul><li>c</li></ul></li></ul>')).toEqual([
      {
        type: 'list',
        ordered: false,
        start: null,
        items: [
          {
            checked: null,
            children: [p(t('a')), p(t('b')), { type: 'list', ordered: false, start: null, items: [{ checked: null, children: [p(t('c'))] }] }],
          },
        ],
      },
    ]);
  });

  test('tasks', () => {
    const task = (status: string, body: string) =>
      `<ac:task><ac:task-id>1</ac:task-id><ac:task-status>${status}</ac:task-status><ac:task-body>${body}</ac:task-body></ac:task>`;
    const storage = `<ac:task-list>${task('complete', 'done')}${task('incomplete', '')}${task('wip', 'x<ul><li>n</li></ul>')}</ac:task-list>`;
    const [list] = shapes(storage);
    expect(list.type === 'list' && list.items.map((item) => item.checked)).toEqual([true, false, false]);
    expect(convert(storage).body).toContain('- [ ]\n  <br>');
    expect(convert(storage).body).toContain('(状態: wip) x');
    expect(messages(storage)).toEqual(['An unknown task status is written as text.']);
  });

  test('a layout is written in order with its loss diagnosed', () => {
    const storage =
      '<ac:layout><ac:layout-section><ac:layout-cell><p>a</p></ac:layout-cell><ac:layout-cell><p>b</p></ac:layout-cell></ac:layout-section></ac:layout>';
    expect(shapes(storage)).toEqual([p(t('a')), p(t('b'))]);
    expect(messages(storage)).toContain('The side by side layout is not kept.');
  });
});

const HOSTILE = [
  '---',
  '===',
  '***',
  '___',
  '[[x]]',
  '@a',
  '@a@b',
  ':smile:',
  'https://example.com/a?b=1&c=2',
  'www.example.com',
  'foo@example.com',
  '](/x y)',
  '<script>alert(1)</script>',
  '$x$ and $$y$$',
  '[!NOTE]',
  '`a` `b`',
  '# h',
  '> q',
  '- i',
  '1. o',
  '| a | b |',
  '{width=10}',
  '![a](b)',
  '[a](b)',
  '&amp;',
  '\\',
  'a!',
  '    spaces',
  'a::b',
  '~~s~~',
];

/** Every place a string may stand in; each reads back as the same characters and only the written links. */
const CONTEXTS: [string, (text: string) => string][] = [
  ['paragraph', (s) => `<p>${s}</p>`],
  ['heading', (s) => `<h2>${s}</h2>`],
  ['cell', (s) => `<table><tbody><tr><th>h</th></tr><tr><td>${s}</td></tr></tbody></table>`],
  ['link label', (s) => `<p><a href="https://e.test/l">${s}</a></p>`],
  ['list', (s) => `<ul><li><p>${s}</p><ul><li>${s}</li></ul></li></ul>`],
  ['quote', (s) => `<blockquote><p>${s}</p><ul><li>${s}</li></ul></blockquote>`],
  ['task', (s) => `<ac:task-list><ac:task><ac:task-status>complete</ac:task-status><ac:task-body>${s}</ac:task-body></ac:task></ac:task-list>`],
  ['bold', (s) => `<p>x <strong>${s}</strong> y</p>`],
];

/** The texts of the runs, in order, of every paragraph, heading and cell. */
function texts(list: readonly Shape[]): string[] {
  return list.flatMap((shape): string[] => {
    if (shape.type === 'p' || shape.type === 'h') return [textOf(shape.runs)];
    if (shape.type === 'quote') return texts(shape.children);
    if (shape.type === 'list') return shape.items.flatMap((item) => texts(item.children));
    if (shape.type === 'table') return shape.rows.flatMap((row) => row.map(textOf));
    if (shape.type === 'comment') return [];
    return [`<unexpected ${shape.type}>`];
  });
}

const collapsed = (text: string): string => text.replace(/[ \t\n]+/g, ' ').replace(/^ | $/g, '');

function expectKept(name: string, make: (s: string) => string, source: string): void {
  const converted = convertAndLink(make(xml(source)));
  const links = converted.written.map((link) => link.address);
  expect([name, source, links]).toEqual([name, source, name === 'link label' && collapsed(source) !== '' ? ['https://e.test/l'] : links.filter(() => false)]);
  const found = texts(readBack(converted.body));
  const expected = collapsed(source);
  const occurrences = name === 'list' || name === 'quote' ? 2 : 1;
  const wrapped = name === 'bold' ? `x ${expected} y`.replace(/ +/g, ' ') : expected;
  if (name === 'cell') expect([name, source, found]).toEqual([name, source, ['h', wrapped]]);
  else expect([name, source, found]).toEqual([name, source, new Array(occurrences).fill(wrapped)]);
  expect(converted.body.startsWith('---')).toBe(false);
}

describe('hostile strings keep their characters and lead nowhere', () => {
  test.each(CONTEXTS)('in a %s', (name, make) => {
    for (const source of HOSTILE) expectKept(name, make, source);
  });

  test('with random strings from a fixed seed', () => {
    let seed = 0x5eed;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let v = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      v = (v + Math.imul(v ^ (v >>> 7), 61 | v)) ^ v;
      return ((v ^ (v >>> 14)) >>> 0) / 4294967296;
    };
    const fragments = [
      ...HOSTILE,
      'a',
      'B',
      ' ',
      '\n',
      '\t',
      'é',
      '日本',
      '。',
      '😀',
      '*',
      '_',
      '~',
      '`',
      '[',
      ']',
      '(',
      ')',
      '<',
      '>',
      '&',
      '$',
      '|',
      '#',
      '!',
      '-',
      '+',
      '=',
      ':',
      '.',
      '@',
      '{',
      '}',
      '"',
      "'",
      'http://',
      '.co',
      '2)',
    ];
    for (let i = 0; i < 1500; i++) {
      const source = Array.from({ length: 1 + Math.floor(random() * 6) }, () => fragments[Math.floor(random() * fragments.length)]).join('');
      // A URL carrying credentials is removed by design; it is covered with the removal.
      if (collapsed(source) === '' || scrubText(source) !== source) continue;
      const [name, make] = CONTEXTS[i % CONTEXTS.length];
      expectKept(name, make, source);
    }
  }, 120_000);

  test('adjacent code elements and elements split in two read as one', () => {
    expect(shapes('<p><code>a</code><code>b</code></p>')).toEqual([p(t('ab', 'c'))]);
    expect(shapes('<p><span>[</span><span>[x]]</span></p>')).toEqual([p(t('[[x]]', 'c'))]);
  });

  test('a link of a reserved scheme is written as text', () => {
    const storage = '<p><a href=" Confluence-user:x">me</a> <ac:link><ri:url ri:value="confluence-attachment:1/a"/></ac:link></p>';
    const converted = convertAndLink(storage);
    expect(converted.written).toEqual([]);
    expect(texts(readBack(converted.body))[0]).toContain('confluence-attachment:1/a');
    expect(messages(storage)).toContain('A link with a confluence- scheme is written as text.');
  });

  test('an empty href is only text, and a link is never empty', () => {
    expect(shapes('<p><a href="">x</a></p>')).toEqual([p(t('x'))]);
    expect(shapes('<p><a href="https://e.test/a"></a></p>')).toEqual([p(t('https://e.test/a', '', 'https://e.test/a'))]);
    expect(shapes('<p><ac:link><ri:url ri:value="https://e.test/b"/></ac:link></p>')).toEqual([p(t('https://e.test/b', '', 'https://e.test/b'))]);
    expect(convert('<p><ac:link><ri:url/></ac:link></p>').body).toContain('未対応の要素 ac:link');
  });

  test('a link in the text of a link keeps only its text, diagnosed once', () => {
    const storage = '<p><a href="https://e.test/o">a <a href="https://e.test/i">b</a> <ac:link><ri:user ri:account-id="acc-1"/></ac:link></a></p>';
    const converted = convertAndLink(storage);
    expect(converted.written.map((link) => link.address)).toEqual(['https://e.test/o']);
    expect(converted.personIds).toEqual(['acc-1']);
    expect(messages(storage).filter((message) => message.startsWith('A link inside'))).toHaveLength(2);
  });

  test('unknown attributes are diagnosed once per element and name', () => {
    const storage = '<p class="c" data-x="1" onclick="x()">a</p><p onclick="y()">b</p><p local-id="1" id="2">c</p>';
    const found = convert(storage).diagnostics;
    expect(found.map((diagnostic) => [diagnostic.message, diagnostic.sourceLocation])).toEqual([['An attribute of an element is not kept (p).', '0']]);
    expect(convert(storage).body).not.toContain('x()');
  });
});

describe('tables and code', () => {
  const table = (rows: string) => `<table><tbody>${rows}</tbody></table>`;

  test('a header row, or an empty one, and merged cells at their top left', () => {
    const [header] = shapes(table('<tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr>'));
    expect(header.type === 'table' && header.rows.map((row) => row.map(textOf))).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
    const merged = table('<tr><td rowspan="2" colspan="2">a</td><td>b</td></tr><tr><td>c</td></tr><tr><td>d</td><th>e</th></tr>');
    const [shape] = shapes(merged);
    expect(shape.type === 'table' && shape.rows.map((row) => row.map(textOf))).toEqual([
      ['', '', ''],
      ['a', '', 'b'],
      ['', '', 'c'],
      ['d', 'e', ''],
    ]);
    expect(messages(merged)).toContain('Row headers and merged cells of a table are not kept.');
    const head = shapes('<table><thead><tr><td>h</td></tr></thead><tbody><tr><td>v</td></tr></tbody></table>')[0];
    expect(head.type === 'table' && head.rows.map((row) => row.map(textOf))).toEqual([['h'], ['v']]);
  });

  test('pipes, backslashes and blocks in a cell, including nested tables', () => {
    const storage = table(
      `<tr><th>a|b</th><th><code>c\\|d</code></th></tr><tr><td><p>x</p><ul><li>y</li></ul></td><td>${table('<tr><td>1</td><td>2</td></tr><tr><td>3</td></tr>')}</td></tr>`,
    );
    const [shape] = shapes(storage);
    expect(shape.type === 'table' && shape.rows.map((row) => row.map(textOf))).toEqual([
      ['a|b', 'c\\|d'],
      ['x\n• y', '1 ／ 2\n3 ／ '],
    ]);
    expect(messages(storage)).toContain('Blocks in a place that holds one line are written with line breaks.');
  });

  test('a table without cells is left out and its stray content stays', () => {
    expect(shapes('<table><tbody><tr/></tbody></table>')).toEqual([]);
    expect(messages('<table><tbody><tr/></tbody></table>')).toContain('A table without cells is not written.');
    expect(shapes('<table><caption>cap</caption><tr><td>a</td></tr></table>')[0]).toEqual(p(t('cap')));
  });

  test('references inside preformatted text follow it, each once', () => {
    const converted = convertAndLink('<pre>see <ac:link><ri:page ri:content-title="Target page"/></ac:link></pre>');
    expect(converted.written.map((link) => link.address)).toEqual(['confluence-title:DOC/Target%20page']);
  });

  test('code blocks keep their bytes in a fence longer than their backticks', () => {
    const source = 'a ``` b\n\n\t  c  \n';
    expect(shapes(macro('code', `${param('language', 'js')}${plain(source)}`))).toEqual([{ type: 'code', lang: 'js', value: source }]);
    expect(shapes('<pre>x  y</pre>')).toEqual([{ type: 'code', lang: null, value: 'x  y' }]);
    expect(shapes(macro('code', `${param('language', 'a b')}${plain('z')}`))).toEqual([{ type: 'code', lang: null, value: 'z' }]);
    expect(messages(macro('code', `${param('language', 'js')}${param('title', 'T')}${plain('z')}`))).toEqual([]);
    expect(messages(macro('code', `${param('linenumbers', 'true')}${plain('z')}`))).toHaveLength(1);
    for (const nested of [`<ul><li>${macro('code', plain('a\n\nb'))}</li></ul>`, `<blockquote>${macro('code', plain('a\n\nb'))}</blockquote>`]) {
      const found = JSON.stringify(shapes(nested));
      expect(found).toContain('"value":"a\\n\\nb"');
    }
  });

  test('code with an empty line in a heading and in the text of a link is code line by line', () => {
    const code = macro('code', plain('a\n\nb'));
    for (const storage of [`<h2>${code}</h2>`, `<p><ac:link><ri:page ri:content-title="Target page"/><ac:link-body>${code}</ac:link-body></ac:link></p>`]) {
      const [shape] = shapes(storage);
      expect((shape.type === 'h' || shape.type === 'p') && shape.runs.map((run) => [run.t, run.m])).toEqual([
        ['a', 'c'],
        ['\n\n', ''],
        ['b', 'c'],
      ]);
    }
  });
});

describe('macros and elements', () => {
  const lines = (storage: string) => convert(storage).body;

  test.each(['info', 'note', 'warning', 'tip'])('%s is a quote with its label', (name) => {
    const label = name[0].toUpperCase() + name.slice(1);
    expect(shapes(macro(name, rich('<p>b</p>')))).toEqual([{ type: 'quote', alert: null, children: [p(t(label, 'b')), p(t('b'))] }]);
    expect(shapes(macro(name, `${param('title', 'T')}${rich('<p>b</p>')}`))[0]).toMatchObject({ children: [p(t(`${label}: T`, 'b')), p(t('b'))] });
    expect(messages(macro(name, rich('<p>b</p>')))).toEqual([`A macro is written in another form (${name}).`]);
  });

  test('expand and panel put their title in bold', () => {
    expect(shapes(macro('expand', `${param('', 'More')}${rich('<p>b</p>')}`))).toEqual([p(t('More', 'b')), p(t('b'))]);
    expect(shapes(macro('panel', `${param('title', 'P')}${param('bgColor', 'red')}${rich('<p>b</p>')}`))).toEqual([p(t('P', 'b')), p(t('b'))]);
  });

  test('the macros without a body stay within a paragraph', () => {
    expect(
      shapes(`<p>a ${macro('toc')} b ${macro('anchor', param('', 'x'))} ${macro('status', `${param('title', 'OK')}${param('colour', 'Green')}`)}</p>`),
    ).toEqual([p(t('a [Confluence: 目次] b [Confluence: anchor x] [Confluence: ステータス OK]'))]);
  });

  test('an unsupported macro leaves a line and its body, also when nested', () => {
    const storage = macro('jira', `${param('title', 'T')}${param('key', 'ABC-1')}${rich(macro('chart', plain('data')))}`);
    expect(lines(storage)).toContain('\\[Confluence: 未対応 macro jira\\] — T');
    expect(lines(storage)).toContain('\\[Confluence: 未対応 macro chart\\]');
    expect(lines(storage)).toContain('data');
    expect(lines(storage)).not.toContain('ABC-1');
    expect(lines(macro('bad name', ''))).toContain('未対応 macro unknown');
    expect(lines('<ac:macro ac:name="widget"/>')).toContain('未対応 macro widget');
    expect(messages(storage)).toHaveLength(2);
  });

  test.each([
    `<p>a ${macro('jira')} b</p>`,
    macro('jira'),
    `<ul><li>${macro('jira')}</li></ul>`,
    `<table><tbody><tr><td>${macro('jira')}</td></tr></tbody></table>`,
    `<p><a href="https://e.test">${macro('jira')}</a></p>`,
    `<h1>${macro('jira')}</h1>`,
    macro('info', rich(macro('jira'))),
    `<ac:task-list><ac:task><ac:task-body>${macro('jira')}</ac:task-body></ac:task></ac:task-list>`,
  ])('an unsupported macro never vanishes: %s', (storage) => {
    const converted = convertAndLink(storage);
    expect(converted.body).toContain('未対応 macro jira');
    expect(converted.diagnostics.length).toBeGreaterThan(0);
  });

  test('unknown elements keep their content, or leave a line', () => {
    expect(shapes('<div><p>a</p><a href="https://e.test/x">l</a></div>')).toEqual([p(t('a')), p(t('l', '', 'https://e.test/x'))]);
    expect(lines('<p>a <ac:placeholder/> b</p>')).toContain('未対応の要素 ac:placeholder');
    expect(lines('<foreign xmlns="urn:x">kept</foreign>')).toBe('kept');
    for (const name of ['script', 'style']) {
      const converted = convert(`<${name}>secretbody()</${name}>`);
      expect(converted.body).not.toContain('secretbody');
      expect(converted.body).toContain(`未対応の要素 ${name}`);
      expect(converted.diagnostics).toHaveLength(1);
    }
  });

  test('time, emoticons, comment markers and adf extensions, in their shapes and not', () => {
    expect(shapes('<p><time datetime="2026-12-27"/> <time datetime="2026-12-27T10:00:00+09:00"/></p>')).toEqual([p(t('2026-12-27 2026-12-27T10:00:00+09:00'))]);
    expect(lines('<p><time datetime="tomorrow"/></p>')).toContain('未対応の要素 time');
    expect(lines('<p><time datetime="2026-12-27">x</time></p>')).toBe('x');
    expect(shapes('<p><ac:emoticon ac:name="smile" ac:emoji-fallback="🙂" ac:emoji-id="1"/></p>')).toEqual([p(t('🙂'))]);
    expect(shapes('<p><ac:emoticon ac:name="smile" ac:emoji-shortname=":smile:"/></p>')).toEqual([p(t(':smile:', 'c'))]);
    expect(shapes('<p><ac:emoticon ac:name="tick"/></p>')).toEqual([p(t('tick', 'c'))]);
    expect(lines('<p><ac:emoticon/></p>')).toContain('未対応の要素 ac:emoticon');
    expect(shapes('<p><ac:inline-comment-marker ac:ref="r">a <strong>b</strong></ac:inline-comment-marker> c</p>')).toEqual([p(t('a '), t('b', 'b'), t(' c'))]);
    expect(messages('<p><ac:inline-comment-marker ac:ref="r">a</ac:inline-comment-marker></p>')).toEqual([]);
    expect(messages('<p><ac:inline-comment-marker ac:other="1">a</ac:inline-comment-marker></p>')).not.toEqual([]);
    const adf =
      '<ac:adf-extension><ac:adf-node type="panel"><ac:adf-content>body</ac:adf-content></ac:adf-node><ac:adf-fallback><p>body</p></ac:adf-fallback></ac:adf-extension>';
    expect(lines(adf)).toBe('body');
    expect(messages(adf)).toEqual(['Only the fallback of an extension is kept.']);
  });
});

describe('names of the input that are object properties', () => {
  const NAMES = ['constructor', 'toString', '__proto__', 'valueOf', 'hasOwnProperty'];

  test.each(NAMES)('%s as an element, a namespace and a value', (name) => {
    for (const storage of [
      `<${name} a="1">kept</${name}>`,
      `<${name} a="1"/>`,
      `<x xmlns="${name}" a="1">kept</x>`,
      `<x:y xmlns:x="${name}" x:a="1">kept</x:y>`,
      `<p ${name}="1">kept</p>`,
      `<p><ac:link><ri:page ri:content-title="${name}"/></ac:link><ac:link><ri:user ri:account-id="${name}"/></ac:link></p>`,
      `<p><ac:image><ri:attachment ri:filename="${name}"/></ac:image></p>`,
      macro(name, rich('<p>kept</p>')),
    ]) {
      const converted = convertAndLink(storage);
      expect(converted.body).not.toBe('');
      for (const diagnostic of converted.diagnostics) expect(ImportDiagnosticSchema.parse(diagnostic)).toEqual(diagnostic);
    }
  });
});

describe('a macro inside an element that is not read for content', () => {
  const jira = macro('jira');
  /** A macro is written as its notice, or a diagnostic says it is not kept. */
  const accounted = (storage: string): boolean => {
    const converted = convertAndLink(storage);
    return (
      converted.body.includes('未対応 macro jira') ||
      converted.diagnostics.some((diagnostic) => /^(?:A macro in a part|Formatting inside preformatted text)/.test(diagnostic.message))
    );
  };

  test.each([
    `<p>a<br>${jira}</br>b</p>`,
    `<hr>${jira}</hr>`,
    `<pre><br>${jira}</br></pre>`,
    `<p><img src="https://e.test/i.png">${jira}</img></p>`,
    `<p><img alt="a">${jira}</img></p>`,
    `<p><ri:user ri:account-id="acc-1">${jira}</ri:user></p>`,
    `<p><ri:user ri:account-id="acc-1"><ri:page ri:content-title="x">${jira}</ri:page></ri:user></p>`,
    `<p><ri:page ri:content-title="Target page">${jira}</ri:page></p>`,
    `<p><ac:link><ri:page ri:content-title="Target page">${jira}</ri:page></ac:link></p>`,
    `<p><ac:link><ri:url ri:value="https://e.test/u">${jira}</ri:url><ac:link-body>l</ac:link-body></ac:link></p>`,
    `<p><ac:link><ri:attachment ri:filename="photo.png">${jira}</ri:attachment></ac:link></p>`,
    `<p><ac:link><ri:attachment ri:filename="photo.png"><ri:page ri:content-title="Target page">${jira}</ri:page></ri:attachment></ac:link></p>`,
    `<p><ac:image><ri:attachment ri:filename="photo.png">${jira}</ri:attachment></ac:image></p>`,
    `<p><ac:image><ri:url ri:value="https://e.test/u">${jira}</ri:url></ac:image></p>`,
    `<p><ac:image><ri:attachment ri:filename="photo.png"/><ri:url>${jira}</ri:url></ac:image></p>`,
    `<p><ac:image>${jira}</ac:image></p>`,
    `<ac:task-list><ac:task><ac:task-id>${jira}</ac:task-id><ac:task-body>t</ac:task-body></ac:task></ac:task-list>`,
    `<ac:task-list><ac:task>${jira}<ac:task-body>t</ac:task-body></ac:task></ac:task-list>`,
    `<ac:task-list><ac:task><ac:task-status>${jira}</ac:task-status><ac:task-body>t</ac:task-body></ac:task></ac:task-list>`,
    macro('info', `${param('title', jira)}${rich('<p>b</p>')}`),
    macro('code', `${param('title', jira)}${plain('b')}`),
    macro('code', `<ac:plain-text-body>${jira}</ac:plain-text-body>`),
  ])('is accounted for: %s', (storage) => {
    expect(accounted(storage)).toBe(true);
  });

  test('text in those places and directly in a link stays', () => {
    const storage =
      '<p>a<br>b1</br></p><p><img src="https://e.test/i.png">c1</img> <ri:user ri:account-id="acc-1">d1</ri:user></p><p><ac:link><ri:page ri:content-title="Target page">e1</ri:page>f1</ac:link></p>';
    const { body } = convertAndLink(storage);
    for (const text of ['b1', 'c1', 'd1', 'e1', 'f1']) expect(body).toContain(text);
  });
});

describe('diagnostics and limits', () => {
  const private_ =
    '<ac:structured-macro ac:name="secretmacro"><ac:rich-text-body><p onclick="Private" SecretAttribute="1">SecretText <a href="confluence-x:https://secret.test">Title</a></p></ac:rich-text-body></ac:structured-macro><p>[[SecretPage]] SecretText</p>';

  test('pass the schema, carry no content, and are the same on every run', () => {
    const first = convert(private_);
    expect(first.diagnostics.length).toBeGreaterThan(2);
    for (const diagnostic of first.diagnostics) {
      expect(ImportDiagnosticSchema.parse(diagnostic)).toEqual(diagnostic);
      expect(diagnostic.code).toBe('import.confluence.body_conversion');
      expect(diagnostic.sourceRef).toBe(page.revision);
      expect(diagnostic.sourceLocation).toMatch(/^\d+(\/\d+)*$/);
      expect(JSON.stringify(diagnostic)).not.toMatch(/SecretText|SecretPage|SecretAttribute|secret\.test|Title|Private/);
    }
    expect(new Set(first.diagnostics.map((diagnostic) => diagnostic.id)).size).toBe(first.diagnostics.length);
    expect(convert(private_)).toEqual(first);
  });

  test('a body over the size is a fixed failure', () => {
    for (const storage of ['<p>abcdefghij</p>', '<p>a</p><p>b</p><p>c</p><p>d</p>']) {
      let caught: unknown;
      try {
        convert(storage, context(), limits({ bodyBytes: 8 }));
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ImportSourceFailureError);
      expect((caught as ImportSourceFailureError).code).toBe('import.source.result_limit');
    }
  });

  test('time grows with the size, not with its square', () => {
    const time = (n: number): number => {
      const storage = `<p>${'@a.b :x: [[y]] https://e.test/ <strong>s</strong> '.repeat(n)}</p>${'<ul><li>a</li></ul>'.repeat(n)}<table><tbody>${'<tr><td>c</td></tr>'.repeat(n)}</tbody></table>`;
      const runs = [0, 0, 0].map(() => {
        const started = process.hrtime.bigint();
        convert(storage);
        return Number(process.hrtime.bigint() - started);
      });
      return Math.min(...runs);
    };
    time(200);
    const small = time(500);
    // Eight times the input: quadratic work would be about sixty-four times as slow.
    expect(time(4000)).toBeLessThan(small * 24);
  }, 120_000);
});

test('column widths leave neither a line nor a diagnostic', () => {
  const rows = '<tbody><tr><th><p>A</p></th><th><p>B</p></th></tr><tr><td><p>1</p></td><td><p>2</p></td></tr></tbody>';
  const plain = convert(`<table>${rows}</table>`);
  expect(plain.diagnostics).toEqual([]);
  for (const columns of [
    '<colgroup><col style="width: 340.0px;" /><col style="width: 340.0px;" /></colgroup>',
    '<colgroup> <col span="2" width="50" /> </colgroup>',
    '<col /><col />',
  ]) {
    const { conversions: _ignored, ...written } = convert(`<table data-layout="default" ac:local-id="x">${columns}${rows}</table>`);
    const { conversions: _plain, ...expected } = plain;
    expect(written).toEqual(expected);
  }
  const kept = convert(`<table><colgroup><col />text</colgroup>${rows}</table>`);
  expect(kept.body).toContain('text');
  expect(kept.body).not.toContain('要素 col]');
  expect(kept.diagnostics.map((item) => item.code)).toContain('import.confluence.body_conversion');
});

test('an ordinary table with wrapped cells shows its content and nothing else', () => {
  const storage =
    '<table data-table-width="760" data-layout="default"><colgroup><col style="width: 340.0px;" /><col style="width: 340.0px;" /></colgroup><tbody>' +
    '<tr><th><p>A</p></th><th><p>B</p></th></tr>' +
    '<tr><td><div class="content-wrapper"><p>x</p><ac:image><ri:attachment ri:filename="a.png" /></ac:image></div></td>' +
    '<td><div class="content-wrapper"><ul><li><p>one</p></li><li><p>two</p></li></ul></div></td></tr>' +
    '<tr><td><div></div></td><td><p>z</p></td></tr></tbody></table>';
  const converted = convert(storage);
  const lines = converted.body.split('\n');
  expect(lines).toHaveLength(4);
  expect(lines[0]).toBe('| A | B |');
  expect(lines[2]).toMatch(/^\| x<br>!\[a\.png\]\(<confluence-attachment:[^>]+>\) \| • one<br>• two \|$/);
  expect(lines[3]).toBe('|  | z |');
  expect(new Set(converted.diagnostics.map((item) => item.message))).toEqual(new Set(['Blocks in a place that holds one line are written with line breaks.']));
});

test('a div only separates blocks', () => {
  expect(convert('a<div>b</div><div /><div><p>c</p>d</div>')).toMatchObject({ body: 'a\n\nb\n\nc\n\nd', diagnostics: [] });
});

test.each([' {align=center}', '\n{width=100px}', '{float=left}', '&nbsp;{align=center}'])('text after an image stays text: %j', (after) => {
  const picture = '<ac:image><ri:attachment ri:filename="photo.png" /></ac:image>';
  const converted = convert(`<p>${picture}${after}</p>`);
  const text = after.replace('&nbsp;', '\u00a0').trimStart();
  expect(converted.body).toMatch(/`\{`/);
  expect(converted.body.replace(/`\{`/, '{')).toContain(text);
});

test('a link to an empty anchor shows its address', () => {
  const converted = convertAndLink('<p><ac:link ac:anchor="" /></p>');
  expect(converted.written).toHaveLength(1);
  expect(converted.body).toContain('confluence-page:100#');
});

test('a script inside preformatted text is not written', () => {
  const converted = convert('<pre>a<script>secretbody()</script>b</pre>');
  expect(converted.body).not.toContain('secretbody');
  expect(converted.body).toContain('ab');
  expect(converted.body).toContain('未対応の要素 script');
});

test.each(['expand', 'panel'])('an empty %s leaves its paragraph whole', (name) => {
  expect(shapes(`<p>a ${macro(name)}b</p>`)).toEqual([p(t('a b'))]);
});

test('an attribute of another namespace is not read as one of Confluence', () => {
  const link =
    '<x:link xmlns:x="http://atlassian.com/content" xmlns:ri="urn:evil"><y:page xmlns:y="http://atlassian.com/resource/identifier" ri:content-title="Target" /></x:link>';
  expect(convertAndLink(`<p>${link}</p>`).body).not.toContain('Target');
});

describe('the conversions of each element and macro', () => {
  const summary = (storage: string) =>
    convert(storage)
      .conversions.map((item) => `${item.category}:${item.kind}:${item.result}`)
      .sort();

  test('count every element and macro with what became of it', () => {
    expect(
      summary(
        '<p><strong>a</strong><u>b</u></p><ac:structured-macro ac:name="info"><ac:rich-text-body><p>i</p></ac:rich-text-body></ac:structured-macro>' +
          `${macro('code', plain('x'))}${macro('mystery')}<custom>c</custom>`,
      ),
    ).toEqual(
      [
        'element:p:converted',
        'element:strong:converted',
        'element:u:substituted',
        'macro:info:substituted',
        'element:ac:rich-text-body:converted',
        'element:p:converted',
        'macro:code:converted',
        'element:ac:plain-text-body:converted',
        'macro:mystery:unsupported',
        'element:custom:unsupported',
      ].sort(),
    );
  });

  test('name a user by the identifier it holds and count only the fallback of an extension', () => {
    const storage =
      '<p><ac:link><ri:user ri:account-id="acc-1"/></ac:link><ac:link><ri:user ri:userkey="k"/></ac:link></p>' +
      '<ac:adf-extension><ac:adf-node/><ac:adf-fallback><p>f</p></ac:adf-fallback></ac:adf-extension>';
    const result = summary(storage);
    expect(result).toContain('element:ri:user:account-id:converted');
    expect(result).toContain('element:ri:user:userkey:unsupported');
    expect(result).not.toContain('element:ac:adf-node:converted');
    expect(result).toContain('element:ac:adf-fallback:converted');
  });

  test('count a repeated element each time', () => {
    expect(convert('<p><u>a</u><u>b</u><u>c</u></p>').conversions.filter((item) => item.kind === 'u' && item.result === 'substituted')).toHaveLength(3);
  });
});

describe('URLs carrying credentials', () => {
  test.each(['、', ',', '|', '、https://user:MARKER@files.example.test/x、'])('are found after another URL and "%s"', (between) => {
    const text = `https://docs.example.test/?mode=read${between}https://files.example.test/?jwt=MARKER-SECRET`;
    expect(scrubText(text)).not.toContain('MARKER');
    expect(scrubText(text)).toContain('https://docs.example.test/?mode=read');
    expect(convert(`<p>${text}</p>`).body).not.toContain('MARKER');
  });

  test('leave the title and the caption of an image in place', () => {
    const body = convert(
      `<p><ac:image ac:alt="Alt" ac:title="Title"><ri:url ri:value="https://files.example.test/b?access_token=MARKER"/><ac:caption><p>Caption</p></ac:caption></ac:image></p>`,
    ).body;
    expect(body.split('\n\n')).toEqual(['Alt', 'Title', 'Caption']);
  });

  const secret = 'MARKER-SECRET';
  const url = `https://user:${secret}@files.example.test/a`;
  const query = `https://files.example.test/b?access_token=${secret}`;

  test.each([
    ['a link', `<p><a href="${query}">text</a></p>`],
    ['a link without text', `<p><a href="${query}"></a></p>`],
    ['an image', `<p><img src="${url}" alt="picture"/></p>`],
    ['a link of a URL resource', `<p><ac:link><ri:url ri:value="${url}"/><ac:plain-text-link-body><![CDATA[text]]></ac:plain-text-link-body></ac:link></p>`],
    ['an image of a URL resource', `<p><ac:image ac:alt="alt"><ri:url ri:value="${url}"/></ac:image></p>`],
    ['text', `<p>see ${url} and ${query}</p>`],
    ['code', `<p><code>${query}</code></p>`],
    ['a code macro', macro('code', plain(`curl ${url}`))],
    ['a macro parameter', macro('expand', `${param('title', url)}${rich('<p>b</p>')}`)],
    ['text split by formatting', `<p>https://user:<strong>MARKER-</strong>SECRET@files.example.test/a</p>`],
    ['a page reference title', `<p><ac:link><ri:page ri:content-title="${query}"/></ac:link></p>`],
    ['a relative link', `<p><a href="/wiki/x?access_token=${secret}">r</a></p>`],
    ['a signed link', `<p><a href="https://files.example.test/c?jwt=${secret}">j</a></p>`],
  ])('are removed from %s and reported', (_name, storage) => {
    const converted = convert(storage);
    expect(`${converted.body} ${converted.written.map((link) => link.address).join(' ')}`).not.toContain(secret);
    expect(`${converted.body}`).not.toContain('MARKER');
    expect(converted.removedCredentialUrls).toBeGreaterThan(0);
    const removed = converted.diagnostics.filter((item) => item.message === 'A URL carrying credentials is not imported.');
    expect(removed.length).toBeGreaterThan(0);
    for (const item of removed) {
      expect(ImportDiagnosticSchema.safeParse(item).success).toBe(true);
      expect(item).toMatchObject({ information: 'missing', conversion: { kind: 'lost' } });
    }
  });

  test('keeps the text of a link and leaves other URLs as they are', () => {
    expect(convert(`<p><a href="${query}">text</a></p>`).body).toBe('text');
    const harmless = `<p><a href="https://files.example.test/?page=2">x</a> https://files.example.test/a</p>`;
    expect(convert(harmless).removedCredentialUrls).toBe(0);
  });
});

test('a removed URL leaves the Japanese prose that follows it without a space', () => {
  const body = convert('<p>詳細はhttps://files.example.test/a?token=abcdefです。次の段落</p>').body;
  expect(body).not.toContain('abcdef');
  expect(body).toContain('です。次の段落');
});
