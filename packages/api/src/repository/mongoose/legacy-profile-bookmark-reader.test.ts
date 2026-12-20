import { Types } from 'mongoose';

import { collectionOf } from 'src/test/authorization-fixtures';
import * as hierarchy from 'src/test/hierarchy-fixtures';
import { crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';

import { createMongooseLegacyProfileBookmarkReader } from './legacy-profile-bookmark-reader';

const ROOT = '/legacy-bookmark-reader';

describe('legacy profile bookmark reader', () => {
  let owner: Awaited<ReturnType<typeof createTestUser>>;
  let viewer: Awaited<ReturnType<typeof createTestUser>>;
  const pages: Record<string, string> = {};
  const bookmarkIds: Record<string, Types.ObjectId> = {};
  const stamp = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n));
  const read = (limit: number, offset = 0) =>
    createMongooseLegacyProfileBookmarkReader(crowi.model('Bookmark'))({
      ownerId: String(owner.user._id),
      actorId: String(viewer.user._id),
      window: { limit, offset },
    });

  beforeAll(async () => {
    owner = await createTestUser({ name: 'LB Owner', username: 'lbOwner', email: 'lb-owner@example.com' });
    viewer = await createTestUser({ name: 'LB Viewer', username: 'lbViewer', email: 'lb-viewer@example.com' });
    const Page = crowi.model('Page');
    const make = async (name: string, options: Parameters<typeof hierarchy.readyPage>[2] = {}) => {
      const page = await hierarchy.readyPage(`${ROOT}/${name}`, owner.user, options);
      pages[name] = String(page._id);
      return page;
    };
    // Newest first: pub-3, private, missing, trash, pub-2, pub-1. A window of 4 takes the first four.
    await make('pub-1');
    await make('pub-2');
    await make('trash', { status: 'deleted' });
    await make('private', { grant: Page.GRANT_OWNER });
    await make('pub-3');
    pages.missing = String(new Types.ObjectId());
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

  it('selects the newest window of stored bookmarks first, then drops what the viewer may not read without filling the gap', async () => {
    const rows = await read(4);
    // The private Page and the bookmark of a missing Page are dropped after the window was cut; a readable public trashed Page stays.
    expect(rows.map((row) => row.page.id)).toEqual([pages['pub-3'], pages.trash]);
    const wider = await read(6);
    expect(wider.map((row) => row.page.id)).toEqual([pages['pub-3'], pages.trash, pages['pub-2'], pages['pub-1']]);
  });

  it('pages by offset over the stored rows, not over the readable ones', async () => {
    const rows = await read(2, 4);
    expect(rows.map((row) => row.page.id)).toEqual([pages['pub-2'], pages['pub-1']]);
    expect(await read(2, 6)).toEqual([]);
  });

  it('returns each bookmark id, the stored user reference as a string, its time and plain page values', async () => {
    const [row] = await read(1);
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

  it('is empty for an owner with no bookmark', async () => {
    const rows = await createMongooseLegacyProfileBookmarkReader(crowi.model('Bookmark'))({
      ownerId: String(viewer.user._id),
      actorId: String(owner.user._id),
      window: { limit: 10, offset: 0 },
    });
    expect(rows).toEqual([]);
  });

  it('rejects an owner or actor id that is not an ObjectId', async () => {
    const reader = createMongooseLegacyProfileBookmarkReader(crowi.model('Bookmark'));
    await expect(reader({ ownerId: 'nope', actorId: String(viewer.user._id), window: { limit: 1, offset: 0 } })).rejects.toThrow();
    await expect(reader({ ownerId: String(owner.user._id), actorId: 'nope', window: { limit: 1, offset: 0 } })).rejects.toThrow();
  });
});
