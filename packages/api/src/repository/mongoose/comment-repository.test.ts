import { Types } from 'mongoose';

import type { CommentDocument } from 'src/models/comment';
import { captureQueries } from 'src/test/authorization-fixtures';
import {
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
});
