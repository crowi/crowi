/**
 * One set of fixtures and expectations for the page relation repository ports (seen, like, watcher, user, activity,
 * comment), run against in-memory fakes in a unit project and against the Mongoose adapters in an integration
 * project. This file imports no Crowi, Mongo driver or Hono code: every id is a lowercase 24-digit hex string and a
 * harness converts them to its storage representation.
 */
import type { ActivityReference, ActivityRepository, PageCommentActivitySubject, PageLikeActivityRow } from 'src/repository/activity-repository';
import type { BookmarkCandidate, BookmarkRepository } from 'src/repository/bookmark-repository';
import type { CommentPostInsert, CommentRepository, CommentWriteReference, PageCommentRow } from 'src/repository/comment-repository';
import type { LikeRepository, LikeRow } from 'src/repository/like-repository';
import type { SeenRepository } from 'src/repository/seen-repository';
import type { UserRepository } from 'src/repository/user-repository';
import type { WatcherRepository } from 'src/repository/watcher-repository';
import { fixtureId } from 'src/test/revision-list-repository-contract';

export const USER_STATUS = { registered: 1, active: 2, suspended: 3, deleted: 4, invited: 5 } as const;
const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds));

type Id = string;
export type RawUser = Readonly<{
  _id: Id;
  username: string;
  name: string;
  email: string;
  image: string | null;
  introduction: string;
  admin: boolean;
  status: number;
  createdAt: Date;
}>;
export type RawBookmark = Readonly<{ _id: Id; page: Id; user: Id; createdAt: Date }>;
export type RawSeen = Readonly<{ _id: Id; page: Id; user: Id }>;
/** A `createdAt` that is absent from the object is stored absent. */
export type RawLike = Readonly<{ _id: Id; page: Id; user: Id; createdAt?: Date | null }>;
export type RawWatcher = Readonly<{ _id: Id; user: Id; target: Id; targetModel: 'Page'; status: string }>;
export type RawActivity = Readonly<{ _id: Id; user: Id; target: Id; targetModel: 'Page'; action: string; createdAt?: Date | null | 0 | '' }>;
export type RawComment = Readonly<{
  _id: Id;
  page: Id;
  revision: Id;
  creator?: Id;
  comment: string;
  commentPosition?: number;
  createdAt: Date;
}>;

export type PageRelationsFixture = Readonly<{
  pages: Readonly<{ seen: Id; emptySeen: Id; like: Id; emptyLike: Id; watch: Id; other: Id; comment: Id; emptyComment: Id; deleted: Id; private: Id }>;
  /** The pages that exist as stored rows: `like`, `other` and `private`. `deleted` is named by likes and bookmarks but has no row. */
  storedPages: readonly Id[];
  /** The stored pages that are not public, so a bookmark of one is stored but never listed. */
  nonPublicPages: readonly Id[];
  bookmarks: readonly RawBookmark[];
  users: Readonly<{ first: Id; second: Id; third: Id; suspended: Id; deleted: Id; invited: Id; missing: Id; stranger: Id }>;
  userRows: readonly RawUser[];
  seen: readonly RawSeen[];
  likes: readonly RawLike[];
  watchers: readonly RawWatcher[];
  activities: readonly RawActivity[];
  comments: readonly RawComment[];
  /** Ids this fixture creates per collection, so a harness can clean up exactly its own rows. */
  ids: Readonly<{
    users: readonly Id[];
    seen: readonly Id[];
    likes: readonly Id[];
    watchers: readonly Id[];
    activities: readonly Id[];
    comments: readonly Id[];
    bookmarks: readonly Id[];
  }>;
}>;

export type RepositoryHarness<R> = Readonly<{ repository: R; cleanup: () => Promise<void> }>;

export function pageRelationsFixture(): PageRelationsFixture {
  const pageId = (n: number) => fixtureId('a5', n);
  const userId = (n: number) => fixtureId('c5', n);
  const rowId = (n: number) => fixtureId('d5', n);
  const pages = {
    seen: pageId(1),
    emptySeen: pageId(2),
    like: pageId(3),
    emptyLike: pageId(4),
    watch: pageId(5),
    other: pageId(6),
    comment: pageId(7),
    emptyComment: pageId(8),
    deleted: pageId(9),
    private: pageId(10),
  } as const;
  const users = {
    first: userId(1),
    second: userId(2),
    third: userId(3),
    suspended: userId(4),
    deleted: userId(5),
    invited: userId(6),
    missing: userId(7),
    stranger: userId(8),
  } as const;
  const user = (id: Id, tag: string, status: number, seconds: number): RawUser => ({
    _id: id,
    username: `rel-${tag}`,
    name: `Rel ${tag}`,
    email: `rel-${tag}@example.com`,
    image: null,
    introduction: '',
    admin: false,
    status,
    createdAt: at(seconds),
  });
  // Distinct creation times (no ties), so the newest-first order is fully determined.
  const userRows = [
    user(users.first, 'first', USER_STATUS.active, 10),
    user(users.second, 'second', USER_STATUS.active, 30),
    user(users.third, 'third', USER_STATUS.active, 20),
    user(users.suspended, 'suspended', USER_STATUS.suspended, 40),
    user(users.deleted, 'deleted', USER_STATUS.deleted, 50),
    user(users.invited, 'invited', USER_STATUS.invited, 60),
  ];

  // Stored in an order that differs from the ascending `_id` order.
  const seen: RawSeen[] = [
    { _id: rowId(3), page: pages.seen, user: users.first },
    { _id: rowId(1), page: pages.seen, user: users.second },
    { _id: rowId(2), page: pages.seen, user: users.suspended },
    { _id: rowId(4), page: pages.seen, user: users.missing },
    { _id: rowId(5), page: pages.other, user: users.third },
  ];

  const likes: RawLike[] = [
    { _id: rowId(11), page: pages.like, user: users.first, createdAt: at(100) },
    { _id: rowId(12), page: pages.like, user: users.second, createdAt: null },
    { _id: rowId(13), page: pages.like, user: users.third },
    { _id: rowId(14), page: pages.like, user: users.suspended, createdAt: at(50) },
    { _id: rowId(15), page: pages.other, user: users.first, createdAt: at(1) },
    { _id: rowId(16), page: pages.deleted, user: users.first, createdAt: at(2) },
  ];

  const bookmarks: RawBookmark[] = [
    // Distinct times, so the newest-first order of one user's bookmarks is fully determined.
    { _id: rowId(51), page: pages.like, user: users.first, createdAt: at(10) },
    { _id: rowId(52), page: pages.other, user: users.first, createdAt: at(30) },
    { _id: rowId(53), page: pages.deleted, user: users.first, createdAt: at(20) },
    { _id: rowId(54), page: pages.like, user: users.second, createdAt: at(5) },
    { _id: rowId(55), page: pages.private, user: users.first, createdAt: at(40) },
  ];

  const watchers: RawWatcher[] = [
    { _id: rowId(21), user: users.first, target: pages.watch, targetModel: 'Page', status: 'WATCH' },
    { _id: rowId(22), user: users.second, target: pages.watch, targetModel: 'Page', status: 'IGNORE' },
    { _id: rowId(23), user: users.third, target: pages.watch, targetModel: 'Page', status: 'UNKNOWN' },
    { _id: rowId(24), user: users.first, target: pages.other, targetModel: 'Page', status: 'IGNORE' },
    { _id: rowId(25), user: users.second, target: pages.other, targetModel: 'Page', status: 'WATCH' },
  ];

  const activity = (n: number, user: Id, page: Id, action: string, createdAt?: Date | null | 0 | ''): RawActivity => ({
    _id: rowId(n),
    user,
    target: page,
    targetModel: 'Page',
    action,
    ...(createdAt === undefined ? {} : { createdAt }),
  });
  const activities: RawActivity[] = [
    activity(31, users.second, pages.like, 'LIKE', at(200)),
    activity(32, users.second, pages.like, 'LIKE', at(300)),
    activity(33, users.third, pages.like, 'LIKE', 0),
    activity(34, users.third, pages.like, 'LIKE'),
    activity(35, users.second, pages.like, 'BOOKMARK', at(400)),
    activity(36, users.second, pages.other, 'LIKE', at(500)),
    activity(37, users.first, pages.like, 'LIKE', at(600)),
  ];

  const comment = (n: number, seconds: number, creator: Id | undefined, extra: Partial<RawComment> = {}): RawComment => ({
    _id: rowId(40 + n),
    page: pages.comment,
    revision: fixtureId('b5', n),
    ...(creator === undefined ? {} : { creator }),
    comment: `comment ${n}`,
    createdAt: at(seconds),
    ...extra,
  });
  const comments: RawComment[] = [
    comment(1, 1, users.first, { commentPosition: 3 }),
    comment(2, 2, users.suspended),
    comment(3, 3, users.deleted),
    comment(4, 4, undefined),
    comment(5, 5, users.missing),
    comment(6, 6, users.second),
    { ...comment(7, 7, users.first), page: pages.other },
  ];

  return {
    pages,
    users,
    storedPages: [pages.like, pages.other, pages.private],
    nonPublicPages: [pages.private],
    bookmarks,
    userRows,
    seen,
    likes,
    watchers,
    activities,
    comments,
    ids: {
      users: userRows.map((row) => row._id),
      seen: seen.map((row) => row._id),
      likes: likes.map((row) => row._id),
      watchers: watchers.map((row) => row._id),
      activities: activities.map((row) => row._id),
      comments: comments.map((row) => row._id),
      bookmarks: bookmarks.map((row) => row._id),
    },
  };
}

const sortBy = <T>(rows: readonly T[], key: (row: T) => string): T[] => [...rows].sort((a, b) => key(a).localeCompare(key(b)));

export function createInMemorySeenRepository(fixture: PageRelationsFixture): Pick<SeenRepository, 'listUserIdsByPageId'> {
  return {
    listUserIdsByPageId: async (pageId) =>
      sortBy(
        fixture.seen.filter((row) => row.page === pageId),
        (row) => row._id,
      ).map((row) => row.user),
  };
}

export function createInMemoryLikeRepository(fixture: PageRelationsFixture): Pick<LikeRepository, 'listByPageId' | 'countByUserId'> {
  return {
    countByUserId: async (userId) => fixture.likes.filter((row) => row.user === userId && fixture.storedPages.includes(row.page)).length,
    listByPageId: async (pageId) => fixture.likes.filter((row) => row.page === pageId).map((row) => ({ userId: row.user, createdAt: row.createdAt ?? null })),
  };
}

export function createInMemoryWatcherRepository(fixture: PageRelationsFixture): Pick<WatcherRepository, 'isWatching'> {
  return {
    isWatching: async ({ pageId, userId }) => fixture.watchers.some((row) => row.target === pageId && row.user === userId && row.status === 'WATCH'),
  };
}

const toProfileRow = (row: RawUser) => ({
  id: row._id,
  username: row.username,
  name: row.name,
  email: row.email,
  image: row.image,
  introduction: row.introduction,
  createdAt: row.createdAt,
  admin: row.admin,
  status: row.status,
});

export function createInMemoryUserRepository(fixture: PageRelationsFixture): Pick<UserRepository, 'findActiveByIds' | 'findById'> {
  return {
    findById: async (id) => {
      const row = fixture.userRows.find((candidate) => candidate._id === id);
      return row ? toProfileRow(row) : null;
    },
    findActiveByIds: async (ids) =>
      fixture.userRows
        .filter((row) => ids.includes(row._id) && row.status === USER_STATUS.active)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .map(toProfileRow),
  };
}

export function createInMemoryBookmarkRepository(fixture: PageRelationsFixture): BookmarkRepository {
  const located = new WeakMap<BookmarkCandidate, RawBookmark>();
  return {
    countByUserId: async (userId) => fixture.bookmarks.filter((row) => row.user === userId).length,
    locateWindowByUser: async ({ ownerId, window }) => {
      const offset = window.offset || 0;
      const stored = fixture.bookmarks
        .filter((row) => row.user === ownerId)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(offset, offset + (window.limit || 50));
      return stored
        .filter((row) => fixture.storedPages.includes(row.page))
        .map((row) => {
          const candidate: BookmarkCandidate = { pageId: row.page };
          located.set(candidate, row);
          return candidate;
        });
    },
    completeReadable: async (authorized) =>
      authorized.flatMap((candidate) => {
        const row = located.get(candidate);
        if (!row) throw new Error('Unknown bookmark candidate');
        if (fixture.nonPublicPages.includes(row.page)) return [];
        return [
          {
            id: row._id,
            user: { kind: 'reference' as const, value: row.user },
            createdAt: row.createdAt,
            page: { id: row.page, path: `/relations-contract-${row.page}`, creator: null, lastUpdateUser: null },
          },
        ];
      }),
  };
}

export function createInMemoryActivityRepository(fixture: PageRelationsFixture): Pick<ActivityRepository, 'listPageLikeTimestamps'> {
  return {
    listPageLikeTimestamps: async (pageId, userIds) =>
      fixture.activities
        .filter((row) => row.target === pageId && row.action === 'LIKE' && userIds.includes(row.user))
        .map((row) => ({ userId: row.user, createdAt: row.createdAt ? row.createdAt : null })),
  };
}

export function createInMemoryCommentRepository(fixture: PageRelationsFixture): Pick<CommentRepository, 'listByPageId' | 'countByCreatorId'> {
  return {
    countByCreatorId: async (creatorId) => fixture.comments.filter((row) => row.creator === creatorId).length,
    listByPageId: async (pageId) =>
      fixture.comments
        .filter((row) => row.page === pageId)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .map((row): PageCommentRow => {
          const creator = fixture.userRows.find((candidate) => candidate._id === row.creator);
          return {
            id: row._id,
            pageId: row.page,
            revisionId: row.revision,
            creator: creator
              ? {
                  kind: 'user',
                  user: {
                    id: creator._id,
                    username: creator.username,
                    name: creator.name,
                    email: creator.email,
                    image: creator.image,
                    createdAt: creator.createdAt,
                    status: creator.status,
                  },
                }
              : { kind: 'none' },
            comment: row.comment,
            ...(row.commentPosition === undefined ? {} : { commentPosition: row.commentPosition }),
            createdAt: row.createdAt,
          };
        }),
  };
}

type Maker<R> = (fixture: PageRelationsFixture) => Promise<RepositoryHarness<R>>;

const withHarness = <R>(
  name: string,
  kind: string,
  makeHarness: Maker<R>,
  body: (get: () => { fixture: PageRelationsFixture; repository: R }) => void,
): void => {
  describe(`${name} (${kind} repository contract)`, () => {
    const fixture = pageRelationsFixture();
    let harness: RepositoryHarness<R>;
    beforeAll(async () => {
      harness = await makeHarness(fixture);
    });
    afterAll(async () => {
      await harness?.cleanup();
    });
    body(() => ({ fixture, repository: harness.repository }));
  });
};

export function describeSeenRepositoryContract(name: string, makeHarness: Maker<Pick<SeenRepository, 'listUserIdsByPageId'>>): void {
  withHarness(name, 'seen', makeHarness, (get) => {
    it('lists every user id of the page in ascending row order, active or not', async () => {
      const { fixture, repository } = get();
      const { users, pages } = fixture;
      expect(await repository.listUserIdsByPageId(pages.seen)).toEqual([users.second, users.suspended, users.first, users.missing]);
    });
    it('is empty for a page nobody has seen', async () => {
      const { fixture, repository } = get();
      expect(await repository.listUserIdsByPageId(fixture.pages.emptySeen)).toEqual([]);
    });
  });
}

const byUser = (rows: readonly (LikeRow | PageLikeActivityRow)[]) =>
  sortBy(rows, (row) => `${row.userId}-${row.createdAt === null ? '' : row.createdAt.toISOString()}`);

export function describeLikeRepositoryContract(name: string, makeHarness: Maker<Pick<LikeRepository, 'listByPageId' | 'countByUserId'>>): void {
  withHarness(name, 'like', makeHarness, (get) => {
    it('lists every like of the page with its own time, or null when it has none', async () => {
      const { fixture, repository } = get();
      const { users, pages } = fixture;
      expect(byUser(await repository.listByPageId(pages.like))).toEqual(
        byUser([
          { userId: users.first, createdAt: at(100) },
          { userId: users.second, createdAt: null },
          { userId: users.third, createdAt: null },
          { userId: users.suspended, createdAt: at(50) },
        ]),
      );
    });
    it('is empty for a page nobody has liked', async () => {
      const { fixture, repository } = get();
      expect(await repository.listByPageId(fixture.pages.emptyLike)).toEqual([]);
    });
    it('counts the likes a user gave to Pages that still exist, leaving out a like of a Page with no row', async () => {
      const { fixture, repository } = get();
      const { users } = fixture;
      expect(await repository.countByUserId(users.first)).toBe(2);
      expect(await repository.countByUserId(users.second)).toBe(1);
      expect(await repository.countByUserId(users.stranger)).toBe(0);
    });
  });
}

export function describeWatcherRepositoryContract(name: string, makeHarness: Maker<Pick<WatcherRepository, 'isWatching'>>): void {
  withHarness(name, 'watcher', makeHarness, (get) => {
    it('is true only for the own WATCH row of that page', async () => {
      const { fixture, repository } = get();
      const { users, pages } = fixture;
      const cases: ReadonlyArray<[string, string, boolean]> = [
        [pages.watch, users.first, true],
        [pages.watch, users.second, false], // IGNORE
        [pages.watch, users.third, false], // another status
        [pages.watch, users.stranger, false], // no row
        [pages.other, users.first, false], // IGNORE on the other page; the WATCH row is on `watch`
        [pages.other, users.second, true],
        [pages.emptyLike, users.first, false], // a page with no rows at all
      ];
      for (const [pageId, userId, expected] of cases) {
        expect({ pageId, userId, watching: await repository.isWatching({ pageId, userId }) }).toEqual({ pageId, userId, watching: expected });
      }
    });
  });
}

export function describeUserRepositoryContract(name: string, makeHarness: Maker<Pick<UserRepository, 'findActiveByIds' | 'findById'>>): void {
  withHarness(name, 'user', makeHarness, (get) => {
    it('returns only active users, newest first, and ignores ids with no row', async () => {
      const { fixture, repository } = get();
      const { users } = fixture;
      const all = Object.values(users);
      const rows = await repository.findActiveByIds(all);
      expect(rows.map((row) => row.id)).toEqual([users.second, users.third, users.first]);
      expect((await repository.findActiveByIds([users.first, users.suspended, users.deleted, users.invited, users.missing])).map((row) => row.id)).toEqual([
        users.first,
      ]);
      expect(await repository.findActiveByIds([])).toEqual([]);
    });
    it('finds a user by id in any status, and null for an id with no row', async () => {
      const { fixture, repository } = get();
      const { users } = fixture;
      for (const [id, status] of [
        [users.first, USER_STATUS.active],
        [users.suspended, USER_STATUS.suspended],
        [users.deleted, USER_STATUS.deleted],
        [users.invited, USER_STATUS.invited],
      ] as const) {
        expect(await repository.findById(id)).toMatchObject({ id, status });
      }
      expect(await repository.findById(users.missing)).toBeNull();
    });
    it('projects the profile fields as plain values', async () => {
      const { fixture, repository } = get();
      const [row] = await repository.findActiveByIds([fixture.users.first]);
      expect(row).toEqual({
        id: fixture.users.first,
        username: 'rel-first',
        name: 'Rel first',
        email: 'rel-first@example.com',
        image: null,
        introduction: '',
        createdAt: at(10),
        admin: false,
        status: USER_STATUS.active,
      });
    });
  });
}

export function describeActivityRepositoryContract(name: string, makeHarness: Maker<Pick<ActivityRepository, 'listPageLikeTimestamps'>>): void {
  withHarness(name, 'activity', makeHarness, (get) => {
    it('lists only like activities of that page for the given users, with a falsy time as null', async () => {
      const { fixture, repository } = get();
      const { users, pages } = fixture;
      expect(byUser(await repository.listPageLikeTimestamps(pages.like, [users.second, users.third]))).toEqual(
        byUser([
          { userId: users.second, createdAt: at(200) },
          { userId: users.second, createdAt: at(300) },
          { userId: users.third, createdAt: null },
          { userId: users.third, createdAt: null },
        ]),
      );
    });
    it('is empty when no requested user has a like activity', async () => {
      const { fixture, repository } = get();
      expect(await repository.listPageLikeTimestamps(fixture.pages.like, [fixture.users.stranger])).toEqual([]);
      expect(await repository.listPageLikeTimestamps(fixture.pages.emptyLike, [fixture.users.second])).toEqual([]);
    });
  });
}

export function describeCommentRepositoryContract(name: string, makeHarness: Maker<Pick<CommentRepository, 'listByPageId' | 'countByCreatorId'>>): void {
  withHarness(name, 'comment', makeHarness, (get) => {
    it('lists every comment of the page newest first with its creator as plain values', async () => {
      const { fixture, repository } = get();
      const { users, pages } = fixture;
      const rows = await repository.listByPageId(pages.comment);
      expect(rows.map((row) => row.comment)).toEqual(['comment 6', 'comment 5', 'comment 4', 'comment 3', 'comment 2', 'comment 1']);
      const creators = rows.map((row) => (row.creator.kind === 'user' ? row.creator.user.id : row.creator.kind));
      expect(creators).toEqual([users.second, 'none', 'none', users.deleted, users.suspended, users.first]);
      const first = rows[5];
      expect(first).toMatchObject({
        id: fixture.comments[0]._id,
        pageId: pages.comment,
        revisionId: fixture.comments[0].revision,
        comment: 'comment 1',
        commentPosition: 3,
        createdAt: at(1),
        creator: { kind: 'user', user: { id: users.first, username: 'rel-first', email: 'rel-first@example.com', status: USER_STATUS.active } },
      });
      const deleted = rows[3].creator;
      expect(deleted.kind === 'user' && deleted.user.status).toBe(USER_STATUS.deleted);
      const suspended = rows[4].creator;
      expect(suspended.kind === 'user' && suspended.user.status).toBe(USER_STATUS.suspended);
    });
    it('counts the comments a user wrote on any Page', async () => {
      const { fixture, repository } = get();
      const { users } = fixture;
      expect(await repository.countByCreatorId(users.first)).toBe(2);
      expect(await repository.countByCreatorId(users.second)).toBe(1);
      expect(await repository.countByCreatorId(users.stranger)).toBe(0);
    });
    it('is empty for a page without comments', async () => {
      const { fixture, repository } = get();
      expect(await repository.listByPageId(fixture.pages.emptyComment)).toEqual([]);
    });
  });
}

export type CommentPostRepositoryHarness = Readonly<{
  repository: Pick<CommentRepository, 'insertForPost' | 'discardPost' | 'populatePostCreator' | 'readPostRow'>;
  input: CommentPostInsert;
  hasRow: (id: string) => Promise<boolean>;
  cleanup: () => Promise<void>;
}>;

/** A comment post repository that keeps its rows in a map of its own, apart from the fixture's. */
export function createInMemoryCommentPostRepository(fixture: PageRelationsFixture): CommentPostRepositoryHarness {
  let counter = 0;
  const rows = new Map<string, { page: Id; revision: Id; creator: Id; comment: string; commentPosition: number; createdAt: Date; populated: boolean }>();
  const issued = new WeakMap<CommentWriteReference, string>();
  const idOf = (reference: CommentWriteReference): string => {
    const id = issued.get(reference);
    if (id === undefined) throw new Error('Unknown comment reference');
    return id;
  };
  return {
    input: { pageId: fixture.pages.comment, revisionId: fixture.comments[0].revision, actorId: fixture.users.first, comment: 'posted', commentPosition: 4 },
    hasRow: async (id) => rows.has(id),
    cleanup: async () => rows.clear(),
    repository: {
      insertForPost: async ({ pageId, revisionId, actorId, comment, commentPosition }) => {
        counter += 1;
        const id = fixtureId('e5', counter);
        rows.set(id, { page: pageId, revision: revisionId, creator: actorId, comment, commentPosition, createdAt: new Date(), populated: false });
        const reference: CommentWriteReference = Object.freeze({ id });
        issued.set(reference, id);
        return reference;
      },
      discardPost: async (reference) => void rows.delete(idOf(reference)),
      populatePostCreator: async (reference) => {
        const row = rows.get(idOf(reference));
        if (row) row.populated = true;
      },
      readPostRow: (reference) => {
        const id = idOf(reference);
        const row = rows.get(id);
        if (!row) throw new Error('The comment is gone');
        const creator = fixture.userRows.find((candidate) => candidate._id === row.creator);
        return {
          id,
          pageId: row.page,
          revisionId: row.revision,
          creator:
            row.populated && creator
              ? {
                  kind: 'user',
                  user: {
                    id: creator._id,
                    username: creator.username,
                    name: creator.name,
                    email: creator.email,
                    image: creator.image,
                    createdAt: creator.createdAt,
                    status: creator.status,
                  },
                }
              : { kind: 'reference', value: row.creator },
          comment: row.comment,
          commentPosition: row.commentPosition,
          createdAt: row.createdAt,
        };
      },
    },
  };
}

export function describeCommentPostRepositoryContract(
  name: string,
  makeHarness: (fixture: PageRelationsFixture) => Promise<CommentPostRepositoryHarness>,
): void {
  describe(`${name} (comment post repository contract)`, () => {
    const fixture = pageRelationsFixture();
    let harness: CommentPostRepositoryHarness;
    beforeAll(async () => {
      harness = await makeHarness(fixture);
    });
    afterAll(async () => {
      await harness?.cleanup();
    });

    it('inserts a new row on every call, even for identical content, and reads it back with the creator populated', async () => {
      const { repository, input, hasRow } = harness;
      const first = await repository.insertForPost(input);
      const second = await repository.insertForPost(input);
      expect(first.id).not.toBe(second.id);
      expect(await hasRow(first.id)).toBe(true);
      await repository.populatePostCreator(first);
      expect(repository.readPostRow(first)).toMatchObject({
        id: first.id,
        pageId: input.pageId,
        revisionId: input.revisionId,
        comment: 'posted',
        commentPosition: 4,
        creator: { kind: 'user', user: { id: input.actorId, username: 'rel-first' } },
      });
      await repository.discardPost(first);
      await repository.discardPost(second);
    });

    it("discards exactly the row of the reference and leaves the page's other rows", async () => {
      const { repository, input, hasRow } = harness;
      const keep = await repository.insertForPost(input);
      const drop = await repository.insertForPost(input);
      await repository.discardPost(drop);
      expect(await hasRow(drop.id)).toBe(false);
      expect(await hasRow(keep.id)).toBe(true);
      await repository.discardPost(keep);
    });

    it('refuses a reference it did not issue', async () => {
      const { repository, input } = harness;
      const real = await repository.insertForPost(input);
      const forged = { id: real.id };
      await expect(repository.discardPost(forged)).rejects.toThrow();
      await expect(repository.populatePostCreator(forged)).rejects.toThrow();
      expect(() => repository.readPostRow(forged)).toThrow();
      await repository.discardPost(real);
    });
  });
}

export type CommentDeleteActivityFixture = Readonly<{
  id: string;
  subject: PageCommentActivitySubject;
  action: string;
  targetModel: string;
  eventModel: string;
}>;

export type CommentDeleteRepositoryHarness = Readonly<{
  comments: Pick<CommentRepository, 'findForDelete' | 'removeForDelete'>;
  activities: Pick<ActivityRepository, 'findPageCommentActivities' | 'deletePageCommentActivities'>;
  /** Stores an Activity row as given, without starting any effect. */
  seedActivity: (row: CommentDeleteActivityFixture) => Promise<void>;
  hasComment: (id: string) => Promise<boolean>;
  hasActivity: (id: string) => Promise<boolean>;
  cleanup: () => Promise<void>;
}>;

/** A comment delete repository with plain-value semantics: rows live in maps of its own, a reference is only honored by the repository that issued it. */
export function createInMemoryCommentDeleteRepository(fixture: PageRelationsFixture): CommentDeleteRepositoryHarness {
  const comments = new Map(fixture.comments.map((row) => [row._id, row] as const));
  const activities = new Map<string, CommentDeleteActivityFixture>();
  const found = new WeakSet<ActivityReference>();
  const same = (a: string | null | undefined, b: string | null | undefined) => (a ?? null) === (b ?? null);
  return {
    seedActivity: async (row) => void activities.set(row.id, row),
    hasComment: async (id) => comments.has(id),
    hasActivity: async (id) => activities.has(id),
    cleanup: async () => activities.clear(),
    comments: {
      findForDelete: async (pageId, commentId) => {
        const row = comments.get(commentId);
        if (!row || row.page !== pageId) return null;
        return { id: row._id, creatorId: row.creator ?? null };
      },
      removeForDelete: async (commentId) => {
        const row = comments.get(commentId);
        if (!row) return null;
        comments.delete(commentId);
        return { reference: Object.freeze({ id: row._id }), subject: { commentId: row._id, pageId: row.page, creatorId: row.creator } };
      },
    },
    activities: {
      findPageCommentActivities: async (subject) =>
        [...activities.values()]
          .filter(
            (row) =>
              row.action === 'COMMENT' &&
              row.targetModel === 'Page' &&
              row.eventModel === 'Comment' &&
              row.subject.commentId === subject.commentId &&
              same(row.subject.pageId, subject.pageId) &&
              same(row.subject.creatorId, subject.creatorId),
          )
          .map((row) => {
            const reference: ActivityReference = Object.freeze({ id: row.id });
            found.add(reference);
            return reference;
          }),
      deletePageCommentActivities: async (list) => {
        for (const reference of list) if (!found.has(reference)) throw new Error('Unknown comment activity reference');
        for (const reference of list) activities.delete(reference.id);
      },
    },
  };
}

export function describeCommentDeleteRepositoryContract(
  name: string,
  makeHarness: (fixture: PageRelationsFixture) => Promise<CommentDeleteRepositoryHarness>,
): void {
  describe(`${name} (comment delete repository contract)`, () => {
    const fixture = pageRelationsFixture();
    let harness: CommentDeleteRepositoryHarness;
    beforeEach(async () => {
      harness = await makeHarness(fixture);
    });
    afterEach(async () => {
      await harness?.cleanup();
    });

    const [first, , , noCreator, , second, otherPage] = fixture.comments;
    const subjectOf = (row: (typeof fixture.comments)[number]): PageCommentActivitySubject => ({
      commentId: row._id,
      pageId: row.page,
      creatorId: row.creator,
    });
    const activity = (n: number, patch: Partial<CommentDeleteActivityFixture> = {}): CommentDeleteActivityFixture => ({
      id: fixtureId('d7', n),
      subject: subjectOf(first),
      action: 'COMMENT',
      targetModel: 'Page',
      eventModel: 'Comment',
      ...patch,
    });

    it('finds a comment only on its own page and reports a missing creator as null', async () => {
      const { comments } = harness;
      expect(await comments.findForDelete(first.page, first._id)).toEqual({ id: first._id, creatorId: first.creator });
      expect(await comments.findForDelete(noCreator.page, noCreator._id)).toEqual({ id: noCreator._id, creatorId: null });
      expect(await comments.findForDelete(first.page, otherPage._id)).toBeNull();
      expect(await comments.findForDelete(otherPage.page, otherPage._id)).toEqual({ id: otherPage._id, creatorId: otherPage.creator });
      expect(await comments.findForDelete(first.page, fixtureId('d8', 1))).toBeNull();
    });

    it('removes exactly one row, returns it as the row held it, and removes it only once', async () => {
      const { comments, hasComment } = harness;
      const removed = await comments.removeForDelete(second._id);
      expect(removed?.subject).toEqual(subjectOf(second));
      expect(removed?.reference.id).toBe(second._id);
      expect(await hasComment(second._id)).toBe(false);
      expect(await hasComment(first._id)).toBe(true);
      expect(await comments.removeForDelete(second._id)).toBeNull();
      const bare = (await comments.removeForDelete(noCreator._id))?.subject;
      expect(bare?.commentId).toBe(noCreator._id);
      expect(bare?.creatorId == null).toBe(true);
    });

    it('finds only the Activities that match every condition of the comment', async () => {
      const { activities, seedActivity } = harness;
      await seedActivity(activity(1));
      await seedActivity(activity(2));
      await seedActivity(activity(3, { action: 'LIKE' }));
      await seedActivity(activity(4, { targetModel: 'Comment' }));
      await seedActivity(activity(5, { eventModel: 'Page' }));
      await seedActivity(activity(6, { subject: subjectOf(second) }));
      await seedActivity(activity(7, { subject: { ...subjectOf(first), creatorId: second.creator } }));
      await seedActivity(activity(8, { subject: { ...subjectOf(first), pageId: otherPage.page } }));
      const found = await activities.findPageCommentActivities(subjectOf(first));
      expect(found.map((reference) => reference.id).sort()).toEqual([fixtureId('d7', 1), fixtureId('d7', 2)]);
    });

    it('matches an Activity of a creatorless comment by its missing creator', async () => {
      const { activities, seedActivity } = harness;
      await seedActivity(activity(1, { subject: { ...subjectOf(noCreator), creatorId: null } }));
      await seedActivity(activity(2, { subject: subjectOf(first) }));
      const found = await activities.findPageCommentActivities({ ...subjectOf(noCreator), creatorId: null });
      expect(found.map((reference) => reference.id)).toEqual([fixtureId('d7', 1)]);
    });

    it('deletes only the found rows and keeps one added after the search', async () => {
      const { activities, seedActivity, hasActivity } = harness;
      await seedActivity(activity(1));
      await seedActivity(activity(2, { action: 'LIKE' }));
      const found = await activities.findPageCommentActivities(subjectOf(first));
      await seedActivity(activity(3));
      await activities.deletePageCommentActivities(found);
      expect(await hasActivity(fixtureId('d7', 1))).toBe(false);
      expect(await hasActivity(fixtureId('d7', 2))).toBe(true);
      expect(await hasActivity(fixtureId('d7', 3))).toBe(true);
      await activities.deletePageCommentActivities([]);
    });

    it('refuses a reference it did not issue and deletes nothing', async () => {
      const { activities, seedActivity, hasActivity } = harness;
      await seedActivity(activity(1));
      const [real] = await activities.findPageCommentActivities(subjectOf(first));
      await expect(activities.deletePageCommentActivities([{ id: real.id }])).rejects.toThrow();
      expect(await hasActivity(real.id)).toBe(true);
    });
  });
}

export function describeBookmarkRepositoryContract(name: string, makeHarness: Maker<BookmarkRepository>): void {
  withHarness(name, 'bookmark', makeHarness, (get) => {
    const window = (limit: number, offset = 0) => ({ limit, offset });
    it('counts every stored bookmark row of the user, whether or not its Page still exists', async () => {
      const { fixture, repository } = get();
      const { users } = fixture;
      expect(await repository.countByUserId(users.first)).toBe(4);
      expect(await repository.countByUserId(users.second)).toBe(1);
      expect(await repository.countByUserId(users.stranger)).toBe(0);
    });

    it('locates the newest window of stored bookmarks whose Page exists, as candidates holding the Page id alone', async () => {
      const { fixture, repository } = get();
      const { pages, users } = fixture;
      const candidates = await repository.locateWindowByUser({ ownerId: users.first, window: window(10) });
      expect(candidates).toEqual([{ pageId: pages.private }, { pageId: pages.other }, { pageId: pages.like }]);
      expect(await repository.locateWindowByUser({ ownerId: users.stranger, window: window(10) })).toEqual([]);
    });

    it('cuts the window over the stored rows first and leaves a bookmark of a missing Page out without making room for another', async () => {
      const { fixture, repository } = get();
      const { pages, users } = fixture;
      // Stored newest first: private, other, deleted (no Page), like.
      expect(await repository.locateWindowByUser({ ownerId: users.first, window: window(2, 1) })).toEqual([{ pageId: pages.other }]);
      expect(await repository.locateWindowByUser({ ownerId: users.first, window: window(2, 2) })).toEqual([{ pageId: pages.like }]);
      expect(await repository.locateWindowByUser({ ownerId: users.first, window: window(2, 4) })).toEqual([]);
    });

    it('completes the given candidates in order as plain rows, leaving a Page that is not public out', async () => {
      const { fixture, repository } = get();
      const { pages, users } = fixture;
      const candidates = await repository.locateWindowByUser({ ownerId: users.first, window: window(10) });
      const rows = await repository.completeReadable(candidates);
      expect(rows.map((row) => row.page.id)).toEqual([pages.other, pages.like]);
      expect(rows[0]).toMatchObject({ user: { kind: 'reference', value: users.first }, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 30)) });
      expect(typeof rows[0].id).toBe('string');
      expect((await repository.completeReadable([candidates[2], candidates[1]])).map((row) => row.page.id)).toEqual([pages.like, pages.other]);
      expect(await repository.completeReadable([])).toEqual([]);
    });

    it('refuses a candidate it did not locate, even a copy of one it did', async () => {
      const { fixture, repository } = get();
      const [candidate] = await repository.locateWindowByUser({ ownerId: fixture.users.first, window: window(10) });
      await expect(repository.completeReadable([{ ...candidate }])).rejects.toThrow();
      await expect(repository.completeReadable([{ pageId: fixture.pages.like }])).rejects.toThrow();
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Relation writes (like, watch, LIKE activity): stateful, so each case works on its own ids
// ---------------------------------------------------------------------------------------------

export type PageRelationsWriteRepositories = Readonly<{
  seen: Pick<SeenRepository, 'add' | 'removeByPageId' | 'listUserIdsByPageId' | 'listUserIdsAfterWrite' | 'countByPageIds'>;
  likes: Pick<LikeRepository, 'add' | 'remove' | 'existsByPageAndUser'>;
  watchers: Pick<WatcherRepository, 'setWatching' | 'isWatching'>;
  activities: Pick<ActivityRepository, 'savePageLike' | 'findPageLikes' | 'deletePageLikes'>;
}>;

export type PageRelationsWriteHarness = Readonly<{
  repositories: PageRelationsWriteRepositories;
  /** A fresh page id and two fresh actor ids for one case. */
  freshIds: () => Readonly<{ page: Id; otherPage: Id; actor: Id; otherActor: Id }>;
  /** How many LIKE activities are stored for the page and actor, read outside the repository. */
  countLikeActivities: (pageId: Id, actorId: Id) => Promise<number>;
  cleanup: () => Promise<void>;
}>;

/** In-memory ports that keep one request's state: what a real adapter does to storage, done to maps. */
export function createInMemoryPageRelationsWriteHarness(): PageRelationsWriteHarness {
  let counter = 0;
  const likes = new Set<string>();
  // page id -> actor ids in first-insertion order
  const viewers = new Map<Id, Id[]>();
  const watching = new Map<string, boolean>();
  const stored = new Map<string, { id: string; page: Id; actor: Id }>();
  const issued = new WeakMap<ActivityReference, string>();
  const issue = (row: { id: string }): ActivityReference => {
    const reference = Object.freeze({ id: row.id });
    issued.set(reference, row.id);
    return reference;
  };
  const key = (a: Id, b: Id) => `${a}:${b}`;
  const listViewers = async (pageId: Id): Promise<readonly Id[]> => [...(viewers.get(pageId) ?? [])];
  const repositories: PageRelationsWriteRepositories = {
    seen: {
      add: async (pageId, actorId) => {
        const row = viewers.get(pageId) ?? [];
        const inserted = !row.includes(actorId);
        if (inserted) viewers.set(pageId, [...row, actorId]);
        return { inserted, rowPresent: true };
      },
      removeByPageId: async (pageId) => void viewers.delete(pageId),
      listUserIdsByPageId: listViewers,
      listUserIdsAfterWrite: listViewers,
      countByPageIds: async (pageIds) =>
        new Map(pageIds.flatMap((id) => ((viewers.get(id)?.length ?? 0) > 0 ? [[id, viewers.get(id)?.length ?? 0] as const] : []))),
    },
    likes: {
      add: async (pageId, actorId) => {
        const inserted = !likes.has(key(pageId, actorId));
        likes.add(key(pageId, actorId));
        return { inserted, rowPresent: true };
      },
      remove: async (pageId, actorId) => ({ removed: likes.delete(key(pageId, actorId)) }),
      existsByPageAndUser: async (pageId, actorId) => likes.has(key(pageId, actorId)),
    },
    watchers: {
      setWatching: async ({ pageId, userId, watching: value }) => void watching.set(key(pageId, userId), value),
      isWatching: async ({ pageId, userId }) => watching.get(key(pageId, userId)) === true,
    },
    activities: {
      savePageLike: async (pageId, actorId) => {
        const row = { id: fixtureId('f5', ++counter), page: pageId, actor: actorId };
        stored.set(row.id, row);
        return issue(row);
      },
      findPageLikes: async (pageId, actorId) => [...stored.values()].filter((row) => row.page === pageId && row.actor === actorId).map(issue),
      deletePageLikes: async (_pageId, _actorId, activities) => {
        for (const activity of activities) {
          const id = issued.get(activity);
          if (id === undefined) throw new Error('Unknown activity reference');
          stored.delete(id);
        }
      },
    },
  };
  return {
    repositories,
    freshIds: () => {
      counter += 4;
      return {
        page: fixtureId('e5', counter),
        otherPage: fixtureId('e5', counter + 1),
        actor: fixtureId('e5', counter + 2),
        otherActor: fixtureId('e5', counter + 3),
      };
    },
    countLikeActivities: async (pageId, actorId) => [...stored.values()].filter((row) => row.page === pageId && row.actor === actorId).length,
    cleanup: async () => undefined,
  };
}

export function describePageRelationsWriteRepositoryContract(
  name: string,
  makeHarness: () => Promise<PageRelationsWriteHarness> | PageRelationsWriteHarness,
): void {
  describe(`${name} (relation write repository contract)`, () => {
    let harness: PageRelationsWriteHarness;
    beforeAll(async () => {
      harness = await makeHarness();
    });
    afterAll(async () => {
      await harness?.cleanup();
    });

    it('records a view once: the first add inserts, a repeat finds the row without inserting, another actor is added', async () => {
      const { seen } = harness.repositories;
      const { page, actor, otherActor } = harness.freshIds();
      expect(await seen.listUserIdsAfterWrite(page)).toEqual([]);
      expect(await seen.add(page, actor)).toEqual({ inserted: true, rowPresent: true });
      expect(await seen.add(page, actor)).toEqual({ inserted: false, rowPresent: true });
      expect(await seen.add(page, otherActor)).toEqual({ inserted: true, rowPresent: true });
      expect(await seen.listUserIdsAfterWrite(page)).toEqual([actor, otherActor]);
      expect(await seen.listUserIdsByPageId(page)).toEqual([actor, otherActor]);
      expect((await seen.countByPageIds([page])).get(page)).toBe(2);
    });

    it('removes every view row of one page only, and removing again is a no-op', async () => {
      const { seen } = harness.repositories;
      const { page, otherPage, actor, otherActor } = harness.freshIds();
      await seen.add(page, actor);
      await seen.add(page, otherActor);
      await seen.add(otherPage, actor);
      await seen.removeByPageId(page);
      expect(await seen.listUserIdsAfterWrite(page)).toEqual([]);
      expect((await seen.countByPageIds([page, otherPage])).has(page)).toBe(false);
      expect(await seen.listUserIdsAfterWrite(otherPage)).toEqual([actor]);
      await seen.removeByPageId(page);
      expect(await seen.listUserIdsAfterWrite(otherPage)).toEqual([actor]);
    });

    it('adds a like once: the first add inserts, a repeat finds the row without inserting', async () => {
      const { likes } = harness.repositories;
      const { page, actor } = harness.freshIds();
      expect(await likes.add(page, actor)).toEqual({ inserted: true, rowPresent: true });
      expect(await likes.add(page, actor)).toEqual({ inserted: false, rowPresent: true });
      expect(await likes.existsByPageAndUser(page, actor)).toBe(true);
    });

    it('removes a like only for that actor and page, and reports whether it removed one', async () => {
      const { likes } = harness.repositories;
      const { page, otherPage, actor, otherActor } = harness.freshIds();
      await likes.add(page, actor);
      await likes.add(page, otherActor);
      await likes.add(otherPage, actor);
      expect(await likes.remove(page, actor)).toEqual({ removed: true });
      expect(await likes.remove(page, actor)).toEqual({ removed: false });
      expect(await likes.existsByPageAndUser(page, actor)).toBe(false);
      expect(await likes.existsByPageAndUser(page, otherActor)).toBe(true);
      expect(await likes.existsByPageAndUser(otherPage, actor)).toBe(true);
    });

    it('stores the own watch choice both ways and leaves other actors and pages alone', async () => {
      const { watchers } = harness.repositories;
      const { page, otherPage, actor, otherActor } = harness.freshIds();
      await watchers.setWatching({ pageId: page, userId: actor, watching: true });
      expect(await watchers.isWatching({ pageId: page, userId: actor })).toBe(true);
      expect(await watchers.isWatching({ pageId: page, userId: otherActor })).toBe(false);
      expect(await watchers.isWatching({ pageId: otherPage, userId: actor })).toBe(false);
      await watchers.setWatching({ pageId: page, userId: actor, watching: false });
      expect(await watchers.isWatching({ pageId: page, userId: actor })).toBe(false);
      await watchers.setWatching({ pageId: page, userId: actor, watching: true });
      expect(await watchers.isWatching({ pageId: page, userId: actor })).toBe(true);
    });

    it('finds every like activity of the actor for the page, and deletes only the ones it is given', async () => {
      const { activities } = harness.repositories;
      const { page, otherPage, actor, otherActor } = harness.freshIds();
      const first = await activities.savePageLike(page, actor);
      await activities.savePageLike(page, actor);
      await activities.savePageLike(page, otherActor);
      await activities.savePageLike(otherPage, actor);
      const found = await activities.findPageLikes(page, actor);
      expect(found).toHaveLength(2);
      expect(found.map((activity) => activity.id)).toContain(first.id);

      // An activity saved after the find is not among the ones announced, so it is not deleted.
      await activities.savePageLike(page, actor);
      await activities.deletePageLikes(page, actor, found);
      expect(await harness.countLikeActivities(page, actor)).toBe(1);
      expect(await harness.countLikeActivities(page, otherActor)).toBe(1);
      expect(await harness.countLikeActivities(otherPage, actor)).toBe(1);
    });

    it('deletes nothing for an empty list and refuses a reference it never issued', async () => {
      const { activities } = harness.repositories;
      const { page, actor } = harness.freshIds();
      await activities.savePageLike(page, actor);
      await activities.deletePageLikes(page, actor, []);
      expect(await harness.countLikeActivities(page, actor)).toBe(1);
      await expect(activities.deletePageLikes(page, actor, [{ id: 'a'.repeat(24) }])).rejects.toThrow();
      expect(await harness.countLikeActivities(page, actor)).toBe(1);
    });
  });
}
