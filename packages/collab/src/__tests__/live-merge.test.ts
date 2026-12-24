import {
  dropsAbsorbedInput,
  LIVE_WRITE_MAX_CHAR_DIFF_SPAN,
  LIVE_WRITE_MAX_CHARS,
  LIVE_WRITE_MAX_SYNC_DIFF_CHARS,
  type LiveTextOp,
  mergeThreeWay,
  mergeWithOurs,
  prepareTheirs,
} from '../live-merge';
import { normalizeBodyNewlines } from '../yjs-doc';

/** Apply the ops the way the document does: from the last to the first, delete then insert. */
const applyOps = (text: string, ops: readonly LiveTextOp[]): string =>
  [...ops].reverse().reduce((acc, op) => acc.slice(0, op.index) + op.insert + acc.slice(op.index + op.deleteLength), text);

async function expectClean(base: string, ours: string, theirs: string, merged: string) {
  const result = await mergeThreeWay({ base, ours, theirs });
  expect(result).toMatchObject({ kind: 'clean', merged });
  if (result.kind !== 'clean') throw new Error('unreachable');
  expect(applyOps(ours, result.ops)).toBe(merged);
  return result.ops;
}

const expectConflict = async (base: string, ours: string, theirs: string) => expect(await mergeThreeWay({ base, ours, theirs })).toEqual({ kind: 'conflict' });

const BASE = 'one\n\ntwo\n\nthree\n\nfour\n';

describe('AC-1: non-overlapping changes merge', () => {
  test.each([
    ['replacement', BASE.replace('one', 'ONE'), BASE.replace('four', 'FOUR'), 'ONE\n\ntwo\n\nthree\n\nFOUR\n'],
    ['pure insertion', BASE.replace('one\n', 'one\nadded\n'), BASE.replace('four', 'FOUR'), 'one\nadded\n\ntwo\n\nthree\n\nFOUR\n'],
    ['pure deletion', BASE.replace('two\n', ''), BASE.replace('four', 'FOUR'), 'one\n\n\nthree\n\nFOUR\n'],
    [
      'several hunks on both sides',
      'ONE\n\ntwo\n\nTHREE\n\nfour\n',
      'one\n\ntwo changed\n\nthree\n\nfour\nfive\n',
      'ONE\n\ntwo changed\n\nTHREE\n\nfour\nfive\n',
    ],
  ])('%s', async (_name, theirs, ours, merged) => {
    await expectClean(BASE, ours, theirs, merged);
  });

  test('CJK and surrogate pairs keep their UTF-16 positions', async () => {
    const base = '見出し 🎉\n\n本文の段落です。😀😀\n\n末尾 👨‍👩‍👧\n';
    const ours = base.replace('見出し 🎉', '見出し 🎉🎊 追記');
    const theirs = base.replace('末尾 👨‍👩‍👧', '末尾 👨‍👩‍👧 👍 おわり').replace('😀😀', '😀😃');
    await expectClean(base, ours, theirs, '見出し 🎉🎊 追記\n\n本文の段落です。😀😃\n\n末尾 👨‍👩‍👧 👍 おわり\n');
  });

  test('only the changed characters are edited, so typing elsewhere on an untouched part is never rewritten', async () => {
    const ops = await expectClean(BASE, BASE, BASE.replace('three', 'thre3'), BASE.replace('three', 'thre3'));
    expect(ops).toEqual([{ index: BASE.indexOf('three') + 4, deleteLength: 1, insert: '3' }]);
  });

  test('seeded random disjoint edits match applying both edit lists to the base', async () => {
    let seed = 20261211;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    for (let round = 0; round < 60; round += 1) {
      const lines = Array.from({ length: 30 }, (_, i) => `line ${i} of round ${round}`);
      const sides = [new Map<number, string[]>(), new Map<number, string[]>()];
      // Every edited line is at least one untouched line away from the next.
      for (let i = random(3); i < lines.length; i += 2 + random(5)) {
        const kind = random(3);
        const replacement = kind === 0 ? [] : kind === 1 ? [`changed ${i} 🙂`] : [`inserted before ${i}`, lines[i]];
        sides[random(2)].set(i, replacement);
      }
      const apply = (...edits: Map<number, string[]>[]) =>
        lines.flatMap((line, i) => edits.map((edit) => edit.get(i)).find((value) => value !== undefined) ?? [line]).join('\n') + '\n';
      await expectClean(apply(), apply(sides[0]), apply(sides[1]), apply(sides[0], sides[1]));
    }
  });
});

describe('AC-2: overlap is a conflict', () => {
  test.each([
    ['the same line changed differently', BASE.replace('two', 'ours'), BASE.replace('two', 'theirs')],
    ['adjacent lines', BASE.replace('one\n', 'ONE\n'), BASE.replace('one\n\n', 'one\nnew blank\n')],
    ['two insertions at the same place', BASE.replace('two\n', 'two\nours\n'), BASE.replace('two\n', 'two\ntheirs\n')],
    ['a deletion over an edit', BASE.replace('two\n', 'two typed\n'), BASE.replace('two\n', '')],
  ])('%s', async (_name, ours, theirs) => {
    await expectConflict(BASE, ours, theirs);
  });

  test('a change the live text already holds produces no op and no conflict', async () => {
    const changed = BASE.replace('two', 'TWO');
    expect(await mergeThreeWay({ base: BASE, ours: changed, theirs: changed })).toEqual({ kind: 'clean', merged: changed, ops: [] });
    const ours = changed.replace('four', 'FOUR typed');
    expect(await mergeThreeWay({ base: BASE, ours, theirs: changed })).toEqual({ kind: 'clean', merged: ours, ops: [] });
  });

  test('an already applied insertion inside a run of equal lines is recognised wherever the diff put it', async () => {
    expect(await mergeThreeWay({ base: 'T0\nx\n', ours: 'T0\nx\nx\n', theirs: 'T0\nx\nx\n' })).toMatchObject({ kind: 'clean', ops: [] });
    expect(await mergeThreeWay({ base: 'a\nx\nx\nb\n', ours: 'a\nx\nb\n', theirs: 'a\nx\nb\n' })).toMatchObject({ kind: 'clean', ops: [] });
  });

  test('an applied change next to another insertion is never inserted twice', async () => {
    await expectConflict('T0\nx\n', 'T0\nTT\nx\nx\n', 'T0\nx\nx\n');
  });

  test('typing further down a run of equal lines than the diff placed the change does not let it apply twice', async () => {
    await expectConflict('title\n\n- a\n- a\n', 'TITLE\n\n- a\n- a\ntyped\n- a\n', 'TITLE\n\n- a\n- a\n- a\n');
  });

  test('a change the live text already holds is never applied again, whatever was typed around it (seeded)', async () => {
    let seed = 20261211;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    // Few distinct lines, so most texts have runs where a diff may place the same edit in several ways.
    const line = () => ['a\n', 'b\n', '\n', 'x\n'][random(4)];
    const appliedAgain: unknown[] = [];
    for (let round = 0; round < 3000; round += 1) {
      const base = Array.from({ length: random(7) }, line);
      const theirs = [...base];
      for (let edit = 1 + random(3); edit > 0; edit -= 1) {
        const at = random(theirs.length + 1);
        theirs.splice(at, random(2), ...Array.from({ length: random(3) }, line));
      }
      const ours = [...theirs];
      for (let typed = random(3); typed >= 0; typed -= 1) ours.splice(random(ours.length + 1), 0, `typed ${typed}\n`);
      const input = { base: base.join(''), theirs: theirs.join(''), ours: ours.join('') };
      const result = await mergeThreeWay(input);
      if (result.kind === 'clean' && result.ops.length > 0) appliedAgain.push(input);
    }
    expect(appliedAgain).toEqual([]);
  });

  test('appending after a last line without a newline conflicts with typing on that line', async () => {
    await expectConflict('a\nlast', 'a\nlast typed', 'a\nlast\nappended');
  });

  test('a merge that would leave nothing is a conflict', async () => {
    await expectConflict('a\n\nb\n', 'a\n\nb\n', '');
  });
});

describe('blank lines at the end of the live text', () => {
  const typed = BASE.replace('two', 'two typed');

  test.each([
    ['removed, then the last line is edited', typed.replace(/\n$/, ''), BASE.replace('four', 'FOUR'), 'one\n\ntwo typed\n\nthree\n\nFOUR'],
    ['added, then the last line is edited', `${typed}\n\n`, BASE.replace('four', 'FOUR'), 'one\n\ntwo typed\n\nthree\n\nFOUR\n\n\n'],
    ['removed, then lines are appended', typed.replace(/\n$/, ''), `${BASE}\nfive\n`, 'one\n\ntwo typed\n\nthree\n\nfour\n\nfive\n'],
    ['added, then lines are appended', `${typed}\n`, `${BASE}\nfive\n`, 'one\n\ntwo typed\n\nthree\n\nfour\n\nfive\n\n'],
    ['removed, then the last line is deleted', typed.replace(/\n$/, ''), BASE.replace('\nfour\n', ''), 'one\n\ntwo typed\n\nthree\n'],
  ])('%s', async (_name, ours, theirs, merged) => {
    await expectClean(BASE, ours, theirs, merged);
  });

  test('typing on the last line still conflicts with an edit of it', async () => {
    await expectConflict(BASE, BASE.replace('four\n', 'four typed'), BASE.replace('four', 'FOUR'));
    await expectConflict(BASE, `${BASE}typed`, BASE.replace('four', 'FOUR'));
  });

  test('a change already applied is not applied again after the blank lines changed', async () => {
    const theirs = `${BASE}\nfive\n`;
    for (const ours of [theirs.replace(/\n$/, ''), `${theirs}\n\n`]) {
      expect(await mergeThreeWay({ base: BASE, ours, theirs })).toEqual({ kind: 'clean', merged: ours, ops: [] });
    }
  });
});

describe('AC-3: newlines and limits', () => {
  test('a CRLF revision does not conflict with the LF text it was seeded as', async () => {
    const stored = 'one\r\ntwo\r\n\r\nthree\r\n';
    const ours = 'one typed\ntwo\n\nthree\n';
    await expectClean(normalizeBodyNewlines(stored), ours, normalizeBodyNewlines(stored.replace('three', 'THREE')), 'one typed\ntwo\n\nTHREE\n');
  });

  test('an input past the length limit is too complex', async () => {
    const long = 'a'.repeat(LIVE_WRITE_MAX_CHARS + 1);
    expect(await mergeThreeWay({ base: long, ours: long, theirs: 'b' })).toEqual({ kind: 'too-complex' });
    expect(await mergeThreeWay({ base: 'a', ours: 'a', theirs: long })).toEqual({ kind: 'too-complex' });
    expect(await mergeThreeWay({ base: 'a', ours: long, theirs: 'b' })).toEqual({ kind: 'too-complex' });
  });

  test('more line edits than diffLines is allowed is too complex', async () => {
    const lines = (tag: string) => Array.from({ length: 1500 }, (_, i) => `${tag}${i}`).join('\n');
    expect(await prepareTheirs({ base: lines('a'), theirs: lines('b') })).toEqual({ kind: 'too-complex' });
  });

  test('a hunk too long for a character diff is replaced whole', async () => {
    const line = `${'a'.repeat(LIVE_WRITE_MAX_CHAR_DIFF_SPAN + 1)}\n`;
    const base = `head\n\n${line}`;
    const changed = `head\n\nb${line.slice(1)}`;
    const ops = await expectClean(base, base, changed, changed);
    expect(ops).toEqual([{ index: 6, deleteLength: line.length, insert: `b${line.slice(1)}` }]);
  });

  test('hunks past the total character budget are replaced whole, and each hunk yields once', async () => {
    const block = (i: number, mark: string) => `${'a'.repeat(1900)}${mark}${i}\n`;
    const body = (mark: string) => Array.from({ length: 11 }, (_, i) => `${block(i, mark)}keep ${i}\n`).join('');
    const yieldEach = jest.fn(async () => undefined);

    const prepared = await prepareTheirs({ base: body('x'), theirs: body('y') }, yieldEach);

    if (prepared.kind !== 'prepared') throw new Error('expected a prepared change');
    expect(yieldEach).toHaveBeenCalledTimes(11);
    expect(prepared.hunks[0].ops).toEqual([{ index: 1900, deleteLength: 1, insert: 'y' }]);
    expect(prepared.hunks[10].ops).toEqual([{ index: 0, deleteLength: block(10, 'x').length, insert: block(10, 'y') }]);
    expect(mergeWithOurs(prepared, body('x'))).toMatchObject({ kind: 'clean', merged: body('y') });
  });

  test('unsaved typing spread wider than the synchronous diff may cover is too complex without being diffed', async () => {
    const filler = 'a\n'.repeat(LIVE_WRITE_MAX_SYNC_DIFF_CHARS / 2);
    const base = `start\n${filler}end\n`;
    const prepared = await prepareTheirs({ base, theirs: base.replace('start', 'START') });
    if (prepared.kind !== 'prepared') throw new Error('expected a prepared change');
    expect(mergeWithOurs(prepared, `start typed\n${filler}end typed\n`)).toEqual({ kind: 'too-complex' });
  });
});

describe('dropsAbsorbedInput', () => {
  const sent = 'alpha\n\nbravo\n\ncharlie\n';
  const body = 'alpha\n\nbravo\nhuman typed this note\n\ncharlie\n';
  const drops = (theirs: string, from = sent, saved = body) => dropsAbsorbedInput({ liveWriteBase: from, body: saved, theirs });

  test('a rewrite around the block that keeps none of it drops it', () => {
    expect(drops(sent.replace('bravo', 'BRAVO'))).toBe(true);
    expect(drops(sent.replace('bravo', 'second line, rewritten'))).toBe(true);
    expect(drops(sent)).toBe(true);
  });

  test('editing the block, or leaving it alone, does not drop it', () => {
    expect(drops(body.replace('typed this note', 'typed this short note'))).toBe(false);
    expect(drops(body.replace('human', 'humane'))).toBe(false);
    expect(drops(body.replace('charlie', 'CHARLIE'))).toBe(false);
  });

  test.each([
    [
      'paragraphs',
      '# T\n\nintro\n\n## Next\n',
      '# T\n\nintro\nhuman typed sentence.\n\nAnother human paragraph.\n\n## Next\n',
      '# T\n\nintro, revised\n\n## Next steps\n',
    ],
    ['neighbouring lines', 'alpha\nbravo\ncharlie\n', 'alpha\nbravo\nhuman paragraph one\n\nhuman paragraph two\ncharlie\n', 'alpha\nBRAVO\n\nCHARLIE\n'],
  ])('a removal split into several edits by a line in common still drops it (%s)', (_name, from, saved, theirs) => {
    expect(drops(theirs, from, saved)).toBe(true);
  });

  test('editing both ends of the block in separate edits does not drop it', () => {
    const saved = 'alpha\nbravo\nhuman paragraph one\n\nhuman paragraph two\ncharlie\n';
    expect(drops(saved.replace('one', 'ONE').replace('two', 'TWO'), 'alpha\nbravo\ncharlie\n', saved)).toBe(false);
  });

  test('text typed into an existing line counts as the block, not the line around it', () => {
    const saved = sent.replace('bravo', 'bravo AND MORE');
    expect(drops(saved.replace('bravo AND MORE', 'Bravo AND MORE'), sent, saved)).toBe(false);
    expect(drops(sent.replace('bravo', 'bravo!'), sent, saved)).toBe(true);
    expect(drops(sent, sent, saved)).toBe(true);
  });
});
