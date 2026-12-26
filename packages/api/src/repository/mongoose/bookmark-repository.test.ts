import { Types } from 'mongoose';

import { captureQueries, collectionOf } from 'src/test/authorization-fixtures';
import * as hierarchy from 'src/test/hierarchy-fixtures';
import { crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';

import { createMongooseBookmarkRepository } from './bookmark-repository';

const ROOT = '/bookmark-repository';

describe('mongoose bookmark repository', () => {
  let owner: Awaited<ReturnType<typeof createTestUser>>;
  const pages: Record<string, string> = {};
  const bookmarkIds: Record<string, Types.ObjectId> = {};
  const stamp = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n));
  const repository = () => createMongooseBookmarkRepository(crowi.model('Bookmark'));
  const locate = (limit: number, offset = 0, repo = repository()) => repo.locateWindowByUser({ ownerId: String(owner.user._id), window: { limit, offset } });
  // Authorization is not this adapter's: a test marks what it wants completed.
  const readAll = async (limit: number, offset = 0) => {
    const repo = repository();
    const candidates = await locate(limit, offset, repo);
    candidates.forEach(repo.candidateStorage.markAuthorized);
    return { candidates, rows: await repo.completeReadable(candidates) };
  };

  beforeAll(async () => {
    owner = await createTestUser({ name: 'BR Owner', username: 'brOwner', email: 'br-owner@example.com' });
    const Page = crowi.model('Page');
    const make = async (name: string, options: Parameters<typeof hierarchy.readyPage>[2] = {}) => {
      const page = await hierarchy.readyPage(`${ROOT}/${name}`, owner.user, options);
      pages[name] = String(page._id);
      return page;
    };
    await make('pub-1');
    await make('pub-2');
    await make('trash', { status: 'deleted' });
    await make('private', { grant: Page.GRANT_OWNER });
    await make('pub-3');
    pages.missing = String(new Types.ObjectId());
    // Newest first: pub-3, private, missing, trash, pub-2, pub-1.
    const rows: [string, number][] = [
      ['pub-1', 1],
      ['pub-2', 2],
      ['trash', 3],
      ['missing', 4],
      ['private', 5],
      ['pub-3', 6],
    ];
    for (const [name, seconds] of rows) {
      bookmarkIds[name] = new Types.ObjectId();
      await collectionOf('bookmarks').insertOne({
        _id: bookmarkIds[name],
        page: new Types.ObjectId(pages[name]),
        user: owner.user._id,
        createdAt: stamp(seconds),
      });
    }
  });

  afterAll(async () => {
    await collectionOf('pages').deleteMany({ path: { $regex: `^${ROOT}` } });
    await collectionOf('bookmarks').deleteMany({ user: owner.user._id });
  });

  it('locates the newest stored window and leaves out a missing Page without making room for another', async () => {
    const candidates = await locate(4);
    expect(candidates).toEqual([{ pageId: pages['pub-3'] }, { pageId: pages.private }, { pageId: pages.trash }]);
    expect((await locate(6)).map(({ pageId }) => pageId)).toEqual([pages['pub-3'], pages.private, pages.trash, pages['pub-2'], pages['pub-1']]);
  });

  it('pages by offset over the stored rows and is empty past the last', async () => {
    expect((await locate(2, 4)).map(({ pageId }) => pageId)).toEqual([pages['pub-2'], pages['pub-1']]);
    expect(await locate(2, 6)).toEqual([]);
  });

  it('reads one window and one populate of the Page without its collaboration state, newest first', async () => {
    const capture = captureQueries();
    try {
      await locate(4);
    } finally {
      capture.restore();
    }
    const find = capture.records.find((record) => record.model === 'Bookmark');
    expect(find).toMatchObject({ op: 'find', filter: { user: owner.user._id }, options: { sort: { createdAt: -1 }, skip: 0, limit: 4 } });
    const pageReads = capture.records.filter((record) => record.model === 'Page');
    expect(pageReads).toHaveLength(1);
    expect(pageReads[0].fields).toMatchObject({ yjsState: 0 });
  });

  it('hands out candidates that are plain objects holding the Page id alone', async () => {
    const [candidate] = await locate(1);
    expect(Object.keys(candidate)).toEqual(['pageId']);
    expect(typeof candidate.pageId).toBe('string');
  });

  it('completes the authorized public rows with the stored id, user reference, time and plain page values', async () => {
    const { rows } = await readAll(4);
    // The private Page is dropped after the window was cut; a readable public trashed Page stays.
    expect(rows.map((row) => row.page.id)).toEqual([pages['pub-3'], pages.trash]);
    const [row] = rows;
    expect(row.id).toBe(String(bookmarkIds['pub-3']));
    expect(row.user).toEqual({ kind: 'reference', value: String(owner.user._id) });
    expect(row.createdAt).toEqual(stamp(6));
    expect(row.page).toMatchObject({ id: pages['pub-3'], path: `${ROOT}/pub-3`, creator: { id: String(owner.user._id) } });
    expect(Object.keys(row.page.revision ?? {})).not.toEqual(expect.arrayContaining(['body', 'meta', 'renderedAst']));
    const walk = (value: unknown): void => {
      if (value instanceof Date || value === null || value === undefined) return;
      expect(value instanceof Types.ObjectId).toBe(false);
      if (typeof value === 'object') Object.values(value as object).forEach(walk);
    };
    walk(row);
  });

  it('reads the revision and its author in the direct populate, and leaves a Page without a revision listed', async () => {
    const { rows } = await readAll(1);
    expect(rows[0].page.revision).toBeTruthy();
    await collectionOf('pages').updateOne({ _id: new Types.ObjectId(pages['pub-3']) }, { $unset: { revision: '' } });
    try {
      const without = await readAll(1);
      expect(without.rows.map((row) => row.page.id)).toEqual([pages['pub-3']]);
      expect(without.rows[0].page.revision).toBeFalsy();
    } finally {
      const latest = await collectionOf('revisions').findOne({ path: `${ROOT}/pub-3` });
      if (latest) await collectionOf('pages').updateOne({ _id: new Types.ObjectId(pages['pub-3']) }, { $set: { revision: latest._id } });
    }
  });

  it('drops a candidate that was not authorized and throws for one it never returned, even a copy', async () => {
    const repo = repository();
    const [first, second] = await locate(2, 0, repo);
    repo.candidateStorage.markAuthorized(first);
    expect((await repo.completeReadable([first, second])).map((row) => row.page.id)).toEqual([first.pageId]);
    await expect(repo.completeReadable([{ ...second }])).rejects.toThrow();
    expect(() => repo.candidateStorage.markAuthorized({ ...second })).toThrow();
    expect(() => repo.candidateStorage.getPage({ pageId: second.pageId })).toThrow();
  });

  it('judges the public condition after authorization on the very document, and completes without reading the database', async () => {
    const repo = repository();
    const candidates = await locate(6, 0, repo);
    candidates.forEach(repo.candidateStorage.markAuthorized);
    const capture = captureQueries();
    try {
      await repo.completeReadable(candidates);
      expect(capture.records).toHaveLength(0);
    } finally {
      capture.restore();
    }
    expect(repo.candidateStorage.getPage(candidates[0]).path).toBe(`${ROOT}/pub-3`);
  });

  it('is empty for an owner with no bookmark, rejects an owner id that is not an ObjectId, and counts every stored row', async () => {
    const stranger = await createTestUser({ name: 'BR Stranger', username: 'brStranger', email: 'br-stranger@example.com' });
    expect(await repository().locateWindowByUser({ ownerId: String(stranger.user._id), window: { limit: 10, offset: 0 } })).toEqual([]);
    await expect(repository().locateWindowByUser({ ownerId: 'nope', window: { limit: 1, offset: 0 } })).rejects.toThrow();
    expect(await repository().countByUserId(String(owner.user._id))).toBeGreaterThanOrEqual(6);
  });

  describe('a stored row whose user or id does not survive hydration', () => {
    const rawId = 'not-an-object-id';
    let arrayUserRow: Types.ObjectId;

    beforeAll(async () => {
      const Page = crowi.model('Page');
      const priv = await hierarchy.readyPage(`${ROOT}/bad-private`, owner.user, { grant: Page.GRANT_OWNER });
      const pub = await hierarchy.readyPage(`${ROOT}/bad-public`, owner.user);
      pages['bad-private'] = String(priv._id);
      pages['bad-public'] = String(pub._id);
      // Both rows match the owner's query yet hydrate without the field: a user stored as an array holding the owner,
      // and an `_id` that is a string no cast accepts.
      arrayUserRow = new Types.ObjectId();
      await collectionOf('bookmarks').insertOne({ _id: arrayUserRow, page: priv._id, user: [owner.user._id, new Types.ObjectId()], createdAt: stamp(60) });
      await collectionOf('bookmarks').insertOne({ _id: rawId as never, page: pub._id, user: owner.user._id, createdAt: stamp(50) });
    });

    afterAll(async () => {
      await collectionOf('bookmarks').deleteMany({ $or: [{ _id: arrayUserRow }, { _id: rawId as never }] });
    });

    it('hydrates the bad rows without the field, as the premise of the cases below', async () => {
      const hydrated = await crowi.model('Bookmark').find({ user: owner.user._id, page: { $in: [pages['bad-private'], pages['bad-public']] } });
      const byPage = new Map(hydrated.map((doc) => [String(doc.page), doc]));
      expect(byPage.get(pages['bad-private'])?.user).toBeUndefined();
      expect(String(byPage.get(pages['bad-public'])?._id)).not.toBe(rawId);
    });

    it('locates and completes without throwing when the bad rows are not authorized or their Page is not public', async () => {
      const repo = repository();
      const candidates = await locate(10, 0, repo);
      expect(candidates.slice(0, 2).map(({ pageId }) => pageId)).toEqual([pages['bad-private'], pages['bad-public']]);
      const [badPrivate, badPublic, ...rest] = candidates;
      // The private Page is authorized yet not public; the public one was never authorized.
      repo.candidateStorage.markAuthorized(badPrivate);
      rest.filter(({ pageId }) => pageId === pages['pub-3']).forEach(repo.candidateStorage.markAuthorized);
      const rows = await repo.completeReadable(candidates);
      expect(rows.map((row) => row.page.id)).toEqual([pages['pub-3']]);
      expect(badPublic.pageId).toBe(pages['bad-public']);
    });

    it('throws when a bad row is authorized and its Page is public', async () => {
      const repo = repository();
      const candidates = await locate(10, 0, repo);
      repo.candidateStorage.markAuthorized(candidates[1]);
      await expect(repo.completeReadable([candidates[1]])).rejects.toThrow();
    });
  });
});
