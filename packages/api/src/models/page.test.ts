import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { type PageCallerAccess, RESERVED_TOP_LEVEL_NAMES, USER_TAB_NAMES } from '@crowi/api-contract';
import mongoose, { Types } from 'mongoose';
import { ArtifactInternalError } from 'src/artifact/ingest';
import { toPageChildrenResponse } from 'src/hono/handlers/page-children';
import { createPageListReadAuthorizer } from 'src/adapters/mongoose/page-list-read-authorizer';
import {
  ensurePageIndexes,
  isTransitionalPageStatus,
  PageContentTypeConflictError,
  readRawPageRowForAuthorization,
  STATUS_DELETED,
  STATUS_PUBLISHED,
  STATUS_RENAMING,
  STATUSES,
  visiblePageGrantOr,
} from 'src/models/page';
import { readUserAuthorizationState } from 'src/models/user-authorization-state';
import { createMongoosePageRepository } from 'src/repository/mongoose/page-repository';
import { createMongooseUserRepository } from 'src/repository/mongoose/user-repository';
import { createPageChildrenService } from 'src/service/page-children';
import { PAGE_CONTENT_COMMAND_PROFILES, PAGE_WRITE_COMMANDS } from 'src/service/page-access/page-write-registry';
import { ProtectedPageWriteConflictError } from 'src/service/page-access/protected-page-write';
import * as pageAuthorizationEvaluator from 'src/service/page-authorization-evaluator';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { authorizePageRead, readViewer } from 'src/service/page-authorization-read';
import { systemPageCreation, userPageCreation, withPageWriteAuthorization } from 'src/service/page-authorization-write';
import { trashPageCommand } from 'src/service/page-history/commands/trash';
import { changePageVisibility } from 'src/service/page-history/commands/visibility';
import * as contentSequence from 'src/service/page-history/content-sequence';
import { PageHistoryOutboxMalformedError } from 'src/service/page-history/pending-entry-shape';
import {
  binding,
  captureNativeCalls,
  failNativeCalls,
  makeUser,
  newDriverFailure,
  pageUnder,
  publishPolicy,
  claimWithKey,
} from 'src/test/authorization-fixtures';
import { readyPage } from 'src/test/hierarchy-fixtures';
import { creationFor, enableArmsForTest, pushRevisionForTest, resetArmsForTest, updatePageForTest } from 'src/test/page-write-helpers';
import { allocateContentSequence } from 'src/service/page-history/content-sequence';
import { crowi, Fixture } from 'src/test/setup';
import { PAGE_LIST_PAGE_SELECT } from 'src/util/page-list-projection';

/**
 * The sidebar of `path` for `actor`, through the real repositories and authorizer and the children service, as the
 * response body's nodes. `projectAccess` stands in for the access projection: it gets the ids of the rows asked for.
 */
const listChildSegmentsForTest = async (
  path: string,
  actor: { _id: Types.ObjectId },
  depth: 1 | 2 = 1,
  projectAccess?: (ids: readonly string[]) => Promise<ReadonlyMap<string, PageCallerAccess | null>>,
) => {
  const list = createPageChildrenService({
    authorizer: createPageListReadAuthorizer(crowi),
    pages: createMongoosePageRepository(crowi.model('Page')),
    users: createMongooseUserRepository(crowi.model('User')),
    access: {
      projectCallerAccess: async (batches) =>
        Promise.all(batches.map(async ({ rows }) => (projectAccess ? projectAccess(rows.map((row) => row.id)) : new Map()))),
    },
  });
  return toPageChildrenResponse(await list({ actorId: actor._id.toHexString(), path, depth, credential: { kind: 'web', scopes: new Set() } })).children;
};

/** The read viewer a reading surface would resolve for `user`. */
const viewerOf = (user: { _id: Types.ObjectId }, lifecycle: 'live' | 'any' = 'live') => readViewer(crowi, user._id, 'read', { lifecycle });

describe('Page', () => {
  let Page;
  let User;
  let createdPages;
  let createdUsers;

  beforeAll((done) => {
    Page = crowi.model('Page');
    User = crowi.model('User');

    Promise.resolve()
      .then(() => {
        const userFixture = [
          { name: 'Anon 0', username: 'anonymous0', email: 'anonymous0@example.com' },
          { name: 'Anon 1', username: 'anonymous1', email: 'anonymous1@example.com' },
        ];

        return Fixture.generate('User', userFixture);
      })
      .then((testUsers) => {
        createdUsers = testUsers;
        const testUser0 = testUsers[0];

        const fixture = [
          {
            path: '/user/anonymous/memo',
            grant: Page.GRANT_RESTRICTED,
            grantedUsers: [testUser0],
            creator: testUser0,
          },
          {
            path: '/grant/public',
            grant: Page.GRANT_PUBLIC,
            grantedUsers: [testUser0],
            creator: testUser0,
          },
          {
            path: '/grant/restricted',
            grant: Page.GRANT_RESTRICTED,
            grantedUsers: [testUser0],
            creator: testUser0,
          },
          {
            path: '/grant/specified',
            grant: Page.GRANT_SPECIFIED,
            grantedUsers: [testUser0],
            creator: testUser0,
          },
          {
            path: '/grant/owner',
            grant: Page.GRANT_OWNER,
            grantedUsers: [testUser0],
            creator: testUser0,
          },
          {
            path: '/page/for/extended',
            grant: Page.GRANT_PUBLIC,
            creator: testUser0,
            extended: { hoge: 1 },
          },
        ];

        return Fixture.generate('Page', fixture).then((pages) => {
          createdPages = pages;
          done();
        });
      });
  });

  describe('.isPublic', () => {
    describe('with a public page', () => {
      test('should return true', async () => {
        const page = await Page.findOne({ path: '/grant/public' });
        expect(page.isPublic()).toBe(true);
      });
    });
    ['restricted', 'specified', 'owner'].forEach((grant) => {
      describe('with a ' + grant + ' page', () => {
        test('should return false', async () => {
          const page = await Page.findOne({ path: '/grant/' + grant });
          expect(page.isPublic()).toBe(false);
        });
      });
    });
  });

  describe('.getDeletedPageName', () => {
    test('should return trash page name', () => {
      expect(Page.getDeletedPageName('/hoge')).toBe('/trash/hoge');
      expect(Page.getDeletedPageName('hoge')).toBe('/trash/hoge');
    });
  });
  describe('.getRevertDeletedPageName', () => {
    test('should return reverted trash page name', () => {
      expect(Page.getRevertDeletedPageName('/hoge')).toBe('/hoge');
      expect(Page.getRevertDeletedPageName('/trash/hoge')).toBe('/hoge');
      expect(Page.getRevertDeletedPageName('/trash/hoge/trash')).toBe('/hoge/trash');
    });
  });

  describe('.isDeletableName', () => {
    test('should decide deletable or not', () => {
      expect(Page.isDeletableName('/hoge')).toBe(true);
      expect(Page.isDeletableName('/user/xxx')).toBe(false);
      expect(Page.isDeletableName('/user/xxx123')).toBe(false);
      // The trailing-slash variant is the same user-home portal page, guarded
      // since the rename/delete bypass fix (USER_HOME_PAGE_PATH allows `/?$`).
      expect(Page.isDeletableName('/user/xxx/')).toBe(false);
      expect(Page.isDeletableName('/user/xxx/hoge')).toBe(true);
    });
  });

  describe('.isCreatableName', () => {
    it.each(RESERVED_TOP_LEVEL_NAMES)('rejects the reserved top-level name /%s', (name) => {
      expect(Page.isCreatableName(`/${name}`)).toBe(false);
      expect(Page.isCreatableName(`/${name}/x`)).toBe(false);
    });

    it.each(USER_TAB_NAMES)('rejects the reserved user tab /user/alice/%s', (tab) => {
      expect(Page.isCreatableName(`/user/alice/${tab}`)).toBe(false);
    });

    test('should decide creatable or not', () => {
      expect(Page.isCreatableName('/hoge')).toBe(true);

      // edge cases
      expect(Page.isCreatableName('/me')).toBe(false);
      expect(Page.isCreatableName('/me/')).toBe(false);
      expect(Page.isCreatableName('/me/x')).toBe(false);
      expect(Page.isCreatableName('/meeting')).toBe(true);
      expect(Page.isCreatableName('/meeting/x')).toBe(true);

      // end with "edit"
      expect(Page.isCreatableName('/meeting/edit')).toBe(false);

      // under score
      expect(Page.isCreatableName('/_')).toBe(false);
      expect(Page.isCreatableName('/_r/x')).toBe(false);
      expect(Page.isCreatableName('/_api')).toBe(false);
      expect(Page.isCreatableName('/_apix')).toBe(false);
      expect(Page.isCreatableName('/_api/x')).toBe(false);

      expect(Page.isCreatableName('/hoge/xx.md')).toBe(false);

      // start with https?
      expect(Page.isCreatableName('/http://demo.crowi.wiki/user/sotarok/hoge')).toBe(false);
      expect(Page.isCreatableName('/https://demo.crowi.wiki/user/sotarok/hoge')).toBe(false);
      expect(Page.isCreatableName('http://demo.crowi.wiki/user/sotarok/hoge')).toBe(false);
      expect(Page.isCreatableName('https://demo.crowi.wiki/user/sotarok/hoge')).toBe(false);

      expect(Page.isCreatableName('/ the / path / with / space')).toBe(false);

      let forbidden: string[] = [];
      forbidden = ['installer', 'register', 'login', 'logout', 'admin', 'files', 'trash', 'paste', 'comments', 'api'];
      for (let i = 0; i < forbidden.length; i++) {
        const pn = forbidden[i];
        expect(Page.isCreatableName('/' + pn + '')).toBe(false);
        expect(Page.isCreatableName('/' + pn + '/')).toBe(false);
        expect(Page.isCreatableName('/' + pn + '/abc')).toBe(false);
      }
      // the prefix match is segment-bounded — `/apiary` is a real word, not
      // the `/api` namespace.
      expect(Page.isCreatableName('/apiary')).toBe(true);

      forbidden = ['bookmarks', 'comments', 'activities', 'pages', 'recent-create', 'recent-edit'];
      for (let i = 0; i < forbidden.length; i++) {
        const pn = forbidden[i];
        expect(Page.isCreatableName('/user/aoi/' + pn)).toBe(false);
        expect(Page.isCreatableName('/user/aoi/x/' + pn)).toBe(true);
      }

      // `/user` and `/user/` are the member directory — no portal/page here,
      // but individual user pages (and their sub-portals) stay creatable.
      expect(Page.isCreatableName('/user')).toBe(false);
      expect(Page.isCreatableName('/user/')).toBe(false);
      expect(Page.isCreatableName('/user/aoi')).toBe(true);
      expect(Page.isCreatableName('/user/aoi/')).toBe(true);
    });
  });

  describe('.isCreator', () => {
    describe('with creator', () => {
      test('should return true', async () => {
        const page = await Page.findOne({ path: '/user/anonymous/memo' });

        const user = await User.findOne({ email: 'anonymous0@example.com' });
        expect(page.isCreator(user)).toBe(true);

        const user1 = await User.findOne({ email: 'anonymous1@example.com' });
        expect(page.isCreator(user1)).toBe(false);
      });
    });
  });

  describe('.isGrantedFor', () => {
    describe('with a granted user', () => {
      test('should return true', async () => {
        const user = await User.findOne({ email: 'anonymous0@example.com' });
        const page = await Page.findOne({ path: '/user/anonymous/memo' });
        expect(page.isGrantedFor(user)).toBe(true);
      });
    });

    describe('with a public page', () => {
      test('should return true', async () => {
        const user = await User.findOne({ email: 'anonymous1@example.com' });
        const page = await Page.findOne({ path: '/grant/public' });
        expect(page.isGrantedFor(user)).toBe(true);
      });
    });

    describe('with a restricted page and an user who has no grant', () => {
      test('should return false', async () => {
        const user = await User.findOne({ email: 'anonymous1@example.com' });
        const page = await Page.findOne({ path: '/grant/restricted' });
        expect(page.isGrantedFor(user)).toBe(false);
      });
    });

    describe('with a populated grantedUsers array', () => {
      test('should return true for a member found via ObjectId value equality, not reference identity', async () => {
        const user = await User.findOne({ email: 'anonymous0@example.com' });
        const page = await Page.findOne({ path: '/grant/restricted' }).populate('grantedUsers');
        // `user` and the populated `grantedUsers` entries are distinct
        // document instances loaded from separate queries — `indexOf`
        // (reference/primitive comparison) would fail to match them even
        // though the underlying ObjectId is the same value.
        expect(page.grantedUsers[0]).not.toBe(user);
        expect(page.isGrantedFor(user)).toBe(true);
      });
    });
  });

  describe('Extended field', () => {
    describe('Page model に削除名が無い', () => {
      test('the extended-field writers and the other dead Page writers are gone', async () => {
        const page = await Page.findOne({ path: '/page/for/extended' });
        expect(page.updateSlackChannel).toBeUndefined();
        expect(page.updateExtended).toBeUndefined();
        for (const name of ['deletePage', 'revertDeletedPage', 'renameTree', 'pushToGrantedUsers', 'updateRevision']) {
          expect(Page[name]).toBeUndefined();
        }
      });
    });
  });

  describe('RFC-0003 collab fields', () => {
    test('new pages default currentRevision / yjsState / yjsCheckpointAt to null', async () => {
      // Phase 1 only adds the schema fields; the Phase 5 save flow
      // writes them. Until then a freshly-created page must surface
      // them as `null` so callers can branch on "no live state yet".
      const page = await Page.findOne({ path: '/grant/public' }).select('+yjsState');
      expect(page.currentRevision).toBeNull();
      expect(page.yjsState).toBeNull();
      expect(page.yjsCheckpointAt).toBeNull();
    });

    test('round-trips a Buffer yjsState write through Mongo', async () => {
      const page = await Page.findOne({ path: '/grant/public' });
      const snapshot = Buffer.from([0xaa, 0xbb, 0xcc]);
      page.yjsState = snapshot;
      page.yjsCheckpointAt = new Date('2026-05-14T00:00:00Z');
      await page.save();

      const reloaded = await Page.findById(page._id).select('+yjsState');
      const asBuffer = Buffer.isBuffer(reloaded.yjsState) ? reloaded.yjsState : Buffer.from((reloaded.yjsState as any).buffer);
      expect(asBuffer.equals(snapshot)).toBe(true);
      expect(reloaded.yjsCheckpointAt?.toISOString()).toBe('2026-05-14T00:00:00.000Z');
    });
  });

  describe('RFC-0021 Phase 2c-2 transition fields', () => {
    test('historyTransition has no schema default, so an untouched page never stores the field', async () => {
      // Load-bearing: the entering CAS pins `{ historyTransition: null }`,
      // which Mongo matches against absent AND explicitly-null. A default
      // would put a value on every legacy page the moment it is hydrated, and
      // the next unrelated `save()` would write it back — quietly turning
      // "never transitioned" into a stored state. Read raw, because hydration
      // is exactly what would hide the difference.
      const page = await Page.findOne({ path: '/grant/public' });
      page.body = 'touch me';
      await page.save();

      const raw = await Page.collection.findOne({ _id: page._id });
      expect('historyTransition' in raw).toBe(false);
    });

    test('creating a page writes no history event, and the first content write is sequence 1', async () => {
      // RFC-0021 Phase 2c-2a deliberately does NOT record `page_created`. There
      // is no correct place for it: before the page is promoted the command
      // skeleton has no sequence to hand out, and after promotion the seed
      // revision has already taken sequence 1 — so a creation event would sort
      // AFTER the first body, which is backwards. Recording that here means a
      // future attempt to add it has to change this test deliberately rather
      // than discover the ordering problem in the timeline.
      const PageHistoryEvent = crowi.model('PageHistoryEvent');
      const Revision = crowi.model('Revision');
      const created = await Page.createPage('/history-create/no-event', 'seed body', createdUsers[0], { creation: creationFor(createdUsers[0]) });

      expect(await PageHistoryEvent.countDocuments({ page: created._id })).toBe(0);

      const reloaded = await Page.findById(created._id);
      expect(reloaded.historySequence).toBe(1);
      const seed = await Revision.findById(reloaded.revision).lean();
      expect(seed.historySequence).toBe(1);
    });

    test('renaming is a known status and reads as transitional', () => {
      expect(STATUSES).toContain(STATUS_RENAMING);
      expect(isTransitionalPageStatus(STATUS_RENAMING)).toBe(true);
      // Settled statuses must not be mistaken for a transition in progress.
      expect(isTransitionalPageStatus(STATUS_PUBLISHED)).toBe(false);
      expect(isTransitionalPageStatus(null)).toBe(false);
      expect(isTransitionalPageStatus(undefined)).toBe(false);
    });
  });

  describe('Normalize path', () => {
    describe('Normalize', () => {
      test('should start with slash', () => {
        expect(Page.normalizePath('hoge/fuga')).toBe('/hoge/fuga');
      });

      test('should trim spaces of slash', () => {
        expect(Page.normalizePath('/ hoge / fuga')).toBe('/hoge/fuga');
      });
    });
  });

  describe('.findPage', () => {
    describe('findPageById', () => {
      test('should find page', async () => {
        const pageToFind = createdPages[0];
        const page = await Page.findPageById(pageToFind._id);
        expect(page.path).toBe(pageToFind.path);
      });
    });

    describe('findPageByIdAndGrantedUser', () => {
      test('should find page', async () => {
        const pageToFind = createdPages[0];
        const grantedUser = createdUsers[0];
        const page = await Page.findPageByIdAndGrantedUser(pageToFind._id, grantedUser);
        expect(page.path).toBe(pageToFind.path);
      });

      test('should error by grant', async () => {
        const pageToFind = createdPages[0];
        const grantedUser = createdUsers[1];

        await expect(Page.findPageByIdAndGrantedUser(pageToFind._id, grantedUser)).rejects.toThrow('Page is not granted for the user');
      });
    });

    describe('findPageByIdForReentry (RFC-0021 §16)', () => {
      let creator;
      let stranger;

      beforeAll(async () => {
        const users = await Fixture.generate('User', [
          { name: 'Reentry Model Creator', username: 'reentryModelCreator', email: 'reentry-model-creator@example.com' },
          { name: 'Reentry Model Stranger', username: 'reentryModelStranger', email: 'reentry-model-stranger@example.com' },
        ]);
        [creator, stranger] = users;
      });

      afterEach(async () => {
        await Page.deleteMany({ path: { $regex: '^/reentry-model' } });
      });

      test('AC-1: a granted user reads the same page findPageByIdAndGrantedUser would return', async () => {
        const [page] = await Fixture.generate('Page', [{ path: '/reentry-model/granted', grant: Page.GRANT_RESTRICTED, creator, grantedUsers: [creator] }]);

        const viaReentry = await Page.findPageByIdForReentry(page._id, creator);
        const viaGranted = await Page.findPageByIdAndGrantedUser(page._id, creator);
        expect(viaReentry.path).toBe(page.path);
        expect(viaReentry.path).toBe(viaGranted.path);
      });

      test('AC-1: rejects a non-granted user the same way as findPageByIdAndGrantedUser', async () => {
        const [page] = await Fixture.generate('Page', [{ path: '/reentry-model/not-granted', grant: Page.GRANT_RESTRICTED, creator, grantedUsers: [creator] }]);

        await expect(Page.findPageByIdForReentry(page._id, stranger)).rejects.toThrow('Page is not granted for the user');
      });

      test('AC-1: hides a draft from a non-creator the same way as findPageByIdAndGrantedUser', async () => {
        const [page] = await Fixture.generate('Page', [{ path: '/reentry-model/draft', status: 'draft', grant: Page.GRANT_PUBLIC, creator }]);

        await expect(Page.findPageByIdForReentry(page._id, stranger)).rejects.toThrow('Page not found');
      });

      test('AC-2: does not collapse a transitional page into not-found', async () => {
        const [page] = await Fixture.generate('Page', [{ path: '/reentry-model/transitional', grant: Page.GRANT_PUBLIC, creator, status: STATUS_RENAMING }]);

        const found = await Page.findPageByIdForReentry(page._id, creator);
        expect(found).not.toBeNull();
        expect(found.status).toBe(STATUS_RENAMING);
      });

      test('returns null — not an error — when no such page exists', async () => {
        await expect(Page.findPageByIdForReentry(new Types.ObjectId(), creator)).resolves.toBeNull();
      });

      test('AC-3: findPageByIdAndGrantedUser is unchanged — it still collapses a transitional page into not-found', async () => {
        const [page] = await Fixture.generate('Page', [
          { path: '/reentry-model/transitional-granted', grant: Page.GRANT_PUBLIC, creator, status: STATUS_RENAMING },
        ]);

        await expect(Page.findPageByIdAndGrantedUser(page._id, creator)).rejects.toThrow('Page not found');
      });
    });
  });

  describe('Rename Tree', () => {
    let user;

    const generatePages = (paths) => {
      const grant = Page.GRANT_PUBLIC;
      const grantedUsers = [user];
      const creator = user;
      const updatedAt = Date.now();
      return paths.map((path) => ({ path, grant, grantedUsers, creator, updatedAt }));
    };

    beforeAll(async () => {
      user = createdUsers[0];
      await Page.deleteMany({});
    });

    describe('A page already exists in the destination', () => {
      beforeEach(async () => {
        const paths = ['/jp/hoge', '/us/hoge/huga', '/jp/hoge/huga'];
        await Fixture.generate('Page', generatePages(paths));
      });

      describe('checkPagesRenamable', () => {
        test('should return error', async () => {
          const paths = await Page.findChildrenByPath('/jp/hoge', await viewerOf(user), {});
          const pathMap = Page.getPathMap(paths, 'jp', 'us');
          const [error] = await Page.checkPagesRenamable(Object.values(pathMap), user);
          expect(error).toBe(true);
        });
      });

      afterEach(async () => Page.deleteMany({}));
    });

    describe('The number of pages is greater than 50', () => {
      let treeSize;
      beforeEach(async () => {
        await Page.deleteMany({});
        const children = Array.from(new Array(50).keys()).map((v) => `/parent/${v}`);
        const paths = ['/parent', ...children];
        treeSize = paths.length;
        await Fixture.generate('Page', generatePages(paths));
      });

      describe('findChildrenByPath', () => {
        test('should fetch a parent page and all children pages (more than 50 pages)', async () => {
          const pages = await Page.findChildrenByPath('/parent', await viewerOf(user), {});
          expect(pages).toHaveLength(treeSize);
        });
      });

      afterEach(async () => Page.deleteMany({}));
    });

    describe('The name of the tree starts with the name of another tree', () => {
      beforeEach(async () => {
        await Page.deleteMany({});
        const paths = ['/car', '/car/ambulance', '/car/minicar', '/car/taxi', '/carrot'];
        await Fixture.generate('Page', generatePages(paths));
      });

      describe('findChildrenByPath', () => {
        test('should not contain other trees', async () => {
          const pages = await Page.findChildrenByPath('/car', await viewerOf(user), {});
          expect(pages.length).toBe(4);
          expect(pages.some((page) => page.path === '/carrot')).toBe(false);
        });
      });

      afterEach(async () => Page.deleteMany({}));
    });

    // feature-rename-migration-refactor A4-1 — checkPagesRenamable batches its
    // per-path exists/findPageByPath lookups into chunked `$in` queries
    // (CHUNK_SIZE = 500). These focused tests exercise behaviour the existing
    // (few-path) fixtures above can't distinguish from a single unbounded `$in`.
    describe('checkPagesRenamable batching (A4-1)', () => {
      // Mirrors the pre-A4-1 per-path implementation exactly (per-path
      // `Page.exists` + `Page.findPageByPath` + `isUnlinkable`, in the same
      // push order as `checkPagesRenamable`). This is NOT production code —
      // it exists purely so the tests below can assert the batched `$in`
      // implementation returns byte-for-byte the same result (including key
      // order) as the old N+1 walk, across the CHUNK_SIZE=500 boundary.
      async function checkPagesRenamablePerPathReference(paths: string[], forUser) {
        let error = false;
        const errors: Record<string, string[]> = {};
        for (const path of paths) {
          const e: string[] = [];
          if (!Page.isCreatableName(path)) {
            e.push('rename_tree.error.can_not_use_this_name');
          }
          const isAlreadyExists = await Page.exists({ path });
          if (isAlreadyExists) {
            const newPage = await Page.findPageByPath(path);
            if (!newPage.isUnlinkable(forUser)) {
              e.push('rename_tree.error.already_exists');
            }
          }
          if (e.length > 0) {
            error = true;
          }
          errors[path] = e;
        }
        return [error, errors] as const;
      }

      beforeEach(async () => {
        await Page.deleteMany({});
      });

      afterEach(async () => Page.deleteMany({}));

      test('does not throw and validates every path when the count exceeds CHUNK_SIZE (500)', async () => {
        // None of these destination paths exist, so every entry should come
        // back error-free. This drives the walk across the 500-path chunk
        // boundary without needing per-path collision fixtures, so it stays
        // cheap while still covering "no throw + no drop/duplicate across
        // chunks".
        const paths = Array.from(new Array(501).keys()).map((i) => `/batch-check/${i}`);
        const [error, errors] = await Page.checkPagesRenamable(paths, user);
        expect(error).toBe(false);
        expect(Object.keys(errors)).toHaveLength(paths.length);
        for (const path of paths) {
          expect(errors[path]).toEqual([]);
        }
      });

      test('CHUNK_SIZE (500) boundary: collisions/invalid names on both sides match the per-path reference implementation', async () => {
        // 520 paths → chunk 1 = indices 0-499, chunk 2 = indices 500-519
        // (CHUNK_SIZE = 500). Seed a mix of an invalid name, an unlinkable
        // (redirect) collision, and a non-unlinkable collision at both the
        // start/end of chunk 1 and the start/end of chunk 2, so a bug that
        // drops/duplicates entries across the chunk boundary — or a batched
        // result that diverges from the old per-path semantics — would show
        // up as a mismatch against `checkPagesRenamablePerPathReference`.
        const TOTAL = 520;
        const paths = Array.from({ length: TOTAL }, (_, i) => `/batch-check2/${i}`);

        const invalidNameIdx = 3; // chunk 1 — pure isCreatableName rejection (unaffected by batching, included for full-path parity)
        const unlinkableChunk1Idx = 0; // chunk 1, first entry
        const collidingChunk1Idx = 499; // chunk 1, last entry — invalid name AND non-unlinkable collision together
        const unlinkableChunk2Idx = 500; // chunk 2, first entry
        const collidingChunk2Idx = 519; // chunk 2, last entry

        paths[invalidNameIdx] = '/batch-check2/invalid#name';
        paths[collidingChunk1Idx] = '/batch-check2/invalid$499';

        await Fixture.generate('Page', [
          // Unlinkable redirect collisions (chunk 1 first + chunk 2 first) —
          // must NOT be reported as `already_exists`.
          { path: paths[unlinkableChunk1Idx], grant: Page.GRANT_PUBLIC, redirectTo: '/somewhere-else', creator: user, grantedUsers: [user] },
          { path: paths[unlinkableChunk2Idx], grant: Page.GRANT_PUBLIC, redirectTo: '/somewhere-else', creator: user, grantedUsers: [user] },
          // Non-unlinkable collisions (chunk 1 last + chunk 2 last) — must be
          // reported as `already_exists`.
          { path: paths[collidingChunk1Idx], grant: Page.GRANT_PUBLIC, redirectTo: null, creator: user, grantedUsers: [user] },
          { path: paths[collidingChunk2Idx], grant: Page.GRANT_PUBLIC, redirectTo: null, creator: user, grantedUsers: [user] },
        ]);

        const [error, errors] = await Page.checkPagesRenamable(paths, user);
        const [refError, refErrors] = await checkPagesRenamablePerPathReference(paths, user);

        expect(error).toBe(true);
        expect(error).toBe(refError);
        // order-preserving parity: chunked-`$in` walk visits/reports paths in
        // the same order as the per-path reference walk.
        expect(Object.keys(errors)).toEqual(paths);
        expect(errors).toEqual(refErrors);

        // Explicit boundary-crossing spot checks (not just reference parity).
        expect(errors[paths[invalidNameIdx]]).toEqual(['rename_tree.error.can_not_use_this_name']);
        expect(errors[paths[unlinkableChunk1Idx]]).toEqual([]);
        expect(errors[paths[collidingChunk1Idx]]).toEqual(['rename_tree.error.can_not_use_this_name', 'rename_tree.error.already_exists']);
        expect(errors[paths[unlinkableChunk2Idx]]).toEqual([]);
        expect(errors[paths[collidingChunk2Idx]]).toEqual(['rename_tree.error.already_exists']);
      });

      test('preserves isUnlinkable semantics: an unlinkable redirect is not a collision, a non-unlinkable page is', async () => {
        await Fixture.generate('Page', [
          // Redirect origin (`redirectTo` set) + granted for `user` (public) →
          // isUnlinkable() === true → NOT reported as `already_exists`.
          {
            path: '/unlink-check/redirect-ok',
            grant: Page.GRANT_PUBLIC,
            redirectTo: '/somewhere-else',
            creator: user,
            grantedUsers: [user],
          },
          // Real page (no `redirectTo`) → isRedirectOriginPage() === false →
          // isUnlinkable() === false regardless of grant → `already_exists`.
          {
            path: '/unlink-check/real-page',
            grant: Page.GRANT_PUBLIC,
            redirectTo: null,
            creator: user,
            grantedUsers: [user],
          },
        ]);

        const [error, errors] = await Page.checkPagesRenamable(['/unlink-check/redirect-ok', '/unlink-check/real-page'], user);
        expect(error).toBe(true);
        expect(errors['/unlink-check/redirect-ok']).toEqual([]);
        expect(errors['/unlink-check/real-page']).toContain('rename_tree.error.already_exists');
      });

      test('isUnlinkable depends on creator/grantedUsers, not just grant — the projection must carry them', async () => {
        // GRANT_PUBLIC alone would make every case below `isGrantedFor() ===
        // true` regardless of `creator`/`grantedUsers` (see `isPublic()`),
        // so it can't tell apart a batch that dropped those fields from the
        // projection. Use GRANT_RESTRICTED throughout so `isGrantedFor` must
        // fall through to `isCreator`/`grantedUsers` — a projection missing
        // either field would flip these outcomes.
        const owner = user;
        const other = createdUsers[1];

        await Fixture.generate('Page', [
          // Restricted redirect, granted only via same `creator` (not in
          // `grantedUsers`) → isUnlinkable() === true → NOT `already_exists`.
          {
            path: '/unlink-check/restricted-by-creator',
            grant: Page.GRANT_RESTRICTED,
            redirectTo: '/somewhere-else',
            creator: owner,
            grantedUsers: [],
          },
          // Restricted redirect, granted only via `grantedUsers` (creator is
          // someone else) → isUnlinkable() === true → NOT `already_exists`.
          {
            path: '/unlink-check/restricted-by-granted-users',
            grant: Page.GRANT_RESTRICTED,
            redirectTo: '/somewhere-else',
            creator: other,
            grantedUsers: [owner],
          },
          // Restricted redirect, granted for neither (creator is someone
          // else, `owner` not in `grantedUsers`) → isGrantedFor() === false →
          // isUnlinkable() === false → `already_exists`, same as an ungranted
          // non-redirect page would be.
          {
            path: '/unlink-check/restricted-not-granted',
            grant: Page.GRANT_RESTRICTED,
            redirectTo: '/somewhere-else',
            creator: other,
            grantedUsers: [other],
          },
        ]);

        const [error, errors] = await Page.checkPagesRenamable(
          ['/unlink-check/restricted-by-creator', '/unlink-check/restricted-by-granted-users', '/unlink-check/restricted-not-granted'],
          owner,
        );

        expect(error).toBe(true);
        expect(errors['/unlink-check/restricted-by-creator']).toEqual([]);
        expect(errors['/unlink-check/restricted-by-granted-users']).toEqual([]);
        expect(errors['/unlink-check/restricted-not-granted']).toContain('rename_tree.error.already_exists');
      });
    });
  });

  // feature-child-segments-metadata: `lastUpdatedAt` / `updater` on each
  // `PageChildSegment` — additive contract fields derived within
  // the children service's one scan (no extra per-segment query).
  describe('page children service (feature-child-segments-metadata)', () => {
    let author;
    let other;

    beforeAll(() => {
      author = createdUsers[0];
      other = createdUsers[1];
    });

    /** A published public page by `author`, optionally carrying a kind hint. */
    const publish = (path, contentType?: 'markdown' | 'artifact') => ({
      path,
      grant: Page.GRANT_PUBLIC,
      creator: author,
      status: 'published',
      updatedAt: new Date('2026-08-07T00:00:00Z'),
      lastUpdateUser: author,
      ...(contentType ? { contentType } : {}),
    });

    beforeEach(async () => {
      await Page.deleteMany({});
    });

    afterEach(async () => {
      await Page.deleteMany({});
    });

    test('isPage:true segment returns its own updatedAt/updater, even when a descendant is newer', async () => {
      const ownTime = new Date('2020-01-01T00:00:00Z');
      const descendantNewerTime = new Date('2024-01-01T00:00:00Z');
      await Fixture.generate('Page', [
        { path: '/tree/leaf', grant: Page.GRANT_PUBLIC, creator: author, status: 'published', updatedAt: ownTime, lastUpdateUser: author },
        {
          path: '/tree/leaf/child',
          grant: Page.GRANT_PUBLIC,
          creator: other,
          status: 'published',
          updatedAt: descendantNewerTime,
          lastUpdateUser: other,
        },
      ]);

      const segments = await listChildSegmentsForTest('/tree', author);
      const leaf = segments.find((s) => s.segment === 'leaf');
      expect(leaf?.isPage).toBe(true);
      expect(leaf?.lastUpdatedAt).toBe(ownTime.toISOString());
      expect(leaf?.updater?.username).toBe(author.username);
    });

    test('isPage:false segment returns the most-recently-updated descendant, not the (older) portal doc', async () => {
      const portalTime = new Date('2020-01-01T00:00:00Z');
      const olderChildTime = new Date('2021-01-01T00:00:00Z');
      const newestChildTime = new Date('2024-01-01T00:00:00Z');
      await Fixture.generate('Page', [
        { path: '/tree/portal/', grant: Page.GRANT_PUBLIC, creator: author, status: 'published', updatedAt: portalTime, lastUpdateUser: author },
        {
          path: '/tree/portal/child-a',
          grant: Page.GRANT_PUBLIC,
          creator: author,
          status: 'published',
          updatedAt: olderChildTime,
          lastUpdateUser: author,
        },
        {
          path: '/tree/portal/child-b',
          grant: Page.GRANT_PUBLIC,
          creator: other,
          status: 'published',
          updatedAt: newestChildTime,
          lastUpdateUser: other,
        },
      ]);

      const segments = await listChildSegmentsForTest('/tree', author);
      const portal = segments.find((s) => s.segment === 'portal');
      expect(portal?.isPage).toBe(false);
      expect(portal?.hasPortal).toBe(true);
      expect(portal?.count).toBe(2);
      expect(portal?.lastUpdatedAt).toBe(newestChildTime.toISOString());
      expect(portal?.updater?.username).toBe(other.username);
    });

    // openQuestions #1: hasPortal-only, zero descendants — `maxOtherMeta`
    // collapses to the portal doc's own metadata (fixed by this test).
    test('hasPortal-only segment with zero descendants uses the portal doc itself as representative', async () => {
      const portalTime = new Date('2022-06-01T00:00:00Z');
      await Fixture.generate('Page', [
        { path: '/tree/onlyportal/', grant: Page.GRANT_PUBLIC, creator: author, status: 'published', updatedAt: portalTime, lastUpdateUser: author },
      ]);

      const segments = await listChildSegmentsForTest('/tree', author);
      const seg = segments.find((s) => s.segment === 'onlyportal');
      expect(seg?.isPage).toBe(false);
      expect(seg?.hasPortal).toBe(true);
      expect(seg?.count).toBe(0);
      expect(seg?.lastUpdatedAt).toBe(portalTime.toISOString());
      expect(seg?.updater?.username).toBe(author.username);
    });

    test('existence concealment: a restricted descendant not granted to the viewer never wins representative-page selection, and is not counted', async () => {
      const visibleTime = new Date('2021-01-01T00:00:00Z');
      const hiddenNewerTime = new Date('2030-01-01T00:00:00Z');
      await Fixture.generate('Page', [
        { path: '/tree/secure/', grant: Page.GRANT_PUBLIC, creator: author, status: 'published', updatedAt: visibleTime, lastUpdateUser: author },
        {
          path: '/tree/secure/hidden',
          grant: Page.GRANT_RESTRICTED,
          grantedUsers: [other],
          creator: other,
          status: 'published',
          updatedAt: hiddenNewerTime,
          lastUpdateUser: other,
        },
      ]);

      // `author` is neither the creator nor in `grantedUsers` of the
      // restricted descendant, so it must be invisible to them.
      const segments = await listChildSegmentsForTest('/tree', author);
      const seg = segments.find((s) => s.segment === 'secure');
      expect(seg?.count).toBe(0); // the hidden descendant isn't even counted
      expect(seg?.lastUpdatedAt).toBe(visibleTime.toISOString());
      expect(seg?.updater?.username).toBe(author.username);
    });

    test("existence concealment: another user's newer draft descendant never wins representative-page selection", async () => {
      const publishedTime = new Date('2021-06-01T00:00:00Z');
      const draftNewerTime = new Date('2030-01-01T00:00:00Z');
      await Fixture.generate('Page', [
        { path: '/tree/mix/', grant: Page.GRANT_PUBLIC, creator: author, status: 'published', updatedAt: publishedTime, lastUpdateUser: author },
        {
          path: '/tree/mix/draft-by-other',
          grant: Page.GRANT_PUBLIC,
          creator: other,
          status: 'draft',
          updatedAt: draftNewerTime,
          lastUpdateUser: other,
        },
      ]);

      const segments = await listChildSegmentsForTest('/tree', author);
      const seg = segments.find((s) => s.segment === 'mix');
      expect(seg?.count).toBe(0);
      expect(seg?.lastUpdatedAt).toBe(publishedTime.toISOString());
      expect(seg?.updater?.username).toBe(author.username);
    });

    // Same concealment invariant as the test above, but for a PORTAL doc
    // (trailing-slash path) rather than a plain descendant page — the
    // reviewer flagged that the portal-shaped path wasn't covered
    // separately. Doubly non-visible to `author`: the draft-status clause
    // only admits `other`'s own drafts, AND the restricted grant only
    // admits `other` (creator) — either filter alone would already exclude
    // it. It must never win representative selection nor flip `hasPortal`,
    // even though its `updatedAt` is the newest in the subtree.
    test("existence concealment: another user's newer draft portal doc (trailing-slash path) never wins representative-page selection", async () => {
      const publishedChildTime = new Date('2021-06-01T00:00:00Z');
      const hiddenPortalNewerTime = new Date('2030-01-01T00:00:00Z');
      await Fixture.generate('Page', [
        {
          path: '/tree/hiddenportal/',
          grant: Page.GRANT_RESTRICTED,
          grantedUsers: [other],
          creator: other,
          status: 'draft',
          updatedAt: hiddenPortalNewerTime,
          lastUpdateUser: other,
        },
        {
          path: '/tree/hiddenportal/child',
          grant: Page.GRANT_PUBLIC,
          creator: author,
          status: 'published',
          updatedAt: publishedChildTime,
          lastUpdateUser: author,
        },
      ]);

      const segments = await listChildSegmentsForTest('/tree', author);
      const seg = segments.find((s) => s.segment === 'hiddenportal');
      expect(seg?.hasPortal).toBe(false); // the hidden draft portal doc never sets this
      expect(seg?.count).toBe(1); // only the visible child is counted
      expect(seg?.lastUpdatedAt).toBe(publishedChildTime.toISOString());
      expect(seg?.updater?.username).toBe(author.username);
    });

    // Not an existence-concealment case: unlike the two tests above (a
    // draft belonging to ANOTHER user, invisible to the viewer), the
    // viewer's OWN draft portal doc is legitimately visible to them (the
    // `visiblePageStatusOr` draft clause), so it is a valid `maxOtherMeta`
    // candidate — it can win representative selection when it is the
    // newest doc in the subtree, even though `status !== STATUS_DRAFT`
    // keeps `hasPortal` false (a draft portal is not yet "a real portal").
    test("viewer's own visible draft portal doc can win representative selection when it is the newest doc", async () => {
      const draftPortalNewestTime = new Date('2030-01-01T00:00:00Z');
      const childOlderTime = new Date('2021-01-01T00:00:00Z');
      await Fixture.generate('Page', [
        {
          path: '/tree/viewerdraft/',
          grant: Page.GRANT_PUBLIC,
          creator: author,
          status: 'draft',
          updatedAt: draftPortalNewestTime,
          lastUpdateUser: author,
        },
        {
          path: '/tree/viewerdraft/child',
          grant: Page.GRANT_PUBLIC,
          creator: author,
          status: 'published',
          updatedAt: childOlderTime,
          lastUpdateUser: author,
        },
      ]);

      const segments = await listChildSegmentsForTest('/tree', author);
      const seg = segments.find((s) => s.segment === 'viewerdraft');
      expect(seg?.isPage).toBe(false);
      expect(seg?.hasPortal).toBe(false); // a draft portal never sets hasPortal
      expect(seg?.count).toBe(1);
      expect(seg?.lastUpdatedAt).toBe(draftPortalNewestTime.toISOString());
      expect(seg?.updater?.username).toBe(author.username);
    });

    // Same setup, but the published descendant is newer than the viewer's
    // own draft portal doc — the descendant wins, confirming the draft
    // portal doc is just an ordinary `maxOtherMeta` candidate (not
    // special-cased to always win or always lose).
    test('a published descendant newer than the viewer own draft portal doc wins representative selection', async () => {
      const draftPortalOlderTime = new Date('2021-01-01T00:00:00Z');
      const childNewestTime = new Date('2030-01-01T00:00:00Z');
      await Fixture.generate('Page', [
        {
          path: '/tree/viewerdraft2/',
          grant: Page.GRANT_PUBLIC,
          creator: author,
          status: 'draft',
          updatedAt: draftPortalOlderTime,
          lastUpdateUser: author,
        },
        {
          path: '/tree/viewerdraft2/child',
          grant: Page.GRANT_PUBLIC,
          creator: other,
          status: 'published',
          updatedAt: childNewestTime,
          lastUpdateUser: other,
        },
      ]);

      const segments = await listChildSegmentsForTest('/tree', author);
      const seg = segments.find((s) => s.segment === 'viewerdraft2');
      expect(seg?.isPage).toBe(false);
      expect(seg?.hasPortal).toBe(false);
      expect(seg?.count).toBe(1);
      expect(seg?.lastUpdatedAt).toBe(childNewestTime.toISOString());
      expect(seg?.updater?.username).toBe(other.username);
    });

    test('updater is null (no throw) when lastUpdateUser references a hard-deleted user id', async () => {
      const ghostUserId = new Types.ObjectId();
      await Fixture.generate('Page', [
        {
          path: '/tree/orphan',
          grant: Page.GRANT_PUBLIC,
          creator: author,
          status: 'published',
          updatedAt: new Date('2023-01-01T00:00:00Z'),
          lastUpdateUser: ghostUserId,
        },
      ]);

      const segments = await listChildSegmentsForTest('/tree', author);
      const seg = segments.find((s) => s.segment === 'orphan');
      expect(seg?.isPage).toBe(true);
      expect(seg?.updater).toBeNull();
      expect(seg?.lastUpdatedAt).toBe('2023-01-01T00:00:00.000Z');
    });

    test('updater is null (no throw) when lastUpdateUser was never set (legacy row)', async () => {
      await Fixture.generate('Page', [
        { path: '/tree/legacy', grant: Page.GRANT_PUBLIC, creator: author, status: 'published', updatedAt: new Date('2019-01-01T00:00:00Z') },
      ]);

      const segments = await listChildSegmentsForTest('/tree', author);
      const seg = segments.find((s) => s.segment === 'legacy');
      expect(seg?.updater).toBeNull();
      expect(seg?.lastUpdatedAt).toBe('2019-01-01T00:00:00.000Z');
    });

    // openQuestions #3: `updatedAt` itself is absent (the `page` schema has
    // no `timestamps: true` and no default on this field — see the schema
    // definition — so a row saved without an explicit value truly has no
    // `updatedAt`, unlike the `lastUpdateUser`-only-missing case above).
    // `toISOStringOrNull` must fall back to `null` rather than throwing or
    // emitting `"Invalid Date"`.
    test('lastUpdatedAt is null (no throw) when the representative page has no updatedAt (legacy row predating the field)', async () => {
      await Fixture.generate('Page', [{ path: '/tree/notimestamp', grant: Page.GRANT_PUBLIC, creator: author, status: 'published', lastUpdateUser: author }]);

      const segments = await listChildSegmentsForTest('/tree', author);
      const seg = segments.find((s) => s.segment === 'notimestamp');
      expect(seg?.isPage).toBe(true);
      expect(seg?.lastUpdatedAt).toBeNull();
      expect(seg?.updater?.username).toBe(author.username);
    });

    test('does not add a per-row query: Page.find / User.find call counts stay flat as the tree grows (no N+1)', async () => {
      const pageFindSpy = jest.spyOn(Page, 'find');
      const userFindSpy = jest.spyOn(User, 'find');

      await Fixture.generate('Page', [
        {
          path: '/scale/small/a',
          grant: Page.GRANT_PUBLIC,
          creator: author,
          status: 'published',
          updatedAt: new Date(),
          lastUpdateUser: author,
        },
      ]);
      await listChildSegmentsForTest('/scale', author);
      const smallPageCalls = pageFindSpy.mock.calls.length;
      const smallUserCalls = userFindSpy.mock.calls.length;

      pageFindSpy.mockClear();
      userFindSpy.mockClear();
      await Page.deleteMany({});

      await Fixture.generate(
        'Page',
        Array.from({ length: 20 }, (_, i) => ({
          path: `/scale/big/child-${i}`,
          grant: Page.GRANT_PUBLIC,
          creator: author,
          status: 'published',
          updatedAt: new Date(),
          lastUpdateUser: i % 2 === 0 ? author : other,
        })),
      );
      await listChildSegmentsForTest('/scale', author);
      const bigPageCalls = pageFindSpy.mock.calls.length;
      const bigUserCalls = userFindSpy.mock.calls.length;

      pageFindSpy.mockRestore();
      userFindSpy.mockRestore();

      // Exactly one `Page.find` (the existing scan) + one batched
      // `User.find` (the added `lastUpdateUser` batch lookup), regardless
      // of how many pages/segments were scanned.
      expect(smallPageCalls).toBe(1);
      expect(smallUserCalls).toBe(1);
      expect(bigPageCalls).toBe(smallPageCalls);
      expect(bigUserCalls).toBe(smallUserCalls);
    });

    describe('caller access of the output nodes', () => {
      const access = (level: 'read' | 'edit' | 'manage') =>
        ({
          authorityMode: 'model',
          accountLevel: level,
          effectiveLevel: level,
          operations: { readContent: true, addComment: true, editContent: true, revertRevision: true, writeAttachments: true, changePolicy: true },
        }) as const;

      test('without a projection every node answers null for both fields', async () => {
        await Fixture.generate('Page', [publish('/acc/leaf'), publish('/acc/leaf/'), publish('/acc/dir/child')]);
        const segments = await listChildSegmentsForTest('/acc', author);
        expect(segments.length).toBeGreaterThan(0);
        for (const segment of segments) {
          expect(segment.pageAccess).toBeNull();
          expect(segment.portalAccess).toBeNull();
        }
      });

      test('the projection receives only the leaf and published portal ids of the output nodes, once, and each field maps to its own page', async () => {
        const [leaf, portal, nested, draftPortal, ownDraftLeaf] = await Fixture.generate('Page', [
          publish('/acc/leaf'),
          publish('/acc/leaf/'),
          publish('/acc/dir/nested'),
          { ...publish('/acc/ghost/'), status: 'draft' },
          { ...publish('/acc/mine'), status: 'draft' },
        ]);
        const seen: string[][] = [];
        const levels = new Map<string, ReturnType<typeof access> | null>([
          [leaf._id.toString(), access('read')],
          [portal._id.toString(), access('manage')],
          [ownDraftLeaf._id.toString(), access('edit')],
        ]);
        const segments = await listChildSegmentsForTest('/acc', author, 1, async (ids) => {
          seen.push([...ids].sort());
          return levels;
        });

        expect(seen).toEqual([[leaf._id.toString(), portal._id.toString(), ownDraftLeaf._id.toString()].sort()]);
        expect(seen.flat()).not.toContain(nested._id.toString());
        expect(seen.flat()).not.toContain(draftPortal._id.toString());
        const bySegment = (name: string) => segments.find((seg) => seg.segment === name);
        expect(bySegment('leaf')).toMatchObject({ pageAccess: access('read'), portalAccess: access('manage') });
        expect(bySegment('mine')).toMatchObject({ isPage: true, pageAccess: access('edit'), portalAccess: null });
        // A directory inferred from a descendant has no page of its own, so the descendant's level is never reused.
        expect(bySegment('dir')).toMatchObject({ isPage: false, hasPortal: false, pageAccess: null, portalAccess: null });
        expect(bySegment('ghost')).toBeUndefined();
      });

      test('an id the projection does not answer is null, and it is not called when no node has a page', async () => {
        await Fixture.generate('Page', [publish('/acc/leaf')]);
        const partial = await listChildSegmentsForTest('/acc', author, 1, async () => new Map());
        expect(partial[0]).toMatchObject({ isPage: true, pageAccess: null, portalAccess: null });

        await Page.deleteMany({});
        await Fixture.generate('Page', [publish('/acc/dir/only')]);
        const projectAccess = jest.fn(async () => new Map());
        await listChildSegmentsForTest('/acc', author, 1, projectAccess);
        expect(projectAccess).not.toHaveBeenCalled();
      });

      test('depth 2 passes the leaf and portal ids of every output row in one call', async () => {
        const [spec, report, reportPortal] = await Fixture.generate('Page', [
          publish('/s/2026/08/03/spec'),
          publish('/s/2026/08/07/report'),
          publish('/s/2026/08/07/report/'),
        ]);
        const calls: string[][] = [];
        await listChildSegmentsForTest('/s/2026/08', author, 2, async (ids) => {
          calls.push([...ids].sort());
          return new Map();
        });
        expect(calls).toEqual([[spec._id.toString(), report._id.toString(), reportPortal._id.toString()].sort()]);
      });
    });

    // `depth` powers the sidebar's month expansion: one fetch of
    // `/<notebook>/YYYY/MM/` returns the day directories AND the pages
    // inside them, so the tree can open every day at once instead of
    // issuing a request per day.
    describe('depth', () => {
      test('depth defaults to 1 — only first-level segments, exactly as before', async () => {
        await Fixture.generate('Page', [publish('/s/2026/08/03/spec'), publish('/s/2026/08/07/report')]);

        const segments = await listChildSegmentsForTest('/s/2026/08', author);
        expect(segments.map((seg) => seg.path)).toEqual(['/s/2026/08/03/', '/s/2026/08/07/']);
      });

      test('depth 2 adds the second level, each row carrying its own full path', async () => {
        await Fixture.generate('Page', [publish('/s/2026/08/03/spec'), publish('/s/2026/08/07/report'), publish('/s/2026/08/09')]);

        const segments = await listChildSegmentsForTest('/s/2026/08', author, 2);
        expect(segments.map((seg) => seg.path)).toEqual(['/s/2026/08/03/', '/s/2026/08/03/spec/', '/s/2026/08/07/', '/s/2026/08/07/report/', '/s/2026/08/09/']);
        const report = segments.find((seg) => seg.segment === 'report');
        expect(report?.isPage).toBe(true);
        expect(report?.count).toBe(0);
        expect(report?.lastUpdatedAt).toBe('2026-08-07T00:00:00.000Z');
        expect(report?.updater?.username).toBe(author.username);
      });

      test('a deep row reports its own descendant count and portal flag', async () => {
        await Fixture.generate('Page', [publish('/s/2026/08/07/report'), publish('/s/2026/08/07/report/'), publish('/s/2026/08/07/report/admin')]);

        const segments = await listChildSegmentsForTest('/s/2026/08', author, 2);
        const report = segments.find((seg) => seg.segment === 'report');
        expect(report?.isPage).toBe(true);
        expect(report?.hasPortal).toBe(true);
        expect(report?.count).toBe(1);
        // The grandchild is beyond `depth` — it counts, but it is not a row.
        expect(segments.some((seg) => seg.segment === 'admin')).toBe(false);
      });

      test('deep rows honour visibility the same way first-level ones do', async () => {
        await Fixture.generate('Page', [
          publish('/s/2026/08/07/public'),
          { path: '/s/2026/08/07/secret', grant: Page.GRANT_OWNER, creator: other, status: 'published', updatedAt: new Date(), lastUpdateUser: other },
        ]);

        const segments = await listChildSegmentsForTest('/s/2026/08', author, 2);
        expect(segments.map((seg) => seg.segment)).toEqual(['07', 'public']);
      });

      test('a draft-only portal stays a phantom at depth 2, just as at depth 1', async () => {
        await Fixture.generate('Page', [
          publish('/s/2026/08/07/report'),
          { path: '/s/2026/08/07/draft/', grant: Page.GRANT_PUBLIC, creator: author, status: 'draft', updatedAt: new Date(), lastUpdateUser: author },
        ]);

        const segments = await listChildSegmentsForTest('/s/2026/08', author, 2);
        expect(segments.some((seg) => seg.segment === 'draft')).toBe(false);
      });

      // `isCreatableName` forbids `//`, so these rows can only come from legacy
      // data — but a fabricated row is worse than a missing one: a stored
      // `/s/2026/08//ghost` must not surface as a node at `/s/2026/08/ghost/`,
      // a path where nothing is saved. The empty segment can sit at any depth
      // below the queried prefix, not just directly under it.
      test('a path with an empty segment contributes no node at any depth', async () => {
        await Fixture.generate('Page', [publish('/s/2026/08/07/report'), publish('/s/2026/08//ghost'), publish('/s/2026/09//')]);

        const segments = await listChildSegmentsForTest('/s/2026', author, 2);
        expect(segments.map((seg) => seg.path)).toEqual(['/s/2026/08/', '/s/2026/08/07/']);
      });

      test('deepening does not add a query — the scan already covered the subtree', async () => {
        await Fixture.generate('Page', [publish('/s/2026/08/03/spec'), publish('/s/2026/08/07/report')]);
        const pageFindSpy = jest.spyOn(Page, 'find');
        const userFindSpy = jest.spyOn(User, 'find');

        await listChildSegmentsForTest('/s/2026/08', author, 2);

        expect(pageFindSpy.mock.calls.length).toBe(1);
        expect(userFindSpy.mock.calls.length).toBe(1);
        pageFindSpy.mockRestore();
        userFindSpy.mockRestore();
      });
    });

    // RFC-0020 — the sidebar marks an artifact page from `contentType`,
    // which describes the page saved AT the node, never a portal doc or a
    // descendant under it.
    describe('contentType', () => {
      test("reports a page node's own kind, defaulting a hint-less legacy page to markdown", async () => {
        await Fixture.generate('Page', [publish('/k/art', 'artifact'), publish('/k/md', 'markdown'), publish('/k/legacy')]);

        const segments = await listChildSegmentsForTest('/k', author);
        const bySegment = Object.fromEntries(segments.map((seg) => [seg.segment, seg.contentType]));
        expect(bySegment).toEqual({ art: 'artifact', md: 'markdown', legacy: 'markdown' });
      });

      test('omits it on a node with no page of its own, even when a portal or descendant there is an artifact', async () => {
        await Fixture.generate('Page', [publish('/k/dir/', 'artifact'), publish('/k/dir/child', 'artifact')]);

        const segments = await listChildSegmentsForTest('/k', author);
        const dir = segments.find((seg) => seg.segment === 'dir');
        expect(dir?.isPage).toBe(false);
        expect(dir && 'contentType' in dir).toBe(false);
      });

      test("a folder that is also a page carries that page's kind, not its descendants'", async () => {
        await Fixture.generate('Page', [publish('/k/both', 'artifact'), publish('/k/both/child', 'markdown')]);

        const segments = await listChildSegmentsForTest('/k', author, 2);
        expect(segments.find((seg) => seg.segment === 'both')?.contentType).toBe('artifact');
        expect(segments.find((seg) => seg.segment === 'child')?.contentType).toBe('markdown');
      });
    });
  });

  // RFC-0004 Phase 2: draft page status + draft visibility filtering.
  describe('Draft pages (RFC-0004)', () => {
    let author;
    let other;

    beforeAll(async () => {
      author = createdUsers[0];
      other = createdUsers[1];
    });

    beforeEach(async () => {
      await Page.deleteMany({});
    });

    afterEach(async () => {
      await Page.deleteMany({});
    });

    describe('.isDraft', () => {
      test('returns true only for a draft page', async () => {
        const [draft, published] = await Fixture.generate('Page', [
          { path: '/drafts/a', grant: Page.GRANT_PUBLIC, creator: author, status: 'draft' },
          { path: '/drafts/b', grant: Page.GRANT_PUBLIC, creator: author, status: 'published' },
        ]);
        expect(draft.isDraft()).toBe(true);
        expect(draft.isPublished()).toBe(false);
        expect(published.isDraft()).toBe(false);
        expect(published.isPublished()).toBe(true);
      });
    });

    describe('findListByStartWith', () => {
      beforeEach(async () => {
        await Fixture.generate('Page', [
          { path: '/team/published', grant: Page.GRANT_PUBLIC, creator: author, status: 'published' },
          { path: '/team/author-draft', grant: Page.GRANT_PUBLIC, creator: author, status: 'draft' },
          { path: '/team/other-draft', grant: Page.GRANT_PUBLIC, creator: other, status: 'draft' },
        ]);
      });

      test("excludes another user's draft from the listing", async () => {
        const pages = await Page.findListByStartWith('/team', await viewerOf(other), {});
        const paths = pages.map((p) => p.path);
        expect(paths).toContain('/team/published');
        expect(paths).toContain('/team/other-draft'); // viewer's own draft
        expect(paths).not.toContain('/team/author-draft'); // someone else's draft
      });

      test("includes the viewer's own draft in the listing", async () => {
        const pages = await Page.findListByStartWith('/team', await viewerOf(author), {});
        const paths = pages.map((p) => p.path);
        expect(paths).toContain('/team/published');
        expect(paths).toContain('/team/author-draft');
        expect(paths).not.toContain('/team/other-draft');
      });
    });

    describe('findListByCreator', () => {
      beforeEach(async () => {
        await Fixture.generate('Page', [
          { path: '/by/published', grant: Page.GRANT_PUBLIC, creator: author, status: 'published' },
          { path: '/by/draft', grant: Page.GRANT_PUBLIC, creator: author, status: 'draft' },
        ]);
      });

      test('includes own drafts when the creator views their own pages', async () => {
        const pages = await Page.findListByCreator(author, {}, await viewerOf(author));
        const paths = pages.map((p) => p.path);
        expect(paths).toContain('/by/published');
        expect(paths).toContain('/by/draft');
      });

      test("excludes drafts when another user views the creator's pages", async () => {
        const pages = await Page.findListByCreator(author, {}, await viewerOf(other));
        const paths = pages.map((p) => p.path);
        expect(paths).toContain('/by/published');
        expect(paths).not.toContain('/by/draft');
      });
    });
  });

  describe('list-row revision projection', () => {
    let author;
    let revisionId;
    const PATH = '/lean-model/a';

    beforeAll(async () => {
      author = createdUsers[0];
    });

    beforeEach(async () => {
      await Page.deleteMany({});
      const Revision = crowi.model('Revision');
      const revision = await Revision.create({
        path: PATH,
        body: 'full body text',
        author: author._id,
        format: 'markdown',
        meta: { toc: [{ level: 1, text: 'x', anchorId: 'x' }], wikiLinks: [], mentions: [], codeBlockLanguages: [] },
        renderedAst: { type: 'root', children: [] },
      });
      revisionId = revision._id;
      await Fixture.generate('Page', [{ path: PATH, grant: Page.GRANT_PUBLIC, creator: author, status: 'published', revision: revisionId }]);
      await Page.updateOne({ path: PATH }, { $set: { yjsState: Buffer.from('lean-yjs') } });
    });

    afterEach(async () => {
      await Page.deleteMany({});
      await crowi.model('Revision').deleteMany({ path: PATH });
    });

    const expectLean = (page) => {
      const revision = page.revision.toObject();
      expect(String(revision._id)).toBe(String(revisionId));
      expect(revision.path).toBe(PATH);
      expect(String(revision.author._id)).toBe(String(author._id));
      expect(revision.body).toBeUndefined();
      expect(revision.meta).toBeUndefined();
      expect(revision.renderedAst).toBeUndefined();
    };

    test('findListByCreator / findListByStartWith / findListByPageIds / findPagesByIds fetch the revision without body, meta and AST', async () => {
      const [byCreator] = await Page.findListByCreator(author, {}, await viewerOf(author));
      const [byStart] = await Page.findListByStartWith('/lean-model/', await viewerOf(author), {});
      const [byIds] = await Page.findListByPageIds([byCreator._id], {});
      const [byIdList] = await Page.findPagesByIds([byCreator._id]);
      for (const page of [byCreator, byStart, byIds, byIdList]) expectLean(page);
    });

    test('the list finders skip yjsState when the list projection is passed', async () => {
      const option = { select: PAGE_LIST_PAGE_SELECT };
      const [byCreator] = await Page.findListByCreator(author, option, await viewerOf(author));
      const [byStart] = await Page.findListByStartWith('/lean-model/', await viewerOf(author), option);
      const [byIds] = await Page.findListByPageIds([byCreator._id], option);
      const [byIdList] = await Page.findPagesByIds([byCreator._id], option);
      for (const page of [byCreator, byStart, byIds, byIdList]) {
        expect(page.isSelected('yjsState')).toBe(false);
        expect(page.toObject()).not.toHaveProperty('yjsState');
        expectLean(page);
      }
    });

    test('the shared finders leave yjsState out when no projection is passed', async () => {
      const [byStart] = await Page.findListByStartWith('/lean-model/', author, { limit: 0 });
      const [child] = await Page.findChildrenByPath('/lean-model', await viewerOf(author), {});
      const [byIds] = await Page.findListByPageIds([byStart._id], { limit: 100 });
      for (const page of [byStart, child, byIds]) {
        expect(page.isSelected('yjsState')).toBe(false);
        expect(page.yjsState).toBeUndefined();
      }
    });

    test('populatePageData keeps the full revision for single-page reads', async () => {
      const [page] = await Page.findListByCreator(author, {}, await viewerOf(author));
      const full = await Page.findPageById(page._id);
      const populated = await Page.populatePageData(full, null);
      expect(populated.revision.body).toBe('full body text');
    });

    test('populatePageData returns the same document with users and canonical revision, reading them concurrently', async () => {
      const [page] = await Page.findListByCreator(author, {}, await viewerOf(author));
      const full = await Page.findPageById(page._id);
      const pointer = String(full.revision._id ?? full.revision);
      const User = crowi.model('User');
      const Revision = crowi.model('Revision');
      const pending = { users: 0, revisions: 0, overlap: false };
      const wrap = (model, key, method) => {
        const original = model[method].bind(model);
        return jest.spyOn(model, method).mockImplementation(((...args) => {
          const query = original(...args);
          const exec = query.exec.bind(query);
          query.exec = async () => {
            pending[key] += 1;
            if (pending.users > 0 && pending.revisions > 0) pending.overlap = true;
            await new Promise((resolve) => setImmediate(resolve));
            try {
              return await exec();
            } finally {
              pending[key] -= 1;
            }
          };
          return query;
        }) as never);
      };
      const spies = [wrap(User, 'users', 'find'), wrap(Revision, 'revisions', 'find')];
      let populated;
      try {
        populated = await Page.populatePageData(full, null);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      expect(populated).toBe(full);
      expect(String(populated.latestRevision)).toBe(pointer);
      expect(String(populated.revision._id)).toBe(pointer);
      expect(String(populated.revision.author._id)).toBe(String(author._id));
      expect(String(populated.creator._id)).toBe(String(author._id));
      expect(pending.overlap).toBe(true);
    });

    test('populatePageData with an explicit revision reads no canonical revision', async () => {
      const [page] = await Page.findListByCreator(author, {}, await viewerOf(author));
      const full = await Page.findPageById(page._id);
      const explicit = full.revision;
      const target = await Page.findOne({ _id: page._id });
      const find = jest.spyOn(crowi.model('Revision'), 'find');
      try {
        const populated = await Page.populatePageData(target, explicit);
        expect(populated.revision).toBe(explicit);
        expect(find).not.toHaveBeenCalled();
      } finally {
        find.mockRestore();
      }
    });
  });

  describe('findSubpagesByUserNamespace (feature-user-page-subpages-tab)', () => {
    let author;
    let other;

    beforeAll(() => {
      author = createdUsers[0];
      other = createdUsers[1];
    });

    beforeEach(async () => {
      await Page.deleteMany({});
    });

    afterEach(async () => {
      await Page.deleteMany({});
    });

    test('recurses into all depths under the namespace, sorted path-ascending', async () => {
      await Fixture.generate('Page', [
        { path: '/user/alice/notes', grant: Page.GRANT_PUBLIC, creator: author, status: 'published' },
        { path: '/user/alice/project/deep/nested', grant: Page.GRANT_PUBLIC, creator: author, status: 'published' },
        { path: '/user/alice2/other', grant: Page.GRANT_PUBLIC, creator: author, status: 'published' },
      ]);

      const { rawPages, total } = await Page.findSubpagesByUserNamespace('/user/alice/', await viewerOf(author), { limit: 50, offset: 0 });
      const paths = rawPages.map((p) => p.path);
      // Sorted path-ascending; the other namespace (`/user/alice2/...`) and the
      // intermediate `/user/alice/project` (which doesn't exist as its own
      // document) never appear.
      expect(paths).toEqual(['/user/alice/notes', '/user/alice/project/deep/nested']);
      expect(total).toBe(2);
    });

    test('excludes the home page (no trailing slash) and the trailing-slash self-twin', async () => {
      await Fixture.generate('Page', [
        // `/user/alice` (no slash) never matches the `^/user/alice/` regex —
        // included here to document that fact, not because it's the risk.
        { path: '/user/alice', grant: Page.GRANT_PUBLIC, creator: author, status: 'published' },
        // `/user/alice/` IS matched by the prefix regex (a string is a
        // prefix of itself) and is a real, separate document from the home
        // page — the `$ne: prefix` exclusion is the thing under test.
        { path: '/user/alice/', grant: Page.GRANT_PUBLIC, creator: author, status: 'published' },
        { path: '/user/alice/notes', grant: Page.GRANT_PUBLIC, creator: author, status: 'published' },
      ]);

      const { rawPages, total } = await Page.findSubpagesByUserNamespace('/user/alice/', await viewerOf(author), { limit: 50, offset: 0 });
      const paths = rawPages.map((p) => p.path);
      expect(paths).toEqual(['/user/alice/notes']);
      expect(paths).not.toContain('/user/alice');
      expect(paths).not.toContain('/user/alice/');
      expect(total).toBe(1);
    });

    test('excludes redirect pages and soft-deleted pages', async () => {
      await Fixture.generate('Page', [
        { path: '/user/alice/redirected', grant: Page.GRANT_PUBLIC, creator: author, status: 'published', redirectTo: '/user/alice/target' },
        { path: '/user/alice/removed', grant: Page.GRANT_PUBLIC, creator: author, status: 'deleted' },
        { path: '/user/alice/visible', grant: Page.GRANT_PUBLIC, creator: author, status: 'published' },
      ]);

      const { rawPages, total } = await Page.findSubpagesByUserNamespace('/user/alice/', await viewerOf(author), { limit: 50, offset: 0 });
      expect(rawPages.map((p) => p.path)).toEqual(['/user/alice/visible']);
      expect(total).toBe(1);
    });

    test('excludes wip/deprecated pages even when grant is public (visiblePageStatusOr has no clause for them)', async () => {
      await Fixture.generate('Page', [
        { path: '/user/alice/wip-page', grant: Page.GRANT_PUBLIC, creator: author, status: 'wip' },
        { path: '/user/alice/deprecated-page', grant: Page.GRANT_PUBLIC, creator: author, status: 'deprecated' },
        { path: '/user/alice/ok', grant: Page.GRANT_PUBLIC, creator: author, status: 'published' },
      ]);

      const { rawPages, total } = await Page.findSubpagesByUserNamespace('/user/alice/', await viewerOf(other), { limit: 50, offset: 0 });
      expect(rawPages.map((p) => p.path)).toEqual(['/user/alice/ok']);
      expect(total).toBe(1);
    });

    test('a draft page is visible only to its creator', async () => {
      await Fixture.generate('Page', [{ path: '/user/alice/draft-page', grant: Page.GRANT_PUBLIC, creator: author, status: 'draft' }]);

      const asAuthor = await Page.findSubpagesByUserNamespace('/user/alice/', await viewerOf(author), { limit: 50, offset: 0 });
      expect(asAuthor.rawPages.map((p) => p.path)).toEqual(['/user/alice/draft-page']);
      expect(asAuthor.total).toBe(1);

      const asOther = await Page.findSubpagesByUserNamespace('/user/alice/', await viewerOf(other), { limit: 50, offset: 0 });
      expect(asOther.rawPages).toEqual([]);
      expect(asOther.total).toBe(0);
    });

    test('a restricted-grant page is visible only to grantedUsers/creator', async () => {
      await Fixture.generate('Page', [
        { path: '/user/alice/restricted', grant: Page.GRANT_RESTRICTED, grantedUsers: [author], creator: author, status: 'published' },
      ]);

      const asOther = await Page.findSubpagesByUserNamespace('/user/alice/', await viewerOf(other), { limit: 50, offset: 0 });
      expect(asOther.total).toBe(0);

      const asAuthor = await Page.findSubpagesByUserNamespace('/user/alice/', await viewerOf(author), { limit: 50, offset: 0 });
      expect(asAuthor.total).toBe(1);
    });

    test('total reflects only the viewer-authorized rows, never leaking hidden pages', async () => {
      await Fixture.generate('Page', [
        { path: '/user/alice/public-a', grant: Page.GRANT_PUBLIC, creator: author, status: 'published' },
        { path: '/user/alice/public-b', grant: Page.GRANT_PUBLIC, creator: author, status: 'published' },
        { path: '/user/alice/restricted-hidden', grant: Page.GRANT_RESTRICTED, grantedUsers: [author], creator: author, status: 'published' },
        { path: '/user/alice/other-draft-hidden', grant: Page.GRANT_PUBLIC, creator: author, status: 'draft' },
      ]);

      const { rawPages, total } = await Page.findSubpagesByUserNamespace('/user/alice/', await viewerOf(other), { limit: 50, offset: 0 });
      expect(total).toBe(2);
      expect(rawPages).toHaveLength(2);
    });

    test('paginates via limit/offset without duplicates or gaps when nothing else writes concurrently', async () => {
      await Fixture.generate(
        'Page',
        Array.from({ length: 5 }, (_, i) => ({ path: `/user/alice/page-${i}`, grant: Page.GRANT_PUBLIC, creator: author, status: 'published' })),
      );

      const page1 = await Page.findSubpagesByUserNamespace('/user/alice/', await viewerOf(author), { limit: 2, offset: 0 });
      const page2 = await Page.findSubpagesByUserNamespace('/user/alice/', await viewerOf(author), { limit: 2, offset: 2 });
      const page3 = await Page.findSubpagesByUserNamespace('/user/alice/', await viewerOf(author), { limit: 2, offset: 4 });

      const allPaths = [...page1.rawPages, ...page2.rawPages, ...page3.rawPages].map((p) => p.path);
      expect(allPaths).toEqual(['/user/alice/page-0', '/user/alice/page-1', '/user/alice/page-2', '/user/alice/page-3', '/user/alice/page-4']);
      expect(page1.total).toBe(5);
      expect(page2.total).toBe(5);
    });

    test('AC-SC-6: the allowlist projection includes the artifact hint, and pagination/count are unaffected', async () => {
      await Fixture.generate('Page', [
        { path: '/user/alice/markdown-note', grant: Page.GRANT_PUBLIC, creator: author, status: 'published' },
        { path: '/user/alice/artifact-note', grant: Page.GRANT_PUBLIC, creator: author, status: 'published', contentType: 'artifact' },
      ]);

      const { rawPages, total } = await Page.findSubpagesByUserNamespace('/user/alice/', await viewerOf(author), { limit: 50, offset: 0 });
      const byPath = new Map(rawPages.map((p) => [p.path, p.contentType]));
      expect(byPath.get('/user/alice/markdown-note')).toBeUndefined();
      expect(byPath.get('/user/alice/artifact-note')).toBe('artifact');
      expect(total).toBe(2);
      expect(rawPages).toHaveLength(2);
    });
  });

  describe('RFC-0020 §1 — content type discriminator', () => {
    let Revision;
    let actor;

    beforeAll(() => {
      Revision = crowi.model('Revision');
      actor = createdUsers[0];
    });

    afterEach(async () => {
      await Page.deleteMany({ path: { $regex: '^/artifact-storage-model' } });
      await Revision.deleteMany({ path: { $regex: '^/artifact-storage-model' } });
    });

    test('AC-SC-3: the only new persisted fields are Page.contentType and Revision.contentType (plus the RFC-0026 authorization fields, the private creation receipt, the Revision stage and the plugin metadata map)', () => {
      expect(Object.keys(Page.schema.paths).sort()).toEqual(
        [
          '__v',
          '_id',
          'accessGeneration',
          'accessPolicyTransition',
          'authorizationPath',
          'effectiveAccessPolicyId',
          'collabLifecycleVersion',
          'commentCount',
          'contentType',
          'createdAt',
          'creationReceipt',
          'creator',
          'currentRevision',
          'extended',
          'grant',
          'grantedUsers',
          'historySequence',
          'historyTracking',
          'historyTransition',
          'lastUpdateUser',
          // The v1 relation arrays, declared only for the two maintenance writers that name them (never selected, no default).
          'liker',
          'metadata',
          'metadata.$*',
          'path',
          'pendingHistoryEntry',
          'redirectTo',
          'revision',
          'seenUsers',
          'status',
          'updatedAt',
          'yjsCheckpointAt',
          'yjsState',
        ].sort(),
      );
      for (const legacy of ['liker', 'seenUsers']) {
        expect({ legacy, select: Page.schema.path(legacy).options.select, default: Page.schema.path(legacy).options.default }).toEqual({
          legacy,
          select: false,
          default: undefined,
        });
      }
      expect(Object.keys(Revision.schema.paths).sort()).toEqual(
        [
          '__v',
          '_id',
          'author',
          'authorizationStage',
          'body',
          'contentType',
          'contributors',
          'createdAt',
          'dateKnown',
          'editVia',
          'format',
          'historyOperationId',
          'historySequence',
          'liveWriteBase',
          'message',
          'meta',
          'page',
          'parentRevisionId',
          'path',
          'renderedAst',
          'rendererVersion',
          'savedBy',
          'type',
          'yjsUpdate',
        ].sort(),
      );
    });

    test('AC-SC-1: Page.contentType is optional — a Page created without pushRevision reads back as undefined on disk', async () => {
      const page = await Page.create({
        path: '/artifact-storage-model/legacy-pointerless',
        creator: actor,
        lastUpdateUser: actor,
        grant: Page.GRANT_PUBLIC,
        status: 'published',
        grantedUsers: [actor],
      });
      const reloaded = await Page.findById(page._id).lean();
      expect(reloaded.contentType).toBeUndefined();
    });

    test('AC-SC-1: Page.contentType persists a valid enum value and rejects an invalid one', async () => {
      const page = await Page.create({
        path: '/artifact-storage-model/explicit-hint',
        creator: actor,
        lastUpdateUser: actor,
        grant: Page.GRANT_PUBLIC,
        status: 'published',
        grantedUsers: [actor],
        contentType: 'artifact',
      });
      const reloaded = await Page.findById(page._id).lean();
      expect(reloaded.contentType).toBe('artifact');

      await expect(
        Page.create({
          path: '/artifact-storage-model/invalid-hint',
          creator: actor,
          lastUpdateUser: actor,
          grant: Page.GRANT_PUBLIC,
          status: 'published',
          grantedUsers: [actor],
          contentType: 'rogue',
        }),
      ).rejects.toThrow(/`rogue` is not a valid enum value for path `contentType`/);
    });

    test('AC-SC-3: pointerless first-save persists Markdown by default and sets the hint in the same save as the pointer', async () => {
      const page = await Page.create({
        path: '/artifact-storage-model/pointerless-markdown',
        creator: actor,
        lastUpdateUser: actor,
        grant: Page.GRANT_PUBLIC,
        status: 'published',
        grantedUsers: [actor],
      });
      expect(page.contentType).toBeUndefined();
      expect(page.revision).toBeUndefined();

      const newRevision = await Revision.prepareRevision(page, 'first body', actor, {});
      const saved = await pushRevisionForTest(page, newRevision, actor);
      expect(saved.contentType).toBe('markdown');
      expect(saved.revision._id.toString()).toBe(newRevision._id.toString());
    });

    test('AC-SC-3: pointerless first-save accepts an explicit artifact kind without a fail-closed / repair path', async () => {
      const page = await Page.create({
        path: '/artifact-storage-model/pointerless-artifact',
        creator: actor,
        lastUpdateUser: actor,
        grant: Page.GRANT_PUBLIC,
        status: 'published',
        grantedUsers: [actor],
      });
      const artifactPreWrite = { ok: true as const, body: '<html></html>' };
      const newRevision = await Revision.prepareRevision(page, '<html></html>', actor, { contentType: 'artifact', artifactPreWrite });
      const saved = await pushRevisionForTest(page, newRevision, actor);
      expect(saved.contentType).toBe('artifact');

      // The model never runs ingest: it only requires the handler's proof.
      const unprovenPage = await Page.create({
        path: '/artifact-storage-model/pointerless-artifact-unproven',
        creator: actor,
        lastUpdateUser: actor,
        grant: Page.GRANT_PUBLIC,
        status: 'published',
        grantedUsers: [actor],
      });
      await expect(
        Page.createPage('/artifact-storage-model/artifact-no-proof', '<html></html>', actor, { creation: creationFor(actor), contentType: 'artifact' }),
      ).rejects.toThrow(ArtifactInternalError);
      expect(await Page.countDocuments({ path: '/artifact-storage-model/artifact-no-proof' })).toBe(1); // Page.create precedes the boundary (createPage's order is unchanged)
      const unprovenRevision = await Revision.prepareRevision(unprovenPage, '<html></html>', actor, { contentType: 'artifact', artifactPreWrite });
      await expect(pushRevisionForTest(unprovenPage, unprovenRevision, actor, { withoutArtifactProof: true })).rejects.toThrow(ArtifactInternalError);
      expect(unprovenRevision.isNew).toBe(true);
    });

    test('AC-SC-4: a pointer-bearing Page allows kind omission / same-value updates and rejects a differing kind before persisting a new Revision', async () => {
      const created = await Page.createPage('/artifact-storage-model/mismatch', 'before', actor, { creation: creationFor(actor) });
      expect(created.contentType).toBe('markdown');

      const updatedOmit = await updatePageForTest(created, 'after-1', actor, {});
      expect(updatedOmit.contentType).toBe('markdown');

      const updatedSame = await updatePageForTest(updatedOmit, 'after-2', actor, { contentType: 'markdown' });
      expect(updatedSame.contentType).toBe('markdown');

      const revisionCountBefore = await Revision.countDocuments({ page: created._id });

      // A `rejects.toThrow` + unchanged-revision-count assertion alone
      // can't tell this mismatch's rejection point apart from
      // `pushRevision`'s own backstop check: in THIS direction (markdown
      // page, artifact-kind request), `prepareRevision` would resolve
      // 'artifact' — an explicit `options.contentType` always wins over
      // the pointer fallback — and build an unsaved artifact Revision
      // without ever touching the renderer, so a `runRender` spy can't
      // discriminate here either (unlike the reverse-direction test
      // below). Spying on `Revision.prepareRevision` itself is the only
      // way to pin that `updatePage`'s own pre-check rejects BEFORE
      // `prepareRevision` runs at all, not just before `pushRevision`
      // persists whatever `prepareRevision` already built.
      const prepareRevisionSpy = jest.spyOn(Revision, 'prepareRevision');
      try {
        await expect(updatePageForTest(updatedSame, '<html></html>', actor, { contentType: 'artifact' })).rejects.toThrow(PageContentTypeConflictError);
        expect(prepareRevisionSpy).not.toHaveBeenCalled();
      } finally {
        prepareRevisionSpy.mockRestore();
      }

      const revisionCountAfter = await Revision.countDocuments({ page: created._id });
      expect(revisionCountAfter).toBe(revisionCountBefore);

      const reloaded = await Page.findById(created._id).lean();
      expect(reloaded.contentType).toBe('markdown');
    });

    test('AC-SC-4: Page.updatePage rejects an artifact Page’s markdown-kind update BEFORE Revision.prepareRevision runs the Markdown renderer', async () => {
      const created = await Page.createPage('/artifact-storage-model/mismatch-artifact-to-markdown', '<html></html>', actor, {
        creation: creationFor(actor),
        contentType: 'artifact',
        artifactPreWrite: { ok: true, body: '<html></html>' },
      });
      expect(created.contentType).toBe('artifact');

      const revisionCountBefore = await Revision.countDocuments({ page: created._id });

      // RFC-0020 §1 — this is the direction the mismatch guard has to catch
      // BEFORE `prepareRevision` runs: requesting 'markdown' against a
      // pointer whose current kind is 'artifact' resolves `prepareRevision`'s
      // OWN kind to 'markdown' (an explicit `options.contentType` always
      // wins over the pointer fallback), which — without a pre-check in
      // `updatePage` itself — would run the full Markdown render pipeline on
      // the request body before `pushRevision`'s re-check ever rejects it.
      // The reverse direction (markdown page, artifact-kind request) doesn't
      // exercise this: `prepareRevision` resolves 'artifact' there too and
      // already skips the renderer regardless of when the guard fires.
      //
      // Spying on `Revision.prepareRevision` itself (rather than only the
      // renderer it would call) pins the exact contract in this test's
      // title — the guard has to reject before `prepareRevision` is invoked
      // at all, not merely before some step inside it runs. A future change
      // that moves the render call around inside `prepareRevision` would
      // still be caught by this assertion; a `runRender`-only spy would not.
      const renderer = crowi.getRenderer();
      const renderSpy = jest.spyOn(renderer, 'runRender');
      try {
        const prepareRevisionSpy = jest.spyOn(Revision, 'prepareRevision');
        try {
          await expect(updatePageForTest(created, '# markdown', actor, { contentType: 'markdown' })).rejects.toThrow(PageContentTypeConflictError);
          expect(prepareRevisionSpy).not.toHaveBeenCalled();
        } finally {
          prepareRevisionSpy.mockRestore();
        }
        expect(renderSpy).not.toHaveBeenCalled();
        // A Markdown-only writer that omits the declaration inherits the artifact kind and then
        // needs the handler's proof, so it is rejected too.
        await expect(updatePageForTest(created, '# markdown', actor)).rejects.toThrow(ArtifactInternalError);
        expect(renderSpy).not.toHaveBeenCalled();
      } finally {
        renderSpy.mockRestore();
      }

      const revisionCountAfter = await Revision.countDocuments({ page: created._id });
      expect(revisionCountAfter).toBe(revisionCountBefore);

      const reloaded = await Page.findById(created._id).lean();
      expect(reloaded.contentType).toBe('artifact');
    });

    test('AC-SC-4: Page.pushRevision rejects a mismatched Revision before persisting it, independent of Page.updatePage’s own earlier check', async () => {
      const created = await Page.createPage('/artifact-storage-model/mismatch-pushrevision', 'before', actor, { creation: creationFor(actor) });
      expect(created.contentType).toBe('markdown');

      // Bypasses `Page.updatePage` entirely — this exercises `pushRevision`
      // as the last-resort chokepoint for a caller (e.g. a future writer)
      // that prepares a Revision itself and calls `pushRevision` directly.
      const mismatchedRevision = await Revision.prepareRevision(created, 'candidate', actor, {});
      mismatchedRevision.contentType = 'artifact';
      mismatchedRevision.body = '<html></html>';
      expect(mismatchedRevision.isNew).toBe(true);

      const revisionCountBefore = await Revision.countDocuments({ page: created._id });

      await expect(pushRevisionForTest(created, mismatchedRevision, actor)).rejects.toThrow(PageContentTypeConflictError);

      expect(mismatchedRevision.isNew).toBe(true);
      const revisionCountAfter = await Revision.countDocuments({ page: created._id });
      expect(revisionCountAfter).toBe(revisionCountBefore);

      const reloaded = await Page.findById(created._id).lean();
      expect(reloaded.contentType).toBe('markdown');
      expect(reloaded.revision.toString()).toBe(created.revision._id.toString());
    });

    test('AC-SC-5: rename preserves the artifact Page pointer/hint, and the redirect stub left behind is Markdown', async () => {
      const created = await Page.createPage('/artifact-storage-model/rename-source', '<html></html>', actor, {
        creation: creationFor(actor),
        contentType: 'artifact',
        artifactPreWrite: { ok: true, body: '<html></html>' },
      });
      expect(created.contentType).toBe('artifact');

      await Page.rename(created, '/artifact-storage-model/rename-dest', actor, {});
      // The stub a move leaves behind is the system redirect-stub creation the hierarchy commands run.
      const redirectStub = await Page.createPage('/artifact-storage-model/rename-source', 'redirect /artifact-storage-model/rename-dest', actor, {
        creation: systemPageCreation('redirect-stub'),
        redirectTo: '/artifact-storage-model/rename-dest',
        allowNonExistentUserPage: true,
      });
      expect(redirectStub.contentType).toBe('markdown');
      expect(redirectStub.redirectTo).toBe('/artifact-storage-model/rename-dest');

      const moved = await Page.findById(created._id).lean();
      expect(moved.path).toBe('/artifact-storage-model/rename-dest');
      expect(moved.contentType).toBe('artifact');
      expect(moved.revision?.toString()).toBe(created.revision._id.toString());
    });

    test('AC-SC-5: soft delete preserves the artifact Page pointer/hint, and the redirect stub left behind is Markdown', async () => {
      const created = await Page.createPage('/artifact-storage-model/delete-source', '<html></html>', actor, {
        creation: creationFor(actor),
        contentType: 'artifact',
        artifactPreWrite: { ok: true, body: '<html></html>' },
      });
      expect(created.contentType).toBe('artifact');

      await trashPageCommand(crowi, {
        page: created,
        fromPath: created.path,
        toPath: Page.getDeletedPageName(created.path),
        fromStatus: created.status ?? null,
        fromStatusPresent: created.status != null,
        operationId: `artifact-soft-delete-${new Types.ObjectId().toHexString()}`,
        actor: actor._id,
        user: actor,
        source: 'web',
      });
      const redirectStub = await Page.findOne({ path: '/artifact-storage-model/delete-source' }).lean();
      expect(redirectStub?.redirectTo).toBe(Page.getDeletedPageName('/artifact-storage-model/delete-source'));
      expect(redirectStub?.contentType ?? 'markdown').toBe('markdown');

      const deleted = await Page.findById(created._id).lean();
      expect(deleted.status).toBe(STATUS_DELETED);
      expect(deleted.contentType).toBe('artifact');
      expect(deleted.revision?.toString()).toBe(created.revision._id.toString());
    });
  });

  describe('.updatePage — grant preservation (regression)', () => {
    let Revision;
    let actor;

    beforeAll(() => {
      Revision = crowi.model('Revision');
      actor = createdUsers[0];
    });

    afterEach(async () => {
      await Page.deleteMany({ path: { $regex: '^/regression/grant' } });
      await Revision.deleteMany({ path: { $regex: '^/regression/grant' } });
    });

    test('a body-only update (no grant option) keeps the page grant untouched', async () => {
      const created = await Page.createPage('/regression/grant-preserve', 'before', actor, { creation: creationFor(actor) });
      expect(created.grant).toBe(Page.GRANT_PUBLIC);

      // The bug: `options.grant || null` made this null the grant. With the fix
      // a grant-less update defaults to the current grant and leaves it as-is.
      await updatePageForTest(created, 'after', actor, {});

      const reloaded = await Page.findById(created._id).select('grant').lean();
      expect(reloaded?.grant).toBe(Page.GRANT_PUBLIC);
    });

    test('a body update never changes the grant: updatePage takes no grant option at all', async () => {
      const created = await Page.createPage('/regression/grant-change', 'before', actor, { creation: creationFor(actor), grant: Page.GRANT_RESTRICTED });
      await updatePageForTest(created, 'after', actor, { grant: Page.GRANT_PUBLIC } as unknown as Parameters<typeof updatePageForTest>[3]);

      const reloaded = await Page.findById(created._id).select('grant grantedUsers').lean();
      expect(reloaded?.grant).toBe(Page.GRANT_RESTRICTED);
      expect((reloaded?.grantedUsers ?? []).map(String)).toEqual([String(actor._id)]);
    });
  });

  describe('findListByPageIds — grant refilter (SEC-SEARCH-DELEGATED)', () => {
    let owner;
    let other;
    let publicPage;
    let legacyPublicPage;
    let ownerGrantedPage;
    let missingId;

    beforeAll(() => {
      owner = createdUsers[0];
      other = createdUsers[1];
    });

    beforeEach(async () => {
      await Page.deleteMany({ path: { $regex: '^/refilter' } });
      [publicPage, legacyPublicPage, ownerGrantedPage] = await Fixture.generate('Page', [
        { path: '/refilter/public', grant: Page.GRANT_PUBLIC, creator: owner, grantedUsers: [owner] },
        // Pre-grant-field pages stored `grant: null`; visiblePageGrantOr treats
        // that the same as public (see its `{ grant: null }` clause).
        { path: '/refilter/legacy-public', grant: null, creator: owner, grantedUsers: [owner] },
        { path: '/refilter/owner-only', grant: Page.GRANT_OWNER, creator: owner, grantedUsers: [owner] },
      ]);
      // 24-hex id with no backing Page doc, mirroring search.ts's
      // "populate couldn't find the doc" (e.g. concurrently deleted) case.
      missingId = '0123456789abcdef01234567';
    });

    afterEach(async () => {
      await Page.deleteMany({ path: { $regex: '^/refilter' } });
    });

    test('populates the creator and the last updater separately, each with its status', async () => {
      const [page] = await Fixture.generate('Page', [
        { path: '/refilter/two-users', grant: Page.GRANT_PUBLIC, creator: owner, lastUpdateUser: other, grantedUsers: [owner] },
      ]);
      const [found] = await Page.findListByPageIds([page._id], {});
      expect(String(found.creator._id)).toBe(String(owner._id));
      expect(String(found.lastUpdateUser._id)).toBe(String(other._id));
      expect(found.lastUpdateUser.status).toBeDefined();
    });

    test('without a viewerId, returns every id regardless of grant (back-compat, no filter applied)', async () => {
      const ids = [publicPage._id, ownerGrantedPage._id];
      const pages = await Page.findListByPageIds(ids, { limit: ids.length });
      const paths = pages.map((p) => p.path);
      expect(paths).toContain('/refilter/public');
      expect(paths).toContain('/refilter/owner-only');
    });

    test('with a viewerId who is not in grantedUsers, drops the owner-only page but keeps the public one', async () => {
      const ids = [publicPage._id, ownerGrantedPage._id];
      const pages = await Page.findListByPageIds(ids, { limit: ids.length }, await viewerOf(other, 'any'));
      const paths = pages.map((p) => p.path);
      expect(paths).toContain('/refilter/public');
      expect(paths).not.toContain('/refilter/owner-only');
    });

    test('with a viewerId not in grantedUsers, keeps a legacy grant:null page (treated as public)', async () => {
      const ids = [legacyPublicPage._id, ownerGrantedPage._id];
      const pages = await Page.findListByPageIds(ids, { limit: ids.length }, await viewerOf(other, 'any'));
      const paths = pages.map((p) => p.path);
      expect(paths).toContain('/refilter/legacy-public');
      expect(paths).not.toContain('/refilter/owner-only');
    });

    test('with a viewerId who is in grantedUsers, keeps the owner-only page', async () => {
      const ids = [publicPage._id, ownerGrantedPage._id];
      const pages = await Page.findListByPageIds(ids, { limit: ids.length }, await viewerOf(owner, 'any'));
      const paths = pages.map((p) => p.path);
      expect(paths).toContain('/refilter/public');
      expect(paths).toContain('/refilter/owner-only');
    });

    test('grant refiltering and missing-doc dropping compose: only the visible+existing id survives', async () => {
      const ids = [publicPage._id, ownerGrantedPage._id, missingId];
      const pages = await Page.findListByPageIds(ids, { limit: ids.length }, await viewerOf(other, 'any'));
      const paths = pages.map((p) => p.path);
      expect(pages).toHaveLength(1);
      expect(paths).toEqual(['/refilter/public']);
    });
  });

  // `visiblePageGrantOr` (query-time) and `isGrantedFor` (in-memory) must be
  // derived from the same rule table, including the creator clause. A
  // non-creator (e.g. an admin) changing a page's grant must not reset
  // `grantedUsers` to just themselves, which would silently drop the page
  // from the creator's own listings even though `isGrantedFor`/`isCreator`
  // still lets the creator open it by id.
  describe('Grant predicate parity — creator stays visible after a non-creator grant change', () => {
    let creator;
    let admin;
    let stranger;

    beforeAll(async () => {
      const users = await Fixture.generate('User', [
        { name: 'Grant Parity Creator', username: 'grantParityCreator', email: 'grant-parity-creator@example.com' },
        { name: 'Grant Parity Admin', username: 'grantParityAdmin', email: 'grant-parity-admin@example.com' },
        { name: 'Grant Parity Stranger', username: 'grantParityStranger', email: 'grant-parity-stranger@example.com' },
      ]);
      [creator, admin, stranger] = users;
    });

    afterEach(async () => {
      await Page.deleteMany({ path: { $regex: '^/grant-parity' } });
    });

    // admin is not the creator, and grant changes previously reset
    // grantedUsers to just the actor performing the change.
    async function createPageThenRestrictedByAdmin(path: string) {
      const page = await Page.createPage(path, 'body', creator, { creation: creationFor(creator) });
      const outcome = await changePageVisibility(crowi, { pageId: page._id, toGrant: Page.GRANT_SPECIFIED, actor: admin._id });
      expect(outcome.status).toBe('committed');
      return page;
    }

    test("creator's page still appears in findListByStartWith after a non-creator (admin) restricts the grant", async () => {
      await createPageThenRestrictedByAdmin('/grant-parity/team-doc');

      const pages = await Page.findListByStartWith('/grant-parity', await viewerOf(creator), {});
      const paths = pages.map((p) => p.path);
      expect(paths).toContain('/grant-parity/team-doc');
    });

    test('isGrantedFor(creator) and a visiblePageGrantOr(creator) query never disagree (creator + stranger)', async () => {
      const page = await createPageThenRestrictedByAdmin('/grant-parity/parity-doc');

      const reloaded = await Page.findById(page._id);
      expect(reloaded.isGrantedFor(creator)).toBe(true);
      expect(reloaded.isGrantedFor(stranger)).toBe(false);

      const foundForCreator = await Page.findOne({ _id: page._id, $or: visiblePageGrantOr(creator._id) });
      expect(foundForCreator).not.toBeNull();

      const foundForStranger = await Page.findOne({ _id: page._id, $or: visiblePageGrantOr(stranger._id) });
      expect(foundForStranger).toBeNull();
    });

    test('the visibility command keeps the creator in grantedUsers even when a different user changes the grant', async () => {
      const page = await createPageThenRestrictedByAdmin('/grant-parity/keep-creator');

      const reloaded = await Page.findById(page._id).select('grantedUsers').lean();
      const grantedIds = (reloaded?.grantedUsers ?? []).map((id) => id.toString());
      expect(grantedIds).toContain(admin._id.toString());
      expect(grantedIds).toContain(creator._id.toString());
    });
  });

  // feature-restricted-grant-share-banner Phase 1 — grant-on-first-access
  // (invite-link) resolution. This static is a pure ACL read/mutation (no
  // search reindex / page event side effects — those are the handler's
  // job, verified separately in hono/handlers/page.test.ts).
  describe('.findPageByIdForSharedLinkAccess (feature-restricted-grant-share-banner Phase 1)', () => {
    let linkCreator;
    let claimant;

    beforeAll(async () => {
      const users = await Fixture.generate('User', [
        { name: 'Link Access Model Creator', username: 'linkAccessModelCreator', email: 'link-access-model-creator@example.com' },
        { name: 'Link Access Model Claimant', username: 'linkAccessModelClaimant', email: 'link-access-model-claimant@example.com' },
      ]);
      [linkCreator, claimant] = users;
    });

    afterEach(async () => {
      await Page.deleteMany({ path: { $regex: '^/link-access-model' } });
    });

    const grantedUsersOf = async (id) => {
      const reloaded = await Page.findById(id).select('grantedUsers').lean();
      return (reloaded?.grantedUsers ?? []).map((v) => v.toString());
    };

    /**
     * Let the claim read the Page, then land `change` right after its `nth` snapshot read: the claim's Page-only write
     * (the second read is its own) is pinned to the state read before the change, so it matches nothing and reads again.
     */
    const injectAfterEvidenceRead = (nth: number, change: () => Promise<unknown>) => {
      const realLoad = pageAuthorizationEvaluator.loadRawPageWriteSnapshot;
      let reads = 0;
      return jest.spyOn(pageAuthorizationEvaluator, 'loadRawPageWriteSnapshot').mockImplementation(async (crowiArg, id) => {
        const evidence = await realLoad(crowiArg, id);
        reads += 1;
        if (reads === nth) await change();
        return evidence;
      });
    };

    test('grants first-time access to a GRANT_RESTRICTED page: granted === true, and the caller lands in grantedUsers', async () => {
      const [page] = await Fixture.generate('Page', [
        {
          path: '/link-access-model/first-grant',
          grant: Page.GRANT_RESTRICTED,
          creator: linkCreator,
          grantedUsers: [linkCreator],
          revision: new Types.ObjectId(),
        },
      ]);

      const result = await claimWithKey(crowi, page._id, claimant);
      expect(result.granted).toBe(true);
      expect(result.page.isGrantedFor(claimant)).toBe(true);
      expect(await grantedUsersOf(page._id)).toContain(claimant._id.toString());
    });

    test('a second claim by the same user is a pass-through: granted === false, no duplicate grantedUsers entry', async () => {
      const [page] = await Fixture.generate('Page', [
        {
          path: '/link-access-model/second-claim',
          grant: Page.GRANT_RESTRICTED,
          creator: linkCreator,
          grantedUsers: [linkCreator],
          revision: new Types.ObjectId(),
        },
      ]);

      const first = await claimWithKey(crowi, page._id, claimant);
      expect(first.granted).toBe(true);

      const second = await claimWithKey(crowi, page._id, claimant);
      expect(second.granted).toBe(false);

      const ids = await grantedUsersOf(page._id);
      expect(ids.filter((id) => id === claimant._id.toString())).toHaveLength(1);
    });

    test.each([
      ['GRANT_PUBLIC', () => Page.GRANT_PUBLIC],
      ['GRANT_SPECIFIED', () => Page.GRANT_SPECIFIED],
      ['GRANT_OWNER', () => Page.GRANT_OWNER],
    ])('%s pages do not trigger grant-on-access (pass-through for public, 403 for the rest)', async (label, grantFn) => {
      const [page] = await Fixture.generate('Page', [
        {
          path: `/link-access-model/non-restricted-${label}`,
          grant: grantFn(),
          creator: linkCreator,
          grantedUsers: [linkCreator],
          revision: new Types.ObjectId(),
        },
      ]);

      if (label === 'GRANT_PUBLIC') {
        const result = await claimWithKey(crowi, page._id, claimant);
        expect(result.granted).toBe(false);
      } else {
        // The key is right and the Page cannot be shared by link at all: the share URL is not usable.
        await expect(claimWithKey(crowi, page._id, claimant)).rejects.toMatchObject({ name: 'Crowi:Page:LinkShareUnavailable' });
      }
      expect(await grantedUsersOf(page._id)).not.toContain(claimant._id.toString());
    });

    test('the creator opening their own GRANT_RESTRICTED page is a pass-through (granted === false, no write)', async () => {
      const [page] = await Fixture.generate('Page', [
        {
          path: '/link-access-model/creator-passthrough',
          grant: Page.GRANT_RESTRICTED,
          creator: linkCreator,
          grantedUsers: [linkCreator],
          revision: new Types.ObjectId(),
        },
      ]);

      const result = await claimWithKey(crowi, page._id, linkCreator);
      expect(result.granted).toBe(false);
    });

    test('does not invite into a deleted GRANT_RESTRICTED page (throws, no write)', async () => {
      const [page] = await Fixture.generate('Page', [
        {
          path: '/link-access-model/deleted',
          grant: Page.GRANT_RESTRICTED,
          creator: linkCreator,
          grantedUsers: [linkCreator],
          status: STATUS_DELETED,
          revision: new Types.ObjectId(),
        },
      ]);

      await expect(claimWithKey(crowi, page._id, claimant)).rejects.toThrow('Page is not granted for the user');
      expect(await grantedUsersOf(page._id)).not.toContain(claimant._id.toString());
    });

    test('a redirect stub (GRANT_PUBLIC, redirectTo set — the real shape Page.rename creates) is a pass-through, not an invite target', async () => {
      const [stub] = await Fixture.generate('Page', [
        {
          path: '/link-access-model/stub-source',
          grant: Page.GRANT_PUBLIC,
          creator: linkCreator,
          grantedUsers: [],
          redirectTo: '/link-access-model/stub-target',
          revision: new Types.ObjectId(),
        },
      ]);

      const result = await claimWithKey(crowi, stub._id, claimant);
      expect(result.granted).toBe(false);
    });

    test('grant-on-first-access still succeeds after a normal rename (same real _id, redirectTo stays null) — the shared link survives the rename', async () => {
      const [page] = await Fixture.generate('Page', [
        {
          path: '/link-access-model/rename-source',
          grant: Page.GRANT_RESTRICTED,
          creator: linkCreator,
          grantedUsers: [linkCreator],
          revision: new Types.ObjectId(),
        },
      ]);

      await Page.rename(page, '/link-access-model/rename-dest', linkCreator, {});

      const result = await claimWithKey(crowi, page._id, claimant);
      expect(result.granted).toBe(true);
    });

    test('legacy pages with a missing (not explicit null) redirectTo field are still eligible for grant-on-access', async () => {
      const [page] = await Fixture.generate('Page', [
        {
          path: '/link-access-model/legacy-missing-redirect-to',
          grant: Page.GRANT_RESTRICTED,
          creator: linkCreator,
          grantedUsers: [linkCreator],
          revision: new Types.ObjectId(),
          // redirectTo intentionally omitted — legacy shape (field missing,
          // not explicitly null).
        },
      ]);
      const stored = await Page.findById(page._id).select('redirectTo').lean();
      expect(stored?.redirectTo).toBeUndefined();

      const result = await claimWithKey(crowi, page._id, claimant);
      expect(result.granted).toBe(true);
    });

    test.each([
      true,
      false,
    ])('marker arm %s: a stale key or a Page that cannot be shared by link is an unavailable link, and a Page the caller cannot see stays not found', async (armOn) => {
      const unavailable = { name: 'Crowi:Page:LinkShareUnavailable' };
      if (armOn) await enableArmsForTest('page-marker-producers');
      try {
        const restricted = (await readyPage(`/link-access-model/arm-${armOn}-restricted`, linkCreator, { grant: Page.GRANT_RESTRICTED }))._id;
        const owner = (await readyPage(`/link-access-model/arm-${armOn}-owner`, linkCreator, { grant: Page.GRANT_OWNER }))._id;
        const outsider = await makeUser(crowi);

        await expect(Page.findPageByIdForSharedLinkAccess(restricted, outsider, 'x'.repeat(22))).rejects.toMatchObject(unavailable);
        await expect(claimWithKey(crowi, owner, outsider as never)).rejects.toMatchObject(unavailable);
        // The Page's own reader opens it with any key.
        expect((await Page.findPageByIdForSharedLinkAccess(restricted, { _id: linkCreator._id }, 'x'.repeat(22))).granted).toBe(false);

        // Under model authority nobody learns of a Page they cannot see, whatever the key.
        setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
        const closing = await publishPolicy(crowi, [binding('user', linkCreator._id, 'manage')]);
        const closed = (await readyPage(`/link-access-model/arm-${armOn}-closed`, linkCreator, { head: closing, grant: Page.GRANT_RESTRICTED }))._id;
        await expect(Page.findPageByIdForSharedLinkAccess(closed, outsider, 'x'.repeat(22))).rejects.toMatchObject({ name: 'Crowi:Page:NotFound' });
        await expect(claimWithKey(crowi, closed, outsider as never)).rejects.toMatchObject({ name: 'Crowi:Page:NotFound' });
      } finally {
        setRequestAuthorityForTests(crowi, null);
        await resetArmsForTest();
      }
    });

    test('TOCTOU: a concurrent grant change landing between read and write leaves the write unmatched — fresh reread falls to 403', async () => {
      const [page] = await Fixture.generate('Page', [
        {
          path: '/link-access-model/toctou-grant-change',
          grant: Page.GRANT_RESTRICTED,
          creator: linkCreator,
          grantedUsers: [linkCreator],
          revision: new Types.ObjectId(),
        },
      ]);

      // The claim's Page read is the version evidence loader; a `PUT /pages/grant` lands right after it, so the
      // claim's Page write (pinned to the grant and array it read) matches nothing and the claim reads again.
      const spy = injectAfterEvidenceRead(2, () => changePageVisibility(crowi, { pageId: page._id, toGrant: Page.GRANT_OWNER, actor: linkCreator._id }));

      try {
        await expect(claimWithKey(crowi, page._id, claimant)).rejects.toThrow('Page is not granted for the user');
      } finally {
        spy.mockRestore();
      }

      const reloaded = await Page.findById(page._id).select('grant grantedUsers').lean();
      expect(reloaded?.grant).toBe(Page.GRANT_OWNER);
      expect((reloaded?.grantedUsers ?? []).map((id) => id.toString())).not.toContain(claimant._id.toString());
    });

    test('TOCTOU: a concurrent soft-delete landing between read and write leaves the write unmatched — fresh reread falls to 403', async () => {
      const [page] = await Fixture.generate('Page', [
        {
          path: '/link-access-model/toctou-delete',
          grant: Page.GRANT_RESTRICTED,
          creator: linkCreator,
          grantedUsers: [linkCreator],
          revision: new Types.ObjectId(),
        },
      ]);

      // A soft delete lands right after the claim's Page read: its Page write (pinned to the status it read) matches
      // nothing, and the fresh read finds a deleted Page that is no longer claimable.
      const spy = injectAfterEvidenceRead(2, () => Page.updateOne({ _id: page._id }, { $set: { status: STATUS_DELETED } }));

      try {
        await expect(claimWithKey(crowi, page._id, claimant)).rejects.toThrow('Page is not granted for the user');
      } finally {
        spy.mockRestore();
      }

      const reloaded = await Page.findById(page._id).select('status grantedUsers').lean();
      expect(reloaded?.status).toBe(STATUS_DELETED);
      expect((reloaded?.grantedUsers ?? []).map((id) => id.toString())).not.toContain(claimant._id.toString());
    });

    test('a soft-delete landing AFTER the atomic write already committed does not roll back the invite', async () => {
      const [page] = await Fixture.generate('Page', [
        {
          path: '/link-access-model/delete-after-commit',
          grant: Page.GRANT_RESTRICTED,
          creator: linkCreator,
          grantedUsers: [linkCreator],
          revision: new Types.ObjectId(),
        },
      ]);

      // The write commits normally (no interleaving this time) ...
      const result = await claimWithKey(crowi, page._id, claimant);
      expect(result.granted).toBe(true);
      expect(result.page.isGrantedFor(claimant)).toBe(true);

      // ... and only THEN does the page get soft-deleted (the moral
      // equivalent of "deleted one second after the invite link was
      // clicked"). This must not roll back the just-committed grant — the
      // invite is understood the same as if it had happened moments before
      // the delete (spec's security注記 point 6).
      await Page.updatePageProperty(page, { status: STATUS_DELETED });

      const reloaded = await Page.findById(page._id).select('status grantedUsers').lean();
      expect(reloaded?.status).toBe(STATUS_DELETED);
      expect((reloaded?.grantedUsers ?? []).map((id) => id.toString())).toContain(claimant._id.toString());
    });
  });

  describe('point-read statics through the read adapter (RFC-0026 read surfaces)', () => {
    let reader;
    let other;
    const pages = () => mongoose.connection.collection('pages');
    const mark = () => ({ operationId: new Types.ObjectId(), kind: 'move', fence: 'f', sourceDigestInputs: {} });
    const notFound = { name: 'Crowi:Page:NotFound' };
    const notGranted = 'Page is not granted for the user';
    let n = 0;
    /** A native row, so every field is exactly what the database holds. */
    const raw = async (fields: Record<string, unknown>) => {
      const _id = new Types.ObjectId();
      n += 1;
      await pages().insertOne({
        _id,
        path: `/point-read/${n}`,
        status: 'published',
        grant: 1,
        creator: other._id,
        grantedUsers: [],
        redirectTo: null,
        revision: new Types.ObjectId(),
        ...fields,
      });
      return _id;
    };

    beforeAll(async () => {
      [reader, other] = await Fixture.generate('User', [
        { name: 'Point Reader', username: 'pointReader', email: 'point-reader@example.com' },
        { name: 'Point Other', username: 'pointOther', email: 'point-other@example.com' },
      ]);
    });

    afterEach(async () => {
      jest.restoreAllMocks();
      await pages().deleteMany({ path: { $regex: '^/point-read' } });
    });

    describe('P-1〜P-5、ID不在、actor不在、any、ignoreNotFoundとhidden', () => {
      describe('P-1: returns the populated Page for every status a reader reaches and maps refusals to not-found or not-granted', () => {
        test('P-1〜P-5、ID不在、actor不在、any、ignoreNotFoundとhidden', async () => {
          const deleted = await raw({ status: 'deleted' });
          const page = await Page.findPageByIdAndGrantedUser(deleted, reader);
          expect(page.status).toBe('deleted');
          expect(page.creator.username).toBe('pointOther');

          await expect(Page.findPageByIdAndGrantedUser(await raw({ grant: 2 }), reader)).rejects.toThrow(notGranted);
          for (const fields of [
            { status: 'renaming' },
            { accessPolicyTransition: mark() },
            { status: 'draft' },
            { grant: 2, creator: null, grantedUsers: [reader._id] },
            { status: 'archived' },
          ]) {
            await expect(Page.findPageByIdAndGrantedUser(await raw(fields), reader)).rejects.toMatchObject(notFound);
          }
          // A marked Page the reader is not granted stays a grant refusal, not a new 404.
          await expect(Page.findPageByIdAndGrantedUser(await raw({ grant: 2, accessPolicyTransition: mark() }), reader)).rejects.toThrow(notGranted);
          await expect(Page.findPageByIdAndGrantedUser(new Types.ObjectId(), reader)).rejects.toThrow('Page not found');
        });
      });

      describe('P-2: findPage hides a Page the caller cannot see even under ignoreNotFound, and checks a requested revision', () => {
        test('P-1〜P-5、ID不在、actor不在、any、ignoreNotFoundとhidden', async () => {
          await raw({ path: '/point-read/hidden-draft', status: 'draft' });
          await expect(Page.findPage('/point-read/hidden-draft', reader, null, true)).rejects.toMatchObject(notFound);
          await expect(Page.findPage('/point-read/absent', reader, null, true)).resolves.toBeNull();
          await expect(Page.findPage('/point-read/absent', reader)).rejects.toMatchObject(notFound);
          await raw({ path: '/point-read/moving', status: 'renaming' });
          await expect(Page.findPage('/point-read/moving', reader, null, true)).resolves.toBeNull();
          await raw({ path: '/point-read/private', grant: 2 });
          await expect(Page.findPage('/point-read/private', reader)).rejects.toThrow(notGranted);
          await raw({ path: '/point-read/public' });
          await expect(Page.findPage('/point-read/public', null)).rejects.toMatchObject(notFound);
          // A revision that belongs to another Page is not served through this one.
          const foreignRevision = await crowi
            .model('Revision')
            .create({ page: new Types.ObjectId(), path: '/x', body: 'b', format: 'markdown', author: other._id });
          await expect(Page.findPage('/point-read/public', reader, foreignRevision._id)).rejects.toMatchObject(notFound);
          expect((await Page.findPage('/point-read/public', reader)).path).toBe('/point-read/public');
        });
      });

      describe('P-3: the re-entry read sees a Page mid-move or mid-transition and nothing it would otherwise hide', () => {
        test('P-1〜P-5、ID不在、actor不在、any、ignoreNotFoundとhidden', async () => {
          for (const fields of [
            { status: 'renaming' },
            { accessPolicyTransition: mark() },
            { status: 'renaming', accessPolicyTransition: mark() },
            { status: 'deleted' },
          ]) {
            expect((await Page.findPageByIdForReentry(await raw(fields), reader))?._id).toBeDefined();
          }
          await expect(Page.findPageByIdForReentry(await raw({ status: 'draft' }), reader)).rejects.toMatchObject(notFound);
          await expect(
            Page.findPageByIdForReentry(await raw({ status: 'renaming', grant: 2, creator: null, grantedUsers: [reader._id] }), reader),
          ).rejects.toMatchObject(notFound);
          await expect(Page.findPageByIdForReentry(await raw({ status: 'renaming', grant: 2 }), reader)).rejects.toThrow(notGranted);
          await expect(Page.findPageByIdForReentry(new Types.ObjectId(), reader)).resolves.toBeNull();
        });
      });

      describe('P-4: every page read without a viewer throws not found', () => {
        test('by id and by path, whatever the Page is or whether it exists', async () => {
          await raw({ path: '/point-read/no-viewer' });
          const ids = [await raw({}), await raw({ grant: 4 }), new Types.ObjectId()];
          for (const viewer of [null, undefined]) {
            for (const id of ids) {
              await expect(Page.findPageByIdAndGrantedUser(id, viewer)).rejects.toMatchObject(notFound);
              await expect(Page.findPageByIdForReentry(id, viewer)).rejects.toMatchObject(notFound);
              await expect(claimWithKey(crowi, id, viewer)).rejects.toMatchObject(notFound);
            }
          }
          for (const path of ['/point-read/no-viewer', '/point-read/absent']) {
            for (const ignoreNotFound of [false, true]) {
              await expect(Page.findPage(path, null, null, ignoreNotFound)).rejects.toMatchObject(notFound);
            }
          }
        });
      });

      describe('P-5: a redirect stub read by id comes back as the stub itself under legacy authority', () => {
        test('P-1〜P-5、ID不在、actor不在、any、ignoreNotFoundとhidden', async () => {
          const stub = await raw({ redirectTo: '/point-read/target' });
          expect((await Page.findPageByIdAndGrantedUser(stub, reader)).redirectTo).toBe('/point-read/target');
        });
      });
    });

    describe('D-2 のpass-through、CAS成功snapshot、miss再読、競合grant・status変更', () => {
      /** Every write the claim issues to the Page collection, with its filter and update. */
      const captureClaimWrites = () => {
        const collection = mongoose.model('Page').collection;
        const original = collection.updateOne.bind(collection);
        const writes: { filter: Record<string, unknown>; update: Record<string, unknown> }[] = [];
        jest.spyOn(collection, 'updateOne').mockImplementation((async (
          filter: Record<string, unknown>,
          update: Record<string, unknown>,
          ...rest: unknown[]
        ) => {
          writes.push({ filter, update });
          return (original as (...args: unknown[]) => unknown)(filter, update, ...rest);
        }) as never);
        return writes;
      };

      describe('D-2: a pass-through claim writes nothing, an eligible one writes once and decides the returned document', () => {
        test('D-2 のpass-through、CAS成功snapshot、miss再読、競合grant・status変更', async () => {
          const grantedUsersOf = async (id) => ((await pages().findOne({ _id: id }))?.grantedUsers ?? []).map(String);
          const open = await raw({ grant: 1 });
          const passThrough = await claimWithKey(crowi, open, reader);
          expect(passThrough.granted).toBe(false);
          expect(await grantedUsersOf(open)).toEqual([]);

          const restricted = await raw({ grant: 2 });
          const writes = captureClaimWrites();
          const claimed = await claimWithKey(crowi, restricted, reader);
          expect(claimed.granted).toBe(true);
          expect(claimed.page.grantedUsers.map(String)).toContain(String(reader._id));
          // One Page-only write (the marker arm is off): the whole next array, pinned to the source it was read from.
          expect(writes).toHaveLength(1);
          expect(writes[0].filter).toMatchObject({
            _id: restricted,
            grant: Page.GRANT_RESTRICTED,
            status: 'published',
            creator: other._id,
            redirectTo: null,
            grantedUsers: [],
            accessPolicyTransition: null,
            historyTransition: null,
            revision: { $type: 'objectId' },
          });
          expect(writes[0].update).toEqual({ $set: { grantedUsers: [reader._id] } });

          // Not eligible: another grant, a trashed Page, a hidden one.
          await expect(claimWithKey(crowi, await raw({ grant: 4 }), reader)).rejects.toMatchObject({ name: 'Crowi:Page:LinkShareUnavailable' });
          await expect(claimWithKey(crowi, await raw({ grant: 2, status: 'deleted' }), reader)).rejects.toThrow(notGranted);
          await expect(claimWithKey(crowi, await raw({ grant: 2, status: 'draft' }), reader)).rejects.toMatchObject(notFound);
        });
      });

      describe('D-2: a missed claim re-reads and decides the fresh document, not the one it missed with', () => {
        test('D-2 のpass-through、CAS成功snapshot、miss再読、競合grant・status変更', async () => {
          // Each change lands right after the claim's own Page read (the second evidence read), so its Page write misses.
          const afterClaimRead = (change: () => Promise<unknown>) => {
            const realLoad = pageAuthorizationEvaluator.loadRawPageWriteSnapshot;
            let reads = 0;
            return jest.spyOn(pageAuthorizationEvaluator, 'loadRawPageWriteSnapshot').mockImplementation(async (crowiArg, id) => {
              const evidence = await realLoad(crowiArg, id);
              reads += 1;
              if (reads === 2) await change();
              return evidence;
            });
          };
          // Another tab's claim lands first: the re-read shows the reader granted, so the answer is a pass-through.
          const raced = await raw({ grant: 2 });
          let spy = afterClaimRead(() => pages().updateOne({ _id: raced }, { $set: { grantedUsers: [reader._id] } }));
          const passThrough = await claimWithKey(crowi, raced, reader);
          spy.mockRestore();
          expect(passThrough.granted).toBe(false);
          expect(passThrough.page.grantedUsers.map(String)).toContain(String(reader._id));

          // The Page turns owner-only first: the re-read is refused.
          const tightened = await raw({ grant: 2 });
          spy = afterClaimRead(() => pages().updateOne({ _id: tightened }, { $set: { grant: 4 } }));
          await expect(claimWithKey(crowi, tightened, reader)).rejects.toThrow(notGranted);
          spy.mockRestore();

          // The Page enters a move first: the re-read is not found.
          const hidden = await raw({ grant: 2 });
          spy = afterClaimRead(() => pages().updateOne({ _id: hidden }, { $set: { status: 'renaming' } }));
          await expect(claimWithKey(crowi, hidden, reader)).rejects.toMatchObject(notFound);
          spy.mockRestore();
          expect((await pages().findOne({ _id: hidden }))?.grantedUsers).toEqual([]);
        });
      });
    });

    describe('N-7: a hydrated Page is decided on the raw row it came from, before casting and population', () => {
      test('N-7 のnative投入→hydrate/populate、grant/generation文字列・grantedUsers単一値の救済なし、raw creator保持、CAS成功snapshot', async () => {
        // A string grant and a single-valued grantedUsers are cast into valid-looking values; neither is rescued.
        await expect(Page.findPageByIdAndGrantedUser(await raw({ grant: '2', creator: reader._id }), reader)).rejects.toMatchObject(notFound);
        await expect(Page.findPageByIdAndGrantedUser(await raw({ grant: 2, grantedUsers: reader._id }), reader)).rejects.toMatchObject(notFound);
        await expect(Page.findPageByIdAndGrantedUser(await raw({ accessGeneration: '1' }), reader)).rejects.toMatchObject(notFound);
        const hydrated = await Page.findById(await raw({ grant: '2', creator: reader._id })).exec();
        expect(hydrated.grant).toBe(2);

        // A stored reference shaped like a populated one is malformed in the row, however the document casts it.
        await expect(Page.findPageByIdAndGrantedUser(await raw({ grant: 1, creator: { _id: reader._id } }), reader)).rejects.toMatchObject(notFound);
        await expect(Page.findPageByIdAndGrantedUser(await raw({ grant: 2, grantedUsers: [{ _id: reader._id }] }), reader)).rejects.toMatchObject(notFound);

        // A creator reference that population turns into null is still the reference the row holds.
        const gone = new Types.ObjectId();
        const page = await Page.findPageByIdAndGrantedUser(await raw({ grant: 2, creator: gone, grantedUsers: [reader._id] }), reader);
        expect(page.creator).toBeNull();

        // The document a matched claim returns carries the evidence of the row it was written to.
        const claimed = await claimWithKey(crowi, await raw({ grant: 2 }), reader);
        expect(claimed.granted).toBe(true);
      });
    });

    describe('L-4: a viewer re-filters the ids it is handed; the internal read without one does not', () => {
      test('L-4 のviewerあり・内部省略、markerによる再フィルタ', async () => {
        const ids = [await raw({}), await raw({ accessPolicyTransition: mark() }), await raw({ grant: 2 }), await raw({ status: 'renaming' })];
        const withViewer = (await Page.findListByPageIds(ids, { limit: ids.length }, await viewerOf(reader, 'any'))).map((p) => String(p._id));
        expect(withViewer).toEqual([String(ids[0])]);
        const internal = (await Page.findListByPageIds(ids, { limit: ids.length })).map((p) => String(p._id)).sort();
        expect(internal).toEqual([String(ids[0]), String(ids[1]), String(ids[2])].sort());
      });
    });
  });

  describe('Revision.page (feature-revision-page-ref, DC-5)', () => {
    let Revision;
    let user;

    beforeAll(() => {
      Revision = crowi.model('Revision');
      user = createdUsers[0];
    });

    test('prepareRevision (via Page.createPage / updatePage) stamps the immutable page id on every new revision', async () => {
      const path = '/revision-page-ref/prepare-revision';
      const created = await Page.createPage(path, 'v1', user, { creation: creationFor(user) });
      expect(created.revision.page?.toString()).toBe(created._id.toString());

      const updated = await updatePageForTest(created, 'v2', user, {});
      expect(updated.revision.page?.toString()).toBe(created._id.toString());

      const allRevisions = await Revision.find({ page: created._id }).lean();
      expect(allRevisions).toHaveLength(2);
    });

    test('Page.removePage deletes revisions via the immutable page id, robust against path reuse', async () => {
      const path = '/revision-page-ref/removepage-reuse';
      const pageA = await Page.createPage(path, 'body A', user, { creation: creationFor(user) });
      const pageAId = pageA._id;

      await Page.removePage(pageA, { deletion: { mode: 'internal_cleanup', actor: null } });
      expect(await Page.findById(pageAId).exec()).toBeNull();
      expect(await Revision.countDocuments({ page: pageAId })).toBe(0);

      // A different page created afterwards at the SAME (now-freed) path
      // is completely unaffected — `removeRevisionsByPageId` never touched
      // it because it never shared A's page id, unlike the old path-keyed
      // `removeRevisionsByPath` which would have matched by string alone.
      const pageB = await Page.createPage(path, 'body B', user, { creation: creationFor(user) });
      const revisionsForB = await Revision.find({ page: pageB._id }).lean();
      expect(revisionsForB).toHaveLength(1);
      expect(revisionsForB[0].body).toBe('body B');
    });

    test('redirect-origin recursion uses redirect_stub_cleanup for every stub and writes no user deletion records', async () => {
      const Watcher = crowi.model('Watcher');
      const Backlink = crowi.model('Backlink');

      const target = await Page.createPage('/deletion-record/redirect-target', 'target', user, { creation: creationFor(user) });
      const first = await Page.createPage('/deletion-record/redirect-first', 'first', user, { creation: creationFor(user) });
      const second = await Page.createPage('/deletion-record/redirect-second', 'second', user, { creation: creationFor(user) });
      // Auto-watch / backlink writers scheduled by the three creates above
      // must settle before seeding deterministic relation fixtures below —
      // otherwise a late writer could still be racing the assertions.
      await crowi.drainSideEffects();

      const otherUserId = new Types.ObjectId();
      for (const stub of [target, first, second]) {
        await Watcher.upsertWatcher(otherUserId, 'Page', stub._id, Watcher.STATUS_IGNORE);
        await Backlink.create({ page: stub._id, fromPage: new Types.ObjectId(), fromRevision: new Types.ObjectId() }); // inbound
        await Backlink.create({ page: new Types.ObjectId(), fromPage: stub._id, fromRevision: new Types.ObjectId() }); // outbound
      }

      await Page.updatePageProperty(first, { redirectTo: second.path });
      await Page.updatePageProperty(second, { redirectTo: target.path });

      const redirectCleanupSpy = jest.spyOn(Page, 'removeRedirectOriginPageByPath');
      let cleanupDeletions: Array<{ actor?: unknown; mode?: string }> = [];
      try {
        await Page.completelyDeletePage(target, user, { deletion: { mode: 'internal_cleanup', actor: null } });
        cleanupDeletions = redirectCleanupSpy.mock.calls.map(([, deletion]) => deletion);
      } finally {
        redirectCleanupSpy.mockRestore();
      }

      expect(cleanupDeletions.map(({ mode }) => mode)).toEqual(['redirect_stub_cleanup', 'redirect_stub_cleanup', 'redirect_stub_cleanup']);
      expect(cleanupDeletions.map(({ actor }) => String(actor))).toEqual([user._id.toString(), user._id.toString(), user._id.toString()]);

      const PageDeletionRecord = crowi.model('PageDeletionRecord');
      const stubIds = [target._id, first._id, second._id];
      expect(await Page.find({ _id: { $in: stubIds } })).toHaveLength(0);
      expect(await PageDeletionRecord.countDocuments({ pageId: { $in: stubIds } })).toBe(0);
      expect(await Watcher.countDocuments({ targetModel: 'Page', target: { $in: stubIds } })).toBe(0);
      expect(await Backlink.countDocuments({ $or: [{ page: { $in: stubIds } }, { fromPage: { $in: stubIds } }] })).toBe(0);
    });

    test('completelyDeletePage still deletes the Page and completes redirect-origin, Activity, and the delete event without throwing when the Backlink relation cleanup rejects', async () => {
      const Backlink = crowi.model('Backlink');
      const Activity = crowi.model('Activity');
      const page = await Page.createPage('/deletion-record/completely-backlink-reject', 'body', user, { creation: creationFor(user) });

      const backlinkSpy = jest.spyOn(Backlink, 'removeByPageIdForHardDelete').mockRejectedValueOnce(new Error('MARKER_BACKLINK_CLEANUP_FAILURE'));
      const redirectOriginSpy = jest.spyOn(Page, 'removeRedirectOriginPageByPath');
      const activitySpy = jest.spyOn(Activity, 'removeByPage');
      const pageEvent = crowi.event('Page');
      const deleteListener = jest.fn();
      pageEvent.once('delete', deleteListener);

      let redirectOriginCalls: unknown[][];
      try {
        await expect(Page.completelyDeletePage(page, user, { deletion: { mode: 'internal_cleanup', actor: null } })).resolves.toBeDefined();

        // Snapshot BEFORE mockRestore() — mockRestore() also clears .mock,
        // so an assertion after it would silently observe zero calls.
        redirectOriginCalls = [...redirectOriginSpy.mock.calls];
        expect(activitySpy).toHaveBeenCalledWith(page._id);
        expect(deleteListener).toHaveBeenCalledWith(expect.objectContaining({ _id: page._id }), user);
      } finally {
        backlinkSpy.mockRestore();
        redirectOriginSpy.mockRestore();
        activitySpy.mockRestore();
        pageEvent.off('delete', deleteListener);
      }

      expect(redirectOriginCalls).toEqual([[page.path, { mode: 'redirect_stub_cleanup', actor: user._id }]]);
      expect(await Page.findById(page._id)).toBeNull();
    });

    test('unlink deletes the redirect stub and completes without throwing when the Backlink relation cleanup rejects', async () => {
      const Backlink = crowi.model('Backlink');
      const created = await Page.createPage('/deletion-record/unlink-backlink-reject', 'body', user, { creation: creationFor(user) });
      await Page.updatePageProperty(created, { redirectTo: '/deletion-record/unlink-backlink-reject-destination' });
      const stub = await Page.findById(created._id);

      const backlinkSpy = jest.spyOn(Backlink, 'removeByPageIdForHardDelete').mockRejectedValueOnce(new Error('MARKER_BACKLINK_CLEANUP_FAILURE'));

      try {
        await expect(stub.unlink(user)).resolves.toBeUndefined();
      } finally {
        backlinkSpy.mockRestore();
      }

      expect(await Page.findById(stub._id)).toBeNull();
    });

    test('unlink deletes the redirect stub and completes without throwing when the Watcher relation cleanup rejects', async () => {
      const Watcher = crowi.model('Watcher');
      const created = await Page.createPage('/deletion-record/unlink-watcher-reject', 'body', user, { creation: creationFor(user) });
      await Page.updatePageProperty(created, { redirectTo: '/deletion-record/unlink-watcher-reject-destination' });
      const stub = await Page.findById(created._id);

      const watcherSpy = jest.spyOn(Watcher, 'removeByPageId').mockRejectedValueOnce(new Error('MARKER_WATCHER_CLEANUP_FAILURE'));

      try {
        await expect(stub.unlink(user)).resolves.toBeUndefined();
      } finally {
        watcherSpy.mockRestore();
      }

      expect(await Page.findById(stub._id)).toBeNull();
    });

    // `completelyDeletePage(target, ...)`'s OWN Activity/delete-event
    // cleanup (Page.ts's `completelyDeletePage`, run once for the page it
    // was called with) is distinct from the redirect-origin recursion's
    // per-stub removals (`removeRedirectOriginPageByPath` -> `removePageById`
    // -> `deletePageWithMode`), which do not run their own Activity/delete
    // event — only the relation cleanup (this spec's Watcher/Backlink steps)
    // is best-effort per stub. This test asserts a stub-level Watcher
    // rejection neither halts the recursion (every stub's Page row is still
    // gone) nor disturbs the outer call's own Activity/delete-event
    // completion for `target`.
    test("redirect-origin recursion deletes every stub and does not halt when a stub's Watcher relation cleanup rejects, and the outer call's Activity removal and delete event still complete once for the target page", async () => {
      const Watcher = crowi.model('Watcher');
      const Activity = crowi.model('Activity');

      const target = await Page.createPage('/deletion-record/redirect-target-watcher-reject', 'target', user, { creation: creationFor(user) });
      const first = await Page.createPage('/deletion-record/redirect-first-watcher-reject', 'first', user, { creation: creationFor(user) });
      const second = await Page.createPage('/deletion-record/redirect-second-watcher-reject', 'second', user, { creation: creationFor(user) });
      await Page.updatePageProperty(first, { redirectTo: second.path });
      await Page.updatePageProperty(second, { redirectTo: target.path });

      // Call order inside completelyDeletePage(target, ...): target's own
      // removePageById runs FIRST (before the redirect-origin recursion even
      // starts), then the recursion visits `second` then `first`. Letting
      // the first call through unmocked and rejecting only the second call
      // puts the injected failure on `second` — a stub found by the
      // recursion, not on `target` itself.
      const originalRemoveByPageId = Watcher.removeByPageId.bind(Watcher);
      const watcherSpy = jest
        .spyOn(Watcher, 'removeByPageId')
        .mockImplementationOnce((pageId: unknown) => originalRemoveByPageId(pageId))
        .mockRejectedValueOnce(new Error('MARKER_WATCHER_CLEANUP_FAILURE'));
      const activitySpy = jest.spyOn(Activity, 'removeByPage');
      const pageEvent = crowi.event('Page');
      const deleteListener = jest.fn();
      pageEvent.on('delete', deleteListener);

      let activityCalls: unknown[][];
      let watcherCallOrder: string[];
      try {
        await expect(Page.completelyDeletePage(target, user, { deletion: { mode: 'internal_cleanup', actor: null } })).resolves.toBeDefined();
        // Snapshot the call log BEFORE mockRestore() — mockRestore() also
        // resets .mock.calls, so any assertion made after it would silently
        // observe zero calls regardless of what actually happened.
        activityCalls = [...activitySpy.mock.calls];
        watcherCallOrder = watcherSpy.mock.calls.map(([pageId]) => String(pageId));
        expect(deleteListener).toHaveBeenCalledTimes(1);
        expect(deleteListener).toHaveBeenCalledWith(expect.objectContaining({ _id: target._id }), user);
      } finally {
        watcherSpy.mockRestore();
        activitySpy.mockRestore();
        pageEvent.off('delete', deleteListener);
      }

      const stubIds = [target._id, first._id, second._id];
      expect(await Page.find({ _id: { $in: stubIds } })).toHaveLength(0);
      // Pins the injected rejection onto `second` (a stub found by the
      // recursion), not `target` itself: target's own removePageById runs
      // first (unmocked, passes through), then the recursion visits
      // `second` (rejects) then `first` (unmocked again, passes through).
      expect(watcherCallOrder).toEqual([target._id.toString(), second._id.toString(), first._id.toString()]);
      // Only the outer completelyDeletePage(target) call runs
      // Activity.removeByPage / emits 'delete' — asserted once, for `target`.
      expect(activityCalls).toHaveLength(1);
      expect(activityCalls[0]).toEqual([target._id]);
    });
  });

  describe('History tracking (RFC-0021 Phase 1 + Phase 2a)', () => {
    let user;
    let Revision;

    beforeAll(() => {
      user = createdUsers[0];
      Revision = crowi.model('Revision');
    });

    // Builds a Page directly via `Page.create` (bypassing `pushRevision`/the
    // allocator), i.e. the shape of a Phase-1-era Page that has never been
    // saved through Phase 2a — used by the fixtures below that need to start
    // from `untracked`.
    async function createUntrackedPage(path: string) {
      return Page.create({
        path,
        creator: user._id,
        lastUpdateUser: user._id,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        redirectTo: null,
        grant: Page.GRANT_PUBLIC,
        status: 'published',
        grantedUsers: [user._id],
      });
    }

    /**
     * Phase 2a wires `allocateContentSequence` into `Page.pushRevision`
     * (called from both `Page.createPage` and `Page.updatePage`) AFTER the
     * pointer write commits (spec §D-1) — a SEPARATE write against the
     * database, not a mutation of the in-memory Page/Revision objects
     * `pushRevision` returns (`pageData`'s in-memory `historyTracking`/
     * `historySequence` are never touched by the allocator call). Every
     * assertion below therefore re-fetches from the database instead of
     * trusting the object `createPage`/`updatePage` resolved with.
     */
    describe('content-sequence allocation on write (AC-1, AC-3, AC-6, AC-20)', () => {
      test('AC-1: a newly created Page becomes ready with historySequence 1, and its initial Revision is sequence 1', async () => {
        const created = await Page.createPage('/history-tracking/new-page', 'v1', user, { creation: creationFor(user) });

        const reloadedPage = await Page.findById(created._id);
        expect(reloadedPage.historyTracking.state).toBe('ready');
        expect(reloadedPage.historySequence).toBe(1);
        expect(reloadedPage.pendingHistoryEntry).toBeUndefined();

        const revision = await Revision.findById(created.revision);
        expect(revision).not.toBeNull();
        expect(revision?.historySequence).toBe(1);
      });

      test('AC-3: a second HTTP save on an already-ready Page assigns the next sequence', async () => {
        const created = await Page.createPage('/history-tracking/ready-next-sequence', 'v1', user, { creation: creationFor(user) });

        const updated = await updatePageForTest(created, 'v2', user, {});

        const reloadedPage = await Page.findById(created._id);
        expect(reloadedPage.historyTracking.state).toBe('ready');
        expect(reloadedPage.historySequence).toBe(2);

        const newRevision = await Revision.findById(updated.revision);
        expect(newRevision?.historySequence).toBe(2);
      });

      test('AC-6: an existing untracked Page with pre-existing Revisions is promoted to ready by its next HTTP save, in one write, without touching the old Revisions', async () => {
        // 2 pre-existing Revisions on top of the untracked fixture —
        // simulating a Phase-1-era Page that predates Phase 2a and has
        // never been saved through it.
        const page = await createUntrackedPage('/history-tracking/promote-existing');
        const oldRevision1 = await Revision.create({ page: page._id, path: page.path, body: 'old-1', format: 'markdown', author: user._id });
        const oldRevision2 = await Revision.create({ page: page._id, path: page.path, body: 'old-2', format: 'markdown', author: user._id });
        await Page.updateOne({ _id: page._id }, { $set: { revision: oldRevision2._id } });
        const pageBeforeUpdate = await Page.findById(page._id);
        expect(pageBeforeUpdate.historyTracking?.state ?? 'untracked').toBe('untracked');

        const updated = await updatePageForTest(pageBeforeUpdate, 'new content', user, {});

        const reloadedPage = await Page.findById(page._id);
        expect(reloadedPage.historyTracking.state).toBe('ready');
        expect(reloadedPage.historySequence).toBe(1);

        const newRevision = await Revision.findById(updated.revision);
        expect(newRevision?.historySequence).toBe(1);

        // The pre-existing Revisions sit below the tracking boundary —
        // never touched, never sequenced (spec §D-9).
        const reloadedOld1 = await Revision.findById(oldRevision1._id);
        const reloadedOld2 = await Revision.findById(oldRevision2._id);
        expect(reloadedOld1?.historySequence).toBeUndefined();
        expect(reloadedOld2?.historySequence).toBeUndefined();
      });

      test('AC-20: a Page that is never written to stays untracked', async () => {
        const page = await createUntrackedPage('/history-tracking/never-written');

        const reloaded = await Page.findById(page._id);
        expect(reloaded.historyTracking?.state ?? 'untracked').toBe('untracked');
        expect(reloaded.historySequence ?? 0).toBe(0);
      });
    });

    describe('historyTracking defaults (Phase 1 baseline)', () => {
      test('a Page created via the OTHER Page.create call site (the draft-creation shape used by hono/handlers/draft.ts) starts untracked before its first save', async () => {
        const created = await Page.create({
          path: '/history-tracking/new-draft',
          creator: user._id,
          lastUpdateUser: user._id,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          redirectTo: null,
          grant: Page.GRANT_PUBLIC,
          status: 'draft',
          grantedUsers: [user._id],
        });

        const raw = await Page.collection.findOne({ _id: created._id });
        expect(raw.historyTracking).toBeUndefined();
        expect(raw.historySequence).toBeUndefined();
        expect(created.historyTracking).toBeUndefined();
      });

      test('a Page is created without the two history fields; readers treat the absence as untracked / counter 0', async () => {
        const created = await createUntrackedPage('/history-tracking/legacy');

        const raw = await Page.collection.findOne({ _id: created._id });
        expect(raw.historyTracking).toBeUndefined();
        expect(raw.historySequence).toBeUndefined();
        const reloaded = await Page.findById(created._id);
        expect(reloaded.historyTracking?.state ?? 'untracked').toBe('untracked');
        expect(reloaded.historySequence ?? 0).toBe(0);
      });

      test('AC-7: createPage promotes a freshly created Page to ready / 1 with its first Revision at sequence 1', async () => {
        const created = await Page.createPage('/history-tracking/ac7-create-page', 'v1', user, { creation: creationFor(user) });

        const raw = await Page.collection.findOne({ _id: created._id });
        expect(raw.historyTracking.state).toBe('ready');
        expect(raw.historySequence).toBe(1);
        expect((await Revision.findById(created.revision))?.historySequence).toBe(1);
      });
    });

    describe('schema defaults removed: a stale hydrated document cannot demote a promoted Page', () => {
      /** A legacy raw Page (no history fields) with one unsequenced Revision as its pointer. */
      async function insertLegacyPage(path: string, extra: Record<string, unknown> = {}) {
        const { insertedId } = await Page.collection.insertOne({
          path,
          creator: user._id,
          lastUpdateUser: user._id,
          createdAt: new Date(),
          updatedAt: new Date(),
          redirectTo: null,
          grant: Page.GRANT_PUBLIC,
          status: 'published',
          grantedUsers: [user._id],
          ...extra,
        });
        const revision = await Revision.create({ page: insertedId, path, body: 'v0', format: 'markdown', author: user._id });
        await Page.updateOne({ _id: insertedId }, { $set: { revision: revision._id } });
        return { pageId: insertedId, revision };
      }

      test('AC-1: a later save() of a stale hydrated doc leaves the promoted state in place', async () => {
        const { pageId, revision } = await insertLegacyPage('/history-tracking/ac1-stale-save');
        const stale = await Page.findById(pageId);

        await allocateContentSequence(crowi, pageId, revision._id);
        stale.updatedAt = new Date(Date.now() + 1000);
        await stale.save();

        const raw = await Page.collection.findOne({ _id: pageId });
        expect(raw.historyTracking.state).toBe('ready');
        expect(raw.historySequence).toBe(1);
      });

      test('AC-2: pushRevision through a stale doc gives the new Revision sequence 2 and never a second sequence 1', async () => {
        const { pageId, revision } = await insertLegacyPage('/history-tracking/ac2-stale-push');
        const stale = await Page.findById(pageId);

        await allocateContentSequence(crowi, pageId, revision._id);
        const updated = await updatePageForTest(stale, 'stale writer body', user);

        expect(await Revision.countDocuments({ page: pageId, historySequence: 1 })).toBe(1);
        expect((await Revision.findById(updated.revision))?.historySequence).toBe(2);
        const raw = await Page.collection.findOne({ _id: pageId });
        expect(raw.historyTracking.state).toBe('ready');
        expect(raw.historySequence).toBe(2);
      });

      test('AC-4: a Page with an explicit null historySequence is promoted by updatePage', async () => {
        const { pageId } = await insertLegacyPage('/history-tracking/ac4-null-counter', { historySequence: null });
        const page = await Page.findById(pageId);

        const updated = await updatePageForTest(page, 'new body', user);

        const raw = await Page.collection.findOne({ _id: pageId });
        expect(raw.historyTracking.state).toBe('ready');
        expect(raw.historySequence).toBe(1);
        expect((await Revision.findById(updated.revision))?.historySequence).toBe(1);
      });

      test('AC-8: a historyTracking subdocument without state saves cleanly and stays without state', async () => {
        const startedAt = new Date(Date.now() - 60_000);
        const { pageId } = await insertLegacyPage('/history-tracking/ac8-partial', { historyTracking: { trackingStartedAt: startedAt } });
        const page = await Page.findById(pageId);

        page.updatedAt = new Date(Date.now() + 1000);
        await expect(page.save()).resolves.toBeDefined();

        const raw = await Page.collection.findOne({ _id: pageId });
        expect(raw.historyTracking.state).toBeUndefined();
        expect(raw.historyTracking.trackingStartedAt.getTime()).toBe(startedAt.getTime());
      });

      test('AC-10: updatePage on a demoted Page succeeds without a second sequence 1 and leaves it untracked', async () => {
        const { pageId } = await insertLegacyPage('/history-tracking/ac10-demoted');
        await Revision.create({ page: pageId, path: '/history-tracking/ac10-demoted', body: 'old', format: 'markdown', author: user._id, historySequence: 1 });
        const page = await Page.findById(pageId);

        const updated = await updatePageForTest(page, 'new body', user);

        expect(updated).toBeDefined();
        expect(await Revision.countDocuments({ page: pageId, historySequence: 1 })).toBe(1);
        const raw = await Page.collection.findOne({ _id: pageId });
        expect(raw.historyTracking).toBeUndefined();
        expect((await Revision.findById(updated.revision))?.historySequence ?? null).toBeNull();
      });
    });

    describe('pendingHistoryEntry — bounded single-slot outbox (AC-4)', () => {
      // `Page.createPage` now runs the Phase 2a allocator to completion
      // (claim -> materialize -> drain) before it resolves, so by the time
      // these fixtures return, `pendingHistoryEntry` is back to empty — the
      // same starting shape these tests always assumed.
      test('claiming an empty slot succeeds; a second claim attempt while occupied is rejected (not overwritten)', async () => {
        const created = await Page.createPage('/history-tracking/outbox', 'v1', user, { creation: creationFor(user) });
        const entryA = {
          entryId: new Types.ObjectId(),
          type: 'content_revision',
          revisionId: new Types.ObjectId(),
          sequence: 1,
          occurredAt: new Date(),
          operationId: 'op-a',
        };
        const entryB = {
          entryId: new Types.ObjectId(),
          type: 'content_revision',
          revisionId: new Types.ObjectId(),
          sequence: 2,
          occurredAt: new Date(),
          operationId: 'op-b',
        };

        const firstClaim = await Page.updateOne({ _id: created._id, pendingHistoryEntry: null }, { $set: { pendingHistoryEntry: entryA } });
        expect(firstClaim.modifiedCount).toBe(1);

        // The slot is now occupied — a second claim attempt using the SAME
        // "must be empty" guard matches nothing and never overwrites entryA.
        const secondClaim = await Page.updateOne({ _id: created._id, pendingHistoryEntry: null }, { $set: { pendingHistoryEntry: entryB } });
        expect(secondClaim.matchedCount).toBe(0);

        const reloaded = await Page.findById(created._id);
        expect(reloaded.pendingHistoryEntry?.operationId).toBe('op-a');
      });

      test('a freshly created Page has no pendingHistoryEntry at all (absent, not an empty array) — the empty-slot claim filter still matches it', async () => {
        const created = await Page.createPage('/history-tracking/outbox-absent', 'v1', user, { creation: creationFor(user) });
        expect(created.pendingHistoryEntry).toBeUndefined();

        const entry = {
          entryId: new Types.ObjectId(),
          type: 'migration_revision',
          revisionId: new Types.ObjectId(),
          sequence: 1,
          migrationOwner: 'test-owner',
        };
        const claim = await Page.updateOne({ _id: created._id, pendingHistoryEntry: null }, { $set: { pendingHistoryEntry: entry } });
        expect(claim.modifiedCount).toBe(1);
      });

      test('draining clears the slot by entryId; draining again against the same (now-stale) entryId is a no-op (never clears a newer entry) — AC-5b', async () => {
        const created = await Page.createPage('/history-tracking/outbox-drain', 'v1', user, { creation: creationFor(user) });
        const entry = {
          entryId: new Types.ObjectId(),
          type: 'content_revision',
          revisionId: new Types.ObjectId(),
          sequence: 1,
          occurredAt: new Date(),
          operationId: 'op-drain',
        };
        await Page.updateOne({ _id: created._id, pendingHistoryEntry: null }, { $set: { pendingHistoryEntry: entry } });

        // The drain identity filter matches on `entryId` ONLY (RFC §5.5,
        // revised) — never on the entry's other fields.
        const identityFilter = { _id: created._id, 'pendingHistoryEntry.entryId': entry.entryId };
        const drained = await Page.updateOne(identityFilter, { $unset: { pendingHistoryEntry: '' } });
        expect(drained.modifiedCount).toBe(1);

        const reloaded = await Page.findById(created._id);
        expect(reloaded.pendingHistoryEntry).toBeUndefined();

        // The slot is now empty — draining the SAME (now-stale) identity again matches nothing.
        const secondDrain = await Page.updateOne(identityFilter, { $unset: { pendingHistoryEntry: '' } });
        expect(secondDrain.modifiedCount).toBe(0);
      });
    });
  });

  describe('Page.pushRevision explicit update (RFC-0026 phase 1)', () => {
    let Revision;
    let PageHistoryEvent;
    let actor;

    beforeAll(() => {
      Revision = crowi.model('Revision');
      PageHistoryEvent = crowi.model('PageHistoryEvent');
      actor = createdUsers[0];
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    const rawCollection = () => mongoose.model('Page').collection;
    type Recorded = { filter: Record<string, unknown>; update: { $set?: Record<string, unknown> }; result?: { matchedCount: number; modifiedCount: number } };

    /** Record every `updateOne` the Page collection receives, with the driver's result. */
    function recordUpdates(): Recorded[] {
      const writes: Recorded[] = [];
      const collection = rawCollection();
      const original = collection.updateOne.bind(collection);
      jest.spyOn(collection, 'updateOne').mockImplementation((async (
        filter: Record<string, unknown>,
        update: { $set?: Record<string, unknown> },
        ...rest: unknown[]
      ) => {
        const entry: Recorded = { filter, update };
        writes.push(entry);
        const result = await (original as (...args: unknown[]) => Promise<{ matchedCount: number; modifiedCount: number }>)(filter, update, ...rest);
        entry.result = result;
        return result;
      }) as never);
      return writes;
    }

    const pointerWrites = (writes: Recorded[]) => writes.filter((write) => write.update.$set && 'revision' in write.update.$set);

    /** A Page row exactly as a pre-RFC-0026 database holds it: only the fields that were ever written. */
    async function legacyRawPage(path: string, extra: Record<string, unknown> = {}) {
      const _id = new Types.ObjectId();
      await rawCollection().insertOne({ _id, path, creator: actor._id, grant: Page.GRANT_PUBLIC, status: 'published', redirectTo: null, ...extra });
      return _id;
    }

    const prepare = (page, body: string, options: Record<string, unknown> = {}) =>
      Revision.prepareRevision(page, body, actor, { format: 'markdown', ...options });
    const idOf = (revision) => String(revision?._id ?? revision);

    /** Run `change` against the row immediately before the pointer write reaches the driver, then let the write go. */
    function changeRowBeforePointerWrite(change: () => Promise<unknown>) {
      const collection = rawCollection();
      const original = collection.updateOne.bind(collection);
      let fired = false;
      return jest.spyOn(collection, 'updateOne').mockImplementation((async (
        filter: Record<string, unknown>,
        update: { $set?: Record<string, unknown> },
        ...rest: unknown[]
      ) => {
        if (!fired && update.$set && 'revision' in update.$set) {
          fired = true;
          await change();
        }
        return (original as (...args: unknown[]) => unknown)(filter, update, ...rest);
      }) as never);
    }

    test('pins the base and the final evidence in the pushRevision filter and reports a row that moved before the write as a conflict', async () => {
      const created = await Page.createPage('/pushrev/filter-only', 'v1', actor, { creation: creationFor(actor) });
      const writes = recordUpdates();
      const doc = await Page.findById(created._id);
      await pushRevisionForTest(doc, await prepare(doc, 'v2'), actor);
      expect(Object.keys(pointerWrites(writes)[0].filter).sort()).toEqual(
        [
          '_id',
          'accessGeneration',
          'accessPolicyTransition',
          'collabLifecycleVersion',
          'creator',
          'currentRevision',
          'effectiveAccessPolicyId',
          'grant',
          'grantedUsers',
          'historyTransition',
          'path',
          'redirectTo',
          'revision',
          'status',
        ].sort(),
      );
      jest.restoreAllMocks();

      // The Page row disappears after the final re-check: the update matches nothing and the attempt is a conflict.
      const stale = await Page.findById(created._id);
      const orphan = await prepare(stale, 'v3');
      changeRowBeforePointerWrite(() => rawCollection().deleteOne({ _id: created._id }));
      const failure = await pushRevisionForTest(stale, orphan, actor).catch((err: unknown) => err);
      expect(failure).toMatchObject({ name: 'PageWriteForTestError', kind: 'write-conflict' });
      // With revision staging off the candidate was saved first, and the refused write takes it back.
      expect(await Revision.countDocuments({ _id: orphan._id })).toBe(0);
    });

    test('accepts matched count one with modified count zero without introducing a conflict status', async () => {
      const created = await Page.createPage('/pushrev/no-op-match', 'v1', actor, { creation: creationFor(actor) });
      const doc = await Page.findById(created._id);
      const revision = await prepare(doc, 'v2');
      await pushRevisionForTest(doc, revision, actor);

      // The same pointer again: the row matches and nothing needs to change.
      const writes = recordUpdates();
      const again = await pushRevisionForTest(doc, revision, actor, { preserveTimestamps: true });
      expect(idOf(again.revision)).toBe(idOf(revision));
      const write = pointerWrites(writes)[0];
      expect(write.result).toMatchObject({ matchedCount: 1, modifiedCount: 0 });
      expect(idOf((await Page.findById(created._id)).revision)).toBe(idOf(revision));
    });

    test('keeps the conflict outcome and its error free of ids filters raw commands and causes', async () => {
      const created = await Page.createPage('/pushrev/secret-path-name', 'v1', actor, { creation: creationFor(actor) });
      const stale = await Page.findById(created._id);
      const revision = await prepare(stale, 'v2');

      let thrown: unknown;
      changeRowBeforePointerWrite(() => rawCollection().deleteOne({ _id: created._id }));
      const outcome = await withPageWriteAuthorization(crowi, { pageId: created._id, actorId: actor._id, level: 'edit' }, (attempt) =>
        Page.pushRevision(attempt.contextFor('markdown'), revision).catch((err: unknown) => {
          thrown = err;
          throw err;
        }),
      );
      expect(outcome).toEqual({ kind: 'write-conflict' });
      const failure = thrown as ProtectedPageWriteConflictError & { cause?: unknown };
      expect(failure).toBeInstanceOf(ProtectedPageWriteConflictError);
      expect(failure.cause).toBeUndefined();
      const rendered = `${failure.message} ${failure.name} ${JSON.stringify(failure)} ${String(failure)} ${JSON.stringify(Object.entries(failure))} ${JSON.stringify(outcome)}`;
      for (const secret of [String(created._id), String(actor._id), String(revision._id), 'secret-path-name', '_id', 'filter', '$set', 'revision']) {
        expect({ secret, leaked: rendered.includes(secret) }).toEqual({ secret, leaked: false });
      }
      expect(await Revision.countDocuments({ _id: revision._id })).toBe(0);
    });

    test('saves a refused Revision again when the same document is sent once more, and never takes back one the page already has', async () => {
      const created = await Page.createPage('/pushrev/resend', 'v1', actor, { creation: creationFor(actor) });
      const doc = await Page.findById(created._id);
      const revision = await prepare(doc, 'v2');
      const refuse = async () => {
        jest.spyOn(Page, 'updateOne').mockImplementationOnce((() => ({ exec: async () => ({ matchedCount: 0 }) })) as never);
        await expect(pushRevisionForTest(doc, revision, actor)).rejects.toMatchObject({ kind: 'write-conflict' });
      };

      await refuse();
      expect(await Revision.countDocuments({ _id: revision._id })).toBe(0);
      await pushRevisionForTest(doc, revision, actor);
      expect(idOf((await Page.findById(created._id)).revision)).toBe(idOf(revision));

      await refuse();
      expect(await Revision.countDocuments({ _id: revision._id })).toBe(1);
    });

    test('judges a driver failure of the pointer update from a primary readback, reports the unmoved pointer as a conflict and keeps the durable Revision', async () => {
      const created = await Page.createPage('/pushrev/driver-failure', 'v1', actor, { creation: creationFor(actor) });
      const doc = await Page.findById(created._id);
      const revision = await prepare(doc, 'v2');
      const injected = newDriverFailure();
      const failing = failNativeCalls('pages', 'updateOne', injected);
      const failure = await pushRevisionForTest(doc, revision, actor).catch((err: unknown) => err);
      failing.restore();

      // The write lost its answer, so it is judged from the primary: the pointer did not move, which is a conflict.
      expect(failure).toMatchObject({ name: 'PageWriteForTestError', kind: 'write-conflict' });
      expect(String(failure)).not.toContain(injected.message);
      // The Revision made durable first is kept and the Page still points at the revision it had.
      expect(await Revision.countDocuments({ _id: revision._id })).toBe(1);
      expect(idOf((await Page.findById(created._id)).revision)).not.toBe(idOf(revision));
    });

    test('keeps grant status commentCount extended and currentRevision absent after a content update on a raw legacy row', async () => {
      const id = await legacyRawPage('/pushrev/legacy-row');
      const doc = await Page.findById(id);
      // The hydrated document has the defaults; the row does not.
      expect(doc.commentCount).toBe(0);
      await pushRevisionForTest(doc, await prepare(doc, 'v1'), actor, { preserveTimestamps: true });

      const row = await rawCollection().findOne({ _id: id });
      expect(row).toMatchObject({ grant: Page.GRANT_PUBLIC, status: 'published' });
      for (const absent of ['commentCount', 'extended', 'currentRevision']) expect(row).not.toHaveProperty(absent);
      expect(row).toHaveProperty('revision');
      expect(row).toHaveProperty('contentType', 'markdown');
    });

    test('refuses the second of two same-base writers: the one whose base moved under it is a conflict', async () => {
      const created = await Page.createPage('/pushrev/two-writers', 'v1', actor, { creation: creationFor(actor) });
      const first = await Page.findById(created._id);
      const revisionA = await prepare(first, 'writer A');
      const revisionB = await prepare(first, 'writer B');

      // A begins from R0; B begins from the same R0 and commits first; A's write is pinned to R0 and matches nothing.
      const outcome = await withPageWriteAuthorization(crowi, { pageId: created._id, actorId: actor._id, level: 'edit' }, async (attempt) => {
        await pushRevisionForTest(created._id, revisionB, actor);
        return Page.pushRevision(attempt.contextFor('markdown'), revisionA);
      });
      expect(outcome).toEqual({ kind: 'write-conflict' });
      expect(idOf((await Page.findById(created._id)).revision)).toBe(idOf(revisionB));
    });

    test('advances only the revision pointer while always co-writing contentType for direct pushRevision and advances both pointers for updatePage', async () => {
      const created = await Page.createPage('/pushrev/pointers', 'v1', actor, { creation: creationFor(actor) });
      const afterCreate = await rawCollection().findOne({ _id: created._id });
      // The direct push moves `revision` and states the kind alongside; `currentRevision` is not part of it.
      expect(afterCreate).toHaveProperty('revision');
      expect(afterCreate).toHaveProperty('contentType', 'markdown');
      expect(afterCreate.currentRevision ?? null).toBeNull();

      const doc = await Page.findById(created._id);
      const revision = await prepare(doc, 'direct');
      await pushRevisionForTest(doc, revision, actor);
      const afterDirect = await rawCollection().findOne({ _id: created._id });
      expect(String(afterDirect.revision)).toBe(idOf(revision));
      expect(afterDirect.currentRevision ?? null).toBeNull();
      expect(afterDirect.contentType).toBe('markdown');

      // updatePage is the lifecycle owner: both pointers, the Yjs reset and the next epoch.
      const epochBefore = afterDirect.collabLifecycleVersion ?? 0;
      const updated = await updatePageForTest(await Page.findById(created._id), 'via update', actor, {});
      const afterUpdate = await rawCollection().findOne({ _id: created._id });
      expect(String(afterUpdate.revision)).toBe(idOf(updated.revision));
      expect(String(afterUpdate.currentRevision)).toBe(idOf(updated.revision));
      expect(afterUpdate.yjsState).toBeNull();
      expect(afterUpdate.yjsCheckpointAt).toBeNull();
      expect(afterUpdate.collabLifecycleVersion).toBe(epochBefore + 1);
      expect(afterUpdate.contentType).toBe('markdown');
    });

    test('keeps artifact contentType in the database and response and search hints after a pointerless direct push', async () => {
      const id = await legacyRawPage('/pushrev/artifact-pointerless');
      const doc = await Page.findById(id);
      expect(doc.revision).toBeUndefined();
      const revision = await prepare(doc, '<html><body>hi</body></html>', {
        contentType: 'artifact',
        artifactPreWrite: { ok: true, body: '<html><body>hi</body></html>' },
      });

      const returned = await pushRevisionForTest(doc, revision, actor);
      // The database, the returned document (the response) and a reloaded, populated one (what the search index reads) agree.
      expect((await rawCollection().findOne({ _id: id })).contentType).toBe('artifact');
      expect(returned.contentType).toBe('artifact');
      const reloaded = await Page.findById(id).populate('revision');
      expect(reloaded.contentType).toBe('artifact');
      expect(reloaded.revision.contentType).toBe('artifact');
    });

    test('supports same contentType and omits timestamp fields for preserveTimestamps', async () => {
      const created = await Page.createPage('/pushrev/preserve', 'v1', actor, { creation: creationFor(actor) });
      const beforeRow = await rawCollection().findOne({ _id: created._id });

      // Same kind: accepted. `preserveTimestamps` leaves both timestamp fields out of the write entirely.
      const writes = recordUpdates();
      const doc = await Page.findById(created._id);
      await pushRevisionForTest(doc, await prepare(doc, 'v2', { contentType: 'markdown' }), actor, { preserveTimestamps: true });
      const preserved = pointerWrites(writes)[0].update.$set as Record<string, unknown>;
      expect(Object.keys(preserved).sort()).toEqual(['contentType', 'revision']);
      const afterRow = await rawCollection().findOne({ _id: created._id });
      expect(afterRow.updatedAt).toEqual(beforeRow.updatedAt);
      expect(afterRow.lastUpdateUser).toEqual(beforeRow.lastUpdateUser);

      // Without it, both are written together with the pointer.
      writes.length = 0;
      const again = await Page.findById(created._id);
      await pushRevisionForTest(again, await prepare(again, 'v3'), actor);
      expect(Object.keys(pointerWrites(writes)[0].update.$set as Record<string, unknown>).sort()).toEqual([
        'contentType',
        'lastUpdateUser',
        'revision',
        'updatedAt',
      ]);
    });

    test('refuses a write whose base moved after the attempt began: every pinned field that moved leaves the row as the other writer set it', async () => {
      for (const [label, change] of [
        ['path', { path: '/pushrev/conflicts-moved' }],
        ['epoch', { collabLifecycleVersion: 5 }],
        ['grant', { grant: Page.GRANT_RESTRICTED }],
        ['generation', { accessGeneration: 9 }],
      ] as const) {
        const created = await Page.createPage(`/pushrev/conflicts-${label}`, 'v1', actor, { creation: creationFor(actor) });
        const revision = await prepare(await Page.findById(created._id), 'v2');
        changeRowBeforePointerWrite(() => rawCollection().updateOne({ _id: created._id }, { $set: change }));
        const failure = await pushRevisionForTest(created._id, revision, actor).catch((err: unknown) => err);
        jest.restoreAllMocks();
        expect({ label, failure }).toMatchObject({ label, failure: { kind: 'write-conflict' } });
        const row = await rawCollection().findOne({ _id: created._id });
        expect({ label, row }).toMatchObject({ label, row: change });
        expect(String(row.revision)).toBe(idOf(created.revision));
      }
    });

    test('carries distinct direct pushRevision and updatePage command profiles to one explicit update site', async () => {
      const created = await Page.createPage('/pushrev/profiles', 'v1', actor, { creation: creationFor(actor) });
      const writes = recordUpdates();
      const doc = await Page.findById(created._id);
      await pushRevisionForTest(doc, await prepare(doc, 'direct'), actor);
      await updatePageForTest(await Page.findById(created._id), 'update', actor, {});

      const [direct, update] = pointerWrites(writes);
      expect(Object.keys(direct.update.$set as object).sort()).toEqual(
        [...PAGE_CONTENT_COMMAND_PROFILES['push-revision'].always, ...PAGE_CONTENT_COMMAND_PROFILES['push-revision'].timestamped].sort(),
      );
      expect(Object.keys(update.update.$set as object).sort()).toEqual(
        [...PAGE_CONTENT_COMMAND_PROFILES['update-page'].always, ...PAGE_CONTENT_COMMAND_PROFILES['update-page'].timestamped].sort(),
      );
      expect(Object.keys(direct.update.$set as object)).not.toContain('currentRevision');
      // Both are the same update site in the registry, with their own command entries.
      const commands = PAGE_WRITE_COMMANDS.filter((command) => command.id === 'push-revision' || command.id === 'update-page');
      expect(commands.map((command) => command.id).sort()).toEqual(['push-revision', 'update-page']);
      expect(new Set(commands.flatMap((command) => command.sites))).toEqual(new Set(['packages/api/src/models/page.ts#pushRevision:updateOne']));
    });

    test('preserves the external update stale collab fence by atomically resetting Yjs fields and advancing exactly one epoch', async () => {
      const created = await Page.createPage('/pushrev/collab-fence', 'v1', actor, { creation: creationFor(actor) });
      await rawCollection().updateOne({ _id: created._id }, { $set: { collabLifecycleVersion: 3, yjsState: Buffer.from('doc'), yjsCheckpointAt: new Date() } });
      const staleEpoch = 3;

      const writes = recordUpdates();
      await updatePageForTest(await Page.findById(created._id), 'external edit', actor, {});
      const write = pointerWrites(writes)[0];
      // One write carries the pointer, the Yjs reset and the next epoch, as a literal $set.
      expect(Object.keys(write.update)).toEqual(['$set']);
      expect(write.update.$set).toMatchObject({ yjsState: null, yjsCheckpointAt: null, collabLifecycleVersion: staleEpoch + 1 });
      const row = await rawCollection().findOne({ _id: created._id });
      expect(row).toMatchObject({ yjsState: null, yjsCheckpointAt: null, collabLifecycleVersion: staleEpoch + 1 });
      // A collab writer still holding the old epoch is fenced out: its conditional write matches nothing.
      const stale = await rawCollection().updateOne({ _id: created._id, collabLifecycleVersion: staleEpoch }, { $set: { yjsState: Buffer.from('stale') } });
      expect(stale.matchedCount).toBe(0);
      expect((await rawCollection().findOne({ _id: created._id })).yjsState).toBeNull();
    });

    test('checks each command variant against its exact generated set keys', async () => {
      const variants: { command: 'push-revision' | 'update-page'; preserve: boolean }[] = [
        { command: 'push-revision', preserve: false },
        { command: 'push-revision', preserve: true },
        { command: 'update-page', preserve: false },
        { command: 'update-page', preserve: true },
      ];
      for (const { command, preserve } of variants) {
        const created = await Page.createPage(`/pushrev/variant-${command}-${preserve}`, 'v1', actor, { creation: creationFor(actor) });
        const writes = recordUpdates();
        const doc = await Page.findById(created._id);
        if (command === 'push-revision') await pushRevisionForTest(doc, await prepare(doc, 'next'), actor, { preserveTimestamps: preserve });
        else await updatePageForTest(doc, 'next', actor, { preserveTimestamps: preserve });
        const keys = Object.keys(pointerWrites(writes)[0].update.$set as object).sort();
        const profile = PAGE_CONTENT_COMMAND_PROFILES[command];
        expect({ command, preserve, keys }).toEqual({ command, preserve, keys: [...profile.always, ...(preserve ? [] : profile.timestamped)].sort() });
        jest.restoreAllMocks();
      }
    });

    test('keeps noncommand defaults absent after a legacy raw-row content update', async () => {
      for (const command of ['push-revision', 'update-page'] as const) {
        const id = await legacyRawPage(`/pushrev/absent-defaults-${command}`);
        const doc = await Page.findById(id);
        if (command === 'push-revision') await pushRevisionForTest(doc, await prepare(doc, 'body'), actor);
        else await updatePageForTest(doc, 'body', actor, {});
        const row = await rawCollection().findOne({ _id: id });
        for (const absent of [
          'commentCount',
          'extended',
          'accessGeneration',
          'effectiveAccessPolicyId',
          'authorizationPath',
          'accessPolicyTransition',
          'historyTransition',
        ]) {
          expect({ command, absent, present: absent in row }).toEqual({ command, absent, present: false });
        }
        expect(command === 'update-page' ? 'currentRevision' in row : !('currentRevision' in row)).toBe(true);
      }
    });

    test('returns the committed snapshot, calls the allocator once after match and sends the same snapshot to events', async () => {
      const created = await Page.createPage('/pushrev/same-document', 'v1', actor, { creation: creationFor(actor) });
      const doc = await Page.findById(created._id);
      const allocator = jest.spyOn(contentSequence, 'allocateContentSequence');
      const writes = recordUpdates();
      const seen: { page: unknown; revisionId: string }[] = [];
      const listener = (page) => seen.push({ page, revisionId: idOf(page.revision) });
      crowi.event('Page').on('update', listener);

      try {
        const returned = await updatePageForTest(doc, 'latest body', actor, {});
        expect(allocator).toHaveBeenCalledTimes(1);
        // After the Page row matched, not before.
        const updateSpy = jest.spyOn(rawCollection(), 'updateOne');
        const pointerCall = updateSpy.mock.invocationCallOrder[writes.indexOf(pointerWrites(writes)[0])];
        expect(allocator.mock.invocationCallOrder[0]).toBeGreaterThan(pointerCall);
        expect(pointerWrites(writes)).toHaveLength(1);
        expect(pointerWrites(writes)[0].result?.matchedCount).toBe(1);
        // The event receives the same committed snapshot the caller gets, already carrying the newest revision.
        expect(seen).toHaveLength(1);
        expect(seen[0].page).toBe(returned);
        expect(seen[0].revisionId).toBe(String((await rawCollection().findOne({ _id: created._id })).revision));
        expect(idOf(returned.revision)).toBe(seen[0].revisionId);
      } finally {
        crowi.event('Page').off('update', listener);
      }
    });

    test('does not replay command set modify state pointer or lifecycle paths when the same document is saved after pushRevision and preserves a concurrent database change', async () => {
      const created = await Page.createPage('/pushrev/no-replay', 'v1', actor, { creation: creationFor(actor) });
      const doc = await updatePageForTest(await Page.findById(created._id), 'v2', actor, {});
      // After the command committed, another writer moves the same paths.
      const other = new Types.ObjectId();
      await rawCollection().updateOne(
        { _id: created._id },
        { $set: { revision: other, currentRevision: other, collabLifecycleVersion: 99, yjsState: Buffer.from('later'), lastUpdateUser: new Types.ObjectId() } },
      );
      const concurrentUser = (await rawCollection().findOne({ _id: created._id })).lastUpdateUser;

      // The same instance is saved with an unrelated change: the command's paths are not written again.
      doc.commentCount = 7;
      await doc.save();
      const row = await rawCollection().findOne({ _id: created._id });
      expect(row.commentCount).toBe(7);
      expect(String(row.revision)).toBe(String(other));
      expect(String(row.currentRevision)).toBe(String(other));
      expect(row.collabLifecycleVersion).toBe(99);
      expect(row.yjsState).not.toBeNull();
      expect(String(row.lastUpdateUser)).toBe(String(concurrentUser));
    });

    test('keeps raw absent legacy defaults out of the explicit update while documenting their later save flush', async () => {
      const id = await legacyRawPage('/pushrev/legacy-flush');
      const doc = await Page.findById(id);
      await pushRevisionForTest(doc, await prepare(doc, 'body'), actor, { preserveTimestamps: true });
      const afterUpdate = await rawCollection().findOne({ _id: id });
      // The explicit update wrote only its own paths.
      expect(afterUpdate).not.toHaveProperty('commentCount');
      expect(afterUpdate).not.toHaveProperty('extended');

      // A later save() of the same instance flushes the defaults it carries, as it does today; the no-replay guarantee is not extended to them.
      doc.markModified('path');
      await doc.save();
      const afterSave = await rawCollection().findOne({ _id: id });
      const flushed = ['commentCount', 'extended'].filter((field) => field in afterSave);
      expect(flushed.length).toBeGreaterThan(0);
    });

    test('keeps a successful save successful when sequence allocation returns a contended or failed closed outcome', async () => {
      for (const reason of ['contended', 'not-eligible'] as const) {
        const created = await Page.createPage(`/pushrev/allocator-${reason}`, 'v1', actor, { creation: creationFor(actor) });
        const allocator = jest.spyOn(contentSequence, 'allocateContentSequence').mockResolvedValue({ allocated: false, reason });
        const seen: unknown[] = [];
        const listener = (page) => seen.push(page);
        crowi.event('Page').on('update', listener);
        try {
          const doc = await Page.findById(created._id);
          const returned = await updatePageForTest(doc, `body ${reason}`, actor, {});
          expect(allocator).toHaveBeenCalledTimes(1);
          // The pointer is durable and the events still fire with the latest revision.
          expect(String((await rawCollection().findOne({ _id: created._id })).revision)).toBe(idOf(returned.revision));
          expect(seen).toHaveLength(1);
          expect(seen[0]).toBe(returned);
        } finally {
          crowi.event('Page').off('update', listener);
          allocator.mockRestore();
        }
      }
    });

    test('keeps pendingHistoryEntry out of the explicit pointer set and lets the separate allocator write it with its owner predicate', async () => {
      const id = await legacyRawPage('/pushrev/outbox-owner');
      const doc = await Page.findById(id);
      const writes = recordUpdates();
      const claims: { filter: Record<string, unknown>; update: { $set?: Record<string, unknown> } }[] = [];
      const collection = rawCollection();
      const originalClaim = collection.findOneAndUpdate.bind(collection);
      jest.spyOn(collection, 'findOneAndUpdate').mockImplementation(((
        filter: Record<string, unknown>,
        update: { $set?: Record<string, unknown> },
        ...rest: unknown[]
      ) => {
        claims.push({ filter, update });
        return (originalClaim as (...args: unknown[]) => unknown)(filter, update, ...rest);
      }) as never);

      await pushRevisionForTest(doc, await prepare(doc, 'body'), actor);
      // The pointer write never names the outbox...
      expect(Object.keys(pointerWrites(writes)[0].update.$set as object)).not.toContain('pendingHistoryEntry');
      // ...the allocator claims it in a separate write whose filter requires the slot to be empty.
      const claim = claims.find((entry) => entry.update.$set && 'pendingHistoryEntry' in entry.update.$set);
      expect(claim).toBeDefined();
      expect(claim?.filter).toMatchObject({ _id: id, pendingHistoryEntry: null });
      expect((claim?.update.$set as Record<string, Record<string, unknown>>).pendingHistoryEntry).toMatchObject({ type: 'content_revision' });
    });

    test('allows a content save while a well formed content revision pending entry occupies the outbox', async () => {
      const created = await Page.createPage('/pushrev/outbox-content-entry', 'v1', actor, { creation: creationFor(actor) });
      const entry = {
        entryId: new Types.ObjectId(),
        type: 'content_revision',
        revisionId: new Types.ObjectId(),
        sequence: 9,
        occurredAt: new Date(),
        operationId: 'op-occupant',
      };
      await rawCollection().updateOne({ _id: created._id }, { $set: { pendingHistoryEntry: entry } });

      const doc = await Page.findById(created._id);
      const revision = await prepare(doc, 'v2');
      await pushRevisionForTest(doc, revision, actor);
      // The Revision and the pointer are saved; the occupant is not this write's to touch.
      expect(await Revision.countDocuments({ _id: revision._id })).toBe(1);
      expect(String((await rawCollection().findOne({ _id: created._id })).revision)).toBe(idOf(revision));
      expect(String((await rawCollection().findOne({ _id: created._id })).pendingHistoryEntry.revisionId)).toBe(String(entry.revisionId));
    });

    const stagePageEvent = async (pageId: Types.ObjectId, path: string, over: Record<string, unknown> = {}, page: Types.ObjectId = pageId) => {
      const event = {
        _id: new Types.ObjectId(),
        page,
        sequence: 1,
        kind: 'page_created',
        actor: actor._id,
        occurredAt: new Date(),
        operationId: `op-${new Types.ObjectId().toHexString()}`,
        source: 'web',
        payload: { path, grant: Page.GRANT_PUBLIC, status: 'published' },
        ...over,
      };
      await rawCollection().updateOne({ _id: pageId }, { $set: { pendingHistoryEntry: { entryId: new Types.ObjectId(), type: 'page_event', event } } });
      return event;
    };

    /** The save is refused before anything is written: no Revision, no pointer move, no allocator call, no event. */
    async function expectRefusedBeforeAnyWrite(pageId: Types.ObjectId) {
      const allocator = jest.spyOn(contentSequence, 'allocateContentSequence');
      const emitted: unknown[] = [];
      const listener = (page) => emitted.push(page);
      crowi.event('Page').on('update', listener);
      try {
        const before = await rawCollection().findOne({ _id: pageId });
        const revisions = await Revision.countDocuments({ page: pageId });
        const doc = await Page.findById(pageId);
        const revision = await prepare(doc, 'refused');
        await expect(pushRevisionForTest(doc, revision, actor)).rejects.toThrow(PageHistoryOutboxMalformedError);
        expect(await Revision.countDocuments({ _id: revision._id })).toBe(0);
        expect(await Revision.countDocuments({ page: pageId })).toBe(revisions);
        expect(String((await rawCollection().findOne({ _id: pageId })).revision)).toBe(String(before.revision));
        expect(allocator).not.toHaveBeenCalled();
        expect(emitted).toEqual([]);
      } finally {
        crowi.event('Page').off('update', listener);
      }
    }

    test('rejects a well formed entry whose event id is durable under another Page before revision save and writes neither the revision nor the Page pointer', async () => {
      const owner = await Page.createPage('/pushrev/event-durable-elsewhere', 'v1', actor, { creation: creationFor(actor) });
      const other = await Page.createPage('/pushrev/event-durable-elsewhere-other', 'v1', actor, { creation: creationFor(actor) });
      const event = await stagePageEvent(owner._id, owner.path);
      // The same event id is already durable, but under a different Page.
      await PageHistoryEvent.create({ ...event, page: other._id, operationId: 'op-elsewhere' });

      await expectRefusedBeforeAnyWrite(owner._id);
      // And the other Page's event was not touched.
      expect(String((await PageHistoryEvent.findById(event._id).lean()).page)).toBe(String(other._id));
    });

    test('rejects an unmaterialized page event with a malformed payload before revision save and writes neither the revision nor the page pointer', async () => {
      const created = await Page.createPage('/pushrev/event-bad-payload', 'v1', actor, { creation: creationFor(actor) });
      // Not materialized anywhere, and the payload is one no `page_created` event could carry.
      await stagePageEvent(created._id, created.path, { payload: { unexpected: 'shape', path: 42 } });

      await expectRefusedBeforeAnyWrite(created._id);
    });
  });
});

describe('Page authorization schema (RFC-0026 phase 1)', () => {
  const pages = () => mongoose.connection.collection('pages');
  const marker = () => ({ operationId: new Types.ObjectId(), kind: 'test', fence: 'f'.repeat(64), sourceDigestInputs: {} });

  afterEach(async () => {
    await pages().deleteMany({ path: /^\/authz-schema\// });
  });

  it('disables autoIndex and autoCreate keeps four absent RBAC fields absent and installs the operational partial marker index', async () => {
    const PageModel = crowi.model('Page');
    expect(PageModel.schema.options).toMatchObject({ autoIndex: false, autoCreate: false });

    // The four fields have no default: a new Page, a hydrated save and a raw row all leave them absent on disk.
    const created = await PageModel.create({ path: '/authz-schema/fresh', creator: new Types.ObjectId(), grant: 1 });
    const raw = await pages().findOne({ _id: created._id });
    for (const field of ['effectiveAccessPolicyId', 'accessGeneration', 'authorizationPath', 'accessPolicyTransition']) {
      expect({ field, present: Object.hasOwn(raw ?? {}, field) }).toEqual({ field, present: false });
      expect(created.get(field)).toBeUndefined();
    }
    const hydrated = await PageModel.findById(created._id);
    hydrated.commentCount = 3;
    await hydrated.save();
    expect(Object.hasOwn((await pages().findOne({ _id: created._id })) ?? {}, 'accessGeneration')).toBe(false);

    // The marker scan index is partial and non-unique; the two ordinary compounds are plain.
    const indexes = await pages().listIndexes().toArray();
    const byKey = (key: object) => indexes.find((i) => JSON.stringify(i.key) === JSON.stringify(key));
    expect(byKey({ 'accessPolicyTransition.operationId': 1, _id: 1 })).toMatchObject({
      partialFilterExpression: { 'accessPolicyTransition.operationId': { $exists: true } },
    });
    expect(byKey({ 'accessPolicyTransition.operationId': 1, _id: 1 })?.unique).toBeFalsy();
    expect(byKey({ effectiveAccessPolicyId: 1, status: 1 })?.unique).toBeFalsy();
    expect(byKey({ authorizationPath: 1, status: 1 })?.unique).toBeFalsy();
  });

  it('builds every expected Page schema index on a fresh database and rejects a second create at the same path with E11000', async () => {
    const db = mongoose.connection.db;
    if (!db) throw new Error('no db');
    // A fresh catalog: drop everything the schema builds, then let the sanctioned ensure rebuild it.
    await db.dropCollection('pages');
    await ensurePageIndexes(crowi);

    const indexes = await pages().listIndexes().toArray();
    const keys = indexes.map((i) => JSON.stringify(i.key));
    for (const expected of [
      { path: 1 },
      { redirectTo: 1 },
      { status: 1 },
      { grant: 1 },
      { creator: 1 },
      { lastUpdateUser: 1 },
      { creator: 1, status: 1, createdAt: -1 },
      { effectiveAccessPolicyId: 1, status: 1 },
      { authorizationPath: 1, status: 1 },
      { 'accessPolicyTransition.operationId': 1, _id: 1 },
    ]) {
      expect(keys).toContain(JSON.stringify(expected));
    }
    expect(indexes.find((i) => JSON.stringify(i.key) === JSON.stringify({ path: 1 }))?.unique).toBe(true);

    const PageModel = crowi.model('Page');
    await PageModel.create({ path: '/authz-schema/dup', creator: new Types.ObjectId() });
    await expect(PageModel.create({ path: '/authz-schema/dup', creator: new Types.ObjectId() })).rejects.toMatchObject({ code: 11000 });
  });

  it('keeps six expected single indexes the descending creator status createdAt compound and all added index options after sanctioned fresh database bootstrap', async () => {
    const indexes = await pages().listIndexes().toArray();
    const single = (field: string) => indexes.find((i) => JSON.stringify(i.key) === JSON.stringify({ [field]: 1 }));
    for (const field of ['path', 'redirectTo', 'status', 'grant', 'creator', 'lastUpdateUser'])
      expect({ field, present: single(field) !== undefined }).toEqual({ field, present: true });
    expect(single('path')?.unique).toBe(true);
    expect(indexes.find((i) => JSON.stringify(i.key) === JSON.stringify({ creator: 1, status: 1, createdAt: -1 }))).toBeDefined();
    expect(indexes.find((i) => JSON.stringify(i.key) === JSON.stringify({ 'accessPolicyTransition.operationId': 1, _id: 1 }))?.partialFilterExpression).toEqual(
      {
        'accessPolicyTransition.operationId': { $exists: true },
      },
    );
    // An index outside the expected set is tolerated by the sanctioned check and left alone.
    await pages().createIndex({ liker: 1 }, { name: 'liker_1' });
    await ensurePageIndexes(crowi);
    expect((await pages().listIndexes().toArray()).some((i) => i.name === 'liker_1')).toBe(true);
    await pages().dropIndex('liker_1');
  });

  it('accepts the expected unique path index while a same-key index built with other options coexists, and rejects when only the wrong-option index exists', async () => {
    const db = mongoose.connection.db;
    if (!db) throw new Error('no db');
    await db.dropCollection('pages');
    // MongoDB lets a non-unique `{ path: 1 }` and the unique one live side by side; the legacy one is listed first.
    await pages().createIndex({ path: 1 }, { name: 'legacy_path_lookup' });
    try {
      await expect(ensurePageIndexes(crowi)).resolves.toBeUndefined();
      const indexes = await pages().listIndexes().toArray();
      expect(indexes.find((i) => i.name === 'legacy_path_lookup')).toBeDefined();
      expect(indexes.find((i) => i.name === 'path_1')?.unique).toBe(true);

      // With the expected index gone and only the wrong-option one left, verification still refuses it.
      await pages().dropIndex('path_1');
      jest.spyOn(mongoose.Model, 'createIndexes').mockResolvedValue(undefined as never);
      const error = await ensurePageIndexes(crowi).catch((e: unknown) => e);
      jest.restoreAllMocks();
      expect(error).toMatchObject({ code: 'index-option-mismatch', indexes: ['legacy_path_lookup'] });
    } finally {
      await pages()
        .dropIndex('legacy_path_lookup')
        .catch(() => undefined);
      await ensurePageIndexes(crowi);
    }
  });

  it('verifies partialFilterExpression and uses hinted IXSCAN for equality and compound cursor queries among unmarked Pages', async () => {
    const unmarked = Array.from({ length: 5 }, (_, i) => ({ _id: new Types.ObjectId(), path: `/authz-schema/unmarked-${i}`, status: 'published', grant: 1 }));
    const first = { ...marker() };
    const second = { ...marker() };
    const markedDocs = [
      { _id: new Types.ObjectId(), path: '/authz-schema/marked-0', status: 'published', grant: 1, accessPolicyTransition: first },
      { _id: new Types.ObjectId(), path: '/authz-schema/marked-1', status: 'published', grant: 1, accessPolicyTransition: second },
    ];
    await pages().insertMany([...unmarked, ...markedDocs]);
    const hint = 'accessPolicyTransition.operationId_1__id_1';

    // Unmarked Pages have no entry in the marker index: scanning it visits only the two marked rows.
    const all = (await pages()
      .find({ 'accessPolicyTransition.operationId': { $exists: true } })
      .hint(hint)
      .explain('executionStats')) as { executionStats: { totalKeysExamined: number; nReturned: number } };
    expect(all.executionStats.nReturned).toBe(2);
    expect(all.executionStats.totalKeysExamined).toBe(2);

    // Equality on the operation id and the global `(operationId, _id)` cursor both plan as index scans of that index.
    const stageNames = (plan: unknown): string[] => {
      const found: string[] = [];
      const walk = (node: unknown) => {
        if (node && typeof node === 'object') {
          const record = node as Record<string, unknown>;
          if (typeof record.stage === 'string') found.push(record.stage);
          if (typeof record.indexName === 'string') found.push(`index:${record.indexName}`);
          for (const value of Object.values(record)) walk(value);
        }
      };
      walk(plan);
      return found;
    };
    const equality = await pages().find({ 'accessPolicyTransition.operationId': first.operationId }).hint(hint).explain('queryPlanner');
    const cursor = await pages()
      .find({ 'accessPolicyTransition.operationId': first.operationId, _id: { $gt: new Types.ObjectId('000000000000000000000000') } })
      .sort({ _id: 1 })
      .hint(hint)
      .explain('queryPlanner');
    for (const plan of [equality, cursor]) {
      const stages = stageNames(plan);
      expect(stages).toContain('IXSCAN');
      expect(stages).toContain(`index:${hint}`);
      expect(stages).not.toContain('COLLSCAN');
    }
  });

  it('returns the raw row without hydration from the primary through the sanctioned reader', async () => {
    const _id = new Types.ObjectId();
    await pages().insertOne({ _id, path: '/authz-schema/raw', status: 'published' });
    const calls = captureNativeCalls(['findOne']);
    const row = await readRawPageRowForAuthorization(crowi, _id);
    calls.restore();
    expect(row).toEqual({ _id, path: '/authz-schema/raw', status: 'published' });
    // No schema default appears: `grant`, `commentCount` and `historyTracking` are absent because nothing hydrated the row.
    expect(Object.hasOwn(row ?? {}, 'grant')).toBe(false);
    expect(Object.hasOwn(row ?? {}, 'commentCount')).toBe(false);
    expect(row?.constructor).toBe(Object);
    const call = calls.calls.find((c) => c.collection === 'pages');
    expect((call?.args[1] as { readPreference?: string }).readPreference).toBe('primary');
    expect(await readRawPageRowForAuthorization(crowi, new Types.ObjectId())).toBeNull();
  });

  it('keeps the legacy model surface and grant visibility exports intact', () => {
    expect(crowi.model('Page').isGrantedFor).toBeUndefined();
    expect(typeof crowi.model('Page').prototype.isGrantedFor).toBe('function');
    expect(typeof visiblePageGrantOr).toBe('function');
    expect(STATUSES).toContain('draft');
  });
});

describe('Page content and claim commands (RFC-0026 mutation leaf)', () => {
  const pages = () => mongoose.connection.collection('pages');
  let Page;
  let n = 0;
  const nextPath = (label: string) => `/mutation-model/${label}-${(n += 1)}-${new Types.ObjectId().toHexString()}`;

  beforeAll(() => {
    Page = crowi.model('Page');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
  });

  const listedOf = async (pageId: Types.ObjectId) => ((await pages().findOne({ _id: pageId }))?.grantedUsers ?? []).map(String);
  const claimsOf = async (userId: Types.ObjectId) => (await readUserAuthorizationState(crowi, userId)).claims.map((claim) => String(claim.pageId));
  /** The link claim's Page writes: a `$set` of the whole listed-user array and nothing else. */
  function captureClaimPageWrites() {
    const collection = mongoose.model('Page').collection;
    const original = collection.updateOne.bind(collection);
    const writes: {
      filter: Record<string, unknown>;
      update: Record<string, Record<string, unknown>>;
      result?: { matchedCount: number; modifiedCount: number };
    }[] = [];
    jest.spyOn(collection, 'updateOne').mockImplementation((async (
      filter: Record<string, unknown>,
      update: Record<string, Record<string, unknown>>,
      ...rest: unknown[]
    ) => {
      const entry: (typeof writes)[number] = { filter, update };
      if (update?.$set && Object.keys(update.$set).join() === 'grantedUsers') writes.push(entry);
      const result = await (original as (...args: unknown[]) => Promise<{ matchedCount: number; modifiedCount: number }>)(filter, update, ...rest);
      entry.result = result;
      return result;
    }) as never);
    return writes;
  }

  describe('W-1/W-1c: direct push/update profile、AのCAS直後にBが本文・kind以外のcommand fieldを更新してからAのevent/応答を再開し、AのRevision/body/epoch/timestamps/grantを保持、Page再読ゼロ、outbox preflight、accepted-only cleanup', () => {
    it("builds A's response and event from A's base, command set and candidate even when B moved the row right after A's write", async () => {
      const [actor, otherUser] = await Fixture.generate('User', [
        { name: 'W1c Actor', username: 'w1cActor', email: 'w1c-actor@example.com' },
        { name: 'W1c Other', username: 'w1cOther', email: 'w1c-other@example.com' },
      ]);
      const created = await Page.createPage(nextPath('w1c'), '# base', actor, { creation: creationFor(actor) });
      const base = await pages().findOne({ _id: created._id });
      let afterCas = false;
      let pageReadsAfterCas = 0;
      const collection = mongoose.model('Page').collection;
      for (const method of ['findOne', 'find'] as const) {
        const original = (collection[method] as (...args: unknown[]) => unknown).bind(collection);
        jest.spyOn(collection, method).mockImplementation(((...args: unknown[]) => {
          if (afterCas) pageReadsAfterCas += 1;
          return original(...args);
        }) as never);
      }
      const real = contentSequence.allocateContentSequence;
      jest.spyOn(contentSequence, 'allocateContentSequence').mockImplementationOnce(async (c, pageId, revisionId) => {
        const result = await real(c, pageId, revisionId);
        // B moves every non-content command field right after A's compare-and-set.
        await pages().updateOne(
          { _id: created._id },
          { $set: { lastUpdateUser: otherUser._id, updatedAt: new Date(0), grant: 4, collabLifecycleVersion: 99 } },
        );
        afterCas = true;
        return result;
      });
      const events: unknown[] = [];
      // The window ends when the event fires: what its consumers read afterwards is not the response.
      const listener = (page: unknown) => {
        afterCas = false;
        events.push(page);
      };
      crowi.event('Page').on('update', listener);
      let returned;
      try {
        returned = await updatePageForTest(created._id, '# by A', actor);
      } finally {
        crowi.event('Page').off('update', listener);
      }
      expect(returned.revision.body).toBe('# by A');
      expect(returned.grant).toBe(base?.grant);
      expect(returned.collabLifecycleVersion).toBe((base?.collabLifecycleVersion ?? 0) + 1);
      expect(String(returned.lastUpdateUser?._id ?? returned.lastUpdateUser)).toBe(String(actor._id));
      expect(returned.updatedAt.getTime()).toBeGreaterThan(0);
      expect(events).toEqual([returned]);
      // Nothing in the response was read back from the Page after the write.
      expect(pageReadsAfterCas).toBe(0);
      jest.restoreAllMocks();

      // The two content commands write exactly their own profiles.
      expect([...PAGE_CONTENT_COMMAND_PROFILES['push-revision'].always].sort()).toEqual(['contentType', 'revision']);
      expect([...PAGE_CONTENT_COMMAND_PROFILES['update-page'].always].sort()).toEqual(
        ['collabLifecycleVersion', 'contentType', 'currentRevision', 'revision', 'yjsCheckpointAt', 'yjsState'].sort(),
      );

      // The outbox gate runs before the candidate exists.
      const Revision = crowi.model('Revision');
      await pages().updateOne({ _id: created._id }, { $set: { pendingHistoryEntry: { entryId: new Types.ObjectId(), type: 'page_event' } } });
      const revisions = await Revision.countDocuments({ page: created._id });
      await expect(updatePageForTest(created._id, '# refused', actor)).rejects.toBeInstanceOf(PageHistoryOutboxMalformedError);
      expect(await Revision.countDocuments({ page: created._id })).toBe(revisions);
      await pages().updateOne({ _id: created._id }, { $unset: { pendingHistoryEntry: '' } });

      // The Yjs lineage cleanup runs only for an accepted write, bounded to the superseded epoch.
      const PageYjsUpdate = crowi.model('PageYjsUpdate');
      const cleanup = jest.spyOn(PageYjsUpdate, 'deleteMany');
      const realLoad = pageAuthorizationEvaluator.loadRawPageVersionEvidence;
      let loads = 0;
      jest.spyOn(pageAuthorizationEvaluator, 'loadRawPageVersionEvidence').mockImplementation(async (c, id) => {
        const evidence = await realLoad(c, id);
        // The base moves under the attempt after it began: the write is a conflict.
        if ((loads += 1) === 2) await pages().updateOne({ _id: created._id }, { $set: { collabLifecycleVersion: 1000 } });
        return evidence;
      });
      await expect(updatePageForTest(created._id, '# lost', actor)).rejects.toMatchObject({ kind: 'write-conflict' });
      await crowi.drainSideEffects();
      expect(cleanup).not.toHaveBeenCalled();
      jest.restoreAllMocks();
      const accepted = jest.spyOn(PageYjsUpdate, 'deleteMany');
      const epoch = (await pages().findOne({ _id: created._id }))?.collabLifecycleVersion;
      await updatePageForTest(created._id, '# accepted', actor);
      await crowi.drainSideEffects();
      expect(accepted).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(accepted.mock.calls[0][0])).toContain(`"$lte":${epoch}`);
    });
  });

  describe('D-4/D-4a〜c のwhole-array CAS、generation不変、反映後再認可、掲載済み/actor claim欠落をallow前に補完、同値CAS、creator/public正常系、marker arm onの両authorityで512拒否・Page CASゼロ', () => {
    it('claims with a whole-array compare-and-set that keeps the generation, completes a listed actor missing its claim, and leaves creator and public Pages alone', async () => {
      await enableArmsForTest('page-marker-producers');
      const [owner, claimant, listed] = await Fixture.generate('User', [
        { name: 'D4 Owner', username: 'd4Owner', email: 'd4-owner@example.com' },
        { name: 'D4 Claimant', username: 'd4Claimant', email: 'd4-claimant@example.com' },
        { name: 'D4 Listed', username: 'd4Listed', email: 'd4-listed@example.com' },
      ]);
      const restricted = await Page.createPage(nextPath('d4'), '# r', owner, { creation: creationFor(owner), grant: Page.GRANT_RESTRICTED });
      const generationBefore = (await pages().findOne({ _id: restricted._id }))?.accessGeneration ?? 0;
      let writes = captureClaimPageWrites();
      const first = await claimWithKey(crowi, restricted._id, claimant);
      expect(first.granted).toBe(true);
      expect(writes).toHaveLength(1);
      expect(writes[0].filter.grantedUsers).toEqual([owner._id]);
      expect((writes[0].update.$set.grantedUsers as Types.ObjectId[]).map(String)).toEqual([String(owner._id), String(claimant._id)]);
      expect((await pages().findOne({ _id: restricted._id }))?.accessGeneration ?? 0).toBe(generationBefore);
      // Re-authorized on the written Page: the claimant can read it.
      expect(first.page.isGrantedFor(claimant)).toBe(true);
      jest.restoreAllMocks();

      // A listed actor whose claim is missing: the same array again (matched, unmodified), then the claim.
      await pages().updateOne({ _id: restricted._id }, { $push: { grantedUsers: listed._id } } as never);
      writes = captureClaimPageWrites();
      const completed = await claimWithKey(crowi, restricted._id, listed);
      expect(completed.granted).toBe(false);
      expect(writes[0]?.result).toMatchObject({ matchedCount: 1, modifiedCount: 0 });
      expect(await claimsOf(listed._id)).toEqual([String(restricted._id)]);
      jest.restoreAllMocks();

      // The creator and a public Page: allowed, nothing written.
      writes = captureClaimPageWrites();
      expect((await claimWithKey(crowi, restricted._id, owner)).granted).toBe(false);
      const open = await Page.createPage(nextPath('d4-public'), '# p', owner, { creation: creationFor(owner) });
      expect((await claimWithKey(crowi, open._id, claimant)).granted).toBe(false);
      expect(writes).toEqual([]);
      jest.restoreAllMocks();

      // 512 claims: refused before any Page write.
      const [full] = await Fixture.generate('User', [{ name: 'D4 Full', username: 'd4Full', email: 'd4-full@example.com' }]);
      await mongoose.connection.collection('userauthorizationstates').insertOne({
        userId: full._id,
        generation: 1,
        roleIds: [],
        claims: Array.from({ length: 512 }, () => ({ pageId: new Types.ObjectId() })),
        claimReservations: [],
        roleIdsReceipt: null,
        createdAt: new Date(),
      });
      writes = captureClaimPageWrites();
      await expect(claimWithKey(crowi, restricted._id, full)).rejects.toMatchObject({ name: 'Crowi:Page:NotFound' });
      expect(writes).toEqual([]);
      expect(await listedOf(restricted._id)).not.toContain(String(full._id));
    });
  });

  describe('D-4: model authorityでlinkClaimant:editだけを付与したrestricted Page、未claim/未掲載と掲載済みclaim欠落がeligibility→追加/同値CAS→actor/relation→read allowへ到達。exact-user none・link grant無し・inactive・破損policy・draft/redirect/markerはwriteゼロ', () => {
    it('lets a link claimant binding grant read through a claim under model authority, and writes nothing for an ineligible actor or Page', async () => {
      await enableArmsForTest('page-marker-producers');
      const [owner, claimant, listed, excluded] = await Fixture.generate('User', [
        { name: 'Model Owner', username: 'modelClaimOwner', email: 'model-claim-owner@example.com' },
        { name: 'Model Claimant', username: 'modelClaimant', email: 'model-claimant@example.com' },
        { name: 'Model Listed', username: 'modelListed', email: 'model-listed@example.com' },
        { name: 'Model Excluded', username: 'modelExcluded', email: 'model-excluded@example.com' },
      ]);
      const inactive = await makeUser(crowi, { status: crowi.model('User').STATUS_SUSPENDED });
      const head = await publishPolicy(crowi, [
        binding('linkClaimant', '*', 'edit'),
        binding('user', owner._id, 'manage'),
        binding('user', excluded._id, 'none'),
      ]);
      const noLink = await publishPolicy(crowi, [binding('user', owner._id, 'manage')]);
      const governed = (fields: Record<string, unknown> = {}, policy = head) =>
        pageUnder(policy, { grant: 2, creator: owner._id, grantedUsers: [owner._id], revision: new Types.ObjectId(), path: nextPath('model'), ...fields });
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });

      const page = await governed();
      const claimed = await claimWithKey(crowi, page, claimant);
      expect(claimed.granted).toBe(true);
      expect(await claimsOf(claimant._id)).toEqual([String(page)]);
      expect(await authorizePageRead(crowi, claimed.page, claimant._id)).toBe('allow');

      // Listed without a claim: the unchanged array, then the claim, then read.
      const listedPage = await governed({ grantedUsers: [owner._id, listed._id] });
      const completed = await claimWithKey(crowi, listedPage, listed);
      expect(completed.granted).toBe(false);
      expect(await claimsOf(listed._id)).toEqual([String(listedPage)]);

      // Ineligible: the exact-user `none`, no link grant, an inactive actor, a broken policy, a draft, a stub, a marked Page.
      const cases: [string, () => Promise<Types.ObjectId>, { _id: Types.ObjectId }][] = [
        ['exact-user none', () => governed(), excluded],
        ['no link grant', () => governed({}, noLink), claimant],
        ['inactive', () => governed(), inactive],
        ['broken policy', () => governed({ effectiveAccessPolicyId: new Types.ObjectId() }), claimant],
        ['draft', () => governed({ status: 'draft' }), claimant],
        ['redirect', () => governed({ redirectTo: '/elsewhere' }), claimant],
        [
          'marker',
          () => governed({ accessPolicyTransition: { operationId: new Types.ObjectId(), kind: 'pointer', fence: 'f', sourceDigestInputs: {} } }),
          claimant,
        ],
      ];
      for (const [label, make, actor] of cases) {
        const target = await make();
        const writes = captureClaimPageWrites();
        const outcome = await claimWithKey(crowi, target, actor).then(
          (value) => ({ granted: value.granted }),
          () => 'refused',
        );
        jest.restoreAllMocks();
        expect({ label, outcome, writes: writes.length }).toEqual({ label, outcome: 'refused', writes: 0 });
        expect({ label, listed: await listedOf(target) }).toEqual({ label, listed: [String(owner._id)] });
      }
    });
  });

  describe('W-5 の全 arm=false: D-4のPage-only addがW-5a siteで成功し再認可、掲載済みはgranted=false、operation/予約/actor/relation writeゼロ、撤去findOneAndUpdate未呼出し、Page状態変更時CAS miss', () => {
    it('adds the claimant to the Page alone with every arm off, through the claim site and never the removed findOneAndUpdate', async () => {
      const [owner, claimant] = await Fixture.generate('User', [
        { name: 'Off Owner', username: 'offClaimOwner', email: 'off-claim-owner@example.com' },
        { name: 'Off Claimant', username: 'offClaimant', email: 'off-claimant@example.com' },
      ]);
      const restricted = await Page.createPage(nextPath('off'), '# r', owner, { creation: creationFor(owner), grant: Page.GRANT_RESTRICTED });
      const count = (name: string) => mongoose.connection.collection(name).countDocuments({});
      const before = {
        operations: await count('authorizationoperations'),
        states: await count('userauthorizationstates'),
        relations: await count('pagelinkclaims'),
      };
      const findOneAndUpdate = jest.spyOn(Page, 'findOneAndUpdate');
      const writes = captureClaimPageWrites();
      const first = await claimWithKey(crowi, restricted._id, claimant);
      expect(first.granted).toBe(true);
      expect(first.page.isGrantedFor(claimant)).toBe(true);
      expect(writes).toHaveLength(1);
      const again = await claimWithKey(crowi, restricted._id, claimant);
      expect(again.granted).toBe(false);
      expect(findOneAndUpdate).not.toHaveBeenCalled();
      expect({
        operations: await count('authorizationoperations'),
        states: await count('userauthorizationstates'),
        relations: await count('pagelinkclaims'),
      }).toEqual(before);
      jest.restoreAllMocks();

      // The Page changes between the claim's read and its write: the write misses and the fresh read decides.
      const [late] = await Fixture.generate('User', [{ name: 'Off Late', username: 'offLate', email: 'off-late@example.com' }]);
      const realLoad = pageAuthorizationEvaluator.loadRawPageWriteSnapshot;
      let loads = 0;
      jest.spyOn(pageAuthorizationEvaluator, 'loadRawPageWriteSnapshot').mockImplementation(async (c, id) => {
        const evidence = await realLoad(c, id);
        if ((loads += 1) === 2) await pages().updateOne({ _id: restricted._id }, { $set: { grant: Page.GRANT_OWNER } });
        return evidence;
      });
      await expect(claimWithKey(crowi, restricted._id, late)).rejects.toThrow('Page is not granted for the user');
      expect(await listedOf(restricted._id)).not.toContain(String(late._id));
    });
  });

  describe('W-3 のtyped creation/system/redirect stub、comment-count exact setと他field非変更', () => {
    it('creates only under a typed creation authority, leaves a seeded redirect stub, and writes the comment count alone', async () => {
      const [owner, other] = await Fixture.generate('User', [
        { name: 'W3 Owner', username: 'w3Owner', email: 'w3-owner@example.com' },
        { name: 'W3 Other', username: 'w3Other', email: 'w3-other@example.com' },
      ]);
      // A user creation names its own actor; a system creation names its trusted source; nothing else creates.
      const created = await Page.createPage(nextPath('w3-user'), '# u', owner, { creation: userPageCreation(owner._id) });
      expect((await pages().findOne({ _id: created._id }))?.revision).toBeInstanceOf(Types.ObjectId);
      const home = await Page.createPage(nextPath('w3-system'), '# s', owner, { creation: systemPageCreation('user-home-page') });
      expect((await pages().findOne({ _id: home._id }))?.revision).toBeInstanceOf(Types.ObjectId);
      await expect(Page.createPage(nextPath('w3-forged'), '# f', owner, { creation: userPageCreation(other._id) })).rejects.toMatchObject({
        name: 'PageWriteBoundaryError',
      });
      await expect(Page.createPage(nextPath('w3-missing'), '# m', owner, {})).rejects.toMatchObject({ name: 'PageWriteBoundaryError' });

      // A rename leaves a redirect stub created by the system path, seeded like any other Page.
      const moved = await Page.createPage(nextPath('w3-move'), '# move', owner, { creation: creationFor(owner) });
      const movedFrom = moved.path;
      const movedTo = nextPath('w3-moved');
      await Page.rename(moved, movedTo, owner, {});
      const stub = await Page.createPage(movedFrom, `redirect ${movedTo}`, owner, {
        creation: systemPageCreation('redirect-stub'),
        redirectTo: movedTo,
        allowNonExistentUserPage: true,
      });
      const stubRow = await pages().findOne({ _id: stub._id });
      expect(stubRow?.redirectTo).toBeTruthy();
      expect(stubRow?.revision).toBeInstanceOf(Types.ObjectId);

      // The comment count: one exact `$set`, every other field untouched.
      const before = await pages().findOne({ _id: created._id });
      const writes: { filter: unknown; update: unknown }[] = [];
      const collection = mongoose.model('Page').collection;
      const original = collection.updateOne.bind(collection);
      jest.spyOn(collection, 'updateOne').mockImplementation(((filter: unknown, update: unknown, ...rest: unknown[]) => {
        writes.push({ filter, update });
        return (original as (...args: unknown[]) => unknown)(filter, update, ...rest);
      }) as never);
      await Page.updateCommentCount(created._id, 7);
      expect(writes).toHaveLength(1);
      expect(writes[0].update).toEqual({ $set: { commentCount: 7 } });
      const after = await pages().findOne({ _id: created._id });
      expect({ ...after, commentCount: before?.commentCount }).toEqual(before);
    });
  });
});

// ---------------------------------------------------------------------------------------------
// RFC-0026 D-2 / D-3 / D-4: what a permanent delete removes, and when
// ---------------------------------------------------------------------------------------------

describe('permanent delete: the Page first, then its rows; the stub closure under model authority — AC-9 / AC-10', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const fixtures = require('src/test/authorization-fixtures') as typeof import('src/test/authorization-fixtures');
  const hierarchy = require('src/test/hierarchy-fixtures') as typeof import('src/test/hierarchy-fixtures');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const { clearCollections, collectionOf, newId, resetNonRootPolicies } = fixtures;
  const { armOff, armOn, randomTag, rawStub, readyPage, runHierarchyCommand } = hierarchy;

  let alice: { _id: Types.ObjectId };
  let bob: { _id: Types.ObjectId };

  beforeEach(async () => {
    alice = await makeUser(crowi);
    bob = await makeUser(crowi);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await armOff();
    await clearCollections(
      'pages',
      'authorizationoperations',
      'pagehistoryoperations',
      'pagedeletionrecords',
      'bookmarks',
      'comments',
      'pointeroperationgates' as never,
    );
    await resetNonRootPolicies();
  });

  const anchorAt = async (path: string, manager: { _id: Types.ObjectId }) => {
    const id = newId();
    const head = await publishPolicy(crowi, [binding('user', manager._id, 'manage')], { kind: 'page', anchorPageId: id });
    await collectionOf('pages').insertOne({
      _id: id,
      path,
      status: 'published',
      grant: 1,
      redirectTo: null,
      effectiveAccessPolicyId: head._id,
      accessGeneration: 1,
      creator: manager._id,
    });
    return { id, head };
  };
  const exists = async (id: Types.ObjectId) => (await collectionOf('pages').countDocuments({ _id: id })) > 0;

  it('arm off: a Page whose delete fails keeps its bookmarks and comments (they are removed only after the Page is gone)', async () => {
    const Page = crowi.model('Page');
    const page = await readyPage(`/pd-${randomTag()}/a`, alice);
    await collectionOf('bookmarks').insertOne({ page: page._id, user: alice._id, createdAt: new Date() });
    await collectionOf('comments').insertOne({ page: page._id, creator: alice._id, comment: 'c', revision: newId(), createdAt: new Date() });
    jest.spyOn(Page, 'deleteOne').mockRejectedValueOnce(new Error('delete failed'));
    await expect(Page.completelyDeletePage(page, alice as never, { deletion: { mode: 'user_hard_delete', actor: alice._id } })).rejects.toThrow(
      'delete failed',
    );
    expect(await exists(page._id)).toBe(true);
    expect(await collectionOf('bookmarks').countDocuments({ page: page._id })).toBe(1);
    expect(await collectionOf('comments').countDocuments({ page: page._id })).toBe(1);
  });

  it('model: closes over several inbound stubs and a cycle, and refuses (writing nothing) when one of them sits under a policy the actor cannot manage', async () => {
    const tag = randomTag();
    const a = await anchorAt(`/pd-${tag}/a`, alice);
    const first = await rawStub(`/pd-${tag}/s1`, `/pd-${tag}/a`, { head: a.head, creator: alice._id });
    const second = await rawStub(`/pd-${tag}/s2`, `/pd-${tag}/a`, { head: a.head, creator: alice._id });
    // A cycle hanging off the set: c1 redirects to s1, c2 to c1, and c1 back to c2 cannot also be true, so c2 → c1 → s1.
    const c1 = await rawStub(`/pd-${tag}/c1`, `/pd-${tag}/s1`, { head: a.head, creator: alice._id });
    const c2 = await rawStub(`/pd-${tag}/c2`, `/pd-${tag}/c1`, { head: a.head, creator: alice._id });
    await collectionOf('pages').updateOne({ _id: c1 }, { $set: { redirectTo: `/pd-${tag}/c2` } });
    await armOn('model');

    // First a stub under bob's policy redirects into the set: the whole delete is refused and nothing is written.
    const bobs = await anchorAt(`/pd-${tag}/bob`, bob);
    const foreign = await rawStub(`/pd-${tag}/foreign`, `/pd-${tag}/s2`, { head: bobs.head, creator: bob._id });
    expect(await runHierarchyCommand({ command: 'hard-delete', actor: alice, pageId: a.id })).toEqual({ kind: 'refused', refusal: { status: 403 } });
    for (const id of [a.id, first, second, c1, c2, foreign]) expect(await exists(id)).toBe(true);
    expect(await collectionOf('pages').countDocuments({ accessPolicyTransition: { $ne: null } })).toBe(0);

    await collectionOf('pages').deleteOne({ _id: foreign });
    expect((await runHierarchyCommand({ command: 'hard-delete', actor: alice, pageId: a.id })).kind).toBe('completed');
    for (const id of [a.id, first, second, c1, c2]) expect(await exists(id)).toBe(false);
  });

  it('model: a retained page policy the root no longer points at is still the one whose references are checked; a root without one removes no null-pointer Page', async () => {
    const tag = randomTag();
    const root = await collectionOf('pageaccesspolicies').findOne({ scopeKey: 'root' });
    // The root's own policy P is retained (the root points at the root policy now) and a stub still names P.
    const rootId = newId();
    const retained = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: rootId });
    await collectionOf('pages').insertOne({
      _id: rootId,
      path: `/pd-${tag}/r`,
      status: 'published',
      grant: 1,
      redirectTo: null,
      effectiveAccessPolicyId: root?._id,
      accessGeneration: 1,
      creator: alice._id,
    });
    const naming = await rawStub(`/pd-${tag}/naming`, `/pd-${tag}/elsewhere`, { head: retained, creator: alice._id });
    // Pages with no pointer at all are not "the same pointer" as anything: they are left alone.
    const unrelated = await collectionOf('pages').insertOne({
      path: `/pd-${tag}/unrelated`,
      redirectTo: `/pd-${tag}/nowhere`,
      status: 'published',
      grant: 1,
      effectiveAccessPolicyId: null,
    });
    await armOn('model');
    expect((await runHierarchyCommand({ command: 'hard-delete', actor: alice, pageId: rootId })).kind).toBe('completed');
    expect(await exists(rootId)).toBe(false);
    expect(await exists(naming)).toBe(false);
    expect(await exists(unrelated.insertedId as unknown as Types.ObjectId)).toBe(true);
  });

  it('model: a stub replaced at the same path by another Page before its removal is never deleted in its place', async () => {
    const tag = randomTag();
    const a = await anchorAt(`/pd-${tag}/a`, alice);
    const stub = await rawStub(`/pd-${tag}/s`, `/pd-${tag}/a`, { head: a.head, creator: alice._id });
    await armOn('model');
    const deletion = await import('src/service/page-history/deletion');
    const real = deletion.deletePageWithMode;
    let replaced = false;
    jest.spyOn(deletion, 'deletePageWithMode').mockImplementation(async (c, input, after) => {
      if (!replaced && input.exact && input.pageId.equals(stub)) {
        replaced = true;
        // Between the seal and the delete the stub row is swapped for a different Page at the same path.
        await collectionOf('pages').deleteOne({ _id: stub });
        await collectionOf('pages').insertOne({ path: `/pd-${tag}/s`, redirectTo: null, status: 'published', grant: 1, creator: bob._id });
      }
      return real(c, input, after);
    });
    await runHierarchyCommand({ command: 'hard-delete', actor: alice, pageId: a.id }).catch(() => undefined);
    expect(await collectionOf('pages').findOne({ path: `/pd-${tag}/s` })).toMatchObject({ redirectTo: null, creator: bob._id });
  });

  it('AC-10: prompts local editors to reload right after the root delete was adopted, even when the cleanup that follows fails', async () => {
    const Page = crowi.model('Page');
    const page = await readyPage(`/pd-${randomTag()}/a`, alice);
    await collectionOf('bookmarks').insertOne({ page: page._id, user: alice._id, createdAt: new Date() });
    await armOn('legacy');
    const invalidate = jest.spyOn(Page, 'invalidateLiveCollabDoc');
    jest.spyOn(crowi.model('Bookmark'), 'removeBookmarksByPageId').mockRejectedValue(new Error('bookmarks down'));
    const outcome = await runHierarchyCommand({ command: 'hard-delete', actor: alice, pageId: page._id });
    expect(outcome.kind).toBe('pending');
    expect(await exists(page._id)).toBe(false);
    expect(invalidate).toHaveBeenCalledWith(page._id, 'page-deleted');
  });
});

describe('Page.updatePage event payload', () => {
  it('does not count bookmarks on a save, and hands no bookmark count to the update listeners', async () => {
    const Page = crowi.model('Page');
    const [actor] = await Fixture.generate('User', [{ name: 'Save Count', username: 'saveCountActor', email: 'save-count-actor@example.com' }]);
    const created = await Page.createPage('/save-bookmark-count/page', 'before', actor, { creation: creationFor(actor) });
    const count = jest.spyOn(crowi.model('Bookmark'), 'countByPageId');
    const listener = jest.fn();
    crowi.event('Page').on('update', listener);
    try {
      await updatePageForTest(created, 'after', actor, {});

      expect(count).not.toHaveBeenCalled();
      expect(listener).toHaveBeenCalledTimes(1);
      const [page, user, bookmarkCount, revisionCreated] = listener.mock.calls[0];
      expect(String(page._id)).toBe(String(created._id));
      expect(String(user._id)).toBe(String(actor._id));
      expect(bookmarkCount).toBeUndefined();
      expect(revisionCreated).toBe(true);
    } finally {
      crowi.event('Page').off('update', listener);
      count.mockRestore();
      await crowi.drainSideEffects();
      await Page.deleteMany({ path: '/save-bookmark-count/page' });
    }
  });
});
