import { encodeBundleRef, IMPORT_LIMITS, ImportBundleError, ImportSourceFailureError, sha256Hex } from '@crowi/import-contract';

import { convertBlocks, fileSlotDigest } from './blocks';
import { linkBody } from './evidence';
import { block, context, expectOnlyWritten, idOf, mention, para, type Run, readBack, rt, type Shape, target, textOf, uuid } from './test-fixtures';
import { joinMarkdown } from './text';
import { type BlockNode, type ConvertContext, type ConvertedMarkdown, type EntityKey, type NotionTarget, NumberLiteral } from './types';

const convert = (nodes: BlockNode[], overrides: Partial<ConvertContext> = {}) => convertBlocks(nodes, context(overrides));

/** The shapes of a converted body, after checking that it leads only where it was written to. */
const read = (converted: ConvertedMarkdown): Shape[] => {
  expectOnlyWritten(converted);
  return readBack(converted.body);
};

const flat = (shapes: Shape[]): string =>
  shapes
    .map((shape) => {
      if (shape.type === 'p' || shape.type === 'h') return textOf(shape.runs);
      if (shape.type === 'list') return shape.items.map((item) => flat(item.children)).join('\n');
      if (shape.type === 'quote') return flat(shape.children);
      if (shape.type === 'code') return shape.value;
      if (shape.type === 'table') return shape.rows.map((row) => row.map(textOf).join(' ')).join('\n');
      return '';
    })
    .join('\n');

const kinds = (converted: ConvertedMarkdown): [string | undefined, string][] => converted.diagnostics.map((d) => [d.conversion?.kind, d.message]);

const item = (type: 'bulleted_list_item' | 'numbered_list_item' | 'to_do', text: string, children: BlockNode[] = [], extra: object = {}): BlockNode =>
  block(type, { rich_text: rt(text), ...extra }, children);
const bullet = (text: string, children: BlockNode[] = []) => item('bulleted_list_item', text, children);
const numbered = (text: string, extra: object = {}, children: BlockNode[] = []) => item('numbered_list_item', text, children, extra);
const todo = (text: string, checked = false, children: BlockNode[] = []) => item('to_do', text, children, { checked });
const quote = (text: string, children: BlockNode[] = []) => block('quote', { rich_text: rt(text) }, children);
const row = (...cells: unknown[]) => block('table_row', { cells });
const table = (width: number, header: boolean, rows: BlockNode[], extra: object = {}) =>
  block('table', { table_width: width, has_column_header: header, has_row_header: false, ...extra }, rows);
const code = (content: string, language = 'plain text', caption: unknown[] = []) => block('code', { rich_text: rt(content), language, caption });

const HOSTILE = 'a ] | ` [[x]] @b :smile: ](/c d) https://example.com/ e@f.gh # - \\ 日本語 😀';

describe('each block type', () => {
  test('paragraph, heading and divider', () => {
    const converted = convert([
      para('one'),
      para(''),
      para('parent', [para('child')]),
      block('heading_1', { rich_text: rt('h1'), is_toggleable: false }),
      block('heading_2', { rich_text: rt('h2\nsecond'), is_toggleable: true }, [para('under')]),
      block('heading_3', { rich_text: rt('h3') }),
      block('heading_4', { rich_text: rt('h4') }),
      block('heading_1', { rich_text: [] }),
      block('divider'),
    ]);
    expect(converted.body).not.toMatch(/^---/);
    const shapes = read(converted);
    expect(shapes.map((s) => [s.type, 'depth' in s ? s.depth : null, 'runs' in s ? textOf(s.runs) : ''])).toEqual([
      ['p', null, 'one'],
      ['p', null, 'parent'],
      ['p', null, 'child'],
      ['h', 1, 'h1'],
      ['h', 2, 'h2\nsecond'],
      ['p', null, 'under'],
      ['h', 3, 'h3'],
      ['h', 4, 'h4'],
      ['h', 1, ''],
      ['hr', null, ''],
    ]);
    expect(kinds(converted)).toEqual([
      ['lost', expect.stringContaining('indentation')],
      ['lost', expect.stringContaining('heading')],
    ]);
  });

  test('quote, callout and toggle', () => {
    const converted = convert([
      quote('said\nmore', [para('inside')]),
      block('callout', { rich_text: rt('note'), icon: { type: 'emoji', emoji: '💡' } }),
      block('callout', { rich_text: rt('plain'), icon: { type: 'external', external: { url: 'https://example.com/i.png' } } }),
      block('toggle', { rich_text: rt('open me') }, [para('hidden')]),
    ]);
    const shapes = read(converted);
    expect(shapes.map((s) => s.type)).toEqual(['quote', 'quote', 'quote', 'p', 'p']);
    expect(flat(shapes)).toContain('said\nmore\ninside');
    expect(flat(shapes)).toContain('💡 note');
    expect((shapes[3] as { runs: Run[] }).runs).toEqual([{ t: 'open me', m: 'b' }]);
    expect(flat([shapes[4]])).toBe('hidden');
    expect(converted.body).not.toContain('i.png');
    expect(converted.diagnostics.map((d) => d.message).filter((m) => /callout|toggle/i.test(m))).toHaveLength(3);
  });

  test('code keeps its content byte for byte', () => {
    const content = 'a ``` b ```` c\n\n\tindented\ttab\n    four\n# not heading\n- not list\n\\ | * [x](y) <br>\n~~~\n\n';
    const converted = convert([
      code(content, 'typescript', rt('the caption')),
      code(content, 'visual basic'),
      code('', 'plain text'),
      bullet('item', [code(content, 'c++')]),
      quote('q', [code(content, 'c#')]),
    ]);
    const shapes = read(converted);
    expect(shapes[0]).toEqual({ type: 'code', lang: 'typescript', value: content });
    expect((shapes[1] as { runs: Run[] }).runs).toEqual([{ t: 'the caption', m: '' }]);
    expect(shapes[2]).toEqual({ type: 'code', lang: null, value: content });
    expect(shapes[3]).toEqual({ type: 'code', lang: null, value: '' });
    expect((shapes[4] as Extract<Shape, { type: 'list' }>).items[0].children[1]).toEqual({ type: 'code', lang: 'c++', value: content });
    expect((shapes[5] as Extract<Shape, { type: 'quote' }>).children[1]).toEqual({ type: 'code', lang: 'c#', value: content });
    expect(kinds(converted)).toEqual([['static', expect.stringContaining('language')]]);
  });

  test('equation, columns and synced blocks', () => {
    const converted = convert([
      block('equation', { expression: 'a_1 + ``` b' }),
      block('column_list', {}, [block('column', {}, [bullet('left')]), block('column', {}, [bullet('right')])]),
      block('synced_block', { synced_from: null }, [para('synced')]),
    ]);
    const shapes = read(converted);
    expect(shapes[0]).toEqual({ type: 'code', lang: 'latex', value: 'a_1 + ``` b' });
    expect(shapes.map((s) => s.type)).toEqual(['code', 'list', 'comment', 'list', 'p']);
    expect(flat(shapes)).toContain('left');
    expect(converted.diagnostics).toHaveLength(3);
  });

  test('tables', () => {
    const converted = convert([
      table(2, true, [row(rt('h1'), rt('h2')), row(rt('a\nb'), rt('c|d'))]),
      table(1, false, [row(rt('x'), rt('wider')), row()], { has_row_header: true }),
      table(3, true, [row(rt('only'), [], rt('z'))], { table_width: new NumberLiteral('3') }),
      bullet('in item', [table(1, true, [row(rt('t')), row(rt('u'))])]),
    ]);
    const shapes = read(converted);
    const rows = (shape: Shape) => (shape as Extract<Shape, { type: 'table' }>).rows.map((cells) => cells.map(textOf));
    expect(rows(shapes[0])).toEqual([
      ['h1', 'h2'],
      ['a\nb', 'c|d'],
    ]);
    expect(rows(shapes[1])).toEqual([
      ['', ''],
      ['x', 'wider'],
      ['', ''],
    ]);
    expect(rows(shapes[2])).toEqual([['only', '', 'z']]);
    expect(rows((shapes[3] as Extract<Shape, { type: 'list' }>).items[0].children[1])).toEqual([['t'], ['u']]);
    expect(kinds(converted)).toEqual([['lost', expect.stringContaining('table')]]);
  });

  test('a table of 200 rows and 20 columns keeps every pipe, newline, backslash and backtick in its cell', () => {
    const values = ['a|b', 'a\nb', 'a\\b', 'a\\', '`', 'a``b|', '\\|', '|', 'x | y \\| z\\\\|w', 'trail\\\\'];
    const cell = (r: number, c: number) => ({ text: values[(r + c) % values.length], code: (r * 7 + c) % 3 === 0 });
    const rows = Array.from({ length: 200 }, (_, r) => row(...Array.from({ length: 20 }, (_, c) => rt(cell(r, c).text, { code: cell(r, c).code }))));
    const converted = convert([table(20, true, rows)]);
    const [shape] = read(converted) as [Extract<Shape, { type: 'table' }>];
    expect(shape.rows).toHaveLength(200);
    shape.rows.forEach((cells, r) => {
      expect(cells.map(textOf)).toEqual(Array.from({ length: 20 }, (_, c) => cell(r, c).text));
      cells.forEach((runs, c) => {
        if (!cell(r, c).code) return;
        // Only a pipe after a backslash, and the newline, are outside code.
        const outside = textOf(runs.filter((run) => !run.m.includes('c')));
        expect(outside).toMatch(/^[|\n]*$/);
      });
    });
  });

  test('pages and databases', () => {
    const page = uuid(2);
    const database = uuid(3);
    const child = block('child_page', { title: HOSTILE });
    const untitled = block('child_page', { title: '' });
    const shown = block('child_database', { title: 'Tasks' });
    const hidden = block('child_database', { title: HOSTILE });
    const converted = convert(
      [
        child,
        untitled,
        shown,
        hidden,
        block('link_to_page', { type: 'page_id', page_id: page.replace(/-/g, '') }),
        block('link_to_page', { type: 'database_id', database_id: database }),
        block('link_to_page', { type: 'comment_id', comment_id: uuid(4) }),
      ],
      {
        targets: new Map<EntityKey, NotionTarget>([
          [`database:${idOf(shown)}`, target('Tasks', 'a')],
          [`page:${page}`, target(HOSTILE, 'b')],
        ]),
      },
    );
    const shapes = read(converted) as { runs: Run[] }[];
    expect(shapes.map((s) => [textOf(s.runs), s.runs[0].l ?? null])).toEqual([
      [HOSTILE, `notion:page/${idOf(child)}`],
      [`Untitled (${idOf(untitled).slice(0, 8)})`, `notion:page/${idOf(untitled)}`],
      ['Tasks', `notion:database/${idOf(shown)}`],
      [`[Notion: 表示できないデータベース「${HOSTILE}」(${idOf(hidden)})]`, null],
      [HOSTILE, `notion:page/${page}`],
      [`Notion database ${database}`, `notion:database/${database}`],
      [`[Notion: コメントへのリンク (${uuid(4)})]`, null],
    ]);
    // The view of the shown database, the hidden database and the comment link.
    expect(kinds(converted).filter(([kind]) => kind === 'lost')).toHaveLength(3);
  });

  test('bookmarks, embeds and link previews', () => {
    const converted = convert([
      block('bookmark', { url: 'https://example.com/a', caption: rt(HOSTILE) }),
      block('bookmark', { url: 'https://example.com/b', caption: [] }),
      block('embed', { url: 'https://example.com/embed' }),
      block('link_preview', { url: 'https://example.com/preview' }),
      block('bookmark', { url: '', caption: rt('no address') }),
    ]);
    const shapes = read(converted) as { runs: Run[] }[];
    expect(shapes.map((s) => [textOf(s.runs), s.runs[0].l ?? null])).toEqual([
      [HOSTILE, 'https://example.com/a'],
      ['https://example.com/b', 'https://example.com/b'],
      ['https://example.com/embed', 'https://example.com/embed'],
      ['https://example.com/preview', 'https://example.com/preview'],
      [expect.stringContaining('[Notion: 未対応のブロック (bookmark)'), null],
      ['no address', null],
    ]);
    expect(converted.files).toEqual([]);
  });

  test('dynamic, operation, tab, meeting and custom blocks', () => {
    const converted = convert([
      block('breadcrumb'),
      block('table_of_contents', { color: 'default' }),
      block('template', { rich_text: rt('New task') }, [para('template child')]),
      block('unsupported', { block_type: 'button' }),
      block('tab', {}, [
        block('paragraph', { rich_text: rt('First'), icon: { type: 'emoji', emoji: '📌' } }, [para('first body')]),
        block('paragraph', { rich_text: rt('Second') }, [para('second body')]),
      ]),
      block('meeting_notes', { title: rt('Weekly') }, [para('summary')]),
      block('custom_block', { title: 'Widget' }),
      block('custom_page', {}),
    ]);
    const shapes = read(converted) as { runs: Run[] }[];
    expect(shapes.map((s) => textOf(s.runs))).toEqual([
      '[Notion: パンくず]',
      '[Notion: 目次]',
      'New task',
      'template child',
      '[Notion: 操作は移行されません]',
      '[Notion: 操作は移行されません]',
      '📌 First',
      'first body',
      'Second',
      'second body',
      expect.stringContaining('[Notion: 会議メモ ('),
      'Weekly',
      'summary',
      expect.stringContaining('[Notion: カスタムブロック ('),
      'Widget',
      expect.stringContaining('[Notion: カスタムブロック ('),
    ]);
    expect(shapes[6].runs).toEqual([{ t: '📌 First', m: 'b' }]);
    expect(converted.diagnostics).toHaveLength(8);
  });

  test('a block that cannot be converted stays visible and is reported', () => {
    const unknown = block('brand_new', { rich_text: rt('its text') }, [para('its child')]);
    const odd = block('Weird Type!', {});
    const unsupported = block('unsupported', { block_type: 'form' });
    const nameless = block('unsupported', {});
    const upload = block('image', { type: 'file_upload', file_upload: { id: uuid(9) } });
    const unreadable: BlockNode = { kind: 'unreadable', id: uuid(5) };
    const converted = convert([unknown, odd, unsupported, nameless, upload, unreadable, bullet('item', [unreadable])]);
    const text = flat(read(converted));
    for (const line of [
      `[Notion: 未対応のブロック (brand_new) (${idOf(unknown)})]`,
      'its text',
      'its child',
      `[Notion: 未対応のブロック (unknown) (${idOf(odd)})]`,
      `[Notion: 未対応のブロック (form) (${idOf(unsupported)})]`,
      `[Notion: 未対応のブロック (unsupported) (${idOf(nameless)})]`,
      `[Notion: 未対応のブロック (image) (${idOf(upload)})]`,
      `[Notion: 読み取れないブロック (${uuid(5)})]`,
    ]) {
      expect(text).toContain(line);
    }
    expect(converted.diagnostics.map((d) => [d.conversion?.kind, d.information])).toEqual([
      ['unsupported', 'missing'],
      ['unsupported', 'missing'],
      ['unsupported', 'missing'],
      ['unsupported', 'missing'],
      ['unsupported', 'missing'],
      ['unreadable', 'missing'],
    ]);
  });
});

/** The items of the list at `shapes[index]`. */
const items = (shapes: Shape[], index = 0) => (shapes[index] as Extract<Shape, { type: 'list' }>).items;

describe('lists and quotes', () => {
  test('keeps nesting, code, tables and quotes inside items, and empty items', () => {
    const converted = convert([
      bullet('a', [bullet(''), bullet('b', [numbered(''), numbered('c')]), para('after'), quote('q', [bullet('d')])]),
      bullet(''),
      bullet('', [para('only child')]),
      bullet('', [bullet('', [bullet('deep')])]),
      bullet('e'),
    ]);
    const shapes = read(converted);
    expect(shapes).toHaveLength(1);
    const top = items(shapes);
    expect(top.map((i) => flat(i.children).replace(/\n+/g, ' ').trim())).toEqual(['a b c after q d', '', 'only child', 'deep', 'e']);
    expect(top[0].children.map((c) => c.type)).toEqual(['p', 'list', 'p', 'quote']);
    const nested = (top[0].children[1] as Extract<Shape, { type: 'list' }>).items;
    expect(nested.map((i) => i.children.length)).toEqual([0, 2]);
    expect(top[1].children).toEqual([]);
    expect(top[3].children.map((c) => c.type)).toEqual(['list']);
  });

  const LINE_BREAK_ONLY = ['\n', '\r\n'];
  const STYLES = [{}, { bold: true }, { italic: true }, { strikethrough: true }, { underline: true }, { color: 'red' }];

  test.each(['bulleted_list_item', 'numbered_list_item', 'quote', 'callout'])('keeps the child list of a %s whose text is one line break', (type) => {
    for (const text of LINE_BREAK_ONLY) {
      for (const style of STYLES) {
        const link = block('bulleted_list_item', { rich_text: rt('kid', {}, 'https://example.com/kid') });
        const converted = convert([block(type, { rich_text: rt(text, style) }, [link])]);
        const [outer] = read(converted);
        const children = outer.type === 'list' ? outer.items[0].children : outer.type === 'quote' ? outer.children : [];
        expect({ text, style, types: children.map((child) => child.type) }).toEqual({ text, style, types: ['p', 'list'] });
        expect(flat(children).replace(/\n+/g, ' ').trim()).toBe('kid');
        const { revision: ref, page } = context();
        const linked = linkBody(
          {
            kind: 'revision',
            ref,
            page,
            author: null,
            ordinal: 0,
            date: null,
            dateKnown: false,
            current: true,
            body: converted.body,
            bodySha256: sha256Hex(Buffer.from(converted.body, 'utf8')),
            historicalAccess: null,
          },
          converted.written,
          { targets: new Map(), attachments: new Set(), isGenerated: () => true },
        );
        expect(linked.references.map((reference) => reference.address)).toEqual(['https://example.com/kid']);
      }
    }
  });

  test('keeps every item of a list whose numbers would pass 9 digits', () => {
    const bookmark = block('bookmark', { url: 'https://example.com/k', caption: [] });
    const converted = convert([numbered('a', { list_start_index: 999999999 }), numbered('b'), numbered('c', {}, [bookmark])]);
    expect(items(read(converted)).map((i) => flat(i.children).split('\n')[0])).toEqual(['a', 'b', 'c']);
  });

  test('keeps checkboxes, also without text', () => {
    const converted = convert([todo('done', true), todo('', false, [todo('', true)]), todo('', true), todo('\nnext')]);
    const shapes = read(converted);
    expect(shapes).toHaveLength(1);
    expect(items(shapes).map((i) => i.checked)).toEqual([true, false, true, false]);
    expect((items(shapes)[1].children[1] as Extract<Shape, { type: 'list' }>).items[0].checked).toBe(true);
  });

  test('keeps neighboring lists apart where Notion numbers them apart', () => {
    const converted = convert([
      numbered('one'),
      numbered('two'),
      numbered('five', { list_start_index: 5 }),
      numbered('six'),
      numbered('a', { list_format: 'letters' }),
      numbered('b'),
      para(''),
      numbered('again'),
      bullet('x'),
      quote('q1'),
      quote('q2'),
      numbered('child of none', { list_start_index: new NumberLiteral('7') }),
      bullet('parent', [numbered('three', { list_start_index: 3 })]),
    ]);
    const shapes = read(converted);
    const lists = shapes.filter((s): s is Extract<Shape, { type: 'list' }> => s.type === 'list');
    expect(lists.map((l) => [l.ordered, l.start, l.items.length])).toEqual([
      [true, 1, 2],
      [true, 5, 2],
      [true, 1, 2],
      [true, 1, 1],
      [false, null, 1],
      [true, 7, 1],
      [false, null, 1],
    ]);
    expect((lists[6].items[0].children[1] as Extract<Shape, { type: 'list' }>).start).toBe(3);
    expect(shapes.filter((s) => s.type === 'quote')).toHaveLength(2);
    expect(kinds(converted)).toEqual([['static', expect.stringContaining('numbering')]]);
  });

  test.each(['bulleted_list_item', 'numbered_list_item', 'to_do', 'quote', 'callout', 'mixed'])('places 500 levels of %s at 32', (type) => {
    const types = ['bulleted_list_item', 'numbered_list_item', 'to_do', 'quote', 'callout'];
    let node: BlockNode | null = null;
    for (let level = 499; level >= 0; level--) {
      node = block(type === 'mixed' ? types[level % types.length] : type, { rich_text: rt(`level${level}`) }, node ? [node] : []);
    }
    const converted = convert([node as BlockNode]);
    let shapes = readBack(converted.body);
    let depth = 0;
    const texts: string[] = [];
    while (shapes.length > 0) {
      const next: Shape[] = [];
      let nested = false;
      for (const shape of shapes) {
        if (shape.type === 'list') {
          nested = true;
          for (const i of shape.items) next.push(...i.children);
        } else if (shape.type === 'quote') {
          nested = true;
          next.push(...shape.children);
        } else if (shape.type === 'p') texts.push(textOf(shape.runs));
      }
      if (nested) depth += 1;
      shapes = next;
    }
    expect(depth).toBe(32);
    for (let level = 0; level < 500; level++) expect(converted.body).toContain(`level${level}`);
    expect(texts).toHaveLength(500);
    expect(converted.diagnostics.filter((d) => d.message.includes('deeply'))).toHaveLength(1);
  });

  test('walks 5000 levels of blocks that do not nest in Markdown', () => {
    let node = para('bottom');
    for (let level = 0; level < 5000; level++) node = block('synced_block', {}, [node]);
    expect(convert([node]).body).toBe('bottom');
  });
});

describe('generated block trees (fixed seed)', () => {
  const CONTAINERS = new Set(['bulleted_list_item', 'numbered_list_item', 'to_do', 'quote', 'callout']);
  const TYPES = [
    'paragraph',
    'bulleted_list_item',
    'numbered_list_item',
    'to_do',
    'quote',
    'callout',
    'toggle',
    'heading_2',
    'code',
    'divider',
    'table',
    'column_list',
    'synced_block',
    'brand_new',
    'child_page',
  ];

  test.each([11, 23, 47, 89])('seed %d keeps every text inside the containers it was in', (seed) => {
    let state = seed;
    const below = (n: number): number => {
      state = (state * 48271) % 0x7fffffff;
      return state % n;
    };
    for (let round = 0; round < 120; round++) {
      let marker = 0;
      const expected: [string, number][] = [];
      let budget = 14;
      const tree = (depth: number, nest: number): BlockNode[] => {
        const nodes: BlockNode[] = [];
        for (let i = 1 + below(4); i > 0 && budget > 0; i--) {
          budget -= 1;
          const type = TYPES[below(TYPES.length)];
          const empty = below(3) === 0 && !['code', 'child_page', 'table'].includes(type);
          const none = empty || type === 'divider' || type === 'column_list' || type === 'synced_block';
          // A text that is only a line break has no marker, and still must not swallow what follows it.
          const breakOnly = !none && !['code', 'child_page', 'table'].includes(type) && below(6) === 0;
          const text = none ? '' : breakOnly ? '' : `m${marker++}x`;
          const source = breakOnly ? '\n' : text;
          const childNest = nest + (CONTAINERS.has(type) ? 1 : 0);
          // A container holds its own text too.
          if (text !== '') expected.push([text, childNest]);
          const leaf = type === 'table' || type === 'divider' || type === 'code' || type === 'child_page';
          const children = !leaf && depth < 4 && below(2) === 0 ? tree(depth + 1, childNest) : [];
          if (type === 'code') nodes.push(code(`${text}\n\n  ${text === '' ? '' : 'end'}`));
          else if (type === 'table') nodes.push(table(1, true, [row(rt(text))]));
          else if (type === 'child_page') nodes.push(block(type, { title: text }));
          else if (type === 'numbered_list_item' && below(3) === 0) nodes.push(numbered(source, { list_start_index: below(4) }, children));
          else nodes.push(block(type, { rich_text: source === '' ? [] : rt(source), checked: below(2) === 0 }, children));
        }
        return nodes;
      };
      const converted = convert(tree(0, 0));
      const actual: [string, number][] = [];
      const walk = (shapes: Shape[], nest: number): void => {
        for (const shape of shapes) {
          if (shape.type === 'list') for (const i of shape.items) walk(i.children, nest + 1);
          else if (shape.type === 'quote') walk(shape.children, nest + 1);
          else if (shape.type === 'other') throw new Error(`${seed}/${round}: ${shape.name}\n${converted.body}`);
          else for (const [text] of flat([shape]).matchAll(/m\d+x/g)) actual.push([text, nest]);
        }
      };
      walk(read(converted), 0);
      expect({ round, body: converted.body, actual }).toEqual({ round, body: converted.body, actual: expected });
    }
  });
});

describe('joining', () => {
  test('keeps lists of different parts apart and merges what the parts gathered', () => {
    const first = convert([bullet('a', [bullet('nested')])]);
    const second = convert([bullet('b'), para('see https://example.com')]);
    const third = convert([para('tail')]);
    const empty = convert([]);
    const joined = joinMarkdown([first, empty, second, third], IMPORT_LIMITS);
    expect(read(joined).map((s) => s.type)).toEqual(['list', 'comment', 'list', 'p', 'p']);
    expect(joined.diagnostics).toEqual(second.diagnostics);
    expect(joinMarkdown([second, second], IMPORT_LIMITS).diagnostics).toHaveLength(1);
    expect(() => joinMarkdown([first, second], { ...IMPORT_LIMITS, bodyBytes: 10 as typeof IMPORT_LIMITS.bodyBytes })).toThrow(ImportBundleError);
  });
});

describe('files', () => {
  const hosted = (name: string) => `https://files.example.test/${name}?X-Amz-Signature=SIGNED-SECRET`;
  const file = (name: string, extra: object = {}) => ({
    type: 'file',
    file: { url: hosted(name), expiry_time: '2026-01-01T00:00:00.000Z' },
    caption: [],
    ...extra,
  });
  const slotRef = (blockId: string) => {
    const { sha256Hex, canonicalJson } = jest.requireActual<typeof import('@crowi/import-contract')>('@crowi/import-contract');
    return encodeBundleRef('attachment', `derived:${sha256Hex(canonicalJson([context().page, blockId, null, null, 0], 1024))}`);
  };
  const address = (ref: string) => `notion:attachment/${ref.slice('attachment/'.length)}`;

  test('places hosted files where they are, with their slots', () => {
    const author = uuid(50);
    const image = block('image', file('photo.png', { caption: rt('A [photo] | here') }), [], {
      created_by: { id: author },
      last_edited_time: '2026-02-03T00:00:00.000Z',
    });
    const doc = block('file', file('x', { name: 'report ] @a.pdf' }));
    const pdf = block('pdf', file('manual.pdf'));
    const video = block('video', file(''));
    const audio = block('audio', file('sound.mp3'));
    const embed = block('embed', { url: hosted('widget'), caption: rt('the embed') });
    const converted = convert([para('before'), image, doc, pdf, video, audio, embed, bullet('in item', [block('image', file('in-item.png'))])]);

    expect(converted.files[0]).toEqual({
      ref: slotRef(idOf(image)),
      ownerPage: context().page,
      blockId: idOf(image),
      propertyId: null,
      slot: 0,
      kind: 'image',
      filename: 'photo.png',
      authorId: author,
      metadataDigest: fileSlotDigest('image', null, 'A [photo] | here', '2026-02-03T00:00:00.000Z'),
    });
    expect(converted.files.map((f) => [f.kind, f.filename, f.authorId])).toEqual([
      ['image', 'photo.png', author],
      ['file', 'report ] @a.pdf', null],
      ['pdf', 'manual.pdf', null],
      ['video', `file-${idOf(video)}-0`, null],
      ['audio', 'sound.mp3', null],
      ['embed', 'widget', null],
      ['image', 'in-item.png', null],
    ]);
    expect(converted.written).toEqual(converted.files.map((f) => ({ address: address(f.ref) })));
    const shapes = read(converted) as { type: string; runs: Run[] }[];
    expect(shapes[1].runs).toEqual([{ t: 'A [photo] | here', m: '', l: address(converted.files[0].ref), img: true }]);
    expect(textOf(shapes[2].runs)).toBe('A [photo] | here');
    expect(textOf(shapes[3].runs)).toBe('report ] @a.pdf');
    expect(textOf(shapes[shapes.length - 2].runs)).toBe('the embed');
    expect(JSON.stringify(converted)).not.toMatch(/SIGNED-SECRET|files\.example\.test|X-Amz/);
  });

  test('the digest changes with the name, caption and edit time, not with the URL', () => {
    const digest = (name: string, extra: object = {}, edited = '2026-01-01T00:00:00.000Z') =>
      convert([{ kind: 'block', block: { id: uuid(60), type: 'file', file: file(name, extra), last_edited_time: edited }, children: [] }]).files[0]
        .metadataDigest;
    expect(digest('a', { name: 'n' })).toBe(digest('b', { name: 'n' }));
    expect(digest('a', { name: 'n' })).not.toBe(digest('a', { name: 'm' }));
    expect(digest('a', { name: 'n' })).not.toBe(digest('a', { name: 'n', caption: rt('c') }));
    expect(digest('a', { name: 'n' })).not.toBe(digest('a', { name: 'n' }, '2026-01-02T00:00:00.000Z'));
  });

  test('links external files without embedding them', () => {
    const external = (extra: object = {}) => ({ type: 'external', external: { url: 'https://example.com/e.png' }, caption: [], ...extra });
    const converted = convert([
      block('image', external({ caption: rt('cap') })),
      block('video', external({ name: 'clip' })),
      block('image', external()),
      block('file', external({ external: { url: 'notion:attachment/forged' } })),
    ]);
    const shapes = read(converted) as { runs: Run[] }[];
    expect(shapes.map((s) => [textOf(s.runs), s.runs[0].l, s.runs[0].img])).toEqual([
      ['cap', 'https://example.com/e.png', undefined],
      ['clip', 'https://example.com/e.png', undefined],
      ['https://example.com/e.png', 'https://example.com/e.png', undefined],
      ['notion:attachment/forged notion:attachment/forged', undefined, undefined],
    ]);
    expect(converted.files).toEqual([]);
  });

  const NAMES = [
    'a :smile: b.txt',
    '[[x]].pdf',
    '@a.png',
    'https://example.com/x y',
    'a@example.com',
    'a](/x y).txt',
    'a|b\\|c.txt',
    'a`b``.txt',
    '[a]: b',
    '日本語 😀.txt',
  ];

  test.each(NAMES)('shows the file name %j as written, leading only to the attachment', (name) => {
    const converted = convert([
      block('file', file('a', { name })),
      block('image', file('b', { name })),
      block('table', { table_width: 1 }, [row(rt('t'))]),
      block('video', { type: 'external', external: { url: 'https://example.com/v' }, name, caption: [] }),
    ]);
    const shapes = read(converted) as { runs: Run[] }[];
    expect(textOf(shapes[0].runs)).toBe(name);
    expect(shapes[0].runs.every((run) => run.l === address(converted.files[0].ref))).toBe(true);
    expect(shapes[1].runs).toEqual([{ t: name, m: '', l: address(converted.files[1].ref), img: true }]);
    expect(textOf(shapes[3].runs)).toBe(name);
    expect(shapes[3].runs.every((run) => run.l === 'https://example.com/v')).toBe(true);
  });

  test('keeps a block of an external file without a URL visible and reports it', () => {
    const empty = (extra: object = {}) => ({ type: 'external', external: { url: '' }, caption: [], ...extra });
    const nodes = [block('file', empty()), block('image', empty({ name: 'n' })), block('pdf', empty({ caption: rt('cap') }))];
    const converted = convert(nodes);
    expect((read(converted) as { runs: Run[] }[]).map((s) => textOf(s.runs))).toEqual([
      `[Notion: 未対応のブロック (file) (${idOf(nodes[0])})]`,
      `[Notion: 未対応のブロック (image) (${idOf(nodes[1])})]`,
      `[Notion: 未対応のブロック (pdf) (${idOf(nodes[2])})]`,
      'cap',
    ]);
    expect(converted.diagnostics.filter((d) => d.conversion?.kind === 'unsupported')).toHaveLength(3);
    expect(converted.written).toEqual([]);
  });

  test('labels an external file that has an empty caption with its name', () => {
    const converted = convert([block('file', { type: 'external', external: { url: 'https://example.com/e' }, name: 'n', caption: rt('') })]);
    expect((read(converted)[0] as { runs: Run[] }).runs).toEqual([{ t: 'n', m: '', l: 'https://example.com/e' }]);
  });

  test('writes a notice for a file that is too large', () => {
    const big = block('image', file('big.png', { name: HOSTILE }));
    const converted = convert([big, block('table', { table_width: 1 }, [row(rt('t'))])], {
      oversized: new Map([[slotRef(idOf(big)), 50 * 1024 * 1024 + 1]]),
    });
    expect(textOf((read(converted)[0] as { runs: Run[] }).runs)).toBe(`[Notion: 大きすぎて取り込めないファイル「${HOSTILE}」(51 MB)]`);
    expect(converted.files).toEqual([]);
    expect(converted.written).toEqual([]);
    expect(converted.diagnostics.some((d) => d.message.includes('too large'))).toBe(true);
    expect(JSON.stringify(converted)).not.toContain('SIGNED-SECRET');
  });
});

describe('input and bounds', () => {
  const failure = (run: () => unknown): string => {
    try {
      run();
    } catch (error) {
      expect(error instanceof ImportSourceFailureError || error instanceof ImportBundleError).toBe(true);
      expect((error as Error).message).not.toContain('SECRET');
      return (error as ImportSourceFailureError).code;
    }
    return 'no failure';
  };

  test.each<[string, BlockNode]>([
    ['a missing payload', { kind: 'block', block: { id: uuid(1), type: 'paragraph' }, children: [] }],
    ['an id that is no UUID', { kind: 'block', block: { id: 'SECRET', type: 'divider' }, children: [] }],
    ['rich_text that is no array', block('paragraph', { rich_text: 'SECRET' })],
    ['a rich text without text', block('paragraph', { rich_text: [{ type: 'text', plain_text: 'SECRET' }] })],
    ['a mention without a payload', block('paragraph', { rich_text: [{ type: 'mention', plain_text: 'SECRET' }] })],
    ['a number that is none', block('table', { table_width: '2' })],
    ['a file without a URL', block('image', { type: 'file', file: {} })],
    ['children that are no array', { kind: 'block', block: { id: uuid(1), type: 'divider' }, children: 'SECRET' } as unknown as BlockNode],
    ['is_toggleable that is no boolean', block('heading_1', { rich_text: [], is_toggleable: 'SECRET' })],
    ['checked that is no boolean', block('to_do', { rich_text: [], checked: 'SECRET' })],
    ['has_column_header that is no boolean', block('table', { table_width: 1, has_column_header: 'SECRET' })],
    ['has_row_header that is no boolean', block('table', { table_width: 1, has_row_header: 1 })],
  ])('rejects %s', (_, node) => {
    expect(failure(() => convert([node]))).toBe('import.source.invalid_response');
  });

  test('rejects a lone surrogate and replaces NUL and CR', () => {
    expect(failure(() => convert([para('SECRET\uD800')]))).toBe('import.source.invalid_encoding');
    expect(failure(() => convert([code('\uDC00')]))).toBe('import.source.invalid_encoding');
    const converted = convert([para('a\0b\r\nc\rd'), code('e\r\nf\0')]);
    const shapes = read(converted);
    expect(textOf((shapes[0] as { runs: Run[] }).runs)).toBe('a\uFFFDb\nc\nd');
    expect(shapes[1]).toEqual({ type: 'code', lang: null, value: 'e\nf\uFFFD' });
    expect(converted.diagnostics.filter((d) => d.message.includes('NUL'))).toHaveLength(2);
  });

  test('cleans the strings used only for a link preview mention and for a file', () => {
    const preview = mention({ type: 'link_preview', link_preview: { url: 'https://example.com/a\0\r' } }, '');
    const converted = convert([block('paragraph', { rich_text: [preview] })]);
    expect(converted.body).not.toMatch(/[\0\r]/);
    expect(converted.diagnostics.map((d) => d.message)).toContain('A NUL character was replaced.');

    const file = block('file', { type: 'file', file: { url: 'https://files.example.test/a' } }, [], { last_edited_time: '\uD800' });
    expect(failure(() => convert([file]))).toBe('import.source.invalid_encoding');
  });

  test('fails as soon as the body exceeds the limit', () => {
    const limits = { ...IMPORT_LIMITS, bodyBytes: 100 as typeof IMPORT_LIMITS.bodyBytes };
    expect(convert([para('x'.repeat(100))], { limits }).body).toHaveLength(100);
    expect(failure(() => convert([para('x'.repeat(101))], { limits }))).toBe('import.bound.exceeded');
    expect(failure(() => convert([para('x'.repeat(50)), para('y'.repeat(50))], { limits }))).toBe('import.bound.exceeded');
    expect(failure(() => convert([table(1_000_000, true, [])], { limits }))).toBe('import.bound.exceeded');
    expect(
      failure(() =>
        convert(
          [
            table(
              30,
              true,
              Array.from({ length: 1000 }, () => row()),
            ),
          ],
          { limits },
        ),
      ),
    ).toBe('import.bound.exceeded');
  });

  test('gives the same output for the same input and does not change it', () => {
    const nodes = [
      bullet(HOSTILE, [quote(HOSTILE)]),
      table(1, true, [row(rt(HOSTILE))]),
      block('image', { type: 'file', file: { url: 'https://files.example.test/a.png' } }),
    ];
    const before = JSON.stringify(nodes);
    expect(convert(nodes)).toEqual(convert(nodes));
    expect(JSON.stringify(nodes)).toBe(before);
  });

  // Ratios, not durations: a loaded machine slows both sizes alike.
  test('takes time in proportion to the input', () => {
    const shapes: Record<string, (size: number) => BlockNode[]> = {
      'many blocks': (size) => Array.from({ length: size }, (_, i) => bullet(`item ${i} @a`)),
      'one long word': (size) => [para(`${'a'.repeat(size * 20)}@`)],
      'many notations': (size) => [para('@a'.repeat(size * 4))],
      'many spaces': (size) => [para(`a${' '.repeat(size * 20)}b`)],
      'many formats': (size) => [
        block('paragraph', { rich_text: Array.from({ length: size }, (_, i) => rt(`w${i} `, i % 2 ? { bold: true } : { italic: true })[0]) }),
      ],
    };
    for (const [name, build] of Object.entries(shapes)) {
      const time = (size: number): number => {
        const nodes = build(size);
        let best = Number.POSITIVE_INFINITY;
        for (let i = 0; i < 3; i++) {
          const start = process.hrtime.bigint();
          convert(nodes);
          best = Math.min(best, Number(process.hrtime.bigint() - start));
        }
        return best;
      };
      time(500);
      // Eight times the input: linear work stays well under the 64 times of quadratic work.
      expect({ name, ratio: time(4000) / time(500) < 32 }).toEqual({ name, ratio: true });
    }
  });
});
