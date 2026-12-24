import * as Y from 'yjs';
import { describeLiveChange } from '../live-change-runs';
import { mergeThreeWay } from '../live-merge';

/** Where a live write changed the text, checked by resolving the positions it sends against the document. */

async function applyChange(before: string, after: string, ours = before) {
  const doc = new Y.Doc();
  const text = doc.getText('content');
  text.insert(0, ours);
  const merge = await mergeThreeWay({ base: before, ours, theirs: after });
  if (merge.kind !== 'clean') throw new Error(`expected a clean merge, got ${merge.kind}`);
  doc.transact(() => {
    for (let i = merge.ops.length - 1; i >= 0; i -= 1) {
      const op = merge.ops[i];
      if (op.deleteLength > 0) text.delete(op.index, op.deleteLength);
      if (op.insert !== '') text.insert(op.index, op.insert);
    }
  });
  const runs = describeLiveChange(text, merge.ops);
  const at = (json: unknown): number => {
    const position = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(json), doc);
    if (!position) throw new Error('unresolved position');
    return position.index;
  };
  /** The text each span covers; a deletion shows as `|` followed by the character on its right. */
  const marked = () =>
    runs.spans.map(({ start, end }) => {
      const from = at(start);
      const to = at(end);
      return from === to ? `|${text.toString().slice(from, from + 1)}` : text.toString().slice(from, to);
    });
  return { text, runs, at, marked };
}

describe('describeLiveChange', () => {
  test.each<[string, string, string, string[], number]>([
    ['an addition', 'alpha\n\ngamma\n', 'alpha\n\nbeta\n\ngamma\n', ['beta\n'], 1],
    ['a replacement', 'alpha\nbeta\n', 'alpha\nBETA\n', ['BETA'], 1],
    ['a deletion at the start', 'drop\nalpha\n', 'alpha\n', ['|a'], 1],
    ['a deletion at the end', 'alpha\ndrop', 'alpha\n', ['|'], 1],
    ['an addition to a body without a final newline', 'alpha\nbeta', 'alpha\nbeta\ngamma', ['gamma'], 1],
    ['two changes on one line', 'one two three four\n', 'ONE two three FOUR\n', ['ONE', 'FOUR'], 1],
    ['changes on adjacent lines', 'a1\nb1\nc1\n', 'A1\nB1\nc1\n', ['A', 'B'], 1],
    ['changes on lines apart', 'a1\nb1\nc1\n', 'A1\nb1\nC1\n', ['A', 'C'], 2],
    ['text with emoji', '😀 alpha 🎉\nbeta\n', '😀 ALPHA 🎉\nbeta\n', ['ALPHA'], 1],
  ])('%s marks only the changed characters', async (_name, before, after, expected, total) => {
    const { text, runs, marked } = await applyChange(before, after);
    expect(text.toString()).toBe(after);
    expect(marked()).toEqual(expected);
    expect(runs.total).toBe(total);
  });

  test('a newline alone is a point, as a deletion is', async () => {
    const { runs, at } = await applyChange('alpha\nbeta\n', 'alpha\n\nbeta\n');
    expect(runs.spans).toHaveLength(1);
    expect(at(runs.spans[0].start)).toBe(at(runs.spans[0].end));
    expect(runs.total).toBe(1);
  });

  test('past 50 spans the count and the name tag still cover the whole change', async () => {
    const words = Array.from({ length: 51 }, (_, i) => `w${i}`);
    const { text, runs, at } = await applyChange(`${words.join('\n\n')}\n`, `${words.map((w) => w.toUpperCase()).join('\n\n')}\n`);
    expect(runs.spans).toHaveLength(50);
    expect(runs.total).toBe(51);
    expect(at(runs.last)).toBe(text.toString().lastIndexOf('W') + 1);
  });

  test('the spans keep pointing at the same characters after typing before, at and after them', async () => {
    const { text, marked } = await applyChange('alpha\nbeta\ngamma\n', 'alpha\nBETA\ngamma\n');
    text.insert(0, 'typed first\n');
    const at = text.toString().indexOf('BETA');
    text.insert(at, '>');
    text.insert(at + 1 + 'BETA'.length, '<');
    text.insert(text.length, 'last\n');
    expect(marked()).toEqual(['BETA']);
  });

  test('a write on top of unsaved typing marks only what it changed', async () => {
    const { marked } = await applyChange('alpha\n\nbeta\n', 'ALPHA\n\nbeta\n', 'alpha\n\nbeta typed\n');
    expect(marked()).toEqual(['ALPHA']);
  });
});
