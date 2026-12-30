import { IndexBudget, indexEntryCharge } from './limits';
import { BundleOrderTracker } from './order';
import type { ImportRecord } from './schemas';
import { link, person, revision } from './test-fixtures';

const code = (expected: string) => expect.objectContaining({ code: expected });

function run(records: ImportRecord[], tracker = new BundleOrderTracker()): void {
  for (const record of records) tracker.accept(record);
  tracker.finish();
}

describe('BundleOrderTracker', () => {
  it('accepts pages in any order, any dates, a current revision in the middle and unrelated records', () => {
    const dated = (ordinal: number, current: boolean, date: string) => ({ ...revision('b', ordinal, current), date, dateKnown: true });
    expect(() =>
      run([
        dated(0, false, '2026-02-01T00:00:00.000Z'),
        link('b-0', 0, 2),
        person(),
        link('b-0', 2, 4),
        dated(1, true, '2026-01-01T00:00:00.000Z'),
        dated(2, false, '2026-01-01T00:00:00.000Z'),
        revision('a'),
      ]),
    ).not.toThrow();
  });

  it.each([
    ['a missing ordinal', [revision('a', 0, false), revision('a', 2)]],
    ['a repeated ordinal', [revision('a', 0, false), revision('a', 0)]],
    ['a first ordinal above zero', [revision('a', 1)]],
    ['no current revision', [revision('a', 0, false), revision('b')]],
    ['no current revision at the end', [revision('a', 0, false)]],
    ['two current revisions', [revision('a'), revision('a', 1)]],
    ['a page group that reappears', [revision('a'), revision('b'), revision('a', 1, false)]],
  ])('rejects %s', (_name, records) => {
    expect(() => run(records)).toThrow(code('import.revision.order'));
  });

  it.each([
    ['descending links', [revision('a'), link('a-0', 4, 6), link('a-0', 0, 2)]],
    ['overlapping links', [revision('a'), link('a-0', 0, 4), link('a-0', 3, 6)]],
    ['a link before any revision', [link('a-0', 0, 2)]],
    ['a link of an earlier revision', [revision('a', 0, false), revision('a', 1), link('a-0', 0, 2)]],
  ])('rejects %s', (_name, records) => {
    expect(() => run(records)).toThrow(code('import.link.order'));
  });

  it('can be finished twice', () => {
    const tracker = new BundleOrderTracker();
    run([revision('a')], tracker);
    expect(() => tracker.finish()).not.toThrow();
  });

  it('stops when the compact index budget is exceeded', () => {
    const charge = indexEntryCharge('page/a');
    expect(charge).toBe(128 + 2 * 6);
    const tracker = new BundleOrderTracker(new IndexBudget(charge * 2));
    tracker.accept(revision('a'));
    tracker.accept(revision('b'));
    expect(() => tracker.accept(revision('c'))).toThrow(code('import.bound.exceeded'));
  });
});
