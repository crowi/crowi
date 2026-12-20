/**
 * One set of fixtures and expectations for the revision repository port (`RevisionRepository.listReachable`), run
 * against the in-memory fake in a unit project and against the real Mongoose adapter in an integration project.
 * This file imports no Crowi, Mongo driver or Hono code: every id is a lowercase 24-digit hex string, a harness
 * converts them to its storage representation and supplies the repository, the shared fixture says what it must
 * answer.
 */
import type { RevisionListRow, RevisionListUser, RevisionReadScope, RevisionRepository } from 'src/repository/revision-repository';

export const fixtureId = (prefix: string, n: number): string => `${prefix}${n.toString(16).padStart(24 - prefix.length, '0')}`;
const pageIdOf = (n: number) => fixtureId('a1', n);
const revisionIdOf = (n: number) => fixtureId('b2', n);
const userIdOf = (n: number) => fixtureId('c3', n);
// Distinct from the sequential revision ids, with the last digits carrying across a hex digit (`00ff` -> `0100`).
const tieIdOf = (n: number) => `b2${'0'.repeat(16)}a0${n.toString(16).padStart(4, '0')}`;
const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds));

export const REVISION_LIST_PATH_PREFIX = '/revision-list-contract/';

export type RawUser = Readonly<Record<string, unknown> & { _id: string; username: string; email: string }>;
export type RawPage = Readonly<{ _id: string; path: string; revision: string | null; currentRevision: string | null }>;
export type RawRevision = Readonly<Record<string, unknown> & { _id: string }>;

type ReachabilityCase = Readonly<{ name: string; pageId: string; visible: readonly string[] }>;

export type RevisionListFixture = Readonly<{
  users: readonly RawUser[];
  pages: readonly RawPage[];
  revisions: readonly RawRevision[];
  reachability: readonly ReachabilityCase[];
  ties: Readonly<{ pageId: string; expected: readonly string[] }>;
  createdAt: Readonly<{ pageId: string; expected: readonly string[]; storedAt: Date }>;
  noCanonical: Readonly<{ pageId: string; visible: readonly string[] }>;
  projection: Readonly<{ pageId: string; expected: readonly unknown[] }>;
  /** Every id the fixture creates lies in these closed ranges, so a harness can clean up without touching other rows. */
  idRanges: Readonly<{
    revision: readonly [string, string];
    user: readonly [string, string];
  }>;
}>;

export type RevisionListContractHarness = Readonly<{ repository: Pick<RevisionRepository, 'listReachable'>; cleanup: () => Promise<void> }>;

/** The scope an authorization of `pageId` hands over: the page and the pointers it holds. */
export const scopeForPage = (fixture: RevisionListFixture, pageId: string): RevisionReadScope => {
  const page = fixture.pages.find((candidate) => candidate._id === pageId);
  if (!page) throw new Error(`fixture page ${pageId} does not exist`);
  return { pageId: page._id, canonicalRevisionIds: [page.revision, page.currentRevision].flatMap((id) => (id === null ? [] : [id])) };
};

const stageOf = (pageId: string, id: string = fixtureId('d4', 0)) => ({ id, pageId, accessVectorDigest: 'digest' });

export function revisionListFixture(): RevisionListFixture {
  let pageSeq = 1;
  let revisionSeq = 1;
  let userSeq = 1;
  const pages: RawPage[] = [];
  const revisions: RawRevision[] = [];
  const users: RawUser[] = [];
  const reachability: ReachabilityCase[] = [];

  const addPage = (revision: string | null, currentRevision: string | null): string => {
    const _id = pageIdOf(pageSeq++);
    pages.push({ _id, path: `${REVISION_LIST_PATH_PREFIX}page-${pages.length}`, revision, currentRevision });
    return _id;
  };
  // `createdAt`: a number is seconds after the base date, `null` is stored as null, `'missing'` omits the field.
  const addRevision = (
    pageId: string | null | undefined,
    createdAt: number | null | 'missing',
    extra: Record<string, unknown> = {},
    id = revisionIdOf(revisionSeq++),
  ): string => {
    revisions.push({
      _id: id,
      ...(pageId === undefined ? {} : { page: pageId }),
      path: `${REVISION_LIST_PATH_PREFIX}row-${revisions.length}`,
      body: 'body',
      ...(createdAt === 'missing' ? {} : { createdAt: createdAt === null ? null : at(createdAt) }),
      ...extra,
    });
    return id;
  };
  const addUser = (fields: Record<string, unknown>): RawUser => {
    const user = { _id: userIdOf(userSeq++), createdAt: at(0), ...fields } as RawUser;
    users.push(user);
    return user;
  };

  // The shared case: two canonical pointers that name staged rows, a newer and an older orphan, rows of other pages
  // or of none, and committed rows (two of them created in the same instant).
  {
    const stagedA = revisionIdOf(revisionSeq++);
    const stagedB = revisionIdOf(revisionSeq++);
    const pageId = addPage(stagedA, stagedB);
    const other = pageIdOf(900);
    const c1 = addRevision(pageId, 10);
    const c2 = addRevision(pageId, 20);
    const c3 = addRevision(pageId, 20);
    addRevision(pageId, 40, { authorizationStage: stageOf(pageId, revisionIdOf(9001)) }, stagedA);
    addRevision(pageId, 50, { authorizationStage: stageOf(pageId, revisionIdOf(9002)) }, stagedB);
    addRevision(pageId, 60, { authorizationStage: stageOf(pageId, revisionIdOf(9003)) });
    addRevision(pageId, 5, { authorizationStage: stageOf(pageId, revisionIdOf(9004)) });
    addRevision(other, 70);
    addRevision(undefined, 71);
    addRevision(null, 72);
    reachability.push({ name: 'committed rows, two canonical staged rows, orphans and foreign rows', pageId, visible: [stagedB, stagedA, c3, c2, c1] });
  }

  // One canonical pointer is replaced by a row whose stage is malformed; everything else stays the same, so the
  // only variable in each case is that row. Array-shaped stages are Mongo-specific and live in its own tests.
  const variants: ReadonlyArray<{ name: string; stage: (pageId: string) => unknown }> = [
    { name: 'a stage without an id', stage: (p) => ({ pageId: p, accessVectorDigest: 'd' }) },
    { name: 'a null stage', stage: () => null },
    { name: 'a stage whose id is a string', stage: (p) => ({ id: 'x', pageId: p, accessVectorDigest: 'd' }) },
    { name: 'a stage that names another page', stage: () => ({ id: revisionIdOf(9100), pageId: pageIdOf(901), accessVectorDigest: 'd' }) },
    { name: 'a stage whose digest is not a string', stage: (p) => ({ id: revisionIdOf(9101), pageId: p, accessVectorDigest: 7 }) },
  ];
  for (const variant of variants) {
    for (const slot of ['revision', 'currentRevision'] as const) {
      const target = revisionIdOf(revisionSeq++);
      const good = revisionIdOf(revisionSeq++);
      const pageId = addPage(slot === 'revision' ? target : good, slot === 'revision' ? good : target);
      const base = addRevision(pageId, 1);
      addRevision(pageId, 2, { authorizationStage: variant.stage(pageId) }, target);
      addRevision(pageId, 3, { authorizationStage: stageOf(pageId, revisionIdOf(9200)) }, good);
      reachability.push({ name: `${variant.name} behind the ${slot} pointer`, pageId, visible: [good, base] });
    }
  }

  // Rows created in the same instant: descending id decides, across a carry of the hex digits.
  const ties = (() => {
    const pageId = addPage(null, null);
    const ids = [0x000f, 0x0010, 0x00ff, 0x0100].map((n) => addRevision(pageId, 30, {}, tieIdOf(n)));
    return { pageId, expected: [...ids].reverse() };
  })();

  // A stored date sorts before a stored null and a missing field; those two tie and fall back to descending id.
  const createdAt = (() => {
    const pageId = addPage(null, null);
    const stored = addRevision(pageId, 3);
    const missing = addRevision(pageId, 'missing');
    const explicitNull = addRevision(pageId, null);
    return { pageId, expected: [stored, explicitNull, missing], storedAt: at(3) };
  })();

  // No canonical pointer: only committed rows count, and staged rows do not move the window or `hasNext`.
  const noCanonical = (() => {
    const pageId = addPage(null, null);
    const older = addRevision(pageId, 10);
    addRevision(pageId, 20, { authorizationStage: stageOf(pageId, revisionIdOf(9300)) });
    const newer = addRevision(pageId, 30);
    addRevision(pageId, 40, { authorizationStage: stageOf(pageId, revisionIdOf(9301)) });
    return { pageId, visible: [newer, older] };
  })();

  // Related users and optional historical fields.
  const projection = (() => {
    const a = addUser({ username: 'rl-a', name: 'A Name', email: 'rl-a@example.com', image: 'https://img.example.com/a.png' });
    const b = addUser({ username: 'rl-b', email: 'rl-b@example.com' });
    const c = addUser({ username: 'rl-c', name: null, email: 'rl-c@example.com' });
    const missing = userIdOf(950);
    const pageId = addPage(null, null);
    const p1 = addRevision(pageId, 1, { author: a._id, savedBy: b._id, contributors: [a._id, missing, c._id], editVia: 'web', contentType: 'artifact' });
    const p2 = addRevision(pageId, 2, { author: missing, contributors: [missing], editVia: null, contentType: null });
    const p3 = addRevision(pageId, 3, { author: b._id, savedBy: missing, editVia: 'whatever', contentType: 'x-new' });
    const p4 = addRevision(pageId, 4, { contributors: [] });
    const pathOf = (id: string) => revisions.find((r) => r._id === id)!.path;
    const userJson = (u: RawUser) => ({
      id: u._id,
      username: u.username,
      ...('name' in u ? { name: u.name } : {}),
      email: u.email,
      ...(u.image === undefined ? {} : { image: u.image }),
      createdAt: (u.createdAt as Date).toISOString(),
    });
    const row = (id: string, seconds: number, rest: Record<string, unknown>) => ({
      id,
      path: pathOf(id),
      createdAt: at(seconds).toISOString(),
      ...rest,
    });
    return {
      pageId,
      expected: [
        row(p4, 4, { author: null, contributors: [] }),
        row(p3, 3, { author: userJson(b), editVia: 'whatever', contentType: 'x-new' }),
        row(p2, 2, { author: null, contributors: [], editVia: null, contentType: null }),
        row(p1, 1, { author: userJson(a), savedBy: userJson(b), contributors: [userJson(a), userJson(c)], editVia: 'web', contentType: 'artifact' }),
      ],
    };
  })();

  return {
    users,
    pages,
    revisions,
    reachability,
    ties,
    createdAt,
    noCanonical,
    projection,
    idRanges: {
      // The deliberately sparse ids (stage ids, canonical rows, ties) all stay within the b2 prefix.
      revision: [revisionIdOf(0), `b2${'f'.repeat(22)}`],
      user: [userIdOf(0), userIdOf(0xfff)],
    },
  };
}

// --- the in-memory evaluation -------------------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isHexId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{24}$/.test(value);

const isReachable = (doc: RawRevision, scope: RevisionReadScope): boolean => {
  if (doc.page !== scope.pageId) return false;
  if (!('authorizationStage' in doc)) return true;
  const stage = doc.authorizationStage;
  return (
    scope.canonicalRevisionIds.includes(doc._id) &&
    isRecord(stage) &&
    isHexId(stage.id) &&
    stage.pageId === scope.pageId &&
    typeof stage.accessVectorDigest === 'string'
  );
};

const storedAt = (doc: RawRevision): number | null => (doc.createdAt instanceof Date ? doc.createdAt.valueOf() : null);

// Stored dates first, newest first; rows without one (null or missing) after them; ties by descending id.
const byStoredDateThenId = (x: RawRevision, y: RawRevision): number => {
  const dx = storedAt(x);
  const dy = storedAt(y);
  if (dx !== dy) {
    if (dx === null) return 1;
    if (dy === null) return -1;
    return dy - dx;
  }
  return x._id < y._id ? 1 : -1;
};

const toUser = (raw: RawUser): RevisionListUser => ({
  id: raw._id,
  username: raw.username,
  ...('name' in raw ? { name: raw.name as string | null } : {}),
  email: raw.email,
  image: raw.image as string | undefined,
  createdAt: raw.createdAt as Date,
});

export function createInMemoryRevisionRepository(fixture: RevisionListFixture): Pick<RevisionRepository, 'listReachable'> {
  const userOf = (ref: unknown): RevisionListUser | undefined => {
    const found = fixture.users.find((user) => user._id === ref);
    return found ? toUser(found) : undefined;
  };
  return {
    listReachable: async (scope, { offset, limit }) => {
      const sorted = fixture.revisions.filter((doc) => isReachable(doc, scope)).sort(byStoredDateThenId);
      const window = sorted.slice(offset, offset + limit + 1);
      const hasNext = window.length > limit;
      const fetchedAt = new Date();
      const rows = window.slice(0, limit).map((doc): RevisionListRow => {
        const savedBy = userOf(doc.savedBy);
        const contributors = Array.isArray(doc.contributors)
          ? doc.contributors.map(userOf).filter((user): user is RevisionListUser => user !== undefined)
          : undefined;
        return {
          id: doc._id,
          path: doc.path as string,
          author: userOf(doc.author) ?? null,
          ...(savedBy ? { savedBy } : {}),
          ...(contributors ? { contributors } : {}),
          ...(doc.editVia === undefined ? {} : { editVia: doc.editVia as string | null }),
          createdAt: 'createdAt' in doc ? (doc.createdAt as Date | null) : fetchedAt,
          contentType: doc.contentType as string | null | undefined,
        };
      });
      return { rows, hasNext };
    },
  };
}

// --- the shared cases ---------------------------------------------------------------------------------------------

const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

export function describeRevisionListRepositoryContract(
  name: string,
  makeHarness: (fixture: RevisionListFixture) => Promise<RevisionListContractHarness>,
): void {
  describe(`${name} (revision list repository contract)`, () => {
    const fixture = revisionListFixture();
    let harness: RevisionListContractHarness;

    beforeAll(async () => {
      harness = await makeHarness(fixture);
    });
    afterAll(async () => {
      await harness?.cleanup();
    });

    const list = (pageId: string, window: { offset: number; limit: number }) => harness.repository.listReachable(scopeForPage(fixture, pageId), window);
    const idsOf = (rows: readonly RevisionListRow[]) => rows.map((row) => row.id);

    it('keeps only reachable rows before applying the window', async () => {
      for (const scenario of fixture.reachability) {
        const expected = scenario.visible;
        // Every window over the visible rows, including the one whose raw lookahead row is not reachable.
        for (const [offset, limit] of [
          [0, 200],
          [0, expected.length],
          [0, 1],
          [1, 2],
          [expected.length, 3],
        ] as const) {
          const page = await list(scenario.pageId, { offset, limit });
          expect({ scenario: scenario.name, offset, limit, ids: idsOf(page.rows), hasNext: page.hasNext }).toEqual({
            scenario: scenario.name,
            offset,
            limit,
            ids: expected.slice(offset, offset + limit),
            hasNext: expected.length > offset + limit,
          });
        }
      }
    });

    it('breaks equal creation times by descending id', async () => {
      const expected = fixture.ties.expected;
      for (let offset = 0; offset < expected.length; offset++) {
        const page = await list(fixture.ties.pageId, { offset, limit: 1 });
        expect({ offset, ids: idsOf(page.rows), hasNext: page.hasNext }).toEqual({ offset, ids: [expected[offset]], hasNext: offset < expected.length - 1 });
      }
    });

    it('preserves missing users and optional historical fields', async () => {
      const page = await list(fixture.projection.pageId, { offset: 0, limit: 200 });
      expect(page.hasNext).toBe(false);
      expect(json(page.rows)).toStrictEqual(fixture.projection.expected);
      // JSON cannot tell an absent `name` from an undefined one, so the missing key is asserted on the rows themselves.
      const withoutName = page.rows.flatMap((row) => [row.author, row.savedBy, ...(row.contributors ?? [])]).filter((user) => user?.username === 'rl-b');
      expect(withoutName.length).toBeGreaterThan(0);
      for (const user of withoutName) expect(user && 'name' in user).toBe(false);
    });

    it('orders by stored dates before applying display defaults', async () => {
      const { pageId, expected } = fixture.createdAt;
      const before = Date.now();
      const rows = [];
      for (let offset = 0; offset < expected.length; offset++) {
        const page = await list(pageId, { offset, limit: 1 });
        expect({ offset, ids: idsOf(page.rows), hasNext: page.hasNext }).toEqual({ offset, ids: [expected[offset]], hasNext: offset < expected.length - 1 });
        rows.push(page.rows[0]);
      }
      const after = Date.now();
      expect(rows[0].createdAt).toEqual(fixture.createdAt.storedAt);
      expect(rows[1].createdAt).toBeNull();
      const defaulted = rows[2].createdAt;
      if (!(defaulted instanceof Date)) throw new Error('expected a defaulted creation date');
      expect(defaulted.valueOf()).toBeGreaterThanOrEqual(before);
      expect(defaulted.valueOf()).toBeLessThanOrEqual(after);
    });

    it('returns only committed rows when the page has no canonical pointer', async () => {
      const { pageId, visible } = fixture.noCanonical;
      expect(scopeForPage(fixture, pageId).canonicalRevisionIds).toEqual([]);
      for (const [offset, limit] of [
        [0, 1],
        [0, 2],
        [1, 1],
        [0, 200],
      ] as const) {
        const page = await list(pageId, { offset, limit });
        expect({ offset, limit, ids: idsOf(page.rows), hasNext: page.hasNext }).toEqual({
          offset,
          limit,
          ids: visible.slice(offset, offset + limit),
          hasNext: visible.length > offset + limit,
        });
      }
    });
  });
}
