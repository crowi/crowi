/**
 * One set of expectations for the backlink repository port (`BacklinkRepository.listReadableByTarget` / `countReadableByTargets`), run against
 * a real storage by a harness. This file imports no Crowi, Mongo driver or Hono code: ids are strings, scopes are
 * issued values, and the harness supplies the repository, the fixture it stored and the rows that fixture must answer
 * (written from the fixture's own meaning, never produced by the repository under test).
 */
import type { BacklinkReadRow, BacklinkRepository } from 'src/repository/backlink-repository';
import type { PageListReadScope } from 'src/service/page-list-read-scope';

export type BacklinkContractScenario = 'sources' | 'revisions' | 'window' | 'authors';

export type BacklinkRepositoryContractHarness = Readonly<{
  repository: BacklinkRepository;
  targetId: string;
  scopes: Readonly<Record<'legacy' | 'model' | 'denied', PageListReadScope>>;
  expected: Readonly<{ legacy: readonly BacklinkReadRow[]; model: readonly BacklinkReadRow[] }>;
  /** Target ids to count in one call, among them some without any backlink and some that are not 24-hex. */
  countTargets: readonly string[];
  /** Readable backlinks per target; a target that must be absent from the answer is not a key. */
  expectedCounts: Readonly<Record<'legacy' | 'model', Readonly<Record<string, number>>>>;
  /** Aggregation executions since the harness was made. */
  readAggregates: () => number;
  /** Author queries since the harness was made. */
  readAuthors: () => number;
  cleanup: () => Promise<void>;
}>;

const FULL = { offset: 0, fetchLimit: 1000 };
const KINDS = ['legacy', 'model'] as const;

/** The same plain row: the identifiers, stored date and author as expected, and nothing but plain values in it. */
const expectSameRows = (actual: readonly BacklinkReadRow[], expected: readonly BacklinkReadRow[]) => {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((row, index) => {
    const want = expected[index];
    expect(row.kind).toBe(want.kind);
    if (row.kind !== 'row' || want.kind !== 'row') return;
    expect(Object.keys(row).sort()).toEqual(['fromPage', 'fromRevision', 'id', 'kind', 'storedUpdatedAt']);
    expect(Object.keys(row.fromRevision).sort()).toEqual(['author', 'id']);
    expect(row.id).toBe(want.id);
    expect(row.fromPage).toEqual(want.fromPage);
    expect(row.fromRevision.id).toBe(want.fromRevision.id);
    expect(row.storedUpdatedAt).toEqual(want.storedUpdatedAt);
    if (want.fromRevision.author === null) expect(row.fromRevision.author).toBeNull();
    else {
      expect(row.fromRevision.author).toMatchObject(want.fromRevision.author);
      expect(typeof row.fromRevision.author?.id).toBe('string');
    }
  });
  expect(JSON.stringify(actual)).not.toContain('secret body');
};

export function describeBacklinkRepositoryContract(
  name: string,
  makeHarness: (scenario: BacklinkContractScenario) => Promise<BacklinkRepositoryContractHarness>,
): void {
  describe(`backlink repository contract: ${name}`, () => {
    const scenario = (scenarioName: BacklinkContractScenario, cases: (get: () => BacklinkRepositoryContractHarness) => void) =>
      describe(scenarioName, () => {
        let harness: BacklinkRepositoryContractHarness;
        beforeAll(async () => {
          harness = await makeHarness(scenarioName);
        });
        afterAll(async () => {
          await harness?.cleanup();
        });
        cases(() => harness);
      });

    scenario('sources', (get) => {
      it('filters the source set for an any scope', async () => {
        const h = get();
        for (const kind of KINDS) expectSameRows(await h.repository.listReadableByTarget(h.targetId, h.scopes[kind], FULL), h.expected[kind]);
        expect(h.expected.legacy.map((row) => row.kind === 'row' && row.id)).not.toEqual(h.expected.model.map((row) => row.kind === 'row' && row.id));
      });
    });

    const expectCounts = async (h: BacklinkRepositoryContractHarness) => {
      for (const kind of KINDS) {
        const aggregates = h.readAggregates();
        const counts = await h.repository.countReadableByTargets(h.countTargets, h.scopes[kind]);
        expect(h.readAggregates() - aggregates).toBe(1);
        expect(Object.fromEntries(counts)).toEqual(h.expectedCounts[kind]);
      }
    };

    scenario('sources', (get) => {
      it('counts the readable sources of several targets in one aggregate, keyed by hex id', async () => {
        const h = get();
        await expectCounts(h);
        expect(h.countTargets.length).toBeGreaterThan(Object.keys(h.expectedCounts.legacy).length);
      });

      it('counts nothing and reads nothing without a countable target or with a denied scope, and refuses another lifecycle', async () => {
        const h = get();
        const aggregates = h.readAggregates();
        expect((await h.repository.countReadableByTargets([], h.scopes.legacy)).size).toBe(0);
        expect((await h.repository.countReadableByTargets(['not-an-id', 'aaaaaaaaaaaa'], h.scopes.legacy)).size).toBe(0);
        expect((await h.repository.countReadableByTargets(h.countTargets, h.scopes.denied)).size).toBe(0);
        const live = { ...h.scopes.legacy, lifecycle: 'live' } as PageListReadScope;
        await expect(h.repository.countReadableByTargets(h.countTargets, live)).rejects.toThrow();
        expect(h.readAggregates() - aggregates).toBe(0);
      });
    });

    scenario('revisions', (get) => {
      it('does not count an unreachable recorded revision', async () => {
        await expectCounts(get());
      });

      it('returns only the reachable recorded revision', async () => {
        const h = get();
        for (const kind of KINDS) expectSameRows(await h.repository.listReadableByTarget(h.targetId, h.scopes[kind], FULL), h.expected[kind]);
      });
    });

    scenario('window', (get) => {
      it('keeps the ordered readable window', async () => {
        const h = get();
        for (const kind of KINDS) {
          const all = h.expected[kind];
          expectSameRows(await h.repository.listReadableByTarget(h.targetId, h.scopes[kind], FULL), all);
          for (const [offset, fetchLimit] of [
            [0, 2],
            [1, 3],
            [2, 2],
            [all.length - 1, 5],
            [all.length, 3],
            [all.length + 4, 3],
          ] as const) {
            expectSameRows(await h.repository.listReadableByTarget(h.targetId, h.scopes[kind], { offset, fetchLimit }), all.slice(offset, offset + fetchLimit));
          }
        }
      });
    });

    scenario('authors', (get) => {
      it('returns plain author sources in the selected window', async () => {
        const h = get();
        const want = h.expected.legacy.slice(1, 5);
        const aggregates = h.readAggregates();
        const authors = h.readAuthors();
        expectSameRows(await h.repository.listReadableByTarget(h.targetId, h.scopes.legacy, { offset: 1, fetchLimit: 4 }), want);
        expect({ aggregates: h.readAggregates() - aggregates, authors: h.readAuthors() - authors }).toEqual({ aggregates: 1, authors: 1 });

        // A window with no row at all asks for no author.
        const beforeEmpty = h.readAuthors();
        expect(await h.repository.listReadableByTarget(h.targetId, h.scopes.legacy, { offset: h.expected.legacy.length, fetchLimit: 3 })).toEqual([]);
        expect(h.readAuthors() - beforeEmpty).toBe(0);
      });

      it('returns no rows and performs no reads for a denied any scope', async () => {
        const h = get();
        const aggregates = h.readAggregates();
        const authors = h.readAuthors();
        expect(await h.repository.listReadableByTarget(h.targetId, h.scopes.denied, FULL)).toEqual([]);
        expect({ aggregates: h.readAggregates() - aggregates, authors: h.readAuthors() - authors }).toEqual({ aggregates: 0, authors: 0 });
        // The counters do work: an allowed scope over the same data is measured.
        await h.repository.listReadableByTarget(h.targetId, h.scopes.legacy, FULL);
        expect({ aggregates: h.readAggregates() - aggregates, authors: h.readAuthors() - authors }).toEqual({ aggregates: 1, authors: 1 });
      });

      it('rejects non-any scopes before reading', async () => {
        const h = get();
        const aggregates = h.readAggregates();
        const authors = h.readAuthors();
        for (const kind of ['legacy', 'model', 'denied'] as const) {
          const live = { ...h.scopes[kind], lifecycle: 'live' } as PageListReadScope;
          await expect(h.repository.listReadableByTarget(h.targetId, live, FULL)).rejects.toThrow();
        }
        expect({ aggregates: h.readAggregates() - aggregates, authors: h.readAuthors() - authors }).toEqual({ aggregates: 0, authors: 0 });
      });
    });
  });
}
