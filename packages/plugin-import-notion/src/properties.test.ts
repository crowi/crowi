import { ImportDiagnosticSchema } from '@crowi/import-contract';

import { type PropertyValue, type Row, renderRowProperties, renderTablePage } from './properties';
import { context, expectOnlyWritten, type Run, readBack, rt, type Shape, target, textOf, uuid } from './test-fixtures';
import { type ConvertContext, type ConvertedMarkdown, type EntityKey, type NotionTarget, NumberLiteral } from './types';

const PAGE = uuid(100);
const RELATED = uuid(101);
const USER = uuid(102);
const OTHER = uuid(103);
const SOURCE = uuid(104);

const NASTY = 'SECRET ] | ` [[x]] @b :smile: ](/c d) https://s.example/ e@f.gh # - \\\n改行 😀';

const value = (type: string, payload: unknown, extra: object = {}): PropertyValue => ({ id: 'x', type, [type]: payload, ...extra });

const row = (values: Record<string, PropertyValue>, overrides: Partial<Row> = {}): Row => ({
  pageId: PAGE,
  title: rt('Title'),
  archived: false,
  values: new Map(Object.entries(values)),
  incomplete: new Set(),
  ...overrides,
});

const ctx = (overrides: Partial<ConvertContext> = {}) =>
  context({ targets: new Map<EntityKey, NotionTarget>([[`page:${RELATED}`, target(NASTY, 'related')]]), people: new Map([[USER, 'Alice']]), ...overrides });

/** Every value with what the row page shows for it, and what a table of rows shows. */
const CASES: [string, PropertyValue, string, string?][] = [
  ['title', value('title', rt(NASTY)), NASTY],
  ['rich text', value('rich_text', rt('bold', { bold: true })), 'bold'],
  ['empty rich text', value('rich_text', []), '—'],
  ['number', value('number', new NumberLiteral('12345678901234567890.500')), '12345678901234567890.500'],
  ['negative number', value('number', -1.5), '-1.5'],
  ['no number', value('number', null), '—'],
  ['checkbox', value('checkbox', false), 'false'],
  ['select', value('select', { name: NASTY }), NASTY],
  ['status', value('status', { name: 'Done' }), 'Done'],
  ['no status', value('status', null), '—'],
  ['multi select', value('multi_select', [{ name: 'a' }, { name: 'b|c' }]), 'a\nb|c'],
  ['empty multi select', value('multi_select', []), '—'],
  [
    'date',
    value('date', { start: '2026-01-01T10:30:00.000+09:00', end: '2026-01-02', time_zone: 'Asia/Tokyo' }),
    '2026-01-01T10:30:00.000+09:00 → 2026-01-02 (Asia/Tokyo)',
  ],
  ['no date', value('date', null), '—'],
  ['created time', value('created_time', '2026-01-01T00:00:00.000Z'), '2026-01-01T00:00:00.000Z'],
  ['last edited time', value('last_edited_time', '2026-01-03T00:00:00.000Z'), '2026-01-03T00:00:00.000Z'],
  [
    'people',
    value('people', [
      { object: 'user', id: USER },
      { object: 'user', id: OTHER, name: 'Bob' },
      { object: 'group', id: RELATED, name: 'Team' },
      { object: 'group', id: RELATED },
    ]),
    `@Alice\n@Bob\nTeam\nNotion group ${RELATED}`,
    `Alice\nBob\nTeam\nNotion group ${RELATED}`,
  ],
  ['created by', value('created_by', { object: 'user', id: OTHER }), `@Notion user ${OTHER}`, `Notion user ${OTHER}`],
  ['last edited by', value('last_edited_by', { object: 'user', id: USER }), '@Alice', 'Alice'],
  ['relation', value('relation', [{ id: RELATED }, { id: OTHER }]), `${NASTY}\n${OTHER}`],
  ['empty relation', value('relation', []), '—'],
  ['url', value('url', 'https://example.com/a|b'), 'https://example.com/a|b'],
  ['no url', value('url', null), '—'],
  ['email', value('email', 'a@example.com'), 'a@example.com'],
  ['phone', value('phone_number', '+81-3-0000'), '+81-3-0000'],
  ['formula string', value('formula', { type: 'string', string: NASTY }), NASTY],
  ['formula number', value('formula', { type: 'number', number: 3 }), '3'],
  ['formula boolean', value('formula', { type: 'boolean', boolean: true }), 'true'],
  ['formula date', value('formula', { type: 'date', date: { start: '2026-01-01' } }), '2026-01-01'],
  ['formula null', value('formula', { type: 'string', string: null }), '—'],
  ['rollup number', value('rollup', { type: 'number', number: 7, function: 'sum' }), '7'],
  ['rollup date', value('rollup', { type: 'date', date: null, function: 'latest_date' }), '—'],
  [
    'rollup array',
    value('rollup', {
      type: 'array',
      array: [
        { type: 'number', number: 1 },
        { type: 'rich_text', rich_text: rt('two') },
      ],
      function: 'show_original',
    }),
    '1\ntwo',
  ],
  ['rollup unsupported', value('rollup', { type: 'unsupported', unsupported: {} }), '取得不可'],
  ['unique id', value('unique_id', { prefix: 'TASK', number: 12 }), 'TASK-12'],
  ['unique id without prefix', value('unique_id', { prefix: null, number: 12 }), '12'],
  ['verification', value('verification', { state: 'verified', verified_by: null, date: { start: '2026-01-01' } }), 'verified\n2026-01-01'],
  ['place', value('place', { name: 'HQ', address: '1|2 Street', lat: 35.5, lon: new NumberLiteral('139.70') }), 'HQ\n1|2 Street\n35.5, 139.70'],
  ['partial place', value('place', { lat: 1, lon: null, name: null }), '1'],
  ['button', value('button', {}), '取得不可 (button)'],
  ['unknown type', value('brand_new', {}), '取得不可 (brand_new)'],
  ['odd type', value('Odd Type', {}), '取得不可 (unknown)'],
  ['unsupported', value('unsupported', {}), '取得不可'],
];

const columns = CASES.map(([name], i) => ({ id: `p${String(i).padStart(2, '0')}`, name }));
const everything = (): Record<string, PropertyValue> => Object.fromEntries(CASES.map(([, property], i) => [columns[i].id, property]));

const read = (converted: ConvertedMarkdown): Shape[] => {
  expectOnlyWritten(converted);
  return readBack(converted.body);
};
const tableOf = (shapes: Shape[]): string[][] => (shapes.find((s) => s.type === 'table') as Extract<Shape, { type: 'table' }>).rows.map((r) => r.map(textOf));

const expectValid = (converted: ConvertedMarkdown): void => {
  for (const diagnostic of converted.diagnostics) {
    expect(ImportDiagnosticSchema.safeParse(diagnostic).success).toBe(true);
    expect(JSON.stringify(diagnostic)).not.toMatch(/SECRET|example\.com|Alice/);
  }
  expect(new Set(converted.diagnostics.map((d) => d.id)).size).toBe(converted.diagnostics.length);
};

describe('a row page', () => {
  test('shows every property type', () => {
    const converted = renderRowProperties(row(everything()), columns, ctx());
    const shapes = read(converted);
    expect(tableOf(shapes)).toEqual([['項目', '値'], ...CASES.map(([name, , shown]) => [name, shown])]);
    expect(textOf((shapes[1] as { runs: Run[] }).runs)).toBe('[Notion: 共有されていない関連先の値は含まれていないことがあります]');
    expect(converted.personIds).toEqual([USER, OTHER]);
    const links = (shapes[0] as Extract<Shape, { type: 'table' }>).rows.flatMap((r) => r[1]).flatMap((run) => (run.l ? [run.l] : []));
    expect(new Set(links)).toEqual(
      new Set([`notion:user/${USER}`, `notion:user/${OTHER}`, `notion:page/${RELATED}`, `notion:page/${OTHER}`, 'https://example.com/a|b']),
    );
    expectValid(converted);
    expect(converted.diagnostics.map((d) => d.code)).toEqual(expect.arrayContaining(['import.notion.property_loss']));
    expect(converted.diagnostics.filter((d) => d.message.includes('related'))).toEqual([expect.objectContaining({ sourceLocation: PAGE })]);
  });

  test('marks what is missing, incomplete, unnamed and archived', () => {
    const converted = renderRowProperties(
      row(
        {
          b: value('multi_select', [{ name: 'got' }]),
          c: value('relation', [{ id: OTHER }], { has_more: true }),
          d: value('rich_text', []),
          zz: value('number', 2),
          aa: value('number', 1),
        },
        { incomplete: new Set(['b', 'd']), archived: true },
      ),
      [
        { id: 'a', name: 'missing' },
        { id: 'b', name: 'incomplete' },
        { id: 'c', name: 'more' },
        { id: 'd', name: 'nothing yet' },
      ],
      ctx(),
    );
    expect(tableOf(read(converted)).slice(1)).toEqual([
      ['missing', '取得不可'],
      ['incomplete', 'got\n取得不可'],
      ['more', `${OTHER}\n取得不可`],
      ['nothing yet', '取得不可'],
      ['aa', '1'],
      ['zz', '2'],
      ['アーカイブ済み', 'はい'],
    ]);
    expect(converted.diagnostics.filter((d) => d.code === 'import.notion.property_loss').map((d) => d.sourceLocation)).toEqual(
      expect.arrayContaining([`${PAGE}/a`, `${PAGE}/b`, `${PAGE}/c`, `${PAGE}/d`, `${PAGE}/aa`, `${PAGE}/zz`]),
    );
    expectValid(converted);
  });

  test('shows a relation of a hundred and fifty pages in one cell', () => {
    const related = Array.from({ length: 150 }, (_, i) => ({ id: uuid(1000 + i) }));
    const converted = renderRowProperties(row({ r: value('relation', related) }), [{ id: 'r', name: 'r' }], ctx());
    expect(tableOf(read(converted))[1][1].split('\n')).toEqual(related.map((r) => r.id));
    expect(converted.written).toHaveLength(150);
  });

  test.each([
    'title',
    'rich_text',
    'number',
    'checkbox',
    'select',
    'date',
    'url',
    'people',
    'relation',
    'files',
    'formula',
    'rollup',
    'unique_id',
  ])('rejects a %s value without its payload', (type) => {
    expect(() => renderRowProperties(row({ a: { id: 'a', type } }), [{ id: 'a', name: 'a' }], ctx())).toThrow('The source reported a failure.');
  });

  test('rejects has_more that is no boolean', () => {
    const relation = value('relation', [], { has_more: 'yes' });
    expect(() => renderRowProperties(row({ a: relation }), [{ id: 'a', name: 'a' }], ctx())).toThrow('The source reported a failure.');
  });

  test('marks an external file without a URL as unavailable, on a row page and in a table', () => {
    const rows = [row({ f: value('files', [{ type: 'external', external: { url: '' } }]) })];
    const columns = [{ id: 'f', name: 'files' }];
    for (const converted of [
      renderRowProperties(rows[0], columns, ctx()),
      renderTablePage({ description: [], sections: [{ dataSourceId: SOURCE, columns, rows }], links: [] }, ctx()),
    ]) {
      expect(tableOf(read(converted))[1][1]).toBe('取得不可 (external)');
      expect(converted.diagnostics.map((d) => d.code)).toEqual(['import.notion.property_loss']);
    }
  });

  test('places the files of a property', () => {
    const files = value('files', [
      { name: 'a | b].png', type: 'file', file: { url: 'https://files.example.test/a?sig=SIGNED' } },
      { name: 'ext', type: 'external', external: { url: 'https://example.com/e' } },
      { type: 'file', file: { url: 'https://files.example.test/derived.txt?sig=SIGNED' } },
      { name: 'odd', type: 'file_upload', file_upload: {} },
    ]);
    const converted = renderRowProperties(row({ f: files }), [{ id: 'f', name: 'files' }], ctx());
    expect(tableOf(read(converted))[1][1]).toBe('a | b].png\next\nderived.txt\n取得不可 (file_upload)');
    expect(converted.files.map((f) => [f.kind, f.propertyId, f.blockId, f.slot, f.filename, f.authorId])).toEqual([
      ['property', 'f', null, 0, 'a | b].png', null],
      ['property', 'f', null, 2, 'derived.txt', null],
    ]);
    expect(JSON.stringify(converted)).not.toContain('SIGNED');
  });
});

describe('source strings inside a property value', () => {
  const DATES: [string, (date: object) => PropertyValue][] = [
    ['date', (date) => value('date', date)],
    ['formula date', (date) => value('formula', { type: 'date', date })],
    ['rollup date', (date) => value('rollup', { type: 'date', date, function: 'latest_date' })],
    ['verification date', (date) => value('verification', { state: 'verified', date })],
  ];
  const convert = (property: PropertyValue): ConvertedMarkdown[] => {
    const rows = [row({ a: property })];
    const columns = [{ id: 'a', name: 'a' }];
    return [
      renderRowProperties(rows[0], columns, ctx()),
      renderTablePage({ description: [], sections: [{ dataSourceId: SOURCE, columns, rows }], links: [] }, ctx()),
    ];
  };

  test.each(DATES)('cleans every part of a %s', (_, property) => {
    for (const part of ['start', 'end', 'time_zone']) {
      const date = (text: string) => property({ start: '2026-01-01', [part]: text });
      expect(() => convert(date('a\uD800'))).toThrow('The source reported a failure.');
      for (const converted of convert(date('a\0b\r\nc'))) {
        const cell = tableOf(read(converted))[1][1];
        expect(cell).toContain('a\uFFFDb\nc');
        expect(converted.body).not.toMatch(/[\0\r]/);
        expect(converted.diagnostics.map((d) => d.message)).toContain('A NUL character was replaced.');
      }
    }
  });

  /** `input` with its `target`-th string replaced, skipping the fields that pick a shape or an identity. */
  const replaced = (input: unknown, target: number, text: string): { value: unknown; strings: number } => {
    let strings = 0;
    const walk = (node: unknown, key: string): unknown => {
      if (typeof node === 'string') return key === 'type' || key === 'id' || key === 'object' ? node : strings++ === target ? text : node;
      if (Array.isArray(node)) return node.map((item) => walk(item, ''));
      if (typeof node !== 'object' || node === null || node instanceof NumberLiteral) return node;
      return Object.fromEntries(Object.entries(node).map(([name, child]) => [name, walk(child, name)]));
    };
    return { value: walk(input, ''), strings };
  };

  test.each(CASES)('never writes an unclean string of a %s value', (_, property) => {
    const { strings } = replaced(property, -1, '');
    for (let target = 0; target < strings; target++) {
      let converted: ConvertedMarkdown[];
      try {
        converted = convert(replaced(property, target, 'a\uD800\0\r').value as PropertyValue);
      } catch (error) {
        expect((error as Error).message).toBe('The source reported a failure.');
        continue;
      }
      for (const result of converted) expect(result.body).not.toMatch(/[\0\r\uD800]/);
    }
  });

  test('rejects a property id that is not well formed', () => {
    expect(() => renderRowProperties(row({ 'a\uD800': value('number', 1) }), [], ctx())).toThrow('The source reported a failure.');
  });
});

describe('a page that holds a table', () => {
  test('shows text only, with the row link as the only link into a row', () => {
    const rows = [row(everything(), { title: rt(NASTY, { bold: true }) })];
    const converted = renderTablePage({ description: [], sections: [{ dataSourceId: SOURCE, columns, rows }], links: [] }, ctx());
    const shapes = read(converted);
    const table = tableOf(shapes);
    expect(table[0]).toEqual(['行', ...columns.map((c) => c.name)]);
    expect(table[1]).toEqual([NASTY, ...CASES.map(([, , shown, summary]) => summary ?? shown)]);
    expect(converted.written).toEqual([{ address: `notion:page/${PAGE}` }]);
    expect(converted.personIds).toEqual([]);
    expect(converted.files).toEqual([]);
    expectValid(converted);
  });

  test('orders rows, joins sections and lists the links', () => {
    const rows = [
      row({ n: value('number', 2), extra: value('checkbox', true) }, { pageId: uuid(202), title: rt('second'), archived: true }),
      row(
        {
          n: value('number', 1),
          files: value('files', [
            { name: 'f.txt', type: 'file', file: { url: 'https://files.example.test/f' } },
            { type: 'external', external: { url: 'https://example.com/x' } },
          ]),
        },
        { pageId: uuid(201), title: [] },
      ),
    ];
    const converted = renderTablePage(
      {
        description: rt('About the database'),
        sections: [
          { dataSourceId: SOURCE, title: rt('One'), description: rt('first source'), columns: [{ id: 'n', name: 'N' }], rows },
          { dataSourceId: uuid(105), columns: [], rows: [] },
        ],
        links: [
          { kind: 'page', id: RELATED },
          { kind: 'database', id: uuid(7) },
          { kind: 'data_source', id: uuid(8) },
        ],
      },
      ctx(),
    );
    const shapes = read(converted);
    expect(shapes.map((s) => s.type)).toEqual(['p', 'h', 'p', 'table', 'table', 'list']);
    expect(tableOf(shapes)).toEqual([
      ['行', 'N', 'extra', 'files', 'アーカイブ済み'],
      [`Untitled (${uuid(201).slice(0, 8)})`, '1', '取得不可', 'f.txt\nhttps://example.com/x', '—'],
      ['second', '2', 'true', '取得不可', 'はい'],
    ]);
    const list = shapes[5] as Extract<Shape, { type: 'list' }>;
    expect(list.items.map((i) => (i.children[0] as { runs: Run[] }).runs.map((r) => [r.t, r.l]))).toEqual([
      expect.anything(),
      [[`Notion database ${uuid(7)}`, `notion:database/${uuid(7)}`]],
      [[`Notion data_source ${uuid(8)}`, `notion:data-source/${uuid(8)}`]],
    ]);
    expectValid(converted);
  });

  test('writes the notice once for each table with related values', () => {
    const rows = [row({ r: value('rollup', { type: 'number', number: 1 }) })];
    const section = { columns: [{ id: 'r', name: 'R' }], rows };
    const converted = renderTablePage(
      {
        description: [],
        sections: [
          { ...section, dataSourceId: SOURCE },
          { ...section, dataSourceId: uuid(105) },
        ],
        links: [],
      },
      ctx(),
    );
    expect(read(converted).map((s) => s.type)).toEqual(['table', 'p', 'table', 'p']);
    expect(converted.diagnostics.map((d) => d.sourceLocation)).toEqual([SOURCE, uuid(105)]);
  });

  test('writes nothing for empty rich text and nothing to show', () => {
    expect(renderTablePage({ description: [], sections: [], links: [] }, ctx()).body).toBe('');
    expect(renderRowProperties(row({}), [], ctx()).body).toBe('');
  });
});

describe('generated values (fixed seed)', () => {
  const TOKENS = [
    'a',
    ' ',
    '\n',
    '\\',
    '|',
    '`',
    '[',
    ']',
    '](',
    '](/',
    '@',
    '@name',
    ':name:',
    'https://',
    'www.',
    'x@y.com',
    '#',
    '-',
    '!',
    '*',
    '_',
    '~',
    '$',
    '&',
    '<br>',
    '日本語',
    '😀',
    '.',
    ':',
    '{',
    '>',
  ];

  test.each([5, 6])('seed %d keeps titles, names and values as written in cells and links', (seed) => {
    let state = seed;
    const below = (n: number): number => {
      state = (state * 48271) % 0x7fffffff;
      return state % n;
    };
    const string = () => Array.from({ length: 1 + below(6) }, () => TOKENS[below(TOKENS.length)]).join('');
    for (let round = 0; round < 120; round++) {
      const [title, column, option, content] = [string(), string(), string(), string()];
      const rows = [row({ s: value('select', { name: option }), t: value('rich_text', rt(content, { code: below(2) === 0 })) }, { title: rt(title) })];
      const columns = [
        { id: 's', name: column },
        { id: 't', name: 't' },
      ];
      const summary = renderTablePage({ description: [], sections: [{ dataSourceId: SOURCE, columns, rows }], links: [] }, ctx());
      expect({ round, rows: tableOf(read(summary)) }).toEqual({
        round,
        rows: [
          ['行', column, 't'],
          [title, option, content],
        ],
      });
      const single = renderRowProperties(rows[0], columns, ctx());
      expect({ round, rows: tableOf(read(single)) }).toEqual({
        round,
        rows: [
          ['項目', '値'],
          [column, option],
          ['t', content],
        ],
      });
    }
  });
});

it('gives the files of a rollup their own slots', () => {
  const files = (name: string) => ({ type: 'files', files: [{ name, type: 'file', file: { url: `https://files.example.test/${name}` } }] });
  const r = value('rollup', { type: 'array', function: 'show_original', array: [files('a.png'), files('b.png')] });
  const converted = renderRowProperties(
    row({ r, s: value('files', files('c.png').files) }),
    [
      { id: 'r', name: 'R' },
      { id: 's', name: 'S' },
    ],
    ctx(),
  );
  expect(converted.files.map(({ filename, propertyId, slot }) => [filename, propertyId, slot])).toEqual([
    ['a.png', 'r', 0],
    ['b.png', 'r', 1],
    ['c.png', 's', 0],
  ]);
  expect(new Set(converted.files.map(({ ref }) => ref)).size).toBe(3);
  expect(new Set(converted.written.map(({ address }) => address)).size).toBe(3);
});

it.each(['1\r2', '1\0', '1 | 2', '', 'NaN', '0x10'])('refuses %j as the spelling of a number', (text) => {
  expect(() => renderRowProperties(row({ n: value('number', new NumberLiteral(text)) }), [{ id: 'n', name: 'N' }], ctx())).toThrow(
    expect.objectContaining({ code: 'import.source.invalid_response' }),
  );
});
