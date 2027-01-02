import request from 'supertest';
import { Types } from 'mongoose';
import { createPageListAccessAuthorizer } from 'src/adapters/mongoose/page-list-read-authorizer';
import { createPageReadAuthorizer } from 'src/adapters/mongoose/page-read-authorizer';
import { pageListScopeToViewer } from 'src/models/page-list-read-filter';
import { creatorPageListMatch } from 'src/models/page-visibility';
import { readPageListScope, readViewer } from 'src/service/page-authorization-read';
import { captureQueries, readPreferenceMode } from 'src/test/authorization-fixtures';
import {
  describeChildPageRepositoryContract,
  describePageAutocompleteRepositoryContract,
  describePageChildUpdaterRepositoryContract,
  describePageRepositoryContract,
  describePathListRepositoryContract,
  describeUserPageListRelationsContract,
  type PageListFixture,
  type PageListHarness,
} from 'src/test/page-list-repository-contract';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createPageViaApi, createTestUser } from 'src/test/test-helpers';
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
    // The seed turns the last editor's id into an ObjectId, which is what a scan then hands back.
    return { repository: make(), cleanup: () => cleanup(fixture), storedUpdaterRefOf: (value) => (value === null ? null : oid(value)) };
  };

describePageRepositoryContract(
  'mongoose',
  harness(() => createMongoosePageRepository(crowi.model('Page'))),
);
describePathListRepositoryContract(
  'mongoose',
  harness(() => createMongoosePageRepository(crowi.model('Page'))),
);
describeChildPageRepositoryContract(
  'mongoose',
  harness(() => createMongoosePageRepository(crowi.model('Page'))),
);
describePageAutocompleteRepositoryContract(
  'mongoose',
  harness(() => createMongoosePageRepository(crowi.model('Page'))),
);
describePageChildUpdaterRepositoryContract(
  'mongoose',
  harness(() => createMongooseUserRepository(crowi.model('User'))),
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

describe('mongoose page repository findView on stored data', () => {
  const setup = async (name: string) => {
    const { user, accessToken } = await createTestUser({ name, username: `${name}-${Date.now()}`, email: `${name}-${Date.now()}@example.test` });
    const repository = createMongoosePageRepository(crowi.model('Page'));
    const authorizers = createPageReadAuthorizer(crowi, repository.viewStorage, repository.mutationStorage);
    const view = async (target: Parameters<typeof authorizers.authorizeView>[0]['target'], actorId = user._id.toString()) => {
      const scope = await authorizers.authorizeView({ target, actorId, deniedRead: 'forbidden' });
      if (scope.kind !== 'allowed') throw new Error(`expected allowed, got ${scope.kind}`);
      return { scope, row: await repository.findView(scope) };
    };
    return { user, accessToken, repository, view };
  };
  const update = async (accessToken: string, pageId: string, body: string, revisionId: string) => {
    const res = await request(app).put('/api/pages').set(authHeaders(accessToken)).send({ page_id: pageId, body, revision_id: revisionId });
    expect(res.status).toBe(200);
    return res.body.page as { revision: { _id: string } };
  };

  it('reads an id and a path to the same row with the current revision, its body and its users', async () => {
    const { user, accessToken, view } = await setup('fv-current');
    const path = `/user/${user.username}/current`;
    const page = await createPageViaApi(accessToken, path, '# Title\n\nbody text');
    const byId = await view({ kind: 'id', pageId: page._id });
    const byPath = await view({ kind: 'path', path, revisionId: null });

    for (const { row } of [byId, byPath]) {
      expect(row).toMatchObject({
        id: page._id,
        path,
        revision: { path, body: '# Title\n\nbody text', contentType: 'markdown', author: { id: user._id.toString(), username: user.username } },
        renderSource: { body: '# Title\n\nbody text', contentType: 'markdown' },
        creator: { id: user._id.toString() },
        lastUpdateUser: { id: user._id.toString() },
      });
      expect(row?.createdAt).toBeInstanceOf(Date);
      expect(row?.revision?.createdAt).toBeInstanceOf(Date);
      expect(row?.latestRevision).toBe(row?.revision?.id);
    }
    expect(byPath.scope.pageId).toBe(page._id);
  });

  it('reads a named earlier version under the evidence the page was authorized on, keeping the latest id apart', async () => {
    const { user, accessToken, view } = await setup('fv-history');
    const path = `/user/${user.username}/history`;
    const first = (await request(app).post('/api/pages').set(authHeaders(accessToken)).send({ path, body: 'first' })).body.page as {
      _id: string;
      revision: { _id: string };
    };
    const second = await update(accessToken, first._id, 'second', first.revision._id);

    const old = await view({ kind: 'path', path, revisionId: first.revision._id });
    expect(old.row?.revision).toMatchObject({ id: first.revision._id, body: 'first' });
    expect(old.row?.renderSource?.body).toBe('first');
    expect(old.row?.latestRevision).toBe(second.revision._id);

    const current = await view({ kind: 'path', path, revisionId: null });
    expect(current.row?.revision?.id).toBe(second.revision._id);
    // An id read serves the current version and ignores any version a path would have named.
    expect((await view({ kind: 'id', pageId: first._id })).row?.revision?.id).toBe(second.revision._id);
  });

  it('answers null for a version that is not reachable on the page and keeps the scope unread', async () => {
    const { user, accessToken, view, repository } = await setup('fv-missing');
    const path = `/user/${user.username}/missing`;
    const page = await createPageViaApi(accessToken, path, 'text');
    const other = await createPageViaApi(accessToken, `${path}-other`, 'other');
    const otherRevision = (await request(app).get('/api/pages').set(authHeaders(accessToken)).query({ page_id: other._id })).body.page.revision._id as string;

    for (const revisionId of [new Types.ObjectId().toString(), otherRevision]) {
      const { scope, row } = await view({ kind: 'path', path, revisionId });
      expect(row).toBeNull();
      expect(repository.viewStorage.get(scope).completed).toBe(false);
    }
    // A revision id that is not an ObjectId is ignored: the current version is read.
    expect((await view({ kind: 'path', path, revisionId: 'not-an-id' })).row?.id).toBe(page._id);
  });

  it('hands the renderer plain meta values and the stored AST itself, never Mongoose subdocuments or arrays', async () => {
    const { user, accessToken, view, repository } = await setup('fv-plain');
    const path = `/user/${user.username}/plain`;
    const page = await createPageViaApi(accessToken, path, '# One\n\n## Two\n\n[[Other page]] and @someone\n\n```ts\nconst a = 1;\n```\n');
    const { scope, row } = await view({ kind: 'id', pageId: page._id });

    const stored = (await crowi.model('Revision').collection.findOne({ _id: new Types.ObjectId(row?.revision?.id) })) as {
      meta?: Record<string, unknown>;
      renderedAst?: unknown;
    };
    const isPlain = (value: unknown): boolean => {
      if (Array.isArray(value)) {
        return Object.getPrototypeOf(value) === Array.prototype && !('isMongooseArray' in value) && !('$__parent' in value) && value.every(isPlain);
      }
      if (value !== null && typeof value === 'object') {
        return (
          Object.getPrototypeOf(value) === Object.prototype &&
          !('$__' in value) &&
          !('$isMongooseDocumentArray' in value) &&
          Object.values(value).every(isPlain)
        );
      }
      return true;
    };
    for (const meta of [row?.revision?.meta, row?.renderSource?.meta]) {
      expect(meta?.toc?.length).toBeGreaterThan(0);
      expect(isPlain(meta)).toBe(true);
      expect(JSON.parse(JSON.stringify(meta))).toEqual(JSON.parse(JSON.stringify(stored.meta)));
    }
    // The Mixed AST is the stored value as the document holds it, passed on without a copy.
    const held = repository.viewStorage.get(scope).page?.revision as unknown as { renderedAst?: unknown };
    expect(row?.renderSource?.renderedAst).toBe(held.renderedAst);
    expect(JSON.parse(JSON.stringify(row?.renderSource?.renderedAst))).toEqual(JSON.parse(JSON.stringify(stored.renderedAst)));
  });

  it('refuses a scope this repository did not issue and a scope that was already bound', async () => {
    const { user, accessToken, view, repository } = await setup('fv-foreign');
    const page = await createPageViaApi(accessToken, `/user/${user.username}/foreign`, 'text');
    const { scope } = await view({ kind: 'id', pageId: page._id });
    const other = createMongoosePageRepository(crowi.model('Page'));
    await expect(other.findView(scope)).rejects.toThrow();
    expect(() => repository.viewStorage.remember(scope, repository.viewStorage.get(scope))).toThrow();
    await expect(repository.findView(Object.freeze({ kind: 'allowed' as const, pageId: page._id }))).rejects.toThrow();
  });
});

describe('mongoose page repository path lists on stored data', () => {
  const setup = async (name: string) => {
    const stamp = `${name}-${Date.now()}`;
    const { user, accessToken } = await createTestUser({ name, username: stamp, email: `${stamp}@example.test` });
    const repository = createMongoosePageRepository(crowi.model('Page'));
    const base = `/user/${user.username}/pl`;
    return { user, accessToken, repository, base, scopeOf: (lifecycle: 'live' | 'any') => readPageListScope(crowi, user._id, lifecycle) };
  };
  const put = async (accessToken: string, pageId: string, body: string, revisionId: string) => {
    const res = await request(app).put('/api/pages').set(authHeaders(accessToken)).send({ page_id: pageId, body, revision_id: revisionId });
    expect(res.status).toBe(200);
    return res.body.page as { revision: { _id: string } };
  };
  const options = { limit: 50, offset: 0, sort: 'path', order: 'asc', excludeIds: [] } as const;

  it('lists a path and a prefix like the existing statics, with canonical revisions without body and identity-bound rows', async () => {
    const { user, accessToken, repository, base, scopeOf } = await setup('plr-rows');
    for (const name of ['a', 'b', 'c']) await createPageViaApi(accessToken, `${base}/${name}`, `body of ${name}`);
    const scope = await scopeOf('live');
    const byPath = await repository.listByPath(`${base}/`, scope, options);
    expect(byPath.rows.map((row) => row.path)).toEqual([`${base}/a`, `${base}/b`, `${base}/c`]);
    expect(byPath.total).toBe(3);
    const viewer = await readViewer(crowi, user._id, 'read', { lifecycle: 'live' });
    const legacy = await crowi
      .model('Page')
      .findListByStartWith(`${base}/`, viewer, { limit: 50, offset: 0, sort: 'path', desc: 1, select: PAGE_LIST_PAGE_SELECT });
    expect(byPath.rows.map((row) => row.id)).toEqual(legacy.map((row) => String(row._id)));
    for (const row of byPath.rows) {
      expect(row.revision).toMatchObject({ path: row.path, contentType: 'markdown', author: { id: user._id.toString() } });
      expect(Object.keys(row.revision ?? {})).not.toEqual(expect.arrayContaining(['body', 'meta', 'renderedAst']));
      expect(row.creator).toMatchObject({ id: user._id.toString(), username: user.username });
      expect(repository.listStorage.getRowPage(row, scope)?._id.toHexString()).toBe(row.id);
      // A copy of a row, or the same row under another scope, is not a row this request read.
      expect(repository.listStorage.getRowPage({ ...row }, scope)).toBeUndefined();
      expect(repository.listStorage.getRowPage(row, await scopeOf('live'))).toBeUndefined();
    }

    const readable = await repository.listReadable(`${base}/`, scope, { ...options, excludeIds: [byPath.rows[0].id] });
    expect(readable.rows.map((row) => row.path)).toEqual([`${base}/b`, `${base}/c`]);
    expect(readable.total).toBe(2);
    expect(readable.rows.every((row) => row.revision && !('body' in row.revision))).toBe(true);
  });

  it('binds each row of a creator listing to the scope it was read under, by the identity of the row', async () => {
    const { user, accessToken, repository, base, scopeOf } = await setup('plr-creator');
    for (const name of ['a', 'b']) await createPageViaApi(accessToken, `${base}/${name}`, `body of ${name}`);
    const scope = await scopeOf('live');
    const { rows, total } = await repository.listByCreator(user._id.toHexString(), scope, { limit: 10, offset: 0 });
    expect(total).toBe(2);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(repository.listStorage.getRowPage(row, scope)?._id.toHexString()).toBe(row.id);
      expect(repository.listStorage.getRowPage({ ...row }, scope)).toBeUndefined();
      expect(repository.listStorage.getRowPage(row, await scopeOf('live'))).toBeUndefined();
    }
  });

  it('reads the same number of rows from the database for one row and for many', async () => {
    const { accessToken, repository, base, scopeOf } = await setup('plr-cost');
    const costOf = async (limit: number) => {
      const scope = await scopeOf('live');
      const capture = captureQueries();
      try {
        const result = await repository.listByPath(`${base}/`, scope, { ...options, limit });
        const perModel: Record<string, number> = {};
        for (const record of capture.records) perModel[`${record.model}.${record.op}`] = (perModel[`${record.model}.${record.op}`] ?? 0) + 1;
        return { rows: result.rows.length, perModel };
      } finally {
        capture.restore();
      }
    };
    for (let i = 0; i < 5; i++) await createPageViaApi(accessToken, `${base}/${i}`, `body ${i}`);
    const one = await costOf(1);
    const many = await costOf(5);
    expect([one.rows, many.rows]).toEqual([1, 5]);
    expect(many.perModel).toEqual(one.perModel);
    expect(one.perModel['Page.find']).toBe(1);
    expect(one.perModel['Page.countDocuments']).toBe(1);
  });

  it('locates, completes and reads the portal of a path, and refuses a candidate or a scope it did not issue', async () => {
    const { user, accessToken, repository, base, scopeOf } = await setup('plr-portal');
    const portalPath = `${base}/`;
    const created = await createPageViaApi(accessToken, portalPath, '# portal body');
    const scope = await scopeOf('any');

    const candidate = await repository.locatePortal(portalPath, null, scope);
    expect(candidate).toEqual({ id: created._id, revisionKind: 'canonical' });
    if (!candidate) throw new Error('no candidate');
    // Reading the row before completing it is refused.
    await expect(repository.readPortalRow(candidate, scope)).rejects.toThrow('not completed');
    expect(await repository.completePortal(candidate, scope)).toBe(candidate);
    const row = await repository.readPortalRow(candidate, scope);
    expect(row).toMatchObject({
      id: created._id,
      path: portalPath,
      revision: { body: '# portal body', contentType: 'markdown' },
      renderSource: { body: '# portal body' },
      creator: { id: user._id.toString() },
    });
    expect(repository.listStorage.getRowPage(row, scope)?._id.toHexString()).toBe(created._id);

    await expect(repository.completePortal({ ...candidate }, scope)).rejects.toThrow('Unknown portal candidate');
    await expect(repository.completePortal(candidate, await scopeOf('any'))).rejects.toThrow('Unknown portal candidate');
    expect(await repository.locatePortal(`${base}/nothing/`, null, scope)).toBeNull();
    await expect(repository.locatePortal(portalPath, null, await scopeOf('live'))).rejects.toThrow('any-lifecycle');
  });

  it('shows a trashed portal and treats an unusable revision id as the current version', async () => {
    const { accessToken, repository, base, scopeOf } = await setup('plr-trash');
    const created = await createPageViaApi(accessToken, `${base}/`, '# kept');
    await crowi.model('Page').collection.updateOne({ _id: new Types.ObjectId(created._id) }, { $set: { status: 'deleted' } });
    const scope = await scopeOf('any');
    const candidate = await repository.locatePortal(`${base}/`, 'not-an-id', scope);
    expect(candidate?.revisionKind).toBe('canonical');
    if (!candidate) throw new Error('no candidate');
    await repository.completePortal(candidate, scope);
    expect((await repository.readPortalRow(candidate, scope)).revision?.body).toBe('# kept');
  });

  it('serves an earlier version only once it is authorized for the candidate, and only if it belongs to the Page', async () => {
    const { accessToken, repository, base, scopeOf } = await setup('plr-history');
    const portalPath = `${base}/`;
    const first = (await request(app).post('/api/pages').set(authHeaders(accessToken)).send({ path: portalPath, body: 'first' })).body.page as {
      _id: string;
      revision: { _id: string };
    };
    await put(accessToken, first._id, 'second', first.revision._id);
    const other = await createPageViaApi(accessToken, `${base}/other`, 'other');
    const otherRevision = (await request(app).get('/api/pages').set(authHeaders(accessToken)).query({ page_id: other._id })).body.page.revision._id as string;
    const scope = await scopeOf('any');
    const access = createPageListAccessAuthorizer(crowi, repository.listStorage);

    const candidate = await repository.locatePortal(portalPath, first.revision._id, scope);
    expect(candidate?.revisionKind).toBe('historical');
    if (!candidate) throw new Error('no candidate');
    // Completing an earlier version nobody authorized is refused before anything is read.
    await expect(repository.completePortal(candidate, scope)).rejects.toThrow('not authorized');
    expect(await access.authorizePortalRevision(candidate, scope)).toBe(true);
    expect(await repository.completePortal(candidate, scope)).toBe(candidate);
    expect((await repository.readPortalRow(candidate, scope)).revision?.body).toBe('first');

    // A revision of another Page is authorized as the Page's version evidence but is not reachable on it.
    const foreign = await repository.locatePortal(portalPath, otherRevision, scope);
    if (!foreign) throw new Error('no candidate');
    expect(await access.authorizePortalRevision(foreign, scope)).toBe(true);
    expect(await repository.completePortal(foreign, scope)).toBeNull();
  });
});

describe('mongoose page repository child scan and completion on stored data', () => {
  const Page = () => crowi.model('Page');
  const ROOT = `/pcs-${Date.now()}`;
  let viewer: Awaited<ReturnType<typeof createTestUser>>['user'];
  let other: Awaited<ReturnType<typeof createTestUser>>['user'];

  beforeAll(async () => {
    viewer = (await createTestUser({ name: 'PCS viewer', username: `pcs-viewer-${Date.now()}`, email: `pcs-viewer-${Date.now()}@example.test` })).user;
    other = (await createTestUser({ name: 'PCS other', username: `pcs-other-${Date.now()}`, email: `pcs-other-${Date.now()}@example.test` })).user;
  });

  afterEach(async () => {
    await Page().collection.deleteMany({ path: { $regex: `^${ROOT}` } });
  });

  // A stored row as the Page model writes it, so the read filter admits it (a public row of one creator).
  const rawRow = (path: string, extra: Record<string, unknown> = {}) => ({
    _id: new Types.ObjectId(),
    path,
    creator: other._id,
    lastUpdateUser: other._id,
    grant: 1,
    grantedUsers: [],
    status: 'published',
    redirectTo: null,
    accessGeneration: 0,
    accessPolicyTransition: null,
    commentCount: 0,
    extended: '{}',
    createdAt: new Date(),
    updatedAt: new Date(),
    contentType: 'markdown',
    ...extra,
  });
  const scopeOf = (actor: { _id: Types.ObjectId }) => readPageListScope(crowi, actor._id, 'live');

  it('reads the stored last editor and update time exactly as they are, whatever their type', async () => {
    const editors: [string, unknown][] = [
      ['missing', undefined],
      ['null', null],
      ['empty', ''],
      ['id', new Types.ObjectId()],
      ['number', 123],
      ['upper hex', 'ABCDEF0123456789ABCDEF01'],
      ['junk', 'not-an-id'],
    ];
    const times: [string, unknown][] = [
      ['date', new Date('2026-02-03T04:05:06Z')],
      ['iso string', '2026-02-03T04:05:06.000Z'],
      ['plain string', 'tuesday'],
      ['empty', ''],
      ['missing', undefined],
      ['null', null],
      ['number', 12345],
    ];
    const docs = [
      ...editors.map(([name, value]) => rawRow(`${ROOT}/editor/${name}`, value === undefined ? {} : { lastUpdateUser: value })),
      ...times.map(([name, value]) => rawRow(`${ROOT}/time/${name}`, value === undefined ? {} : { updatedAt: value })),
    ];
    for (const doc of docs) {
      if (doc.path.includes('/editor/missing')) delete (doc as Record<string, unknown>).lastUpdateUser;
      if (doc.path.includes('/time/missing')) delete (doc as Record<string, unknown>).updatedAt;
    }
    await Page().collection.insertMany(docs as never);
    const repository = createMongoosePageRepository(Page());
    const scope = await scopeOf(viewer);

    const scanned = await repository.listChildDescendants(`${ROOT}/`, scope);
    const completed = await repository.findAutocompleteCandidates(ROOT, 'prefix', scope);
    expect(scanned).toHaveLength(docs.length);
    expect(completed).toHaveLength(docs.length);
    for (const doc of docs) {
      const row = scanned.find((candidate) => candidate.id === String(doc._id));
      const candidate = completed.find((entry) => entry.id === String(doc._id));
      expect(row?.storedUpdaterRef).toEqual(doc.lastUpdateUser);
      expect(row?.storedUpdaterRef === undefined).toBe(doc.lastUpdateUser === undefined);
      expect(row?.storedUpdatedAt).toEqual(doc.updatedAt);
      expect(candidate?.storedUpdatedAt).toEqual(doc.updatedAt);
      expect(row?.storedUpdatedAt === undefined).toBe(doc.updatedAt === undefined);
    }
    const byPath = (path: string) => scanned.find((row) => row.path === path);
    expect(byPath(`${ROOT}/time/date`)?.storedUpdatedAt).toBeInstanceOf(Date);
    expect(byPath(`${ROOT}/editor/id`)?.storedUpdaterRef).toBeInstanceOf(Types.ObjectId);
  });

  it('reads a literal, case-sensitive prefix with only the fields a node needs, under the scope, with no sort or limit', async () => {
    await Page().collection.insertMany([
      rawRow(`${ROOT}/a.b/one`),
      rawRow(`${ROOT}/axb/two`),
      rawRow(`${ROOT.toUpperCase()}/a.b/three`),
      rawRow(`${ROOT}/a.b/private`, { grant: 4, grantedUsers: [other._id] }),
      rawRow(`${ROOT}/a.b/ (x)+`),
    ] as never);
    const repository = createMongoosePageRepository(Page());
    const capture = captureQueries();
    let rows: Awaited<ReturnType<typeof repository.listChildDescendants>>;
    try {
      rows = await repository.listChildDescendants(`${ROOT}/a.b/`, await scopeOf(viewer));
    } finally {
      capture.restore();
    }
    expect(rows.map((row) => row.path).sort()).toEqual([`${ROOT}/a.b/ (x)+`, `${ROOT}/a.b/one`].sort());
    const scan = capture.records.find(
      (record) => record.model === 'Page' && record.op === 'find' && (record.filter.path as RegExp | undefined)?.source?.includes('a\\.b'),
    );
    expect(scan?.fields).toEqual({ _id: 1, path: 1, status: 1, updatedAt: 1, lastUpdateUser: 1, contentType: 1 });
    expect(scan?.filter).toHaveProperty('$and');
    expect(scan?.options).not.toHaveProperty('sort');
    expect(scan?.options).not.toHaveProperty('limit');
  });

  it('keeps the candidate cap after the scope: unreadable matches past 200 do not push a readable one out', async () => {
    const hidden = Array.from({ length: 205 }, (_, i) => rawRow(`${ROOT}/cap/hidden-${i}`, { grant: 4, grantedUsers: [other._id] }));
    await Page().collection.insertMany([...hidden, rawRow(`${ROOT}/cap/visible`)] as never);
    const repository = createMongoosePageRepository(Page());
    const found = await repository.findAutocompleteCandidates(`${ROOT}/cap/`, 'prefix', await scopeOf(viewer));
    expect(found.map((row) => row.path)).toEqual([`${ROOT}/cap/visible`]);
  });

  it('returns the first 200 readable matches by path, with only the fields a completion needs', async () => {
    await Page().collection.insertMany(Array.from({ length: 230 }, (_, i) => rawRow(`${ROOT}/many/p-${String(i).padStart(3, '0')}`)) as never);
    const repository = createMongoosePageRepository(Page());
    const scope = await scopeOf(viewer);
    const capture = captureQueries();
    let found: Awaited<ReturnType<typeof repository.findAutocompleteCandidates>>;
    try {
      found = await repository.findAutocompleteCandidates(`${ROOT}/many/P-`, 'prefix', scope);
    } finally {
      capture.restore();
    }
    expect(found.map((row) => row.path)).toEqual(Array.from({ length: 200 }, (_, i) => `${ROOT}/many/p-${String(i).padStart(3, '0')}`));
    const query = capture.records.find(
      (record) => record.model === 'Page' && record.op === 'find' && (record.filter.path as RegExp | undefined)?.source?.includes('many'),
    );
    expect(query?.fields).toEqual({ _id: 1, path: 1, updatedAt: 1 });
    expect(query?.options).toMatchObject({ limit: 200, sort: { path: 1 } });
  });

  it('reads whole matches first and stops at the tier that found enough', async () => {
    await Page().collection.insertMany([
      ...Array.from({ length: 205 }, (_, i) => rawRow(`${ROOT}/tier/a-zqmeeting-${i}`)),
      rawRow(`${ROOT}/tier/zqmeeting-notes`),
      rawRow(`${ROOT}/tier/zqmeeting`),
    ] as never);
    const repository = createMongoosePageRepository(Page());
    const scope = await scopeOf(viewer);
    const paths = async (wanted?: number) => (await repository.findAutocompleteCandidates('zqMeeting', 'substring', scope, wanted)).map((row) => row.path);
    expect(await paths(1)).toEqual([`${ROOT}/tier/zqmeeting`]);
    expect(await paths(2)).toEqual([`${ROOT}/tier/zqmeeting`, `${ROOT}/tier/zqmeeting-notes`]);
    expect((await paths()).slice(0, 2)).toEqual([`${ROOT}/tier/zqmeeting`, `${ROOT}/tier/zqmeeting-notes`]);
    const withoutSlash = `${ROOT}/tier/zqmeeting`.slice(1);
    expect((await repository.findAutocompleteCandidates(withoutSlash, 'substring', scope, 1)).map((row) => row.path)).toEqual([`${ROOT}/tier/zqmeeting`]);
  });
});

describe('mongoose user repository page child updaters on stored data', () => {
  it('turns a stored createdAt-less user into the same plain values and rejects an id that is not an ObjectId', async () => {
    const id = new Types.ObjectId();
    await crowi
      .model('User')
      .collection.insertOne({ _id: id, username: `pcu-${Date.now()}`, name: 'No Created', email: 'pcu@example.test', status: 2 } as never);
    try {
      const users = createMongooseUserRepository(crowi.model('User'));
      const [row] = await users.findPageChildUpdatersByIds([String(id)]);
      expect(row).toEqual({
        id: String(id),
        username: expect.any(String),
        name: 'No Created',
        email: 'pcu@example.test',
        image: undefined,
        createdAt: undefined,
        status: 2,
      });
      await expect(users.findPageChildUpdatersByIds(['not-an-id'])).rejects.toThrow();
    } finally {
      await crowi.model('User').collection.deleteOne({ _id: id } as never);
    }
  });

  it('sends no query for no ids', async () => {
    const capture = captureQueries();
    try {
      expect(await createMongooseUserRepository(crowi.model('User')).findPageChildUpdatersByIds([])).toEqual([]);
    } finally {
      capture.restore();
    }
    expect(capture.records).toEqual([]);
  });
});
