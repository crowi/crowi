/**
 * One set of fixtures and expectations for the page list repository port (`PageRepository`) and the user/like/seen
 * operations the user page lists add, run against in-memory fakes in a unit project and against the Mongoose adapters
 * in an integration project. This file imports no Crowi, Mongo driver or Hono code: every id is a lowercase 24-digit
 * hex string and a harness converts them to its storage representation. Paths are unique to this fixture, so a
 * real-database harness shares the collection with other suites without crossing them.
 */
import type { LikeRepository } from 'src/repository/like-repository';
import type { PageChildDescendantRow, PageListResult, PageListRowSource, PageRepository } from 'src/repository/page-repository';
import type { SeenRepository } from 'src/repository/seen-repository';
import type { UserRepository } from 'src/repository/user-repository';
import type { PageListReadScope } from 'src/service/page-list-read-scope';
import { fixtureId } from 'src/test/revision-list-repository-contract';

const userIdOf = (n: number) => fixtureId('d4', n);
const pageIdOf = (n: number) => fixtureId('e5', n);
const policyIdOf = (n: number) => fixtureId('e6', n);
const relationIdOf = (n: number) => fixtureId('f7', n);
const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds));

export const USER_STATUS = { registered: 1, active: 2, suspended: 3, deleted: 4, invited: 5 } as const;

export const PAGE_LIST_USERS = {
  alice: userIdOf(1),
  bob: userIdOf(2),
  carol: userIdOf(3),
  dave: userIdOf(4),
  deleted: userIdOf(5),
  nobody: userIdOf(6),
} as const;

export const PAGE_LIST_PAGES = {
  a: pageIdOf(1),
  b: pageIdOf(2),
  note: pageIdOf(3),
  secret: pageIdOf(4),
  shared: pageIdOf(5),
  draft: pageIdOf(6),
  stub: pageIdOf(7),
  deep: pageIdOf(8),
  upper: pageIdOf(9),
  longer: pageIdOf(10),
  self: pageIdOf(11),
  trashed: pageIdOf(12),
  dotted: pageIdOf(13),
  lookalike: pageIdOf(14),
  unliked: pageIdOf(15),
  missing: pageIdOf(99),
} as const;

const POLICY = { open: policyIdOf(1), private: policyIdOf(2), other: policyIdOf(3) } as const;

export const PAGE_LIST_PREFIX = '/user/plc-alice/';
export const PAGE_LIST_DOTTED_PREFIX = '/user/plc-a.c/';

export type RawPageListUser = Readonly<{
  _id: string;
  username: string;
  name: string;
  email: string;
  image: string | null;
  introduction: string;
  admin: boolean;
  status: number;
  createdAt: Date;
}>;

export type RawPageListPage = Readonly<{
  _id: string;
  path: string;
  creator: string;
  lastUpdateUser: string | null;
  grant: number;
  grantedUsers: readonly string[];
  status: string | null;
  redirectTo: string | null;
  effectiveAccessPolicyId: string;
  accessGeneration: number;
  accessPolicyTransition: null;
  commentCount: number;
  /** The stored string (the model's getter parses it). */
  extended: string;
  createdAt: Date;
  updatedAt: Date;
  contentType: 'markdown';
}>;

export type RawPageListRelation = Readonly<{ _id: string; page: string; user: string }>;

type ListCase = Readonly<{
  name: string;
  list: 'creator' | 'subpages';
  /** The creator id, or the path prefix. */
  target: string;
  scope: PageListReadScope;
  window: Readonly<{ limit: number; offset: number }>;
  expected: readonly string[];
  total: number;
}>;

type PathListOrder = Readonly<{ sort: 'updatedAt' | 'createdAt' | 'path'; order: 'asc' | 'desc' }>;
type PathListCase = Readonly<{
  name: string;
  list: 'path' | 'readable';
  /** The path (a `path` list) or the literal prefix (a `readable` list, where undefined means every readable Page). */
  target: string | undefined;
  scope: PageListReadScope;
  window: Readonly<{ limit: number; offset: number }> & PathListOrder;
  excludeIds: readonly string[];
  expected: readonly string[];
  total: number;
}>;

export type PageListFixture = Readonly<{
  users: readonly RawPageListUser[];
  pages: readonly RawPageListPage[];
  likes: readonly RawPageListRelation[];
  seen: readonly RawPageListRelation[];
  cases: readonly ListCase[];
  pathCases: readonly PathListCase[];
  ids: Readonly<{ users: readonly string[]; pages: readonly string[]; likes: readonly string[]; seen: readonly string[] }>;
}>;

const user = (n: number, username: string, status: number): RawPageListUser => ({
  _id: userIdOf(n),
  username,
  name: `Name of ${username}`,
  email: `${username}@plc.example.test`,
  image: null,
  introduction: '',
  admin: false,
  status,
  createdAt: at(n),
});

type PageSeed = Partial<Omit<RawPageListPage, '_id' | 'path' | 'creator' | 'createdAt'>> &
  Pick<RawPageListPage, 'path' | 'creator'> & { createdAtSeconds: number };

const page = (id: string, seed: PageSeed): RawPageListPage => ({
  _id: id,
  path: seed.path,
  creator: seed.creator,
  lastUpdateUser: seed.lastUpdateUser ?? seed.creator,
  grant: seed.grant ?? 1,
  grantedUsers: seed.grantedUsers ?? [],
  status: seed.status === undefined ? 'published' : seed.status,
  redirectTo: seed.redirectTo ?? null,
  effectiveAccessPolicyId: seed.effectiveAccessPolicyId ?? POLICY.open,
  accessGeneration: 0,
  accessPolicyTransition: null,
  commentCount: seed.commentCount ?? 0,
  extended: seed.extended ?? '{}',
  createdAt: at(seed.createdAtSeconds),
  updatedAt: at(seed.createdAtSeconds + 1),
  contentType: 'markdown',
});

const legacy = (actorId: string, lifecycle: 'live' | 'any' = 'live'): PageListReadScope => ({ kind: 'legacy', authority: 'legacy', actorId, lifecycle });
const model = (actorId: string, allowedPolicyIds: readonly string[], allowedClaims: readonly { pageId: string; policyId: string }[]): PageListReadScope => ({
  kind: 'model',
  authority: 'model',
  actorId,
  lifecycle: 'live',
  allowedPolicyIds,
  allowedClaims,
});
const denied = (actorId: string, authority: 'legacy' | 'model'): PageListReadScope => ({ kind: 'denied', authority, actorId, lifecycle: 'live' });

export function pageListFixture(): PageListFixture {
  const { alice, bob, carol, dave, deleted, nobody } = PAGE_LIST_USERS;
  const P = PAGE_LIST_PAGES;
  const users = [
    user(1, 'plc-alice', USER_STATUS.active),
    user(2, 'plc-bob', USER_STATUS.active),
    user(3, 'plc-carol', USER_STATUS.suspended),
    user(4, 'plc-dave', USER_STATUS.registered),
    user(5, 'plc-deleted', USER_STATUS.deleted),
  ];
  const pages = [
    page(P.a, { path: `${PAGE_LIST_PREFIX}a`, creator: alice, lastUpdateUser: bob, createdAtSeconds: 10, extended: '{"k":1}', commentCount: 2 }),
    // A legacy row: no status, and a last editor whose user row is gone.
    page(P.b, { path: `${PAGE_LIST_PREFIX}b`, creator: alice, lastUpdateUser: nobody, status: null, createdAtSeconds: 20 }),
    page(P.note, { path: '/plc-notes/alice', creator: alice, lastUpdateUser: deleted, createdAtSeconds: 30 }),
    page(P.secret, {
      path: `${PAGE_LIST_PREFIX}secret`,
      creator: alice,
      grant: 4,
      grantedUsers: [alice],
      effectiveAccessPolicyId: POLICY.private,
      createdAtSeconds: 40,
    }),
    page(P.shared, {
      path: `${PAGE_LIST_PREFIX}shared`,
      creator: alice,
      grant: 2,
      grantedUsers: [alice, bob],
      effectiveAccessPolicyId: POLICY.private,
      createdAtSeconds: 50,
    }),
    page(P.draft, { path: `${PAGE_LIST_PREFIX}draft`, creator: alice, status: 'draft', createdAtSeconds: 60 }),
    page(P.stub, { path: `${PAGE_LIST_PREFIX}stub`, creator: alice, redirectTo: '/plc-notes/alice', createdAtSeconds: 70 }),
    page(P.deep, { path: `${PAGE_LIST_PREFIX}deep/er`, creator: bob, effectiveAccessPolicyId: POLICY.other, createdAtSeconds: 80 }),
    page(P.upper, { path: '/user/plc-Alice/x', creator: bob, createdAtSeconds: 81 }),
    page(P.longer, { path: '/user/plc-alicex/y', creator: bob, createdAtSeconds: 82 }),
    page(P.self, { path: PAGE_LIST_PREFIX, creator: bob, createdAtSeconds: 83 }),
    page(P.trashed, { path: `${PAGE_LIST_PREFIX}trashed`, creator: alice, status: 'deleted', createdAtSeconds: 90 }),
    page(P.dotted, { path: `${PAGE_LIST_DOTTED_PREFIX}one`, creator: bob, createdAtSeconds: 91 }),
    page(P.lookalike, { path: '/user/plc-abc/two', creator: bob, createdAtSeconds: 92 }),
  ];
  const likes: RawPageListRelation[] = [
    { _id: relationIdOf(1), page: P.a, user: bob },
    { _id: relationIdOf(2), page: P.a, user: alice },
    { _id: relationIdOf(3), page: P.b, user: carol },
  ];
  const seen: RawPageListRelation[] = [
    { _id: relationIdOf(11), page: P.a, user: bob },
    { _id: relationIdOf(12), page: P.a, user: alice },
    { _id: relationIdOf(13), page: P.a, user: carol },
    { _id: relationIdOf(14), page: P.b, user: bob },
  ];
  const bobModel = model(bob, [POLICY.open], [{ pageId: P.secret, policyId: POLICY.private }]);
  const cases: ListCase[] = [
    // Creator list. Another viewer sees only public rows under the legacy rule: not the owner/restricted pages, drafts or trash.
    {
      name: 'creator, legacy viewer who is not the creator',
      list: 'creator',
      target: alice,
      scope: legacy(bob),
      window: { limit: 50, offset: 0 },
      expected: [P.note, P.b, P.a],
      total: 3,
    },
    {
      name: 'creator, window inside the result',
      list: 'creator',
      target: alice,
      scope: legacy(bob),
      window: { limit: 2, offset: 1 },
      expected: [P.b, P.a],
      total: 3,
    },
    {
      name: 'creator, a zero limit means the default window',
      list: 'creator',
      target: alice,
      scope: legacy(bob),
      window: { limit: 0, offset: 0 },
      expected: [P.note, P.b, P.a],
      total: 3,
    },
    {
      name: 'creator, the creator herself sees own drafts and restricted pages, not trash',
      list: 'creator',
      target: alice,
      scope: legacy(alice),
      window: { limit: 50, offset: 0 },
      expected: [P.draft, P.shared, P.secret, P.note, P.b, P.a],
      total: 6,
    },
    // The creator list has its own status rule (published, legacy and the creator's own drafts), whatever the lifecycle.
    {
      name: 'creator, any lifecycle still leaves trash out',
      list: 'creator',
      target: alice,
      scope: legacy(alice, 'any'),
      window: { limit: 50, offset: 0 },
      expected: [P.draft, P.shared, P.secret, P.note, P.b, P.a],
      total: 6,
    },
    {
      name: 'creator, model viewer reads by policy and claim, with no grant rule',
      list: 'creator',
      target: alice,
      scope: bobModel,
      window: { limit: 50, offset: 0 },
      expected: [P.secret, P.note, P.b, P.a],
      total: 4,
    },
    {
      name: 'creator, model scope with empty sets',
      list: 'creator',
      target: alice,
      scope: model(bob, [], []),
      window: { limit: 50, offset: 0 },
      expected: [],
      total: 0,
    },
    {
      name: 'creator, denied legacy scope',
      list: 'creator',
      target: alice,
      scope: denied(bob, 'legacy'),
      window: { limit: 50, offset: 0 },
      expected: [],
      total: 0,
    },
    {
      name: 'creator, denied model scope',
      list: 'creator',
      target: alice,
      scope: denied(bob, 'model'),
      window: { limit: 50, offset: 0 },
      expected: [],
      total: 0,
    },
    {
      name: 'creator, offset past the end keeps the total',
      list: 'creator',
      target: alice,
      scope: legacy(bob),
      window: { limit: 50, offset: 10 },
      expected: [],
      total: 3,
    },
    // Subpages: literal case-sensitive prefix, the prefix itself and redirect stubs excluded, any creator, ordered by path.
    {
      name: 'subpages, legacy viewer',
      list: 'subpages',
      target: PAGE_LIST_PREFIX,
      scope: legacy(bob),
      window: { limit: 30, offset: 0 },
      expected: [P.a, P.b, P.deep, P.shared],
      total: 4,
    },
    {
      name: 'subpages, the owner sees own drafts and restricted pages',
      list: 'subpages',
      target: PAGE_LIST_PREFIX,
      scope: legacy(alice),
      window: { limit: 30, offset: 0 },
      expected: [P.a, P.b, P.deep, P.draft, P.secret, P.shared],
      total: 6,
    },
    {
      name: 'subpages, any lifecycle adds trash',
      list: 'subpages',
      target: PAGE_LIST_PREFIX,
      scope: legacy(alice, 'any'),
      window: { limit: 30, offset: 0 },
      expected: [P.a, P.b, P.deep, P.draft, P.secret, P.shared, P.trashed],
      total: 7,
    },
    {
      name: 'subpages, window',
      list: 'subpages',
      target: PAGE_LIST_PREFIX,
      scope: legacy(alice),
      window: { limit: 2, offset: 2 },
      expected: [P.deep, P.draft],
      total: 6,
    },
    {
      name: 'subpages, model viewer',
      list: 'subpages',
      target: PAGE_LIST_PREFIX,
      scope: bobModel,
      window: { limit: 30, offset: 0 },
      expected: [P.a, P.b, P.secret],
      total: 3,
    },
    {
      name: 'subpages, a prefix with a dot is not a pattern',
      list: 'subpages',
      target: PAGE_LIST_DOTTED_PREFIX,
      scope: legacy(bob),
      window: { limit: 30, offset: 0 },
      expected: [P.dotted],
      total: 1,
    },
    {
      name: 'subpages, denied scope',
      list: 'subpages',
      target: PAGE_LIST_PREFIX,
      scope: denied(bob, 'model'),
      window: { limit: 30, offset: 0 },
      expected: [],
      total: 0,
    },
    {
      name: 'subpages, empty model scope',
      list: 'subpages',
      target: PAGE_LIST_PREFIX,
      scope: model(bob, [], []),
      window: { limit: 30, offset: 0 },
      expected: [],
      total: 0,
    },
  ];
  const byPath: PathListOrder = { sort: 'path', order: 'asc' };
  const wide = { limit: 50, offset: 0, ...byPath };
  const alicePrefix = PAGE_LIST_PREFIX;
  const pathCases: PathListCase[] = [
    {
      name: 'path with a trailing slash takes the path itself and what is under it, never a longer sibling',
      list: 'path',
      target: alicePrefix,
      scope: legacy(bob),
      window: wide,
      excludeIds: [],
      expected: [P.self, P.a, P.b, P.deep, P.shared],
      total: 5,
    },
    {
      name: 'path without a trailing slash is a literal prefix, case-sensitive',
      list: 'path',
      target: '/user/plc-alice',
      scope: legacy(bob),
      window: wide,
      excludeIds: [],
      expected: [P.self, P.a, P.b, P.deep, P.shared, P.longer],
      total: 6,
    },
    {
      name: 'path with a dot is not a pattern',
      list: 'path',
      target: PAGE_LIST_DOTTED_PREFIX,
      scope: legacy(bob),
      window: wide,
      excludeIds: [],
      expected: [P.dotted],
      total: 1,
    },
    {
      name: 'path excludes the given ids from the rows and the total before the window',
      list: 'path',
      target: alicePrefix,
      scope: legacy(bob),
      window: { limit: 2, offset: 1, ...byPath },
      excludeIds: [P.self, P.deep],
      expected: [P.b, P.shared],
      total: 3,
    },
    {
      name: 'path descending order and window',
      list: 'path',
      target: alicePrefix,
      scope: legacy(bob),
      window: { limit: 2, offset: 1, sort: 'path', order: 'desc' },
      excludeIds: [],
      expected: [P.deep, P.b],
      total: 5,
    },
    {
      name: 'path by createdAt',
      list: 'path',
      target: alicePrefix,
      scope: legacy(bob),
      window: { limit: 50, offset: 0, sort: 'createdAt', order: 'desc' },
      excludeIds: [],
      expected: [P.self, P.deep, P.shared, P.b, P.a],
      total: 5,
    },
    {
      name: 'path with a zero limit is not limited',
      list: 'path',
      target: alicePrefix,
      scope: legacy(bob),
      window: { limit: 0, offset: 0, ...byPath },
      excludeIds: [],
      expected: [P.self, P.a, P.b, P.deep, P.shared],
      total: 5,
    },
    {
      name: 'path, any lifecycle adds trash and the actor own draft, never a redirect stub',
      list: 'path',
      target: alicePrefix,
      scope: legacy(alice, 'any'),
      window: wide,
      excludeIds: [],
      expected: [P.self, P.a, P.b, P.deep, P.draft, P.secret, P.shared, P.trashed],
      total: 8,
    },
    {
      name: 'path, model viewer reads by policy and claim',
      list: 'path',
      target: alicePrefix,
      scope: bobModel,
      window: wide,
      excludeIds: [],
      expected: [P.self, P.a, P.b, P.secret],
      total: 4,
    },
    {
      name: 'path, denied and empty scopes list nothing',
      list: 'path',
      target: alicePrefix,
      scope: denied(bob, 'model'),
      window: wide,
      excludeIds: [],
      expected: [],
      total: 0,
    },
    {
      name: 'readable lists every readable Page',
      list: 'readable',
      target: undefined,
      scope: legacy(bob),
      window: wide,
      excludeIds: [],
      expected: [P.note, P.upper, P.dotted, P.lookalike, P.self, P.a, P.b, P.deep, P.shared, P.longer],
      total: 10,
    },
    {
      name: 'readable narrows by a literal prefix, with no trailing-slash twin',
      list: 'readable',
      target: '/user/plc-alice',
      scope: legacy(bob),
      window: wide,
      excludeIds: [],
      expected: [P.self, P.a, P.b, P.deep, P.shared, P.longer],
      total: 6,
    },
    {
      name: 'readable prefix with a dot is not a pattern',
      list: 'readable',
      target: '/user/plc-a.c',
      scope: legacy(bob),
      window: wide,
      excludeIds: [],
      expected: [P.dotted],
      total: 1,
    },
    {
      name: 'readable excludes the given ids from the rows and the total',
      list: 'readable',
      target: alicePrefix,
      scope: legacy(bob),
      window: wide,
      excludeIds: [P.a],
      expected: [P.self, P.b, P.deep, P.shared],
      total: 4,
    },
    {
      name: 'readable, any lifecycle adds trash and the actor own draft',
      list: 'readable',
      target: alicePrefix,
      scope: legacy(alice, 'any'),
      window: wide,
      excludeIds: [],
      expected: [P.self, P.a, P.b, P.deep, P.draft, P.secret, P.shared, P.trashed],
      total: 8,
    },
    {
      name: 'readable, model viewer reads by policy and claim',
      list: 'readable',
      target: alicePrefix,
      scope: bobModel,
      window: wide,
      excludeIds: [],
      expected: [P.self, P.a, P.b, P.secret],
      total: 4,
    },
    {
      name: 'readable, denied scope lists nothing',
      list: 'readable',
      target: undefined,
      scope: denied(bob, 'legacy'),
      window: wide,
      excludeIds: [],
      expected: [],
      total: 0,
    },
  ];
  return {
    users,
    pages,
    likes,
    seen,
    cases,
    pathCases,
    ids: {
      users: users.map((row) => row._id),
      pages: pages.map((row) => row._id),
      likes: likes.map((row) => row._id),
      seen: seen.map((row) => row._id),
    },
  };
}

/** A row reduced to what the contract compares across implementations. */
const project = (row: PageListRowSource, withExtended: boolean) => ({
  id: row.id,
  path: row.path,
  creator: row.creator === null ? null : { id: row.creator.id, status: row.creator.status },
  lastUpdateUser: row.lastUpdateUser === null ? null : { id: row.lastUpdateUser.id, status: row.lastUpdateUser.status },
  commentCount: row.commentCount,
  createdAt: row.createdAt === undefined || row.createdAt === null ? null : new Date(row.createdAt).toISOString(),
  ...(withExtended ? { extended: row.extended } : {}),
});

/** `storedUpdaterRefOf` is the value the harness stored for a fixture's last editor id: the id itself, or what storage turns it into. */
export type PageListHarness<R> = Readonly<{ repository: R; cleanup: () => Promise<void>; storedUpdaterRefOf?: (fixtureValue: string | null) => unknown }>;
type Maker<R> = (fixture: PageListFixture) => Promise<PageListHarness<R>>;

const sortBy = <T>(rows: readonly T[], compare: (a: T, b: T) => number): T[] => [...rows].sort(compare);

const createInMemoryPageReaders = (fixture: PageListFixture) => {
  const author = (id: string | null) => {
    const row = fixture.users.find((candidate) => candidate._id === id);
    return row
      ? { id: row._id, username: row.username, name: row.name, email: row.email, image: row.image, createdAt: row.createdAt, status: row.status }
      : null;
  };
  const rowOf = (raw: RawPageListPage, withExtended: boolean): PageListRowSource => ({
    id: raw._id,
    path: raw.path,
    redirectTo: raw.redirectTo,
    status: raw.status,
    grant: raw.grant,
    creator: author(raw.creator),
    lastUpdateUser: author(raw.lastUpdateUser),
    commentCount: raw.commentCount,
    ...(withExtended ? { extended: JSON.parse(raw.extended) as unknown } : {}),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    contentType: raw.contentType,
  });
  const lifecycleOf = (raw: RawPageListPage, scope: PageListReadScope): boolean => {
    if (raw.status === 'draft') return raw.creator === scope.actorId;
    const allowed = scope.lifecycle === 'live' ? [null, 'published'] : [null, 'published', 'deleted', 'wip', 'deprecated'];
    return allowed.includes(raw.status);
  };
  const readable = (raw: RawPageListPage, scope: PageListReadScope): boolean => {
    if (raw.redirectTo !== null || scope.kind === 'denied' || !lifecycleOf(raw, scope)) return false;
    if (scope.kind === 'legacy') {
      return raw.grant === 1 || raw.creator === scope.actorId || raw.grantedUsers.includes(scope.actorId);
    }
    return (
      scope.allowedPolicyIds.includes(raw.effectiveAccessPolicyId) ||
      scope.allowedClaims.some((claim) => claim.pageId === raw._id && claim.policyId === raw.effectiveAccessPolicyId)
    );
  };
  return { rowOf, readable };
};

export function createInMemoryPageRepository(fixture: PageListFixture): Pick<PageRepository, 'listByCreator' | 'listSubpagesByUserNamespace'> {
  const { rowOf, readable } = createInMemoryPageReaders(fixture);
  const window = <T>(rows: readonly T[], { limit, offset }: { limit: number; offset: number }): T[] => rows.slice(offset, offset + limit);

  return {
    listByCreator: async (creatorId, scope, win) => {
      const matching = fixture.pages.filter(
        (raw) =>
          raw.creator === creatorId &&
          readable(raw, scope) &&
          (raw.status === null || raw.status === 'published' || raw.status === 'draft') &&
          (scope.kind !== 'legacy' || scope.actorId === creatorId || raw.grant === 1),
      );
      const ordered = sortBy(matching, (a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      return { rows: window(ordered, { limit: win.limit || 50, offset: win.offset || 0 }).map((raw) => rowOf(raw, true)), total: ordered.length };
    },
    listSubpagesByUserNamespace: async (prefix, scope, win) => {
      const matching = fixture.pages.filter((raw) => raw.path.startsWith(prefix) && raw.path !== prefix && readable(raw, scope));
      const ordered = sortBy(matching, (a, b) => (a.path === b.path ? a._id.localeCompare(b._id) : a.path < b.path ? -1 : 1));
      return { rows: window(ordered, win).map((raw) => rowOf(raw, false)), total: ordered.length };
    },
  };
}

export function createInMemoryPathListRepository(fixture: PageListFixture): Pick<PageRepository, 'listByPath' | 'listReadable'> {
  const readers = createInMemoryPageReaders(fixture);
  const order = (rows: readonly RawPageListPage[], { sort, order: direction }: PathListOrder): RawPageListPage[] => {
    const key = (raw: RawPageListPage): string | number => (sort === 'path' ? raw.path : raw[sort].getTime());
    return sortBy(rows, (a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0) * (direction === 'asc' ? 1 : -1));
  };
  const run = (matching: readonly RawPageListPage[], scope: PageListReadScope, options: Parameters<PageRepository['listByPath']>[2]): PageListResult => {
    const eligible = matching.filter((raw) => readers.readable(raw, scope) && !options.excludeIds.includes(raw._id));
    const ordered = order(eligible, options);
    const rows = (options.limit === 0 ? ordered.slice(options.offset) : ordered.slice(options.offset, options.offset + options.limit)).map((raw) =>
      readers.rowOf(raw, true),
    );
    return { rows, total: ordered.length };
  };
  return {
    listByPath: async (path, scope, options) => {
      const twin = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : null;
      return run(
        fixture.pages.filter((raw) => raw.path.startsWith(path) || raw.path === twin),
        scope,
        options,
      );
    },
    listReadable: async (prefix, scope, options) =>
      run(
        fixture.pages.filter((raw) => prefix === undefined || raw.path.startsWith(prefix)),
        scope,
        options,
      ),
  };
}

type UserPageListRelations = Readonly<{
  users: Pick<UserRepository, 'findByUsername'>;
  likes: Pick<LikeRepository, 'countByPageIds' | 'findLikedPageIds'>;
  seen: Pick<SeenRepository, 'countByPageIds'>;
}>;

export function createInMemoryUserPageListRelations(fixture: PageListFixture): UserPageListRelations {
  const countBy = (rows: readonly RawPageListRelation[], pageIds: readonly string[]): ReadonlyMap<string, number> => {
    const counts = new Map<string, number>();
    for (const row of rows) if (pageIds.includes(row.page)) counts.set(row.page, (counts.get(row.page) ?? 0) + 1);
    return counts;
  };
  return {
    users: {
      findByUsername: async (username) => {
        const row = fixture.users.find((candidate) => candidate.username === username);
        return row
          ? {
              id: row._id,
              username: row.username,
              name: row.name,
              email: row.email,
              image: row.image,
              introduction: row.introduction,
              createdAt: row.createdAt,
              admin: row.admin,
              status: row.status,
            }
          : null;
      },
    },
    likes: {
      countByPageIds: async (pageIds) => countBy(fixture.likes, pageIds),
      findLikedPageIds: async (pageIds, actorId) =>
        new Set(fixture.likes.filter((row) => row.user === actorId && pageIds.includes(row.page)).map((row) => row.page)),
    },
    seen: { countByPageIds: async (pageIds) => countBy(fixture.seen, pageIds) },
  };
}

type HarnessView<R> = { fixture: PageListFixture; repository: R; storedUpdaterRefOf: (fixtureValue: string | null) => unknown };

const withHarness = <R>(name: string, kind: string, makeHarness: Maker<R>, body: (get: () => HarnessView<R>) => void): void => {
  describe(`${name} (${kind} contract)`, () => {
    const fixture = pageListFixture();
    let harness: PageListHarness<R>;
    beforeAll(async () => {
      harness = await makeHarness(fixture);
    });
    afterAll(async () => {
      await harness?.cleanup();
    });
    body(() => ({ fixture, repository: harness.repository, storedUpdaterRefOf: harness.storedUpdaterRefOf ?? ((value) => value) }));
  });
};

export function describePageRepositoryContract(name: string, makeHarness: Maker<Pick<PageRepository, 'listByCreator' | 'listSubpagesByUserNamespace'>>): void {
  withHarness(name, 'page list repository', makeHarness, (get) => {
    const fixtureCases = pageListFixture().cases;
    it.each(fixtureCases.map((listCase) => [listCase.name, listCase.name] as const))('%s', async (caseName) => {
      const { fixture, repository } = get();
      const listCase = fixture.cases.find((candidate) => candidate.name === caseName);
      if (!listCase) throw new Error(`no case named ${caseName}`);
      const result =
        listCase.list === 'creator'
          ? await repository.listByCreator(listCase.target, listCase.scope, listCase.window)
          : await repository.listSubpagesByUserNamespace(listCase.target, listCase.scope, listCase.window);
      expect({ ids: result.rows.map((row) => row.id), total: result.total }).toEqual({ ids: listCase.expected, total: listCase.total });
    });

    it('returns the authors as plain rows: a missing user is null, a deleted one keeps its status, and the stored extended value is parsed', async () => {
      const { repository } = get();
      const P = PAGE_LIST_PAGES;
      const U = PAGE_LIST_USERS;
      const { rows } = await repository.listByCreator(
        U.alice,
        { kind: 'legacy', authority: 'legacy', actorId: U.bob, lifecycle: 'live' },
        { limit: 50, offset: 0 },
      );
      const byId = new Map(rows.map((row) => [row.id, project(row, true)]));
      expect(byId.get(P.a)).toEqual({
        id: P.a,
        path: `${PAGE_LIST_PREFIX}a`,
        creator: { id: U.alice, status: USER_STATUS.active },
        lastUpdateUser: { id: U.bob, status: USER_STATUS.active },
        commentCount: 2,
        createdAt: at(10).toISOString(),
        extended: { k: 1 },
      });
      expect(byId.get(P.b)?.lastUpdateUser).toBeNull();
      expect(byId.get(P.note)?.lastUpdateUser).toEqual({ id: U.deleted, status: USER_STATUS.deleted });
    });

    it('lists subpages without the creator-only fields and with the author of each row', async () => {
      const { repository } = get();
      const U = PAGE_LIST_USERS;
      const { rows } = await repository.listSubpagesByUserNamespace(
        PAGE_LIST_PREFIX,
        { kind: 'legacy', authority: 'legacy', actorId: U.bob, lifecycle: 'live' },
        { limit: 30, offset: 0 },
      );
      expect(rows.map((row) => project(row, false).creator?.id)).toEqual([U.alice, U.alice, U.bob, U.alice]);
      expect(rows.every((row) => row.revision === undefined)).toBe(true);
    });
  });
}

export function describeUserPageListRelationsContract(name: string, makeHarness: Maker<UserPageListRelations>): void {
  withHarness(name, 'user page list relations', makeHarness, (get) => {
    it('finds a user by the exact username whatever the status', async () => {
      const { repository } = get();
      for (const [username, status] of [
        ['plc-alice', USER_STATUS.active],
        ['plc-carol', USER_STATUS.suspended],
        ['plc-dave', USER_STATUS.registered],
        ['plc-deleted', USER_STATUS.deleted],
      ] as const) {
        expect(await repository.users.findByUsername(username)).toMatchObject({ username, status });
      }
      expect((await repository.users.findByUsername('plc-bob'))?.id).toBe(PAGE_LIST_USERS.bob);
    });

    it('does not find a user by another case or a prefix', async () => {
      const { repository } = get();
      expect(await repository.users.findByUsername('PLC-ALICE')).toBeNull();
      expect(await repository.users.findByUsername('plc-ali')).toBeNull();
      expect(await repository.users.findByUsername('plc-nobody')).toBeNull();
    });

    it('counts likes and seen users per page, leaving a page with none out', async () => {
      const { repository } = get();
      const P = PAGE_LIST_PAGES;
      const ids = [P.a, P.b, P.unliked, P.missing];
      expect(Object.fromEntries(await repository.likes.countByPageIds(ids))).toEqual({ [P.a]: 2, [P.b]: 1 });
      expect(Object.fromEntries(await repository.seen.countByPageIds(ids))).toEqual({ [P.a]: 3, [P.b]: 1 });
    });

    it('answers a count and a like lookup for no pages with nothing', async () => {
      const { repository } = get();
      expect((await repository.likes.countByPageIds([])).size).toBe(0);
      expect((await repository.seen.countByPageIds([])).size).toBe(0);
      expect((await repository.likes.findLikedPageIds([], PAGE_LIST_USERS.bob)).size).toBe(0);
    });

    it('lists only the pages the actor has liked', async () => {
      const { repository } = get();
      const P = PAGE_LIST_PAGES;
      const ids = [P.a, P.b, P.unliked];
      expect([...(await repository.likes.findLikedPageIds(ids, PAGE_LIST_USERS.bob))]).toEqual([P.a]);
      expect([...(await repository.likes.findLikedPageIds(ids, PAGE_LIST_USERS.carol))]).toEqual([P.b]);
      expect((await repository.likes.findLikedPageIds(ids, PAGE_LIST_USERS.dave)).size).toBe(0);
    });
  });
}

export function describePathListRepositoryContract(name: string, makeHarness: Maker<Pick<PageRepository, 'listByPath' | 'listReadable'>>): void {
  withHarness(name, 'path list repository', makeHarness, (get) => {
    const names = pageListFixture().pathCases.map((listCase) => listCase.name);
    it.each(names)('%s', async (caseName) => {
      const { fixture, repository } = get();
      const listCase = fixture.pathCases.find((candidate) => candidate.name === caseName);
      if (!listCase) throw new Error(`no case named ${caseName}`);
      const options = { ...listCase.window, excludeIds: listCase.excludeIds };
      const result =
        listCase.list === 'path'
          ? await repository.listByPath(listCase.target as string, listCase.scope, options)
          : await repository.listReadable(listCase.target, listCase.scope, options);
      expect({ ids: result.rows.map((row) => row.id), total: result.total }).toEqual({ ids: listCase.expected, total: listCase.total });
    });
  });
}

const sortedIds = (rows: readonly { id: string }[]): string[] => rows.map((row) => row.id).sort();
const sortedOf = (ids: readonly string[]): string[] => [...ids].sort();

/** The sidebar scan: every readable Page below a literal prefix, in no promised order, as stored values. */
export function createInMemoryChildPageRepository(fixture: PageListFixture, storedUpdaterRefOf: (value: string | null) => unknown = (value) => value) {
  const { readable } = createInMemoryPageReaders(fixture);
  const repository: Pick<PageRepository, 'listChildDescendants'> = {
    listChildDescendants: async (prefix, scope) => {
      if (scope.lifecycle !== 'live') throw new Error('a child scan reads live pages only');
      return fixture.pages
        .filter((raw) => raw.path.startsWith(prefix) && readable(raw, scope))
        .map(
          (raw): PageChildDescendantRow =>
            Object.freeze({
              id: raw._id,
              path: raw.path,
              status: raw.status,
              contentType: raw.contentType,
              storedUpdatedAt: raw.updatedAt,
              storedUpdaterRef: storedUpdaterRefOf(raw.lastUpdateUser),
            }),
        );
    },
  };
  return repository;
}

/** The completion scan: readable Pages whose path contains the query (case-insensitively), capped as the real one is. */
export function createInMemoryPageAutocompleteRepository(fixture: PageListFixture): Pick<PageRepository, 'findAutocompleteCandidates'> {
  const { readable } = createInMemoryPageReaders(fixture);
  return {
    findAutocompleteCandidates: async (q, anchor, scope) => {
      if (scope.lifecycle !== 'live') throw new Error('a completion reads live pages only');
      const needle = q.toLowerCase();
      return fixture.pages
        .filter((raw) => {
          const path = raw.path.toLowerCase();
          return (anchor === 'prefix' ? path.startsWith(needle) : path.includes(needle)) && readable(raw, scope);
        })
        .slice(0, 200)
        .map((raw) => Object.freeze({ id: raw._id, path: raw.path, storedUpdatedAt: raw.updatedAt }));
    },
  };
}

/** The users the sidebar shows as last editors, whatever their status. */
export function createInMemoryPageChildUpdaterRepository(fixture: PageListFixture): Pick<UserRepository, 'findPageChildUpdatersByIds'> {
  return {
    findPageChildUpdatersByIds: async (ids) =>
      fixture.users
        .filter((row) => ids.includes(row._id))
        .map((row) => ({
          id: row._id,
          username: row.username,
          name: row.name,
          email: row.email,
          image: row.image,
          createdAt: row.createdAt,
          status: row.status,
        })),
  };
}

const childScan = () => {
  const { alice, bob } = PAGE_LIST_USERS;
  const P = PAGE_LIST_PAGES;
  return [
    {
      name: 'legacy viewer reads the public rows below the prefix, the prefix itself included',
      scope: legacy(bob),
      prefix: PAGE_LIST_PREFIX,
      expected: [P.self, P.a, P.b, P.deep, P.shared],
    },
    {
      name: 'the owner also reads own draft and restricted rows',
      scope: legacy(alice),
      prefix: PAGE_LIST_PREFIX,
      expected: [P.self, P.a, P.b, P.deep, P.draft, P.secret, P.shared],
    },
    {
      name: 'a model viewer reads by policy and claim',
      scope: model(bob, [POLICY.open], [{ pageId: P.secret, policyId: POLICY.private }]),
      prefix: PAGE_LIST_PREFIX,
      expected: [P.self, P.a, P.b, P.secret],
    },
    { name: 'a denied scope reads nothing', scope: denied(bob, 'legacy'), prefix: PAGE_LIST_PREFIX, expected: [] },
    { name: 'a model scope with empty sets reads nothing', scope: model(bob, [], []), prefix: PAGE_LIST_PREFIX, expected: [] },
    { name: 'the prefix is literal: a dot is not a wildcard', scope: legacy(bob), prefix: PAGE_LIST_DOTTED_PREFIX, expected: [P.dotted] },
    { name: 'the prefix is case-sensitive', scope: legacy(bob), prefix: '/user/plc-ALICE/', expected: [] },
  ] as const;
};

export function describeChildPageRepositoryContract(name: string, makeHarness: Maker<Pick<PageRepository, 'listChildDescendants'>>): void {
  withHarness(name, 'child page repository', makeHarness, (get) => {
    it.each(childScan().map((scan) => [scan.name] as const))('%s', async (caseName) => {
      const { repository } = get();
      const scan = childScan().find((candidate) => candidate.name === caseName);
      if (!scan) throw new Error(`no case named ${caseName}`);
      expect(sortedIds(await repository.listChildDescendants(scan.prefix, scan.scope))).toEqual(sortedOf(scan.expected));
    });

    it('returns each row as frozen plain values with the stored time and editor passed through unchanged', async () => {
      const { fixture, repository, storedUpdaterRefOf } = get();
      const rows = await repository.listChildDescendants(PAGE_LIST_PREFIX, legacy(PAGE_LIST_USERS.alice));
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        const raw = fixture.pages.find((candidate) => candidate._id === row.id);
        expect(Object.isFrozen(row)).toBe(true);
        expect(row).toEqual({
          id: raw?._id,
          path: raw?.path,
          status: raw?.status,
          contentType: 'markdown',
          storedUpdatedAt: raw?.updatedAt,
          storedUpdaterRef: storedUpdaterRefOf(raw?.lastUpdateUser ?? null),
        });
      }
      // A legacy row has no status.
      expect(rows.find((row) => row.id === PAGE_LIST_PAGES.b)?.status).toBeNull();
    });

    it('refuses a scope that is not live', async () => {
      const { repository } = get();
      await expect(repository.listChildDescendants(PAGE_LIST_PREFIX, legacy(PAGE_LIST_USERS.bob, 'any'))).rejects.toThrow();
    });
  });
}

export function describePageAutocompleteRepositoryContract(name: string, makeHarness: Maker<Pick<PageRepository, 'findAutocompleteCandidates'>>): void {
  withHarness(name, 'page autocomplete repository', makeHarness, (get) => {
    const { bob, alice } = PAGE_LIST_USERS;
    const P = PAGE_LIST_PAGES;
    // The upper-case twin matches because the match ignores case; the longer name does not share the slash.
    const aliceSet = [P.self, P.a, P.b, P.deep, P.shared, P.upper];
    const cases = [
      { name: 'a prefix match is literal and case-insensitive', q: PAGE_LIST_PREFIX, anchor: 'prefix', scope: legacy(bob), expected: aliceSet },
      {
        name: 'a substring match finds the same rows for a path-leading query',
        q: PAGE_LIST_PREFIX,
        anchor: 'substring',
        scope: legacy(bob),
        expected: aliceSet,
      },
      { name: 'a substring match finds a name inside a path', q: 'plc-alice/deep', anchor: 'substring', scope: legacy(bob), expected: [P.deep] },
      { name: 'a prefix match does not find a name inside a path', q: 'plc-alice/deep', anchor: 'prefix', scope: legacy(bob), expected: [] },
      { name: 'a dot is not a wildcard', q: 'plc-a.c', anchor: 'substring', scope: legacy(bob), expected: [P.dotted] },
      {
        name: 'the owner also finds own draft and restricted rows',
        q: PAGE_LIST_PREFIX,
        anchor: 'prefix',
        scope: legacy(alice),
        expected: [P.self, P.a, P.b, P.deep, P.draft, P.secret, P.shared, P.upper],
      },
      { name: 'a denied scope finds nothing', q: PAGE_LIST_PREFIX, anchor: 'prefix', scope: denied(bob, 'model'), expected: [] },
    ] as const;
    it.each(cases.map((candidate) => [candidate.name] as const))('%s', async (caseName) => {
      const { repository } = get();
      const found = cases.find((candidate) => candidate.name === caseName);
      if (!found) throw new Error(`no case named ${caseName}`);
      expect(sortedIds(await repository.findAutocompleteCandidates(found.q, found.anchor, found.scope))).toEqual(sortedOf(found.expected));
    });

    it('returns each candidate as frozen plain values with the stored time unchanged', async () => {
      const { fixture, repository } = get();
      const rows = await repository.findAutocompleteCandidates(PAGE_LIST_PREFIX, 'prefix', legacy(bob));
      for (const row of rows) {
        const raw = fixture.pages.find((candidate) => candidate._id === row.id);
        expect(Object.isFrozen(row)).toBe(true);
        expect(row).toEqual({ id: raw?._id, path: raw?.path, storedUpdatedAt: raw?.updatedAt });
      }
    });

    it('refuses a scope that is not live', async () => {
      const { repository } = get();
      await expect(repository.findAutocompleteCandidates('x', 'prefix', legacy(bob, 'any'))).rejects.toThrow();
    });
  });
}

export function describePageChildUpdaterRepositoryContract(name: string, makeHarness: Maker<Pick<UserRepository, 'findPageChildUpdatersByIds'>>): void {
  withHarness(name, 'page child updater repository', makeHarness, (get) => {
    it('finds every user whatever the status as the plain values the response mapper reads', async () => {
      const { fixture, repository } = get();
      const U = PAGE_LIST_USERS;
      const found = await repository.findPageChildUpdatersByIds([U.alice, U.bob, U.carol, U.dave, U.deleted]);
      expect(sortedIds(found)).toEqual(sortedOf([U.alice, U.bob, U.carol, U.dave, U.deleted]));
      for (const row of found) {
        const raw = fixture.users.find((candidate) => candidate._id === row.id);
        expect(row).toEqual({
          id: raw?._id,
          username: raw?.username,
          name: raw?.name,
          email: raw?.email,
          image: raw?.image,
          createdAt: raw?.createdAt,
          status: raw?.status,
        });
      }
    });

    it('leaves a missing user out and answers no ids with nothing', async () => {
      const { repository } = get();
      expect(sortedIds(await repository.findPageChildUpdatersByIds([PAGE_LIST_USERS.nobody, PAGE_LIST_USERS.bob]))).toEqual([PAGE_LIST_USERS.bob]);
      expect(await repository.findPageChildUpdatersByIds([])).toEqual([]);
    });
  });
}
