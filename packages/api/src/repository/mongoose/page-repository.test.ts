import { Types } from 'mongoose';
import { pageListScopeToViewer } from 'src/models/page-list-read-filter';
import { creatorPageListMatch } from 'src/models/page-visibility';
import { readPageListScope, readViewer } from 'src/service/page-authorization-read';
import { captureQueries, readPreferenceMode } from 'src/test/authorization-fixtures';
import {
  describePageRepositoryContract,
  describeUserPageListRelationsContract,
  type PageListFixture,
  type PageListHarness,
} from 'src/test/page-list-repository-contract';
import { crowi } from 'src/test/setup';
import { createPageViaApi, createTestUser } from 'src/test/test-helpers';
import { PAGE_LIST_PAGE_SELECT } from 'src/util/page-list-projection';
import { toPageListRowResponse } from 'src/util/page-list-response';

import { createMongooseLikeRepository } from './like-repository';
import { createMongoosePageRepository } from './page-repository';
import { createMongooseSeenRepository } from './seen-repository';
import { createMongooseUserRepository } from './user-repository';

const oid = (id: string) => new Types.ObjectId(id);
const ids = (list: readonly string[]) => list.map(oid);

// A contract id becomes an ObjectId at the storage boundary, in the id-valued fields only.
const nativePage = (row: PageListFixture['pages'][number]) => ({
  ...row,
  _id: oid(row._id),
  creator: oid(row.creator),
  lastUpdateUser: row.lastUpdateUser === null ? null : oid(row.lastUpdateUser),
  grantedUsers: ids(row.grantedUsers),
  effectiveAccessPolicyId: oid(row.effectiveAccessPolicyId),
});
const nativeRelation = (row: PageListFixture['likes'][number]) => ({ _id: oid(row._id), page: oid(row.page), user: oid(row.user) });

const seed = async (fixture: PageListFixture): Promise<void> => {
  await cleanup(fixture);
  await crowi.model('User').collection.insertMany(fixture.users.map((row) => ({ ...row, _id: oid(row._id) })) as never);
  await crowi.model('Page').collection.insertMany(fixture.pages.map(nativePage) as never);
  await crowi.model('Like').collection.insertMany(fixture.likes.map(nativeRelation) as never);
  await crowi.model('Seen').collection.insertMany(fixture.seen.map(nativeRelation) as never);
};

const cleanup = async (fixture: PageListFixture): Promise<void> => {
  await Promise.all([
    crowi.model('User').collection.deleteMany({ _id: { $in: ids(fixture.ids.users) } } as never),
    crowi.model('Page').collection.deleteMany({ _id: { $in: ids(fixture.ids.pages) } } as never),
    crowi.model('Like').collection.deleteMany({ _id: { $in: ids(fixture.ids.likes) } } as never),
    crowi.model('Seen').collection.deleteMany({ _id: { $in: ids(fixture.ids.seen) } } as never),
  ]);
};

const harness =
  <R>(make: () => R) =>
  async (fixture: PageListFixture): Promise<PageListHarness<R>> => {
    await seed(fixture);
    return { repository: make(), cleanup: () => cleanup(fixture) };
  };

describePageRepositoryContract(
  'mongoose',
  harness(() => createMongoosePageRepository(crowi.model('Page'))),
);
describeUserPageListRelationsContract(
  'mongoose',
  harness(() => ({
    users: createMongooseUserRepository(crowi.model('User')),
    likes: createMongooseLikeRepository(crowi.model('Like')),
    seen: createMongooseSeenRepository(crowi.model('Seen')),
  })),
);

describe('mongoose page repository on stored data', () => {
  it('lists what the existing statics select for a real actor, with the same total, under the issued scope', async () => {
    const Page = crowi.model('Page');
    const { user: owner, accessToken } = await createTestUser({
      name: 'PLC owner',
      username: `plc-owner-${Date.now()}`,
      email: `plc-owner-${Date.now()}@example.test`,
    });
    const { user: viewerUser } = await createTestUser({
      name: 'PLC viewer',
      username: `plc-viewer-${Date.now()}`,
      email: `plc-viewer-${Date.now()}@example.test`,
    });
    const base = `/user/${owner.username}`;
    await createPageViaApi(accessToken, `${base}/one`, 'one');
    await createPageViaApi(accessToken, `${base}/deep/two`, 'two');
    await createPageViaApi(accessToken, `${base}/private`, 'private', 4);
    const repository = createMongoosePageRepository(Page);

    for (const actor of [owner, viewerUser]) {
      const scope = await readPageListScope(crowi, actor._id, 'live');
      const viewer = await readViewer(crowi, actor._id, 'read', { lifecycle: 'live' });
      expect(pageListScopeToViewer(scope).readFilter).toEqual(viewer.readFilter);

      const byCreator = await repository.listByCreator(owner._id.toString(), scope, { limit: 50, offset: 0 });
      const legacyRows = await Page.findListByCreator(owner, { limit: 50, offset: 0, select: PAGE_LIST_PAGE_SELECT }, viewer);
      expect(byCreator.rows.map((row) => row.id)).toEqual(legacyRows.map((row) => String(row._id)));
      expect(byCreator.total).toBe(await Page.countDocuments(creatorPageListMatch(owner._id, viewer)));

      const prefix = `${base}/`;
      const bySubpages = await repository.listSubpagesByUserNamespace(prefix, scope, { limit: 30, offset: 0 });
      const legacy = await Page.findSubpagesByUserNamespace(prefix, viewer, { limit: 30, offset: 0 });
      expect(bySubpages.rows.map((row) => row.id)).toEqual(legacy.rawPages.map((row) => String(row._id)));
      expect(bySubpages.total).toBe(legacy.total);
    }
    expect((await repository.listByCreator(owner._id.toString(), await readPageListScope(crowi, owner._id, 'live'), { limit: 50, offset: 0 })).total).toBe(3);
    expect((await repository.listByCreator(owner._id.toString(), await readPageListScope(crowi, viewerUser._id, 'live'), { limit: 50, offset: 0 })).total).toBe(
      2,
    );
  });

  it('gives a creator row its canonical revision without body, meta or AST, and a subpage row none', async () => {
    const { user: owner, accessToken } = await createTestUser({
      name: 'PLC rev',
      username: `plc-rev-${Date.now()}`,
      email: `plc-rev-${Date.now()}@example.test`,
    });
    const page = await createPageViaApi(accessToken, `/user/${owner.username}/rev`, 'the body of the page');
    const repository = createMongoosePageRepository(crowi.model('Page'));
    const scope = await readPageListScope(crowi, owner._id, 'live');

    const created = (await repository.listByCreator(owner._id.toString(), scope, { limit: 50, offset: 0 })).rows.find((row) => row.id === page._id);
    expect(created?.revision).toMatchObject({ path: page.path, contentType: 'markdown', author: { id: owner._id.toString(), username: owner.username } });
    expect(Object.keys(created?.revision ?? {})).not.toEqual(expect.arrayContaining(['body', 'meta', 'renderedAst']));
    expect(created?.creator).toMatchObject({ id: owner._id.toString(), username: owner.username });

    const sub = (await repository.listSubpagesByUserNamespace(`/user/${owner.username}/`, scope, { limit: 30, offset: 0 })).rows.find(
      (row) => row.id === page._id,
    );
    expect(sub).toBeDefined();
    expect(sub?.revision).toBeUndefined();
    expect(sub?.extended).toBeUndefined();
  });

  it('passes a legacy extended value that is not an object through to the response as it is', async () => {
    const Page = crowi.model('Page');
    const { user: owner } = await createTestUser({ name: 'PLC ext', username: `plc-ext-${Date.now()}`, email: `plc-ext-${Date.now()}@example.test` });
    const stored: Array<[string, unknown]> = [
      ['42', 42],
      ['not json at all', 'not json at all'],
      ['"a string"', 'a string'],
      ['null', null],
      ['[1,2]', [1, 2]],
    ];
    const rows = stored.map(([raw], index) => ({
      _id: new Types.ObjectId(),
      path: `/user/${owner.username}/ext-${index}`,
      creator: owner._id,
      lastUpdateUser: owner._id,
      grant: 1,
      grantedUsers: [],
      status: 'published',
      redirectTo: null,
      commentCount: 0,
      extended: raw,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
      updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
      accessGeneration: 0,
      accessPolicyTransition: null,
    }));
    await Page.collection.insertMany(rows as never);
    try {
      const repository = createMongoosePageRepository(Page);
      const scope = await readPageListScope(crowi, owner._id, 'live');
      const result = await repository.listByCreator(owner._id.toString(), scope, { limit: 50, offset: 0 });
      const byPath = new Map(result.rows.map((row) => [row.path, row]));
      for (const [index, [, expected]] of stored.entries()) {
        const row = byPath.get(`/user/${owner.username}/ext-${index}`);
        expect(row?.extended).toEqual(expected);
        const response = toPageListRowResponse({ ...(row as NonNullable<typeof row>), likerCount: 0, seenUsersCount: 0, isLiked: false });
        expect(response.extended).toEqual(expected);
      }
    } finally {
      await Page.collection.deleteMany({ _id: { $in: rows.map((row) => row._id) } } as never);
    }
  });

  it('reads like and seen counts from the primary in one grouped query each and the viewer likes in one query', async () => {
    const Like = crowi.model('Like');
    const Seen = crowi.model('Seen');
    const likeSpy = jest.spyOn(Like, 'getCountsByPageIds');
    const seenSpy = jest.spyOn(Seen, 'getCountsByPageIds');
    const likedSpy = jest.spyOn(Like, 'getLikedPageIdsByUser');
    const capture = captureQueries();
    try {
      const likes = createMongooseLikeRepository(Like);
      const seen = createMongooseSeenRepository(Seen);
      const pageIds = [new Types.ObjectId().toString(), new Types.ObjectId().toString()];
      await Promise.all([likes.countByPageIds(pageIds), seen.countByPageIds(pageIds), likes.findLikedPageIds(pageIds, new Types.ObjectId().toString())]);
      expect(likeSpy).toHaveBeenCalledTimes(1);
      expect(seenSpy).toHaveBeenCalledTimes(1);
      expect(likedSpy).toHaveBeenCalledTimes(1);
      for (const spy of [likeSpy, seenSpy, likedSpy]) expect(spy.mock.calls[0]?.at(-1)).toEqual({ readPreference: 'primary' });
      // The grouped counts are aggregates (not Query.exec), so only the liked-ids find shows up as a query.
      const finds = capture.records.filter((record) => record.op === 'find' && record.model === 'Like');
      expect(finds).toHaveLength(1);
      expect(readPreferenceMode(finds[0] as never)).toBe('primary');
    } finally {
      capture.restore();
      likeSpy.mockRestore();
      seenSpy.mockRestore();
      likedSpy.mockRestore();
    }
  });
});
