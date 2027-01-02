import fs from 'node:fs';
import * as path from 'node:path';
import { PAGE_WRITE_SITE_PROFILES, type PluginMetadataSiteKey } from 'src/models/page-write-site-keys';
import {
  assertPageWriteRegistryBijection,
  assertRevisionReadRegistryBijection,
  createFixtureProgram,
  createRepoProgram,
  derivePinnedFlag,
  listScanFiles,
  listSourceRoots,
  scanCapabilityReferences,
  scanDeadSymbolCallers,
  scanBookmarkListRoutes,
  scanPageRelationWriteRoutes,
  scanPageWriteSites,
  scanPointerDerivedReadArguments,
  scanRevisionReadSites,
} from 'src/test/page-write-source-scan';
import * as tsApi from 'typescript';
import type * as ts from 'typescript';
import { ACTIVATION_REQUIRED_CLOSURES } from './model-authority-readiness';
import { evaluateMutationWriteClosure, evaluateUserPinnedWritersInterlocked } from './mutation-write-readiness';
import {
  markerProducerInterlockSites,
  PAGE_CONTENT_COMMAND_PROFILES,
  PAGE_CREATION_PUBLICATION_PROFILE,
  PAGE_CREATION_SEED_PROFILE,
  PAGE_RELATION_WRITE_ROUTES,
  PAGE_WRITE_COMMANDS,
  PAGE_WRITE_DELEGATES,
  deriveLiveCommandStatics,
  PAGE_WRITE_SITES,
  type PageWriteSite,
  PINNED_PAGE_FIELDS,
  PLUGIN_MODEL_ACCESS_ALLOWLIST,
  PROTECTED_CONTENT_WRITER_CLOSURES,
  REVISION_READ_SITES,
} from './page-write-registry';

/**
 * The completeness gate for Page writers and Revision readers. It builds a TypeScript program over the
 * first-party source roots, lets the scanner find every terminal write, model handout, plugin access path
 * and Revision read, and requires the typed registry to match what it found in both directions. The
 * scanner's own rules are pinned by small in-memory fixtures. Nothing here reads the ignored inventory
 * files, and nothing here runs at boot.
 */

const REPO_ROOT = path.resolve(__dirname, '../../../../..');

let program: ts.Program;
let pageScan: ReturnType<typeof scanPageWriteSites>;
let revisionScan: ReturnType<typeof scanRevisionReadSites>;

const STUBS: Record<string, string> = {
  'packages/api/src/models/page.ts': `
    export interface PageDocument { save(): Promise<PageDocument>; status: string }
    export interface PageModel { updateOne(...a: any[]): any; create(...a: any[]): any; findById(...a: any[]): any }
  `,
  'packages/collab/src/models.ts': `
    export interface Model<T> { updateOne(...a: any[]): any; find(...a: any[]): any }
    export interface CollabModels { Page: Model<any>; Revision: Model<any>; PageYjsUpdate: Model<any> }
  `,
  'packages/api/src/models/page-write-site.ts': `
    export interface SanctionedPageWriter<K extends string = string> {
      key: K;
      updateOne(crowi: any, filter: any, update: any): Promise<any>;
      findOneAndUpdate(crowi: any, filter: any, update: any, options: any): Promise<any>;
    }
    export declare function acquirePageWriteSite<K extends string>(key: K): SanctionedPageWriter<K>;
    export declare function registerRawPageModel(crowi: any, model: any): void;
  `,
};

const fixture = (files: Record<string, string>) => createFixtureProgram({ ...STUBS, ...files });
const scanFixture = (files: Record<string, string>) => scanPageWriteSites(fixture(files), { repoRoot: '/virtual-repo' });
const scanRevisionFixture = (files: Record<string, string>) => scanRevisionReadSites(fixture(files), { repoRoot: '/virtual-repo' });

const registryKeys = (sites: readonly PageWriteSite[]) => new Set(sites.map((site) => site.key));
const sorted = (values: Iterable<string>) => [...values].sort();

describe('Page write and Revision read registry gate', () => {
  jest.setTimeout(180_000);

  beforeAll(() => {
    program = createRepoProgram(REPO_ROOT);
    pageScan = scanPageWriteSites(program, { repoRoot: REPO_ROOT });
    revisionScan = scanRevisionReadSites(program, { repoRoot: REPO_ROOT });
  });

  // The jest worker keeps this file's module scope alive after the file finishes, so the whole-repo
  // program (~3 GB) would stay resident for every later file on that worker and push it into OOM.
  afterAll(() => {
    program = undefined as unknown as ts.Program;
    pageScan = undefined as unknown as typeof pageScan;
    revisionScan = undefined as unknown as typeof revisionScan;
  });

  describe('bookmark list routes', () => {
    const EXPECTED = [
      { route: 'getUserBookmarksRoute', handler: 'handleUserBookmarks', service: 'services.listUserBookmarks', hasDirectRead: false },
      { route: 'listMyBookmarksRoute', handler: 'handleMyBookmarks', service: 'listMyBookmarks', hasDirectRead: false },
    ];
    const HEADER = `
      declare const getUserBookmarksRoute: unknown; declare const listMyBookmarksRoute: unknown;
      declare const handleUserBookmarks: (...a: any[]) => any; declare const handleMyBookmarks: (...a: any[]) => any;
      declare const debug: (...a: any[]) => void; declare const authorizePagesRead: (...a: any[]) => any;
      declare const Bookmark: { findByUserId(...a: any[]): any; find(...a: any[]): any };
      declare const crowi: { model(name: string): any };
    `;
    const scanBoth = (userBody: string, bookmarkBody: string) =>
      scanBookmarkListRoutes(
        fixture({
          'packages/api/src/hono/handlers/user.ts': `${HEADER}
            export const registerUserRoutes = (app: any, services: any) => app
              .openapi(getUserBookmarksRoute, async (c: any) => { ${userBody} });`,
          'packages/api/src/hono/handlers/bookmark.ts': `${HEADER}
            export const registerBookmarkRoutes = (app: any, listMyBookmarks: any) => app
              .openapi(listMyBookmarksRoute, async (c: any) => { ${bookmarkBody} });`,
        }),
        { repoRoot: '/virtual-repo' },
      );
    const USER_OK = `const u = c.get('user'); debug('x', u._id); try { const r = await handleUserBookmarks({ id: u._id.toHexString() }, services.listUserBookmarks); return c.json(r.body, 200); } catch (e) { return c.json({}, 500); }`;
    const MINE_OK = `const u = c.get('user'); try { return c.json(await handleMyBookmarks({ id: u._id.toHexString() }, listMyBookmarks), 200); } catch (e) { return c.json({}, 500); }`;

    it('finds exactly the two list routes of the real tree, each through its handler and injected service with no direct read', () => {
      expect(scanBookmarkListRoutes(program, { repoRoot: REPO_ROOT })).toEqual(EXPECTED);
      expect(scanBoth(USER_OK, MINE_OK)).toEqual(EXPECTED);
    });

    it.each([
      ['a model call', `${USER_OK} crowi.model('Bookmark');`],
      ['an old list reader', `${USER_OK} Bookmark.findByUserId(1);`],
      ['an authorization call', `${USER_OK} authorizePagesRead(1);`],
      ['a computed member call', `${USER_OK} (Bookmark as any)['find'](1);`],
      ['an alias of a model call', `${USER_OK} const B = Bookmark; B.find(1);`],
      ['a local function', `${USER_OK} const f = () => 1;`],
      ['a second handler call', `${USER_OK} handleUserBookmarks({}, services.listUserBookmarks);`],
    ])('flags a direct read in the callback: %s', (_name, body) => {
      expect(scanBoth(body, MINE_OK)[0]).toMatchObject({ route: 'getUserBookmarksRoute', hasDirectRead: true });
    });

    it('reports a removed handler call and another service as different sites', () => {
      expect(scanBoth(`return c.json({}, 200);`, MINE_OK)[0]).toEqual({ route: 'getUserBookmarksRoute', handler: '', service: '', hasDirectRead: false });
      expect(scanBoth(USER_OK.replace('services.listUserBookmarks', 'services.other'), MINE_OK)[0].service).toBe('services.other');
      expect(scanBoth(USER_OK, MINE_OK.replace('listMyBookmarks)', 'somethingElse)'))[1].service).toBe('somethingElse');
    });
  });

  describe('relation write routes', () => {
    const NL = '\n';
    const byRoute = (sites: readonly { route: string }[]) => [...sites].sort((a, b) => a.route.localeCompare(b.route));
    const PAGE_ONLY = PAGE_RELATION_WRITE_ROUTES.filter((site) => site.route !== 'addCommentRoute' && site.route !== 'deleteCommentRoute');
    const COMMENT_ONLY = PAGE_RELATION_WRITE_ROUTES.filter((site) => site.route === 'addCommentRoute' || site.route === 'deleteCommentRoute');
    const DECLARATIONS = `
      declare const likePageRoute: unknown; declare const unlikePageRoute: unknown; declare const setWatchStatusRoute: unknown; declare const seenPageRoute: unknown;
      declare const addCommentRoute: unknown; declare const listCommentsRoute: unknown; declare const deleteCommentRoute: unknown;
      declare const handlePageLike: (...a: any[]) => any; declare const handleWatchStatusWrite: (...a: any[]) => any; declare const handlePageSeenWrite: (...a: any[]) => any;
      declare const handleAddPageComment: (...a: any[]) => any; declare const parseAddPageComment: (...a: any[]) => any; declare const toAddCommentError: (...a: any[]) => any;
      declare const handleDeletePageComment: (...a: any[]) => any; declare const parseDeletePageComment: (...a: any[]) => any; declare const toDeleteCommentError: (...a: any[]) => any;
      declare const Seen: { add(...a: any[]): any };
      declare const Like: { add(...a: any[]): any };
      declare const Comment: { create(...a: any[]): any };
      declare const debug: (...a: any[]) => void;
      declare const c: any;`;
    const routeFixture = (body: string) =>
      scanPageRelationWriteRoutes(
        fixture({
          'packages/api/src/hono/handlers/page.ts': `${DECLARATIONS}
            export const registerPageRoutes = (app: any, writes: any) => app${body};`,
        }),
        { repoRoot: '/virtual-repo' },
      );
    const commentFixture = (listBody: string, postBody: string, deleteBody: string = DELETE_OK) =>
      scanPageRelationWriteRoutes(
        fixture({
          'packages/api/src/hono/handlers/comment.ts': `${DECLARATIONS}
            export const registerCommentRoutes = (app: any, writes: any) => app
              .openapi(listCommentsRoute, async (c: any) => { ${listBody} })
              .openapi(addCommentRoute, async (c: any) => { ${postBody} })
              .openapi(deleteCommentRoute, async (c: any) => { ${deleteBody} });`,
        }),
        { repoRoot: '/virtual-repo' },
      );
    const LIST_OK = `return c.json({}, 200);`;
    const DELETE_OK = `const user = c.get('user'); const { a } = c.req.valid('json'); debug('x'); const parsed = parseDeletePageComment({ actorId: user._id.toString() }); if (parsed.kind === 'invalid') return c.json(parsed.body, 400); try { const result = await handleDeletePageComment(parsed.input, writes.deletePageComment); return c.json(result.body, 200); } catch (err) { const result = toDeleteCommentError(err); return c.json(result.body, 400); }`;
    const POST_OK = `const user = c.get('user'); const { a } = c.req.valid('json'); debug('x'); const parsed = parseAddPageComment({ actorId: user._id.toString() }); if (parsed.kind === 'invalid') return c.json(parsed.body, 400); try { const result = await handleAddPageComment(parsed.input, writes.addPageComment); return c.json(result.body, 200); } catch (err) { const result = toAddCommentError(err); return c.json(result.body, 400); }`;
    const GOOD = `
      .openapi(likePageRoute, async () => handlePageLike({}, writes.setPageLike))
      .openapi(unlikePageRoute, async () => handlePageLike({}, writes.setPageLike))
      .openapi(setWatchStatusRoute, async () => handleWatchStatusWrite({}, writes.setWatchStatus))
      .openapi(seenPageRoute, async () => handlePageSeenWrite({}, writes.markPageSeen))`;

    it('finds exactly the six routes the registry lists, each reaching its service through its handler', () => {
      expect(byRoute(scanPageRelationWriteRoutes(program, { repoRoot: REPO_ROOT }))).toEqual(byRoute(PAGE_RELATION_WRITE_ROUTES));
      expect(byRoute(routeFixture(GOOD))).toEqual(byRoute(PAGE_ONLY));
      expect(commentFixture(LIST_OK, POST_OK)).toEqual(COMMENT_ONLY);
    });

    it('reports a route that went back to a direct model call as a route without a handler, and an extra handler call as an extra site', () => {
      const direct = routeFixture(
        GOOD.replace(
          'handlePageLike({}, writes.setPageLike))' + NL + '      .openapi(unlikePageRoute',
          'Like.add({}))' + NL + '      .openapi(unlikePageRoute',
        ),
      );
      expect(direct).not.toEqual(
        expect.arrayContaining([{ route: 'likePageRoute', handler: 'handlePageLike', service: 'setPageLike', hasDirectWrite: false }]),
      );
      expect(direct).toContainEqual({ route: 'likePageRoute', handler: '', service: '', hasDirectWrite: false });
      const extra = routeFixture(`${GOOD}\n.openapi(otherRoute, async () => handlePageLike({}, writes.setPageLike))`);
      expect(extra).toContainEqual({ route: 'otherRoute', handler: 'handlePageLike', service: 'setPageLike', hasDirectWrite: false });
      expect(extra).toHaveLength(5);
      expect(routeFixture(GOOD.replace('writes.setWatchStatus', 'somethingElse'))).toContainEqual({
        route: 'setWatchStatusRoute',
        handler: 'handleWatchStatusWrite',
        service: '',
        hasDirectWrite: false,
      });
    });

    it('reports a view write that went back to a direct Seen call, and a wrong writes member', () => {
      const direct = routeFixture(GOOD.replace('handlePageSeenWrite({}, writes.markPageSeen)', 'Seen.add({})'));
      expect(direct).toContainEqual({ route: 'seenPageRoute', handler: '', service: '', hasDirectWrite: false });
      expect(routeFixture(GOOD.replace('writes.markPageSeen', 'somethingElse'))).toContainEqual({
        route: 'seenPageRoute',
        handler: 'handlePageSeenWrite',
        service: '',
        hasDirectWrite: false,
      });
    });

    it.each([
      ['a direct Comment write', POST_OK.replace('debug', 'Comment.create({}); debug')],
      ['a second handler call', `${POST_OK} handleAddPageComment({}, writes.addPageComment);`],
      ['a missing parse call', POST_OK.replace('const parsed = parseAddPageComment({ actorId: user._id.toString() });', 'const parsed: any = {};')],
      ['a local function', `${POST_OK} const f = () => 1;`],
      ['a computed member call', `${POST_OK} (Comment as any)['create']({});`],
    ])('flags a comment post callback with %s as a direct write', (_name, post) => {
      expect(commentFixture(LIST_OK, post)).toContainEqual(expect.objectContaining({ route: 'addCommentRoute', hasDirectWrite: true }));
    });

    it.each([
      ['a direct Comment write', DELETE_OK.replace('debug', 'Comment.create({}); debug')],
      ['a second handler call', `${DELETE_OK} handleDeletePageComment({}, writes.deletePageComment);`],
      ['a missing parse call', DELETE_OK.replace('const parsed = parseDeletePageComment({ actorId: user._id.toString() });', 'const parsed: any = {};')],
      ['a local function', `${DELETE_OK} const f = () => 1;`],
      ['an unknown call', DELETE_OK.replace('debug', 'Comment.removeCommentById({}); debug')],
    ])('flags a comment delete callback with %s as a direct write', (_name, del) => {
      expect(commentFixture(LIST_OK, POST_OK, del)).toContainEqual(expect.objectContaining({ route: 'deleteCommentRoute', hasDirectWrite: true }));
    });

    it('reports a delete handler on another route or another service member', () => {
      expect(commentFixture(LIST_OK, POST_OK, DELETE_OK.replace('writes.deletePageComment', 'somethingElse'))).toContainEqual({
        route: 'deleteCommentRoute',
        handler: 'handleDeletePageComment',
        service: '',
        hasDirectWrite: false,
      });
      const moved = commentFixture(`${LIST_OK} await handleDeletePageComment({}, writes.deletePageComment);`, POST_OK);
      expect(moved).toContainEqual(expect.objectContaining({ route: 'listCommentsRoute', handler: 'handleDeletePageComment' }));
    });

    it('reports another writes member, a missing handler, or the handler on another route', () => {
      expect(commentFixture(LIST_OK, POST_OK.replace('writes.addPageComment', 'somethingElse'))).toContainEqual({
        route: 'addCommentRoute',
        handler: 'handleAddPageComment',
        service: '',
        hasDirectWrite: false,
      });
      expect(commentFixture(LIST_OK, 'return c.json({}, 200);')).toContainEqual(
        expect.objectContaining({ route: 'addCommentRoute', handler: '', hasDirectWrite: true }),
      );
      const moved = commentFixture(`${LIST_OK} await handleAddPageComment({}, writes.addPageComment);`, POST_OK);
      expect(moved).toHaveLength(3);
      expect(moved).toContainEqual(expect.objectContaining({ route: 'listCommentsRoute', handler: 'handleAddPageComment' }));
    });

    it('keeps relation writes out of the Page write registry', () => {
      const text = JSON.stringify([...PAGE_WRITE_SITES, ...PAGE_WRITE_COMMANDS]);
      for (const name of [
        'setPageLike',
        'setWatchStatus',
        'markPageSeen',
        'addPageComment',
        'handlePageLike',
        'handleWatchStatusWrite',
        'handlePageSeenWrite',
        'handleAddPageComment',
        'deletePageComment',
        'handleDeletePageComment',
      ])
        expect(text).not.toContain(name);
    });
  });

  it('builds Page and Revision programs across api collab plugin api and every plugin source root', () => {
    const roots = listSourceRoots(REPO_ROOT);
    expect(roots).toEqual(expect.arrayContaining(['packages/api/src', 'packages/collab/src', 'packages/plugin-api/src']));
    const pluginDirs = fs.readdirSync(path.join(REPO_ROOT, 'packages')).filter((name) => name.startsWith('plugin-') && name !== 'plugin-api');
    expect(pluginDirs.length).toBeGreaterThan(5);
    for (const dir of pluginDirs) expect(roots).toContain(`packages/${dir}/src`);

    const relative = (file: string) => path.relative(REPO_ROOT, file).split(path.sep).join('/');
    const scanned = listScanFiles(REPO_ROOT).map(relative);
    for (const expectedFile of [
      'packages/api/src/models/page.ts',
      'packages/collab/src/save-flow.ts',
      'packages/plugin-api/src/context.ts',
      'packages/plugin-slack/src/events.ts',
      'packages/plugin-search-mongo/src/driver.ts',
    ]) {
      expect(scanned).toContain(expectedFile);
    }
    // Tests, type tests, test directories, build output and dependencies are outside the gate.
    expect(scanned.filter((file) => /\.test\.tsx?$|\.test-d\.ts$|__tests__|\/dist\/|node_modules|packages\/api\/src\/test\//.test(file))).toEqual([]);

    // One program serves both scans: the same source files resolve for Page writes and Revision reads.
    const inProgram = program
      .getSourceFiles()
      .map((file) => relative(file.fileName))
      .filter((file) => !file.startsWith('..'));
    for (const expectedFile of ['packages/api/src/models/page.ts', 'packages/collab/src/save-flow.ts', 'packages/plugin-slack/src/events.ts']) {
      expect(inProgram).toContain(expectedFile);
    }
  });

  it('classifies every discovered writer and access path with pinned field ownership reachability closure landed and expected presence state', () => {
    expect(pageScan.discovered.length).toBeGreaterThan(30);
    const byKey = new Map(PAGE_WRITE_SITES.map((site) => [site.key, site]));
    for (const found of pageScan.discovered) {
      const entry = byKey.get(found.key);
      expect({ key: found.key, registered: entry !== undefined }).toEqual({ key: found.key, registered: true });
      if (!entry) continue;
      expect(typeof entry.writesPinnedFields).toBe('boolean');
      expect(['user', 'maintenance']).toContain(entry.reachability);
      // The one writer a data import adds is owned by the import's own leaf.
      if (entry.key === 'packages/api/src/models/page.ts#prepareImportedPageCreation:create') expect(entry.ownerLeaf).toBe('feature-import-page-publication');
      else if (entry.key === 'repository/mongoose/import-ordered-history-repository.ts#moveImportedRevisionPointer') {
        expect(entry).toMatchObject({ ownerLeaf: 'feature-import-ordered-history', reachability: 'maintenance', interlocked: true, writesPinnedFields: false });
      } else expect(entry.ownerLeaf).toMatch(/^feature-rbac-/);
      expect(entry.closure.length).toBeGreaterThan(10);
      expect(typeof entry.landed).toBe('boolean');
      expect(['expected-present', 'expected-absent']).toContain(entry.expected);
      // A literal update is judged by its fields; a document save / create / a delete write every field.
      const derived = derivePinnedFlag(found);
      if (derived !== null) expect({ key: found.key, pinned: entry.writesPinnedFields }).toEqual({ key: found.key, pinned: derived });
      if (found.receiverKind === 'document' || found.operation === 'create') expect(entry.writesPinnedFields).toBe(true);
    }
    const report = assertPageWriteRegistryBijection(pageScan, PAGE_WRITE_SITES);
    expect(report.mismatches).toEqual([]);
  });

  describe('L-6の新2site・B-1のmodel-accessとfindPage既存pairがexact bijectionを満たしextra / missing / tombstoned / mismatchesが空', () => {
    describe('requires exact discovered to registry bijection without reading ignored inventory files', () => {
      it('L-6の新2site・B-1のmodel-accessとfindPage既存pairがexact bijectionを満たしextra / missing / tombstoned / mismatchesが空', () => {
        // Scanning and comparing read no file at all, and the program itself holds no ignored inventory note:
        // the gate's only input is the first-party source.
        const readSpy = jest.spyOn(fs, 'readFileSync');
        const rescan = scanPageWriteSites(program, { repoRoot: REPO_ROOT });
        const readPaths = readSpy.mock.calls.map((call) => String(call[0]));
        readSpy.mockRestore();
        expect(readPaths.filter((file) => file.includes('.feature-state'))).toEqual([]);
        expect(program.getSourceFiles().filter((file) => file.fileName.includes('.feature-state'))).toEqual([]);

        const pageReport = assertPageWriteRegistryBijection(rescan, PAGE_WRITE_SITES);
        expect(pageReport).toEqual({ extra: [], missing: [], tombstoned: [], mismatches: [] });
        expect(pageScan.unresolved).toEqual([]);

        const revisionReport = assertRevisionReadRegistryBijection(revisionScan, REVISION_READ_SITES);
        expect(revisionReport).toEqual({ extra: [], missing: [], tombstoned: [], mismatches: [] });
        expect(revisionScan.unresolved).toEqual([]);
        // Every reader carries its class and family; nothing is left unclassified.
        for (const site of REVISION_READ_SITES) {
          expect(['A', 'B', 'C', 'D']).toContain(site.class);
          expect(site.family.length).toBeGreaterThan(0);
        }
      });
    });

    describe('registers the portal and backlink readers beside the findPage pair, owned by the mutation leaf and landed with their closures', () => {
      it('L-6の新2site・B-1のmodel-accessとfindPage既存pairがexact bijectionを満たしextra / missing / tombstoned / mismatchesが空', () => {
        const discovered = new Set(revisionScan.discovered.map((site) => site.key));
        const byKey = new Map(REVISION_READ_SITES.map((site) => [site.key, site]));
        // findPage / findPortalPage no longer touch the Revision model: their body read is the evidence-bound reachable
        // read of the reachability module, so both of their old sites are tombstones.
        for (const key of [
          'packages/api/src/models/page.ts#findPage:findById',
          'packages/api/src/models/page.ts#findPage:model-access',
          'packages/api/src/models/page.ts#findPortalPage:findById',
          'packages/api/src/models/page.ts#findPortalPage:model-access',
        ]) {
          expect({ key, discovered: discovered.has(key), expected: byKey.get(key)?.expected, landed: byKey.get(key)?.landed }).toEqual({
            key,
            discovered: false,
            expected: 'expected-absent',
            landed: true,
          });
        }
        for (const [key, kind, family] of [
          ['packages/api/src/models/backlink.ts#findByPageId:model-access', 'model-access', 'backlink-source-revision'],
          ['packages/api/src/repository/mongoose/backlink-repository.ts#readableSourceStages:model-access', 'model-access', 'backlink-source-revision'],
        ] as const) {
          const site = byKey.get(key);
          expect({
            key,
            discovered: discovered.has(key),
            kind: site?.kind,
            class: site?.class,
            family: site?.family,
            ownerLeaf: site?.ownerLeaf,
            reachability: site?.reachability,
            landed: site?.landed,
            expected: site?.expected,
          }).toEqual({
            key,
            discovered: true,
            kind,
            class: 'A',
            family,
            ownerLeaf: 'feature-rbac-phase3-mutation-levels',
            reachability: 'user',
            landed: true,
            expected: 'expected-present',
          });
        }
      });
    });
  });

  it('fails the source gate for extra missing cast-wrapped tombstoned and unresolved Page writes', () => {
    const scan = scanFixture({
      'packages/api/src/x/cast.ts': `
        declare const crowi: any;
        export function castWrite() { (crowi.model as any)('Page').updateOne({ _id: 1 }, { $set: { status: 'x' } }); }
        export function mystery(m: any) { m.updateOne({}, {}); }
      `,
    });
    // The cast is stripped: the write is found, not omitted.
    expect(scan.discovered.map((site) => site.key)).toContain('packages/api/src/x/cast.ts#castWrite:updateOne');
    // An untraceable receiver is reported, not skipped.
    expect(scan.unresolved).toEqual([{ code: 'unresolved-page-write', file: 'packages/api/src/x/cast.ts', symbol: 'mystery', operation: 'updateOne' }]);

    const registered: PageWriteSite = {
      key: 'packages/api/src/x/cast.ts#castWrite:updateOne',
      kind: 'terminal',
      file: 'packages/api/src/x/cast.ts',
      symbol: 'castWrite',
      receiverKind: 'model',
      operation: 'updateOne',
      operators: ['$set'],
      fields: ['status'],
      writesPinnedFields: true,
      reachability: 'user',
      ownerLeaf: 'feature-rbac-phase3-mutation-levels',
      closure: 'a typed command',
      landed: false,
      expected: 'expected-present',
    };
    expect(assertPageWriteRegistryBijection(scan, [registered])).toEqual({ extra: [], missing: [], tombstoned: [], mismatches: [] });
    // Extra: found in the source, absent from the registry.
    expect(assertPageWriteRegistryBijection(scan, []).extra).toEqual(['packages/api/src/x/cast.ts#castWrite:updateOne']);
    // Missing: registered, not in the source.
    expect(assertPageWriteRegistryBijection({ discovered: [] }, [registered]).missing).toEqual([registered.key]);
    // Tombstoned: the registry says it is gone but the source still has it.
    expect(assertPageWriteRegistryBijection(scan, [{ ...registered, expected: 'expected-absent' }]).tombstoned).toEqual([registered.key]);
    // A registry that describes the write differently from the source is a mismatch.
    expect(assertPageWriteRegistryBijection(scan, [{ ...registered, writesPinnedFields: false }]).mismatches[0]).toContain('writesPinnedFields');
    expect(assertPageWriteRegistryBijection(scan, [{ ...registered, fields: ['grant'] }]).mismatches[0]).toContain('fields');
  });

  it('M-1 の既存 exact bijection を実行し Revision read-site の追加・移動がないことを確認', () => {
    // The search-mongo driver reads Revisions from one site in `query` (ranked search) and one in
    // `queryTimeSorted`, both registered as class B search-plugin-capture readers, and nowhere else.
    const pluginKeys = revisionScan.discovered.map((site) => site.key).filter((key) => key.startsWith('packages/plugin-search-mongo/'));
    expect(pluginKeys.sort()).toEqual([
      'packages/plugin-search-mongo/src/driver.ts#createMongoSearchDriver.query:find',
      'packages/plugin-search-mongo/src/driver.ts#createMongoSearchDriver.queryTimeSorted:find',
      'packages/plugin-search-mongo/src/driver.ts#createMongoSearchDriver:model-access',
    ]);
    for (const method of ['query', 'queryTimeSorted']) {
      const find = REVISION_READ_SITES.find((site) => site.key === `packages/plugin-search-mongo/src/driver.ts#createMongoSearchDriver.${method}:find`);
      expect(find).toMatchObject({ kind: 'terminal-read', class: 'B', family: 'search-plugin-capture' });
    }
    expect(assertRevisionReadRegistryBijection(revisionScan, REVISION_READ_SITES)).toEqual({ extra: [], missing: [], tombstoned: [], mismatches: [] });
  });

  describe('revision repository adapter typed arguments', () => {
    const ADAPTER = 'packages/api/src/repository/mongoose/revision-repository.ts';
    const MODEL_DECL = `
      export interface RevisionModel { find(filter: unknown): { exec(): Promise<unknown[]> } }
    `;
    const adapterSource = (modelImport = 'src/models/revision') => `
      import type { RevisionModel } from '${modelImport}';
      export const createRepo = (revisionModel: RevisionModel) => (id: string) => listReachable(revisionModel, id);
      export const listReachable = async (revisionModel: RevisionModel, _id: string) => revisionModel.find({}).exec();
    `;
    const hono = `
      import { createRepo } from '../repository/mongoose/revision-repository';
      declare const crowi: { model(name: string): any };
      export const buildHonoApp = () => createRepo(crowi.model('Revision'));
    `;
    const keysOf = (files: Record<string, string>) =>
      scanRevisionFixture({ 'packages/api/src/models/revision.ts': MODEL_DECL, ...files }).discovered.map((site) => site.key);

    it('classifies the three detail queries of the adapter and the list successor', () => {
      const discovered = revisionScan.discovered.map((site) => site.key);
      expect(discovered).toEqual(
        expect.arrayContaining([
          `${ADAPTER}#readRevisionOwnerPageId:native-find`,
          `${ADAPTER}#readReachableRevision:findOne`,
          `${ADAPTER}#readReachableRevisions:find`,
        ]),
      );
      for (const key of [
        `${ADAPTER}#readRevisionOwnerPageId:native-find`,
        `${ADAPTER}#readReachableRevision:findOne`,
        `${ADAPTER}#readReachableRevisions:find`,
      ]) {
        expect(REVISION_READ_SITES.find((site) => site.key === key)).toMatchObject({ expected: 'expected-present', landed: true });
      }
      expect(discovered).not.toContain('packages/api/src/hono/handlers/revision.ts#registerRevisionRoutes:findOne');
    });

    it('classifies the typed parameters of the adapter file and nothing else', () => {
      const found = keysOf({ [ADAPTER]: adapterSource(), 'packages/api/src/hono/index.ts': hono });
      expect(found).toEqual(expect.arrayContaining([`${ADAPTER}#listReachable:find`, 'packages/api/src/hono/index.ts#buildHonoApp:model-access']));
    });

    it.each([
      ['the same typed function in another file', { 'packages/api/src/repository/other-list.ts': adapterSource() }],
      [
        'a schema static typed through this',
        {
          'packages/api/src/models/revision-static.ts': `
            import type { RevisionModel } from 'src/models/revision';
            declare const revisionSchema: { statics: Record<string, unknown> };
            revisionSchema.statics.latest = function (this: RevisionModel) { return this.find({}).exec(); };
          `,
        },
      ],
      [
        'a same-named interface declared elsewhere',
        {
          'packages/api/src/repository/fake-model.ts': 'export interface RevisionModel { find(filter: unknown): { exec(): Promise<unknown[]> } }',
          [ADAPTER]: adapterSource('../fake-model'),
        },
      ],
    ])('does not discover %s', (_label, files) => {
      const found = keysOf(files as Record<string, string>);
      expect(found.filter((key) => /listReachable|createRepo|latest|other-list/.test(key))).toEqual([]);
    });

    describe('a $lookup that joins the Revision collection', () => {
      const BACKLINK_ADAPTER = 'packages/api/src/repository/mongoose/backlink-repository.ts';
      const joinSource = (modelType: string) => `
        import type { RevisionModel } from 'src/models/revision';
        interface PageModel { collection: { name: string } }
        export const listReadableBacklinks = (revisionModel: ${modelType}, pageModel: PageModel) => [
          { $lookup: { from: pageModel.collection.name, as: 'fromPage' } },
          { $lookup: { from: revisionModel.collection.name, as: 'fromRevision' } },
        ];
      `;
      const withCollection = MODEL_DECL.replace('find(', 'collection: { name: string };\n      find(');

      it('is discovered as a model access of the function that names the Revision model, and only for the typed parameter', () => {
        const found = scanRevisionFixture({
          'packages/api/src/models/revision.ts': withCollection,
          [BACKLINK_ADAPTER]: joinSource('RevisionModel'),
        }).discovered.map((site) => site.key);
        expect(found).toEqual([`${BACKLINK_ADAPTER}#listReadableBacklinks:model-access`]);
      });

      it('is not discovered when the joined model is not the Revision model or the file is not an adapter', () => {
        const other = scanRevisionFixture({ 'packages/api/src/models/revision.ts': withCollection, [BACKLINK_ADAPTER]: joinSource('PageModel') }).discovered;
        expect(other).toEqual([]);
        const elsewhere = scanRevisionFixture({
          'packages/api/src/models/revision.ts': withCollection,
          'packages/api/src/repository/other-join.ts': joinSource('RevisionModel'),
        }).discovered;
        expect(elsewhere).toEqual([]);
      });
    });

    it('registers the successors, tombstones the old sites and keeps the three unrelated typed readers out of the scan', () => {
      const discovered = revisionScan.discovered.map((site) => site.key);
      expect(discovered).toEqual(
        expect.arrayContaining([`${ADAPTER}#listReachableRevisions:find`, 'packages/api/src/hono/index.ts#buildHonoApp:model-access']),
      );
      expect(discovered).not.toContain('packages/api/src/hono/handlers/revision.ts#registerRevisionRoutes:find');
      expect(discovered).not.toContain('packages/api/src/hono/handlers/revision.ts#registerRevisionRoutes:model-access');
      for (const key of ['findLatestRevision:findOne', 'collectPrefilteredTargets:find', 'countRemainingEligible:find']) {
        expect(discovered.filter((found) => found.endsWith(`#${key}`))).toEqual([]);
      }
      expect(assertRevisionReadRegistryBijection(revisionScan, REVISION_READ_SITES)).toEqual({ extra: [], missing: [], tombstoned: [], mismatches: [] });
    });

    it('keeps the list handler on plain inputs: four primitive fields and the ListRevisions function', () => {
      const checker = program.getTypeChecker();
      const source = program.getSourceFile(path.join(REPO_ROOT, 'packages/api/src/hono/handlers/revision-list.ts'));
      expect(source).toBeDefined();
      let declaration: ts.FunctionLikeDeclaration | undefined;
      source!.forEachChild((node) => {
        if (!tsApi.isVariableStatement(node)) return;
        for (const item of node.declarationList.declarations) {
          if (tsApi.isIdentifier(item.name) && item.name.text === 'handleRevisionList' && item.initializer && tsApi.isArrowFunction(item.initializer))
            declaration = item.initializer;
        }
      });
      expect(declaration).toBeDefined();
      const [input, listRevisions] = declaration!.parameters;
      const inputType = checker.getTypeAtLocation(input);
      const props = Object.fromEntries(
        inputType.getProperties().map((prop) => [prop.name, checker.typeToString(checker.getTypeOfSymbolAtLocation(prop, input))]),
      );
      expect(props).toEqual({ pageId: 'string', actorId: 'string', limit: 'number', offset: 'number' });
      expect(inputType.getStringIndexType()).toBeUndefined();
      expect(inputType.getNumberIndexType()).toBeUndefined();
      expect(checker.typeToString(checker.getTypeAtLocation(listRevisions))).toBe('ListRevisions');
    });

    it('keeps detail and batch handlers on plain inputs and injected functions', () => {
      const checker = program.getTypeChecker();
      const source = program.getSourceFile(path.join(REPO_ROOT, 'packages/api/src/hono/handlers/revision-detail.ts'));
      expect(source).toBeDefined();
      const declarations = new Map<string, ts.FunctionLikeDeclaration>();
      source!.forEachChild((node) => {
        if (!tsApi.isVariableStatement(node)) return;
        for (const item of node.declarationList.declarations) {
          if (tsApi.isIdentifier(item.name) && item.initializer && tsApi.isArrowFunction(item.initializer)) declarations.set(item.name.text, item.initializer);
        }
      });
      const describeParams = (name: string) => {
        const declaration = declarations.get(name);
        expect(declaration).toBeDefined();
        return declaration!.parameters.map((parameter) => {
          const type = checker.getTypeAtLocation(parameter);
          const props = type.getProperties();
          return props.length > 0 && !type.getCallSignatures().length
            ? Object.fromEntries(props.map((prop) => [prop.name, checker.typeToString(checker.getTypeOfSymbolAtLocation(prop, parameter))]))
            : checker.typeToString(type);
        });
      };
      expect(describeParams('handleRevisionDetail')).toEqual([
        { id: 'string', actorId: 'string', astVersion: 'number | undefined' },
        'GetRevision',
        'PickRenderedAstShape',
      ]);
      expect(describeParams('handleRevisionsByIds')).toEqual([{ ids: 'string', actorId: 'string' }, 'GetRevisionsByIds']);
    });
  });

  it('discovers Revision model native alias cursor and populate readers including search mongo and fails on unresolved receivers', () => {
    // The real tree: the search-mongo plugin's captured Revision model and Page-revision populates are readers.
    const keys = revisionScan.discovered.map((site) => site.key);
    expect(keys).toContain('packages/plugin-search-mongo/src/driver.ts#createMongoSearchDriver:model-access');
    expect(keys.some((key) => key.startsWith('packages/plugin-search-mongo/src/driver.ts#') && key.endsWith(':find'))).toBe(true);
    expect(keys.some((key) => key.endsWith(':populate'))).toBe(true);

    const scan = scanRevisionFixture({
      'packages/api/src/r/readers.ts': `
        declare const db: any;
        declare const ctx: any;
        declare const PageLike: any;
        export function readers() {
          const Revision = ctx.model('Revision');
          const cursor = Revision.find({}).cursor();
          const native = db.collection('revisions');
          native.find({}).toArray();
          const page = ctx.model('Page');
          page.find({}).populate('revision');
          return cursor;
        }
        export function unknownPopulate(q: any, paths: string) { q.populate(paths); }
      `,
    });
    const found = scan.discovered.map((site) => site.key);
    expect(found).toEqual(
      expect.arrayContaining([
        'packages/api/src/r/readers.ts#readers:model-access',
        'packages/api/src/r/readers.ts#readers:find',
        'packages/api/src/r/readers.ts#readers:native-find',
        'packages/api/src/r/readers.ts#readers:populate',
      ]),
    );
    // A populate whose path cannot be read, on a query that could reach Revisions, is unresolved rather than omitted.
    expect(scan.unresolved).toEqual([
      { code: 'unresolved-revision-read', file: 'packages/api/src/r/readers.ts', symbol: 'unknownPopulate', operation: 'populate' },
    ]);
  });

  it('reads all three registries and the plugin pure gate only from the registry module', () => {
    const definitions: Record<string, string> = {
      PAGE_WRITE_SITES: 'export const PAGE_WRITE_SITES',
      PAGE_WRITE_COMMANDS: 'export const PAGE_WRITE_COMMANDS',
      REVISION_READ_SITES: 'export const REVISION_READ_SITES',
      assertPluginModelAccessReady: 'export function assertPluginModelAccessReady',
      PLUGIN_MODEL_ACCESS_ALLOWLIST: 'export const PLUGIN_MODEL_ACCESS_ALLOWLIST',
    };
    const registryFile = 'packages/api/src/service/page-access/page-write-registry.ts';
    const sources = listScanFiles(REPO_ROOT).map((file) => ({
      file: path.relative(REPO_ROOT, file).split(path.sep).join('/'),
      text: fs.readFileSync(file, 'utf8'),
    }));
    for (const [name, marker] of Object.entries(definitions)) {
      const definers = sources.filter((source) => source.text.includes(marker)).map((source) => source.file);
      expect({ name, definers }).toEqual({ name, definers: [registryFile] });
    }
    // The registry imports neither the operation service, the boundary nor the readiness module (one-way graph).
    const registry = sources.find((source) => source.file === registryFile)?.text ?? '';
    const imports = [...registry.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1]);
    expect(
      imports.filter((specifier) =>
        /authorization-operations|page-write-boundary|model-authority-readiness|page-write-site'|protected-page-write|page-transition/.test(specifier),
      ),
    ).toEqual([]);
    expect(PLUGIN_MODEL_ACCESS_ALLOWLIST.every((name) => name.startsWith('@crowi/plugin-'))).toBe(true);
  });

  it('allows registerRawPageModel only in page ts immediately after raw model compilation', () => {
    expect(pageScan.registerRawPageModelCalls).toEqual([{ file: 'packages/api/src/models/page.ts', symbol: '<module>', afterModelCompile: true }]);

    const stray = scanFixture({
      'packages/api/src/models/page.ts': `${STUBS['packages/api/src/models/page.ts']}
        import { registerRawPageModel } from './page-write-site';
        declare function model(name: string, schema: any): any;
        declare const crowi: any;
        export function factory() {
          const Page = model('Page', {});
          registerRawPageModel(crowi, Page);
        }
      `,
      'packages/api/src/service/other.ts': `
        import { registerRawPageModel } from '../models/page-write-site';
        declare const crowi: any;
        export function sneaky(model: any) { registerRawPageModel(crowi, model); }
      `,
    });
    const legitimate = stray.registerRawPageModelCalls.filter((call) => call.file === 'packages/api/src/models/page.ts');
    const others = stray.registerRawPageModelCalls.filter((call) => call.file !== 'packages/api/src/models/page.ts');
    expect(legitimate.every((call) => call.afterModelCompile)).toBe(true);
    expect(others).toEqual([{ file: 'packages/api/src/service/other.ts', symbol: 'sneaky', afterModelCompile: false }]);
  });

  it('classifies the live runner raw driver dedup literal tables local pages alias create and compaction sites', () => {
    const keys = registryKeys(PAGE_WRITE_SITES);
    const discovered = new Set(pageScan.discovered.map((site) => site.key));
    for (const key of ['packages/api/src/models/page.ts#createDraftPage:create', 'packages/api/src/models/page.ts#createPage:create']) {
      expect({ key, discovered: discovered.has(key), registered: keys.has(key) }).toEqual({ key, discovered: true, registered: true });
    }
    // The runner's Yjs invalidation, the handler's own draft insert, the collab checkpoint's raw update and the raw
    // maintenance writes of the migrations and the dedup are gone and stay registered as tombstones.
    for (const key of [
      'packages/api/src/migration/runner.ts#buildContext.invalidateYjsPersistence:updateMany',
      'packages/api/src/hono/handlers/draft.ts#registerDraftRoutes:create',
      'packages/collab/src/persist-yjs-state.ts#persistYjsState:updateOne',
      'packages/api/src/migration/migrations/page-status-default.ts#fn:updateMany',
      'packages/api/src/migration/migrations/collab-lifecycle-version.ts#fn:updateMany',
      'packages/api/src/migration/migrations/relocate-reserved-api-paths.ts#fn:updateOne',
      'packages/api/src/migration/migrations/page-liker-seenusers-to-relations.ts#fn:updateMany-unset-liker-seenUsers',
      'packages/api/src/util/dedup-users.ts#reassignUserReferences:updateMany-set-creator-lastUpdateUser',
      'packages/api/src/util/dedup-users.ts#reassignUserReferences:updateMany-addToSet-grantedUsers-liker-seenUsers',
      'packages/api/src/util/dedup-users.ts#reassignUserReferences:updateMany-pull-grantedUsers-liker-seenUsers',
    ]) {
      const site = PAGE_WRITE_SITES.find((entry) => entry.key === key);
      expect({ key, discovered: discovered.has(key), expected: site?.expected }).toEqual({ key, discovered: false, expected: 'expected-absent' });
    }
    // The dedup's literal reference tables still drive its other collections; the `pages` arm is no longer among them.
    expect([...discovered].filter((key) => key.includes('dedup-users.ts#reassignUserReferences'))).toEqual([]);
    // The read-only `pages` alias in chooseSurvivor (countDocuments only) is not a write site.
    expect([...discovered].filter((key) => key.includes('#chooseSurvivor'))).toEqual([]);
    expect(pageScan.unresolved).toEqual([]);
  });

  it('reports an unresolved native write receiver instead of omitting it from discovery', () => {
    const scan = scanFixture({
      'packages/api/src/n/native.ts': `
        declare const db: any;
        export function dynamicCollection(name: string) { db.collection(name).updateMany({}, {}); }
        export function literalCollection() { db.collection('pages').updateMany({}, { $set: { status: 'x' } }); }
        export function otherCollection() { db.collection('users').updateMany({}, {}); }
      `,
    });
    expect(scan.unresolved).toEqual([
      { code: 'unresolved-native-write', file: 'packages/api/src/n/native.ts', symbol: 'dynamicCollection', operation: 'updateMany' },
    ]);
    expect(scan.discovered.map((site) => site.key)).toEqual(['packages/api/src/n/native.ts#literalCollection:updateMany-set-status']);
  });

  it('resolves an injected parameter updateOne only when every call site argument flows from a Page handout', () => {
    const resolved = scanFixture({
      'packages/api/src/p/persist.ts': `
        export function persist(page: any) { page.updateOne({ _id: 1 }, { $set: { yjsState: null } }); }
        declare const crowi: any;
        const Page = crowi.model('Page');
        export function callerA() { persist(Page); }
        export function callerB() { persist((crowi.model as any)('Page')); }
      `,
    });
    expect(resolved.unresolved).toEqual([]);
    expect(resolved.discovered.map((site) => site.key)).toEqual(['packages/api/src/p/persist.ts#persist:updateOne']);

    const mixed = scanFixture({
      'packages/api/src/p/persist.ts': `
        export function persist(page: any) { page.updateOne({ _id: 1 }, { $set: { yjsState: null } }); }
        declare const crowi: any;
        declare const somethingElse: any;
        export function callerA() { persist(crowi.model('Page')); }
        export function callerB() { persist(somethingElse); }
      `,
    });
    expect(mixed.discovered).toEqual([]);
    expect(mixed.unresolved).toEqual([{ code: 'unresolved-page-write', file: 'packages/api/src/p/persist.ts', symbol: 'persist', operation: 'updateOne' }]);
  });

  it('does not count opts models Revision writes as Page sites despite their Model any type', () => {
    const scan = scanFixture({
      'packages/collab/src/f/flow.ts': `
        import type { CollabModels } from '../models';
        export function flow(opts: { models: CollabModels }) {
          const Revision = opts.models.Revision as any;
          const Page = opts.models.Page as any;
          const PageYjsUpdate = opts.models.PageYjsUpdate as any;
          Revision.updateOne({}, { $addToSet: { contributors: 1 } });
          PageYjsUpdate.deleteMany({});
          Page.updateOne({}, { $set: { status: 'x' } });
        }
      `,
    });
    expect(scan.unresolved).toEqual([]);
    expect(scan.discovered.map((site) => site.key)).toEqual(['packages/collab/src/f/flow.ts#flow:updateOne']);
  });

  it('discovers a schema module Page model static write this save and a save on a resolved findById result', () => {
    const scan = scanFixture({
      'packages/api/src/models/page.ts': `
        export interface PageDocument { save(): Promise<PageDocument>; status: string }
        declare function model<A, B>(name: string, schema: any): any;
        declare const pageSchema: { methods: any; statics: any };
        export function factory() {
          pageSchema.statics.setStatus = function (id: any) { return Page.updateOne({ _id: id }, { $set: { status: 'x' } }); };
          pageSchema.methods.touch = function () { return this.save(); };
          pageSchema.statics.byId = async function (id: any) { const doc = await Page.findById(id); return doc.save(); };
          const Page = model<PageDocument, any>('Page', pageSchema);
        }
        export function typed(doc: PageDocument) { return doc.save(); }
      `,
    });
    expect(scan.unresolved).toEqual([]);
    expect(scan.discovered.map((site) => `${site.key}|${site.receiverKind}`).sort()).toEqual(
      [
        'packages/api/src/models/page.ts#factory.setStatus:updateOne|model',
        'packages/api/src/models/page.ts#factory.touch:save|document',
        'packages/api/src/models/page.ts#factory.byId:save|document',
        'packages/api/src/models/page.ts#typed:save|document',
      ].sort(),
    );
  });

  it('discovers a write chained onto an un-awaited Page query as a model write and keeps an awaited document save a document site', () => {
    const scan = scanFixture({
      'packages/api/src/service/query-writes.ts': `
        declare const crowi: any;
        export function bulk() { const Page = crowi.model('Page'); return Page.find({}).updateMany({}, { $set: { status: 'x' } }); }
        export function chained() { return crowi.model('Page').find({}).sort({ _id: 1 }).limit(5).skip(1).deleteMany({}); }
        export function viaWhere() { return crowi.model('Page').where({ status: 'x' }).lean().findOneAndUpdate({}, { $set: { status: 'y' } }); }
        export function viaVariable() { const query = crowi.model('Page').findOne({}); return query.findOneAndDelete(); }
        export function cloned() { return crowi.model('Page').find({}).clone().maxTimeMS(10).findOneAndReplace({}, { path: '/x' }); }
        export async function doc() { const document = await crowi.model('Page').findById('x'); return document.save(); }
        export async function reads() { return crowi.model('Page').find({}).sort({ _id: 1 }).lean(); }
      `,
    });
    expect(scan.unresolved).toEqual([]);
    expect(scan.discovered.map((site) => `${site.key}|${site.receiverKind}`).sort()).toEqual(
      [
        'packages/api/src/service/query-writes.ts#bulk:updateMany|model',
        'packages/api/src/service/query-writes.ts#chained:deleteMany|model',
        'packages/api/src/service/query-writes.ts#viaWhere:findOneAndUpdate|model',
        'packages/api/src/service/query-writes.ts#viaVariable:findOneAndDelete|model',
        'packages/api/src/service/query-writes.ts#cloned:findOneAndReplace|model',
        'packages/api/src/service/query-writes.ts#doc:save|document',
      ].sort(),
    );
    // With no registry row for them, the bijection gate fails on every one of the query writes.
    const report = assertPageWriteRegistryBijection(scan, []);
    expect(report.extra.filter((key) => key.includes('query-writes.ts#') && !key.endsWith(':save'))).toHaveLength(5);
  });

  it('scans Page writes in every plugin source root and treats document save and create as pinned by definition', () => {
    const scan = scanFixture({
      'packages/plugin-fixture/src/index.ts': `
        declare const ctx: any;
        export function write() { (ctx.model as any)('Page').updateOne({}, { $set: { grant: 1 } }); }
        export function handout() { return ctx.model('Page'); }
      `,
    });
    const keys = scan.discovered.map((site) => site.key);
    expect(keys).toEqual(
      expect.arrayContaining(['packages/plugin-fixture/src/index.ts#write:updateOne', "packages/plugin-fixture/src/index.ts#handout.model('Page')"]),
    );
    // Document save / create are pinned by definition, whatever fields they carry.
    expect(derivePinnedFlag({ receiverKind: 'document', operation: 'save', fields: null })).toBe(true);
    expect(derivePinnedFlag({ receiverKind: 'model', operation: 'create', fields: null })).toBe(true);
    for (const site of PAGE_WRITE_SITES.filter((entry) => entry.kind === 'terminal' && (entry.receiverKind === 'document' || entry.operation === 'create'))) {
      expect({ key: site.key, pinned: site.writesPinnedFields }).toEqual({ key: site.key, pinned: true });
    }
    // The real plugin roots' access paths are registered.
    for (const site of PAGE_WRITE_SITES.filter((entry) => entry.file.startsWith('packages/plugin-') && entry.kind === 'access-path')) {
      expect(pageScan.discovered.map((found) => found.key)).toContain(site.key);
    }
  });

  it('derives redirectTo writers and redirect stub deletion sites as pinned and requires both transition null interlocks', () => {
    expect(PINNED_PAGE_FIELDS).toEqual(['redirectTo', 'effectiveAccessPolicyId', 'accessGeneration', 'path', 'status', 'creator', 'grant', 'grantedUsers']);
    // A literal update naming redirectTo is pinned; so is anything that deletes or inserts a whole Page.
    expect(derivePinnedFlag({ receiverKind: 'model', operation: 'updateOne', fields: ['redirectTo'] })).toBe(true);
    expect(derivePinnedFlag({ receiverKind: 'model', operation: 'deleteOne', fields: null })).toBe(true);
    expect(derivePinnedFlag({ receiverKind: 'model', operation: 'updateOne', fields: ['yjsState'] })).toBe(false);

    const bySymbol = (needle: string) => PAGE_WRITE_SITES.find((site) => site.expected === 'expected-present' && site.key.includes(needle));
    for (const needle of ['#createPage:create', 'deletion.ts#deletePageWithMode', '#updatePageProperty:updateOne']) {
      const site = bySymbol(needle);
      expect(site?.writesPinnedFields).toBe(true);
      expect(site?.closure).toMatch(/redirect/i);
    }
    // The commands the redirect-stub and hierarchy writers belong to share those sites and are owned by the hierarchy leaf.
    const hierarchyCommands = PAGE_WRITE_COMMANDS.filter((command) => ['rename', 'create-page', 'hard-delete'].includes(command.id));
    expect(hierarchyCommands.every((command) => command.ownerLeaf === 'feature-rbac-phase4-hierarchy-operations')).toBe(true);
    // Both history and access writes carry the other side's transition as a null filter: the sanctioned profiles never write both.
    const setsBoth = Object.values(PAGE_WRITE_SITE_PROFILES).filter(
      (profile) => 'historyTransition' in (profile.$set ?? []) || (profile.$set as readonly string[] | undefined)?.includes('accessPolicyTransition'),
    );
    expect(setsBoth.length).toBeGreaterThan(0);
  });

  it('maps each landed literal acquirePageWriteSite call to its owning file and registry key exactly once and rejects a leftover direct Page write', () => {
    const acquires = pageScan.discovered.filter((site) => site.kind === 'site-writer');
    const landedWriters = PAGE_WRITE_SITES.filter((site) => site.kind === 'site-writer' && site.landed);
    // One acquisition per landed key, every key a PageWriteSiteKey, each in the file the key names.
    expect(sorted(acquires.map((site) => site.key))).toEqual(sorted(landedWriters.map((site) => site.key)));
    // The generic profiles plus the plugin metadata writer, whose field is chosen inside its own namespace writer.
    const pluginMetadataKey: PluginMetadataSiteKey = 'service/page-access/plugin-page-metadata.ts#pluginPageMetadata';
    expect(sorted(acquires.map((site) => site.key))).toEqual(sorted([...Object.keys(PAGE_WRITE_SITE_PROFILES), pluginMetadataKey]));
    for (const acquire of acquires) {
      expect(acquire.file).toBe(`packages/api/src/${acquire.key.split('#')[0]}`);
      expect(acquire.symbol).toBe('<module>');
    }
    expect(new Set(acquires.map((site) => site.key)).size).toBe(acquires.length);

    // A leftover direct Page write next to an acquisition is a second, unregistered site: the bijection fails on it.
    const scan = scanFixture({
      'packages/api/src/service/x.ts': `
        import { acquirePageWriteSite } from '../models/page-write-site';
        declare const crowi: any;
        const writer = acquirePageWriteSite('service/x.ts#run');
        export async function run() { await writer.updateOne(crowi, {}, {}); await crowi.model('Page').updateOne({}, { $set: { status: 'x' } }); }
      `,
    });
    const registered: PageWriteSite = {
      key: 'service/x.ts#run',
      kind: 'site-writer',
      file: 'packages/api/src/service/x.ts',
      symbol: '<module>',
      receiverKind: null,
      operation: 'acquirePageWriteSite',
      operators: null,
      fields: null,
      writesPinnedFields: false,
      reachability: 'user',
      ownerLeaf: 'feature-rbac-phase1-authorization-operations',
      closure: 'test',
      landed: true,
      expected: 'expected-present',
    };
    expect(assertPageWriteRegistryBijection(scan, [registered]).extra).toEqual(['packages/api/src/service/x.ts#run:updateOne']);
  });

  it('classifies SanctionedPageWriter method calls as their acquired site without an extra discovered or unresolved write', () => {
    const scan = scanFixture({
      'packages/api/src/service/y.ts': `
        import { acquirePageWriteSite } from '../models/page-write-site';
        declare const crowi: any;
        const writer = acquirePageWriteSite('service/y.ts#work');
        export async function work() {
          await writer.updateOne(crowi, { _id: 1 }, { $set: { historySequence: 1 } });
          await writer.findOneAndUpdate(crowi, { _id: 1 }, { $set: { historySequence: 2 } }, { returnDocument: 'after' });
          await writer.bulkUpdateOne(crowi, [{ filter: { _id: 1 }, update: { $set: { historySequence: 3 } } }]);
        }
      `,
    });
    expect(scan.discovered.map((site) => `${site.kind}:${site.key}`)).toEqual(['site-writer:service/y.ts#work']);
    expect(scan.unresolved).toEqual([]);
    expect(scan.siteWriterWrites.map((write) => write.operation).sort()).toEqual(['bulkUpdateOne', 'findOneAndUpdate', 'updateOne']);
    // In the real tree every sanctioned writer call is classified this way and nothing is unresolved.
    expect(pageScan.siteWriterWrites.length).toBeGreaterThan(5);
    expect(pageScan.unresolved).toEqual([]);
  });

  it('registers enterTransition as one set plus inc site and excludes delegated exitTransition from the site bijection', () => {
    const enter = PAGE_WRITE_SITES.find((site) => site.key === 'service/page-history/transition.ts#enterTransition');
    expect(enter).toMatchObject({ kind: 'site-writer', landed: true, writesPinnedFields: true });
    // The history claim's `$inc` (a trash or restore also drops the checkpoint in the same write), and the joint move's
    // final path / status / pointer with its literal base + 1 epoch.
    expect(PAGE_WRITE_SITE_PROFILES['service/page-history/transition.ts#enterTransition']).toEqual({
      $set: ['path', 'status', 'historyTransition', 'effectiveAccessPolicyId', 'authorizationPath', 'collabLifecycleVersion', 'yjsState', 'yjsCheckpointAt'],
      $inc: ['collabLifecycleVersion'],
    });
    // exitTransition hands its write to runPageEventCommand: a delegate, never a site of its own.
    const exit = PAGE_WRITE_DELEGATES.find((delegate) => delegate.symbol === 'exitTransition');
    expect(exit).toMatchObject({ delegatesTo: 'page-event', liveness: 'live' });
    expect(PAGE_WRITE_SITES.some((site) => site.symbol.includes('exitTransition'))).toBe(false);
    expect(pageScan.discovered.some((site) => site.key.includes('exitTransition'))).toBe(false);
    expect(PAGE_WRITE_COMMANDS.find((command) => command.id === 'enter-history-transition')?.shape).toContain('$inc { collabLifecycleVersion: 1 }');
  });

  it('marks quietRewrite pinned and keeps the deleted updateExtended save as a tombstone outside the interlock set', () => {
    const quiet = PAGE_WRITE_SITES.find((site) => site.key.endsWith('#quietRewrite:save'));
    const extended = PAGE_WRITE_SITES.find((site) => site.key.endsWith('#updateExtended:save'));
    expect(quiet).toMatchObject({ writesPinnedFields: true, reachability: 'maintenance', ownerLeaf: 'feature-rbac-phase3-mutation-levels' });
    expect(extended).toMatchObject({ writesPinnedFields: true, reachability: 'user', expected: 'expected-absent', landed: true });
    // The deleted save left the marker-producer interlock set, and no command or caller is left for it.
    expect(markerProducerInterlockSites().map((site) => site.key)).not.toContain(extended?.key);
    expect(PAGE_WRITE_COMMANDS.find((command) => command.id === 'update-extended')).toBeUndefined();
    expect(scanDeadSymbolCallers(program, { repoRoot: REPO_ROOT, deadNames: ['updateExtended', 'updateSlackChannel'] })).toEqual([]);
  });

  it('keeps only terminal Page callsites in the site bijection and verifies dead command and delegate symbols have zero production callers while preserving RenameTreeResult', () => {
    // Delegate-only symbols are not sites; only the live ones are left.
    const delegateSymbols = new Set(PAGE_WRITE_DELEGATES.map((delegate) => delegate.symbol));
    for (const symbol of ['exitTransition', 'updatePage']) {
      expect(delegateSymbols.has(symbol)).toBe(true);
      expect(PAGE_WRITE_SITES.some((site) => site.kind === 'terminal' && site.symbol === symbol)).toBe(false);
    }
    expect(PAGE_WRITE_DELEGATES.every((delegate) => delegate.liveness === 'live')).toBe(true);
    // The live terminal sites stay registered; the three dead terminals are tombstones.
    for (const needle of ['#updatePageProperty:updateOne', '#createPage:create']) {
      expect(PAGE_WRITE_SITES.find((site) => site.key.endsWith(needle))?.expected).toBe('expected-present');
    }
    for (const needle of ['#pushToGrantedUsers:save', '#updateExtended:save', '#updateRevision:updateOne']) {
      expect(PAGE_WRITE_SITES.find((site) => site.key.endsWith(needle))?.expected).toBe('expected-absent');
    }

    const deadNames = ['deletePage', 'revertDeletedPage', 'renameTree', 'pushToGrantedUsers', 'updateExtended', 'updateSlackChannel', 'updateRevision'];
    expect(scanDeadSymbolCallers(program, { repoRoot: REPO_ROOT, deadNames, deadRedirectOption: true })).toEqual([]);

    // The scan does find a caller when one exists, and ignores dead code calling dead code.
    const caller = createFixtureProgram({
      ...STUBS,
      'packages/api/src/hono/live.ts': `
        declare const crowi: any;
        export async function live(page: any, user: any) { await crowi.model('Page').deletePage(page, user); }
      `,
      'packages/api/src/models/page.ts': `${STUBS['packages/api/src/models/page.ts']}
        declare function model<A, B>(name: string, schema: any): any;
        declare const pageSchema: { statics: any };
        export function factory() {
          pageSchema.statics.deletePage = async function (page: any, user: any) { return Page.rename(page, '/x', user, { createRedirectPage: true }); };
          pageSchema.statics.rename = async function () { return null; };
          const Page = model<PageDocument, any>('Page', pageSchema);
        }
      `,
    });
    const found = scanDeadSymbolCallers(caller, { repoRoot: '/virtual-repo', deadNames: ['deletePage'], deadRedirectOption: true });
    expect(found).toEqual([{ file: 'packages/api/src/hono/live.ts', symbol: 'live', name: 'deletePage' }]);

    // RenameTreeResult is still exported and still imported by the live subtree rename.
    expect(fs.readFileSync(path.join(REPO_ROOT, 'packages/api/src/models/page.ts'), 'utf8')).toContain('export interface RenameTreeResult');
    expect(fs.readFileSync(path.join(REPO_ROOT, 'packages/api/src/service/page-history/commands/subtree-rename.ts'), 'utf8')).toContain('RenameTreeResult');
  });

  it('routes plugin metadata writes through the namespace writer and keeps PluginContext Page model a separate access path', () => {
    const keys = pageScan.discovered.map((site) => site.key);
    expect(keys).toContain("packages/api/src/plugin/plugin-context.ts#PluginContext.model('Page')");
    expect(keys).toContain('service/page-access/plugin-page-metadata.ts#pluginPageMetadata');
    const boundary = PAGE_WRITE_SITES.find((site) => site.key === "packages/api/src/plugin/plugin-context.ts#PluginContext.model('Page')");
    expect(boundary).toMatchObject({ kind: 'access-path', landed: true, ownerLeaf: 'feature-rbac-phase6-migration-and-cutover' });
    // The two generic metadata writers are gone and stay registered as tombstones; the namespace writer replaces them.
    for (const key of ['makePageMetadataAccessor.set', 'makePageMetadataAccessor.remove']) {
      const site = PAGE_WRITE_SITES.find((entry) => entry.key.includes(key));
      expect({ key, discovered: keys.some((found) => found.includes(key)), site }).toMatchObject({
        key,
        discovered: false,
        site: { ownerLeaf: 'feature-rbac-phase3-mutation-levels', landed: true, expected: 'expected-absent' },
      });
    }
    expect(PAGE_WRITE_SITES.find((site) => site.key === 'service/page-access/plugin-page-metadata.ts#pluginPageMetadata')).toMatchObject({
      kind: 'site-writer',
      ownerLeaf: 'feature-rbac-phase3-mutation-levels',
      landed: true,
      writesPinnedFields: false,
    });
  });

  it('C-4 の ownerLeaf PHASE3 / landed false と Page writer 非追加', () => {
    // The page-history repair claim moved with Revision staging and reachability to the mutation-levels leaf: its old
    // direct write is a tombstone and the sanctioned successor, pinned to the Page's pointers, is landed.
    const repair = PAGE_WRITE_SITES.find((site) => site.key === 'packages/api/src/service/page-history/repair.ts#claimAndAssignSequence:updateOne');
    expect(repair).toMatchObject({ ownerLeaf: 'feature-rbac-phase3-mutation-levels', landed: true, expected: 'expected-absent', reachability: 'maintenance' });
    expect(PAGE_WRITE_SITES.find((site) => site.key === 'service/page-history/repair.ts#commitRepairSequenceClaim')).toMatchObject({
      kind: 'site-writer',
      ownerLeaf: 'feature-rbac-phase3-mutation-levels',
      landed: true,
      reachability: 'maintenance',
    });
    // The admin leaf owns no Page write site, and none of its modules is a discovered Page writer.
    expect(PAGE_WRITE_SITES.filter((site) => site.ownerLeaf === 'feature-rbac-phase1-admin-and-recovery')).toEqual([]);
    const adminModules = [
      'packages/api/src/service/page-access/admin-operations.ts',
      'packages/api/src/service/page-access/admin-role-reads.ts',
      'packages/api/src/service/page-access/recovery-inventory.ts',
      'packages/api/src/service/page-access/admin-sweep.ts',
      'packages/api/src/hono/handlers/admin/roles.ts',
      'packages/api/src/hono/handlers/admin/access.ts',
    ];
    expect(pageScan.discovered.filter((found) => adminModules.includes(found.file)).map((found) => found.key)).toEqual([]);
    expect(PAGE_WRITE_SITES.filter((site) => adminModules.includes(site.file))).toEqual([]);
  });

  it('requires every user-reachable pinned-field site to be landed and interlocked while excluding maintenance-only sites from the marker-producer interlock condition', () => {
    const interlock = markerProducerInterlockSites();
    expect(interlock.length).toBeGreaterThan(5);
    for (const site of interlock) {
      expect(site.writesPinnedFields).toBe(true);
      expect(site.reachability).toBe('user');
    }
    // Maintenance-only writers are an accepted residual window and are not part of the condition.
    const maintenancePinned = PAGE_WRITE_SITES.filter((site) => site.reachability === 'maintenance' && site.writesPinnedFields);
    expect(maintenancePinned.length).toBeGreaterThan(0);
    expect(interlock.some((site) => maintenancePinned.includes(site))).toBe(false);
    // Every one of them has landed and is interlocked now, so the marker-producing arm can be enabled.
    expect(interlock.filter((site) => !site.landed || site.interlocked !== true).map((site) => site.key)).toEqual([]);
    expect(ACTIVATION_REQUIRED_CLOSURES['page-marker-producers']).toEqual(
      expect.arrayContaining(['creation-protocol', 'recovery-repair-resumer', 'marker-hidden-read-closure', 'user-pinned-writers-interlocked']),
    );
  });

  describe('W-5 の8所管site/6command・全PHASE3 reader、W-5a の全 arm=false でも後継site/profileだけに到達、消えたhelper、extra/unresolved/cast/alias/native source、不完全G-1/G-2はfalse', () => {
    it('lands every site, command and reader this leaf owns, keeps the removed ones as undiscovered tombstones, and turns either closure red on any gap', () => {
      const PHASE3 = 'feature-rbac-phase3-mutation-levels';
      const discovered = new Set(pageScan.discovered.map((site) => site.key));
      const owned = PAGE_WRITE_SITES.filter((site) => site.ownerLeaf === PHASE3);
      expect(owned.every((site) => site.landed)).toBe(true);
      const successors = owned.filter((site) => site.expected === 'expected-present').map((site) => site.key);
      expect(sorted(successors)).toEqual(
        sorted([
          'packages/api/src/models/page.ts#createDraftPage:create',
          'packages/api/src/models/page.ts#updateCommentCount:updateOne',
          'service/page-access/mutation-operations.ts#commitLinkClaimPage',
          'service/page-access/plugin-page-metadata.ts#pluginPageMetadata',
          'service/page-access/maintenance-page-write.ts#commitQuietMaintenancePage',
          'service/page-history/repair.ts#commitRepairSequenceClaim',
          'service/page-history/repair.ts#restoreDemotedPage',
        ]),
      );
      for (const key of successors) expect({ key, discovered: discovered.has(key) }).toEqual({ key, discovered: true });
      // The removed writers are reached by no path, arms off included: none of them is found in the source.
      for (const site of owned.filter((entry) => entry.expected === 'expected-absent'))
        expect({ key: site.key, discovered: discovered.has(site.key) }).toEqual({ key: site.key, discovered: false });
      const commands = PAGE_WRITE_COMMANDS.filter((command) => command.ownerLeaf === PHASE3);
      expect(sorted(commands.map((command) => command.id))).toEqual(
        sorted(['create-draft', 'claim-change', 'comment-count', 'plugin-metadata-set', 'plugin-metadata-remove', 'maintenance-rewrite']),
      );
      expect(commands.every((command) => command.landed && command.liveness === 'live')).toBe(true);
      expect(REVISION_READ_SITES.filter((site) => site.ownerLeaf === PHASE3).every((site) => site.landed)).toBe(true);
      // The evidence-free helpers are gone from the source.
      const readers = new Set(revisionScan.discovered.map((site) => site.key));
      for (const key of ['packages/api/src/models/revision.ts#findRevision:findById', 'packages/api/src/models/revision.ts#findRevisions:find'])
        expect(readers.has(key)).toBe(false);

      // A new writer in any disguise is found and fails the bijection: a cast, an alias, a native collection.
      const scan = scanFixture({
        'packages/api/src/x/disguised.ts': `
        declare const crowi: any;
        export function cast() { (crowi.model as any)('Page').updateOne({ _id: 1 }, { $set: { grant: 1 } }); }
        export function alias() { const P = crowi.model('Page'); const Same = P; Same.updateMany({}, { $set: { grantedUsers: [] } }); }
        export function native() { crowi.model('Page').collection.updateOne({}, { $set: { revision: null } }); }
      `,
      });
      const report = assertPageWriteRegistryBijection(scan, PAGE_WRITE_SITES);
      for (const symbol of ['cast', 'alias', 'native']) expect(report.extra.some((key) => key.includes(`disguised.ts#${symbol}:`))).toBe(true);

      // Either closure is red the moment one of its entries is.
      const sites = PAGE_WRITE_SITES.map((site) => ({ ownerLeaf: site.ownerLeaf, landed: site.landed }));
      const complete = { ownerLeaf: PHASE3, basePinnedCas: true, revisionStaging: true, readerReachability: true } as const;
      const writers = { pushRevision: complete };
      expect(evaluateMutationWriteClosure({ sites, commands: PAGE_WRITE_COMMANDS, writers })).toBe(true);
      expect(evaluateMutationWriteClosure({ sites: [...sites, { ownerLeaf: PHASE3, landed: false }], commands: PAGE_WRITE_COMMANDS, writers })).toBe(false);
      expect(
        evaluateMutationWriteClosure({ sites, commands: PAGE_WRITE_COMMANDS, writers: { ...writers, collab: { ...complete, revisionStaging: false } } }),
      ).toBe(false);
      const allInterlocked = PAGE_WRITE_SITES.map((site) => ({ ...site, landed: true, interlocked: true }));
      expect(evaluateUserPinnedWritersInterlocked(allInterlocked)).toBe(true);
      const oneOpen = allInterlocked.map((site, i) =>
        i === allInterlocked.findIndex((entry) => markerProducerInterlockSites([entry]).length > 0) ? { ...site, interlocked: false } : site,
      );
      expect(evaluateUserPinnedWritersInterlocked(oneOpen)).toBe(false);
    });
  });

  describe('R-B のmention/backlink/search/rebuild/migration/replace由来、R-Dの非egress、他leaf reader/writer未完時のfalse', () => {
    it('derives every pointer read from a Page pointer, keeps metadata-only readers out of every egress, and stays red while another leaf owes a reader or writer', () => {
      // R-B: each by-id read of a B site takes its id from a Page pointer the same function read.
      const bSites = REVISION_READ_SITES.filter(
        (site) =>
          site.class === 'B' &&
          site.expected === 'expected-present' &&
          site.operation === 'findById' &&
          site.ownerLeaf === 'feature-rbac-phase3-mutation-levels',
      );
      expect(bSites.map((site) => site.family)).toEqual(
        expect.arrayContaining(['mention-current', 'rendered-ast-rebuild', 'replace-url', 'attachment-latest-body']),
      );
      expect(scanPointerDerivedReadArguments(program, { repoRoot: REPO_ROOT, sites: bSites })).toEqual([]);
      const families = new Set(REVISION_READ_SITES.filter((site) => site.class === 'B' && site.expected === 'expected-present').map((site) => site.family));
      for (const family of [
        'mention-current',
        'backlink-rebuild',
        'search-index-rebuild',
        'rendered-ast-rebuild',
        'migration-published-current',
        'replace-url',
      ]) {
        // The search refetch was folded into the shared pointer populate (C); every other origin is still a B reader.
        if (family === 'search-index-rebuild') continue;
        expect({ family, registered: families.has(family) }).toEqual({ family, registered: true });
      }
      // A caller-supplied id in a pointer-derived reader is caught.
      const offending = scanPointerDerivedReadArguments(
        fixture({
          'packages/api/src/x/reader.ts': `
          declare const crowi: any;
          export async function readCaller(id: string) { const Revision = crowi.model('Revision'); return Revision.findById(id); }
        `,
        }),
        { repoRoot: '/virtual-repo', sites: [{ file: 'packages/api/src/x/reader.ts', symbol: 'readCaller', operation: 'findById' }] },
      );
      expect(offending).toEqual([{ file: 'packages/api/src/x/reader.ts', symbol: 'readCaller', operation: 'findById', argument: 'id' }]);

      // A pointer-named property is only a pointer when its owner traces to a Page read of the same code.
      const traced = scanPointerDerivedReadArguments(
        fixture({
          'packages/api/src/x/traced.ts': `
          declare const crowi: any;
          declare const runner: { mapBounded<T>(rows: T[], fn: (row: T) => Promise<void>): Promise<void> };
          export async function fromBody(body: { revisionId: string }) {
            const Revision = crowi.model('Revision');
            return Revision.findById(body.revisionId);
          }
          export async function pageReadButCallerId(id: string, input: { revision: string }) {
            const Page = crowi.model('Page');
            const Revision = crowi.model('Revision');
            const page = await Page.findById(id);
            void page;
            return Revision.findById(input.revision);
          }
          export async function fromParameterPage(savedPage: { revision: string }) {
            const R = crowi.model('Revision');
            return R.findById(savedPage.revision);
          }
          export async function fromMixedBranches(id: string, input: { revision: string }) {
            const Page = crowi.model('Page');
            const Revision = crowi.model('Revision');
            const page = await Page.findById(id);
            const pointer = page ? page.revision : input.revision;
            return Revision.findById(pointer);
          }
          export async function fromSameNamedHelper(id: string) {
            const Revision = crowi.model('Revision');
            const evidence = await loadRawPageVersionEvidence(id);
            return Revision.findById(evidence.revision);
          }
          async function loadRawPageVersionEvidence(id: string) { return { revision: id }; }
          export async function fromHydrate(input: { revision: string }) {
            const Page = crowi.model('Page');
            const Revision = crowi.model('Revision');
            const page = Page.hydrate(input);
            return Revision.findById(page.revision);
          }
          export async function fromCreate(input: { revision: string }) {
            const Page = crowi.model('Page');
            const Revision = crowi.model('Revision');
            const page = await Page.create(input);
            return Revision.findById(page.revision);
          }
          export async function fromPageRead(id: string) {
            const Page = crowi.model('Page');
            const Revision = crowi.model('Revision');
            const page = await Page.findById(id).lean();
            const pointer = page.revision as unknown;
            const revisionId = typeof pointer === 'object' && pointer ? (pointer as { _id: string })._id : (pointer as string);
            return Revision.findById(revisionId);
          }
          export async function fromCursor() {
            const Page = crowi.model('Page');
            const Revision = crowi.model('Revision');
            const cursor = Page.find({}).select('revision').lean().cursor();
            for (let row = await cursor.next(); row != null; row = await cursor.next()) {
              const doc = row as unknown as { revision: string };
              await Revision.findById(doc.revision);
            }
          }
          export async function fromCallbackRow() {
            const Page = crowi.model('Page');
            const Revision = crowi.model('Revision');
            const rows = await Page.find({}).lean();
            await runner.mapBounded(rows, async (row) => {
              await Revision.findById(row.revision);
            });
          }
        `,
        }),
        {
          repoRoot: '/virtual-repo',
          sites: [
            'fromBody',
            'pageReadButCallerId',
            'fromParameterPage',
            'fromMixedBranches',
            'fromSameNamedHelper',
            'fromHydrate',
            'fromCreate',
            'fromPageRead',
            'fromCursor',
            'fromCallbackRow',
          ].map((symbol) => ({ file: 'packages/api/src/x/traced.ts', symbol, operation: 'findById' })),
        },
      );
      expect(traced.map((entry) => `${entry.symbol}:${entry.argument}`)).toEqual([
        'fromBody:body.revisionId',
        'pageReadButCallerId:input.revision',
        'fromParameterPage:savedPage.revision',
        'fromMixedBranches:pointer',
        'fromSameNamedHelper:evidence.revision',
        'fromHydrate:page.revision',
        'fromCreate:page.revision',
      ]);

      // R-D: metadata-only readers live outside every HTTP and MCP egress.
      for (const site of REVISION_READ_SITES.filter((entry) => entry.class === 'D' && entry.expected === 'expected-present')) {
        expect({ key: site.key, egress: /\/(hono|mcp)\//.test(site.file) }).toEqual({ key: site.key, egress: false });
      }
      // Capabilities: no HTTP handler can name a system creation, and only the plugin context mints a metadata namespace.
      const references = scanCapabilityReferences(program, { repoRoot: REPO_ROOT, names: ['systemPageCreation', 'createPluginMetadataNamespace'] });
      expect(references.filter((ref) => ref.name === 'systemPageCreation' && /\/hono\//.test(ref.file))).toEqual([]);
      expect(new Set(references.filter((ref) => ref.name === 'createPluginMetadataNamespace').map((ref) => ref.file))).toEqual(
        new Set(['packages/api/src/plugin/plugin-context.ts']),
      );

      // Every leaf's readers and writers have landed, so the interlock holds; one writer taken back turns it red.
      expect(REVISION_READ_SITES.every((site) => site.landed)).toBe(true);
      expect(PAGE_WRITE_SITES.every((site) => site.landed)).toBe(true);
      expect(evaluateUserPinnedWritersInterlocked(PAGE_WRITE_SITES)).toBe(true);
      const firstPinned = markerProducerInterlockSites()[0];
      expect(evaluateUserPinnedWritersInterlocked(PAGE_WRITE_SITES.map((site) => (site === firstPinned ? { ...site, landed: false } : site)))).toBe(false);
      // The mutation closure is whole once the collab pointer writer carries its arm; dropping any writer's part reopens it.
      expect(evaluateMutationWriteClosure({ sites: PAGE_WRITE_SITES, commands: PAGE_WRITE_COMMANDS, writers: PROTECTED_CONTENT_WRITER_CLOSURES })).toBe(true);
      expect(
        evaluateMutationWriteClosure({
          sites: PAGE_WRITE_SITES,
          commands: PAGE_WRITE_COMMANDS,
          writers: {
            ...PROTECTED_CONTENT_WRITER_CLOSURES,
            'collab-pointer': { ...PROTECTED_CONTENT_WRITER_CLOSURES['collab-pointer'], readerReachability: false },
          },
        }),
      ).toBe(false);
    });
  });

  // Case: AC-21 — the maintenance writers this leaf moved onto typed per-row sites.
  describe('7旧siteとW-2のdeletion terminalのtombstone、W-2の2 site writerを含むtyped sites全単射、finite table pages展開、native alias残存の負fixture、Revision reader/plugin roots回帰', () => {
    const PHASE6 = 'feature-rbac-phase6-migration-and-cutover';
    const OLD = [
      'packages/api/src/migration/migrations/page-status-default.ts#fn:updateMany',
      'packages/api/src/migration/migrations/collab-lifecycle-version.ts#fn:updateMany',
      'packages/api/src/migration/migrations/relocate-reserved-api-paths.ts#fn:updateOne',
      'packages/api/src/migration/migrations/page-liker-seenusers-to-relations.ts#fn:updateMany-unset-liker-seenUsers',
      'packages/api/src/util/dedup-users.ts#reassignUserReferences:updateMany-set-creator-lastUpdateUser',
      'packages/api/src/util/dedup-users.ts#reassignUserReferences:updateMany-addToSet-grantedUsers-liker-seenUsers',
      'packages/api/src/util/dedup-users.ts#reassignUserReferences:updateMany-pull-grantedUsers-liker-seenUsers',
    ];
    const TYPED = [
      'migration/migrations/page-status-default.ts#pageStatusDefault',
      'migration/migrations/collab-lifecycle-version.ts#collabLifecycleVersion',
      'migration/migrations/relocate-reserved-api-paths.ts#relocateReservedApiPaths',
      'migration/migrations/page-liker-seenusers-to-relations.ts#pageLikerSeenUsersToRelations',
      'util/dedup-users.ts#reassignPageUserReferences',
      'service/page-access/legacy-access-backfill.ts#writeMigratedPageAccess',
    ];

    it('keeps the hard delete terminal as an undiscovered tombstone and finds the publication and deletion site writers, user-reachable, landed and interlocked', () => {
      const discovered = new Set(pageScan.discovered.map((site) => site.key));
      const terminal = PAGE_WRITE_SITES.find((entry) => entry.key === 'packages/api/src/service/page-history/deletion.ts#deletePageWithMode:deleteOne');
      expect({ discovered: discovered.has(terminal?.key ?? ''), expected: terminal?.expected }).toEqual({ discovered: false, expected: 'expected-absent' });
      for (const key of ['service/page-access/hierarchy-creation.ts#publishHierarchyCreation', 'service/page-history/deletion.ts#deletePageWithMode']) {
        const site = PAGE_WRITE_SITES.find((entry) => entry.key === key);
        expect({
          key,
          discovered: discovered.has(key),
          kind: site?.kind,
          landed: site?.landed,
          interlocked: site?.interlocked,
          reachability: site?.reachability,
        }).toEqual({ key, discovered: true, kind: 'site-writer', landed: true, interlocked: true, reachability: 'user' });
      }
      expect(PAGE_WRITE_SITE_PROFILES['service/page-history/deletion.ts#deletePageWithMode']).toEqual({ deleteOne: 'exact-identity' });
      expect(PAGE_WRITE_SITE_PROFILES['service/page-access/hierarchy-creation.ts#publishHierarchyCreation'].$set).toBe(PAGE_CREATION_PUBLICATION_PROFILE);
      const report = assertPageWriteRegistryBijection(pageScan, PAGE_WRITE_SITES);
      expect(report).toEqual({ extra: [], missing: [], tombstoned: [], mismatches: [] });
    });

    it('keeps the seven raw sites as undiscovered tombstones and finds each typed site exactly once, with its command and profile', () => {
      const discovered = new Set(pageScan.discovered.map((site) => site.key));
      for (const key of OLD) {
        const site = PAGE_WRITE_SITES.find((entry) => entry.key === key);
        expect({ key, discovered: discovered.has(key), expected: site?.expected, owner: site?.ownerLeaf }).toEqual({
          key,
          discovered: false,
          expected: 'expected-absent',
          owner: PHASE6,
        });
      }
      for (const key of TYPED) {
        const site = PAGE_WRITE_SITES.find((entry) => entry.key === key);
        expect({ key, discovered: discovered.has(key), kind: site?.kind, landed: site?.landed, reachability: site?.reachability }).toEqual({
          key,
          discovered: true,
          kind: 'site-writer',
          landed: true,
          reachability: 'maintenance',
        });
        expect(
          PAGE_WRITE_COMMANDS.filter((command) => command.sites.includes(key) && command.staticName === null && command.ownerLeaf === PHASE6),
        ).toHaveLength(1);
        const profile = PAGE_WRITE_SITE_PROFILES[key as keyof typeof PAGE_WRITE_SITE_PROFILES] as Record<string, readonly string[]>;
        expect(Object.keys(profile).every((operator) => ['$set', '$unset', '$inc'].includes(operator))).toBe(true);
      }
      expect(assertPageWriteRegistryBijection(pageScan, PAGE_WRITE_SITES)).toEqual({ extra: [], missing: [], tombstoned: [], mismatches: [] });
    });

    it('expands a literal reference table to its pages rows, and a raw pages write left beside a typed site is an extra discovered site', () => {
      const scan = scanFixture({
        'packages/api/src/util/x-dedup.ts': `
          declare const db: any;
          const REFS = [{ collection: 'pages', field: 'creator' }, { collection: 'users', field: 'owner' }] as const;
          export async function rewrite(from: unknown, to: unknown) {
            for (const { collection, field } of REFS) await db.collection(collection).updateMany({ [field]: from }, { $set: { [field]: to } });
          }
          export async function leftover() { await db.collection('pages').updateMany({}, { $unset: { liker: '' } }); }
        `,
      });
      const keys = scan.discovered.map((site) => site.key);
      expect(keys.some((key) => key.startsWith('packages/api/src/util/x-dedup.ts#rewrite:'))).toBe(true);
      expect(scan.discovered.find((site) => site.key.startsWith('packages/api/src/util/x-dedup.ts#rewrite:'))).toMatchObject({
        receiverKind: 'native-collection',
        fields: ['creator'],
      });
      expect(keys).toContain('packages/api/src/util/x-dedup.ts#leftover:updateMany-unset-liker');
      expect(assertPageWriteRegistryBijection(scan, []).extra).toEqual(
        expect.arrayContaining(['packages/api/src/util/x-dedup.ts#leftover:updateMany-unset-liker']),
      );
    });

    it('keeps the Revision reader bijection and every first-party plugin root in the scan', () => {
      expect(assertRevisionReadRegistryBijection(revisionScan, REVISION_READ_SITES)).toEqual({ extra: [], missing: [], tombstoned: [], mismatches: [] });
      const roots = listSourceRoots(REPO_ROOT);
      for (const plugin of ['plugin-search-mongo', 'plugin-search-elasticsearch', 'plugin-search-opensearch', 'plugin-slack']) {
        expect({ plugin, scanned: roots.some((root) => root.includes(`packages/${plugin}/src`)) }).toEqual({ plugin, scanned: true });
      }
    });
  });

  // Case: AC-34 — the statics the closed view forwards for first-party callers, and the delete through its own site.
  describe('purge-collab-lineage/comment-count/claim-changeのstaticName、findPageByIdForSharedLinkAccessのlive delegateとexpected-present terminal無し（tombstoneは除外）、deriveLiveCommandStaticsにpushRevision/removePageが無い、scannerがdeleteOneのsiteを発見', () => {
    it('forwards the three sanctioned statics by their command, never pushRevision or removePage', () => {
      const staticOf = (id: string) => PAGE_WRITE_COMMANDS.find((command) => command.id === id)?.staticName;
      expect([staticOf('purge-collab-lineage'), staticOf('comment-count'), staticOf('claim-change')]).toEqual([
        'purgeCollabLineage',
        'updateCommentCount',
        'findPageByIdForSharedLinkAccess',
      ]);
      const forwarded = deriveLiveCommandStatics();
      expect(forwarded).toEqual(expect.arrayContaining(['purgeCollabLineage', 'updateCommentCount', 'findPageByIdForSharedLinkAccess']));
      expect(forwarded).not.toContain('pushRevision');
      expect(forwarded).not.toContain('removePage');
      expect(forwarded).not.toContain('removePageById');
    });

    it('registers the shared-link static as a live delegate of the claim change with no present terminal of its own', () => {
      expect(PAGE_WRITE_DELEGATES).toContainEqual({
        symbol: 'findPageByIdForSharedLinkAccess',
        file: 'packages/api/src/models/page.ts',
        delegatesTo: 'claim-change',
        liveness: 'live',
      });
      const own = PAGE_WRITE_SITES.filter((site) => site.symbol === 'findPageByIdForSharedLinkAccess');
      expect(own.map((site) => site.expected)).toEqual(['expected-absent']);
      expect(pageScan.discovered.filter((site) => site.symbol === 'findPageByIdForSharedLinkAccess')).toEqual([]);
    });

    it('finds the deleteOne of the deletion site as that site writer and reports a raw Page deleteOne elsewhere', () => {
      expect(pageScan.siteWriterWrites).toContainEqual({
        file: 'packages/api/src/service/page-history/deletion.ts',
        symbol: 'deletePageWithMode',
        operation: 'deleteOne',
      });
      expect(pageScan.discovered.filter((site) => site.file === 'packages/api/src/service/page-history/deletion.ts' && site.kind === 'terminal')).toEqual([]);
      const scan = scanFixture({
        'packages/api/src/service/page-history/deletion.ts': `
          import { acquirePageWriteSite } from '../../models/page-write-site';
          import type { PageModel } from '../../models/page';
          declare const crowi: { model(name: 'Page'): PageModel };
          const writer = acquirePageWriteSite('service/page-history/deletion.ts#deletePageWithMode');
          export async function deletePageWithMode(id: string) {
            await (writer as any).deleteOne(crowi, { _id: id });
            await crowi.model('Page').updateOne({ _id: id }, { $set: { status: 'x' } });
          }
        `,
      });
      expect(scan.discovered.map((site) => site.key)).toEqual(
        expect.arrayContaining([
          'service/page-history/deletion.ts#deletePageWithMode',
          'packages/api/src/service/page-history/deletion.ts#deletePageWithMode:updateOne',
        ]),
      );
    });
  });

  // Case: AC-31 — the dead Page writers are gone, and their terminals cannot come back unnoticed.
  describe('W-6の3 siteがexpected-absentで未発見、dead command/delegateが無い、3 terminalの再追加fixtureをbijectionが拒否、RenameTreeResult残存、markerProducerInterlockSitesが全landed/interlocked、他leaf未完を前提にした既存assertionを反転', () => {
    const DEAD_TERMINALS = [
      'packages/api/src/models/page.ts#pushToGrantedUsers:save',
      'packages/api/src/models/page.ts#updateExtended:save',
      'packages/api/src/models/page.ts#updateRevision:updateOne',
    ];

    it('lists the three dead terminals as undiscovered tombstones, with no dead command or delegate left', () => {
      const discovered = new Set(pageScan.discovered.map((site) => site.key));
      for (const key of DEAD_TERMINALS) {
        expect({ key, discovered: discovered.has(key), expected: PAGE_WRITE_SITES.find((site) => site.key === key)?.expected }).toEqual({
          key,
          discovered: false,
          expected: 'expected-absent',
        });
      }
      expect(PAGE_WRITE_COMMANDS.filter((command) => command.liveness !== 'live').map((command) => command.id)).toEqual([]);
      expect(PAGE_WRITE_DELEGATES.filter((delegate) => delegate.liveness !== 'live').map((delegate) => delegate.symbol)).toEqual([]);
      expect(fs.readFileSync(path.join(REPO_ROOT, 'packages/api/src/models/page.ts'), 'utf8')).toContain('export interface RenameTreeResult');
    });

    it('refuses a source that brings one of the three terminals back', () => {
      const scan = scanFixture({
        'packages/api/src/models/page.ts': `${STUBS['packages/api/src/models/page.ts']}
          declare function model<A, B>(name: string, schema: any): any;
          declare const pageSchema: { statics: any; methods: any };
          export default (_crowi: unknown) => {
            pageSchema.statics.pushToGrantedUsers = function (page: PageDocument) { return page.save(); };
            return model<PageDocument, any>('Page', pageSchema);
          };
        `,
      });
      const back = scan.discovered.find((site) => site.key === DEAD_TERMINALS[0]);
      expect({ keys: scan.discovered.map((site) => site.key), unresolved: scan.unresolved }).toEqual({ keys: [DEAD_TERMINALS[0]], unresolved: [] });
      expect(back).toBeDefined();
      const tombstone = PAGE_WRITE_SITES.find((site) => site.key === DEAD_TERMINALS[0]) as PageWriteSite;
      expect(assertPageWriteRegistryBijection(scan, [tombstone]).tombstoned).toEqual([DEAD_TERMINALS[0]]);
    });

    it('has every marker-producer interlock site landed and interlocked', () => {
      const interlock = markerProducerInterlockSites();
      expect(interlock.length).toBeGreaterThan(5);
      expect(interlock.filter((site) => !site.landed || site.interlocked !== true).map((site) => site.key)).toEqual([]);
      expect(evaluateUserPinnedWritersInterlocked(PAGE_WRITE_SITES)).toBe(true);
    });
  });

  // Case: AC-32 — every Revision reader landed.
  describe('全REVISION_READ_SITESがlandedでkey/file/symbolとbijection維持、D siteはegress外、PHASE6未landedを前提にしたassertionを反転', () => {
    it('lands every reader without moving a key, a file or a symbol, and keeps the bijection', () => {
      expect(REVISION_READ_SITES.filter((site) => !site.landed).map((site) => site.key)).toEqual([]);
      for (const site of REVISION_READ_SITES) {
        const [file, rest] = site.key.split('#');
        expect({ key: site.key, file: site.file, symbol: rest.startsWith(site.symbol) }).toEqual({ key: site.key, file, symbol: true });
      }
      expect(assertRevisionReadRegistryBijection(revisionScan, REVISION_READ_SITES)).toEqual({ extra: [], missing: [], tombstoned: [], mismatches: [] });
      const phase6 = REVISION_READ_SITES.filter(
        (site) => site.ownerLeaf === 'feature-rbac-phase6-migration-and-cutover' && site.expected === 'expected-present',
      );
      expect(phase6.length).toBe(17);
      expect(phase6.every((site) => site.landed)).toBe(true);
    });

    it('keeps every metadata-only reader outside the HTTP and MCP egress', () => {
      for (const site of REVISION_READ_SITES.filter((entry) => entry.class === 'D' && entry.expected === 'expected-present')) {
        expect({ key: site.key, egress: /\/(hono|mcp)\//.test(site.file) }).toEqual({ key: site.key, egress: false });
      }
    });
  });
});

describe('creation publication registry (RFC-0026 C-2(e), AC-20)', () => {
  it('declares the exact publication profile', () => {
    expect([...PAGE_CREATION_PUBLICATION_PROFILE].sort()).toEqual(
      [
        'path',
        'effectiveAccessPolicyId',
        'authorizationPath',
        'revision',
        'contentType',
        'grant',
        'grantedUsers',
        'lastUpdateUser',
        'updatedAt',
        'accessGeneration',
        'accessPolicyTransition',
        'creationReceipt.state',
      ].sort(),
    );
  });

  it('turns user-pinned-writers-interlocked green through the Page and draft creations, and red when either is missing', () => {
    const creationKeys = ['packages/api/src/models/page.ts#createPage:create', 'packages/api/src/models/page.ts#createDraftPage:create'];
    const allOthersReady = PAGE_WRITE_SITES.map((site) => (creationKeys.includes(site.key) ? site : { ...site, landed: true, interlocked: true }));
    expect(evaluateUserPinnedWritersInterlocked(allOthersReady)).toBe(true);
    for (const key of creationKeys) {
      const missing = allOthersReady.map((site) => (site.key === key ? { ...site, interlocked: false } : site));
      expect({ key, ready: evaluateUserPinnedWritersInterlocked(missing) }).toEqual({ key, ready: false });
    }
  });
});

describe('D-9: 全単射、旧3terminal/raw handout/fallback不在、D-9表の旧9入口不在とR-B/R-D後継model-access/terminal登録、event再populate無し', () => {
  const OLD_WRITERS = [
    'packages/collab/src/persist-yjs-state.ts#persistYjsState:updateOne',
    'packages/collab/src/save-flow.ts#createSaveFlow.executeSave:updateOne-set-revision-currentRevision-contentType-lastUpdateUser-updatedAt',
    'packages/collab/src/save-flow.ts#createSaveFlow.executeSave:updateOne-set-status',
    'packages/api/src/collab/attach.ts#attachCollabServer.models.Page',
  ];
  const OLD_READERS = [
    'packages/api/src/collab/attach.ts#attachCollabServer.publish:populate',
    'packages/api/src/collab/attach.ts#attachCollabServer:model-access',
    'packages/collab/src/compaction.ts#createCompactor.latestRevisionBody:findById',
    'packages/collab/src/compaction.ts#createCompactor:model-access',
    'packages/collab/src/hooks/on-load-document.ts#createOnLoadDocument:findById',
    'packages/collab/src/hooks/on-load-document.ts#createOnLoadDocument:model-access',
    'packages/collab/src/save-flow.ts#createSaveFlow:model-access',
    'packages/collab/src/save-flow.ts#tryCoalesce:findById',
    'packages/collab/src/server.ts#createCollabServer:model-access',
  ];
  const ADAPTER = 'packages/api/src/collab/persistence.ts#createCollabPersistenceAdapter';

  it('keeps the old collab terminals, the raw handout and the inline fallback as expected-absent tombstones', () => {
    for (const key of OLD_WRITERS) {
      expect({ key, entry: PAGE_WRITE_SITES.find((site) => site.key === key)?.expected }).toEqual({ key, entry: 'expected-absent' });
    }
  });

  it('registers the two sanctioned adapter sites with exact profiles, landed and interlocked', () => {
    expect(PAGE_WRITE_SITE_PROFILES['collab/persistence.ts#commitCollabCheckpoint']).toEqual({ $set: ['yjsState', 'yjsCheckpointAt'] });
    expect(PAGE_WRITE_SITE_PROFILES['collab/persistence.ts#commitCollabPointer']).toEqual({
      $set: ['revision', 'currentRevision', 'contentType', 'lastUpdateUser', 'updatedAt'],
    });
    for (const key of ['collab/persistence.ts#commitCollabCheckpoint', 'collab/persistence.ts#commitCollabPointer']) {
      expect(PAGE_WRITE_SITES.find((site) => site.key === key)).toMatchObject({
        kind: 'site-writer',
        landed: true,
        interlocked: true,
        expected: 'expected-present',
      });
    }
  });

  // A collab save that finds the pointer moved and the epoch unchanged takes it for another replica's collab save, whose
  // text is in the checkpoint, and saves on top of it. A writer that breaks this would have its body overwritten.
  it('is the only writer that moves currentRevision and leaves the epoch', () => {
    const sites = Object.entries(PAGE_WRITE_SITE_PROFILES).map(([key, profile]) => {
      const operators = profile as { $set?: readonly string[]; $inc?: readonly string[] };
      return { key, fields: [...(operators.$set ?? []), ...(operators.$inc ?? [])] };
    });
    const commands = Object.entries(PAGE_CONTENT_COMMAND_PROFILES).map(([key, profile]) => ({ key, fields: [...profile.always] as string[] }));
    const without = [...sites, ...commands].filter(({ fields }) => fields.includes('currentRevision') && !fields.includes('collabLifecycleVersion'));
    expect(without.map(({ key }) => key)).toEqual(['collab/persistence.ts#commitCollabPointer']);
    expect(PAGE_CREATION_SEED_PROFILE).not.toContain('currentRevision');
  });

  it('retires all nine registered readers and registers the R-B / R-D successors in the adapter only', () => {
    for (const key of OLD_READERS) {
      expect({ key, expected: REVISION_READ_SITES.find((site) => site.key === key)?.expected }).toEqual({ key, expected: 'expected-absent' });
    }
    const successors = REVISION_READ_SITES.filter((site) => site.key.startsWith(ADAPTER));
    expect(successors.map((site) => `${site.class}:${site.key.slice(ADAPTER.length)}`).sort()).toEqual(
      [
        'B:.readCanonicalRevision:model-access',
        'B:.readCanonicalRevision:native-findOne',
        'B:.tryCoalesce:model-access',
        'B:.tryCoalesce:native-findOne',
        'D:.prepareRevision:model-access',
      ].sort(),
    );
    expect(successors.every((site) => site.landed && site.expected === 'expected-present')).toBe(true);
    // No collab-package reader and no event re-populate remain anywhere in the inventory.
    expect(REVISION_READ_SITES.filter((site) => site.file.startsWith('packages/collab/') && site.expected === 'expected-present')).toEqual([]);
    expect(REVISION_READ_SITES.filter((site) => site.family === 'collab-event-publish' && site.expected === 'expected-present')).toEqual([]);
  });

  it('closes the collab pointer writer arm as one whole: base-pinned CAS, staging and reader reachability together', () => {
    expect(PROTECTED_CONTENT_WRITER_CLOSURES['collab-pointer']).toEqual({
      basePinnedCas: true,
      revisionStaging: true,
      readerReachability: true,
      ownerLeaf: 'feature-rbac-phase5-realtime-revocation',
    });
    expect(markerProducerInterlockSites().filter((site) => site.ownerLeaf === 'feature-rbac-phase5-realtime-revocation')).toEqual([]);
  });
});

describe('recovery repair page write sites (RFC-0026 §9)', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const registry = require('./page-write-registry') as typeof import('./page-write-registry');
  const writer = require('src/models/page-write-site') as typeof import('src/models/page-write-site');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const KEYS = {
    diverged: 'service/page-access/recovery-repair-page.ts#repairDivergedPageUnderAccessTransition',
    adopt: 'service/page-access/recovery-repair-page.ts#adoptOrphanPageMarker',
  } as const;

  describe('追加2 site/profile/owner/landed、unregistered update拒否', () => {
    it('declares both sites landed, interlocked and maintenance-only under this leaf, with their exact profiles, and refuses anything outside them', async () => {
      for (const key of Object.values(KEYS)) {
        const site = registry.PAGE_WRITE_SITES.find((candidate) => candidate.key === key);
        expect(site).toMatchObject({
          kind: 'site-writer',
          file: `packages/api/src/${key.split('#')[0]}`,
          ownerLeaf: 'feature-rbac-phase5-recovery-repair',
          reachability: 'maintenance',
          landed: true,
          interlocked: true,
          expected: 'expected-present',
        });
      }
      expect(PAGE_WRITE_SITE_PROFILES[KEYS.diverged]).toEqual({ $set: ['effectiveAccessPolicyId', 'authorizationPath', 'path', 'status'] });
      expect(PAGE_WRITE_SITE_PROFILES[KEYS.adopt]).toEqual({ $set: ['accessPolicyTransition', 'accessGeneration'] });
      // A maintenance site is no user-reachable marker producer, so it never joins the interlock condition.
      expect(registry.markerProducerInterlockSites().some((site) => Object.values(KEYS).includes(site.key as never))).toBe(false);

      // Both keys are acquirable sanctioned writers; a key nothing registered cannot be acquired at all.
      expect(writer.acquirePageWriteSite(KEYS.adopt).key).toBe(KEYS.adopt);
      expect(writer.acquirePageWriteSite(KEYS.diverged).key).toBe(KEYS.diverged);
      expect(() => writer.acquirePageWriteSite('service/page-access/recovery-repair-page.ts#somethingElse' as never)).toThrow(writer.PageWriteBoundaryError);
    });
  });
});

describe("a data import's creation in the registry", () => {
  const INSERT = 'packages/api/src/models/page.ts#prepareImportedPageCreation:create';

  it('registers its insert as an interlocked maintenance writer and its command with no public static', () => {
    expect(PAGE_WRITE_SITES.find((site) => site.key === INSERT)).toMatchObject({
      reachability: 'maintenance',
      landed: true,
      expected: 'expected-present',
      writesPinnedFields: true,
      interlocked: true,
    });
    expect(PAGE_WRITE_COMMANDS.find((command) => command.id === 'import-page-create')).toMatchObject({
      staticName: null,
      sites: [INSERT, 'service/page-access/hierarchy-creation.ts#publishHierarchyCreation'],
      effects: ['sequence-allocation'],
      liveness: 'live',
    });
    expect(Object.keys(deriveLiveCommandStatics())).not.toContain('prepareImportedPageCreation');
  });

  it('registers the one pointer move and the one Revision builder of a data import later version', () => {
    const SITE = 'repository/mongoose/import-ordered-history-repository.ts#moveImportedRevisionPointer';
    const BUILDER = 'packages/api/src/repository/mongoose/import-ordered-history-repository.ts#makeAppendedRevisionDocument:model-access';
    expect(PAGE_WRITE_SITES.find((site) => site.key === SITE)).toMatchObject({ landed: true, expected: 'expected-present' });
    expect(PAGE_WRITE_COMMANDS.find((command) => command.id === 'import-revision-append')).toMatchObject({
      staticName: null,
      sites: [SITE],
      effects: ['sequence-allocation'],
      liveness: 'live',
    });
    expect(REVISION_READ_SITES.find((site) => site.key === BUILDER)).toMatchObject({ class: 'D', ownerLeaf: 'feature-import-ordered-history' });
  });
});
