import fs from 'node:fs';
import * as path from 'node:path';
import type * as ts from 'typescript';
import { PAGE_WRITE_SITE_PROFILES } from 'src/models/page-write-site-keys';
import {
  assertPageWriteRegistryBijection,
  assertRevisionReadRegistryBijection,
  createFixtureProgram,
  createRepoProgram,
  derivePinnedFlag,
  listScanFiles,
  listSourceRoots,
  scanDeadSymbolCallers,
  scanPageWriteSites,
  scanRevisionReadSites,
} from 'src/test/page-write-source-scan';
import { ACTIVATION_REQUIRED_CLOSURES } from './model-authority-readiness';
import {
  markerProducerInterlockSites,
  PAGE_WRITE_COMMANDS,
  PAGE_WRITE_DELEGATES,
  PAGE_WRITE_SITES,
  PINNED_PAGE_FIELDS,
  PLUGIN_MODEL_ACCESS_ALLOWLIST,
  REVISION_READ_SITES,
  type PageWriteSite,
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
      expect(entry.ownerLeaf).toMatch(/^feature-rbac-/);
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

    describe('discovers and registers the portal and backlink readers beside the unchanged findPage pair, owned by the mutation leaf and not landed', () => {
      it('L-6の新2site・B-1のmodel-accessとfindPage既存pairがexact bijectionを満たしextra / missing / tombstoned / mismatchesが空', () => {
        const discovered = new Set(revisionScan.discovered.map((site) => site.key));
        const byKey = new Map(REVISION_READ_SITES.map((site) => [site.key, site]));
        for (const [key, kind, family] of [
          ['packages/api/src/models/page.ts#findPage:findById', 'terminal-read', 'explicit-revision-page'],
          ['packages/api/src/models/page.ts#findPage:model-access', 'model-access', 'explicit-revision-page'],
          ['packages/api/src/models/page.ts#findPortalPage:findById', 'terminal-read', 'explicit-revision-page'],
          ['packages/api/src/models/page.ts#findPortalPage:model-access', 'model-access', 'explicit-revision-page'],
          ['packages/api/src/models/backlink.ts#findByPageId:model-access', 'model-access', 'backlink-source-revision'],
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
            landed: false,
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
    // The search-mongo driver's batched body pass still reads Revisions from exactly one site in `query`,
    // registered as a class B search-plugin-capture reader, and nothing else in the plugin reads them.
    const pluginKeys = revisionScan.discovered.map((site) => site.key).filter((key) => key.startsWith('packages/plugin-search-mongo/'));
    expect(pluginKeys.sort()).toEqual([
      'packages/plugin-search-mongo/src/driver.ts#createMongoSearchDriver.query:find',
      'packages/plugin-search-mongo/src/driver.ts#createMongoSearchDriver:model-access',
    ]);
    const find = REVISION_READ_SITES.find((site) => site.key === 'packages/plugin-search-mongo/src/driver.ts#createMongoSearchDriver.query:find');
    expect(find).toMatchObject({ kind: 'terminal-read', class: 'B', family: 'search-plugin-capture' });
    expect(assertRevisionReadRegistryBijection(revisionScan, REVISION_READ_SITES)).toEqual({ extra: [], missing: [], tombstoned: [], mismatches: [] });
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
    for (const key of [
      'packages/api/src/migration/runner.ts#buildContext.invalidateYjsPersistence:updateMany',
      'packages/api/src/migration/migrations/page-status-default.ts#fn:updateMany',
      'packages/api/src/migration/migrations/relocate-reserved-api-paths.ts#fn:updateOne',
      'packages/api/src/migration/migrations/page-liker-seenusers-to-relations.ts#fn:updateMany-unset-liker-seenUsers',
      'packages/api/src/util/dedup-users.ts#reassignUserReferences:updateMany-set-creator-lastUpdateUser',
      'packages/api/src/util/dedup-users.ts#reassignUserReferences:updateMany-addToSet-grantedUsers-liker-seenUsers',
      'packages/api/src/util/dedup-users.ts#reassignUserReferences:updateMany-pull-grantedUsers-liker-seenUsers',
      'packages/api/src/hono/handlers/draft.ts#registerDraftRoutes:create',
      'packages/api/src/models/page.ts#createPage:create',
      'packages/collab/src/persist-yjs-state.ts#persistYjsState:updateOne',
    ]) {
      expect({ key, discovered: discovered.has(key), registered: keys.has(key) }).toEqual({ key, discovered: true, registered: true });
    }
    // The finite table expansion picks the `pages` arm out of the literal reference tables, with its fields.
    const dedupSet = pageScan.discovered.find((site) => site.key.endsWith('updateMany-set-creator-lastUpdateUser'));
    expect(dedupSet).toMatchObject({ receiverKind: 'native-collection', operators: ['$set'], fields: ['creator', 'lastUpdateUser'] });
    // The read-only `pages` alias in chooseSurvivor (countDocuments only) is not a write site.
    expect([...discovered].filter((key) => key.includes('#chooseSurvivor'))).toEqual([]);
    // The injected-parameter checkpoint (`persistYjsState`) resolves through every call site to the Page handout.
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

    const bySymbol = (needle: string) => PAGE_WRITE_SITES.find((site) => site.key.includes(needle));
    for (const needle of ['#createPage:create', '#deletePageWithMode:deleteOne', '#updatePageProperty:updateOne']) {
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
    expect(sorted(acquires.map((site) => site.key))).toEqual(sorted(Object.keys(PAGE_WRITE_SITE_PROFILES)));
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
        }
      `,
    });
    expect(scan.discovered.map((site) => `${site.kind}:${site.key}`)).toEqual(['site-writer:service/y.ts#work']);
    expect(scan.unresolved).toEqual([]);
    expect(scan.siteWriterWrites.map((write) => write.operation).sort()).toEqual(['findOneAndUpdate', 'updateOne']);
    // In the real tree every sanctioned writer call is classified this way and nothing is unresolved.
    expect(pageScan.siteWriterWrites.length).toBeGreaterThan(5);
    expect(pageScan.unresolved).toEqual([]);
  });

  it('registers enterTransition as one set plus inc site and excludes delegated exitTransition from the site bijection', () => {
    const enter = PAGE_WRITE_SITES.find((site) => site.key === 'service/page-history/transition.ts#enterTransition');
    expect(enter).toMatchObject({ kind: 'site-writer', landed: true, writesPinnedFields: true });
    expect(PAGE_WRITE_SITE_PROFILES['service/page-history/transition.ts#enterTransition']).toEqual({
      $set: ['path', 'status', 'historyTransition'],
      $inc: ['collabLifecycleVersion'],
    });
    // exitTransition hands its write to runPageEventCommand: a delegate, never a site of its own.
    const exit = PAGE_WRITE_DELEGATES.find((delegate) => delegate.symbol === 'exitTransition');
    expect(exit).toMatchObject({ delegatesTo: 'page-event', liveness: 'live' });
    expect(PAGE_WRITE_SITES.some((site) => site.symbol.includes('exitTransition'))).toBe(false);
    expect(pageScan.discovered.some((site) => site.key.includes('exitTransition'))).toBe(false);
    expect(PAGE_WRITE_COMMANDS.find((command) => command.id === 'enter-history-transition')?.shape).toContain('$inc { collabLifecycleVersion: 1 }');
  });

  it('marks quietRewrite and dead updateExtended save pinned and keeps the latter interlocked until its caller-zero deletion gate', () => {
    const quiet = PAGE_WRITE_SITES.find((site) => site.key.endsWith('#quietRewrite:save'));
    const extended = PAGE_WRITE_SITES.find((site) => site.key.endsWith('#updateExtended:save'));
    expect(quiet).toMatchObject({ writesPinnedFields: true, reachability: 'maintenance', ownerLeaf: 'feature-rbac-phase3-mutation-levels' });
    expect(extended).toMatchObject({ writesPinnedFields: true, reachability: 'user', ownerLeaf: 'feature-rbac-phase4-hierarchy-operations' });
    // The dead but user-reachable save stays in the marker-producer interlock set until the method is deleted.
    expect(markerProducerInterlockSites().map((site) => site.key)).toContain(extended?.key);
    expect(PAGE_WRITE_COMMANDS.find((command) => command.id === 'update-extended')).toMatchObject({ liveness: 'dead' });
    // Its landed judgement is the caller-zero gate: no production caller references it.
    const callers = scanDeadSymbolCallers(program, { repoRoot: REPO_ROOT, deadNames: ['updateExtended', 'updateSlackChannel'] });
    expect(callers).toEqual([]);
  });

  it('keeps only terminal Page callsites in the site bijection and verifies dead command and delegate symbols have zero production callers while preserving RenameTreeResult', () => {
    // Delegate-only symbols are not sites.
    const delegateSymbols = new Set(PAGE_WRITE_DELEGATES.map((delegate) => delegate.symbol));
    for (const symbol of ['deletePage', 'revertDeletedPage', 'renameTree', 'updateSlackChannel', 'exitTransition', 'updatePage']) {
      expect(delegateSymbols.has(symbol)).toBe(true);
      expect(PAGE_WRITE_SITES.some((site) => site.kind === 'terminal' && site.symbol === symbol)).toBe(false);
    }
    // The terminal sites that dead commands reach stay registered.
    for (const needle of [
      '#updatePageProperty:updateOne',
      '#pushToGrantedUsers:save',
      '#updateExtended:save',
      '#updateRevision:updateOne',
      '#createPage:create',
    ]) {
      expect(PAGE_WRITE_SITES.some((site) => site.key.endsWith(needle))).toBe(true);
    }

    const deadNames = PAGE_WRITE_DELEGATES.filter((delegate) => delegate.liveness === 'dead' && !delegate.symbol.includes('#')).map(
      (delegate) => delegate.symbol,
    );
    expect(deadNames).toEqual(
      expect.arrayContaining(['deletePage', 'revertDeletedPage', 'renameTree', 'pushToGrantedUsers', 'updateExtended', 'updateSlackChannel', 'updateRevision']),
    );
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

  it('detects cast-wrapped plugin metadata writes and registers PluginContext Page model as a separate access path', () => {
    const keys = pageScan.discovered.map((site) => site.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        'packages/api/src/plugin/plugin-context.ts#makePageMetadataAccessor.set:updateOne',
        'packages/api/src/plugin/plugin-context.ts#makePageMetadataAccessor.remove:updateOne',
        "packages/api/src/plugin/plugin-context.ts#PluginContext.model('Page')",
      ]),
    );
    const boundary = PAGE_WRITE_SITES.find((site) => site.key === "packages/api/src/plugin/plugin-context.ts#PluginContext.model('Page')");
    expect(boundary).toMatchObject({ kind: 'access-path', landed: false, ownerLeaf: 'feature-rbac-phase6-migration-and-cutover' });
    // The two metadata writers are separate terminal sites owned by the mutation-level leaf; the boundary is a distinct class.
    for (const key of ['makePageMetadataAccessor.set', 'makePageMetadataAccessor.remove']) {
      const site = PAGE_WRITE_SITES.find((entry) => entry.key.includes(key));
      expect(site).toMatchObject({
        kind: 'terminal',
        ownerLeaf: 'feature-rbac-phase3-mutation-levels',
        landed: false,
        expected: 'expected-present',
        passthrough: true,
      });
    }
  });

  it('C-4 の ownerLeaf PHASE3 / landed false と Page writer 非追加', () => {
    // The page-history repair site moved with Revision staging and reachability to the mutation-levels leaf, still not landed.
    const repair = PAGE_WRITE_SITES.find((site) => site.key === 'packages/api/src/service/page-history/repair.ts#claimAndAssignSequence:updateOne');
    expect(repair).toMatchObject({ ownerLeaf: 'feature-rbac-phase3-mutation-levels', landed: false, reachability: 'maintenance' });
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
    // Today some of them are not landed, so the marker-producing arm cannot be enabled.
    expect(interlock.some((site) => !site.landed)).toBe(true);
    // Landed writers of pinned fields in this leaf: the phase 1 sanctioned writers.
    expect(interlock.filter((site) => site.landed).every((site) => site.ownerLeaf === 'feature-rbac-phase1-authorization-operations')).toBe(true);
    expect(ACTIVATION_REQUIRED_CLOSURES['page-marker-producers']).toEqual(
      expect.arrayContaining(['creation-protocol', 'recovery-repair-resumer', 'marker-hidden-read-closure', 'user-pinned-writers-interlocked']),
    );
  });
});
