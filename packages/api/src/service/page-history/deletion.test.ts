import fs from 'node:fs';
import path from 'node:path';

import { Types } from 'mongoose';
import type { BacklinkModel } from 'src/models/backlink';
import type { LikeModel } from 'src/models/like';
import type { PageDocument, PageModel } from 'src/models/page';
import type { PageDeletionRecordModel } from 'src/models/page-deletion-record';
import type { PageHistoryEventModel } from 'src/models/page-history-event';
import type { SeenModel } from 'src/models/seen';
import type { UserDocument } from 'src/models/user';
import type { WatcherModel } from 'src/models/watcher';
import { creationFor } from 'src/test/page-write-helpers';
import { crowi, Fixture } from 'src/test/setup';
import ts from 'typescript';
import { cleanupDeletedPageRelations, deletePageWithMode, PageCleanupIncompleteError, type PageDeletionMode } from './deletion';
import { readPageHistory } from './read';

const NON_RECORDING_MODES = ['creation_cancel', 'redirect_stub_cleanup', 'internal_cleanup'] as const satisfies readonly PageDeletionMode[];

const API_SOURCE_ROOT = path.resolve(__dirname, '../..');
// The one Page deleteOne is the sanctioned writer's exact-identity delete; only the deletion service's site key may use it.
const ALLOWED_PAGE_DELETION_SITE = 'models/page-write-site.ts';
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs']);
const PAGE_DELETION_METHODS = new Set(['deleteOne', 'deleteMany', 'findOneAndDelete', 'findByIdAndDelete', 'findOneAndRemove', 'findByIdAndRemove']);

interface PageDeletionCall {
  file: string;
  line: number;
  expression: string;
}

function isTestSource(relativePath: string): boolean {
  // Tests intentionally bypass the service for fixture setup and fault simulation.
  return relativePath.split('/').includes('test') || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(relativePath);
}

function listProductionSourceFiles(dir: string): string[] {
  const files: string[] = [];

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listProductionSourceFiles(fullPath));
      continue;
    }

    const relativePath = path.relative(API_SOURCE_ROOT, fullPath).split(path.sep).join('/');
    if (SOURCE_EXTENSIONS.has(path.extname(entry.name)) && !entry.name.endsWith('.d.ts') && !isTestSource(relativePath)) {
      files.push(fullPath);
    }
  }

  return files;
}

function staticPropertyName(expression: ts.Expression): string | undefined {
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (ts.isElementAccessExpression(expression) && expression.argumentExpression && ts.isStringLiteralLike(expression.argumentExpression)) {
    return expression.argumentExpression.text;
  }
  return undefined;
}

function propertyReceiver(expression: ts.Expression): ts.Expression | undefined {
  if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) return expression.expression;
  return undefined;
}

function isPageModelFactory(expression: ts.Expression): expression is ts.CallExpression {
  if (!ts.isCallExpression(expression) || staticPropertyName(expression.expression) !== 'model') return false;
  const modelName = expression.arguments[0];
  return modelName !== undefined && ts.isStringLiteralLike(modelName) && modelName.text === 'Page';
}

function findPageDeletionCalls(filePath: string): PageDeletionCall[] {
  const relativePath = path.relative(API_SOURCE_ROOT, filePath).split(path.sep).join('/');
  const sourceFile = ts.createSourceFile(filePath, fs.readFileSync(filePath, 'utf8'), ts.ScriptTarget.Latest, true);
  const pageModelIdentifiers = new Set(['Page']);
  const calls: PageDeletionCall[] = [];

  const collectPageModelIdentifiers = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && isPageModelFactory(node.initializer)) {
      pageModelIdentifiers.add(node.name.text);
    }
    ts.forEachChild(node, collectPageModelIdentifiers);
  };
  collectPageModelIdentifiers(sourceFile);

  const isPageReceiver = (expression: ts.Expression): boolean => {
    if (ts.isIdentifier(expression)) return pageModelIdentifiers.has(expression.text) || expression.text === 'page';
    if (isPageModelFactory(expression)) return true;
    return staticPropertyName(expression) === 'collection' && propertyReceiver(expression) !== undefined && isPageReceiver(propertyReceiver(expression));
  };

  const collectCalls = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const method = staticPropertyName(node.expression);
      const receiver = propertyReceiver(node.expression);
      if (method !== undefined && receiver !== undefined && PAGE_DELETION_METHODS.has(method) && isPageReceiver(receiver)) {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        calls.push({ file: relativePath, line: line + 1, expression: node.expression.getText(sourceFile) });
      }
    }
    ts.forEachChild(node, collectCalls);
  };
  collectCalls(sourceFile);

  return calls;
}

describe('service/page-history/deletion', () => {
  let Page: PageModel;
  let PageDeletionRecord: PageDeletionRecordModel;
  let PageHistoryEvent: PageHistoryEventModel;
  let Watcher: WatcherModel;
  let Backlink: BacklinkModel;
  let Like: LikeModel;
  let Seen: SeenModel;
  let user: UserDocument;

  beforeAll(async () => {
    Page = crowi.model('Page');
    PageDeletionRecord = crowi.model('PageDeletionRecord');
    PageHistoryEvent = crowi.model('PageHistoryEvent');
    Watcher = crowi.model('Watcher');
    Backlink = crowi.model('Backlink');
    Like = crowi.model('Like');
    Seen = crowi.model('Seen');
    [user] = await Fixture.generate('User', [{ name: 'Deletion Tester', username: 'deletion-tester', email: 'deletion-tester@example.com' }]);
  });

  beforeEach(async () => {
    await PageDeletionRecord.deleteMany({});
  });

  describe('PageDeletionRecord schema', () => {
    test('keeps pageId as a recorded value without a Page reference', () => {
      expect(PageDeletionRecord.schema.path('pageId').options.ref).toBeUndefined();
    });

    test('defines the three lookup indexes without a TTL index', () => {
      const indexes = PageDeletionRecord.schema.indexes();

      expect(indexes.map(([keys]) => keys)).toEqual(expect.arrayContaining([{ path: 1, deletedAt: -1 }, { deletedAt: -1 }, { pageId: 1 }]));
      expect(indexes).toHaveLength(3);
      expect(indexes.every(([, options]) => options.expireAfterSeconds === undefined)).toBe(true);
    });
  });

  describe('deletePageWithMode', () => {
    const createHistoryEvent = (page: PageDocument) =>
      PageHistoryEvent.create({
        page: page._id,
        sequence: 1,
        kind: 'visibility_changed',
        actor: user._id,
        occurredAt: new Date(),
        operationId: `delete-${page._id}`,
        source: 'web',
        payload: { fromGrant: 1, toGrant: 4 },
      });

    test('user_hard_delete writes only the deletion metadata and purges the page-scoped history', async () => {
      const page = await Page.createPage('/deletion-record/hard-delete', 'private body', user, { creation: creationFor(user) });
      await createHistoryEvent(page);
      const earliestDeletedAt = new Date();

      await deletePageWithMode(crowi, {
        pageId: page._id,
        path: page.path,
        actor: user._id,
        mode: 'user_hard_delete',
      });

      const record = await PageDeletionRecord.collection.findOne({ pageId: page._id });
      expect(record).not.toBeNull();
      expect(record).toMatchObject({ pageId: page._id, path: page.path, actor: user._id, mode: 'user_hard_delete' });
      expect(record?.deletedAt).toBeInstanceOf(Date);
      expect(record?.deletedAt.getTime()).toBeGreaterThanOrEqual(earliestDeletedAt.getTime());
      expect(Object.keys(record ?? {}).sort()).toEqual(['_id', 'actor', 'deletedAt', 'mode', 'pageId', 'path'].sort());
      expect(await Page.findById(page._id)).toBeNull();
      expect(await PageHistoryEvent.countDocuments({ page: page._id })).toBe(0);
    });

    test('does not surface the admin-only deletion record through the page history timeline', async () => {
      const page = await Page.createPage('/deletion-record/not-page-history', 'body', user, { creation: creationFor(user) });

      await deletePageWithMode(crowi, {
        pageId: page._id,
        path: page.path,
        actor: user._id,
        mode: 'user_hard_delete',
      });

      expect(await PageDeletionRecord.countDocuments({ pageId: page._id })).toBe(1);
      expect(await readPageHistory(crowi, { pageId: page._id, viewerId: new Types.ObjectId(), limit: 20, cursor: null })).toEqual({
        entries: [],
        nextCursor: null,
        tracking: { state: 'untracked' },
      });
    });

    test('does not attempt to delete the Page until the deletion record write resolves', async () => {
      const page = await Page.createPage('/deletion-record/order', 'body', user, { creation: creationFor(user) });
      const originalCreate = PageDeletionRecord.create.bind(PageDeletionRecord);
      let resolveRecordWrite: (() => void) | undefined;
      const recordWriteGate = new Promise<void>((resolve) => {
        resolveRecordWrite = resolve;
      });
      const recordSpy = jest.spyOn(PageDeletionRecord, 'create').mockImplementationOnce((...args) => recordWriteGate.then(() => originalCreate(...args)));
      const deleteSpy = jest.spyOn(Page, 'deleteOne');

      try {
        const deletion = deletePageWithMode(crowi, {
          pageId: page._id,
          path: page.path,
          actor: user._id,
          mode: 'user_hard_delete',
        });

        await Promise.resolve();
        expect(recordSpy).toHaveBeenCalledTimes(1);
        expect(deleteSpy).not.toHaveBeenCalled();

        resolveRecordWrite?.();
        await deletion;

        expect(deleteSpy).toHaveBeenCalledTimes(1);
        expect(recordSpy.mock.calls[0]?.[0]).toMatchObject({ pageId: page._id, path: page.path, actor: user._id, mode: 'user_hard_delete' });
      } finally {
        resolveRecordWrite?.();
        recordSpy.mockRestore();
        deleteSpy.mockRestore();
      }
    });

    test('keeps the record and the Page when Page deletion fails after the record write', async () => {
      const page = await Page.createPage('/deletion-record/delete-fails', 'body', user, { creation: creationFor(user) });
      const deleteSpy = jest.spyOn(Page, 'deleteOne').mockRejectedValueOnce(new Error('delete failed'));

      try {
        await expect(
          deletePageWithMode(crowi, {
            pageId: page._id,
            path: page.path,
            actor: user._id,
            mode: 'user_hard_delete',
          }),
        ).rejects.toThrow('delete failed');
      } finally {
        deleteSpy.mockRestore();
      }

      expect(await PageDeletionRecord.countDocuments({ pageId: page._id })).toBe(1);
      expect(await Page.findById(page._id)).not.toBeNull();
    });

    test.each(NON_RECORDING_MODES)('%s deletes the Page and purges history without writing a deletion record', async (mode) => {
      const page = await Page.createPage(`/deletion-record/${mode}`, 'body', user, { creation: creationFor(user) });
      await createHistoryEvent(page);

      await deletePageWithMode(crowi, {
        pageId: page._id,
        path: page.path,
        actor: user._id,
        mode,
      });

      expect(await PageDeletionRecord.countDocuments({ pageId: page._id })).toBe(0);
      expect(await Page.findById(page._id)).toBeNull();
      expect(await PageHistoryEvent.countDocuments({ page: page._id })).toBe(0);
    });

    // Seeds a WATCH row, an IGNORE row, and one inbound + one outbound
    // Backlink row for `page`, so a single `deletePageWithMode` call can be
    // asserted against all four relation rows at once.
    const seedRelationFixtures = async (page: PageDocument) => {
      // The create above schedules an async auto-watch write for `user` on
      // `page` (and a Backlink rebuild). `upsertWatcher` is a
      // `findOneAndUpdate` upsert with no unique index backing it, so a
      // late auto-watch write racing this fixture's own WATCH upsert for
      // the SAME (user, 'Page', page._id) triple can insert a second row
      // instead of updating the existing one — draining first prevents that.
      await crowi.drainSideEffects();
      const otherUserId = new Types.ObjectId();
      await Watcher.upsertWatcher(user._id, 'Page', page._id, Watcher.STATUS_WATCH);
      await Watcher.upsertWatcher(otherUserId, 'Page', page._id, Watcher.STATUS_IGNORE);
      await Backlink.create({ page: page._id, fromPage: new Types.ObjectId(), fromRevision: new Types.ObjectId() }); // inbound
      await Backlink.create({ page: new Types.ObjectId(), fromPage: page._id, fromRevision: new Types.ObjectId() }); // outbound
      // feature-page-relations-collections D-6 — Like/Seen post-delete cleanup siblings.
      await Like.add(page._id, user._id);
      await Like.add(page._id, otherUserId);
      await Seen.add(page._id, user._id);
    };

    test("deletePageWithMode deletes the target page's WATCH/IGNORE, inbound/outbound Backlink, and Like/Seen rows as part of its post-delete best-effort cleanup, alongside existing revisions/history-events cleanup", async () => {
      const page = await Page.createPage('/deletion-record/relation-cleanup', 'body', user, { creation: creationFor(user) });
      await createHistoryEvent(page);
      await seedRelationFixtures(page);

      await deletePageWithMode(crowi, {
        pageId: page._id,
        path: page.path,
        actor: user._id,
        mode: 'internal_cleanup',
      });

      expect(await Page.findById(page._id)).toBeNull();
      expect(await Watcher.countDocuments({ targetModel: 'Page', target: page._id })).toBe(0);
      expect(await Backlink.countDocuments({ $or: [{ page: page._id }, { fromPage: page._id }] })).toBe(0);
      expect(await Like.countDocuments({ page: page._id })).toBe(0);
      expect(await Seen.countDocuments({ page: page._id })).toBe(0);
      expect(await PageHistoryEvent.countDocuments({ page: page._id })).toBe(0);
    });

    test('deletePageWithMode deletes the Page and still runs the other siblings without throwing when only the Like relation cleanup rejects, leaving the Like rows as orphans', async () => {
      const page = await Page.createPage('/deletion-record/like-cleanup-reject', 'body', user, { creation: creationFor(user) });
      await createHistoryEvent(page);
      await seedRelationFixtures(page);

      const likeSpy = jest.spyOn(Like, 'removeByPageId').mockRejectedValueOnce(new Error('MARKER_LIKE_CLEANUP_FAILURE'));

      try {
        await expect(
          deletePageWithMode(crowi, {
            pageId: page._id,
            path: page.path,
            actor: user._id,
            mode: 'internal_cleanup',
          }),
        ).resolves.toBeUndefined();
      } finally {
        likeSpy.mockRestore();
      }

      expect(await Page.findById(page._id)).toBeNull();
      // Every other sibling still ran despite the Like rejection.
      expect(await Watcher.countDocuments({ targetModel: 'Page', target: page._id })).toBe(0);
      expect(await Backlink.countDocuments({ $or: [{ page: page._id }, { fromPage: page._id }] })).toBe(0);
      expect(await Seen.countDocuments({ page: page._id })).toBe(0);
      // The rejected step leaves its rows as orphans (best-effort, D-6).
      expect(await Like.countDocuments({ page: page._id })).toBe(2);
    });

    test('deletePageWithMode deletes the Page and still runs the other siblings without throwing when only the Seen relation cleanup rejects, leaving the Seen rows as orphans', async () => {
      const page = await Page.createPage('/deletion-record/seen-cleanup-reject', 'body', user, { creation: creationFor(user) });
      await createHistoryEvent(page);
      await seedRelationFixtures(page);

      const seenSpy = jest.spyOn(Seen, 'removeByPageId').mockRejectedValueOnce(new Error('MARKER_SEEN_CLEANUP_FAILURE'));

      try {
        await expect(
          deletePageWithMode(crowi, {
            pageId: page._id,
            path: page.path,
            actor: user._id,
            mode: 'internal_cleanup',
          }),
        ).resolves.toBeUndefined();
      } finally {
        seenSpy.mockRestore();
      }

      expect(await Page.findById(page._id)).toBeNull();
      expect(await Watcher.countDocuments({ targetModel: 'Page', target: page._id })).toBe(0);
      expect(await Backlink.countDocuments({ $or: [{ page: page._id }, { fromPage: page._id }] })).toBe(0);
      expect(await Like.countDocuments({ page: page._id })).toBe(0);
      // The rejected step leaves its rows as orphans (best-effort, D-6).
      expect(await Seen.countDocuments({ page: page._id })).toBe(1);
    });

    test('deletePageWithMode deletes the Page and still runs watchers, revisions, and history-events without throwing when only the backlinks relation cleanup rejects', async () => {
      const page = await Page.createPage('/deletion-record/backlinks-reject', 'body', user, { creation: creationFor(user) });
      await createHistoryEvent(page);
      await seedRelationFixtures(page);

      const backlinkSpy = jest.spyOn(Backlink, 'removeByPageIdForHardDelete').mockRejectedValueOnce(new Error('MARKER_BACKLINK_CLEANUP_FAILURE'));

      try {
        await expect(
          deletePageWithMode(crowi, {
            pageId: page._id,
            path: page.path,
            actor: user._id,
            mode: 'internal_cleanup',
          }),
        ).resolves.toBeUndefined();
      } finally {
        backlinkSpy.mockRestore();
      }

      expect(await Page.findById(page._id)).toBeNull();
      // watchers step still ran despite the backlinks rejection.
      expect(await Watcher.countDocuments({ targetModel: 'Page', target: page._id })).toBe(0);
      // The rejected step leaves its rows as orphans (best-effort, D-1).
      expect(await Backlink.countDocuments({ $or: [{ page: page._id }, { fromPage: page._id }] })).toBe(2);
      // revisions / history-events aggregation is unaffected — no error surfaces.
      expect(await PageHistoryEvent.countDocuments({ page: page._id })).toBe(0);
    });

    test('deletePageWithMode deletes the Page and still runs backlinks, revisions, and history-events without throwing when only the watchers relation cleanup rejects', async () => {
      const page = await Page.createPage('/deletion-record/watchers-reject', 'body', user, { creation: creationFor(user) });
      await createHistoryEvent(page);
      await seedRelationFixtures(page);

      const watcherSpy = jest.spyOn(Watcher, 'removeByPageId').mockRejectedValueOnce(new Error('MARKER_WATCHER_CLEANUP_FAILURE'));

      try {
        await expect(
          deletePageWithMode(crowi, {
            pageId: page._id,
            path: page.path,
            actor: user._id,
            mode: 'internal_cleanup',
          }),
        ).resolves.toBeUndefined();
      } finally {
        watcherSpy.mockRestore();
      }

      expect(await Page.findById(page._id)).toBeNull();
      // backlinks step still ran despite the watchers rejection.
      expect(await Backlink.countDocuments({ $or: [{ page: page._id }, { fromPage: page._id }] })).toBe(0);
      // The rejected step leaves its rows as orphans (best-effort, D-1).
      expect(await Watcher.countDocuments({ targetModel: 'Page', target: page._id })).toBe(2);
      // revisions / history-events aggregation is unaffected — no error surfaces.
      expect(await PageHistoryEvent.countDocuments({ page: page._id })).toBe(0);
    });

    test('backlinks/watchers/like/seen rejections never appear in PageCleanupIncompleteError.steps, even when revisions/history-events also fail', async () => {
      const page = await Page.createPage('/deletion-record/relation-and-history-reject', 'body', user, { creation: creationFor(user) });
      await createHistoryEvent(page);
      await seedRelationFixtures(page);

      const backlinkSpy = jest.spyOn(Backlink, 'removeByPageIdForHardDelete').mockRejectedValueOnce(new Error('MARKER_BACKLINK_CLEANUP_FAILURE'));
      const watcherSpy = jest.spyOn(Watcher, 'removeByPageId').mockRejectedValueOnce(new Error('MARKER_WATCHER_CLEANUP_FAILURE'));
      const likeSpy = jest.spyOn(Like, 'removeByPageId').mockRejectedValueOnce(new Error('MARKER_LIKE_CLEANUP_FAILURE'));
      const seenSpy = jest.spyOn(Seen, 'removeByPageId').mockRejectedValueOnce(new Error('MARKER_SEEN_CLEANUP_FAILURE'));
      const historyEventSpy = jest.spyOn(PageHistoryEvent, 'deleteMany').mockImplementationOnce(
        () =>
          ({
            exec: () => Promise.reject(new Error('MARKER_HISTORY_EVENT_FAILURE')),
          }) as unknown as ReturnType<typeof PageHistoryEvent.deleteMany>,
      );

      try {
        const error = await deletePageWithMode(crowi, {
          pageId: page._id,
          path: page.path,
          actor: user._id,
          mode: 'internal_cleanup',
        }).catch((err) => err);

        expect(error).toBeInstanceOf(PageCleanupIncompleteError);
        expect((error as PageCleanupIncompleteError).steps).toEqual(['history-events']);
      } finally {
        backlinkSpy.mockRestore();
        watcherSpy.mockRestore();
        likeSpy.mockRestore();
        seenSpy.mockRestore();
        historyEventSpy.mockRestore();
      }

      expect(await Page.findById(page._id)).toBeNull();
    });
  });

  describe('cleanupDeletedPageRelations', () => {
    test("retires the deleted page's active share row and leaves other pages' rows alone", async () => {
      const Share = crowi.model('Share');
      const pageId = new Types.ObjectId();
      const otherPageId = new Types.ObjectId();
      await Share.create([
        { uuid: `share-${pageId}`, page: pageId, creator: user._id },
        { uuid: `share-${otherPageId}`, page: otherPageId, creator: user._id },
      ]);

      const result = await cleanupDeletedPageRelations(crowi, { pageId, done: [], record: async () => {} });

      expect(result).toEqual({ complete: true, failed: [] });
      const statusesOf = async (id: Types.ObjectId) => (await Share.collection.find({ page: id }).toArray()).map((row) => row.status);
      expect(await statusesOf(pageId)).toEqual(['inactive']);
      expect(await statusesOf(otherPageId)).toEqual(['active']);
    });
  });

  describe('Page deletion path', () => {
    test('excludes test sources but permits exactly one Page deletion call in the named deletion service', () => {
      const calls = listProductionSourceFiles(API_SOURCE_ROOT).flatMap(findPageDeletionCalls);

      expect(calls).toEqual([
        {
          file: ALLOWED_PAGE_DELETION_SITE,
          line: expect.any(Number),
          expression: 'Page.deleteOne',
        },
      ]);
    });

    test('completelyDeletePage forwards the user hard-delete mode and actor to the deletion service', async () => {
      const page = await Page.createPage('/deletion-record/model-path', 'body', user, { creation: creationFor(user) });

      await Page.completelyDeletePage(page, user, {
        deletion: { mode: 'user_hard_delete', actor: user._id },
      });

      expect(await PageDeletionRecord.countDocuments({ pageId: page._id, actor: user._id, mode: 'user_hard_delete' })).toBe(1);
    });
  });
});

// ---------------------------------------------------------------------------------------------
// RFC-0026 D: the permanent delete under the activation arm
// ---------------------------------------------------------------------------------------------

describe('permanent delete under the activation arm (RFC-0026 D) — AC-9 / AC-10', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const fixtures = require('src/test/authorization-fixtures') as typeof import('src/test/authorization-fixtures');
  const hierarchy = require('src/test/hierarchy-fixtures') as typeof import('src/test/hierarchy-fixtures');
  const policyModel = require('src/models/page-access-policy') as typeof import('src/models/page-access-policy');
  const deletionModule = require('./deletion') as typeof import('./deletion');
  const operations = require('src/service/page-access/authorization-operations') as typeof import('src/service/page-access/authorization-operations');
  const searchIndex = require('src/util/page-search-index') as typeof import('src/util/page-search-index');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const { binding, clearCollections, collectionOf, makeUser, newId, publishPolicy, resetNonRootPolicies } = fixtures;
  const { armOff, armOn, confirmationOf, planFor, randomTag, rawStub, readyPage, runHierarchyCommand } = hierarchy;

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
      'attachments',
      'pointeroperationgates' as never,
    );
    await resetNonRootPolicies();
  });

  const expireLeases = () => collectionOf('authorizationoperations').updateMany({ state: 'pending' }, { $set: { 'lease.until': new Date(0) } });
  const exists = async (id: Types.ObjectId) => (await collectionOf('pages').countDocuments({ _id: id })) > 0;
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
      authorizationPath: path,
    });
    return { id, head };
  };
  const bookmark = (pageId: Types.ObjectId) => collectionOf('bookmarks').insertOne({ page: pageId, user: alice._id, createdAt: new Date() });

  it('removes what names the deleted page own policy and what redirects into it, after a real move and trash, and leaves the re-pointed child', async () => {
    const tag = randomTag();
    const a = await anchorAt(`/hd-${tag}/a`, alice);
    const child = await readyPage(`/hd-${tag}/a/c`, alice, { head: a.head });
    await armOn('model');
    const move = await planFor({
      command: 'subtree-rename',
      actor: alice,
      pageId: a.id,
      oldPath: null,
      newPath: `/hd-${tag}/b`,
      includeDescendants: true,
      createRedirect: true,
      strategy: null,
    });
    expect(
      (
        await runHierarchyCommand({
          command: 'subtree-rename',
          actor: alice,
          pageId: a.id,
          newPath: `/hd-${tag}/b`,
          includeDescendants: true,
          createRedirect: true,
          ...confirmationOf(move),
        })
      ).kind,
    ).toBe('completed');
    const trash = await planFor({
      command: 'trash',
      actor: alice,
      pageId: a.id,
      oldPath: null,
      newPath: null,
      includeDescendants: false,
      createRedirect: true,
      strategy: null,
    });
    expect((await runHierarchyCommand({ command: 'trash', actor: alice, pageId: a.id, ...confirmationOf(trash) })).kind).toBe('completed');
    // What is left: the trashed anchor, the stubs it left at /a, /a/c and /b (all naming P), and /b/c re-pointed to the root.
    const root = await policyModel.readPolicyByScope(crowi, { kind: 'root' });
    expect(await collectionOf('pages').findOne({ _id: child._id })).toMatchObject({ path: `/hd-${tag}/b/c`, effectiveAccessPolicyId: root?._id });
    // One more stub, under another policy alice manages, redirects to one of those stubs: it goes too.
    const other = await anchorAt(`/hd-${tag}/other`, alice);
    const predecessor = await rawStub(`/hd-${tag}/older`, `/hd-${tag}/a`, { head: other.head, creator: alice._id });

    await bookmark(a.id);
    const deleted = await runHierarchyCommand({ command: 'hard-delete', actor: alice, pageId: a.id });
    expect(deleted.kind).toBe('completed');
    expect(await exists(a.id)).toBe(false);
    for (const path of [`/hd-${tag}/a`, `/hd-${tag}/a/c`, `/hd-${tag}/b`, `/hd-${tag}/older`]) expect(await collectionOf('pages').findOne({ path })).toBeNull();
    expect(await exists(predecessor)).toBe(false);
    expect(await collectionOf('pages').findOne({ _id: child._id })).toMatchObject({ path: `/hd-${tag}/b/c` });
    // Nothing names P any more, and nothing redirects to a deleted path.
    expect(await collectionOf('pages').countDocuments({ effectiveAccessPolicyId: a.head._id })).toBe(0);
    expect(await collectionOf('pages').countDocuments({ redirectTo: { $in: [`/trash/hd-${tag}/b`, `/hd-${tag}/a`, `/hd-${tag}/b`] } })).toBe(0);
    expect(await collectionOf('bookmarks').countDocuments({ page: a.id })).toBe(0);
    // The policy row itself is kept: nothing collects it.
    expect(await collectionOf('pageaccesspolicies').findOne({ _id: a.head._id })).not.toBeNull();
  });

  it('refuses with POLICY_IN_USE while a real or trashed Page still names the policy, and with 403 for a stub under a policy the actor cannot manage — writing nothing', async () => {
    const tag = randomTag();
    const a = await anchorAt(`/hd-${tag}/a`, alice);
    const live = await readyPage(`/hd-${tag}/elsewhere`, alice, { head: a.head });
    await armOn('model');
    await bookmark(a.id);
    const inUse = await runHierarchyCommand({ command: 'hard-delete', actor: alice, pageId: a.id });
    expect(inUse).toMatchObject({ kind: 'failed', code: 'policy-in-use' });
    await collectionOf('pages').updateOne({ _id: live._id }, { $set: { status: 'deleted', path: `/trash/hd-${tag}/elsewhere` } });
    expect(await runHierarchyCommand({ command: 'hard-delete', actor: alice, pageId: a.id })).toMatchObject({ kind: 'failed', code: 'policy-in-use' });
    await collectionOf('pages').deleteOne({ _id: live._id });

    // A stub redirecting into /a under a policy only bob manages: alice may not remove it.
    const bobs = await anchorAt(`/hd-${tag}/bobs`, bob);
    const foreignStub = await rawStub(`/hd-${tag}/link`, `/hd-${tag}/a`, { head: bobs.head, creator: bob._id });
    expect(await runHierarchyCommand({ command: 'hard-delete', actor: alice, pageId: a.id })).toEqual({ kind: 'refused', refusal: { status: 403 } });
    expect(await exists(a.id)).toBe(true);
    expect(await exists(foreignStub)).toBe(true);
    expect(await collectionOf('bookmarks').countDocuments({ page: a.id })).toBe(1);
    expect(await collectionOf('authorizationoperations').countDocuments({})).toBe(0);
    expect(await collectionOf('pagedeletionrecords').countDocuments({})).toBe(0);
  });

  it('refuses with POLICY_UNUSABLE while a Page that cannot be verified as a stub still names the policy — writing nothing', async () => {
    const tag = randomTag();
    const a = await anchorAt(`/hd-${tag}/a`, alice);
    const unverifiable = await rawStub(`/hd-${tag}/odd`, `/hd-${tag}/a`, { head: a.head, creator: alice._id });
    await collectionOf('pages').updateOne({ _id: unverifiable }, { $set: { collabLifecycleVersion: 'not-a-number' } });
    await armOn('model');
    await bookmark(a.id);
    expect(await runHierarchyCommand({ command: 'hard-delete', actor: alice, pageId: a.id })).toEqual({
      kind: 'refused',
      refusal: { status: 409, code: 'POLICY_UNUSABLE' },
    });
    expect(await exists(a.id)).toBe(true);
    expect(await exists(unverifiable)).toBe(true);
    expect(await collectionOf('bookmarks').countDocuments({ page: a.id })).toBe(1);
    expect(await collectionOf('authorizationoperations').countDocuments({})).toBe(0);
    expect(await collectionOf('pagedeletionrecords').countDocuments({})).toBe(0);
  });

  it('refuses a root whose base moved before the first mark with PAGE_TRANSITION_IN_PROGRESS, removing no stub and no row', async () => {
    const tag = randomTag();
    const page = await readyPage(`/hd-${tag}/a`, alice);
    const stub = await rawStub(`/hd-${tag}/old`, `/hd-${tag}/a`, { creator: alice._id });
    await armOn('legacy');
    await bookmark(page._id);
    const begin = operations.beginAuthorizationOperation;
    jest.spyOn(operations, 'beginAuthorizationOperation').mockImplementationOnce(async (c, input) => {
      // Someone edits the page between the request and the gate.
      await collectionOf('pages').updateOne({ _id: page._id }, { $set: { revision: newId() } });
      return begin(c, input);
    });
    const outcome = await runHierarchyCommand({ command: 'hard-delete', actor: alice, pageId: page._id });
    expect(outcome).toMatchObject({ kind: 'failed', code: 'page-transition-in-progress' });
    expect(await exists(page._id)).toBe(true);
    expect(await exists(stub)).toBe(true);
    expect(await collectionOf('bookmarks').countDocuments({ page: page._id })).toBe(1);
    expect(await collectionOf('pages').countDocuments({ accessPolicyTransition: { $ne: null } })).toBe(0);
  });

  it('resumes from every stop with the same owner — after a stub, with the root delete answer unknown — and never removes a row of a Page that may still exist', async () => {
    const tag = randomTag();
    const a = await anchorAt(`/hd-${tag}/a`, alice);
    const s1 = await rawStub(`/hd-${tag}/s1`, `/hd-${tag}/a`, { head: a.head, creator: alice._id });
    const s2 = await rawStub(`/hd-${tag}/s2`, `/hd-${tag}/s1`, { head: a.head, creator: alice._id });
    await armOn('model');
    await bookmark(a.id);
    const real = deletionModule.deletePageWithMode;
    let calls = 0;
    const spy = jest.spyOn(deletionModule, 'deletePageWithMode').mockImplementation(async (c, input, after) => {
      calls += 1;
      // The second stub delete is never answered; then the root delete is not answered either.
      if (calls === 2 || calls === 4) throw new Error('no answer');
      return real(c, input, after);
    });
    const key = hierarchy.hierarchyKey();
    await expect(runHierarchyCommand({ command: 'hard-delete', actor: alice, pageId: a.id, idempotencyKey: key })).rejects.toThrow('no answer');
    // One stub is gone, the root and its rows are untouched, and the remaining stub is hidden behind the marker.
    expect([await exists(s1), await exists(s2)].filter(Boolean)).toHaveLength(1);
    expect(await exists(a.id)).toBe(true);
    expect(await collectionOf('bookmarks').countDocuments({ page: a.id })).toBe(1);
    expect(await collectionOf('pages').countDocuments({ _id: { $in: [s1, s2] }, accessPolicyTransition: { $ne: null } })).toBe(1);

    await expireLeases();
    await expect(runHierarchyCommand({ command: 'hard-delete', actor: alice, pageId: a.id, idempotencyKey: key })).rejects.toThrow('no answer');
    // The stubs are both gone now; the root delete's answer was lost: nothing of the root's is removed yet.
    expect(await exists(s1)).toBe(false);
    expect(await exists(s2)).toBe(false);
    expect(await collectionOf('bookmarks').countDocuments({ page: a.id })).toBe(1);

    spy.mockImplementation(real);
    await expireLeases();
    expect((await runHierarchyCommand({ command: 'hard-delete', actor: alice, pageId: a.id, idempotencyKey: key })).kind).toBe('completed');
    expect(await exists(a.id)).toBe(false);
    expect(await collectionOf('bookmarks').countDocuments({ page: a.id })).toBe(0);
    expect(await collectionOf('pagedeletionrecords').countDocuments({ pageId: a.id })).toBe(1);
  });

  it('removes an attachment row only after its files are gone from storage, retries what failed, and finishes after a strict removal failure', async () => {
    const tag = randomTag();
    const page = await readyPage(`/hd-${tag}/a`, alice);
    await armOn('legacy');
    const attachment = await collectionOf('attachments').insertOne({
      page: page._id,
      creator: alice._id,
      filePath: `attachment/${page._id}/x.png`,
      fileName: 'x.png',
      fileFormat: 'image/png',
      createdAt: new Date(),
    });
    // More related rows than the operation limit: the cleanup never refuses over a row count.
    await collectionOf('bookmarks').insertMany(Array.from({ length: 4100 }, (_, i) => ({ page: page._id, user: newId(), createdAt: new Date(i) })));
    const storage = crowi.getPlugins().active.storage;
    const remove = jest.spyOn(storage, 'delete').mockRejectedValue(new Error('storage down'));
    const strict = jest.spyOn(searchIndex, 'indexPageInSearchByIdStrict').mockResolvedValue({ ok: false, reason: 'SEARCH_INDEX_REMOVE_FAILED' });
    const key = hierarchy.hierarchyKey();
    expect((await runHierarchyCommand({ command: 'hard-delete', actor: alice, pageId: page._id, idempotencyKey: key })).kind).toBe('pending');
    expect(await exists(page._id)).toBe(false);
    expect(await collectionOf('attachments').countDocuments({ _id: attachment.insertedId })).toBe(1);
    expect(await collectionOf('bookmarks').countDocuments({ page: page._id })).toBe(0);

    remove.mockResolvedValue(undefined);
    await expireLeases();
    expect((await runHierarchyCommand({ command: 'hard-delete', actor: alice, pageId: page._id, idempotencyKey: key })).kind).toBe('pending');
    expect(await collectionOf('attachments').countDocuments({ _id: attachment.insertedId })).toBe(0);

    strict.mockResolvedValue({ ok: true });
    await expireLeases();
    expect((await runHierarchyCommand({ command: 'hard-delete', actor: alice, pageId: page._id, idempotencyKey: key })).kind).toBe('completed');
  });

  it('AC-10: resumes the cleanup from the operation after the record was erased, and never writes the erased record again', async () => {
    const tag = randomTag();
    const page = await readyPage(`/hd-${tag}/a`, alice);
    await armOn('legacy');
    const strict = jest.spyOn(searchIndex, 'indexPageInSearchByIdStrict').mockResolvedValue({ ok: false, reason: 'SEARCH_INDEX_REMOVE_FAILED' });
    const key = hierarchy.hierarchyKey();
    expect((await runHierarchyCommand({ command: 'hard-delete', actor: alice, pageId: page._id, idempotencyKey: key })).kind).toBe('pending');
    const record = await collectionOf('pagedeletionrecords').findOne({ pageId: page._id });
    expect(record).toMatchObject({ mode: 'user_hard_delete', path: `/hd-${tag}/a` });
    await deletionModule.erasePageDeletionRecords(crowi, { actorId: String(alice._id), selector: { recordId: String(record?._id) } });

    strict.mockResolvedValue({ ok: true });
    await expireLeases();
    expect((await runHierarchyCommand({ command: 'hard-delete', actor: alice, pageId: page._id, idempotencyKey: key })).kind).toBe('completed');
    expect(await collectionOf('pagedeletionrecords').countDocuments({ pageId: page._id })).toBe(0);
  });
});

describe('arm offのfilterとjointのexact filterがsite writer経由で削除、zero matchのreadback、record・cleanupの順序不変', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const mongoose = require('mongoose') as typeof import('mongoose');
  const fixtures = require('src/test/authorization-fixtures') as typeof import('src/test/authorization-fixtures');
  const hierarchy = require('src/test/hierarchy-fixtures') as typeof import('src/test/hierarchy-fixtures');
  const boundary = require('src/models/page-write-boundary') as typeof import('src/models/page-write-boundary');
  const policyModel = require('src/models/page-access-policy') as typeof import('src/models/page-access-policy');
  const deletionModule = require('./deletion') as typeof import('./deletion');
  /* eslint-enable @typescript-eslint/no-require-imports */
  let alice: { _id: Types.ObjectId };

  beforeEach(async () => {
    alice = await fixtures.makeUser(crowi);
  });

  afterEach(async () => {
    boundary.setPageWriteBoundaryMode(crowi, 'compatibility');
    jest.restoreAllMocks();
    await hierarchy.armOff();
    await fixtures.collectionOf('pages').deleteMany({ path: { $regex: '^/ac34-del' } });
  });

  /** Every delete the raw Model receives, with the order of the record write, the delete and the Revision cleanup. */
  function watch() {
    const order: string[] = [];
    const filters: Record<string, unknown>[] = [];
    const raw = mongoose.model('Page');
    const realDelete = raw.deleteOne.bind(raw);
    jest.spyOn(raw, 'deleteOne').mockImplementation(((filter: Record<string, unknown>) => {
      order.push('delete');
      filters.push(filter);
      return realDelete(filter as never);
    }) as never);
    const Record = crowi.model('PageDeletionRecord');
    const realCreate = Record.create.bind(Record);
    jest.spyOn(Record, 'create').mockImplementation(((...args: unknown[]) => {
      order.push('record');
      return (realCreate as (...a: unknown[]) => unknown)(...args);
    }) as never);
    const Revision = crowi.model('Revision');
    const realCleanup = Revision.removeRevisionsByPageId.bind(Revision);
    jest.spyOn(Revision, 'removeRevisionsByPageId').mockImplementation(async (id) => {
      order.push('revisions');
      return realCleanup(id);
    });
    return { order, filters };
  }

  it('deletes with the arm-off filter through the deletion site, the record before and the cleanup after, and reads back a row already gone', async () => {
    const page = await hierarchy.readyPage(`/ac34-del-${hierarchy.randomTag()}`, alice);
    const held = await hierarchy.readyPage(`/ac34-del-held-${hierarchy.randomTag()}`, alice);
    boundary.setPageWriteBoundaryMode(crowi, 'closed');
    const { order, filters } = watch();
    const input = { pageId: page._id, path: page.path, actor: alice._id, mode: 'user_hard_delete' as const };
    await deletionModule.deletePageWithMode(crowi, input);
    expect(filters).toEqual([{ _id: page._id, accessPolicyTransition: null, historyTransition: null }]);
    expect(order).toEqual(['record', 'delete', 'revisions']);
    expect(await fixtures.collectionOf('pages').countDocuments({ _id: page._id })).toBe(0);

    // The same delete again matches nothing; the readback finds the row gone and adopts it.
    await expect(deletionModule.deletePageWithMode(crowi, { ...input, mode: 'internal_cleanup' })).resolves.toBeUndefined();

    // A row another transition holds is not deleted, and the readback says so.
    await fixtures.collectionOf('pages').updateOne({ _id: held._id }, { $set: { historyTransition: { operationId: fixtures.newId() } } });
    await expect(deletionModule.deletePageWithMode(crowi, { ...input, pageId: held._id, path: held.path, mode: 'internal_cleanup' })).rejects.toThrow(
      'being moved',
    );
    expect(await fixtures.collectionOf('pages').countDocuments({ _id: held._id })).toBe(1);
  });

  it('deletes a joint path operation row with the exact marker filter through the same site', async () => {
    const root = await policyModel.readPolicyByScope(crowi, { kind: 'root' });
    const page = await hierarchy.readyPage(`/ac34-del-joint-${hierarchy.randomTag()}`, alice, { head: root });
    await hierarchy.armOn('model');
    boundary.setPageWriteBoundaryMode(crowi, 'closed');
    const { filters } = watch();
    expect((await hierarchy.runHierarchyCommand({ command: 'hard-delete', actor: alice, pageId: page._id })).kind).toBe('completed');
    const joint = filters.find((filter) => String(filter._id) === String(page._id));
    expect(joint).toMatchObject({
      _id: page._id,
      historyTransition: null,
      'accessPolicyTransition.operationId': expect.anything(),
      'accessPolicyTransition.fence': expect.any(String),
      'accessPolicyTransition.kind': expect.any(String),
      accessGeneration: expect.any(Number),
      path: page.path,
    });
    expect(joint).not.toHaveProperty('accessPolicyTransition');
    expect(await fixtures.collectionOf('pages').countDocuments({ _id: page._id })).toBe(0);
  });
});

describe('read state of a deleted page', () => {
  let user: UserDocument;

  beforeAll(async () => {
    [user] = await Fixture.generate('User', [{ name: 'Read Deleter', username: 'read-deleter', email: 'read-deleter@example.com' }]);
  });

  const rows = (pageId: Types.ObjectId) => crowi.model('PageRead').countDocuments({ page: pageId });
  const mark = (pageId: Types.ObjectId, userId: Types.ObjectId = user._id) =>
    crowi.model('PageRead').create({ user: userId, page: pageId, lastReadRevisionId: new Types.ObjectId(), readAt: new Date() });

  it('removes the rows when a page is deleted for good, by either path', async () => {
    const [page] = await Fixture.generate('Page', [{ path: '/read-state-deletion', creator: user }]);
    await mark(page._id);
    await deletePageWithMode(crowi, { pageId: page._id, path: page.path, mode: 'internal_cleanup', actor: user._id });
    expect(await rows(page._id)).toBe(0);

    const joint = new Types.ObjectId();
    await mark(joint);
    await cleanupDeletedPageRelations(crowi, { pageId: joint, done: [], record: async () => {} });
    expect(await rows(joint)).toBe(0);
  });

  it('keeps them when the user is deleted', async () => {
    const [leaving] = await Fixture.generate('User', [{ name: 'Leaving', username: 'read-leaving', email: 'read-leaving@example.com' }]);
    const pageId = new Types.ObjectId();
    await mark(pageId, leaving._id);
    await new Promise<void>((resolve, reject) => leaving.statusDelete((err) => (err ? reject(err) : resolve())));
    expect(await rows(pageId)).toBe(1);
  });
});
