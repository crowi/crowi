/**
 * One set of fixtures and expectations for the detail half of the revision repository port (`findOwnerPageId`,
 * `findReachable`, `findManyReachable`), run against the in-memory fake in a unit project and against the real
 * Mongoose adapter in an integration project. Like the list contract this file imports no Crowi, Mongo driver or
 * Hono code: ids are lowercase 24-digit hex strings that a harness converts to its storage representation.
 */
import type { RevisionDetailRow, RevisionReadScope, RevisionRepository } from 'src/repository/revision-repository';
import { fixtureId } from 'src/test/revision-list-repository-contract';

// A prefix range of its own, so the list and detail fixtures never share a row.
const pageIdOf = (n: number) => fixtureId('a5', n);
const revisionIdOf = (n: number) => fixtureId('b5', n);
const userIdOf = (n: number) => fixtureId('c5', n);
const at = (seconds: number) => new Date(Date.UTC(2026, 2, 1, 0, 0, seconds));

export type DetailRawUser = Readonly<{
  _id: string;
  username: string;
  name: string;
  email: string;
  image: string;
  createdAt: Date;
  status: number;
}>;
export type DetailRawPage = Readonly<{ _id: string; path: string; revision: string | null; currentRevision: string | null }>;
export type DetailRawRevision = Readonly<Record<string, unknown> & { _id: string; body: string; path: string }>;

export type RevisionDetailContractFixture = Readonly<{
  users: readonly DetailRawUser[];
  pages: readonly DetailRawPage[];
  revisions: readonly DetailRawRevision[];
  pageId: string;
  ids: Readonly<{
    committed: string;
    tieLow: string;
    tieHigh: string;
    canonicalA: string;
    canonicalB: string;
    nonCanonicalStaged: string;
    otherPage: string;
    ownerless: string;
    missing: string;
  }>;
  /** What the owner's authorization handed over: the page and its two canonical pointers. */
  scope: RevisionReadScope;
  expected: Readonly<Record<string, RevisionDetailRow>>;
  /** Every id the fixture creates lies in these closed ranges, so a harness can clean up without touching other rows. */
  idRanges: Readonly<{ revision: readonly [string, string]; user: readonly [string, string] }>;
}>;

export type RevisionDetailContractHarness = Readonly<{
  repository: Pick<RevisionRepository, 'findOwnerPageId' | 'findReachable' | 'findManyReachable'>;
  cleanup: () => Promise<void>;
}>;

const stageOf = (pageId: string, id: string) => ({ id, pageId, accessVectorDigest: 'digest' });

export function revisionDetailFixture(): RevisionDetailContractFixture {
  const pageId = pageIdOf(1);
  const otherPageId = pageIdOf(2);
  const user: DetailRawUser = {
    _id: userIdOf(1),
    username: 'detail-author',
    name: 'Detail Author',
    email: 'detail-author@example.com',
    image: 'https://img.example.com/detail.png',
    createdAt: at(0),
    status: 1,
  };
  const ids = {
    committed: revisionIdOf(1),
    tieLow: revisionIdOf(2),
    tieHigh: revisionIdOf(3),
    canonicalA: revisionIdOf(4),
    canonicalB: revisionIdOf(5),
    nonCanonicalStaged: revisionIdOf(6),
    otherPage: revisionIdOf(7),
    ownerless: revisionIdOf(8),
    missing: revisionIdOf(9),
  };
  const meta = { toc: [{ level: 1, text: 'Title', anchorId: 'title' }], wikiLinks: [], mentions: [], codeBlockLanguages: ['ts'] };
  const ast = { type: 'root', children: [{ type: 'paragraph', children: [] }] };
  const row = (id: string, rest: Record<string, unknown>): DetailRawRevision =>
    ({
      _id: id,
      path: '/revision-detail-contract/page',
      body: `body of ${id.slice(-2)}`,
      format: 'markdown',
      ...rest,
    }) as DetailRawRevision;

  const revisions: DetailRawRevision[] = [
    row(ids.committed, {
      page: pageId,
      createdAt: at(10),
      author: user._id,
      editVia: 'web',
      contentType: 'markdown',
      meta,
      renderedAst: ast,
      rendererVersion: '1.2.3',
    }),
    row(ids.tieLow, { page: pageId, createdAt: at(20) }),
    row(ids.tieHigh, { page: pageId, createdAt: at(20) }),
    row(ids.canonicalA, { page: pageId, createdAt: at(30), author: userIdOf(99), authorizationStage: stageOf(pageId, revisionIdOf(900)) }),
    row(ids.canonicalB, { page: pageId, createdAt: at(40), authorizationStage: stageOf(pageId, revisionIdOf(901)) }),
    row(ids.nonCanonicalStaged, { page: pageId, createdAt: at(50), authorizationStage: stageOf(pageId, revisionIdOf(902)) }),
    row(ids.otherPage, { page: otherPageId, createdAt: at(60) }),
    row(ids.ownerless, { createdAt: at(70) }),
  ];

  const expectedRow = (id: string, rest: Partial<RevisionDetailRow>): RevisionDetailRow => {
    const raw = revisions.find((r) => r._id === id) as DetailRawRevision;
    return { id, path: raw.path, body: raw.body, format: 'markdown', author: null, createdAt: raw.createdAt as Date, ...rest };
  };
  const author = {
    id: user._id,
    username: user.username,
    name: user.name,
    email: user.email,
    image: user.image,
    createdAt: user.createdAt,
    status: user.status,
  };

  return {
    users: [user],
    pages: [
      { _id: pageId, path: '/revision-detail-contract/page', revision: ids.canonicalA, currentRevision: ids.canonicalB },
      { _id: otherPageId, path: '/revision-detail-contract/other', revision: null, currentRevision: null },
    ],
    revisions,
    pageId,
    ids,
    scope: { pageId, canonicalRevisionIds: [ids.canonicalA, ids.canonicalB] },
    expected: {
      [ids.committed]: expectedRow(ids.committed, { author, editVia: 'web', contentType: 'markdown', meta, renderedAst: ast, rendererVersion: '1.2.3' }),
      [ids.tieLow]: expectedRow(ids.tieLow, {}),
      [ids.tieHigh]: expectedRow(ids.tieHigh, {}),
      [ids.canonicalA]: expectedRow(ids.canonicalA, {}),
      [ids.canonicalB]: expectedRow(ids.canonicalB, {}),
    },
    idRanges: { revision: [revisionIdOf(0), `b5${'f'.repeat(22)}`], user: [userIdOf(0), userIdOf(0xfff)] },
  };
}

// --- the in-memory evaluation -------------------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const isReachable = (doc: DetailRawRevision, scope: RevisionReadScope): boolean => {
  if (doc.page !== scope.pageId) return false;
  if (!('authorizationStage' in doc)) return true;
  const stage = doc.authorizationStage;
  return scope.canonicalRevisionIds.includes(doc._id) && isRecord(stage) && stage.pageId === scope.pageId && typeof stage.accessVectorDigest === 'string';
};

const byDateThenId = (x: DetailRawRevision, y: DetailRawRevision): number => {
  const dx = (x.createdAt as Date).valueOf();
  const dy = (y.createdAt as Date).valueOf();
  return dx !== dy ? dy - dx : x._id < y._id ? 1 : -1;
};

export function createInMemoryRevisionDetailRepository(fixture: RevisionDetailContractFixture): RevisionDetailContractHarness['repository'] {
  const toRow = (doc: DetailRawRevision): RevisionDetailRow => {
    const user = fixture.users.find((candidate) => candidate._id === doc.author);
    return {
      id: doc._id,
      path: doc.path,
      body: doc.body,
      format: doc.format as string,
      author: user
        ? { id: user._id, username: user.username, name: user.name, email: user.email, image: user.image, createdAt: user.createdAt, status: user.status }
        : null,
      editVia: doc.editVia as string | undefined,
      createdAt: doc.createdAt as Date,
      contentType: doc.contentType as string | undefined,
      meta: doc.meta as RevisionDetailRow['meta'],
      renderedAst: doc.renderedAst,
      rendererVersion: doc.rendererVersion as string | undefined,
    };
  };
  return {
    findOwnerPageId: async (ids) => {
      const unique = [...new Set(ids)];
      if (unique.length === 0) return null;
      const docs = unique.map((id) => fixture.revisions.find((doc) => doc._id === id));
      const owners = new Set(docs.map((doc) => (doc && typeof doc.page === 'string' ? doc.page : null)));
      const [owner] = owners;
      return owners.size === 1 && owner !== null ? owner : null;
    },
    findReachable: async (scope, id) => {
      const doc = fixture.revisions.find((candidate) => candidate._id === id && isReachable(candidate, scope));
      return doc ? toRow(doc) : null;
    },
    findManyReachable: async (scope, ids) => {
      const unique = [...new Set(ids)];
      const docs = fixture.revisions.filter((doc) => unique.includes(doc._id) && isReachable(doc, scope)).sort(byDateThenId);
      return docs.length === unique.length ? docs.map(toRow) : null;
    },
  };
}

// --- the shared cases ---------------------------------------------------------------------------------------------

export function describeRevisionDetailRepositoryContract(
  name: string,
  makeHarness: (fixture: RevisionDetailContractFixture) => Promise<RevisionDetailContractHarness>,
): void {
  describe(`${name} (revision detail repository contract)`, () => {
    const fixture = revisionDetailFixture();
    const { ids, scope, pageId } = fixture;
    let harness: RevisionDetailContractHarness;

    beforeAll(async () => {
      harness = await makeHarness(fixture);
    });
    afterAll(async () => {
      await harness?.cleanup();
    });

    it('finds only a common owner for all unique ids', async () => {
      const owner = (list: readonly string[]) => harness.repository.findOwnerPageId(list);
      expect(await owner([ids.committed])).toBe(pageId);
      expect(await owner([ids.committed, ids.committed, ids.tieHigh, ids.canonicalA])).toBe(pageId);
      expect(await owner([ids.committed, ids.otherPage])).toBeNull();
      expect(await owner([ids.committed, ids.missing])).toBeNull();
      expect(await owner([ids.ownerless])).toBeNull();
      expect(await owner([ids.missing])).toBeNull();
      expect(await owner([])).toBeNull();
    });

    it('reads one reachable row under the supplied scope', async () => {
      const read = (target: RevisionReadScope, id: string) => harness.repository.findReachable(target, id);
      for (const id of [ids.committed, ids.canonicalA, ids.canonicalB]) expect((await read(scope, id))?.id).toBe(id);
      for (const id of [ids.nonCanonicalStaged, ids.otherPage, ids.ownerless, ids.missing]) expect(await read(scope, id)).toBeNull();
      // Pointers that moved after the authorization are not adopted: with none canonical only committed rows remain.
      const noPointers = { pageId, canonicalRevisionIds: [] };
      expect(await read(noPointers, ids.canonicalA)).toBeNull();
      expect((await read(noPointers, ids.committed))?.id).toBe(ids.committed);
      expect(await read({ pageId: pageIdOf(2), canonicalRevisionIds: [] }, ids.committed)).toBeNull();
    });

    it('returns every reachable unique row in descending order or null', async () => {
      const many = (list: readonly string[]) => harness.repository.findManyReachable(scope, list);
      const idsOf = (rows: readonly RevisionDetailRow[] | null) => rows?.map((row) => row.id) ?? null;
      expect(idsOf(await many([ids.committed, ids.canonicalB, ids.tieLow, ids.tieHigh, ids.committed]))).toEqual([
        ids.canonicalB,
        ids.tieHigh,
        ids.tieLow,
        ids.committed,
      ]);
      expect(await many([ids.committed, ids.nonCanonicalStaged])).toBeNull();
      expect(await many([ids.committed, ids.otherPage])).toBeNull();
      expect(await many([ids.committed, ids.missing])).toBeNull();
      expect(await many([])).toEqual([]);
    });

    it('preserves plain detail fields and missing authors', async () => {
      const rows = await harness.repository.findManyReachable(scope, Object.keys(fixture.expected));
      expect(rows).toHaveLength(Object.keys(fixture.expected).length);
      for (const row of rows ?? []) expect(row).toEqual(fixture.expected[row.id]);
      expect(await harness.repository.findReachable(scope, ids.canonicalA)).toEqual(fixture.expected[ids.canonicalA]);
    });
  });
}
