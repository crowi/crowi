import {
  type AvoidLines,
  dropsAbsorbedInput,
  LIVE_WRITE_MAX_AVOID_RANGES,
  LIVE_WRITE_MAX_CHAR_DIFF_SPAN,
  LIVE_WRITE_MAX_CHARS,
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

const expectConflict = async (base: string, ours: string, theirs: string) =>
  expect(await mergeThreeWay({ base, ours, theirs })).toMatchObject({ kind: 'conflict' });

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

  test('unsaved typing at both ends of a long body merges with a change between them', async () => {
    const lines = Array.from({ length: 6_000 }, (_, i) => `line ${i} with some text on it\n`);
    const base = `start\n${lines.join('')}end\n`;
    const ours = base.replace('start', 'start typed').replace(/end\n$/, 'end typed\n');
    expect(base.length).toBeGreaterThan(150_000);
    expect(await mergeThreeWay({ base, ours, theirs: base.replace('line 3000 ', 'LINE 3000 ') })).toMatchObject({
      kind: 'clean',
      merged: ours.replace('line 3000 ', 'LINE 3000 '),
    });
  });

  test('unsaved typing on too many lines is too complex', async () => {
    const base = 'start\nend\n';
    const ours = `start\n${Array.from({ length: 2_500 }, (_, i) => `typed ${i}\n`).join('')}end\n`;
    expect(await mergeThreeWay({ base, ours, theirs: base.replace('start', 'START') })).toEqual({ kind: 'too-complex' });
  });
});

describe('the lines a conflict reports to avoid', () => {
  const endOf = (text: string) => text.slice(text.replace(/\n+$/, '').length);
  /** A writer's body that rewrites every line, keeping the end of `base`, so it overlaps everything. */
  const rewriteAll = (base: string) => `rewritten${endOf(base)}`;
  async function avoidOf(base: string, ours: string, theirs = rewriteAll(base)): Promise<AvoidLines | undefined> {
    const result = await mergeThreeWay({ base, ours, theirs });
    if (result.kind !== 'conflict') throw new Error(`expected a conflict, got ${result.kind}`);
    return result.avoidLines;
  }
  const B = 'a\nb\nc\nd\ne\n';
  const range = (start: number, end: number) => ({ start, end });

  test.each([
    ['a replaced line, with the lines on both sides', B.replace('c', 'C typed'), [range(2, 4)]],
    ['an inserted line, with the lines it sits between', B.replace('c\n', 'c\ntyped\n'), [range(3, 4)]],
    ['a deleted line, with the lines on both sides', B.replace('c\n', ''), [range(2, 4)]],
    ['the first line replaced', B.replace('a', 'A typed'), [range(1, 2)]],
    ['a line inserted at the very start', `typed\n${B}`, [range(1, 1)]],
    ['the last line replaced', B.replace('e', 'E typed'), [range(4, 5)]],
    ['a line appended at the end', `${B}typed\n`, [range(5, 5)]],
    ['a line deleted from a run of equal lines, wherever the diff put it', 'a\nx\nx\nb\n', [range(1, 5)], 'a\nx\nx\nx\nb\n'],
    ['a line inserted into a run of equal lines', 'a\nx\nx\nx\nx\nb\n', [range(1, 5)], 'a\nx\nx\nx\nb\n'],
    ['a line appended after a last line without a newline, which rewrites that line', 'a\nb\nc\ntyped', [range(2, 3)], 'a\nb\nc'],
    ['the last line without a newline deleted, which rewrites the line before it', 'a\nb', [range(1, 3)], 'a\nb\nc'],
  ])('%s', async (_name, ours, lines, base = B) => {
    expect(await avoidOf(base, ours)).toEqual({ lines, truncated: false });
  });

  test('every line with unsaved edits is reported, not only the one hit, and touching runs become one', async () => {
    const base = 'l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\n';
    const ours = base.replace('l2', 'typed').replace('l4', 'typed').replace('l8', 'typed');
    const theirs = base.replace('l2', 'written');
    expect(await avoidOf(base, ours, theirs)).toEqual({ lines: [range(1, 5), range(7, 9)], truncated: false });
  });

  test(`past ${LIVE_WRITE_MAX_AVOID_RANGES} runs, the first ${LIVE_WRITE_MAX_AVOID_RANGES} are reported and the rest is marked`, async () => {
    const base = Array.from({ length: 100 }, (_, i) => `l${i + 1}\n`).join('');
    // Lines 2, 6, 10, ...: 25 runs of three lines, one blank line apart.
    const ours = base.replace(/^l(\d+)$/gm, (line, n) => (Number(n) % 4 === 2 ? `typed ${n}` : line));
    const avoid = await avoidOf(base, ours, base.replace('l2\n', 'written\n'));
    expect(avoid?.truncated).toBe(true);
    expect(avoid?.lines).toHaveLength(LIVE_WRITE_MAX_AVOID_RANGES);
    expect(avoid?.lines.at(-1)).toEqual(range(77, 79));
  });

  test('blank lines added or removed at the end are left out when they were not what stood in the way', async () => {
    const typed = B.replace('b', 'b typed');
    for (const ours of [`${typed}\n\n`, typed.replace(/\n$/, '')]) {
      expect(await avoidOf(B, ours, B.replace('c', 'C'))).toEqual({ lines: [range(1, 3)], truncated: false });
    }
  });

  test('blank lines at the end are reported when the writer changed the end as well', async () => {
    const ours = `${B.replace('b', 'b typed')}\n\n`;
    expect(await avoidOf(B, ours, B.replace('c', 'C').replace(/\n$/, ''))).toEqual({ lines: [range(1, 3), range(5, 5)], truncated: false });
  });

  test('no lines are reported for an empty base or a conflict found by checking the result', async () => {
    expect(await mergeThreeWay({ base: '', ours: 'typed\n', theirs: 'written\n' })).toEqual({ kind: 'conflict' });
    expect(await mergeThreeWay({ base: 'a\n\nb\n', ours: 'a\n\nb\n', theirs: '' })).toEqual({ kind: 'conflict' });
  });

  test('a write clear of the reported lines always merges; one inside them is always refused while the end is unchanged', async () => {
    const lineOf = (avoid: AvoidLines, n: number) => avoid.lines.some(({ start, end }) => start <= n && n <= end);
    const failures: unknown[] = [];
    for (let count = 1; count <= 8; count += 1) {
      const lines = Array.from({ length: count }, (_, i) => `line ${i + 1}`);
      const unsavedEdits: string[][] = [];
      for (let k = 0; k < count; k += 1) {
        unsavedEdits.push(lines.map((line, i) => (i === k ? `typed ${i + 1}` : line)));
        unsavedEdits.push(lines.filter((_, i) => i !== k));
      }
      for (let k = 0; k <= count; k += 1) unsavedEdits.push([...lines.slice(0, k), 'typed', ...lines.slice(k)]);

      for (let baseEnd = 0; baseEnd <= 3; baseEnd += 1) {
        const base = lines.join('\n') + '\n'.repeat(baseEnd);
        const baseLines = base.match(/[^\n]*\n|[^\n]+$/g) ?? [];
        // The writer changes one line of the base, any of them.
        const writes = await Promise.all(
          baseLines.map(async (_, n) => {
            const theirs = baseLines.map((line, i) => (i === n ? `written${line.endsWith('\n') ? '\n' : ''}` : line)).join('');
            const prepared = await prepareTheirs({ base, theirs });
            if (prepared.kind !== 'prepared') throw new Error('expected a prepared change');
            return { line: n + 1, prepared, keepsEnd: endOf(theirs) === endOf(base) };
          }),
        );

        for (const edited of unsavedEdits) {
          for (let oursEnd = 0; oursEnd <= 3; oursEnd += 1) {
            const ours = edited.join('\n') + '\n'.repeat(oursEnd);
            const aligned = ours.replace(/\n*$/, endOf(base));
            const results = writes.map((write) => ({ ...write, result: mergeWithOurs(write.prepared, ours) }));
            for (const refused of results) {
              if (refused.result.kind !== 'conflict' || !refused.result.avoidLines) continue;
              const avoid = refused.result.avoidLines;
              if (refused.keepsEnd && aligned !== ours) {
                const onAligned = mergeWithOurs(refused.prepared, aligned);
                if (onAligned.kind === 'conflict' && onAligned.avoidLines && JSON.stringify(onAligned.avoidLines) !== JSON.stringify(avoid)) {
                  failures.push({ base, ours, refused: refused.line, avoid, onAligned: onAligned.avoidLines });
                }
              }
              for (const other of results) {
                const inside = lineOf(avoid, other.line);
                // A write that changes the blank lines at the end is judged with them, so it is held to the lines it gets back itself.
                if (!inside && other.keepsEnd && other.result.kind !== 'clean') failures.push({ base, ours, refused: refused.line, avoid, passes: other.line });
                if (inside && aligned === ours && other.result.kind !== 'conflict') failures.push({ base, ours, avoid, refuses: other.line });
              }
            }
          }
        }
      }
    }
    expect(failures.slice(0, 5)).toEqual([]);
  });

  test('a write clear of the reported lines merges whatever several unsaved edits there are (seeded)', async () => {
    let seed = 20261225;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    const line = () => ['x', 'x', 'y', 'line'][random(4)];
    const lineOf = (avoid: AvoidLines, n: number) => avoid.lines.some(({ start, end }) => start <= n && n <= end);
    const failures: unknown[] = [];
    let refusals = 0;
    for (let round = 0; round < 400; round += 1) {
      const content = Array.from({ length: 1 + random(8) }, line);
      const base = content.join('\n') + '\n'.repeat(random(3));
      const baseLines = base.match(/[^\n]*\n|[^\n]+$/g) ?? [];
      const writes = await Promise.all(
        baseLines.map(async (_, n) => {
          const theirs = baseLines.map((text, i) => (i === n ? `written${text.endsWith('\n') ? '\n' : ''}` : text)).join('');
          const prepared = await prepareTheirs({ base, theirs });
          if (prepared.kind !== 'prepared') throw new Error('expected a prepared change');
          return { line: n + 1, prepared, keepsEnd: endOf(theirs) === endOf(base) };
        }),
      );

      for (let sample = 0; sample < 20; sample += 1) {
        const edited = [...content];
        for (let edit = 1 + random(3); edit > 0; edit -= 1) {
          const at = random(edited.length + 1);
          const typed = random(2) === 0 ? 'x' : `typed ${edit}`;
          const kind = random(3);
          if (kind === 0 && at < edited.length) edited[at] = typed;
          else if (kind === 1 && at < edited.length && edited.length > 1) edited.splice(at, 1);
          else edited.splice(at, 0, typed);
        }
        const ours = edited.join('\n') + '\n'.repeat(random(3));
        const results = writes.map((write) => ({ ...write, result: mergeWithOurs(write.prepared, ours) }));
        for (const refused of results) {
          if (refused.result.kind !== 'conflict' || !refused.result.avoidLines) continue;
          refusals += 1;
          const avoid = refused.result.avoidLines;
          for (const other of results) {
            if (!lineOf(avoid, other.line) && other.keepsEnd && other.result.kind !== 'clean') {
              failures.push({ base, ours, refused: refused.line, avoid, passes: other.line });
            }
          }
        }
      }
    }
    expect(failures.slice(0, 5)).toEqual([]);
    expect(refusals).toBeGreaterThan(1000);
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

  describe('what someone deleted', () => {
    const from = 'alpha\nitem one: ask the vendor\nitem two: call back\nbravo\ncharlie\n';
    const without = 'alpha\nbravo\ncharlie\n';

    test('bringing the lines back drops the deletion, also with one of them reworded or a neighbour changed', () => {
      expect(drops(from, from, without)).toBe(true);
      expect(drops(from.replace('alpha', 'ALPHA'), from, without)).toBe(true);
      expect(drops(from.replace('call back', 'call them back'), from, without)).toBe(true);
    });

    test('other text in their place, or a change elsewhere, does not', () => {
      expect(drops(without.replace('bravo', 'something new\nbravo'), from, without)).toBe(false);
      expect(drops(without.replace('charlie', 'CHARLIE'), from, without)).toBe(false);
      expect(drops(without.replace('charlie\n', 'charlie\nitem one: ask the vendor\n'), from, without)).toBe(false);
    });

    test('several paragraphs coming back between changed neighbours drop the deletion', () => {
      const four = 'A\n\nB\n\na long paragraph that somebody removed\n\nD\n';
      expect(drops(four.replace('A', 'A2').replace('D', 'D2'), four, 'A\n\nD\n')).toBe(true);
      expect(drops(four.replace('D', 'D2'), four, 'A\n\nD\n')).toBe(true);
      expect(drops(four.replace('A', 'A2'), four, 'A\n\nD\n')).toBe(true);
      const three = four.replace('B\n\n', '');
      expect(drops(three.replace('D', 'D2'), three, 'A\n\nD\n')).toBe(true);
      expect(drops('A\n\nD2\n', three, 'A\n\nD\n')).toBe(false);
    });

    test('text cut from the start of a line counts, though the rest of the line is still in it', () => {
      const line = 'alpha\nNOT approved\ncharlie\n';
      const saved = 'alpha\napproved\ncharlie\n';
      expect(drops(line.replace('approved\n', 'approved\nby the board\n'), line, saved)).toBe(true);
      expect(drops(saved.replace('approved\n', 'approved\nby the board\n'), line, saved)).toBe(false);
    });

    test('markup in common with the deleted lines is not the deletion coming back', () => {
      const block = 'alpha\n```sh\nls\n```\ncharlie\n';
      expect(drops('alpha\n```sh\npwd\n```\ncharlie\n', block, 'alpha\ncharlie\n')).toBe(false);
      expect(drops('alpha\n---\nnew section\ncharlie\n', 'alpha\n---\ncharlie\n', 'alpha\ncharlie\n')).toBe(false);
    });

    test('words deleted inside a line count too', () => {
      const line = 'alpha\nbravo with some words to delete\ncharlie\n';
      const saved = 'alpha\nbravo\ncharlie\n';
      expect(drops(line.replace('alpha', 'ALPHA'), line, saved)).toBe(true);
      expect(drops(saved.replace('bravo', 'BRAVO!'), line, saved)).toBe(false);
    });
  });

  test('bodies past the length limit are never judged safe', () => {
    const long = `${'a'.repeat(LIVE_WRITE_MAX_CHARS)}\n`;
    expect(drops(`${long}more\n`, long, long)).toBe(true);
  });

  test('editing one line of a very long block keeps it', () => {
    const block = Array.from({ length: 2_000 }, (_, i) => `pasted line ${i} with some more text\n`).join('');
    const saved = `alpha\n${block}bravo\n`;
    expect(drops(saved.replace('line 1000 with', 'line 1000 without'), 'alpha\nbravo\n', saved)).toBe(false);
  });

  test('changing a word in each of many paragraphs somebody else had added to keeps them', () => {
    const sentence = (i: number) => `Paragraph ${i} goes on about the topic for a while. `.repeat(16);
    const bodyOf = (extra: string) => Array.from({ length: 13 }, (_, i) => `${sentence(i)}${extra}\n\n`).join('');
    const saved = bodyOf('And this was added by a person.');
    expect(drops(saved.replaceAll('for a while. And', 'for some time. And'), bodyOf(''), saved)).toBe(false);
  });

  test('comparing more text than the character budget allows is refused instead of blocking', () => {
    const paragraph = (i: number, extra: string, mark: string) => `${`p${i} some words here${mark} `.repeat(110)}${extra}\n`;
    const bodyOf = (extra: string, mark: string) => Array.from({ length: 60 }, (_, i) => `${paragraph(i, extra, mark)}keep ${i}\n`).join('');
    const began = performance.now();
    expect(drops(bodyOf('typed by a person '.repeat(25), ';'), bodyOf('', ','), bodyOf('typed by a person '.repeat(25), ','))).toBe(true);
    expect(performance.now() - began).toBeLessThan(1_000);
  });

  test('text typed into an existing line counts as the block, not the line around it', () => {
    const saved = sent.replace('bravo', 'bravo AND MORE');
    expect(drops(saved.replace('bravo AND MORE', 'Bravo AND MORE'), sent, saved)).toBe(false);
    expect(drops(sent.replace('bravo', 'bravo!'), sent, saved)).toBe(true);
    expect(drops(sent, sent, saved)).toBe(true);
  });
});
