import { convertBlocks } from './blocks';
import { renderRowProperties } from './properties';
import { block, context, expectOnlyWritten, mention, para, type Run, readBack, richText, rt, type Shape, target, textOf, uuid } from './test-fixtures';
import { BlockNode, type EntityKey, type NotionTarget } from './types';

const HOSTILE = [
  'plain text',
  '日本語の文章、と記号。',
  '😀 👨‍👩‍👧‍👦 é Å',
  'שלום עולם مرحبا',
  '# heading',
  '## trailing hashes ##',
  '#tight heading',
  '> quote',
  '- item',
  '+ item',
  '* item',
  '1. item',
  '1) item',
  '---',
  '***',
  '___',
  '===',
  'title\n===',
  'title\n---',
  'a\n|-',
  'a\n:-',
  'a | b\n--|--',
  '| a | b |',
  '```js',
  '~~~',
  '    four spaces',
  '\ttab first',
  '  both sides  ',
  ' ',
  'trailing backslash \\',
  'back\\slash \\* \\\\',
  'line one\nline two',
  'gap\n\n\nafter two empty lines',
  '\nleading newline',
  'trailing newline\n',
  '\n\n',
  '- a\n- b',
  '[!NOTE]\nbody',
  '$x$ and $$y$$',
  '&amp; &lt; &#x41; &nbsp;',
  '<script>alert(1)</script>',
  '<br>',
  '<!-- c -->',
  '<https://example.com>',
  '[a](/b c)',
  '[a](b)',
  '![a](b)',
  '[a]: http://example.com',
  '[^1] footnote',
  '[ ] not a task',
  '[x] not a task',
  '[[x]]',
  '[[a|b]] and [[/c]]',
  '@a',
  'hello @alice, @bob_1 and@carol',
  '@a@b@c',
  ':smile:',
  '@a:smile:',
  ':+1::-1::100:',
  '10:30:45',
  ':30:smile:',
  'http://example.com/a_b?q=1&r=2',
  'see https://example.com.',
  'HTTPS://EXAMPLE.COM',
  'www.example.com',
  'foo@example.com',
  'x@y.com+z@y.com',
  '-@.co',
  'mailto:a.b+c@example.co.jp',
  '詳しくはhttps://example.com/を参照',
  '](/x y)',
  '[label](/path with spaces)',
  'a!',
  '**bold** _em_ ~~del~~ ~one~',
  '`code` and ``two``',
  '`',
  '{width=10px}',
  '\uFEFFbom first',
  '\u3000ideographic\u00a0space\u3000',
];

const URL_ = 'https://example.com/x';

/** Every place a string can stand, each read back to the runs that hold it. */
const PLACES: Record<string, { build(value: string): BlockNode; runs(shape: Shape): Run[] }> = {
  paragraph: { build: (value) => para(value), runs: (shape) => (shape as { runs: Run[] }).runs },
  heading: { build: (value) => block('heading_2', { rich_text: rt(value) }), runs: (shape) => (shape as { runs: Run[] }).runs },
  'table cell': {
    build: (value) => block('table', { table_width: 2, has_column_header: true }, [block('table_row', { cells: [rt(value), rt('z')] })]),
    runs: (shape) => {
      const { rows } = shape as Extract<Shape, { type: 'table' }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toHaveLength(2);
      expect(textOf(rows[0][1])).toBe('z');
      return rows[0][0];
    },
  },
  'link label': {
    build: (value) => block('paragraph', { rich_text: rt(value, {}, URL_) }),
    runs: (shape) => {
      const { runs } = shape as { runs: Run[] };
      for (const run of runs) expect(run.l).toBe(URL_);
      return runs;
    },
  },
  'list in quote in list': {
    build: (value) =>
      block('bulleted_list_item', { rich_text: rt('outer') }, [
        block('quote', { rich_text: rt('quoted') }, [block('numbered_list_item', { rich_text: rt(value) })]),
      ]),
    runs: (shape) => {
      const outer = shape as Extract<Shape, { type: 'list' }>;
      expect(outer.items).toHaveLength(1);
      const quote = outer.items[0].children[1] as Extract<Shape, { type: 'quote' }>;
      expect(quote.alert).toBeNull();
      const inner = quote.children[1] as Extract<Shape, { type: 'list' }>;
      expect(inner.items).toHaveLength(1);
      expect(inner.items[0].checked).toBeNull();
      const { children } = inner.items[0];
      // An item with no text has no paragraph.
      if (children.length === 0) return [];
      expect(children).toHaveLength(1);
      return (children[0] as { runs: Run[] }).runs;
    },
  },
};

/** `value` comes back as the same characters, in no format but code, with no destination but its link. */
function expectLiteral(place: keyof typeof PLACES, value: string): void {
  const converted = convertBlocks([PLACES[place].build(value)], context());
  const shapes = readBack(converted.body);
  expect(shapes).toHaveLength(1);
  const runs = PLACES[place].runs(shapes[0]);
  expect(textOf(runs)).toBe(value);
  for (const run of runs) expect(['', 'c']).toContain(run.m);
  if (place !== 'link label') for (const run of runs) expect(run.l).toBeUndefined();
  expectOnlyWritten(converted);
}

describe('source strings are shown as the same characters', () => {
  test.each(Object.keys(PLACES))('in a %s', (place) => {
    for (const value of HOSTILE) {
      try {
        expectLiteral(place, value);
      } catch (error) {
        throw new Error(`${JSON.stringify(value)} -> ${JSON.stringify(convertBlocks([PLACES[place].build(value)], context()).body)}\n${String(error)}`);
      }
    }
  });

  test('in a notice line', () => {
    const id = uuid(7);
    for (const value of HOSTILE) {
      const node: BlockNode = { kind: 'block', block: { id, type: 'child_database', child_database: { title: value } }, children: [] };
      const converted = convertBlocks([node], context());
      const shapes = readBack(converted.body);
      expect({ value, shapes: shapes.length }).toEqual({ value, shapes: 1 });
      expect({ value, text: textOf((shapes[0] as { runs: Run[] }).runs) }).toEqual({ value, text: `[Notion: 表示できないデータベース「${value}」(${id})]` });
      expectOnlyWritten(converted);
    }
  });

  test('when a notation is split over several rich texts', () => {
    const splits = [
      ['[', '[x]]'],
      ['@', 'alice'],
      [':smile', ':'],
      ['http', '://example.com'],
      ['](', '/x y)'],
      ['a', '@b'],
      ['foo', '@example.com'],
      ['<br', '>'],
      ['1', '. x'],
      ['wow!', '[a]'],
    ];
    // Different colors show the same, so the parts are joined before they are read.
    for (const [left, right] of splits) {
      const converted = convertBlocks([block('paragraph', { rich_text: [richText(left), richText(right, { color: 'red' })] })], context());
      expect(textOf((readBack(converted.body)[0] as { runs: Run[] }).runs)).toBe(left + right);
      expectOnlyWritten(converted);
    }
  });

  test('when neighboring code, mentions and emoji meet', () => {
    const items = [richText('a`', { code: true }), richText('`b', { code: true }), richText('@a:smile:'), richText('`', { code: true }), richText('@c')];
    const converted = convertBlocks([block('paragraph', { rich_text: items })], context());
    expect(textOf((readBack(converted.body)[0] as { runs: Run[] }).runs)).toBe('a``b@a:smile:`@c');
    expectOnlyWritten(converted);
  });

  test.each(['`', '``', '` x `', '  ', ' x ', ' x', '`x', 'x`', 'a```b', '\\', 'a\\'])('keeps the code %j', (value) => {
    const converted = convertBlocks([block('paragraph', { rich_text: rt(value, { code: true }) })], context());
    expect((readBack(converted.body)[0] as { runs: Run[] }).runs).toEqual([{ t: value, m: 'c' }]);
  });

  test.each([']:', 'a]: b', '[a]: b', '`]:', ']:]:', '\\]:'])('does not let the code %j in a link label define a reference', (value) => {
    const rich = rt(value, { code: true }, 'https://example.com/x');
    const converted = convertBlocks([block('paragraph', { rich_text: rich }), block('bulleted_list_item', { rich_text: rich })], context());
    const [paragraph, list] = readBack(converted.body) as [Extract<Shape, { type: 'p' }>, Extract<Shape, { type: 'list' }>];
    for (const runs of [paragraph.runs, (list.items[0].children[0] as { runs: Run[] }).runs]) {
      expect(textOf(runs)).toBe(value);
      for (const run of runs) expect(run.l).toBe('https://example.com/x');
    }
    expectOnlyWritten(converted);
  });

  test('marks what became code with a diagnostic', () => {
    const converted = convertBlocks([para('see https://example.com')], context());
    expect(converted.diagnostics.map((d) => [d.message, d.conversion?.kind])).toEqual([[expect.stringContaining('inline code'), 'static']]);
  });
});

const FORMATS = [
  {},
  { bold: true },
  { italic: true },
  { strikethrough: true },
  { bold: true, italic: true },
  { bold: true, strikethrough: true },
  { italic: true, strikethrough: true },
  { bold: true, italic: true, strikethrough: true },
  { code: true },
  { bold: true, code: true },
];

type Annotation = (typeof FORMATS)[number];

const marksOf = (annotations: Annotation): string =>
  Object.entries({ bold: 'b', code: 'c', italic: 'i', strikethrough: 's' })
    .filter(([name]) => (annotations as Record<string, boolean>)[name])
    .map(([, mark]) => mark)
    .join('');

interface Item {
  text: string;
  annotations: Annotation;
  link: string | null;
}

/** Each character with its marks and link; line breaks show no format. */
const characters = (runs: Run[]) =>
  runs.flatMap((run) => Array.from(run.t, (c) => (c === '\n' ? ['\n'] : [c, run.m.replace('c', ''), run.l ?? null, run.m.includes('c')])));

function expectSameCharacters(items: Item[], runs: Run[], body: string, table = false): void {
  const actual = characters(runs);
  const expected = characters(items.map((item) => ({ t: item.text, m: marksOf(item.annotations), ...(item.link === null ? {} : { l: item.link }) })));
  const comparable = actual.map((c, i) => {
    if (c.length !== 4) return c;
    // Text may become code to stay literal.
    if (expected[i]?.[3] === false) return [c[0], c[1], c[2], false];
    // Code must stay code, except a pipe after a backslash in a cell, which code cannot hold.
    if (table && c[0] === '|' && actual[i - 1]?.[0] === '\\') return [c[0], c[1], c[2], true];
    // Nor can a label hold a `]:` in code.
    return c[2] !== null && c[0] === ']' && actual[i + 1]?.[0] === ':' ? [c[0], c[1], c[2], true] : c;
  });
  expect({ body, characters: comparable }).toEqual({ body, characters: expected });
}

/** The same items in every place, read back from one body. */
function expectItems(input: Item[]): void {
  // Line ends are read as LF.
  const items = input.map((entry) => ({ ...entry, text: entry.text.replace(/\r\n?/g, '\n') }));
  const rich = input.map((item) => richText(item.text, item.annotations, item.link));
  const converted = convertBlocks(
    [
      block('paragraph', { rich_text: rich }),
      block('heading_3', { rich_text: rich }),
      block('table', { table_width: 2, has_column_header: true }, [block('table_row', { cells: [rich, rt('z')] })]),
      block('bulleted_list_item', { rich_text: rich }, [block('quote', { rich_text: rich })]),
    ],
    context(),
  );
  const [paragraph, heading, table, list] = readBack(converted.body) as [
    Extract<Shape, { type: 'p' }>,
    Extract<Shape, { type: 'h' }>,
    Extract<Shape, { type: 'table' }>,
    Extract<Shape, { type: 'list' }>,
  ];
  expect({ body: converted.body, depth: heading.depth }).toEqual({ body: converted.body, depth: 3 });
  expectSameCharacters(items, paragraph.runs, converted.body);
  expectSameCharacters(items, heading.runs, converted.body);
  expect({ body: converted.body, columns: table.rows[0].length }).toEqual({ body: converted.body, columns: 2 });
  expectSameCharacters(items, table.rows[0][0], converted.body, true);
  expectSameCharacters(items, (list.items[0].children[0] as { runs: Run[] }).runs, converted.body);
  const quote = list.items[0].children[1] as Extract<Shape, { type: 'quote' }>;
  expectSameCharacters(items, (quote.children[0] as { runs: Run[] }).runs, converted.body);
  expectOnlyWritten(converted);
}

const item = (text: string, annotations: Annotation = {}, link: string | null = null): Item => ({ text, annotations, link });

describe('formatting and links', () => {
  const links = [
    'https://example.com/a&amp;b?x=1&y=2',
    'https://example.com/back\\slash\\|pipe|(paren)',
    'https://example.com/a b',
    'https://example.com/a_b*c*`d`[e]',
    'https://example.com/%20#frag',
    'mailto:a@example.com',
    '/relative/path with space',
    '#anchor',
    'https://日本語.example/パス',
  ];

  test.each(links)('keeps the address %s', (url) => {
    expectItems([item('before '), item('label', {}, url), item(' after')]);
  });

  test('percent encodes what a destination cannot hold', () => {
    const converted = convertBlocks([block('paragraph', { rich_text: rt('x', {}, 'https://example.com/<a>\n\tb') })], context());
    expect(converted.written).toEqual([{ address: 'https://example.com/%3Ca%3E%0A%09b' }]);
    expectOnlyWritten(converted);
  });

  test('keeps every combination of formats, also inside words and next to punctuation', () => {
    for (const annotations of FORMATS) {
      for (const text of ['word', '(paren)', ' spaced ', '*', 'a\nb', '\nx', '😀', '「かぎ」']) {
        expectItems([item('in'), item(text, annotations), item('side')]);
        expectItems([item(text, annotations)]);
        expectItems([item('a '), item(text, annotations, 'https://example.com/l'), item(' b')]);
      }
    }
  });

  test('keeps neighboring formats apart', () => {
    for (const left of FORMATS) {
      for (const right of FORMATS) expectItems([item('ab', left), item('cd', right)]);
    }
  });

  test('writes a source link with the notion scheme as its text and the URL in code', () => {
    const converted = convertBlocks([block('paragraph', { rich_text: rt('mine', {}, 'notion:page/x') })], context());
    expect((readBack(converted.body)[0] as { runs: Run[] }).runs).toEqual([
      { t: 'mine ', m: '' },
      { t: 'notion:page/x', m: 'c' },
    ]);
    expect(converted.written).toEqual([]);
    expectOnlyWritten(converted);
    expect(converted.diagnostics).toHaveLength(1);
  });

  test('writes every kind of mention, in a cell, a heading, a list and a label', () => {
    const page = uuid(20);
    const database = uuid(21);
    const user = uuid(22);
    const named = uuid(23);
    const unnamed = uuid(24);
    const items = [
      mention({ type: 'page', page: { id: page } }, 'old title'),
      mention({ type: 'database', database: { id: database } }, 'db [x]'),
      mention({ type: 'user', user: { id: user, name: 'response' } }, '@x', { bold: true }),
      mention({ type: 'user', user: { id: named, name: ':smile: [[y]]' } }, '@y'),
      mention({ type: 'user', user: { id: unnamed } }, '@z'),
      mention({ type: 'date', date: { start: '2026-01-02' } }, '2026-01-02'),
      mention({ type: 'link_preview', link_preview: { url: 'https://example.com/preview' } }, 'https://example.com/preview'),
      mention({ type: 'link_mention', link_mention: { href: 'https://example.com/mention', title: 'A | title' } }, 'raw'),
      mention({ type: 'template_mention', template_mention: { type: 'template_mention_date' } }, '@today'),
      mention({ type: 'data_source', data_source: { id: uuid(25) } }, 'unknown kind'),
      mention({ type: 'custom_emoji', custom_emoji: { id: uuid(26), name: 'party' } }, ':party:'),
      { type: 'equation', plain_text: 'e=mc^2', href: null, annotations: {}, equation: { expression: 'e=mc^2 | `x`' } },
    ];
    const context_ = context({
      targets: new Map<EntityKey, NotionTarget>([[`page:${page}`, target('New title', page)]]),
      people: new Map([[user, 'Known Person']]),
    });
    const expected = [
      `New title`,
      'db [x]',
      '@Known Person',
      '@:smile: [[y]]',
      `@Notion user ${unnamed}`,
      '2026-01-02',
      'https://example.com/preview',
      'A | title',
      '@today',
      'unknown kind',
      ':party:',
      'e=mc^2 | `x`',
    ].join('');
    const converted = convertBlocks(
      [
        block('paragraph', { rich_text: items }),
        block('heading_1', { rich_text: items }),
        block('table', { table_width: 1 }, [block('table_row', { cells: [items] })]),
        block('bulleted_list_item', { rich_text: items }),
      ],
      context_,
    );
    const [paragraph, heading, table, list] = readBack(converted.body) as [
      Extract<Shape, { type: 'p' }>,
      Extract<Shape, { type: 'h' }>,
      Extract<Shape, { type: 'table' }>,
      Extract<Shape, { type: 'list' }>,
    ];
    for (const runs of [paragraph.runs, heading.runs, table.rows[1][0], (list.items[0].children[0] as { runs: Run[] }).runs]) {
      expect(textOf(runs)).toBe(expected);
      const linked = new Map<string, string>();
      for (const run of runs) if (run.l !== undefined) linked.set(run.l, (linked.get(run.l) ?? '') + run.t);
      expect([...linked]).toEqual([
        [`notion:page/${page}`, 'New title'],
        [`notion:database/${database}`, 'db [x]'],
        [`notion:user/${user}`, '@Known Person'],
        [`notion:user/${named}`, '@:smile: [[y]]'],
        [`notion:user/${unnamed}`, `@Notion user ${unnamed}`],
        ['https://example.com/preview', 'https://example.com/preview'],
        ['https://example.com/mention', 'A | title'],
      ]);
      expect(runs.find((run) => run.l === `notion:user/${user}`)?.m).toBe('b');
    }
    expect(converted.personIds).toEqual([user, named, unnamed]);
    expectOnlyWritten(converted);
    // Every mention that is only text, and the equation, is reported; a date is not.
    const reasons = new Set(converted.diagnostics.map((d) => d.message));
    for (const reason of [/mention/, /emoji/, /equation/]) expect([...reasons].some((message) => reason.test(message))).toBe(true);
  });

  test('drops underline and color with a diagnostic and keeps the text', () => {
    const converted = convertBlocks([block('paragraph', { rich_text: rt('kept', { underline: true, color: 'blue' }) })], context());
    expect(converted.body).toBe('kept');
    expect(converted.diagnostics.map((d) => [d.information, d.conversion?.kind])).toEqual([
      ['missing', 'lost'],
      ['missing', 'lost'],
    ]);
  });
});

/** A small deterministic generator, so a failure is reproduced by running the test again. */
function random(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * below || 0;
  };
}

const TOKENS = [
  'a',
  'Z',
  '1',
  ' ',
  '  ',
  '\t',
  '\n',
  '\\',
  '|',
  '`',
  '``',
  '[',
  ']',
  '(',
  ')',
  '](',
  '](/',
  '@',
  '@name',
  ':',
  ':name:',
  ':smile:',
  'http://',
  'https://example.com/a_b',
  'www.',
  'x@y.com',
  '.',
  '#',
  '-',
  '+',
  '=',
  '>',
  '<',
  '!',
  '*',
  '**',
  '_',
  '~',
  '$',
  '&',
  '&amp;',
  '<br>',
  '<em>',
  '{',
  '}',
  '"',
  '/',
  '^',
  '1.',
  '[[',
  ']]',
  '[!NOTE]',
  '---',
  '日本語',
  '、',
  '😀',
  'é',
  '\u3000',
  '\u00a0',
  '\u2028',
  '\uFEFF',
  '\r\n',
  '\x01',
  '\x0c',
  '![',
  '[^',
  ']:',
  '~~~',
  '```',
  '> ',
  '- ',
  '# ',
  '10) ',
  '|--',
  ':-:',
  '<!--',
  '-->',
  '<http://',
  'mailto:',
  '@_',
  ':+1:',
  'WWW.',
  '.co',
  '%',
  "'",
  ';',
  '&#x41;',
];

const LINKS = ['https://example.com/a', 'https://example.com/b|c\\d&e', 'https://example.com/(f) g', '/h'];

describe('generated file names and alternative texts (fixed seed)', () => {
  const URL_OF_FILE = 'https://files.example.test/a';

  test.each([1, 2])('seed %d', (seed) => {
    const next = random(seed * 104729);
    const below = (n: number): number => Math.floor(next(n));
    for (let round = 0; round < 150; round++) {
      const value = Array.from({ length: 1 + below(7) }, () => TOKENS[below(TOKENS.length)]).join('');
      const shown = value.replace(/\r\n?|\n/g, ' ');
      const hosted = { type: 'file', file: { url: URL_OF_FILE } };
      const inBody = convertBlocks([block('file', { ...hosted, name: value, caption: [] }), block('image', { ...hosted, caption: rt(value) })], context());
      const rows = renderRowProperties(
        {
          pageId: uuid(2),
          title: [],
          archived: false,
          values: new Map([['f', { id: 'f', type: 'files', files: [{ ...hosted, name: value }] }]]),
          incomplete: new Set(),
        },
        [{ id: 'f', name: 'f' }],
        context(),
      );
      try {
        const [link, image] = readBack(inBody.body) as { runs: Run[] }[];
        const cell = (readBack(rows.body)[0] as Extract<Shape, { type: 'table' }>).rows[1][1];
        for (const [runs, converted] of [
          [link.runs, inBody],
          [cell, rows],
        ] as const) {
          expect(textOf(runs)).toBe(shown);
          for (const run of runs) expect(run.l).toBe(converted.written[0].address);
        }
        expect(image.runs).toEqual([{ t: shown, m: '', l: inBody.written[1].address, img: true }]);
        expectOnlyWritten(inBody);
        expectOnlyWritten(rows);
      } catch (error) {
        throw new Error(`seed ${seed}, round ${round}: ${JSON.stringify(value)}\n${inBody.body}\n${rows.body}\n${String(error)}`);
      }
    }
  });
});

describe('generated strings (fixed seed)', () => {
  test.each([1, 2, 3, 4])('seed %d', (seed) => {
    const next = random(seed * 7919);
    const below = (n: number): number => Math.floor(next(n));
    const string = () => Array.from({ length: 1 + below(7) }, () => TOKENS[below(TOKENS.length)]).join('');
    for (let round = 0; round < 150; round++) {
      const items = Array.from({ length: 1 + below(4) }, () =>
        item(string(), below(2) === 0 ? {} : FORMATS[below(FORMATS.length)], below(4) === 0 ? LINKS[below(LINKS.length)] : null),
      );
      try {
        expectItems(items);
      } catch (error) {
        throw new Error(`seed ${seed}, round ${round}: ${JSON.stringify(items)}\n${String(error)}`);
      }
    }
  });
});
