import {
  CHANGE_VIEW_DEL_NODE_TYPE,
  CHANGE_VIEW_INS_NODE_TYPE,
  changeSummaryLines,
  type ChangeViewBlock,
  emptyChangeSummary,
  FEED_READER_OUTPUT_LIMITS,
  formatChangeSummary,
} from '@crowi/api-contract';

const text = (value: string) => ({ type: 'text', value });
const paragraph = (...children: unknown[]) => ({ type: 'paragraph', children });
const p = (value: string) => paragraph(text(value));
const heading = (value: string) => ({ type: 'heading', depth: 2, children: [text(value)] });
const definition = () => ({ type: 'definition', identifier: 'd', url: '/x' });
const ins = (value: string) => ({ type: CHANGE_VIEW_INS_NODE_TYPE, children: [text(value)] });
const del = (value: string) => ({ type: CHANGE_VIEW_DEL_NODE_TYPE, children: [text(value)] });
const generated = (data: Record<string, unknown>) => ({ type: 'html', value: '<pre>drawn</pre>', data: { g: 1, ...data } });

const unchanged = (node: unknown): ChangeViewBlock => ({ kind: 'unchanged', node, inline: false });
const added = (node: unknown): ChangeViewBlock => ({ kind: 'added', node, inline: false });
const deleted = (previous: unknown): ChangeViewBlock => ({ kind: 'deleted', previous, inline: false });
const changed = (previous: unknown, node: unknown, marked?: unknown): ChangeViewBlock => ({
  kind: 'changed',
  previous,
  node,
  marked,
  inline: marked !== undefined,
});

const summarize = (...blocks: ChangeViewBlock[]) => formatChangeSummary({ mode: 'changes', reason: null, blocks });
const texts = (...blocks: ChangeViewBlock[]) => summarize(...blocks).entries.map((entry) => entry.text);
const graphemes = (value: string) => Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(value)).length;

describe('formatChangeSummary', () => {
  it('lists each change with the heading above it, taking a deleted block from its old side', () => {
    const summary = summarize(
      added(p('before any heading')),
      unchanged(heading('Plan')),
      deleted(p('dropped')),
      changed(heading('Old'), heading('New')),
      added({
        type: 'list',
        children: [
          { type: 'listItem', children: [p('one')] },
          { type: 'listItem', children: [p('two')] },
        ],
      }),
      deleted(heading('Gone')),
      added(paragraph({ type: 'image', url: '/a.png', alt: 'a chart' })),
      deleted(paragraph({ type: 'image', url: '/b.png' })),
    );

    expect(summary).toMatchObject({ mode: 'changes', reason: null, changeCount: 7, omitted: 0 });
    expect(summary.entries).toEqual([
      { kind: 'added', heading: null, text: 'before any heading' },
      { kind: 'deleted', heading: 'Plan', text: 'dropped' },
      { kind: 'changed', heading: 'Plan', text: 'was "Old" now "New"' },
      { kind: 'added', heading: 'New', text: 'one two' },
      { kind: 'deleted', heading: 'New', text: 'Gone' },
      { kind: 'added', heading: 'New', text: 'a chart' },
      { kind: 'deleted', heading: 'New', text: '(no text)' },
    ]);
  });

  it('counts as the web screen does: definitions left out, runs of added or deleted blocks joined', () => {
    const summary = summarize(
      added(heading('New')),
      added(definition()),
      added(p('a')),
      deleted(p('x')),
      deleted(p('y')),
      changed(p('o'), p('n')),
      changed(p('o'), p('n')),
    );

    expect(summary.changeCount).toBe(4);
    expect(summary.entries.map((entry) => [entry.kind, entry.text])).toEqual([
      ['added', 'New a'],
      ['deleted', 'x y'],
      ['changed', 'was "o" now "n"'],
      ['changed', 'was "o" now "n"'],
    ]);
  });

  it('reports no visible change when only definitions differ', () => {
    expect(summarize(unchanged(p('same')), added(definition()), deleted({ type: 'footnoteDefinition', children: [p('note')] }))).toEqual({
      mode: 'full',
      reason: 'no_visible_change',
      changeCount: 0,
      entries: [],
      omitted: 0,
    });
  });

  it('quotes the marks of a changed block, so that text added at the end of a long list shows', () => {
    const item = (...children: unknown[]) => ({ type: 'listItem', children: [paragraph(...children)] });
    const long = 'x'.repeat(500);
    const marked = { type: 'list', children: [item(text(long)), item(del('gone')), item(ins('the new item')), item(ins(''))] };

    expect(texts(changed(p('a'), p('b'), marked))).toEqual(['- "gone" + "the new item"']);
    const [both] = texts(changed(p('a'), p('b'), paragraph(del(long), ins('tail'))));
    expect(both.endsWith('…" + "tail"')).toBe(true);
    expect(texts(changed(p('a'), p('b'), paragraph(del(`${long} old`), ins(`${long} new`))))).toEqual([`- "${'x'.repeat(19)} old" + "${'x'.repeat(19)} new"`]);
  });

  it('quotes both sides from shortly before the first difference when there is no usable mark', () => {
    const lead = 'a'.repeat(300);

    expect(texts(changed(p(`${lead} old end`), p(`${lead} new end`), paragraph(ins(''))))).toEqual([
      `was "${'a'.repeat(19)} old end" now "${'a'.repeat(19)} new end"`,
    ]);
    expect(
      texts(
        changed(paragraph({ type: 'link', url: '/a', children: [text('same')] }), paragraph({ type: 'link', url: '/b', children: [text('same')] })),
        changed({ type: 'html', value: '<b>old</b>' }, { type: 'html', value: '<i>new</i>' }),
      ),
    ).toEqual(['formatting, link target or non-text content changed', 'formatting, link target or non-text content changed']);
  });

  it('reads the source of generated code, math and link cards, and nothing from other HTML', () => {
    expect(
      texts(
        changed(generated({ crowiCode: { value: 'const a = 1;' } }), generated({ crowiCode: { value: 'const a = 2;' } })),
        added(paragraph(text('area '), generated({ crowiMath: { tex: 'x^2', display: false } }), text('.'))),
        added(generated({ crowiLinkCard: { url: 'https://example.com/a' } })),
        added({ type: 'html', value: '<script>author</script>', data: { crowiCode: { value: 'forged' } } }),
        added(generated({ crowiDiagram: { kind: 'mermaid' } })),
      ),
    ).toEqual(['was "const a = 1;" now "const a = 2;"', 'area x^2. https://example.com/a']);
  });

  it('stops listing after the entry limit and cuts a long text between graphemes', () => {
    const family = '👨‍👩‍👧';
    const many = Array.from({ length: FEED_READER_OUTPUT_LIMITS.maxChangeEntries + 3 }, (_, i) => changed(p(`${i}`), p(`${i}!`)));
    const summary = summarize(...many);
    expect(summary.entries).toHaveLength(FEED_READER_OUTPUT_LIMITS.maxChangeEntries);
    expect(summary).toMatchObject({ changeCount: many.length, omitted: 3 });

    const [cut] = texts(added(p(family.repeat(300))));
    expect(cut).toBe(`${family.repeat(FEED_READER_OUTPUT_LIMITS.maxChangeEntryChars - 1)}…`);
    expect(graphemes(cut)).toBe(FEED_READER_OUTPUT_LIMITS.maxChangeEntryChars);
  });

  it('does not throw on trees it cannot read', () => {
    let deep: unknown = text('bottom');
    for (let i = 0; i < 100_000; i++) deep = paragraph(deep);
    const blocks = [null, 7, { kind: 'other' }, { kind: 'added', node: deep }, { kind: 'changed', node: 'x', marked: [] }, { kind: 'deleted' }];

    expect(summarize(...(blocks as ChangeViewBlock[])).changeCount).toBe(3);
    expect(formatChangeSummary({ mode: 'changes', reason: null, blocks: undefined as never }).reason).toBe('no_visible_change');
  });

  it('puts a full view and a failed request into one line each', () => {
    const tooLarge = formatChangeSummary({ mode: 'full', reason: 'too_large', blocks: [] });

    expect(changeSummaryLines(tooLarge)).toEqual(['changes unavailable (too_large)']);
    expect(changeSummaryLines(formatChangeSummary({ mode: 'full', reason: 'no_change', blocks: [] }))).toEqual(['no change since the last read']);
    expect(changeSummaryLines(emptyChangeSummary('request_failed'))).toEqual(['changes unavailable (request_failed)']);
    expect(changeSummaryLines(summarize(added(p('top')), unchanged(heading('H')), added(p('under'))))).toEqual([
      '2 change(s):',
      '- added: top',
      '- added under "H": under',
    ]);
    expect(changeSummaryLines({ ...summarize(added(p('a'))), changeCount: 3, omitted: 2 }).at(-1)).toBe('- and 2 more change(s)');
  });
});
