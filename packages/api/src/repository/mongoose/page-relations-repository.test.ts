import { Types } from 'mongoose';

import { captureQueries, readPreferenceMode } from 'src/test/authorization-fixtures';
import {
  describeActivityRepositoryContract,
  describeBookmarkRepositoryContract,
  describeLikeRepositoryContract,
  describePageRelationsWriteRepositoryContract,
  describeSeenRepositoryContract,
  describeUserRepositoryContract,
  describeWatcherRepositoryContract,
  type PageRelationsFixture,
  pageRelationsFixture,
  type RepositoryHarness,
} from 'src/test/page-relations-repository-contract';
import { crowi } from 'src/test/setup';

import { createMongooseActivityRepository } from './activity-repository';
import { createMongooseBookmarkRepository } from './bookmark-repository';
import { createMongooseLikeRepository } from './like-repository';
import { createMongoosePageRepository } from './page-repository';
import { createMongooseSeenRepository } from './seen-repository';
import { createMongooseUserRepository } from './user-repository';
import { createMongooseWatcherRepository } from './watcher-repository';

const HEX_ID = /^[0-9a-f]{24}$/;
const ID_FIELDS = new Set(['_id', 'page', 'user', 'target']);
// A contract id becomes an ObjectId at the storage boundary, in the id-valued fields only.
const nativeRow = (row: object): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(row).map(([key, value]) => [key, ID_FIELDS.has(key) && typeof value === 'string' && HEX_ID.test(value) ? new Types.ObjectId(value) : value]),
  );

const ids = (list: readonly string[]) => list.map((id) => new Types.ObjectId(id));

const seed = async (fixture: PageRelationsFixture): Promise<void> => {
  await cleanup(fixture);
  await crowi.model('User').collection.insertMany(fixture.userRows.map(nativeRow) as never);
  await crowi.model('Seen').collection.insertMany(fixture.seen.map(nativeRow) as never);
  await crowi.model('Like').collection.insertMany(fixture.likes.map(nativeRow) as never);
  await crowi.model('Watcher').collection.insertMany(fixture.watchers.map(nativeRow) as never);
  await crowi.model('Activity').collection.insertMany(fixture.activities.map(nativeRow) as never);
  await crowi.model('Bookmark').collection.insertMany(fixture.bookmarks.map(nativeRow) as never);
  // The pages a like or bookmark names that still exist; `deleted` has no row. Each has a path of its own.
  await crowi.model('Page').collection.insertMany(
    fixture.storedPages.map((id) => ({
      _id: new Types.ObjectId(id),
      path: `/relations-contract-${id}`,
      status: 'published',
      grant: fixture.nonPublicPages.includes(id) ? 4 : 1,
    })) as never,
  );
};

const cleanup = async (fixture: PageRelationsFixture): Promise<void> => {
  await Promise.all([
    crowi.model('User').collection.deleteMany({ _id: { $in: ids(fixture.ids.users) } } as never),
    crowi.model('Seen').collection.deleteMany({ _id: { $in: ids(fixture.ids.seen) } } as never),
    crowi.model('Like').collection.deleteMany({ _id: { $in: ids(fixture.ids.likes) } } as never),
    crowi.model('Watcher').collection.deleteMany({ _id: { $in: ids(fixture.ids.watchers) } } as never),
    crowi.model('Activity').collection.deleteMany({ _id: { $in: ids(fixture.ids.activities) } } as never),
    crowi.model('Bookmark').collection.deleteMany({ _id: { $in: ids(fixture.ids.bookmarks) } } as never),
    crowi.model('Page').collection.deleteMany({ _id: { $in: ids(fixture.storedPages) } } as never),
  ]);
};

const harness =
  <R>(make: () => R) =>
  async (fixture: PageRelationsFixture): Promise<RepositoryHarness<R>> => {
    await seed(fixture);
    return { repository: make(), cleanup: () => cleanup(fixture) };
  };

describeSeenRepositoryContract(
  'mongoose',
  harness(() => createMongooseSeenRepository(crowi.model('Seen'))),
);
describeLikeRepositoryContract(
  'mongoose',
  harness(() => createMongooseLikeRepository(crowi.model('Like'))),
);
describeWatcherRepositoryContract(
  'mongoose',
  harness(() => createMongooseWatcherRepository(crowi.model('Watcher'))),
);
describeUserRepositoryContract(
  'mongoose',
  harness(() => createMongooseUserRepository(crowi.model('User'))),
);
describeBookmarkRepositoryContract(
  'mongoose',
  // The contract holds no authorization: every located candidate is marked before it is completed.
  harness(() => {
    const repository = createMongooseBookmarkRepository(crowi.model('Bookmark'));
    return {
      ...repository,
      completeReadable: async (candidates) => {
        for (const candidate of candidates) repository.candidateStorage.markAuthorized(candidate);
        return repository.completeReadable(candidates);
      },
    };
  }),
);
describeActivityRepositoryContract(
  'mongoose',
  harness(() => createMongooseActivityRepository(crowi.model('Activity'))),
);

describePageRelationsWriteRepositoryContract('mongoose', async () => {
  const Like = crowi.model('Like');
  const Seen = crowi.model('Seen');
  const Activity = crowi.model('Activity');
  await Like.ensureUniqueIndex();
  await Seen.ensureUniqueIndex();
  const created = { pages: new Set<string>(), actors: new Set<string>() };
  const fresh = () => new Types.ObjectId().toHexString();
  const activityRepository = createMongooseActivityRepository(Activity);
  return {
    repositories: {
      seen: createMongooseSeenRepository(Seen),
      likes: createMongooseLikeRepository(Like),
      watchers: createMongooseWatcherRepository(crowi.model('Watcher')),
      activities: activityRepository,
    },
    freshIds: () => {
      const ids = { page: fresh(), otherPage: fresh(), actor: fresh(), otherActor: fresh() };
      for (const page of [ids.page, ids.otherPage]) created.pages.add(page);
      for (const actor of [ids.actor, ids.otherActor]) created.actors.add(actor);
      return ids;
    },
    countLikeActivities: (pageId, actorId) =>
      Activity.countDocuments({ target: new Types.ObjectId(pageId), user: new Types.ObjectId(actorId), action: 'LIKE', targetModel: 'Page' }),
    cleanup: async () => {
      const pages = ids([...created.pages]);
      await Promise.all([
        Like.deleteMany({ page: { $in: pages } }),
        Seen.deleteMany({ page: { $in: pages } }),
        Activity.deleteMany({ target: { $in: pages } }),
        crowi.model('Watcher').deleteMany({ target: { $in: pages } }),
      ]);
      await crowi.drainSideEffects();
    },
  };
});

describe('mongoose page relation query shapes', () => {
  let data: PageRelationsFixture;

  beforeAll(async () => {
    data = pageRelationsFixture();
    await seed(data);
  });
  afterAll(() => cleanup(data));

  const recorded = async (run: () => Promise<unknown>, model: string) => {
    const capture = captureQueries();
    try {
      await run();
    } finally {
      capture.restore();
    }
    return capture.records.filter((record) => record.model === model);
  };

  it('reads the seen rows of one page in ascending id order on the default read preference', async () => {
    const [query, ...rest] = await recorded(() => createMongooseSeenRepository(crowi.model('Seen')).listUserIdsByPageId(data.pages.seen), 'Seen');
    expect(rest).toEqual([]);
    expect(query.op).toBe('find');
    expect(query.filter).toEqual({ page: new Types.ObjectId(data.pages.seen) });
    expect(query.options.sort).toEqual({ _id: 1 });
    expect(readPreferenceMode(query)).toBeUndefined();
  });

  it('reads the seen rows after a write from the primary, once, in ascending id order', async () => {
    const [query, ...rest] = await recorded(() => createMongooseSeenRepository(crowi.model('Seen')).listUserIdsAfterWrite(data.pages.seen), 'Seen');
    expect(rest).toEqual([]);
    expect(query.op).toBe('find');
    expect(query.filter).toEqual({ page: new Types.ObjectId(data.pages.seen) });
    expect(query.options.sort).toEqual({ _id: 1 });
    expect(readPreferenceMode(query)).toBe('primary');
  });

  it('checks that a Page row exists with one primary count of that _id', async () => {
    const [query, ...rest] = await recorded(() => createMongoosePageRepository(crowi.model('Page')).existsForRelationWrite(data.pages.like), 'Page');
    expect(rest).toEqual([]);
    expect(query.op).toBe('countDocuments');
    expect(query.filter).toEqual({ _id: new Types.ObjectId(data.pages.like) });
    expect(readPreferenceMode(query)).toBe('primary');
  });

  it('reads the status and path a comment post compares in one lean primary find, and null for a missing page', async () => {
    const pages = createMongoosePageRepository(crowi.model('Page'));
    const [query, ...rest] = await recorded(() => pages.readCommentPostSnapshot(data.pages.like), 'Page');
    expect(rest).toEqual([]);
    expect(query.op).toBe('findOne');
    expect(query.filter).toEqual({ _id: new Types.ObjectId(data.pages.like) });
    expect(readPreferenceMode(query)).toBe('primary');
    const snapshot = await pages.readCommentPostSnapshot(data.pages.like);
    expect(snapshot).not.toBeNull();
    expect(Object.keys(snapshot ?? {}).sort()).toEqual(['path', 'status']);
    expect(await pages.readCommentPostSnapshot(new Types.ObjectId().toHexString())).toBeNull();
  });

  it('saves a COMMENT activity of the comment without starting its fan-out and without storing the local mark', async () => {
    const Activity = crowi.model('Activity');
    const repository = createMongooseActivityRepository(Activity);
    const page = new Types.ObjectId().toHexString();
    const actor = new Types.ObjectId().toHexString();
    const comment = new Types.ObjectId().toHexString();
    const fanOut = jest.spyOn(Activity, 'startWatcherFanOut');
    try {
      const reference = await repository.savePageComment(page, actor, comment);
      expect(repository.activityStorage.get(reference).$locals.skipServiceWatcherFanOut).toBeUndefined();
      expect(fanOut).not.toHaveBeenCalled();
    } finally {
      fanOut.mockRestore();
    }
    const stored = await Activity.findOne({ target: new Types.ObjectId(page) }).lean();
    expect(stored).toMatchObject({ action: 'COMMENT', targetModel: 'Page', eventModel: 'Comment' });
    expect(String(stored?.user)).toBe(actor);
    expect(String(stored?.event)).toBe(comment);
    expect(stored?.target).toBeInstanceOf(Types.ObjectId);
    expect(JSON.stringify(stored)).not.toContain('skipServiceWatcherFanOut');
    await Activity.deleteMany({ target: new Types.ObjectId(page) });
  });

  it('reports a missing row from the upsert as rowPresent false, whether or not it inserted', async () => {
    const Seen = crowi.model('Seen');
    const spy = jest.spyOn(Seen, 'add');
    const page = new Types.ObjectId().toHexString();
    const actor = new Types.ObjectId().toHexString();
    try {
      spy.mockResolvedValueOnce({ document: null, inserted: false });
      expect(await createMongooseSeenRepository(Seen).add(page, actor)).toEqual({ inserted: false, rowPresent: false });
      spy.mockResolvedValueOnce({ document: { user: new Types.ObjectId(actor) } as never, inserted: false });
      expect(await createMongooseSeenRepository(Seen).add(page, actor)).toEqual({ inserted: false, rowPresent: true });
    } finally {
      spy.mockRestore();
    }
  });

  it('matches the watcher by user and target ObjectIds in one findOne', async () => {
    const [query, ...rest] = await recorded(
      () => createMongooseWatcherRepository(crowi.model('Watcher')).isWatching({ pageId: data.pages.watch, userId: data.users.first }),
      'Watcher',
    );
    expect(rest).toEqual([]);
    expect(query.op).toBe('findOne');
    expect(query.filter).toEqual({ user: new Types.ObjectId(data.users.first), target: new Types.ObjectId(data.pages.watch) });
  });

  it('asks users for active rows only, newest first, with ObjectId ids', async () => {
    const User = crowi.model('User');
    const [query, ...rest] = await recorded(() => createMongooseUserRepository(User).findActiveByIds([data.users.first, data.users.second]), 'User');
    expect(rest).toEqual([]);
    expect(query.filter).toEqual({ _id: { $in: ids([data.users.first, data.users.second]) }, status: User.STATUS_ACTIVE });
    expect(query.options.sort).toEqual({ createdAt: -1 });
  });

  it('asks activities once for the page like rows of the given users and selects only user and createdAt', async () => {
    const [query, ...rest] = await recorded(
      () => createMongooseActivityRepository(crowi.model('Activity')).listPageLikeTimestamps(data.pages.like, [data.users.second, data.users.third]),
      'Activity',
    );
    expect(rest).toEqual([]);
    expect(query.filter).toEqual({
      target: new Types.ObjectId(data.pages.like),
      targetModel: 'Page',
      action: 'LIKE',
      user: { $in: ids([data.users.second, data.users.third]) },
    });
    expect(query.fields).toEqual({ user: 1, createdAt: 1 });
    expect(readPreferenceMode(query)).toBeUndefined();
  });

  it('answers an id that is not an ObjectId before reading: no such user, and a refusal where a count was asked for', async () => {
    expect(await recorded(() => createMongooseUserRepository(crowi.model('User')).findById('not-an-object-id'), 'User')).toEqual([]);
    expect(await createMongooseUserRepository(crowi.model('User')).findById('not-an-object-id')).toBeNull();
    await expect(createMongooseLikeRepository(crowi.model('Like')).countByUserId('not-an-object-id')).rejects.toThrow();
    await expect(createMongooseBookmarkRepository(crowi.model('Bookmark')).countByUserId('not-an-object-id')).rejects.toThrow();
  });

  it("counts a user's bookmark rows and likes in one read of their own", async () => {
    const bookmarks = await recorded(() => createMongooseBookmarkRepository(crowi.model('Bookmark')).countByUserId(data.users.first), 'Bookmark');
    expect(bookmarks).toHaveLength(1);
    expect(bookmarks[0].op).toBe('countDocuments');
    expect(bookmarks[0].filter).toEqual({ user: new Types.ObjectId(data.users.first) });
  });

  it('reads the likes of one page once', async () => {
    const [query, ...rest] = await recorded(() => createMongooseLikeRepository(crowi.model('Like')).listByPageId(data.pages.like), 'Like');
    expect(rest).toEqual([]);
    expect(query.filter).toEqual({ page: new Types.ObjectId(data.pages.like) });
  });
  it('finds the like activities of one actor and page without naming a read preference, and deletes by the found ids with the same match', async () => {
    const Activity = crowi.model('Activity');
    const repository = createMongooseActivityRepository(Activity);
    const page = new Types.ObjectId().toHexString();
    const actor = new Types.ObjectId().toHexString();
    await repository.savePageLike(page, actor);
    const stored = await Activity.findOne({ target: new Types.ObjectId(page) }).lean();
    expect(stored?.target).toBeInstanceOf(Types.ObjectId);
    expect(stored?.targetModel).toBe('Page');
    expect(stored?.action).toBe('LIKE');
    expect(JSON.stringify(stored)).not.toContain('skipServiceWatcherFanOut');

    const found = await recorded(() => repository.findPageLikes(page, actor), 'Activity');
    expect(found).toHaveLength(1);
    expect(found[0].op).toBe('find');
    expect(found[0].filter).toEqual({ user: new Types.ObjectId(actor), target: new Types.ObjectId(page), targetModel: 'Page', action: 'LIKE' });
    expect(readPreferenceMode(found[0])).toBeUndefined();

    const references = await repository.findPageLikes(page, actor);
    const deleted = await recorded(() => repository.deletePageLikes(page, actor, references), 'Activity');
    expect(deleted).toHaveLength(1);
    expect(deleted[0].op).toBe('deleteMany');
    expect(deleted[0].filter).toMatchObject({
      user: new Types.ObjectId(actor),
      target: new Types.ObjectId(page),
      action: 'LIKE',
      _id: { $in: expect.any(Array) },
    });
    await crowi.drainSideEffects();
  });

  it('finds the COMMENT activities of a comment by the six stored conditions and deletes exactly the found ids', async () => {
    const Activity = crowi.model('Activity');
    const repository = createMongooseActivityRepository(Activity);
    const page = new Types.ObjectId();
    const actor = new Types.ObjectId();
    const comment = new Types.ObjectId();
    const row = (patch: object = {}) => ({
      user: actor,
      targetModel: 'Page',
      target: page,
      eventModel: 'Comment',
      event: comment,
      action: 'COMMENT',
      ...patch,
    });
    const inserted = await Activity.collection.insertMany([
      row(),
      row(),
      row({ action: 'LIKE' }),
      row({ event: new Types.ObjectId() }),
      row({ target: page.toHexString() }),
    ] as never);
    const keep = Object.values(inserted.insertedIds).slice(2);
    const subject = { commentId: comment.toHexString(), pageId: page.toHexString(), creatorId: actor.toHexString() };
    try {
      const found = await recorded(() => repository.findPageCommentActivities(subject), 'Activity');
      expect(found).toHaveLength(1);
      expect(found[0].op).toBe('find');
      expect(found[0].filter).toEqual({ user: actor, targetModel: 'Page', target: page, eventModel: 'Comment', event: comment, action: 'COMMENT' });
      expect(readPreferenceMode(found[0])).toBeUndefined();

      const references = await repository.findPageCommentActivities(subject);
      expect(references).toHaveLength(2);
      // A row that appears after the lookup is not part of what is deleted.
      const late = (await Activity.collection.insertOne(row() as never)).insertedId;
      const deleted = await recorded(() => repository.deletePageCommentActivities(references), 'Activity');
      expect(deleted).toHaveLength(1);
      expect(deleted[0].op).toBe('deleteMany');
      expect(Object.keys(deleted[0].filter as object)).toEqual(['_id']);
      const remaining = (await Activity.find({ _id: { $in: [...keep, late] } }).lean()).map((doc) => String(doc._id)).sort();
      expect(remaining).toEqual([...keep, late].map(String).sort());
      expect(await Activity.countDocuments({ _id: { $in: references.map((r) => new Types.ObjectId(r.id)) } })).toBe(0);
    } finally {
      await Activity.deleteMany({ event: comment });
      await crowi.drainSideEffects();
    }
  });

  it('matches the stored shape of a comment whose refs are missing, and makes no query for an empty delete', async () => {
    const Activity = crowi.model('Activity');
    const repository = createMongooseActivityRepository(Activity);
    const comment = new Types.ObjectId();
    const found = await recorded(
      () => repository.findPageCommentActivities({ commentId: comment.toHexString(), pageId: undefined, creatorId: null }),
      'Activity',
    );
    expect(found[0].filter).toEqual({ user: null, targetModel: 'Page', target: undefined, eventModel: 'Comment', event: comment, action: 'COMMENT' });
    expect(await recorded(() => repository.deletePageCommentActivities([]), 'Activity')).toEqual([]);
  });

  it('refuses to delete a reference it did not find as a comment activity, deleting nothing', async () => {
    const Activity = crowi.model('Activity');
    const repository = createMongooseActivityRepository(Activity);
    const page = new Types.ObjectId().toHexString();
    const actor = new Types.ObjectId().toHexString();
    const liked = await repository.savePageLike(page, actor);
    const other = createMongooseActivityRepository(Activity);
    try {
      await expect(repository.deletePageCommentActivities([liked])).rejects.toThrow('Unknown comment activity reference');
      await expect(repository.deletePageCommentActivities([{ id: liked.id }])).rejects.toThrow('Unknown comment activity reference');
      await expect(other.deletePageCommentActivities([liked])).rejects.toThrow('Unknown comment activity reference');
      expect(await Activity.countDocuments({ _id: new Types.ObjectId(liked.id) })).toBe(1);
    } finally {
      await Activity.deleteMany({ target: new Types.ObjectId(page) });
      await crowi.drainSideEffects();
    }
  });

  it('checks that a like still exists on the primary', async () => {
    const Like = crowi.model('Like');
    const [query] = await recorded(() => createMongooseLikeRepository(Like).existsByPageAndUser(data.pages.like, data.users.first), 'Like');
    expect(readPreferenceMode(query)).toBe('primary');
  });
});
