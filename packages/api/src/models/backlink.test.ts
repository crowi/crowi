import { faker } from '@faker-js/faker';
import mongoose from 'mongoose';
import { pageListScopeToViewer } from 'src/models/page-list-read-filter';
import { createMongooseBacklinkRepository } from 'src/repository/mongoose/backlink-repository';
import type { BacklinkReadRow } from 'src/repository/backlink-repository';
import type { PageListReadScope } from 'src/service/page-list-read-scope';
import { readPageListScope } from 'src/service/page-authorization-read';
import { renamePageCommand } from 'src/service/page-history/commands/rename';
import { seedStoredArtifactPage } from 'src/test/artifact-fixtures';
import {
  type BacklinkContractScenario,
  type BacklinkRepositoryContractHarness,
  describeBacklinkRepositoryContract,
} from 'src/test/backlink-repository-contract';
import { crowi, Fixture, randomUsername } from 'src/test/setup';
import { creationFor, updatePageForTest } from 'src/test/page-write-helpers';

// pageEvent.on('create' | 'update') schedules Backlink.createBySavedPage
// in a microtask; await a few event-loop turns so assertions read the
// settled Mongo state.
// pageEvent.on('create' | 'update') schedules Backlink.createBySavedPage as a
// fire-and-forget chain whose internal awaits produce additional microtasks
// and I/O round-trips. We poll by yielding the event loop until the expected
// Backlink documents appear, with a safety bound.
const waitForBacklinks = async (Backlink, filter, expectedCount, maxTicks = 50) => {
  // Deterministically wait for the tracked fire-and-forget
  // Backlink.createBySavedPage chain (wrapped via crowi.trackSideEffect in the
  // flake-hardening work) to settle, rather than hoping a fixed tick budget
  // outlasts the I/O under parallel load. The poll stays as a backstop.
  await crowi.drainSideEffects();
  for (let i = 0; i < maxTicks; i += 1) {
    const found = await Backlink.find(filter);
    if (found.length === expectedCount) return found;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return Backlink.find(filter);
};

describe('Backlink', () => {
  let Backlink;
  let Page;
  let Revision;
  let user;

  beforeAll(() => {
    Backlink = crowi.model('Backlink');
    Page = crowi.model('Page');
    Revision = crowi.model('Revision');
  });

  beforeAll(async () => {
    const createdUsers = await Fixture.generate('User', [{ name: faker.person.fullName(), username: randomUsername(), email: faker.internet.email() }]);
    user = createdUsers[0];
  });

  describe('.removeByPageIdForHardDelete', () => {
    it("removeByPageIdForHardDelete deletes inbound, outbound, and self-reference rows in exactly one deleteMany call with the $or filter (asserted via jest.spyOn(Backlink, 'deleteMany')), preserves unrelated rows, and is idempotent", async () => {
      const pageId = new mongoose.Types.ObjectId();
      const inboundFromId = new mongoose.Types.ObjectId();
      const outboundToId = new mongoose.Types.ObjectId();
      const revisionId = new mongoose.Types.ObjectId();
      const unrelatedId = new mongoose.Types.ObjectId();

      await Backlink.create({ page: pageId, fromPage: inboundFromId, fromRevision: revisionId }); // inbound: pageId is the link target
      await Backlink.create({ page: outboundToId, fromPage: pageId, fromRevision: revisionId }); // outbound: pageId is the link source
      await Backlink.create({ page: pageId, fromPage: pageId, fromRevision: revisionId }); // self-reference
      await Backlink.create({ page: unrelatedId, fromPage: unrelatedId, fromRevision: revisionId }); // unrelated

      const deleteManySpy = jest.spyOn(Backlink, 'deleteMany');
      let result: { deletedCount: number };
      try {
        result = await Backlink.removeByPageIdForHardDelete(pageId);
        expect(deleteManySpy).toHaveBeenCalledTimes(1);
        expect(deleteManySpy).toHaveBeenCalledWith({ $or: [{ page: pageId }, { fromPage: pageId }] });
      } finally {
        deleteManySpy.mockRestore();
      }

      expect(result).toEqual({ deletedCount: 3 });
      expect(await Backlink.countDocuments({ $or: [{ page: pageId }, { fromPage: pageId }] })).toBe(0);
      expect(await Backlink.countDocuments({ $or: [{ page: unrelatedId }, { fromPage: unrelatedId }] })).toBe(1);

      const rerun = await Backlink.removeByPageIdForHardDelete(pageId);
      expect(rerun).toEqual({ deletedCount: 0 });
    });

    it('removeByPageIdForHardDelete throws without calling deleteMany when pageId is nullish', async () => {
      const deleteManySpy = jest.spyOn(Backlink, 'deleteMany');

      try {
        await expect(Backlink.removeByPageIdForHardDelete(null)).rejects.toThrow(TypeError);
        await expect(Backlink.removeByPageIdForHardDelete(undefined)).rejects.toThrow(TypeError);
        expect(deleteManySpy).not.toHaveBeenCalled();
      } finally {
        deleteManySpy.mockRestore();
      }
    });
  });

  describe('.createByAllPages', () => {
    beforeAll(async () => {
      await Page.deleteMany({});
      await Revision.deleteMany({});
      const createPath = () => '/' + faker.lorem.slug();
      const createPaths = () => [...Array(3)].map(createPath);
      const createPage = (path, body = 'test') => Page.createPage(path, body, user, { creation: creationFor(user) });
      const destPaths = createPaths();
      const srcPaths = createPaths();
      const appUrl = crowi.baseUrl;

      await Promise.all(destPaths.map((path) => createPage(path)));
      const pages = await Promise.all([
        createPage(srcPaths[0], `<${destPaths[0]}>`),
        createPage(srcPaths[1], `[test](${appUrl}${destPaths[1]})`),
        createPage(srcPaths[2], `${appUrl}${destPaths[2]}`),
      ]);

      await Backlink.deleteMany({});
    });

    test('should have all backlinks', async () => {
      const pages = await Backlink.createByAllPages();
      expect(pages).toHaveLength(3);
    });
  });

  // Page.createPage persists the Page first and only then creates its Revision,
  // with no compensating delete if the Revision step fails (models/page.ts) — so
  // a Page with no `revision` survives indefinitely. createByAllPages scans
  // `Page.find({})` unfiltered, so such a Page reaches the rebuild loop.
  describe('.createByAllPages with a revision-less Page', () => {
    beforeEach(async () => {
      await Promise.all([Page.deleteMany({}), Revision.deleteMany({}), Backlink.deleteMany({})]);

      // Inserted FIRST so it sits at index 0 of the unsorted `Page.find({})`
      // result, i.e. the rebuild loop's page lookup always evaluates it.
      await Page.create({
        path: '/' + faker.lorem.slug() + '-orphan',
        creator: user,
        lastUpdateUser: user,
        grant: 1,
        status: 'published',
      });

      const targetPath = '/' + faker.lorem.slug() + '-target';
      await Page.createPage(targetPath, '# target', user, { creation: creationFor(user) });
      await Page.createPage('/' + faker.lorem.slug() + '-source', `link: <${targetPath}>`, user, { creation: creationFor(user) });

      // `Page.createPage` only emits the create event; the backlink write it
      // schedules is fire-and-forget (events/page.ts registerBacklinks). Without
      // this barrier the delete below can overtake that pending write, leaving a
      // second writer live while a test runs the rebuild — both then delete, and
      // both insert the same source->target row (there is no compound unique
      // index), so the rebuild's count comes out at 2. Draining is exact rather
      // than a tick budget: registerBacklinks puts the deferred promise into the
      // tracked set synchronously, so once these creates return the set already
      // holds them, and drainSideEffects loops until it is empty.
      await crowi.drainSideEffects();
      await Backlink.deleteMany({});
    });

    test('rebuilds instead of crashing on the revision-less Page', async () => {
      await expect(Backlink.createByAllPages()).resolves.toBeDefined();
      expect(await Backlink.countDocuments({})).toBe(1);
    });

    test('does not delete existing backlinks when link resolution throws (resolve-before-delete ordering)', async () => {
      // The property the ordering fix buys: a throw during resolution must
      // leave the previous rows in place. Before the fix `deleteMany` ran
      // first unconditionally, so this ended with zero backlinks and no way
      // back — and this rebuild is itself the documented recovery path.
      // Mirrors the `createBySavedPage` ordering test below.
      await Backlink.createByAllPages();
      expect(await Backlink.countDocuments({})).toBe(1);

      const deleteSpy = jest.spyOn(Backlink, 'deleteMany');
      const realFind = Page.find.bind(Page);
      let findCalls = 0;
      // Call 1 is the page scan; every later call comes from `computeBacklinkTargets`, i.e. the resolution phase.
      const findSpy = jest.spyOn(Page, 'find').mockImplementation((...args) => {
        findCalls += 1;
        if (findCalls === 1) return realFind(...args);
        throw new Error('simulated resolution failure');
      });

      try {
        await expect(Backlink.createByAllPages()).rejects.toMatchObject({ code: 'backlink-read-failed' });
        expect(deleteSpy).not.toHaveBeenCalled();
        expect(await Backlink.countDocuments({})).toBe(1);
      } finally {
        findSpy.mockRestore();
        deleteSpy.mockRestore();
      }
    });
  });

  describe('.rebuildAllPages', () => {
    const { ObjectId } = mongoose.Types;

    beforeEach(async () => {
      await crowi.drainSideEffects();
      await Promise.all([Page.deleteMany({}), Revision.deleteMany({}), Backlink.deleteMany({})]);
    });

    const create = (path: string, body: string) => Page.createPage(path, body, user, { creation: creationFor(user) });

    /** A Page and its current Revision written natively, so no save side effect registers anything. */
    const insertPage = async (path: string, body: unknown, over: { page?: object; revision?: object } = {}) => {
      const pageId = new ObjectId();
      const revisionId = new ObjectId();
      await Page.collection.insertOne({ _id: pageId, path, status: 'published', grant: 1, redirectTo: null, revision: revisionId, ...over.page });
      await Revision.collection.insertOne({ _id: revisionId, page: pageId, path, body, ...over.revision });
      return { _id: pageId, revisionId, path };
    };

    const edges = async () => {
      const rows = await Backlink.find({}).lean();
      return rows.map((row) => `${row.fromPage}>${row.page}@${row.fromRevision}`).sort();
    };

    const staleRow = (fromPage: unknown, to: unknown = new ObjectId()) => Backlink.create({ page: to, fromPage, fromRevision: new ObjectId() });

    const rebuild = (options: object = {}) => Backlink.rebuildAllPages({ dryRun: false, ...options });

    test('AC-1: rebuilds the same link set a save registers, excluding self-links and duplicates', async () => {
      const byPath = await create('/R/by-path', '# t');
      const relative = await create('/R/sub/relative', '# t');
      const spaced = await create('/R/my page', '# t');
      const byId = await create('/R/by-id', '# t');
      const absolute = await create('/R/absolute', '# t');
      const body = [
        `</R/by-path> </R/by-path> [a](/R/by-path)`,
        '[r](relative)',
        '[s](/R/my page)',
        `${crowi.baseUrl}/${byId._id}`,
        `${crowi.baseUrl}/R/absolute`,
        '</R/sub/source>',
      ].join('\n\n');
      await create('/R/sub/source', body);
      await create('/R/sub/twin', body);
      await crowi.drainSideEffects();
      const saved = await edges();
      await Backlink.deleteMany({});

      const summary = await rebuild();

      expect(await edges()).toEqual(saved);
      const source = await Page.findOne({ path: '/R/sub/source' });
      const targets = (await Backlink.find({ fromPage: source._id })).map((row) => String(row.page)).sort();
      expect(targets).toEqual([byPath, relative, spaced, byId, absolute].map((page) => String(page._id)).sort());
      expect(summary).toMatchObject({ backlinksWritten: saved.length, backlinksExpected: saved.length, interrupted: false });
    });

    test('AC-1: the Page cursor crosses a batch boundary', async () => {
      await insertPage('/R/target', '# t');
      await Promise.all(Array.from({ length: 101 }, (_, i) => insertPage(`/R/many-${i}`, '</R/target>')));

      const summary = await rebuild();

      expect(summary).toMatchObject({ pagesScanned: 102, backlinksWritten: 101 });
      expect(await Backlink.countDocuments({})).toBe(101);
    });

    test('AC-2: revision-less, artifact, empty, legacy, redirect stub and orphan sources', async () => {
      const target = await insertPage('/R/target', '# t');
      const legacy = await insertPage('/R/legacy', '</R/target>');
      await Revision.collection.updateOne({ _id: legacy.revisionId }, { $unset: { page: '' } });
      const artifact = await insertPage('/R/artifact', '</R/target>', { revision: { contentType: 'artifact' } });
      const empty = await insertPage('/R/empty', '');
      const revisionless = await insertPage('/R/revisionless', '</R/target>', { page: { revision: null } });
      const stub = await insertPage('/R/stub', '</R/target>', { page: { redirectTo: '/R/target' } });
      const orphan = new ObjectId();
      for (const id of [artifact._id, empty._id, revisionless._id, stub._id, orphan]) await staleRow(id, target._id);

      const dry = await rebuild({ dryRun: true });
      expect(dry).toMatchObject({ backlinksExpected: 1, backlinksWritten: 0, orphanRows: 1 });
      expect(await Backlink.countDocuments({})).toBe(5);

      const summary = await rebuild();

      expect(summary).toMatchObject({ backlinksWritten: 1, orphanRows: 1 });
      expect(await edges()).toEqual([`${legacy._id}>${target._id}@${legacy.revisionId}`]);
    });

    test('AC-2: the redirect stub a rename leaves behind links to nothing', async () => {
      const page = await create('/R/before', '# t');
      const outcome = await renamePageCommand(crowi, {
        page: await Page.findById(page._id),
        fromPath: '/R/before',
        toPath: '/R/after',
        fromStatus: page.status ?? null,
        fromStatusPresent: page.status != null,
        operationId: 'backlink-rebuild-rename',
        actor: user._id,
        user,
        source: 'web',
        createRedirectPage: true,
      });
      expect(outcome.redirectCreated).toBe(true);
      await crowi.drainSideEffects();
      const stub = await Page.findOne({ path: '/R/before' });
      expect(stub.redirectTo).toBe('/R/after');
      await staleRow(stub._id);

      await rebuild();

      expect(await Backlink.countDocuments({ fromPage: stub._id })).toBe(0);
    });

    test.each([
      ['a Revision naming another Page', '# t', { page: new ObjectId() }],
      ['a stage naming another Page', '# t', { authorizationStage: { id: new ObjectId(), pageId: new ObjectId(), accessVectorDigest: 'd' } }],
      ['a numeric body', 42, {}],
    ])('AC-2: stops with a fixed error on %s and keeps the rows', async (_label, body, revision) => {
      const source = await insertPage('/R/bad', body, { revision });
      await staleRow(source._id);
      const before = await edges();

      await expect(rebuild()).rejects.toMatchObject({
        code: 'backlink-read-failed',
        pageId: String(source._id),
        message: `backlink-read-failed (page ${source._id})`,
      });
      expect(await edges()).toEqual(before);
    });

    test('AC-3: a failed insert keeps the old rows, other sources are untouched, and a re-run converges without duplicates', async () => {
      const target = await insertPage('/R/target', '# t');
      const other = await insertPage('/R/other', '</R/target>');
      const source = await insertPage('/R/source', '</R/target> </R/other>');
      await Backlink.create({ page: target._id, fromPage: source._id, fromRevision: source.revisionId });
      await Backlink.create({ page: target._id, fromPage: source._id, fromRevision: source.revisionId });
      await Backlink.create({ page: new ObjectId(), fromPage: source._id, fromRevision: new ObjectId() });
      const sourceRows = () => Backlink.find({ fromPage: source._id }).sort({ _id: 1 });
      const before = (await sourceRows()).map((row) => String(row._id));

      const realInsert = Backlink.insertMany.bind(Backlink);
      const insertSpy = jest.spyOn(Backlink, 'insertMany').mockImplementation((docs: any) => {
        if (String(docs[0].fromPage) === String(source._id)) return Promise.reject(new Error('simulated insert failure'));
        return realInsert(docs) as any;
      });
      try {
        await expect(rebuild()).rejects.toMatchObject({ code: 'backlink-write-failed', pageId: String(source._id) });
      } finally {
        insertSpy.mockRestore();
      }
      expect((await sourceRows()).map((row) => String(row._id))).toEqual(before);
      expect(await Backlink.countDocuments({ fromPage: other._id })).toBe(1);

      await rebuild();
      await rebuild();

      const rows = await sourceRows();
      expect(rows.map((row) => String(row.page)).sort()).toEqual([String(target._id), String(other._id)].sort());
      // The oldest of the identical rows is the one kept.
      expect(String(rows[0]._id)).toBe(before[0]);
      expect(await Backlink.countDocuments({ fromPage: other._id })).toBe(1);
    });

    test('AC-3: a source over the record limit is rejected and keeps its rows', async () => {
      const sourceId = new ObjectId();
      await staleRow(sourceId);
      const before = await edges();
      const targets = Array.from({ length: 100_001 }, () => new ObjectId());

      await expect(Backlink.replaceSourceBacklinks(sourceId, new ObjectId(), targets)).rejects.toMatchObject({
        code: 'backlink-limit',
        pageId: String(sourceId),
      });
      expect(await edges()).toEqual(before);
    });

    test('AC-4: stops at a Page boundary and reports only what completed', async () => {
      await insertPage('/R/target', '# t');
      await insertPage('/R/a', '</R/target>');
      await insertPage('/R/b', '</R/target>');
      let scanned = 0;

      const summary = await rebuild({ shouldStop: () => scanned >= 2, onProgress: (event) => (scanned = event.pagesScanned) });

      expect(summary).toMatchObject({ pagesScanned: 2, backlinksWritten: 1, interrupted: true });
      expect(await Backlink.countDocuments({})).toBe(1);
    });

    describe('AC-5: a source that moves during the rebuild', () => {
      const moveDuringCompute = (times: number, move: () => Promise<unknown>) => {
        const real = Backlink.computeBacklinkTargets.bind(Backlink);
        let moved = 0;
        return jest.spyOn(Backlink, 'computeBacklinkTargets').mockImplementation(async (input: any) => {
          const targets = await real(input);
          if (input.path.startsWith('/R/source') && moved < times) {
            moved += 1;
            await move();
          }
          return targets;
        });
      };

      test('is retried once from its latest state', async () => {
        const first = await insertPage('/R/first', '# t');
        const second = await insertPage('/R/second', '# t');
        const source = await insertPage('/R/source', '</R/first>');
        const next = new ObjectId();
        await Revision.collection.insertOne({ _id: next, page: source._id, path: source.path, body: '</R/second>' });
        const spy = moveDuringCompute(1, () => Page.collection.updateOne({ _id: source._id }, { $set: { revision: next } }));
        try {
          await rebuild();
        } finally {
          spy.mockRestore();
        }

        expect(await edges()).toEqual([`${source._id}>${second._id}@${next}`]);
        expect(await Backlink.countDocuments({ page: first._id })).toBe(0);
      });

      test('stops when it moves twice', async () => {
        const source = await insertPage('/R/source', '# t');
        let n = 0;
        const spy = moveDuringCompute(2, () => Page.collection.updateOne({ _id: source._id }, { $set: { path: `/R/source-${(n += 1)}` } }));
        try {
          await expect(rebuild()).rejects.toMatchObject({ code: 'backlink-source-changed', pageId: String(source._id) });
        } finally {
          spy.mockRestore();
        }
      });

      test('leaves the rows of a source that disappeared to the orphan pass', async () => {
        const target = await insertPage('/R/target', '# t');
        const source = await insertPage('/R/source', '</R/target>');
        await staleRow(source._id, target._id);
        const spy = moveDuringCompute(1, () => Page.collection.deleteOne({ _id: source._id }));
        try {
          expect(await rebuild()).toMatchObject({ orphanRows: 1, backlinksWritten: 0 });
        } finally {
          spy.mockRestore();
        }
        expect(await Backlink.countDocuments({})).toBe(0);
      });

      test('keeps a rebuilt row readable through the backlink reader', async () => {
        const target = await create('/R/target', '# t');
        const source = await create('/R/source', '</R/target>');
        await crowi.drainSideEffects();
        await Backlink.deleteMany({});

        await rebuild();

        const scope = await readPageListScope(crowi, user._id, 'any');
        const found = await Backlink.findByPageId(target._id, 10, 0, pageListScopeToViewer(scope));
        expect(found.map((row) => String(row.fromPage._id))).toEqual([String(source._id)]);
      });
    });
  });

  describe('RFC-0020 §1 — content type discriminator', () => {
    beforeEach(async () => {
      await Promise.all([Page.deleteMany({}), Revision.deleteMany({}), Backlink.deleteMany({})]);
    });

    test('AC-SC-11: createBySavedPage never hands an artifact body to linkDetector, and removes existing fromPage backlinks', async () => {
      const pageId = new mongoose.Types.ObjectId();
      const revisionId = new mongoose.Types.ObjectId();
      const targetId = new mongoose.Types.ObjectId();
      // A pre-existing backlink from a prior Markdown revision of this page.
      await Backlink.create({ page: targetId, fromPage: pageId, fromRevision: revisionId });

      const savedPage = {
        _id: pageId,
        revision: { _id: revisionId, body: `<a href="${crowi.baseUrl}/some/markdown/looking/target">x</a>`, contentType: 'artifact', meta: {} },
      };
      const result = await Backlink.createBySavedPage(savedPage);
      expect(result).toEqual([]);
      expect(await Backlink.countDocuments({ fromPage: pageId })).toBe(0);
    });

    test('AC-SC-11: createByAllPages excludes artifact Revisions from full-rebuild candidacy', async () => {
      const targetPath = '/' + faker.lorem.slug() + '-artifact-target';
      await Page.createPage(targetPath, '# target', user, { creation: creationFor(user) });

      const artifactSourcePath = '/' + faker.lorem.slug() + '-artifact-source';
      const seeded = await seedStoredArtifactPage({ path: artifactSourcePath, body: `<a href="${crowi.baseUrl}${targetPath}">link</a>`, userId: user._id });
      const artifactPage = await Page.findById(seeded.pageId);
      expect(artifactPage.contentType).toBe('artifact');

      const markdownSourcePath = '/' + faker.lorem.slug() + '-markdown-source';
      const markdownPage = await Page.createPage(markdownSourcePath, `link: <${targetPath}>`, user, { creation: creationFor(user) });
      // A legacy row that predates the contentType field (missing-kind, not
      // explicit 'markdown') — createByAllPages must still treat it as Markdown.
      await Revision.updateOne({ _id: markdownPage.revision._id }, { $unset: { contentType: '' } });
      await Page.updateOne({ _id: markdownPage._id }, { $unset: { contentType: '' } });

      await crowi.drainSideEffects();
      await Backlink.deleteMany({});

      const rebuilt = await Backlink.createByAllPages();
      // Only the Markdown source contributes a backlink; the artifact
      // source's HTML anchor is never matched against the link regexes.
      expect(rebuilt.flat()).toHaveLength(1);
      expect(await Backlink.countDocuments({ fromPage: artifactPage._id })).toBe(0);
    });
  });

  describe('relative links', () => {
    const LONG = '日'.repeat(29);

    beforeEach(async () => {
      await crowi.drainSideEffects();
      await Promise.all([Page.deleteMany({}), Revision.deleteMany({}), Backlink.deleteMany({})]);
    });

    const create = (path: string, body: string) => Page.createPage(path, body, user, { creation: creationFor(user) });

    /** Paths of the pages holding a backlink to `target`, sorted. */
    const linkedFrom = async (target: { _id: unknown }) => {
      await crowi.drainSideEffects();
      const rows = await Backlink.find({ page: target._id }).populate('fromPage', 'path');
      return rows.map((row) => row.fromPage.path).sort();
    };

    test('a save registers the pages its relative links resolve to', async () => {
      const [b, c, portal, d, e, f] = await Promise.all(
        ['/X/logs/b', '/X/logs/c', '/X/', '/X/logs/d', '/X/logs/e', '/X/logs/f'].map((path) => create(path, '# t')),
      );
      await create('/X/logs/a', '[x](b)\n\n[[./c]]\n\n[[d]]\n\n`[e](e)`\n\n@[card](f)\n\n[x](..)');

      for (const target of [b, c, portal]) expect(await linkedFrom(target)).toEqual(['/X/logs/a']);
      for (const target of [d, e, f]) expect(await linkedFrom(target)).toEqual([]);
    });

    test('a portal link does not fall back to the page without the trailing slash', async () => {
      const x = await create('/X', '# t');
      await create('/X/logs/a', '[x](..)');
      expect(await linkedFrom(x)).toEqual([]);
    });

    test('stray % and encoded spaces resolve, and a long non-ASCII name counts decoded characters', async () => {
      const percent = await create('/X/logs/50%-off', '# t');
      const spaced = await create('/X/logs/my page', '# t');
      const long = await create(`/X/logs/${LONG}`, '# t');
      await create('/X/logs/a', `[x](50%-off) [x](my%20page) [[./${LONG}]]`);
      await create('/X/logs/a2', `[x](./${LONG})`);

      expect(await linkedFrom(percent)).toEqual(['/X/logs/a']);
      expect(await linkedFrom(spaced)).toEqual(['/X/logs/a']);
      expect(await linkedFrom(long)).toEqual(['/X/logs/a', '/X/logs/a2']);
    });

    test('a link that cannot be encoded does not stop the others', async () => {
      const b = await create('/X/logs/b', '# t');
      await create('/X/logs/a', '[x](q\uD800) [[./r\uD800]] [x](b)');
      expect(await linkedFrom(b)).toEqual(['/X/logs/a']);
    });

    test('createByAllPages rebuilds from relative and raw-space links', async () => {
      const b = await create('/X/logs/b', '# t');
      const spaced = await create('/X/my page', '# t');
      await create('/X/logs/a', '[x](b)');
      await create('/X/logs/raw', '[x](/X/my page)');
      await crowi.drainSideEffects();
      await Backlink.deleteMany({});

      await Backlink.createByAllPages();

      expect(await linkedFrom(b)).toEqual(['/X/logs/a']);
      expect(await linkedFrom(spaced)).toEqual(['/X/logs/raw']);
    });
  });

  describe('via pageEvent hooks', () => {
    const PREFIX = '/backlink-event-test/';

    afterEach(async () => {
      const filter = { path: { $regex: `^${PREFIX}` } };
      const pages = await Page.find(filter).select('_id').lean();
      const pageIds = pages.map((p) => p._id);
      await Promise.all([
        Page.deleteMany(filter),
        Revision.deleteMany(filter),
        Backlink.deleteMany({ $or: [{ page: { $in: pageIds } }, { fromPage: { $in: pageIds } }] }),
      ]);
    });

    test('create event registers backlinks for links found in body', async () => {
      const targetPath = `${PREFIX}target-create`;
      const sourcePath = `${PREFIX}source-create`;

      const target = await Page.createPage(targetPath, '# target', user, { creation: creationFor(user) });
      // Source body contains a <path> link to target. The pageEvent.on('create')
      // hook in events/page.ts should call Backlink.createBySavedPage which
      // detects the link and registers a Backlink document.
      const source = await Page.createPage(sourcePath, `link: <${targetPath}>`, user, { creation: creationFor(user) });

      const backlinks = await waitForBacklinks(Backlink, { page: target._id }, 1);
      expect(backlinks).toHaveLength(1);
      expect(backlinks[0].fromPage.toString()).toBe(source._id.toString());
    });

    test('update event removes stale backlinks and registers new ones', async () => {
      const t1Path = `${PREFIX}target1-update`;
      const t2Path = `${PREFIX}target2-update`;
      const sourcePath = `${PREFIX}source-update`;

      const t1 = await Page.createPage(t1Path, '# t1', user, { creation: creationFor(user) });
      const t2 = await Page.createPage(t2Path, '# t2', user, { creation: creationFor(user) });

      // Source initially links only to t1.
      const source = await Page.createPage(sourcePath, `<${t1Path}>`, user, { creation: creationFor(user) });

      const initial = await waitForBacklinks(Backlink, { fromPage: source._id }, 1);
      expect(initial).toHaveLength(1);
      expect(initial[0].page.toString()).toBe(t1._id.toString());

      // Replace body so the link to t1 is gone and a new link to t2 appears.
      // Page.updatePage emits 'update' -> events/page.ts -> createBySavedPage
      // (which removes existing fromPage backlinks then re-creates them).
      const updated = await Page.findById(source._id);
      await updatePageForTest(updated, `<${t2Path}>`, user, {});

      // Deterministically wait for the tracked update->createBySavedPage chain
      // (stale-backlink removal then re-create) to settle, same posture as
      // waitForBacklinks' stage-1 drain. Page.updatePage is driven directly
      // (no HTTP), so the test response barrier never runs here — model-direct
      // tests own their own drain (spec section 3). The poll below stays as a
      // backstop for the t1->t2 reference flip.
      await crowi.drainSideEffects();

      // Poll until the backlink points at t2 (the previous t1 link must be
      // removed first then re-created). Length stays at 1 throughout, so we
      // need to inspect the page reference, not just the count.
      let after;
      for (let i = 0; i < 50; i += 1) {
        after = await Backlink.find({ fromPage: source._id });
        if (after.length === 1 && after[0].page.toString() === t2._id.toString()) break;
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(after).toHaveLength(1);
      expect(after[0].page.toString()).toBe(t2._id.toString());
    });

    test('does not double-register when only the page is saved without content change', async () => {
      // Sanity check: the legacy pageSchema.post('save') hook fired on every
      // .save() call (e.g. status flips, populatePageData side effects).
      // Now that hook is gone, direct .save() with no content change should
      // NOT spawn duplicate backlinks.
      const targetPath = `${PREFIX}target-nodupes`;
      const sourcePath = `${PREFIX}source-nodupes`;

      await Page.createPage(targetPath, '# target', user, { creation: creationFor(user) });
      const source = await Page.createPage(sourcePath, `<${targetPath}>`, user, { creation: creationFor(user) });

      const before = await waitForBacklinks(Backlink, { fromPage: source._id }, 1);
      expect(before).toHaveLength(1);

      // Touch the page document and save without going through createPage/updatePage.
      const reloaded = await Page.findById(source._id);
      reloaded.commentCount = (reloaded.commentCount || 0) + 1;
      await reloaded.save();
      // Negative check: drain any tracked side effect the bare .save() might
      // schedule (the legacy post-save hook is gone, so nothing should), then
      // assert no duplicate appeared. Draining makes "nothing happens"
      // deterministic instead of relying on a fixed tick budget to outlast a
      // would-be fan-out under parallel load.
      await crowi.drainSideEffects();

      const after = await Backlink.find({ fromPage: source._id });
      expect(after).toHaveLength(1);
    });

    // --- feature-page-link-space-paths Phase 1 --------------------------

    test('a malformed %-encoded link mixed into the body does not wipe out backlinks from the other, well-formed links', async () => {
      // `linkDetector.search` (link-detector.ts) now wraps each link's
      // decode in a per-link try/catch, so a malformed `%` (e.g. `/a%`,
      // which makes `decodeURIComponent` throw) is skipped without
      // aborting extraction for the rest of the body. Before this fix,
      // `createBySavedPage` ran `removeBySavedPage` BEFORE `linkDetector.search`,
      // so a throw here would have wiped this page's backlinks with
      // nothing to replace them.
      const targetPath = `${PREFIX}target-malformed`;
      const sourcePath = `${PREFIX}source-malformed`;

      const target = await Page.createPage(targetPath, '# target', user, { creation: creationFor(user) });
      const source = await Page.createPage(sourcePath, `bad link [bad](/a%) and good link <${targetPath}>`, user, { creation: creationFor(user) });

      const backlinks = await waitForBacklinks(Backlink, { page: target._id }, 1);
      expect(backlinks).toHaveLength(1);
      expect(backlinks[0].fromPage.toString()).toBe(source._id.toString());
    });

    test('createBySavedPage does not delete existing backlinks when extraction throws (extract-before-delete ordering)', async () => {
      // Directly pins down the ordering fix: `linkDetector.search` /
      // `convertLinksToPageIds` (extraction) now run BEFORE
      // `Backlink.removeBySavedPage` (deletion). Simulating an extraction
      // failure via a `Page.find` throw (used inside `convertLinksToPageIds`)
      // proves the pre-existing backlinks survive an exception thrown
      // during extraction — before this fix, `removeBySavedPage` ran first
      // unconditionally and would already have deleted them.
      const targetPath = `${PREFIX}target-order`;
      const sourcePath = `${PREFIX}source-order`;

      const target = await Page.createPage(targetPath, '# target', user, { creation: creationFor(user) });
      const source = await Page.createPage(sourcePath, `<${targetPath}>`, user, { creation: creationFor(user) });

      const before = await waitForBacklinks(Backlink, { fromPage: source._id }, 1);
      expect(before).toHaveLength(1);

      const deleteSpy = jest.spyOn(Backlink, 'deleteMany');
      const findSpy = jest.spyOn(Page, 'find').mockImplementationOnce(() => {
        throw new Error('simulated extraction failure');
      });

      try {
        const reloaded = await Page.findById(source._id).populate('revision');
        await expect(Backlink.createBySavedPage(reloaded)).rejects.toThrow('simulated extraction failure');

        expect(deleteSpy).not.toHaveBeenCalled();
        const after = await Backlink.find({ fromPage: source._id });
        expect(after).toHaveLength(1);
        expect(after[0].page.toString()).toBe(target._id.toString());
      } finally {
        findSpy.mockRestore();
        deleteSpy.mockRestore();
      }
    });

    // --- feature-page-link-space-paths Phase 2 ---------------------------

    test('a raw-space recovered link creates a backlink extracted from revision.meta.rawSpaceLinks — fragment-stripped, +-mixed decode, and malformed-percent-tolerant, all in one save', async () => {
      // `Backlink.createBySavedPage` extracts these from
      // `savedPage.revision.meta.rawSpaceLinks` (feature-backlink-raw-
      // space-metadata — `decodeMetaLinkPaths`), NOT from a new
      // `linkDetector` regex pattern (link-detector.test.ts's matching
      // test pins that `linkDetector.search` itself stays unchanged).
      const target1Path = `${PREFIX}raw space target`;
      const target3Path = `${PREFIX}a b c`;
      const sourcePath = `${PREFIX}source-rawspace`;

      const target1 = await Page.createPage(target1Path, '# t1', user, { creation: creationFor(user) });
      const target3 = await Page.createPage(target3Path, '# t3', user, { creation: creationFor(user) });

      const body = [
        // Plain raw-space recovery -> backlink to target1.
        `[t1](${target1Path})`,
        // Same target, but with a `#frag` suffix on the recovered `url` —
        // the Phase 1 `stripFragmentAndQuery` helper is reused on this
        // path too, so this must resolve to the SAME target1 (and dedup
        // into a single backlink, not two).
        `[t1frag](${target1Path}#frag)`,
        // `+` mixed with a raw space in the same recovered destination —
        // decoded via the same `stripFragmentAndQuery -> decodeURIComponent
        // -> +->space` pipeline as the regex path, landing on target3's
        // real path (`/a b c`), matching the click-through navigation
        // target exactly.
        `[t3](${PREFIX}a+b c)`,
        // Malformed percent-encoding in a recovered link: `decodeLinkPath`
        // returns null instead of throwing, so this is silently skipped —
        // and must NOT take the other two recovered backlinks down with it.
        `[bad](${PREFIX}a% b)`,
      ].join('\n\n');
      const source = await Page.createPage(sourcePath, body, user, { creation: creationFor(user) });

      const backlinks = await waitForBacklinks(Backlink, { fromPage: source._id }, 2);
      expect(backlinks).toHaveLength(2);
      const targetIds = backlinks.map((b) => b.page.toString()).sort();
      expect(targetIds).toEqual([target1._id.toString(), target3._id.toString()].sort());
    });

    test('a raw-space token inside a fenced code block or inline code does not create a false backlink', async () => {
      // `raw-space-links.ts` never descends into `code`/`inlineCode`, so
      // these tokens never contribute a `revision.meta.rawSpaceLinks`
      // entry for `Backlink.createBySavedPage` to pick up — the
      // render/backlink pair stays consistent (neither renders nor
      // backlinks it), unlike the pre-existing regex-detector limitation
      // Phase 1 explicitly declined to fix for the OTHER 3 link forms.
      const targetPath = `${PREFIX}target codefence raw space`;
      const sourcePath = `${PREFIX}source-codefence-rawspace`;

      await Page.createPage(targetPath, '# target', user, { creation: creationFor(user) });
      const body = ['```', `[x](${targetPath})`, '```', '', `Inline ${'`'}[y](${targetPath})${'`'} skipped.`].join('\n');
      const source = await Page.createPage(sourcePath, body, user, { creation: creationFor(user) });

      await crowi.drainSideEffects();
      const backlinks = await Backlink.find({ fromPage: source._id });
      expect(backlinks).toHaveLength(0);
    });
  });

  describe('B-1の実DB join・updatedAt同値の_id降順・可読offsetの重複欠落なし、10,001件以上が全hiddenでも空、hidden後のreadable・可読offset>10,000・終端超過、複合索引とlookup先_id索引', () => {
    const { ObjectId } = mongoose.Types;
    const pages = () => mongoose.connection.collection('pages');
    const revisions = () => mongoose.connection.collection('revisions');
    const backlinks = () => mongoose.connection.collection('backlinks');
    let target;
    let scope: PageListReadScope;
    const repository = () => createMongooseBacklinkRepository(Backlink, Page, Revision, crowi.model('User'));
    const list = (limit: number, offset: number) => repository().listReadableByTarget(String(target), scope, { offset, fetchLimit: limit });
    const rowIds = (rows: readonly BacklinkReadRow[]) => rows.map((row) => (row.kind === 'row' ? row.id : 'invalid-id'));

    beforeEach(async () => {
      target = new ObjectId();
      scope = await readPageListScope(crowi, user._id, 'any');
    });

    afterEach(async () => {
      await backlinks().deleteMany({ page: target });
      await pages().deleteMany({ path: { $regex: '^/bl-join/' } });
      await revisions().deleteMany({ path: { $regex: '^/bl-join/' } });
    });

    let n = 0;
    /** One backlink to `target` from a new source Page shaped by `fields`, recorded at `updatedAt`. */
    const source = async (fields: Record<string, unknown>, updatedAt: Date, opts: { revision?: boolean; page?: boolean } = {}) => {
      n += 1;
      const pageId = new ObjectId();
      const revisionId = new ObjectId();
      if (opts.page !== false)
        await pages().insertOne({ _id: pageId, path: `/bl-join/${n}`, status: 'published', grant: 1, creator: user._id, redirectTo: null, ...fields });
      if (opts.revision !== false) await revisions().insertOne({ _id: revisionId, path: `/bl-join/${n}`, body: 'secret body', author: user._id, page: pageId });
      const _id = new ObjectId();
      return { _id, page: target, fromPage: pageId, fromRevision: revisionId, updatedAt };
    };

    const ids = (rows) => rows.map((row) => String(row._id));

    describe('joins readable sources only, newest first with ties by id, and never returns the revision body', () => {
      it('B-1の実DB join・updatedAt同値の_id降順・可読offsetの重複欠落なし、10,001件以上が全hiddenでも空、hidden後のreadable・可読offset>10,000・終端超過、複合索引とlookup先_id索引', async () => {
        const t = new Date('2026-01-01T00:00:00Z');
        const rows = [
          await source({}, t),
          await source({}, t),
          await source({ status: 'draft', creator: new ObjectId() }, new Date(t.getTime() + 1000)),
          await source({ redirectTo: '/elsewhere' }, new Date(t.getTime() + 2000)),
          await source(
            { accessPolicyTransition: { operationId: new ObjectId(), kind: 'k', fence: 'f', sourceDigestInputs: {} } },
            new Date(t.getTime() + 3000),
          ),
          await source({ path: 42 }, new Date(t.getTime() + 4000)),
          await source({}, new Date(t.getTime() + 5000), { page: false }),
          await source({}, new Date(t.getTime() + 6000), { revision: false }),
          await source({ status: 'deleted' }, new Date(t.getTime() - 1000)),
        ];
        await backlinks().insertMany(rows);
        const found = await list(10, 0);
        const tied = [rows[0], rows[1]].sort((a, b) => (String(a._id) < String(b._id) ? 1 : -1));
        expect(rowIds(found)).toEqual([...ids(tied), String(rows[8]._id)]);
        const first = found[0];
        if (first.kind !== 'row') throw new Error('expected a row');
        expect(first.fromPage).toEqual({ id: String(tied[0].fromPage), path: expect.any(String) });
        expect(Object.keys(first.fromRevision).sort()).toEqual(['author', 'id']);
        expect(first.fromRevision.author?.username).toBe(user.username);
        expect(JSON.stringify(found)).not.toContain('secret body');
      });
    });

    describe('pages over readable rows only, without duplicates or gaps, and returns nothing past the end', () => {
      it('B-1の実DB join・updatedAt同値の_id降順・可読offsetの重複欠落なし、10,001件以上が全hiddenでも空、hidden後のreadable・可読offset>10,000・終端超過、複合索引とlookup先_id索引', async () => {
        const t = Date.parse('2026-02-01T00:00:00Z');
        const rows = [];
        for (let i = 0; i < 9; i += 1) rows.push(await source(i % 3 === 0 ? { grant: 4, creator: new ObjectId() } : {}, new Date(t - i * 1000)));
        await backlinks().insertMany(rows);
        const readable = rows.filter((_, i) => i % 3 !== 0).map((row) => String(row._id));
        const seen = [];
        for (let offset = 0; offset < readable.length; offset += 2) seen.push(...rowIds(await list(2, offset)));
        expect(seen).toEqual(readable);
        expect(await list(2, readable.length)).toEqual([]);
      });
    });

    describe('scans past more than 10,000 hidden rows and serves a readable offset beyond 10,000 without a cap', () => {
      it('B-1の実DB join・updatedAt同値の_id降順・可読offsetの重複欠落なし、10,001件以上が全hiddenでも空、hidden後のreadable・可読offset>10,000・終端超過、複合索引とlookup先_id索引', async () => {
        const hiddenPage = new ObjectId();
        await pages().insertOne({ _id: hiddenPage, path: '/bl-join/hidden', status: 'published', grant: 4, creator: new ObjectId(), redirectTo: null });
        const readablePage = new ObjectId();
        const revision = new ObjectId();
        await pages().insertOne({ _id: readablePage, path: '/bl-join/readable', status: 'published', grant: 1, redirectTo: null });
        await revisions().insertOne({ _id: revision, path: '/bl-join/readable', body: 'b', author: user._id, page: readablePage });
        const t = Date.parse('2026-03-01T00:00:00Z');
        const hidden = Array.from({ length: 10001 }, (_, i) => ({
          page: target,
          fromPage: hiddenPage,
          fromRevision: revision,
          updatedAt: new Date(t + 100000 + i),
        }));
        await backlinks().insertMany(hidden);
        expect(await list(3, 0)).toEqual([]);

        const readable = Array.from({ length: 10003 }, (_, i) => ({
          page: target,
          fromPage: readablePage,
          fromRevision: revision,
          updatedAt: new Date(t - i),
        }));
        await backlinks().insertMany(readable);
        const times = async (limit: number, offset: number) =>
          (await list(limit, offset)).map((row) => (row.kind === 'row' ? (row.storedUpdatedAt as Date).getTime() : -1));
        const [first, pastHidden, pastEnd] = await Promise.all([0, 10001, 10003].map((offset) => times(3, offset)));
        expect(first).toEqual([t, t - 1, t - 2]);
        expect(pastHidden).toEqual([t - 10001, t - 10002]);
        expect(pastEnd).toEqual([]);
      }, 120000);
    });

    describe('keeps the plugin-facing static result', () => {
      it('keeps the plugin-facing static result', async () => {
        const t = Date.parse('2026-04-01T00:00:00Z');
        const rows = [
          await source({}, new Date(t)),
          await source({}, new Date(t - 1000)),
          await source({ status: 'draft', creator: new ObjectId() }, new Date(t + 1000)),
        ];
        await backlinks().insertMany(rows);
        const aggregates = jest.spyOn(mongoose.Aggregate.prototype, 'exec');
        try {
          const found = await Backlink.findByPageId(target, 10, 0, pageListScopeToViewer(scope));
          expect(aggregates).toHaveBeenCalledTimes(1);
          expect(ids(found)).toEqual([String(rows[0]._id), String(rows[1]._id)]);
          expect(found[0]._id).toBeInstanceOf(ObjectId);
          expect(found[0].updatedAt).toEqual(new Date(t));
          expect(found[0].fromPage.path).toMatch(/^\/bl-join\//);
          expect(found[0].fromRevision.author.username).toBe(user.username);
        } finally {
          aggregates.mockRestore();
        }
      });
    });

    it("replaces a Page's outbound rows through an index, not a scan of the whole collection", async () => {
      await Backlink.init();
      const pageId = new mongoose.Types.ObjectId();
      const plan = await Backlink.collection.find({ fromPage: pageId }).explain('queryPlanner');
      expect(JSON.stringify(plan.queryPlanner.winningPlan)).toContain('"fromPage":1');
      expect(JSON.stringify(plan.queryPlanner.winningPlan)).not.toContain('COLLSCAN');
    });

    describe('has the listing index behind the match and sort, and joins on the _id index of Pages and Revisions', () => {
      it('B-1の実DB join・updatedAt同値の_id降順・可読offsetの重複欠落なし、10,001件以上が全hiddenでも空、hidden後のreadable・可読offset>10,000・終端超過、複合索引とlookup先_id索引', async () => {
        await Backlink.createIndexes();
        const keys = (await Backlink.collection.indexes()).map((index) => index.key);
        expect(keys).toContainEqual({ page: 1, updatedAt: -1, _id: -1 });
        expect(keys).toContainEqual({ fromPage: 1, _id: 1 });
        expect((await pages().indexes()).map((index) => index.name)).toContain('_id_');
        expect((await revisions().indexes()).map((index) => index.name)).toContain('_id_');
      });
    });
  });

  const { ObjectId } = mongoose.Types;
  const POLICY = new ObjectId();
  const nativePages = () => mongoose.connection.collection('pages');
  const nativeRevisions = () => mongoose.connection.collection('revisions');
  const nativeBacklinks = () => mongoose.connection.collection('backlinks');

  /** What the contract fixtures insert, so the harness can remove exactly that. */
  const makeBacklinkHarness = async (scenario: BacklinkContractScenario): Promise<BacklinkRepositoryContractHarness> => {
    const target = new ObjectId();
    const secondTarget = new ObjectId();
    const unlinkedTarget = new ObjectId();
    const actor = user._id as import('mongoose').Types.ObjectId;
    const tag = `/bl-contract/${scenario}/`;
    const base = Date.parse('2026-05-01T00:00:00Z');
    const pageIds: import('mongoose').Types.ObjectId[] = [];
    let seq = 0;

    type Author = { id: string; username?: string; name?: string; status?: number } | null;
    const authorOf = (u: { _id: unknown; username?: string; name?: string; status?: number }): Author => ({
      id: String(u._id),
      username: u.username,
      name: u.name,
      status: u.status,
    });
    const firstAuthor = authorOf(user);

    type SourceOpts = {
      /** Under which authority the page is readable: 'both' (public with the policy), 'legacy' (public, no policy), 'model' (foreign owner-only, with the policy), or hidden. */
      readable?: 'both' | 'legacy' | 'model' | 'none';
      fields?: Record<string, unknown>;
      page?: boolean;
      revision?: boolean | 'other-page';
      author?: unknown;
      at?: number;
      to?: import('mongoose').Types.ObjectId;
    };
    const readableFields = (readable: NonNullable<SourceOpts['readable']>): Record<string, unknown> => {
      if (readable === 'both') return { grant: 1, effectiveAccessPolicyId: POLICY };
      if (readable === 'legacy') return { grant: 1 };
      if (readable === 'model') return { grant: 4, creator: new ObjectId(), effectiveAccessPolicyId: POLICY };
      return { grant: 4, creator: new ObjectId() };
    };
    /** One edge into `target` from a new source Page (and its recorded Revision) shaped by `opts`; returns the edge and what its row must read as. */
    const edge = async (opts: SourceOpts = {}) => {
      seq += 1;
      const pageId = new ObjectId();
      const revisionId = new ObjectId();
      const path = `${tag}${seq}`;
      const updatedAt = new Date(opts.at ?? base - seq * 1000);
      if (opts.page !== false) {
        await nativePages().insertOne({
          _id: pageId,
          path,
          status: 'published',
          creator: actor,
          redirectTo: null,
          revision: revisionId,
          ...readableFields(opts.readable ?? 'both'),
          ...opts.fields,
        });
        pageIds.push(pageId);
      }
      const author = 'author' in opts ? opts.author : actor;
      if (opts.revision !== false) {
        await nativeRevisions().insertOne({
          _id: revisionId,
          path,
          body: 'secret body',
          ...(author === undefined ? {} : { author }),
          page: opts.revision === 'other-page' ? new ObjectId() : pageId,
        });
      }
      const _id = new ObjectId();
      await nativeBacklinks().insertOne({ _id, page: opts.to ?? target, fromPage: pageId, fromRevision: revisionId, updatedAt });
      const row = (who: Author = firstAuthor): BacklinkReadRow => ({
        kind: 'row',
        id: String(_id),
        fromPage: { id: String(pageId), path },
        fromRevision: { id: String(revisionId), author: who },
        storedUpdatedAt: updatedAt,
      });
      return { _id, pageId, revisionId, path, updatedAt, row };
    };

    let expected: { legacy: BacklinkReadRow[]; model: BacklinkReadRow[] } = { legacy: [], model: [] };
    const extraUsers: unknown[] = [];

    if (scenario === 'sources') {
      const both = await edge();
      const own = await edge({ fields: { status: 'draft' } });
      await edge({ fields: { status: 'draft', creator: new ObjectId() } });
      const trash = await edge({ fields: { status: 'deleted' } });
      await edge({ fields: { redirectTo: '/elsewhere' } });
      await edge({ fields: { accessPolicyTransition: { operationId: new ObjectId(), kind: 'k', fence: 'f', sourceDigestInputs: {} } } });
      await edge({ fields: { path: new ObjectId() } });
      await edge({ page: false });
      await edge({ revision: false });
      const legacyOnly = await edge({ readable: 'legacy' });
      const modelOnly = await edge({ readable: 'model' });
      await edge({ readable: 'none' });
      await edge({ to: secondTarget });
      await edge({ to: secondTarget, readable: 'none' });
      // Newest first. An own draft and the trash are readable under an any scope; a foreign draft, a redirect, a
      // transition marker, a non-string path and a dangling page or revision never are.
      expected = {
        legacy: [both, own, trash, legacyOnly].map((e) => e.row()),
        model: [both, own, trash, modelOnly].map((e) => e.row()),
      };
    } else if (scenario === 'revisions') {
      const current = await edge();
      const older = await edge();
      const olderRevision = new ObjectId();
      await nativeRevisions().insertOne({ _id: olderRevision, path: older.path, body: 'secret body', author: actor, page: older.pageId });
      await nativeBacklinks().updateOne({ _id: older._id }, { $set: { fromRevision: olderRevision } });
      await edge({ revision: 'other-page' });
      await edge({ revision: false });
      const stagedPointer = await edge();
      await nativeRevisions().updateOne(
        { _id: stagedPointer.revisionId },
        { $set: { authorizationStage: { id: new ObjectId(), pageId: stagedPointer.pageId, accessVectorDigest: 'digest' } } },
      );
      const stagedOther = await edge();
      await nativeRevisions().updateOne(
        { _id: stagedOther.revisionId },
        { $set: { authorizationStage: { id: new ObjectId(), pageId: stagedOther.pageId, accessVectorDigest: 'digest' } } },
      );
      await nativePages().updateOne({ _id: stagedOther.pageId }, { $set: { revision: new ObjectId() } });
      const stagedWrongPage = await edge();
      await nativeRevisions().updateOne(
        { _id: stagedWrongPage.revisionId },
        { $set: { authorizationStage: { id: new ObjectId(), pageId: new ObjectId(), accessVectorDigest: 'digest' } } },
      );
      const rows = [current.row(), { ...older.row(), fromRevision: { id: String(olderRevision), author: firstAuthor } }, stagedPointer.row()];
      expected = { legacy: rows, model: rows };
    } else if (scenario === 'window') {
      const same = base;
      const a = await edge({ at: same });
      const b = await edge({ at: same });
      await edge({ at: same - 500, fields: { status: 'draft', creator: new ObjectId() } });
      const c = await edge({ at: same });
      const d = await edge({ at: same - 1000 });
      const e = await edge({ at: same + 2000 });
      const sourceOfD = d.pageId;
      // A second edge from the same source Page, at another time.
      const dAgain = new ObjectId();
      const dAgainAt = new Date(same - 3000);
      await nativeBacklinks().insertOne({ _id: dAgain, page: target, fromPage: sourceOfD, fromRevision: d.revisionId, updatedAt: dAgainAt });
      const again: BacklinkReadRow = { ...d.row(), id: String(dAgain), storedUpdatedAt: dAgainAt };
      const tied = [a, b, c].sort((x, y) => (String(x._id) < String(y._id) ? 1 : -1));
      const rows = [e.row(), ...tied.map((t) => t.row()), d.row(), again];
      expected = { legacy: rows, model: rows };
    } else {
      const other = await Fixture.generate('User', [{ name: faker.person.fullName(), username: randomUsername(), email: faker.internet.email() }]);
      extraUsers.push(other[0]);
      const secondAuthor = authorOf(other[0]);
      const e0 = await edge({ at: base });
      const e1 = await edge({ at: base - 1000 });
      const e2 = await edge({ at: base - 2000, author: other[0]._id });
      const e3 = await edge({ at: base - 3000, author: undefined });
      const e4 = await edge({ at: base - 4000, author: 'legacy-author-name' });
      const e5 = await edge({ at: base - 5000, author: new ObjectId() });
      const e6 = await edge({ at: base - 6000 });
      expected = {
        legacy: [e0.row(), e1.row(), e2.row(secondAuthor), e3.row(null), e4.row(null), e5.row(null), e6.row()],
        model: [],
      };
    }

    const countOf = (id: import('mongoose').Types.ObjectId, count: number): Record<string, number> => (count > 0 ? { [String(id)]: count } : {});

    // Counted by wrapping the prototypes directly: a jest spy would be cleared or restored between the contract's cases.
    let aggregateCount = 0;
    let authorCount = 0;
    const realAggregateExec = mongoose.Aggregate.prototype.exec;
    const realQueryExec = mongoose.Query.prototype.exec;
    mongoose.Aggregate.prototype.exec = function (this: unknown, ...args: unknown[]) {
      aggregateCount += 1;
      return (realAggregateExec as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof realAggregateExec;
    mongoose.Query.prototype.exec = function (this: { model: { modelName: string } }, ...args: unknown[]) {
      if (this.model.modelName === 'User') authorCount += 1;
      return (realQueryExec as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof realQueryExec;
    const scopes = {
      legacy: await readPageListScope(crowi, actor, 'any'),
      model: {
        actorId: String(actor),
        lifecycle: 'any',
        kind: 'model',
        authority: 'model',
        allowedPolicyIds: [String(POLICY)],
        allowedClaims: [],
      } as PageListReadScope,
      denied: { actorId: String(actor), lifecycle: 'any', kind: 'denied', authority: 'legacy' } as PageListReadScope,
    };
    return {
      repository: createMongooseBacklinkRepository(Backlink, Page, Revision, crowi.model('User')),
      targetId: String(target),
      scopes,
      expected,
      countTargets: [String(target), String(secondTarget), String(unlinkedTarget), 'not-an-id'],
      expectedCounts: {
        legacy: { ...countOf(target, expected.legacy.length), ...countOf(secondTarget, scenario === 'sources' ? 1 : 0) },
        model: { ...countOf(target, expected.model.length), ...countOf(secondTarget, scenario === 'sources' ? 1 : 0) },
      },
      readAggregates: () => aggregateCount,
      readAuthors: () => authorCount,
      cleanup: async () => {
        mongoose.Aggregate.prototype.exec = realAggregateExec;
        mongoose.Query.prototype.exec = realQueryExec;
        await nativeBacklinks().deleteMany({ page: { $in: [target, secondTarget] } });
        await nativePages().deleteMany({ _id: { $in: pageIds } });
        await nativeRevisions().deleteMany({ path: { $regex: `^${tag}` } });
        await crowi.model('User').deleteMany({ _id: { $in: extraUsers.map((u) => (u as { _id: unknown })._id) } });
      },
    };
  };

  describeBacklinkRepositoryContract('mongoose adapter', async (scenario) => makeBacklinkHarness(scenario));
});
