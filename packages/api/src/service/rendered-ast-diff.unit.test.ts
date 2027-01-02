import { sanitizeWebHast } from '@crowi/api-contract/html-sanitizer';
import { createJiti } from 'jiti';

import {
  blocksByteLength,
  CHANGE_VIEW_MAX_TEXT_LENGTH,
  CHANGE_VIEW_MAX_TEXT_TOKENS,
  countAstNodes,
  type DiffBlock,
  type DiffOptions,
  diffRenderedAst,
} from './rendered-ast-diff';

type N = { type: string; children?: N[]; value?: string; data?: Record<string, any>; [key: string]: unknown };

const n = (type: string, children?: N[], extra: Record<string, unknown> = {}): N => ({ type, ...(children ? { children } : {}), ...extra });
const text = (value: string) => n('text', undefined, { value });
const p = (...children: Array<N | string>) =>
  n(
    'paragraph',
    children.map((c) => (typeof c === 'string' ? text(c) : c)),
  );
const h = (depth: number, value: string, id?: string) => n('heading', [text(value)], { depth, ...(id ? { data: { hProperties: { id } } } : {}) });
const li = (value: string | N[], extra: Record<string, unknown> = {}) =>
  n('listItem', typeof value === 'string' ? [p(value)] : value, { spread: false, checked: null, ...extra });
const ul = (...items: N[]) => n('list', items, { ordered: false, start: null, spread: false });
const ol = (start: number, ...items: N[]) => n('list', items, { ordered: true, start, spread: false });
const cell = (value: string) => n('tableCell', value === '' ? [] : [text(value)]);
const row = (...values: string[]) => n('tableRow', values.map(cell));
const table = (...rows: N[]) => n('table', rows, { align: rows[0]?.children?.map(() => null) });
const quote = (...children: N[]) => n('blockquote', children);
const br = () => n('break');
const html = (value: string, data?: Record<string, unknown>) => n('html', undefined, { value, ...(data ? { data } : {}) });
const generated = (value: string, data: Record<string, unknown> = {}) => html(value, { g: 1, ...data });
const image = (url: string) => n('image', undefined, { url, alt: '' });
const code = (value: string) => n('code', undefined, { lang: null, value });
const root = (...children: N[]) => n('root', children);
const alert = (variant: string, ...children: N[]) => n('crowiAlert', children, { variant, data: { hName: 'blockquote' } });

const options = (over: Partial<DiffOptions> = {}): DiffOptions => ({ now: () => 0, deadlineAt: 1000, maxPairs: 1_000_000, ...over });

const diff = (before: N, after: N): readonly DiffBlock[] => {
  const outcome = diffRenderedAst(before, after, options());
  if (outcome.kind !== 'ok') throw new Error(outcome.kind);
  return outcome.blocks;
};
/** The single block of a one-block document on each side. */
const one = (before: N, after: N): DiffBlock => {
  const blocks = diff(root(before), root(after));
  expect(blocks).toHaveLength(1);
  return blocks[0];
};
const markedOf = (block: DiffBlock): N => {
  expect(block.inline).toBe(true);
  return block.marked as N;
};

const walk = (node: N, visit: (node: N, ancestors: N[]) => void, ancestors: N[] = []): void => {
  visit(node, ancestors);
  for (const child of node.children ?? []) walk(child, visit, [...ancestors, node]);
};
const isMark = (node: N) => node.type === 'crowiChangeIns' || node.type === 'crowiChangeDel';
const textOf = (node: N): string => (node.value ?? '') + (node.children ?? []).map(textOf).join('');
/** `[ins:x]` / `[del:x]` for every mark, in document order. */
const marks = (node: N): string[] => {
  const out: string[] = [];
  walk(node, (current) => {
    if (isMark(current)) out.push(`${current.type === 'crowiChangeIns' ? 'ins' : 'del'}:${textOf(current)}`);
  });
  return out;
};

type Hast = { type: string; tagName?: string; value?: string; children?: Hast[]; properties?: Record<string, unknown> };
const toHast = createJiti(__filename, { interopDefault: true })('mdast-util-to-hast').toHast as (tree: unknown, options: object) => Hast;
const sanitize = (tree: unknown): Hast => {
  const result = sanitizeWebHast(toHast(tree, { allowDangerousHtml: true }) as never, { policy: 'strict', slotNonce: '0'.repeat(32) });
  expect(result.failure).toBeUndefined();
  return result.tree as unknown as Hast;
};
const wrapped = (...fragments: unknown[]) => sanitize({ type: 'root', children: fragments });
const elements = (tree: Hast): Array<{ tagName: string; parent?: string; node: Hast }> => {
  const out: Array<{ tagName: string; parent?: string; node: Hast }> = [];
  const visit = (node: Hast, parent?: string) => {
    if (node.tagName) out.push({ tagName: node.tagName, parent, node });
    for (const child of node.children ?? []) visit(child, node.tagName ?? parent);
  };
  visit(tree);
  return out;
};
const tags = (tree: Hast) => elements(tree).map((e) => e.tagName);
const hastText = (node: Hast): string => (node.value ?? '') + (node.children ?? []).map(hastText).join('');

/** Every mark keeps its content inside `ins` / `del`, and none lands where HTML does not allow it. */
const expectFaithfulRender = (block: DiffBlock) => {
  const fragment = markedOf(block);
  const tree = wrapped(fragment);
  const rendered = elements(tree).filter((e) => e.tagName === 'ins' || e.tagName === 'del');
  const expected: N[] = [];
  walk(fragment, (node) => {
    if (isMark(node)) expected.push(node);
  });
  expect(rendered).toHaveLength(expected.length);
  for (const element of rendered) {
    expect((element.node.children ?? []).length).toBeGreaterThan(0);
    expect(['ul', 'ol', 'table', 'thead', 'tbody', 'tr']).not.toContain(element.parent);
  }
};

describe('rendered AST diff', () => {
  it('answers pair_limit on an exhausted budget and timeout on a passed deadline', () => {
    const before = root(p('alpha'), p('beta'));
    const after = root(p('alpha'), p('gamma'));
    expect(diffRenderedAst(before, after, options({ maxPairs: 1 }))).toEqual({ kind: 'pair_limit' });
    expect(diffRenderedAst(before, after, options({ now: () => 2000 }))).toEqual({ kind: 'timeout' });
  });

  it('keeps unchanged neighbours and puts a deleted block at its position', () => {
    const blocks = diff(root(p('one'), p('two'), p('three')), root(p('one'), p('three')));
    expect(blocks.map((b) => b.kind)).toEqual(['unchanged', 'deleted', 'unchanged']);
    expect(textOf(blocks[1].previous as N)).toBe('two');
  });

  it('keeps every block when trailing blocks repeat', () => {
    const blocks = diff(root(p('P'), p('P')), root(p('P'), p('P'), p('P')));
    expect(blocks.map((b) => b.kind).sort()).toEqual(['added', 'unchanged', 'unchanged']);
    expect(blocks).toHaveLength(3);
  });

  it('classifies blocks, and the non-deleted nodes are the current children', () => {
    const before = root(h(2, 'Title'), p('Keep me.'), p('Remove this entirely.'), p('The quick brown fox.'));
    const after = root(h(2, 'Title'), p('Keep me.'), p('The quick red fox.'), ul(li('brand new')));
    const blocks = diff(before, after);
    expect(blocks.map((b) => b.kind)).toEqual(['unchanged', 'unchanged', 'deleted', 'changed', 'added']);
    expect(blocks.filter((b) => b.kind !== 'deleted').map((b) => b.node)).toEqual(after.children);
    expect(blocks.filter((b) => b.kind === 'unchanged').every((b) => b.marked === undefined && b.previous === undefined)).toBe(true);
  });

  it('carries marks only in marked, and inline is true exactly when marked exists', () => {
    const block = one(p('The quick brown fox.'), p('The quick red fox.'));
    expect(block.kind).toBe('changed');
    expect(marks(markedOf(block))).toEqual(['del:brown', 'ins:red']);
    expect(marks(block.node as N)).toEqual([]);
    expect(marks(block.previous as N)).toEqual([]);
    for (const other of diff(root(p('a'), ul(li('x'))), root(p('b'), code('y')))) expect(other.inline).toBe(other.marked !== undefined);
  });

  it('never puts a mark directly under list, table or tableRow, nor around a row, cell, item or block html', () => {
    const before = root(ul(li('keep'), li('gone')), table(row('head', 'h2'), row('a', 'b')));
    const after = root(ul(li('keep'), li('added'), li([code('x')])), table(row('head', 'h2'), row('a', 'c'), row('d', 'e')));
    for (const block of diff(before, after)) {
      walk(markedOf(block), (node, ancestors) => {
        if (!isMark(node)) return;
        expect(['list', 'table', 'tableRow']).not.toContain(ancestors[ancestors.length - 1].type);
        walk(node, (inner) => expect(['listItem', 'tableRow', 'tableCell', 'html']).not.toContain(inner.type));
      });
    }
  });

  it('falls back to a whole-block change when a mark could not be shown faithfully', () => {
    const cases: Array<[N, N]> = [
      [code('a'), code('b')],
      [p('x ', html('<sup>'), '1', html('</sup>')), p('x 1')],
      [quote(p('keep')), quote(p('keep'), generated('<figure><a href="https://example.com">card</a></figure>'))],
      [quote(p('keep')), quote(p('keep'), generated('<div class="katex-block">x</div>'))],
      [quote(p('keep')), quote(p('keep'), generated('<header>h</header>'))],
      [quote(p('keep')), quote(p('keep'), generated('<form></form>'))],
      [ul(li('keep')), ul(li('keep'), li([]))],
    ];
    for (const [before, after] of cases) {
      const block = one(before, after);
      expect(block).toMatchObject({ kind: 'changed', inline: false });
      expect(block.marked).toBeUndefined();
    }
  });

  it('wraps inline math and diagram images, and marks text between unchanged author html', () => {
    const math = generated('<span class="katex-inline">x</span>', { crowiMath: { tex: 'x', display: false } });
    const paragraph = markedOf(one(p('see '), p('see ', math)));
    expect(paragraph.children?.[1]).toMatchObject({ type: 'crowiChangeIns', children: [{ type: 'html' }] });
    const list = markedOf(one(ul(li('keep')), ul(li('keep'), li([generated('<img src="data:image/png;base64,AA==">')]))));
    expect(marks(list)).toHaveLength(1);
    const tagged = one(p(html('<s>'), 'old word', html('</s>')), p(html('<s>'), 'new word', html('</s>')));
    expect(marks(markedOf(tagged))).toEqual(['del:old', 'ins:new']);
  });

  it('treats attribute changes by the kind of node', () => {
    expect(one(h(2, 'Title'), h(3, 'Title'))).toMatchObject({ kind: 'changed', inline: false });
    expect(one(ul(li('a')), ol(1, li('a')))).toMatchObject({ kind: 'changed', inline: false });
    const link = (url: string) => n('link', [text('site')], { url });
    expect(marks(markedOf(one(p(link('https://a.example')), p(link('https://b.example')))))).toEqual(['del:site', 'ins:site']);
    const toggled = markedOf(one(ul(li('task', { checked: false })), ul(li('task', { checked: true }))));
    expect(toggled.children?.map((item) => [item.checked, marks(item)])).toEqual([
      [false, ['del:task']],
      [true, ['ins:task']],
    ]);
  });

  describe('lists and tables', () => {
    const itemMarks = (list: N) => list.children?.map((item) => marks(item));

    it('marks only the added or removed items, and keeps the rest unmarked', () => {
      const before = ul(li('alpha'), li('bravo'));
      expect(itemMarks(markedOf(one(before, ul(li('alpha'), li('bravo'), li('charlie')))))).toEqual([[], [], ['ins:charlie']]);
      expect(itemMarks(markedOf(one(before, ul(li('alpha')))))).toEqual([[], ['del:bravo']]);
      expect(itemMarks(markedOf(one(before, ul(li('zulu'), li('alpha'), li('bravo')))))).toEqual([['ins:zulu'], [], []]);
      const reordered = markedOf(one(ul(li('one'), li('two'), li('three')), ul(li('three'), li('one'), li('two'))));
      expect(itemMarks(reordered)).toEqual([['ins:three'], [], [], ['del:three']]);
    });

    it('descends into nested lists and into items holding code, images or tables', () => {
      const nested = (...inner: N[]) => ul(li([p('parent'), ul(...inner)]));
      expect(marks(markedOf(one(nested(li('a')), nested(li('a'), li('b')))))).toEqual(['ins:b']);
      const rich = li([p('rich'), code('let x'), p(image('/i.png')), table(row('h'), row('v'))]);
      const block = one(ul(li('keep')), ul(li('keep'), rich));
      expect(marks(markedOf(block))).toEqual(['ins:rich', 'ins:let x', 'ins:', 'ins:h', 'ins:v']);
      expectFaithfulRender(block);
    });

    it('adds and removes table rows, keeps the header, and gives up when the columns change', () => {
      const head = row('name', 'value');
      const added = one(table(head, row('a', '1')), table(head, row('a', '1'), row('b', '2')));
      expect(marks(markedOf(added))).toEqual(['ins:b', 'ins:2']);
      expectFaithfulRender(added);
      const removed = one(table(head, row('a', '1'), row('b', '2')), table(head, row('b', '2')));
      expect(marks(markedOf(removed))).toEqual(['del:a', 'del:1']);
      expectFaithfulRender(removed);
      expect(one(table(row('a')), table(row('a', 'b')))).toMatchObject({ kind: 'changed', inline: false });
    });

    it('numbers every item of an ordered list once one is restored, and only then', () => {
      const restored = markedOf(one(ol(1, li('one'), li('two'), li('three')), ol(1, li('one'), li('three'))));
      expect(restored.children?.map((item) => item.data?.hProperties.value)).toEqual([1, 2, 2]);
      const appended = markedOf(one(ol(1, li('one')), ol(1, li('one'), li('two'))));
      expect(appended.children?.every((item) => item.data === undefined)).toBe(true);
    });

    it('turns highlighted code into a plain code node only inside marked', () => {
      const highlighted = generated('<pre class="shiki"><code>x</code></pre>', { crowiCode: { lang: 'js', value: 'x', tokens: [] } });
      const block = one(quote(p('keep')), quote(p('keep'), highlighted));
      expect(markedOf(block).children?.[1]).toMatchObject({ type: 'crowiChangeIns', children: [{ type: 'code', lang: 'js', value: 'x' }] });
      expect((block.node as N).children?.[1].type).toBe('html');
      expectFaithfulRender(block);
    });
  });

  it('merges token runs, and degrades an over-cap text to a whole deletion and insertion', () => {
    const merged = markedOf(one(p('長い名前は 60 文字で省略します。'), p('長い名前は 40 文字で省略します。')));
    expect(marks(merged)).toEqual(['del:60', 'ins:40']);
    const long = 'x '.repeat(CHANGE_VIEW_MAX_TEXT_TOKENS);
    expect(marks(markedOf(one(p(long), p(`${long}y`))))).toEqual([`del:${long}`, `ins:${long}y`]);
    const huge = `${'あ'.repeat(200_000)}`;
    expect(marks(markedOf(one(p(huge), p(`${huge}い`))))).toHaveLength(2);
  });

  it('marks Japanese by words, starts a mark at a sentence, and joins replacements a particle would split', () => {
    const changes = (before: string, after: string) => marks(markedOf(one(p(before), p(after))));
    expect(changes('コメント: すぐに送る', 'コメント: 10 分ごとにまとめる')).toEqual(['del:すぐに送る', 'ins:10 分ごとにまとめる']);
    expect(changes('長い名前は 60 文字で省略します。', '長い名前は 40 文字で省略します。末尾ではなく、途中を省きます。')).toEqual([
      'del:60',
      'ins:40',
      'ins:末尾ではなく、途中を省きます。',
    ]);
    expect(changes('最初に確認します。次に保存します。最後に送ります。', '確認します。最後に送ります。')).toEqual(['del:最初に', 'del:次に保存します。']);
    // A pure insertion or deletion next to a short word is not turned into a replacement.
    expect(changes('東京の駅', '東京の駅の出口')).toEqual(['ins:の出口']);
  });

  it('keeps the words of a space-separated language apart', () => {
    const changes = (before: string, after: string) => marks(markedOf(one(p(before), p(after))));
    expect(changes('the quick brown fox jumps', 'the quick red fox leaps')).toEqual(['del:brown', 'ins:red', 'del:jumps', 'ins:leaps']);
    expect(changes('one two', 'three four')).toEqual(['del:one', 'ins:three', 'del:two', 'ins:four']);
    expect(changes('We send it. Then we wait.', 'We send it. We check it. Then we wait.')).toEqual(['ins:We check it. ']);
  });

  it('spends little of the pair budget on finding where a mark starts in a long repetition', () => {
    const page = (extra: string) => root(...Array.from({ length: 9 }, (_, i) => p(`${i} ${'これはテストです。'.repeat(390)}${extra}`)));
    const outcome = diffRenderedAst(page(''), page('これはテストです。'), options({ maxPairs: 50_000 }));
    expect(outcome.kind === 'ok' && outcome.blocks.map((block) => marks(markedOf(block)))).toEqual(Array(9).fill(['ins:これはテストです。']));
  });

  it('gives back both texts from any marked text', () => {
    const words = ['の', '。', '送る', 'ます。', ' ', 'a', 'b ', '確認し', '、', '👨‍👩‍👧', '. ', 'の'];
    let seed = 7;
    const pick = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const sentence = () => Array.from({ length: 1 + pick(12) }, () => words[pick(words.length)]).join('');
    const read = (node: N, skip: string): string => (node.type === skip ? '' : (node.value ?? '') + (node.children ?? []).map((c) => read(c, skip)).join(''));
    let checked = 0;
    for (let i = 0; i < 400; i++) {
      const [shared, before, after] = [sentence(), sentence(), sentence()];
      const [block] = diff(root(p(`${shared}${before}${shared}`)), root(p(`${shared}${after}${shared}`)));
      if (block.kind !== 'changed') continue;
      checked++;
      expect(read(markedOf(block), 'crowiChangeIns')).toBe(`${shared}${before}${shared}`);
      expect(read(markedOf(block), 'crowiChangeDel')).toBe(`${shared}${after}${shared}`);
    }
    expect(checked).toBeGreaterThan(300);
  });

  it('does not tokenize a text past the length limit, even when it is one unbroken run', () => {
    const run = 'y'.repeat(CHANGE_VIEW_MAX_TEXT_LENGTH - 2);
    expect(marks(markedOf(one(p(`${run} a`), p(`${run} b`))))).toEqual(['del:a', 'ins:b']);
    expect(marks(markedOf(one(p(`${run}y a`), p(`${run}y b`))))).toEqual([`del:${run}y a`, `ins:${run}y b`]);
  });

  it('ignores what differs between renders of the same content, and never mutates its inputs', () => {
    const png = (chunks: Array<[string, string]>) => {
      const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const parts = chunks.map(([type, data]) => {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(data.length);
        return Buffer.concat([length, Buffer.from(type + data, 'latin1'), Buffer.alloc(4)]);
      });
      return Buffer.concat([signature, ...parts]).toString('base64');
    };
    const diagram = (kind: string, mediaType: string, base64: string) =>
      generated(`<img src="data:${mediaType};base64,${base64}">`, { crowiDiagram: { kind, alt: 'd', image: { mediaType, base64 } } });
    const mermaid = (id: number) => diagram('mermaid', 'image/svg+xml', Buffer.from(`<svg id="crowi-mermaid-${id}"/>`).toString('base64'));
    const plantuml = (time: string, pixels: string) =>
      diagram(
        'plantuml',
        'image/png',
        png([
          ['tEXt', time],
          ['IDAT', pixels],
        ]),
      );
    const sourced = (key: string, form: object, output: string) => generated(output, { [key]: form });

    const before = root(
      { ...h(2, 'Same', 'same'), position: { start: 1 } },
      n('list', [li('a', { spread: false })], { ordered: false, start: null, spread: false }),
      sourced('crowiCode', { lang: 'js', value: 'x' }, '<pre>1</pre>'),
      sourced('crowiMath', { tex: 'x', display: true }, '<div>1</div>'),
      sourced('crowiLinkCard', { url: 'https://a.example' }, '<figure>1</figure>'),
      mermaid(1),
      plantuml('2026-01-01', 'same-pixels'),
    );
    const after = root(
      h(2, 'Same', 'same-1'),
      n('list', [li('a', { spread: true })], { ordered: false, start: null, spread: true }),
      sourced('crowiCode', { lang: 'js', value: 'x' }, '<pre>2</pre>'),
      sourced('crowiMath', { tex: 'x', display: true }, '<div>2</div>'),
      sourced('crowiLinkCard', { url: 'https://a.example' }, '<figure>2</figure>'),
      mermaid(2),
      plantuml('2027-12-31', 'same-pixels'),
    );
    const frozen = JSON.stringify([before, after]);
    expect(diff(before, after).map((b) => b.kind)).toEqual(Array(7).fill('unchanged'));
    expect(diff(root(plantuml('t', 'one')), root(plantuml('t', 'two')))[0].kind).toBe('changed');
    diff(root(ol(1, li('a'), li('b'))), root(ol(1, li('b'), li('c'))));
    expect(JSON.stringify([before, after])).toBe(frozen);
  });

  describe('rendering through the web boundary', () => {
    it('keeps each fragment wrapper only under a synthetic root', () => {
      const cases: Array<[string, N, N]> = [
        ['p', p('old words here'), p('new words here')],
        ['h2', h(2, 'old title text'), h(2, 'new title text')],
        ['ul', ul(li('a')), ul(li('a'), li('b'))],
        ['table', table(row('h'), row('1')), table(row('h'), row('1'), row('2'))],
      ];
      for (const [tag, before, after] of cases) {
        const block = one(before, after);
        expectFaithfulRender(block);
        for (const fragment of [block.node, block.marked, block.previous]) {
          expect(tags(wrapped(fragment))).toContain(tag);
          expect(tags(sanitize(fragment))).not.toContain(tag);
        }
      }
    });

    it('leaves raw inline tags that were added, removed or changed to the current block', () => {
      const tagged = (open: string, close: string) => p('a ', html(open), 'b', html(close));
      const cases: Array<[N, N]> = [
        [p('a b'), tagged('<sup>', '</sup>')],
        [tagged('<s>', '</s>'), p('a b')],
        [tagged('<span style="color: red">', '</span>'), tagged('<span style="color: blue">', '</span>')],
      ];
      for (const [before, after] of cases) {
        const block = one(before, after);
        expect(block.marked).toBeUndefined();
        expect(wrapped(block.node)).toEqual(wrapped(after));
      }
    });

    it('resolves reference links from the definitions placed beside the fragment', () => {
      const reference = n('linkReference', [text('site')], { identifier: 'ref', label: 'ref', referenceType: 'full' });
      const definition = n('definition', undefined, { identifier: 'ref', label: 'ref', url: 'https://ref.example' });
      const added = diff(root(p('see ', reference, ' old'), definition), root(p('see ', reference, ' new'), definition));
      const marked = markedOf(added[0]);
      const anchor = elements(wrapped(marked, definition)).find((e) => e.tagName === 'a');
      expect(anchor?.node.properties?.href).toBe('https://ref.example');
      expect(hastText(wrapped(marked))).toContain('[site][ref]');

      const removed = diff(root(p('see ', reference, ' end'), definition), root(p('see  end')));
      expect(removed.map((b) => b.kind)).toEqual(['changed', 'deleted']);
      const rendered = elements(wrapped(markedOf(removed[0]), definition));
      expect(rendered.find((e) => e.tagName === 'a')?.parent).toBe('del');
    });
  });

  describe('block containers', () => {
    const marker = (value = '[!NOTE]') => text(value);
    const first = (node: N) => node.children?.[0].children ?? [];
    const note = (variant: string, ...head: N[]) => alert(variant, p(...head), p('tail'));

    it('keeps the alert marker bare and first', () => {
      const body = one(note('note', marker(), br(), text('old body')), note('note', marker(), br(), text('new body')));
      const grown = one(alert('note', p(marker()), p('tail')), note('note', marker(), br(), text('line')));
      const emptied = one(note('note', marker(), br(), text('line')), alert('note', p(marker()), p('tail')));
      const appended = one(alert('note', p(marker(), br(), 'x')), alert('note', p(marker(), br(), 'x'), p('added')));
      for (const block of [body, grown, emptied, appended]) {
        const children = first(markedOf(block));
        expect(children[0]).toEqual(marker());
        if (children.length > 1) expect(children[1].type).toBe('break');
        expectFaithfulRender(block);
      }
      expect(marks(markedOf(emptied))).toEqual(['del:line']);
      const spelled = one(note('note', marker('[!note]'), br(), text('b')), note('note', marker(), br(), text('b')));
      expect(spelled).toMatchObject({ kind: 'changed', inline: false });
      expect(spelled.marked).toBeUndefined();
      expect(first(spelled.node as N)[0]).toEqual(marker());
      expect(one(note('note', marker(), br(), text('b')), note('tip', marker('[!TIP]'), br(), text('b')))).toMatchObject({ inline: false });
    });

    it('keeps the marker bare when a whole alert is added', () => {
      const block = one(quote(p('keep')), quote(p('keep'), alert('note', p(marker(), br(), 'x'))));
      const added = markedOf(block).children?.[1] as N;
      expect(first(added)[0]).toEqual(marker());
      expect(marks(added)).toEqual(['ins:x']);
    });

    it('descends into figures, fails definitions and oversized regions, and restores tight items', () => {
      const figure = (url: string) => n('crowiFigure', [image(url)], { data: { hName: 'figure', hProperties: {} } });
      expect(marks(markedOf(one(figure('/a.png'), figure('/b.png'))))).toHaveLength(2);
      const definition = n('definition', undefined, { identifier: 'a', url: 'https://a.example' });
      const footnote = n('footnoteDefinition', [p('note')], { identifier: '1' });
      for (const extra of [definition, footnote]) {
        expect(one(quote(p('keep')), quote(p('keep'), extra))).toMatchObject({ kind: 'changed', inline: false });
        expect(one(quote(p('keep'), extra), quote(p('keep')))).toMatchObject({ kind: 'changed', inline: false });
      }
      const many = (prefix: string) => quote(...Array.from({ length: 51 }, (_, i) => p(`${prefix} ${i}`)));
      expect(one(many('left'), many('right'))).toMatchObject({ kind: 'changed', inline: false });
      const restored = markedOf(one(ul(li('a', { spread: true }), li('b', { spread: true })), ul(li('a'))));
      expect(restored.children?.[1].spread).toBe(false);
      const nested = markedOf(one(quote(quote(p('keep'))), quote(quote(p('keep'), p('more')))));
      expect(marks(nested)).toEqual(['ins:more']);
    });
  });

  it('counts nodes and measures the JSON size of blocks', () => {
    expect(countAstNodes(root(p('a'), generated('x', { crowiCode: { type: 'ignored' } })))).toBe(4);
    const blocks = diff(root(p('a')), root(p('é')));
    expect(blocksByteLength(blocks)).toBe(Buffer.byteLength(JSON.stringify(blocks), 'utf8'));
    expect(blocksByteLength(blocks, 1)).toBeGreaterThan(1);
  });
});

describe('audio and video embeds', () => {
  const link = (c: string, label = 'audio') => n('link', [text(label)], { url: `/api/attachments/${c.repeat(24)}`, title: null });

  it.each<[string, N, N, string[]]>([
    ['added to a paragraph', p('before'), p('before @', link('a')), ['ins: ', 'ins:@audio']],
    ['removed from a paragraph', p('before @', link('a')), p('before'), ['del: ', 'del:@audio']],
    ['pointed at another file', p('before @', link('a')), p('before @', link('b')), ['del:@audio', 'ins:@audio']],
    ['left alone beside an edit', p('old words @', link('a')), p('new words @', link('a')), ['del:old', 'ins:new']],
  ])('keeps the @ and the link together when one is %s', (_name, before, after, expected) => {
    const marked = markedOf(one(before, after));
    expect(marks(marked)).toEqual(expected);
    walk(marked, (node) => {
      expect(node.type).not.toBe('crowiMediaEmbed');
      const children = node.children ?? [];
      children.forEach((child, index) => {
        if (child.type === 'link') expect(children[index - 1]?.value?.endsWith('@')).toBe(true);
      });
    });
  });

  it('compares an @ before any other link as text', () => {
    const other = n('link', [text('site')], { url: 'https://example.com', title: null });
    expect(marks(markedOf(one(p('a @', other), p('b @', other))))).toEqual(['del:a', 'ins:b']);
    expect(marks(markedOf(one(p('mail'), p('mail @', other))))).toEqual(['ins: @', 'ins:site']);
  });
});
