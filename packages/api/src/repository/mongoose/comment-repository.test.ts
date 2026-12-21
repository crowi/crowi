import { Types } from 'mongoose';

import type { CommentDocument } from 'src/models/comment';
import { captureQueries } from 'src/test/authorization-fixtures';
import {
  type CommentPostRepositoryHarness,
  describeCommentPostRepositoryContract,
  describeCommentRepositoryContract,
  type PageRelationsFixture,
  pageRelationsFixture,
  type RepositoryHarness,
} from 'src/test/page-relations-repository-contract';
import { crowi } from 'src/test/setup';

import { createMongooseCommentRepository, toCommentRow } from './comment-repository';

const HEX_ID = /^[0-9a-f]{24}$/;
const ID_FIELDS = new Set(['_id', 'page', 'revision', 'creator']);
const nativeRow = (row: object): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(row).map(([key, value]) => [key, ID_FIELDS.has(key) && typeof value === 'string' && HEX_ID.test(value) ? new Types.ObjectId(value) : value]),
  );
const ids = (list: readonly string[]) => list.map((id) => new Types.ObjectId(id));

const cleanup = async (fixture: PageRelationsFixture): Promise<void> => {
  await Promise.all([
    crowi.model('User').collection.deleteMany({ _id: { $in: ids(fixture.ids.users) } } as never),
    crowi.model('Comment').collection.deleteMany({ _id: { $in: ids(fixture.ids.comments) } } as never),
  ]);
};

const seed = async (fixture: PageRelationsFixture): Promise<RepositoryHarness<ReturnType<typeof createMongooseCommentRepository>>> => {
  await cleanup(fixture);
  await crowi.model('User').collection.insertMany(fixture.userRows.map(nativeRow) as never);
  await crowi.model('Comment').collection.insertMany(fixture.comments.map(nativeRow) as never);
  return { repository: createMongooseCommentRepository(crowi.model('Comment')), cleanup: () => cleanup(fixture) };
};

describeCommentRepositoryContract('mongoose', seed);

const seedPost = async (fixture: PageRelationsFixture): Promise<CommentPostRepositoryHarness> => {
  await cleanup(fixture);
  await crowi.model('User').collection.insertMany(fixture.userRows.map(nativeRow) as never);
  const Comment = crowi.model('Comment');
  return {
    repository: createMongooseCommentRepository(Comment),
    input: { pageId: fixture.pages.comment, revisionId: fixture.comments[0].revision, actorId: fixture.users.first, comment: 'posted', commentPosition: 4 },
    hasRow: async (id) => (await Comment.countDocuments({ _id: new Types.ObjectId(id) })) > 0,
    cleanup: async () => {
      await Comment.deleteMany({ page: new Types.ObjectId(fixture.pages.comment), comment: 'posted' });
      await cleanup(fixture);
    },
  };
};

describeCommentPostRepositoryContract('mongoose', seedPost);

describe('mongoose comment repository', () => {
  const fixture = pageRelationsFixture();
  beforeAll(() => seed(fixture));
  afterAll(() => cleanup(fixture));

  it('finds the page comments newest first and populates the creators', async () => {
    const capture = captureQueries();
    try {
      await createMongooseCommentRepository(crowi.model('Comment')).listByPageId(fixture.pages.comment);
    } finally {
      capture.restore();
    }
    const comments = capture.records.filter((record) => record.model === 'Comment');
    expect(comments).toHaveLength(1);
    expect(comments[0].op).toBe('find');
    expect(comments[0].filter).toEqual({ page: new Types.ObjectId(fixture.pages.comment) });
    expect(comments[0].options.sort).toEqual({ createdAt: -1 });
    // One User query for every distinct creator.
    expect(capture.records.filter((record) => record.model === 'User')).toHaveLength(1);
  });

  it('counts the comments of one creator with a countDocuments on their ObjectId', async () => {
    const capture = captureQueries();
    let count: number;
    try {
      count = await createMongooseCommentRepository(crowi.model('Comment')).countByCreatorId(fixture.users.first);
    } finally {
      capture.restore();
    }
    expect(count).toBe(2);
    const comments = capture.records.filter((record) => record.model === 'Comment');
    expect(comments).toHaveLength(1);
    expect(comments[0].op).toBe('countDocuments');
    expect(comments[0].filter).toEqual({ creator: new Types.ObjectId(fixture.users.first) });
  });

  it('returns plain values only: no ObjectId or document anywhere in a row', async () => {
    const rows = await createMongooseCommentRepository(crowi.model('Comment')).listByPageId(fixture.pages.comment);
    const walk = (value: unknown): void => {
      if (value instanceof Date || value === null) return;
      expect(value instanceof Types.ObjectId).toBe(false);
      if (typeof value === 'object') {
        expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
        Object.values(value as object).forEach(walk);
      }
    };
    rows.forEach(walk);
  });

  it('turns a creator row with partial legacy fields into the reference the old response returned', async () => {
    // A populated User row with no username/email is not a usable profile, and the previous projection fell back to String().
    await crowi.model('User').collection.updateOne({ _id: new Types.ObjectId(fixture.users.first) }, { $unset: { username: '', email: '' } });
    try {
      const rows = await createMongooseCommentRepository(crowi.model('Comment')).listByPageId(fixture.pages.comment);
      const partial = rows.find((row) => row.comment === 'comment 1');
      expect(partial?.creator).toEqual({ kind: 'reference', value: '[object Object]' });
    } finally {
      await crowi
        .model('User')
        .collection.updateOne({ _id: new Types.ObjectId(fixture.users.first) }, { $set: { username: 'rel-first', email: 'rel-first@example.com' } });
    }
  });

  it('omits a position that is not a number', () => {
    const stub = (commentPosition: unknown) =>
      ({
        _id: new Types.ObjectId(),
        page: new Types.ObjectId(),
        revision: new Types.ObjectId(),
        comment: 'c',
        commentPosition,
        createdAt: new Date(),
        toObject: () => ({ creator: null }),
      }) as unknown as CommentDocument;
    expect('commentPosition' in toCommentRow(stub('3'))).toBe(false);
    expect('commentPosition' in toCommentRow(stub(undefined))).toBe(false);
    expect(toCommentRow(stub(0)).commentPosition).toBe(0);
  });

  describe('insertForPost', () => {
    const postFixture = pageRelationsFixture();
    const input = {
      pageId: postFixture.pages.emptyComment,
      revisionId: postFixture.comments[0].revision,
      actorId: postFixture.users.first,
      comment: 'service insert',
      commentPosition: 7,
    };
    const Comment = () => crowi.model('Comment');
    const wipe = () => Comment().deleteMany({ page: new Types.ObjectId(input.pageId) });
    beforeEach(wipe);
    afterAll(wipe);

    it('saves the row without starting the count, the Activity or the add event, and leaves no mark on the document', async () => {
      const repository = createMongooseCommentRepository(Comment());
      const added: unknown[] = [];
      const onAdd = (comment: unknown) => added.push(comment);
      crowi.event('Comment').on('add', onAdd);
      const activities = crowi.model('Activity');
      const before = await activities.countDocuments({ target: new Types.ObjectId(input.pageId) });
      const countSpy = jest.spyOn(Comment(), 'countCommentByPageId');
      try {
        const reference = await repository.insertForPost(input);
        await crowi.drainSideEffects();
        expect(added).toEqual([]);
        expect(countSpy).not.toHaveBeenCalled();
        expect(await activities.countDocuments({ target: new Types.ObjectId(input.pageId) })).toBe(before);
        const document = repository.commentStorage.get(reference);
        expect(document.$locals.skipServiceCommentPostEffects).toBeUndefined();
        expect(JSON.stringify(await Comment().findById(reference.id).lean())).not.toContain('skipServiceCommentPostEffects');
      } finally {
        crowi.event('Comment').off('add', onAdd);
        countSpy.mockRestore();
      }
    });

    it('marks the document only during its own save, also when the save fails', async () => {
      const repository = createMongooseCommentRepository(Comment());
      const seen: CommentDocument[] = [];
      const save = jest.spyOn(Comment().prototype, 'save').mockImplementationOnce(async function (this: CommentDocument) {
        seen.push(this);
        expect(this.$locals.skipServiceCommentPostEffects).toBe(true);
        throw new Error('save failed');
      });
      try {
        await expect(repository.insertForPost(input)).rejects.toThrow('save failed');
      } finally {
        save.mockRestore();
      }
      expect(seen).toHaveLength(1);
      expect(seen[0].$locals.skipServiceCommentPostEffects).toBeUndefined();
    });

    it('starts the old hook effects again when the saved document is saved a second time', async () => {
      const repository = createMongooseCommentRepository(Comment());
      const reference = await repository.insertForPost(input);
      const document = repository.commentStorage.get(reference);
      const activities = crowi.model('Activity');
      const filter = { event: new Types.ObjectId(reference.id) };
      expect(await activities.countDocuments(filter)).toBe(0);
      document.comment = 'edited';
      await document.save();
      await crowi.drainSideEffects();
      expect(await activities.countDocuments(filter)).toBe(1);
      await activities.deleteMany(filter);
    });

    it('refuses a reference of another repository and one built by hand', async () => {
      const first = createMongooseCommentRepository(Comment());
      const second = createMongooseCommentRepository(Comment());
      const reference = await first.insertForPost(input);
      await expect(second.discardPost(reference)).rejects.toThrow('Unknown comment reference');
      expect(() => second.readPostRow({ id: reference.id })).toThrow('Unknown comment reference');
    });

    it('discards only the row of the reference and leaves the other rows of the page', async () => {
      const repository = createMongooseCommentRepository(Comment());
      const keep = await repository.insertForPost(input);
      const drop = await repository.insertForPost(input);
      await repository.discardPost(drop);
      expect(await Comment().countDocuments({ page: new Types.ObjectId(input.pageId) })).toBe(1);
      expect(await Comment().exists({ _id: new Types.ObjectId(keep.id) })).toBeTruthy();
    });

    it('populates the creator of the saved document itself, with no new Comment search', async () => {
      const repository = createMongooseCommentRepository(Comment());
      const reference = await repository.insertForPost(input);
      const capture = captureQueries();
      try {
        await repository.populatePostCreator(reference);
      } finally {
        capture.restore();
      }
      expect(capture.records.filter((record) => record.model === 'Comment')).toHaveLength(0);
      expect(capture.records.filter((record) => record.model === 'User')).toHaveLength(1);
      expect(repository.readPostRow(reference).creator).toMatchObject({ kind: 'user', user: { id: input.actorId } });
    });
  });
});
