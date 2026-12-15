/**
 * One set of fixtures and expectations for the revision-list port (`AuthorizeRevisionList` →
 * `RevisionListRepository`), run against the in-memory fake in a unit project and against the real Mongoose
 * adapter in an integration project. This file imports no Crowi, Mongo driver or Hono code: a harness supplies the
 * port, the shared fixture says what it must answer.
 */
import { Types } from 'mongoose';

import type { AuthorizeRevisionList, RevisionListRow, RevisionListUser } from 'src/service/revision-list';

const objectId = (prefix: string, n: number): Types.ObjectId => new Types.ObjectId(`${prefix}${n.toString(16).padStart(24 - prefix.length, '0')}`);
const pageIdOf = (n: number) => objectId('a1', n);
const revisionIdOf = (n: number) => objectId('b2', n);
const userIdOf = (n: number) => objectId('c3', n);
const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds));

export const REVISION_LIST_PATH_PREFIX = '/revision-list-contract/';

export type RawUser = Readonly<Record<string, unknown> & { _id: Types.ObjectId; username: string; email: string }>;
export type RawPage = Readonly<{ _id: Types.ObjectId; path: string; revision: Types.ObjectId | null; currentRevision: Types.ObjectId | null }>;
export type RawRevision = Readonly<Record<string, unknown> & { _id: Types.ObjectId }>;

type ReachabilityCase = Readonly<{ name: string; pageId: Types.ObjectId; visible: readonly Types.ObjectId[] }>;

export type RevisionListFixture = Readonly<{
  users: readonly RawUser[];
  pages: readonly RawPage[];
  revisions: readonly RawRevision[];
  actorId: Types.ObjectId;
  missingPageId: Types.ObjectId;
  reachability: readonly ReachabilityCase[];
  ties: Readonly<{ pageId: Types.ObjectId; expected: readonly Types.ObjectId[] }>;
  projection: Readonly<{ pageId: Types.ObjectId; expected: readonly unknown[] }>;
  /** Every id the fixture creates lies in these closed ranges, so a harness can clean up without touching other rows. */
  idRanges: Readonly<{
    page: readonly [Types.ObjectId, Types.ObjectId];
    revision: readonly [Types.ObjectId, Types.ObjectId];
    user: readonly [Types.ObjectId, Types.ObjectId];
  }>;
}>;

export type RevisionListContractHarness = Readonly<{ authorize: AuthorizeRevisionList; cleanup: () => Promise<void> }>;

const stageOf = (pageId: Types.ObjectId, id: Types.ObjectId = new Types.ObjectId('d4' + '0'.repeat(22))) => ({ id, pageId, accessVectorDigest: 'digest' });

export function revisionListFixture(): RevisionListFixture {
  let pageSeq = 1;
  let revisionSeq = 1;
  let userSeq = 1;
  const pages: RawPage[] = [];
  const revisions: RawRevision[] = [];
  const users: RawUser[] = [];
  const reachability: ReachabilityCase[] = [];

  const addPage = (revision: Types.ObjectId | null, currentRevision: Types.ObjectId | null): Types.ObjectId => {
    const _id = pageIdOf(pageSeq++);
    pages.push({ _id, path: `${REVISION_LIST_PATH_PREFIX}page-${pages.length}`, revision, currentRevision });
    return _id;
  };
  const addRevision = (
    pageId: Types.ObjectId | null | undefined,
    seconds: number,
    extra: Record<string, unknown> = {},
    id = revisionIdOf(revisionSeq++),
  ): Types.ObjectId => {
    revisions.push({
      _id: id,
      ...(pageId === undefined ? {} : { page: pageId }),
      path: `${REVISION_LIST_PATH_PREFIX}row-${revisions.length}`,
      body: 'body',
      createdAt: at(seconds),
      ...extra,
    });
    return id;
  };
  const addUser = (fields: Record<string, unknown>): RawUser => {
    const user = { _id: userIdOf(userSeq++), createdAt: at(0), ...fields } as RawUser;
    users.push(user);
    return user;
  };

  const actor = addUser({ username: 'rl-actor', email: 'rl-actor@example.com' });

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

  // One canonical pointer is replaced by a row whose stage is malformed (or shaped like an array); everything else
  // stays the same, so the only variable in each case is that row.
  const variants: ReadonlyArray<{ name: string; visible: boolean; stage: (pageId: Types.ObjectId) => unknown }> = [
    { name: 'a stage without an id', visible: false, stage: (p) => ({ pageId: p, accessVectorDigest: 'd' }) },
    { name: 'a null stage', visible: false, stage: () => null },
    { name: 'a stage whose id is a string', visible: false, stage: (p) => ({ id: 'x', pageId: p, accessVectorDigest: 'd' }) },
    { name: 'a stage that names another page', visible: false, stage: () => ({ id: revisionIdOf(9100), pageId: pageIdOf(901), accessVectorDigest: 'd' }) },
    { name: 'a stage whose digest is not a string', visible: false, stage: (p) => ({ id: revisionIdOf(9101), pageId: p, accessVectorDigest: 7 }) },
    { name: 'a stage whose id array holds no ObjectId', visible: false, stage: (p) => ({ id: ['x', 1], pageId: p, accessVectorDigest: 'd' }) },
    { name: 'a stage whose id array holds an ObjectId', visible: true, stage: (p) => ({ id: ['x', revisionIdOf(9102)], pageId: p, accessVectorDigest: 'd' }) },
    {
      name: 'a stage whose pageId array holds the page',
      visible: true,
      stage: (p) => ({ id: revisionIdOf(9103), pageId: [pageIdOf(902), p], accessVectorDigest: 'd' }),
    },
    { name: 'a stage whose digest array holds a string', visible: true, stage: (p) => ({ id: revisionIdOf(9104), pageId: p, accessVectorDigest: [3, 'd'] }) },
    { name: 'a stage that is an array with one valid element', visible: true, stage: (p) => [{ id: revisionIdOf(9105), pageId: p, accessVectorDigest: 'd' }] },
  ];
  for (const variant of variants) {
    for (const slot of ['revision', 'currentRevision'] as const) {
      const target = revisionIdOf(revisionSeq++);
      const good = revisionIdOf(revisionSeq++);
      const pageId = addPage(slot === 'revision' ? target : good, slot === 'revision' ? good : target);
      const base = addRevision(pageId, 1);
      addRevision(pageId, 2, { authorizationStage: variant.stage(pageId) }, target);
      addRevision(pageId, 3, { authorizationStage: stageOf(pageId, revisionIdOf(9200)) }, good);
      reachability.push({
        name: `${variant.name} behind the ${slot} pointer`,
        pageId,
        visible: variant.visible ? [good, target, base] : [good, base],
      });
    }
  }

  // Rows created in the same instant: descending id decides.
  const ties = (() => {
    const pageId = addPage(null, null);
    const ids = [1, 2, 3, 4].map(() => addRevision(pageId, 30));
    return { pageId, expected: [...ids].reverse() };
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
    const pathOf = (id: Types.ObjectId) => revisions.find((r) => r._id.equals(id))!.path;
    const userJson = (u: RawUser) => ({
      id: u._id.toString(),
      username: u.username,
      ...('name' in u ? { name: u.name } : {}),
      email: u.email,
      ...(u.image === undefined ? {} : { image: u.image }),
      createdAt: (u.createdAt as Date).toISOString(),
    });
    const row = (id: Types.ObjectId, seconds: number, rest: Record<string, unknown>) => ({
      id: id.toString(),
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

  const range = (items: ReadonlyArray<{ _id: Types.ObjectId }>) => [items[0]._id, items[items.length - 1]._id] as const;
  const sorted = (items: ReadonlyArray<{ _id: Types.ObjectId }>) => [...items].sort((x, y) => x._id.toString().localeCompare(y._id.toString()));
  return {
    users,
    pages,
    revisions,
    actorId: actor._id,
    missingPageId: pageIdOf(999),
    reachability,
    ties,
    projection,
    idRanges: {
      page: range(sorted(pages)),
      // The deliberately sparse ids (stage ids, canonical rows) all stay within the b2 prefix.
      revision: [new Types.ObjectId('b2' + '0'.repeat(22)), new Types.ObjectId('b2' + 'f'.repeat(22))],
      user: [userIdOf(0), userIdOf(0xfff)],
    },
  };
}

// --- the in-memory evaluation -------------------------------------------------------------------------------------

/** The values a dotted path reaches in a document, the way a query reads it: through arrays at every step. */
const valuesAt = (doc: unknown, dotted: string): unknown[] => {
  let current: unknown[] = [doc];
  for (const key of dotted.split('.')) {
    const next: unknown[] = [];
    for (const value of current) {
      const holders = Array.isArray(value) ? value : [value];
      for (const holder of holders) {
        if (holder && typeof holder === 'object' && !(holder instanceof Types.ObjectId) && key in holder) next.push((holder as Record<string, unknown>)[key]);
      }
    }
    current = next;
  }
  // A final array matches as itself or through any element.
  return current.flatMap((value) => (Array.isArray(value) ? [value, ...value] : [value]));
};

const sameId = (a: unknown, b: Types.ObjectId): boolean => a instanceof Types.ObjectId && a.equals(b);

const isReachable = (doc: RawRevision, page: RawPage): boolean => {
  if (!valuesAt(doc, 'page').some((value) => sameId(value, page._id))) return false;
  if (!('authorizationStage' in doc)) return true;
  const canonical = [page.revision, page.currentRevision].filter((id): id is Types.ObjectId => id !== null);
  return (
    canonical.some((id) => id.equals(doc._id)) &&
    valuesAt(doc, 'authorizationStage.id').some((value) => value instanceof Types.ObjectId) &&
    valuesAt(doc, 'authorizationStage.pageId').some((value) => sameId(value, page._id)) &&
    valuesAt(doc, 'authorizationStage.accessVectorDigest').some((value) => typeof value === 'string')
  );
};

const toUser = (raw: RawUser): RevisionListUser => ({
  id: raw._id.toString(),
  username: raw.username,
  ...('name' in raw ? { name: raw.name as string | null } : {}),
  email: raw.email,
  image: raw.image as string | undefined,
  createdAt: raw.createdAt as Date,
});

export function createInMemoryRevisionListAuthorization(fixture: RevisionListFixture): AuthorizeRevisionList {
  const userOf = (ref: unknown): RevisionListUser | undefined => {
    const found = fixture.users.find((user) => sameId(ref, user._id));
    return found ? toUser(found) : undefined;
  };
  return async ({ pageId, actorId }) => {
    const page = fixture.pages.find((candidate) => candidate._id.toString() === pageId);
    if (!page || actorId !== fixture.actorId.toString()) return { kind: 'hidden' };
    return {
      kind: 'allowed',
      repository: {
        listReachableRevisions: async ({ offset, limit }) => {
          const matched = fixture.revisions.filter((doc) => isReachable(doc, page));
          const sorted = [...matched].sort(
            (x, y) => (y.createdAt as Date).valueOf() - (x.createdAt as Date).valueOf() || y._id.toString().localeCompare(x._id.toString()),
          );
          const window = sorted.slice(offset, offset + limit + 1);
          const hasNext = window.length > limit;
          const rows = window.slice(0, limit).map((doc): RevisionListRow => {
            const savedBy = userOf(doc.savedBy);
            const contributors = Array.isArray(doc.contributors)
              ? doc.contributors.map(userOf).filter((user): user is RevisionListUser => user !== undefined)
              : undefined;
            return {
              id: doc._id.toString(),
              path: doc.path as string,
              author: userOf(doc.author) ?? null,
              ...(savedBy ? { savedBy } : {}),
              ...(contributors ? { contributors } : {}),
              ...(doc.editVia === undefined ? {} : { editVia: doc.editVia as string | null }),
              createdAt: doc.createdAt as Date,
              contentType: doc.contentType as string | null | undefined,
            };
          });
          return { rows, hasNext };
        },
      },
    };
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

    const repositoryFor = async (pageId: Types.ObjectId) => {
      const result = await harness.authorize({ pageId: pageId.toString(), actorId: fixture.actorId.toString() });
      if (result.kind !== 'allowed') throw new Error(`fixture page ${pageId} was not allowed`);
      return result.repository;
    };
    const idsOf = (rows: readonly RevisionListRow[]) => rows.map((row) => row.id);

    it('hides a page that does not exist', async () => {
      expect(await harness.authorize({ pageId: fixture.missingPageId.toString(), actorId: fixture.actorId.toString() })).toEqual({ kind: 'hidden' });
    });

    it('keeps only reachable rows before applying the window', async () => {
      for (const scenario of fixture.reachability) {
        const repository = await repositoryFor(scenario.pageId);
        const expected = scenario.visible.map((id) => id.toString());
        // Every window over the visible rows, including the one whose raw lookahead row is not reachable.
        for (const [offset, limit] of [
          [0, 200],
          [0, expected.length],
          [0, 1],
          [1, 2],
          [expected.length, 3],
        ] as const) {
          const page = await repository.listReachableRevisions({ offset, limit });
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
      const repository = await repositoryFor(fixture.ties.pageId);
      const expected = fixture.ties.expected.map((id) => id.toString());
      for (let offset = 0; offset < expected.length; offset++) {
        const page = await repository.listReachableRevisions({ offset, limit: 1 });
        expect({ offset, ids: idsOf(page.rows), hasNext: page.hasNext }).toEqual({ offset, ids: [expected[offset]], hasNext: offset < expected.length - 1 });
      }
    });

    it('preserves missing users and optional historical fields', async () => {
      const repository = await repositoryFor(fixture.projection.pageId);
      const page = await repository.listReachableRevisions({ offset: 0, limit: 200 });
      expect(page.hasNext).toBe(false);
      expect(json(page.rows)).toStrictEqual(fixture.projection.expected);
      // JSON cannot tell an absent `name` from an undefined one, so the missing key is asserted on the rows themselves.
      const withoutName = page.rows.flatMap((row) => [row.author, row.savedBy, ...(row.contributors ?? [])]).filter((user) => user?.username === 'rl-b');
      expect(withoutName.length).toBeGreaterThan(0);
      for (const user of withoutName) expect(user && 'name' in user).toBe(false);
    });
  });
}
