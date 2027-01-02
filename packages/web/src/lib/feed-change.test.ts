// @vitest-environment node
import type { ChangeViewBlock } from '@crowi/api-contract';
import { describe, expect, it } from 'vitest';
import {
  buildChangeDisplay,
  buildChangeTree,
  CHANGE_FULL_MARK_MAX_DEPTH,
  type ChangeDisplayItem,
  collectDefinitions,
  currentWithInsertions,
  decideChangeContext,
  reduceOldFragment,
} from './feed-change';
import * as f from './test-utils/change-fragments';

interface Built {
  type: string;
  blockIndex: number;
  children: Array<{ data: { hProperties: unknown } }>;
}

const budget = () => ({ remaining: 20_000 });
const outline = (items: ChangeDisplayItem[]) => items.map((item) => (item.type === 'fold' ? `fold:${item.id}` : `block:${item.index}`));
const display = (blocks: ChangeViewBlock[], expanded: string[] = [], viewMode: 'changes_only' | 'full' = 'changes_only') =>
  buildChangeDisplay({ viewMode, blocks, expandedFolds: new Set(expanded) });
const tree = (blocks: ChangeViewBlock[], viewMode: 'changes_only' | 'full' = 'changes_only') =>
  buildChangeTree({ viewMode, blocks, expandedFolds: new Set() }).children as Built[];

describe('feed change model', () => {
  it('takes the base of a revision from the revision read before it', () => {
    expect(decideChangeContext('r1', 'r2')).toBe('r1');
    expect(decideChangeContext('r2', 'r2')).toBeNull();
    expect(decideChangeContext(null, 'r2')).toBeNull();
    // A `null` belongs to one revision: the next one decides again.
    expect(decideChangeContext('r2', 'r3')).toBe('r2');
  });

  it('keeps the changes and the nearest unchanged heading above each, and folds the rest', () => {
    const blocks = [
      f.unchanged(f.heading('Top')),
      f.unchanged(f.paragraph(f.text('a'))),
      f.unchanged(f.heading('Sub')),
      f.unchanged(f.paragraph(f.text('b'))),
      f.added(f.paragraph(f.text('new'))),
      f.unchanged(f.paragraph(f.text('c'))),
      f.unchanged(f.paragraph(f.text('d'))),
    ];
    expect(outline(display(blocks).items)).toEqual(['fold:0', 'block:2', 'fold:3', 'block:4', 'fold:5']);
    expect(display(blocks).changeCount).toBe(1);
    expect(outline(display(blocks, ['3']).items)).toEqual(['fold:0', 'block:2', 'block:3', 'block:4', 'fold:5']);
  });

  it('looks past a changed heading for an unchanged one, and not at all from an added heading', () => {
    const above = [f.unchanged(f.heading('Top')), f.unchanged(f.paragraph(f.text('a')))];
    const changedHeading = f.changed({ node: f.heading('New'), previous: f.heading('Old') });
    expect(outline(display([...above, changedHeading, f.added(f.paragraph(f.text('x')))]).items)).toEqual(['block:0', 'fold:1', 'block:2', 'block:3']);
    expect(outline(display([...above, changedHeading]).items)).toEqual(['block:0', 'fold:1', 'block:2']);
    expect(outline(display([...above, f.added(f.heading('Added'))]).items)).toEqual(['fold:0', 'block:2']);
  });

  it('joins a run of added or of removed blocks into one change, and nothing else', () => {
    const p = (value: string) => f.paragraph(f.text(value));
    const changed = f.changed({ node: p('n'), previous: p('o') });
    const blocks = [f.added(f.heading('New')), f.added(f.definition('d', '/x')), f.added(p('a')), f.deleted(p('x')), f.deleted(p('y')), changed, changed];
    const joined = (items: ChangeDisplayItem[]) => items.map((item) => (item.type === 'fold' ? `fold:${item.id}` : item.members.map((m) => m.index).join('+')));
    for (const viewMode of ['changes_only', 'full'] as const) {
      expect(joined(display(blocks, [], viewMode).items)).toEqual(['0+2', '3+4', '5', '6']);
      expect(display(blocks, [], viewMode).changeCount).toBe(4);
    }
    const split = [f.added(p('a')), f.unchanged(p('same')), f.added(p('b'))];
    expect(display(split).changeCount).toBe(2);
    expect(joined(display(split, ['1']).items)).toEqual(['0', '1', '2']);
  });

  it('puts every block of a joined change into one wrapper, each removed one with its own slot', () => {
    const p = (value: string) => f.paragraph(f.text(value));
    const [fresh, removed, ...olds] = tree([f.added(f.heading('New')), f.added(p('a')), f.deleted(p('x')), f.deleted(p('y'))]);
    expect(fresh.children).toEqual([f.heading('New'), p('a')]);
    expect(removed.children).toEqual([
      { type: 'crowiChangeSlot', blockIndex: 2 },
      { type: 'crowiChangeSlot', blockIndex: 3 },
    ]);
    expect(olds.map((node) => [node.type, node.blockIndex])).toEqual([
      ['crowiChangeOld', 2],
      ['crowiChangeOld', 3],
    ]);
  });

  it('draws the full view as the current blocks, with no item for definitions', () => {
    const blocks = [f.unchanged(f.definition('d', '/x')), f.added(f.footnoteDefinition('1', 'note')), f.deleted(f.paragraph(f.text('gone')))];
    expect(outline(display(blocks, [], 'full').items)).toEqual(['block:2']);
    expect(display(blocks).changeCount).toBe(1);
  });

  it('builds the changed-parts tree with old content parked at the end', () => {
    const [plain, both, removed, fresh, ...rest] = tree([
      f.changed({ node: f.paragraph(f.text('n')), previous: f.paragraph(f.text('o')), marked: f.paragraph(f.del(f.text('o')), f.ins(f.text('n'))) }),
      f.changed({ node: f.heading('New'), previous: f.heading('Old', 'old') }),
      f.deleted(f.paragraph(f.text('gone'))),
      f.added(f.paragraph(f.text('add'))),
    ]);
    expect(plain.children).toEqual([f.paragraph(f.del(f.text('o')), f.ins(f.text('n')))]);
    expect(both.children).toEqual([
      { type: 'crowiChangePart', side: 'old', blockIndex: 1, children: [{ type: 'crowiChangeSlot', blockIndex: 1 }] },
      { type: 'crowiChangePart', side: 'new', blockIndex: 1, children: [f.heading('New')] },
    ]);
    expect(removed).toMatchObject({ type: 'crowiChangeBlock', kind: 'deleted', children: [{ type: 'crowiChangeSlot', blockIndex: 2 }] });
    expect(fresh.children).toEqual([f.paragraph(f.text('add'))]);
    expect(rest.map((node) => [node.type, node.blockIndex])).toEqual([
      ['crowiChangeOld', 1],
      ['crowiChangeOld', 2],
    ]);
    expect(rest[0].children[0].data.hProperties).toEqual({});
    expect(JSON.stringify(rest)).not.toContain('crowiChangeDel');
  });

  it('builds the full tree without removed content', () => {
    const marked = f.paragraph(f.text('a '), f.del(f.text('old')), f.ins(f.text('new')));
    const [changed, removed] = tree(
      [f.changed({ node: f.paragraph(f.text('a new')), previous: f.paragraph(f.text('a old')), marked }), f.deleted(f.paragraph(f.text('gone')))],
      'full',
    );
    expect(changed.children).toEqual([f.paragraph(f.text('a '), f.ins(f.text('new')))]);
    expect(removed.children).toEqual([]);
  });

  it('returns the current content with its insertions only where it matches the current one', () => {
    const appended = currentWithInsertions(f.paragraph(f.text('a'), f.ins(f.text(' b'))), f.paragraph(f.text('a b')), budget());
    expect(appended).toEqual(f.paragraph(f.text('a'), f.ins(f.text(' b'))));
    const cell = f.table(f.row(f.cell(f.del(f.text('1')), f.ins(f.text('2')))));
    expect(currentWithInsertions(cell, f.table(f.row(f.cell(f.text('2')))), budget())).not.toBeNull();
    const item = (value: string) => f.listItem(f.paragraph(f.text(value)));
    const nested = f.list(
      f.listItem(f.paragraph(f.text('a')), f.list(f.listItem(f.paragraph(f.ins(f.text('b')))))),
      f.listItem(f.paragraph(f.ins(f.text('c')))),
    );
    const current = f.list(f.listItem(f.paragraph(f.text('a')), f.list(item('b'))), item('c'));
    expect(currentWithInsertions(nested, current, budget())).toEqual(nested);
    // A removed item, a toggled checkbox and added colored code cannot be matched.
    expect(currentWithInsertions(f.list(f.listItem(f.paragraph(f.del(f.text('x')))), item('b')), f.list(item('b')), budget())).toBeNull();
    const checked = f.list({ ...item('a'), checked: true });
    expect(currentWithInsertions(f.list({ ...item('a'), checked: false }), checked, budget())).toBeNull();
    expect(currentWithInsertions(f.code('x'), f.generated('<pre>x</pre>'), budget())).toBeNull();
  });

  it('refuses a mark that would change how a paragraph is drawn', () => {
    const link = f.link('/api/attachments/x#artifact', f.text('a'));
    expect(currentWithInsertions(f.paragraph(f.ins(link)), f.paragraph(link), budget())).toBeNull();
    const image = { type: 'image', url: '/i.png', data: { hProperties: { 'data-crowi-image-align': 'center' } } };
    expect(currentWithInsertions(f.paragraph(f.ins(image)), f.paragraph(image), budget())).toBeNull();
    expect(currentWithInsertions(f.paragraph(f.text('see '), f.ins(link)), f.paragraph(f.text('see '), link), budget())).not.toBeNull();
  });

  it('gives up over the shared budget and the depth limit, and leaves its input alone', () => {
    const marked = f.paragraph(f.text('a'), f.del(f.text('z')), f.ins(f.text('b')));
    const node = f.paragraph(f.text('ab'));
    const copy = structuredClone(marked);
    expect(currentWithInsertions(marked, node, { remaining: 3 })).toBeNull();
    let deep: unknown = f.text('x');
    for (let i = 0; i <= CHANGE_FULL_MARK_MAX_DEPTH; i++) deep = { type: 'blockquote', children: [deep] };
    expect(currentWithInsertions(deep, deep, budget())).toBeNull();
    expect(currentWithInsertions(marked, node, budget())).not.toBeNull();
    expect(marked).toEqual(copy);
  });

  it('strips anchors from old content and swaps generated diagrams for a placeholder', () => {
    const old = {
      type: 'blockquote',
      children: [f.heading('H', 'h'), f.diagram(), { type: 'paragraph', data: { hProperties: { name: 'n', className: 'k' } }, children: [] }],
    };
    const copy = structuredClone(old);
    expect(reduceOldFragment(old, 4)).toEqual({
      type: 'blockquote',
      children: [
        { ...f.heading('H'), data: { hProperties: {} } },
        { type: 'crowiChangePlaceholder', kind: 'diagram', blockIndex: 4 },
        { type: 'paragraph', data: { hProperties: { className: 'k' } }, children: [] },
      ],
    });
    expect(old).toEqual(copy);
  });

  it('reduces removed content inside marked, including the anchor of a wholly removed item', () => {
    const restored = {
      type: 'listItem',
      data: { hProperties: { id: 'gone' } },
      children: [{ type: 'heading', depth: 2, data: { hProperties: { id: 'h' } }, children: [f.del(f.text('H'))] }, f.del(f.diagram())],
    };
    const [block] = tree([f.changed({ node: f.list(), previous: f.list(), marked: f.list(restored) })]);
    const json = JSON.stringify(block);
    expect(json).not.toContain('"id"');
    expect(json).toContain('crowiChangePlaceholder');
  });

  it('collects the definitions of each side, folded blocks and containers included', () => {
    const current = f.definition('a', '/now');
    const inside = f.definition('b', '/inside');
    const before = f.definition('a', '/before');
    const note = f.footnoteDefinition('1', 'note');
    const collected = collectDefinitions([
      f.unchanged({ type: 'blockquote', children: [inside] }),
      f.changed({ node: current, previous: before }),
      f.added(note),
    ]);
    expect(collected.current).toEqual({ definitions: [inside, current], footnoteDefinitions: [note] });
    expect(collected.old).toEqual({ definitions: [before], footnoteDefinitions: [] });
    const appended = tree([f.changed({ node: current, previous: before }), f.added(note)]);
    expect(appended.slice(-3)).toEqual([current, before, note]);
  });
});
