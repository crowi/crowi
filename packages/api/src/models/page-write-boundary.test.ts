import { readFileSync } from 'node:fs';
import mongoose, { Schema, Types } from 'mongoose';
import { createPluginContext } from 'src/plugin/plugin-context';
import type Crowi from 'src/crowi';
import { createMongooseActivityRepository } from 'src/repository/mongoose/activity-repository';
import { createMongooseCommentEffects } from 'src/adapters/mongoose/comment-effects';
import { createMongooseCommentRepository } from 'src/repository/mongoose/comment-repository';
import { createPageCommentDeleteService, startCommentPostEffects } from 'src/service/page-comment-write';
import { deriveLiveCommandStatics, PAGE_WRITE_COMMANDS, PAGE_WRITE_SITES } from 'src/service/page-access/page-write-registry';
import { claimWithKey } from 'src/test/authorization-fixtures';
import { creationFor, updatePageForTest } from 'src/test/page-write-helpers';
import { crowi, Fixture } from 'src/test/setup';
import type { PageModel } from './page';
import {
  getPageWriteBoundaryMode,
  installPageWriteBoundary,
  isPageWriteBoundaryClosed,
  isPageWriteBoundaryViewInstalled,
  type PageWriteBoundaryController,
  setPageWriteBoundaryMode,
} from './page-write-boundary';
import { acquirePageWriteSite, PageWriteBoundaryError } from './page-write-site';

/**
 * The stable Page model view: compatibility passes everything through, closed forwards only reads and the
 * live sanctioned commands, decided by static name. The shared test Crowi has the view its `setupModels` installed;
 * a test that needs its own allowlist installs a view over the raw model on a Crowi of its own, and a test that closes
 * the shared view opens it again afterwards.
 */
describe('Page write boundary', () => {
  let raw: PageModel;
  let user: { _id: Types.ObjectId };
  const paths = new Set<string>();

  beforeAll(async () => {
    raw = mongoose.model('Page') as unknown as PageModel;
    const [created] = (await Fixture.generate('User', [{ name: 'Boundary Tester', username: 'boundary-tester', email: 'boundary-tester@example.com' }])) as [
      { _id: Types.ObjectId },
    ];
    user = created;
  });

  afterEach(async () => {
    setPageWriteBoundaryMode(crowi, 'compatibility');
    await raw.deleteMany({ path: { $in: [...paths] } });
    paths.clear();
  });

  /** A Crowi of its own holding the raw Page model, as `setupModels` holds it before the installer runs. */
  const crowiWithRawPage = (): Crowi => {
    const models: Record<string, unknown> = { Page: raw };
    return {
      model(name: string, value?: unknown) {
        if (value) models[name] = value;
        return models[name];
      },
    } as unknown as Crowi;
  };

  const install = (liveCommandStatics: readonly string[] = deriveLiveCommandStatics()) => {
    const own = crowiWithRawPage();
    return { ...installPageWriteBoundary(own, { liveCommandStatics }), crowi: own };
  };

  const insertPage = async (suffix: string) => {
    const path = `/boundary-${suffix}-${new Types.ObjectId().toHexString()}`;
    paths.add(path);
    return raw.create({ path, redirectTo: null, status: 'published', grant: 1, grantedUsers: [] });
  };

  it('builds the closed mutation static name allowlist from live page write commands without using call shapes', () => {
    const allowlist = deriveLiveCommandStatics();

    // Derived by static name from the live commands that carry a static, and from nothing else.
    const expected = [...new Set(PAGE_WRITE_COMMANDS.filter((c) => c.liveness === 'live' && c.staticName !== null).map((c) => c.staticName as string))].sort();
    expect(allowlist).toEqual(expected);
    expect(allowlist).toEqual(expect.arrayContaining(['createPage', 'updatePage', 'rename']));

    // The dead commands, the legacy content primitive and the generic passthroughs are never on it.
    for (const refused of [
      'deletePage',
      'revertDeletedPage',
      'renameTree',
      'pushToGrantedUsers',
      'updateExtended',
      'updateSlackChannel',
      'updateRevision',
      'updatePageProperty',
      'updateGrant',
      'pushRevision',
      'updateOne',
    ]) {
      expect(allowlist).not.toContain(refused);
    }
    // Names only: an entry carries no shape, so the boundary has nothing to compare a call against.
    expect(allowlist.every((name) => typeof name === 'string')).toBe(true);
  });

  it('keeps compatibility mode and draft plugin collab boot history migration and replace-url smoke behavior unchanged', async () => {
    // The booted Crowi holds the stable view in compatibility mode: it is not the raw Model, and it writes like one.
    expect(isPageWriteBoundaryViewInstalled(crowi)).toBe(true);
    expect(getPageWriteBoundaryMode(crowi)).toBe('compatibility');
    expect(crowi.model('Page')).not.toBe(raw);

    // Generic writes (what a draft insert, a plugin metadata write, a migration and a replace-url rewrite issue) still go through.
    const page = await insertPage('compat');
    await raw.updateOne({ _id: page._id }, { $set: { status: 'wip' } });
    expect((await raw.findById(page._id).lean())?.status).toBe('wip');
    const created = await raw.createPage(`/boundary-compat-create-${new Types.ObjectId().toHexString()}`, 'body', user, { creation: creationFor(user) });
    paths.add(created.path);
    const updated = await updatePageForTest(created._id, 'body v2', user);
    expect(String(updated._id)).toBe(String(created._id));
  });

  it('retires the three collab-side Page writes and the model handout, and registers the two collab persistence sites in their place', () => {
    const collabSites = PAGE_WRITE_SITES.filter((site) => site.file.startsWith('packages/collab/src/'));
    const pointer = collabSites.find((site) => site.symbol === 'createSaveFlow.executeSave' && site.operation.startsWith('updateOne-set-revision'));
    const fallback = collabSites.find((site) => site.symbol === 'createSaveFlow.executeSave' && site.operation === 'updateOne-set-status');
    const checkpoint = collabSites.find((site) => site.symbol === 'persistYjsState');
    for (const site of [pointer, fallback, checkpoint]) {
      expect(site).toBeDefined();
      expect(site?.expected).toBe('expected-absent');
      expect(site?.ownerLeaf).toBe('feature-rbac-phase5-realtime-revocation');
    }
    // Collab receives the typed persistence port; the raw Page model is no longer handed out.
    const handout = PAGE_WRITE_SITES.find((site) => site.kind === 'model-handout');
    expect(handout?.key).toBe('packages/api/src/collab/attach.ts#attachCollabServer.models.Page');
    expect(handout?.expected).toBe('expected-absent');
    const successors = PAGE_WRITE_SITES.filter((site) => site.file === 'packages/api/src/collab/persistence.ts');
    expect(successors.map((site) => site.symbol).sort()).toEqual(['commitCollabCheckpoint', 'commitCollabPointer']);
    for (const site of successors) {
      expect(site.expected).toBe('expected-present');
      expect(site.landed).toBe(true);
    }
    expect(getPageWriteBoundaryMode(crowi)).toBe('compatibility');
  });

  it('keeps one Page view identity and makes a boot-captured plugin reference reject generic updates after the controller closes', async () => {
    const { view, controller, crowi: own } = install();
    const captured = own.model('Page');
    expect(captured).toBe(view);
    expect(own.model('Page')).toBe(view);
    expect(isPageWriteBoundaryViewInstalled(own)).toBe(true);

    const page = await insertPage('capture');
    // Compatibility: the captured reference updates like the raw model.
    await captured.updateOne({ _id: page._id }, { $set: { status: 'wip' } });

    controller.setMode('closed');
    expect(isPageWriteBoundaryClosed(own)).toBe(true);
    expect(own.model('Page')).toBe(view);
    // The same reference, captured before the mode changed, is bound by the new mode.
    expect(() => captured.updateOne({ _id: page._id }, { $set: { status: 'published' } })).toThrow(PageWriteBoundaryError);
    expect((await raw.findById(page._id).lean())?.status).toBe('wip');

    controller.setMode('compatibility');
    await captured.updateOne({ _id: page._id }, { $set: { status: 'published' } });
    expect((await raw.findById(page._id).lean())?.status).toBe('published');
  });

  it('refuses a batch with any element outside the site profile before a query is sent', async () => {
    const writer = acquirePageWriteSite('service/page-access/page-transition.ts#setPageAccessTransition');
    const bulkWrite = jest.spyOn(mongoose.mongo.Collection.prototype, 'bulkWrite');
    const within = { filter: { _id: new Types.ObjectId() }, update: { $set: { accessGeneration: 1 } } };
    for (const update of [{ $set: { path: '/elsewhere' } }, { $inc: { accessGeneration: 1 } }]) {
      await expect(writer.bulkUpdateOne(crowi, [within, { filter: within.filter, update: update as never }])).rejects.toBeInstanceOf(PageWriteBoundaryError);
    }
    expect(bulkWrite).not.toHaveBeenCalled();
    bulkWrite.mockRestore();
  });

  it('rejects updatePageProperty and pushRevision through the closed view with PageWriteBoundaryError', () => {
    const { view, controller } = install(['createPage', 'updatePage']);
    controller.setMode('closed');

    const attempts: Array<[string, () => unknown]> = [
      ['updatePageProperty', () => view.updatePageProperty({ _id: new Types.ObjectId() }, { status: 'wip' })],
      ['pushRevision', () => view.pushRevision({}, {}, null)],
      ['updateOne', () => view.updateOne({ _id: new Types.ObjectId() }, { $set: { status: 'wip' } })],
      ['updateMany', () => view.updateMany({}, { $set: { status: 'wip' } })],
      ['findOneAndUpdate', () => view.findOneAndUpdate({}, { $set: { status: 'wip' } })],
      ['bulkWrite', () => view.bulkWrite([])],
      ['insertMany', () => view.insertMany([])],
      ['deleteOne', () => view.deleteOne({})],
      ['deleteMany', () => view.deleteMany({})],
      ['replaceOne', () => view.replaceOne({}, {})],
      ['create', () => view.create({ path: '/boundary-refused' })],
    ];
    for (const [name, attempt] of attempts) {
      let thrown: unknown;
      try {
        attempt();
      } catch (err) {
        thrown = err;
      }
      expect({ name, error: thrown }).toEqual({ name, error: expect.objectContaining({ name: 'PageWriteBoundaryError', code: 'closed-mode-write' }) });
    }
  });

  it('allows live sanctioned command statics and read static and query reads without wrapping returned hydrated document writes', async () => {
    const { view, controller } = install(['createPage']);
    controller.setMode('closed');

    // Reads: Mongoose read surface and Page read statics.
    const page = await insertPage('read');
    expect((await view.findById(page._id).lean())?.path).toBe(page.path);
    expect(await view.countDocuments({ path: page.path })).toBe(1);
    expect(await view.findPageByPath(page.path)).toBeTruthy();
    expect(view.normalizePath('a//b')).toBeDefined();
    expect(view.GRANT_PUBLIC).toBe(1);

    // A live sanctioned command static is forwarded by name.
    const path = `/boundary-command-${new Types.ObjectId().toHexString()}`;
    paths.add(path);
    const created = await view.createPage(path, 'hello', user, { creation: creationFor(user) });
    expect(created.path).toBe(path);

    // A hydrated document read through the view keeps its own save(): the view does not wrap it.
    const doc = await view.findById(page._id);
    expect(doc).toBeTruthy();
    doc!.status = 'deprecated';
    await doc!.save();
    expect((await raw.findById(page._id).lean())?.status).toBe('deprecated');

    // The sanctioned command's name is what is allowed, not a call shape: an unlisted mutating static is refused.
    expect(() => view.updatePage(doc!, 'x', user, {})).toThrow(PageWriteBoundaryError);
  });

  it('refuses the write methods of a Query or an Aggregate that a read handed back while closed, judged by the mode at the moment of the call', async () => {
    const installed = install(['createPage']);
    const { view } = installed;
    const controller: PageWriteBoundaryController = installed.controller;
    const page = await insertPage('query');
    const untouched = async () => (await raw.findById(page._id).lean())?.status;
    const started = view.find({ _id: page._id });

    controller.setMode('closed');
    const filter = { _id: page._id };
    const attempts: Array<[string, () => unknown]> = [
      ['find.updateMany', () => view.find(filter).updateMany({}, { $set: { status: 'wip' } })],
      ['find.updateOne', () => view.find(filter).updateOne({}, { $set: { status: 'wip' } })],
      ['find.sort.limit.deleteMany', () => view.find(filter).sort({ _id: 1 }).limit(1).deleteMany({})],
      ['find.lean.replaceOne', () => view.find(filter).lean().replaceOne({}, { path: '/replaced' })],
      [
        'find.clone.updateMany',
        () =>
          view
            .find(filter)
            .clone()
            .updateMany({}, { $set: { status: 'wip' } }),
      ],
      ['findOne.findOneAndUpdate', () => view.findOne(filter).findOneAndUpdate({}, { $set: { status: 'wip' } })],
      ['findById.findOneAndDelete', () => view.findById(page._id).findOneAndDelete()],
      ['where.deleteOne', () => view.where(filter).deleteOne()],
      ['find.model.updateMany', () => view.find(filter).model.updateMany({}, { $set: { status: 'wip' } })],
      ['aggregate.out', () => view.aggregate([{ $match: filter }]).out('pages_boundary_copy')],
      ['aggregate.append $merge', () => view.aggregate([{ $match: filter }]).append({ $merge: { into: 'pages_boundary_copy' } })],
      ['aggregate literal $out', () => view.aggregate([{ $match: filter }, { $out: 'pages_boundary_copy' }])],
      // A query made while the boundary was open is bound by the mode when its write method is called.
      ['query created before the switch', () => started.updateMany({}, { $set: { status: 'wip' } })],
    ];
    for (const [name, attempt] of attempts) {
      let thrown: unknown;
      try {
        attempt();
      } catch (err) {
        thrown = err;
      }
      expect({ name, error: thrown }).toEqual({ name, error: expect.objectContaining({ name: 'PageWriteBoundaryError', code: 'closed-mode-write' }) });
    }
    expect(await untouched()).toBe('published');
    const collections = (await raw.db.listCollections()) as Array<{ name: string }>;
    expect(collections.some((collection) => collection.name === 'pages_boundary_copy')).toBe(false);

    // Every read and chain method still works, and a chain keeps returning the guarded query.
    expect(await view.find(filter).sort({ _id: 1 }).limit(1).lean()).toHaveLength(1);
    expect(await view.where(filter).countDocuments()).toBe(1);
    expect(await view.findOne(filter).select('path').lean()).toMatchObject({ path: page.path });
    expect(await view.aggregate([{ $match: filter }])).toHaveLength(1);
    expect(await view.find(filter).clone().countDocuments()).toBe(1);

    // Back in compatibility the same chains write, exactly as the raw model does.
    controller.setMode('compatibility');
    await view.find(filter).updateMany({}, { $set: { status: 'wip' } });
    expect(await untouched()).toBe('wip');
  });

  it('refuses a write that reaches the driver through an array append, the aggregate Model, or an operation assembled before the boundary closed', async () => {
    const { view, controller } = install(['createPage']);
    const page = await insertPage('deferred');
    const filter = { _id: page._id };
    const collectionExists = async (name: string) =>
      ((await raw.db.listCollections()) as Array<{ name: string }>).some((collection) => collection.name === name);
    await raw.db.dropCollection('pages_boundary_deferred').catch(() => undefined);

    // Built while the boundary is open: nothing is refused yet, and nothing has run.
    const queuedUpdate = view.find(filter).updateMany({}, { $set: { status: 'wip' } });
    const queuedDelete = view.find(filter);
    const queuedOut = view.aggregate([{ $match: filter }, { $out: 'pages_boundary_deferred' }]);
    const queuedAppend = view.aggregate([{ $match: filter }]).append([{ $out: 'pages_boundary_deferred' }]);
    const opSwitched = view.find(filter);

    controller.setMode('closed');
    // Refused at the call itself: none of these is awaited, so the throw cannot come from a later run of the result.
    const refusedAtTheCall: Array<[string, () => unknown]> = [
      // The array form of append adds the same stages as the spread form.
      ['append array $out', () => view.aggregate([{ $match: filter }]).append([{ $out: 'pages_boundary_deferred' }])],
      ['append array $merge', () => view.aggregate([{ $match: filter }]).append([{ $merge: { into: 'pages_boundary_deferred' } }])],
      ['append spread $out', () => view.aggregate([{ $match: filter }]).append({ $match: filter }, { $out: 'pages_boundary_deferred' })],
      // The Model an Aggregate names is the view, so the write statics it would give back are refused too.
      [
        'aggregate.model().updateMany',
        () =>
          view
            .aggregate([{ $match: filter }])
            .model()
            .updateMany(filter, { $set: { status: 'wip' } }),
      ],
      [
        'aggregate.model().deleteMany',
        () =>
          view
            .aggregate([{ $match: filter }])
            .model()
            .deleteMany(filter),
      ],
    ];
    for (const [name, attempt] of refusedAtTheCall) {
      let thrown: unknown;
      try {
        attempt();
      } catch (err) {
        thrown = err;
      }
      expect({ name, error: thrown }).toEqual({ name, error: expect.objectContaining({ name: 'PageWriteBoundaryError', code: 'closed-mode-write' }) });
    }

    // Refused when it runs: what was assembled while the boundary was open, and an operation switched afterwards.
    const refusedWhenRun: Array<[string, () => unknown]> = [
      ['aggregate queued with $out then exec', () => queuedOut.exec()],
      ['aggregate queued with append array then exec', () => queuedAppend.exec()],
      ['aggregate queued with $out then await', () => queuedOut.then(() => undefined)],
      ['aggregate queued with $out then cursor', () => queuedOut.cursor()],
      ['query queued updateMany then exec', () => queuedUpdate.exec()],
      ['query queued updateMany then await', () => queuedUpdate.then(() => undefined)],
      // A Query's operation can be switched at exec time or by assigning op.
      ['find then exec deleteMany', () => queuedDelete.exec('deleteMany')],
      [
        'find with op assigned then exec',
        () => {
          (opSwitched as unknown as { op: string }).op = 'deleteMany';
          return opSwitched.exec();
        },
      ],
    ];
    for (const [name, attempt] of refusedWhenRun) {
      let thrown: unknown;
      try {
        await attempt();
      } catch (err) {
        thrown = err;
      }
      expect({ name, error: thrown }).toEqual({ name, error: expect.objectContaining({ name: 'PageWriteBoundaryError', code: 'closed-mode-write' }) });
    }
    expect((await raw.findById(page._id).lean())?.status).toBe('published');
    expect(await collectionExists('pages_boundary_deferred')).toBe(false);

    // The Model an Aggregate names is the one the view names, and reads through it still work.
    expect(view.aggregate([{ $match: filter }]).model()).toBe(view);
    expect(
      await view
        .aggregate([{ $match: filter }])
        .model()
        .countDocuments(filter),
    ).toBe(1);
    // A read-only Aggregate that was assembled in either mode still runs, appended stages included.
    expect(await view.aggregate([{ $match: filter }]).append([{ $project: { path: 1 } }])).toHaveLength(1);
    expect(await view.aggregate([{ $match: filter }]).append({ $limit: 1 }, { $project: { path: 1 } })).toHaveLength(1);

    // Back in compatibility the same queued operations run exactly as they do on the raw model.
    controller.setMode('compatibility');
    await queuedUpdate.exec();
    expect((await raw.findById(page._id).lean())?.status).toBe('wip');
    await queuedOut.exec();
    expect(await collectionExists('pages_boundary_deferred')).toBe(true);
    await raw.db.dropCollection('pages_boundary_deferred');
  });

  it('refuses a write through a query constructor taken from the view, judged by the mode at each call and never handing out the raw Model', async () => {
    const { view, controller } = install(['createPage']);
    const page = await insertPage('constructor');
    const filter = { _id: page._id };
    interface ConstructedQuery {
      updateMany(conditions: object, update: object): unknown;
      deleteMany(conditions?: object): unknown;
      countDocuments(conditions?: object): Promise<number>;
      exec(operation?: string): Promise<unknown>;
      model: unknown;
    }
    type QueryConstructor = ((conditions?: object) => ConstructedQuery) & (new (conditions?: object) => ConstructedQuery);
    const constructorOf = (query: unknown) => (query as { toConstructor(): unknown }).toConstructor() as QueryConstructor;
    const untouched = async () => (await raw.findById(page._id).lean())?.status;

    // Taken while the boundary is open, used after it closed.
    const takenOpen = constructorOf(view.find(filter));
    const takenOpenFromWhere = constructorOf(view.where(filter).sort({ _id: 1 }));
    controller.setMode('closed');
    const takenClosed = constructorOf(view.find(filter));

    const refusedAtTheCall: Array<[string, () => unknown]> = [
      ['constructor taken open, called', () => takenOpen().updateMany({}, { $set: { status: 'wip' } })],
      ['constructor taken open, new', () => new takenOpen().deleteMany()],
      ['constructor taken open from a where chain, called', () => takenOpenFromWhere().deleteMany()],
      ['constructor taken closed, called', () => takenClosed().updateMany({}, { $set: { status: 'wip' } })],
      ['constructor taken closed, new', () => new takenClosed(filter).deleteMany()],
    ];
    for (const [name, attempt] of refusedAtTheCall) {
      let thrown: unknown;
      try {
        attempt();
      } catch (err) {
        thrown = err;
      }
      expect({ name, error: thrown }).toEqual({ name, error: expect.objectContaining({ name: 'PageWriteBoundaryError', code: 'closed-mode-write' }) });
    }

    const refusedWhenRun: Array<[string, () => unknown]> = [
      ['constructed query switched by exec', () => takenOpen().exec('deleteMany')],
      ['constructed query switched by exec, taken closed', () => new takenClosed().exec('updateMany')],
    ];
    for (const [name, attempt] of refusedWhenRun) {
      let thrown: unknown;
      try {
        await attempt();
      } catch (err) {
        thrown = err;
      }
      expect({ name, error: thrown }).toEqual({ name, error: expect.objectContaining({ name: 'PageWriteBoundaryError', code: 'closed-mode-write' }) });
    }
    // The Model a constructed Query names is the view, so using it to write is refused too.
    expect(takenClosed().model).toBe(view);
    expect(() => (takenOpen().model as PageModel).updateMany(filter, { $set: { status: 'wip' } })).toThrow(PageWriteBoundaryError);
    expect(await untouched()).toBe('published');
    expect(await raw.countDocuments(filter)).toBe(1);

    // Reads through a constructed Query keep working while closed.
    expect(await takenOpen().countDocuments()).toBe(1);
    expect(await new takenClosed(filter).exec()).toHaveLength(1);

    // Back in compatibility the same constructors write, exactly as the raw model does.
    controller.setMode('compatibility');
    await takenOpen().updateMany({}, { $set: { status: 'wip' } });
    expect(await untouched()).toBe('wip');
  });

  it('refuses to build a derived Model while closed and guards one taken while compatibility held, so neither writes through the driver', async () => {
    const { view, controller } = install(['createPage']);
    const name = `BoundaryDerived${new Types.ObjectId().toHexString()}`;
    const derivedNames = [name, `${name}Closed`, `${name}Nested`];
    const expectRefused = async (attempts: Array<[string, () => unknown]>) => {
      for (const [attemptName, attempt] of attempts) {
        let thrown: unknown;
        try {
          await attempt();
        } catch (err) {
          thrown = err;
        }
        expect({ attemptName, error: thrown }).toEqual({
          attemptName,
          error: expect.objectContaining({ name: 'PageWriteBoundaryError', code: 'closed-mode-write' }),
        });
      }
    };

    try {
      // Closed: a derived Model, the Page model by name and a Model on another connection are all refused, and nothing is registered.
      controller.setMode('closed');
      await expectRefused([
        ['discriminator', () => view.discriminator(`${name}Closed`, new Schema({}))],
        ['model', () => view.model('Page')],
        ['useConnection', () => view.useConnection(raw.db)],
      ]);
      expect(Object.keys(raw.discriminators ?? {})).toEqual([]);

      // Compatibility: a derived Model is built exactly as on the raw model, and what comes back is a view of it.
      controller.setMode('compatibility');
      const derived = view.discriminator(name, new Schema({}));
      expect(derived.modelName).toBe(name);
      expect(derived.baseModelName).toBe('Page');
      expect(Object.keys(raw.discriminators ?? {})).toEqual([name]);
      expect(derived).not.toBe(raw.discriminators?.[name]);
      expect(view.discriminators?.[name]).toBe(derived);
      expect(view.model('Page')).toBe(view);
      const derivedPath = `/boundary-derived-${new Types.ObjectId().toHexString()}`;
      paths.add(derivedPath);
      const page = await derived.create({ path: derivedPath, redirectTo: null, status: 'published', grant: 1, grantedUsers: [] });
      const filter = { _id: page._id };
      const status = async () => (await raw.findById(page._id).lean())?.status;
      await derived.updateOne(filter, { $set: { status: 'wip' } });
      expect(await status()).toBe('wip');

      // Switched to closed: the derived Model and everything reached from it is bound by the new mode.
      controller.setMode('closed');
      const write = { $set: { status: 'published' } };
      await expectRefused([
        ['derived.updateMany', () => derived.updateMany(filter, write)],
        ['derived.updateOne', () => derived.updateOne(filter, write)],
        ['derived.findOneAndUpdate', () => derived.findOneAndUpdate(filter, write)],
        ['derived.deleteMany', () => derived.deleteMany(filter)],
        ['derived.bulkWrite', () => derived.bulkWrite([])],
        ['derived.insertMany', () => derived.insertMany([])],
        ['derived.find.updateMany', () => derived.find(filter).updateMany({}, write)],
        ['derived.find.model.updateMany', () => derived.find(filter).model.updateMany(filter, write)],
        ['derived.aggregate.out', () => derived.aggregate([{ $match: filter }]).out('pages_boundary_derived')],
        ['derived.discriminator', () => derived.discriminator(`${name}Nested`, new Schema({}))],
        ['view.discriminators.updateMany', () => view.discriminators?.[name]?.updateMany(filter, write)],
        ['queued derived query', () => derived.find(filter).updateOne({}, write)],
      ]);
      expect(await status()).toBe('wip');
      const collections = (await raw.db.listCollections()) as Array<{ name: string }>;
      expect(collections.some((collection) => collection.name === 'pages_boundary_derived')).toBe(false);

      // Reads through the derived view keep working while closed, and a query names the derived view, not the Page view.
      expect(derived.find(filter).model).toBe(derived);
      expect(await derived.countDocuments(filter)).toBe(1);
      expect(await derived.findById(page._id).lean()).toMatchObject({ path: derivedPath });

      // Reopened: the same derived Model writes again, exactly as the raw one does.
      controller.setMode('compatibility');
      await derived.updateOne(filter, write);
      expect(await status()).toBe('published');
    } finally {
      for (const derivedName of derivedNames) {
        if (raw.db.models[derivedName]) raw.db.deleteModel(derivedName);
        delete (raw.discriminators as Record<string, unknown> | undefined)?.[derivedName];
        delete (raw.schema as unknown as { discriminators?: Record<string, unknown> }).discriminators?.[derivedName];
      }
    }
  });

  it('allows a site writer write in closed mode through the process-global raw model stored under its Crowi slot and rejects the same write through the public view', async () => {
    const view = crowi.model('Page');
    setPageWriteBoundaryMode(crowi, 'closed');
    const page = await insertPage('writer');

    const writer = acquirePageWriteSite('service/page-history/content-sequence.ts#allocateContentSequence');
    const result = await writer.updateOne(crowi, { _id: page._id }, { $set: { historySequence: 7 } });
    expect(result.matchedCount).toBe(1);
    expect((await raw.findById(page._id).lean())?.historySequence).toBe(7);

    // The same write through the public view is refused by name, whatever its shape.
    expect(() => view.updateOne({ _id: page._id }, { $set: { historySequence: 8 } })).toThrow(PageWriteBoundaryError);
    expect((await raw.findById(page._id).lean())?.historySequence).toBe(7);

    // A write outside the site's profile is refused before any query: undeclared operator and undeclared field.
    await expect(writer.updateOne(crowi, { _id: page._id }, { $unset: { pendingHistoryEntry: '' } } as never)).rejects.toMatchObject({
      code: 'profile-violation',
    });
    await expect(writer.updateOne(crowi, { _id: page._id }, { $set: { grant: 4 } } as never)).rejects.toMatchObject({ code: 'profile-violation' });
    await expect(writer.updateOne(crowi, { _id: page._id }, {} as never)).rejects.toMatchObject({ code: 'profile-violation' });
    expect((await raw.findById(page._id).lean())?.grant).toBe(1);
  });

  it('throws page-model-not-ready before setupModels in the single Crowi process model', async () => {
    const writer = acquirePageWriteSite('service/page-history/materialize.ts#drainPendingHistoryEntry');
    // A Crowi whose `setupModels` has not run has no registered raw Page model.
    const notBooted = {} as Crowi;
    await expect(writer.updateOne(notBooted, { _id: new Types.ObjectId() }, { $unset: { pendingHistoryEntry: '' } })).rejects.toMatchObject({
      name: 'PageWriteBoundaryError',
      code: 'page-model-not-ready',
    });
    await expect(writer.updateOne(notBooted, { _id: new Types.ObjectId() }, { $unset: { pendingHistoryEntry: '' } })).rejects.toBeInstanceOf(
      PageWriteBoundaryError,
    );
    // The booted test Crowi does have its slot: the same writer works against it.
    await expect(writer.updateOne(crowi, { _id: new Types.ObjectId() }, { $unset: { pendingHistoryEntry: '' } })).resolves.toMatchObject({ matchedCount: 0 });
  });
});

describe('Page creation sites under the marker arm (RFC-0026 C, AC-21)', () => {
  afterEach(async () => {
    const { resetArmsForTest } = await import('src/test/page-write-helpers');
    await resetArmsForTest();
    await crowi.model('Page').deleteMany({ $or: [{ path: { $regex: '^/ac21/' } }, { 'creationReceipt.requestedPath': { $regex: '^/ac21/' } }] });
  });

  it('declares the Page create terminal and the draft create as two landed sites with one owning leaf each', () => {
    const create = PAGE_WRITE_SITES.find((site) => site.key === 'packages/api/src/models/page.ts#createPage:create');
    const draft = PAGE_WRITE_SITES.find((site) => site.key === 'packages/api/src/models/page.ts#createDraftPage:create');
    expect({ create: create?.landed, createInterlocked: create?.interlocked, draft: draft?.landed, draftInterlocked: draft?.interlocked }).toEqual({
      create: true,
      createInterlocked: true,
      draft: true,
      draftInterlocked: true,
    });
    expect(create?.ownerLeaf).toBe('feature-rbac-phase4-hierarchy-operations');
    expect(PAGE_WRITE_COMMANDS.find((command) => command.id === 'create-page')?.landed).toBe(true);
  });

  it('refuses an unknown creation profile, a forged system creation and a user creation naming someone else, before anything is written', async () => {
    const { enableArmsForTest } = await import('src/test/page-write-helpers');
    await enableArmsForTest('page-marker-producers');
    const [user, other] = (await Fixture.generate('User', [
      { name: 'Boundary Creator', username: `ac21-${new Types.ObjectId().toHexString()}`, email: `ac21-${new Types.ObjectId().toHexString()}@example.com` },
      { name: 'Boundary Other', username: `ac21-${new Types.ObjectId().toHexString()}`, email: `ac21-${new Types.ObjectId().toHexString()}@example.com` },
    ])) as never[];
    const Page = crowi.model('Page');
    const before = await Page.countDocuments({});
    await expect(Page.createPage('/ac21/unknown', 'x', user, { creation: { kind: 'plugin' } as never })).rejects.toMatchObject({
      name: PageWriteBoundaryError.name,
    });
    await expect(Page.createPage('/ac21/system', 'x', user, { creation: { kind: 'system', source: 'registration' } as never })).rejects.toMatchObject({
      name: PageWriteBoundaryError.name,
    });
    await expect(Page.createPage('/ac21/other', 'x', user, { creation: creationFor(other) })).rejects.toMatchObject({ name: PageWriteBoundaryError.name });
    expect(await Page.countDocuments({})).toBe(before);
  });
});

describe('the writers a path operation owns (RFC-0026 row 8b, AC-14)', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const fixtures = require('src/test/authorization-fixtures') as typeof import('src/test/authorization-fixtures');
  const hierarchy = require('src/test/hierarchy-fixtures') as typeof import('src/test/hierarchy-fixtures');
  const writeSite = require('./page-write-site') as typeof import('./page-write-site');
  const transition = require('src/service/page-history/transition') as typeof import('src/service/page-history/transition');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const { collectionOf, makeUser } = fixtures;
  const OWNER = 'feature-rbac-phase4-hierarchy-operations';

  afterEach(async () => {
    jest.restoreAllMocks();
    await hierarchy.armOff();
    await collectionOf('pages').deleteMany({ path: { $regex: '^(/trash)?/ac14-' } });
  });

  it('declares each writer as one landed, interlocked site owned by this leaf, and the commands that reach them as landed', () => {
    const site = (key: string) => PAGE_WRITE_SITES.find((entry) => entry.key === key);
    for (const key of [
      'packages/api/src/models/page.ts#purgeCollabLineage:updateOne',
      'packages/api/src/models/page.ts#updatePageProperty:updateOne',
      'service/page-access/hierarchy-operations.ts#markRedirectStub',
    ]) {
      expect({ key, landed: site(key)?.landed, interlocked: site(key)?.interlocked, owner: site(key)?.ownerLeaf }).toEqual({
        key,
        landed: true,
        interlocked: true,
        owner: OWNER,
      });
    }
    // The hard delete's row removal moved to its own site writer, landed and interlocked by the cutover leaf.
    expect(site('packages/api/src/service/page-history/deletion.ts#deletePageWithMode:deleteOne')?.expected).toBe('expected-absent');
    expect(site('service/page-history/deletion.ts#deletePageWithMode')).toMatchObject({ landed: true, interlocked: true, kind: 'site-writer' });
    // The stub goes through the Page create site; a draft has its own.
    expect(site('packages/api/src/models/page.ts#createPage:create')?.closure).toContain('typed redirect-stub adapter');
    expect(site('packages/api/src/models/page.ts#createDraftPage:create')).toBeDefined();
    for (const id of ['rename', 'purge-collab-lineage', 'hard-delete']) {
      expect({ id, landed: PAGE_WRITE_COMMANDS.find((command) => command.id === id)?.landed }).toEqual({ id, landed: true });
    }
  });

  it('a rename writes the epoch as the base it read + 1 in the same update, pinned to that base', async () => {
    const user = await makeUser(crowi);
    const Page = crowi.model('Page');
    const page = await hierarchy.readyPage(`/ac14-${hierarchy.randomTag()}/a`, user);
    const from = page.path;
    await collectionOf('pages').updateOne({ _id: page._id }, { $set: { collabLifecycleVersion: 7 } });
    const actor = await hierarchy.loadUser(user._id);
    // A base read that a concurrent write already moved past: the pinned update matches nothing and nothing is counted.
    const findOne = Page.collection.findOne.bind(Page.collection);
    const stale = jest.spyOn(Page.collection, 'findOne').mockImplementationOnce((async () => ({ _id: page._id, collabLifecycleVersion: 6 })) as never);
    await expect(Page.rename(page, `${from}-b`, actor, { invalidation: { mode: 'skip', reason: 'test' } } as never)).rejects.toThrow();
    expect(await collectionOf('pages').findOne({ _id: page._id })).toMatchObject({ path: from, collabLifecycleVersion: 7 });
    stale.mockImplementation(findOne as never);

    await Page.rename(page, `${from}-b`, actor, { invalidation: { mode: 'skip', reason: 'test' } } as never);
    expect(await collectionOf('pages').findOne({ _id: page._id })).toMatchObject({ path: `${from}-b`, collabLifecycleVersion: 8 });
  });

  it('the plain writers refuse a Page a path operation holds, and the joint writers refuse anything but a context the verifier issued', async () => {
    const user = await makeUser(crowi);
    const Page = crowi.model('Page');
    const page = await hierarchy.readyPage(`/ac14-${hierarchy.randomTag()}/held`, user);
    await collectionOf('pages').updateOne(
      { _id: page._id },
      { $set: { accessPolicyTransition: { operationId: new Types.ObjectId(), kind: 'hierarchy', fence: 'f' } } },
    );
    await expect(
      Page.rename(page, `${page.path}-b`, await hierarchy.loadUser(user._id), { invalidation: { mode: 'skip', reason: 'test' } } as never),
    ).rejects.toThrow();
    await collectionOf('pages').updateOne({ _id: page._id }, { $set: { yjsState: Buffer.from('held') } });
    // The journal-only cleanup never writes the Page: a held Page keeps its checkpoint.
    expect(await Page.purgeCollabLineage(page._id, { previousEpoch: 0 })).toBe('cleaned');
    expect((await collectionOf('pages').findOne({ _id: page._id }))?.yjsState).not.toBeNull();
    expect(await collectionOf('pages').findOne({ _id: page._id })).toMatchObject({ path: page.path });

    const forged = { pageId: page._id } as never;
    expect(() => writeSite.assertJointPageWriteContext(forged)).toThrow(PageWriteBoundaryError);
    await expect(
      transition.enterJointTransition(crowi, forged, { final: { path: '/ac14-forged', status: 'published' }, advanceEpoch: true }),
    ).rejects.toBeInstanceOf(PageWriteBoundaryError);
    await expect(Page.purgeCollabLineage(page._id, forged)).rejects.toBeInstanceOf(PageWriteBoundaryError);
    expect(await collectionOf('pages').findOne({ _id: page._id })).toMatchObject({ path: page.path });
  });
});

// Case: AC-20 — the boundary view `setupModels` installs on every booted Crowi.
describe('plugin登録前設置、同一identity、compatibility取得後closedのupdateOne/query/derived model拒否、read/typed command成功、未設置拒否', () => {
  let user: { _id: Types.ObjectId };
  const paths = new Set<string>();
  const raw = () => mongoose.model('Page') as unknown as PageModel;
  const insertPage = async (suffix: string) => {
    const path = `/boundary-${suffix}-${new Types.ObjectId().toHexString()}`;
    paths.add(path);
    return raw().create({ path, redirectTo: null, status: 'published', grant: 1, grantedUsers: [] });
  };

  beforeAll(async () => {
    const [created] = (await Fixture.generate('User', [{ name: 'Boundary Ac20', username: 'boundary-ac20', email: 'boundary-ac20@example.com' }])) as [
      { _id: Types.ObjectId },
    ];
    user = created;
  });

  afterEach(async () => {
    setPageWriteBoundaryMode(crowi, 'compatibility');
    await raw().deleteMany({ path: { $in: [...paths] } });
    paths.clear();
  });

  it('is installed before any plugin takes the Page model: the plugin context hands out the same view, and it cannot be installed twice', () => {
    const view = crowi.model('Page');
    expect(isPageWriteBoundaryViewInstalled(crowi)).toBe(true);
    expect(crowi.model('Page')).toBe(view);
    const ctx = createPluginContext({ name: '@crowi/plugin-search-mongo', version: '0', modelAccess: ['Page'] } as never, crowi, {
      getLoadedPlugin: () => undefined,
      getOrCreateStateCell: () => ({}) as never,
    });
    expect(ctx.model('Page')).toBe(view);
    expect(() => installPageWriteBoundary(crowi, { liveCommandStatics: deriveLiveCommandStatics() })).toThrow(/already installed/);
    expect(crowi.model('Page')).toBe(view);
  });

  it('binds references taken in compatibility to the closed mode: generic, query and derived-model writes refuse while reads and typed commands work', async () => {
    const captured = crowi.model('Page');
    const query = captured.find({ path: '/never' });
    const page = await insertPage('ac20');
    setPageWriteBoundaryMode(crowi, 'closed');
    expect(() => captured.updateOne({ _id: page._id }, { $set: { status: 'wip' } })).toThrow(PageWriteBoundaryError);
    expect(() => query.updateMany({}, { $set: { status: 'wip' } })).toThrow(PageWriteBoundaryError);
    expect(() => captured.discriminator('Ac20Derived', new Schema({}))).toThrow(PageWriteBoundaryError);
    expect((await captured.findById(page._id).lean())?.status).toBe('published');
    const writer = acquirePageWriteSite('service/page-history/content-sequence.ts#allocateContentSequence');
    await expect(writer.updateOne(crowi, { _id: page._id }, { $set: { historySequence: 3 } })).resolves.toMatchObject({ matchedCount: 1 });
    const path = `/boundary-ac20-command-${new Types.ObjectId().toHexString()}`;
    paths.add(path);
    await expect(captured.createPage(path, 'body', user, { creation: creationFor(user) })).resolves.toMatchObject({ path });
  });

  it('stores what is assigned through the view on the raw Model unwrapped, so a restored spy leaves the raw Model its own functions', async () => {
    const view = crowi.model('Page');
    const spy = jest.spyOn(view, 'normalizePath');
    spy.mockRestore();
    // The restore assigned the view's wrapper back through the view; the raw Model keeps the function it wraps.
    expect(Object.hasOwn(raw(), 'normalizePath') ? (raw() as unknown as Record<string, unknown>).normalizePath : null).not.toBe(view.normalizePath);
    setPageWriteBoundaryMode(crowi, 'closed');
    const rawPage = raw() as unknown as { normalizePath(path: string): string; updatePageProperty: (...args: unknown[]) => unknown };
    expect(rawPage.normalizePath('/a')).toBe(view.normalizePath('/a'));
    const writeSpy = jest.spyOn(view, 'updatePageProperty');
    writeSpy.mockRestore();
    // A write static restored onto the raw Model is still refused through the view, and not on the raw Model's own call.
    expect(() => view.updatePageProperty({ _id: new Types.ObjectId() } as never, {})).toThrow(PageWriteBoundaryError);
    await expect(rawPage.updatePageProperty({ _id: new Types.ObjectId() }, { status: 'published' })).resolves.toMatchObject({ matchedCount: 0 });
  });

  it('refuses to set a mode on a Crowi without an installed view', () => {
    expect(() => setPageWriteBoundaryMode({} as Crowi, 'closed')).toThrow(/not installed/);
  });
});

describe('実repoのsource scanでPage view receiverの全member呼出しがread static∪deriveLiveCommandStaticsに入る、fixtureのPage.pushRevision/Page.removePage/Page.deleteOneと束縛・chain・PageModel引数・page.ts内crowi.model経由を検出', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const nodePath = require('node:path') as typeof import('node:path');
  const scan = require('src/test/page-write-source-scan') as typeof import('src/test/page-write-source-scan');
  const boundary = require('./page-write-boundary') as typeof import('./page-write-boundary');
  /* eslint-enable @typescript-eslint/no-require-imports */
  jest.setTimeout(180_000);
  const forwarded = () => new Set([...boundary.PAGE_MODEL_READ_STATICS, ...deriveLiveCommandStatics()]);

  const repoRoot = nodePath.resolve(__dirname, '../../../..');
  let scannedCalls: ReturnType<typeof scan.scanPageViewMemberCalls> | undefined;
  /** The Page view calls of the real repository. Building its program takes tens of seconds on a CI runner, so the cases share one scan. */
  const realRepositoryCalls = () => {
    scannedCalls ??= scan.scanPageViewMemberCalls(scan.createRepoProgram(repoRoot), { repoRoot });
    return scannedCalls;
  };

  it('finds every member call on the view in the real repository among the reads and the live command statics', () => {
    const calls = realRepositoryCalls();
    // The scan sees the view everywhere it is used, not a handful of sites.
    expect(calls.length).toBeGreaterThan(100);
    expect(calls.filter((call) => call.file === 'packages/api/src/service/page-access/hierarchy-creation.ts').map((call) => call.member)).toContain(
      'snapshotCommittedWrite',
    );
    const allowed = forwarded();
    expect(calls.filter((call) => !allowed.has(call.member))).toEqual([]);
  });

  it('lists the direct-read statics of the page view and of the path list among the reads, calls them from the real repository, and no longer lists the replaced portal read', () => {
    const names = ['locatePageForRead', 'authorizeLocatedPageRead', 'completeLocatedPageRead', 'findReadableList', 'locateListPortalForRead'];
    expect(boundary.PAGE_MODEL_READ_STATICS.has('findPortalPage')).toBe(false);
    expect(boundary.PAGE_MODEL_READ_STATICS.has('findChildSegments')).toBe(false);
    for (const name of names) expect(boundary.PAGE_MODEL_READ_STATICS.has(name)).toBe(true);
    const called = new Set(realRepositoryCalls().map((call) => call.member));
    for (const name of names) expect(called.has(name)).toBe(true);
  });

  it('calls no static of the old sidebar read, and reads the Page rows of the sidebar and the completion only in the repository and the access adapter', () => {
    const calls = realRepositoryCalls();
    expect(calls.filter((call) => call.member === 'findChildSegments')).toEqual([]);
    const reads = (file: string) => calls.filter((call) => call.file === file && call.member === 'find').map((call) => call.symbol);
    expect(reads('packages/api/src/repository/mongoose/page-repository.ts').sort()).toEqual(
      expect.arrayContaining(['createMongoosePageRepository.listChildDescendants', 'createMongoosePageRepository.findAutocompleteCandidates']),
    );
    expect(reads('packages/api/src/adapters/mongoose/page-list-read-authorizer.ts')).toHaveLength(1);
    expect(reads('packages/api/src/hono/handlers/autocomplete.ts')).toEqual([]);
  });

  it('keeps the children branch of the page routes free of Page model calls', () => {
    const file = 'packages/api/src/hono/handlers/page.ts';
    const lines = readFileSync(nodePath.join(repoRoot, file), 'utf8').split('\n');
    const start = lines.findIndex((line) => line.includes('.openapi(listPageChildrenRoute, async')) + 1;
    const end = lines.findIndex((line) => line.includes('.openapi(createPageRoute, async')) + 1;
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const calls = realRepositoryCalls();
    // The scan sees this file's other branches, so an empty answer here is about the branch and not a blind scan.
    expect(calls.filter((call) => call.file === file).length).toBeGreaterThan(0);
    expect(calls.filter((call) => call.file === file && call.line >= start && call.line < end)).toEqual([]);
  });

  it('reports a find in a property arrow a PageModel-typed repository factory returns, with the line of the call', () => {
    const program = scan.createFixtureProgram({
      'packages/api/src/models/page.ts': `
        export interface PageModel { find(...a: any[]): any }
      `,
      'packages/api/src/repository/fixture.ts': `
        import type { PageModel } from '../models/page';
        export const createRepo = (pages: PageModel) => ({
          list: async () => {
            return pages.find({});
          },
        });
      `,
    });
    const calls = scan.scanPageViewMemberCalls(program, { repoRoot: '/virtual-repo' });
    expect(calls).toEqual([{ file: 'packages/api/src/repository/fixture.ts', symbol: 'createRepo.list', member: 'find', line: 5 }]);
  });

  it('keeps the backlink list off the Page view: no Page call from its handler, service or adapter, and findPageByIdAndGrantedUser stays a read static', () => {
    expect(boundary.PAGE_MODEL_READ_STATICS.has('findPageByIdAndGrantedUser')).toBe(true);
    const backlinkFiles = new Set([
      'packages/api/src/hono/handlers/backlink.ts',
      'packages/api/src/service/backlink-list.ts',
      'packages/api/src/repository/mongoose/backlink-repository.ts',
    ]);
    const calls = realRepositoryCalls();
    expect(calls.filter((call) => backlinkFiles.has(call.file))).toEqual([]);
  });

  it('reports pushRevision, removePage and deleteOne reached through a binding, a chain, a PageModel argument and crowi.model inside page.ts, and not the raw Model', () => {
    const program = scan.createFixtureProgram({
      'packages/api/src/models/page.ts': `
        export interface PageDocument { _id: string }
        export interface PageModel { pushRevision(...a: any[]): any; removePage(...a: any[]): any; deleteOne(...a: any[]): any; findOne(...a: any[]): any }
        declare function model(name: string, schema: unknown): PageModel;
        declare const crowi: { model(name: 'Page'): PageModel };
        const Page = model('Page', {});
        export function rawStatic() { return Page.pushRevision(); }
        export function viaLookup() { return crowi.model('Page').pushRevision(); }
      `,
      'packages/api/src/service/fixture.ts': `
        import type { PageModel } from '../models/page';
        declare const crowi: { model(name: 'Page'): PageModel };
        export function bound() { const Page = crowi.model('Page'); return Page.removePage(); }
        export function chained() { return crowi.model('Page').deleteOne({}); }
        export function argument(Page: PageModel) { return Page.pushRevision(); }
        export function reads() { return crowi.model('Page').findOne({}); }
      `,
      'packages/plugin-fixture/src/index.ts': `
        import type { PageModel } from '../../api/src/models/page';
        declare const ctx: { model(name: 'Page'): PageModel };
        export function plugin() { return ctx.model('Page').removePage(); }
      `,
    });
    const calls = scan.scanPageViewMemberCalls(program, { repoRoot: '/virtual-repo' });
    const named = calls.map((call) => `${call.file}#${call.symbol}:${call.member}`).sort();
    expect(named).toEqual(
      [
        'packages/api/src/models/page.ts#viaLookup:pushRevision',
        'packages/api/src/service/fixture.ts#bound:removePage',
        'packages/api/src/service/fixture.ts#chained:deleteOne',
        'packages/api/src/service/fixture.ts#argument:pushRevision',
        'packages/api/src/service/fixture.ts#reads:findOne',
        'packages/plugin-fixture/src/index.ts#plugin:removePage',
      ].sort(),
    );
    const allowed = forwarded();
    expect(
      calls
        .filter((call) => !allowed.has(call.member))
        .map((call) => call.member)
        .sort(),
    ).toEqual(['deleteOne', 'pushRevision', 'pushRevision', 'removePage', 'removePage']);
  });
});

describe('closedと全arm onでcreatePage/createDraftPage/finish再開/updatePage/collab committedPage/hierarchy trash・restore・hard delete/draft取消/コメント/link claimが成功、PageWriteBoundaryErrorのthrowもlogも無い、公開済み行・commentCount変化・旧epoch journal消去・Page行とrelation消去を観測', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const fixtures = require('src/test/authorization-fixtures') as typeof import('src/test/authorization-fixtures');
  const hierarchy = require('src/test/hierarchy-fixtures') as typeof import('src/test/hierarchy-fixtures');
  const helpers = require('src/test/page-write-helpers') as typeof import('src/test/page-write-helpers');
  const cutoverFixtures = require('src/test/cutover-fixtures') as typeof import('src/test/cutover-fixtures');
  const writeSite = require('./page-write-site') as typeof import('./page-write-site');
  const gate = require('./pointer-operation-gate') as typeof import('./pointer-operation-gate');
  const creation = require('src/service/page-access/hierarchy-creation') as typeof import('src/service/page-access/hierarchy-creation');
  const persistence = require('src/collab/persistence') as typeof import('src/collab/persistence');
  const policies = require('./page-access-policy') as typeof import('./page-access-policy');
  const Y = require('yjs') as typeof import('yjs');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const { binding, collectionOf, makeUser, newId, publishPolicy, resetNonRootPolicies } = fixtures;
  const pages = () => collectionOf('pages');
  const encode = (text: string): Uint8Array => {
    const doc = new Y.Doc();
    doc.getText('content').insert(0, text);
    return Y.encodeStateAsUpdate(doc);
  };

  let alice: { _id: Types.ObjectId };
  let bob: { _id: Types.ObjectId };
  let tag: string;

  beforeEach(async () => {
    alice = await makeUser(crowi);
    bob = await makeUser(crowi);
    tag = hierarchy.randomTag();
  });

  afterEach(async () => {
    setPageWriteBoundaryMode(crowi, 'compatibility');
    jest.restoreAllMocks();
    cutoverFixtures.resetCutover(crowi);
    await hierarchy.armOff();
    await pages().deleteMany({ path: { $regex: `w2-${tag}` } });
    await resetNonRootPolicies();
  });

  it('runs every first-party Page operation through the closed view under every arm and the model authority, and observes each write', async () => {
    const aliceDoc = await hierarchy.loadUser(alice._id);
    const bobDoc = await hierarchy.loadUser(bob._id);
    const root = await policies.readPolicyByScope(crowi, { kind: 'root' });
    // Rows the operations below start from, written while the view is still open.
    const editable = await hierarchy.readyPage(`/w2-${tag}/edit`, alice, { head: root });
    const trashable = await hierarchy.readyPage(`/w2-${tag}/trash`, alice, { head: root });
    const claimId = newId();
    const claimHead = await publishPolicy(crowi, [binding('user', alice._id, 'manage'), binding('linkClaimant', '*', 'edit')], {
      kind: 'page',
      anchorPageId: claimId,
    });
    await pages().insertOne({ _id: claimId, path: `/w2-${tag}/claim-holder`, status: 'published', redirectTo: null, grant: 1 });
    const claimable = await hierarchy.readyPage(`/w2-${tag}/claim`, alice, { head: claimHead });
    const collabRevision = newId();
    const collabId = newId();
    await collectionOf('revisions' as never).insertOne({
      _id: collabRevision,
      page: collabId,
      path: `/w2-${tag}/collab`,
      body: 'base',
      format: 'markdown',
      author: alice._id,
      createdAt: new Date(),
    });
    await pages().insertOne({
      _id: collabId,
      path: `/w2-${tag}/collab`,
      status: 'published',
      grant: 1,
      creator: alice._id,
      grantedUsers: [],
      redirectTo: null,
      revision: collabRevision,
      currentRevision: collabRevision,
      collabLifecycleVersion: 0,
      contentType: 'markdown',
      effectiveAccessPolicyId: root?._id,
      authorizationPath: `/w2-${tag}/collab`,
      accessGeneration: 0,
    });

    await helpers.enableArmsForTest('model-authority');
    await hierarchy.armOn('model');
    cutoverFixtures.resetCutover(crowi);
    const { setCutoverSnapshotForTests } = await import('src/service/page-access/cutover-state');
    setCutoverSnapshotForTests(crowi, { mode: 'model', version: 4, changedAt: null, evidence: null });
    setPageWriteBoundaryMode(crowi, 'closed');
    const refused: string[] = [];
    const Original = writeSite.PageWriteBoundaryError;
    jest.spyOn(writeSite, 'PageWriteBoundaryError').mockImplementation(((code: never) => {
      refused.push(code);
      return new Original(code);
    }) as never);
    const Page = crowi.model('Page');

    // Create: the publication commits at its own site and the published row is at the requested path.
    const created = await Page.createPage(`/w2-${tag}/new`, 'created body', aliceDoc, { creation: helpers.creationFor(alice) });
    expect(await pages().findOne({ _id: created._id })).toMatchObject({ path: `/w2-${tag}/new`, creationReceipt: { state: 'published' } });

    // Draft create, then a creation left prepared by a held gate and resumed by its author.
    const draft = await Page.createDraftPage(`/w2-${tag}/draft`, 'draft body', aliceDoc);
    expect(draft).toMatchObject({ kind: 'created' });
    const holder = newId();
    const acquired = await gate.acquirePointerOperationGate(crowi, { operationId: holder });
    let pendingId: Types.ObjectId | null = null;
    try {
      await Page.createPage(`/w2-${tag}/resumed`, 'resumed body', aliceDoc, { creation: helpers.creationFor(alice) });
    } catch (err) {
      pendingId = (err as { pageId?: Types.ObjectId }).pageId ?? null;
    } finally {
      if (acquired.kind === 'acquired') await gate.releasePointerOperationGate(crowi, { operationId: holder, epoch: acquired.epoch });
    }
    expect(pendingId).not.toBeNull();
    expect(
      await creation.finishHierarchyCreation(crowi, { pageId: pendingId as Types.ObjectId, requester: { kind: 'author', actorId: alice._id } }),
    ).toMatchObject({
      kind: 'created',
    });
    expect(await pages().findOne({ _id: pendingId })).toMatchObject({ path: `/w2-${tag}/resumed`, creationReceipt: { state: 'published' } });

    // Update and the collab save, each answered with the committed Page snapshot.
    const updated = await helpers.updatePageForTest(editable, 'edited body', aliceDoc);
    expect(String(updated.revision && (updated.revision as unknown as { _id: Types.ObjectId })._id)).not.toBe(String(editable.revision));
    const port = persistence.createCollabPersistenceAdapter(crowi);
    const begun = await port.beginSave({
      pageId: collabId.toHexString(),
      userId: alice._id.toHexString(),
      snapshot: { body: 'collab body', bytes: encode('collab body'), docBase: collabRevision.toHexString(), epoch: 0 },
    });
    if (begun.kind !== 'ok') throw new Error(`beginSave ${begun.code}`);
    const opened = await port.beginSaveCheckpoint(begun.attempt);
    if (opened.kind !== 'ok') throw new Error(`checkpoint ${opened.kind}`);
    expect(await port.commitCheckpoint(opened.attempt, encode('collab body'))).toEqual({ kind: 'accepted' });
    const prepared = await port.prepareRevision(begun.attempt, { contributors: [] });
    if (prepared.kind !== 'ok') throw new Error(`prepare ${prepared.code}`);
    const committed = await port.commitPointer(begun.attempt, prepared.prepared);
    if (committed.kind !== 'accepted') throw new Error('collab save not accepted');
    const committedPage = await port.committedPage(committed.committed);
    expect((committedPage?.revision as unknown as { body: string }).body).toBe('collab body');

    // A comment recounts the Page's comments.
    await crowi.model('Comment').create({ page: editable._id, creator: alice._id, revision: updated.revision, comment: 'hi' });
    await crowi.drainSideEffects();
    expect((await pages().findOne({ _id: editable._id }))?.commentCount).toBe(1);

    // A comment posted through the service and one removed through the old path recount through the same command.
    const commentRepository = createMongooseCommentRepository(crowi.model('Comment'));
    const activityRepository = createMongooseActivityRepository(crowi.model('Activity'));
    const posted = await commentRepository.insertForPost({
      pageId: editable._id.toHexString(),
      revisionId: new Types.ObjectId().toHexString(),
      actorId: alice._id.toHexString(),
      comment: 'by service',
      commentPosition: -1,
    });
    startCommentPostEffects(posted, true, createMongooseCommentEffects(crowi, commentRepository.commentStorage, activityRepository.activityStorage), () =>
      activityRepository.savePageComment(editable._id.toHexString(), alice._id.toHexString(), posted.id),
    );
    await crowi.drainSideEffects();
    expect((await pages().findOne({ _id: editable._id }))?.commentCount).toBe(2);
    await crowi.model('Comment').removeCommentById(new Types.ObjectId(posted.id));
    await crowi.drainSideEffects();
    expect((await pages().findOne({ _id: editable._id }))?.commentCount).toBe(1);

    // A comment removed through the delete service recounts through the same command.
    const postedAgain = await commentRepository.insertForPost({
      pageId: editable._id.toHexString(),
      revisionId: new Types.ObjectId().toHexString(),
      actorId: alice._id.toHexString(),
      comment: 'removed by service',
      commentPosition: -1,
    });
    const commentEffects = createMongooseCommentEffects(crowi, commentRepository.commentStorage, activityRepository.activityStorage);
    startCommentPostEffects(postedAgain, true, commentEffects, () =>
      activityRepository.savePageComment(editable._id.toHexString(), alice._id.toHexString(), postedAgain.id),
    );
    await crowi.drainSideEffects();
    expect((await pages().findOne({ _id: editable._id }))?.commentCount).toBe(2);
    const deleteComment = createPageCommentDeleteService({
      authorizer: {
        read: async ({ pageId }) => ({ kind: 'allowed', pageId, purpose: 'comment-delete' }),
        authorizeRemoval: async () => 'allow',
      },
      comments: commentRepository,
      activities: activityRepository,
      effects: commentEffects,
    });
    expect(await deleteComment({ pageId: editable._id.toHexString(), commentId: postedAgain.id, actorId: alice._id.toHexString() })).toEqual({ kind: 'ok' });
    await crowi.drainSideEffects();
    expect((await pages().findOne({ _id: editable._id }))?.commentCount).toBe(1);

    // A link holder claims the Page through its link.
    const claimed = await claimWithKey(crowi, claimable._id, bobDoc);
    expect(claimed.granted).toBe(true);
    expect(
      ((await collectionOf('userauthorizationstates').findOne({ userId: bob._id }))?.claims as { pageId: Types.ObjectId }[]).map((c) => String(c.pageId)),
    ).toContain(String(claimable._id));

    // Trash and restore under the model review, purging the superseded journal; then the hard delete.
    await collectionOf('pageyjsupdates' as never).insertOne({
      pageId: trashable._id,
      collabLifecycleVersion: 0,
      update: Buffer.from([0]),
      createdAt: new Date(),
    });
    for (const command of ['trash', 'restore'] as const) {
      const plan = await hierarchy.planFor({
        command,
        actor: alice,
        pageId: trashable._id,
        oldPath: null,
        newPath: null,
        includeDescendants: false,
        createRedirect: command === 'trash',
        strategy: null,
      });
      expect((await hierarchy.runHierarchyCommand({ command, actor: alice, pageId: trashable._id, ...hierarchy.confirmationOf(plan) })).kind).toBe('completed');
    }
    await crowi.drainSideEffects();
    expect(await collectionOf('pageyjsupdates' as never).countDocuments({ pageId: trashable._id, collabLifecycleVersion: 0 })).toBe(0);
    expect((await pages().findOne({ _id: trashable._id }))?.path).toBe(`/w2-${tag}/trash`);
    await collectionOf('bookmarks' as never).insertOne({ page: trashable._id, user: alice._id, createdAt: new Date() });
    expect((await hierarchy.runHierarchyCommand({ command: 'hard-delete', actor: alice, pageId: trashable._id })).kind).toBe('completed');
    expect(await pages().countDocuments({ _id: trashable._id })).toBe(0);
    expect(await collectionOf('bookmarks' as never).countDocuments({ page: trashable._id })).toBe(0);

    // Nothing above ever met the closed view's refusal.
    expect(refused).toEqual([]);
  });
});

describe('deleteOneは_id欠落/operator付き_id/historyTransition欠落/両transition形の混在・欠落でquery前にprofile-violation、deletion以外のkeyでは使えない、viewのpushRevision/removePage/deleteOneはclosedで拒否', () => {
  const deletion = acquirePageWriteSite('service/page-history/deletion.ts#deletePageWithMode');
  const raw = () => mongoose.model('Page') as unknown as PageModel;
  const ids: Types.ObjectId[] = [];

  afterEach(async () => {
    setPageWriteBoundaryMode(crowi, 'compatibility');
    jest.restoreAllMocks();
    await raw().deleteMany({ _id: { $in: ids } });
  });

  it('refuses a filter that does not name one row with both transitions pinned, before any query is built', async () => {
    const id = new Types.ObjectId();
    const marker = { 'accessPolicyTransition.operationId': new Types.ObjectId(), 'accessPolicyTransition.fence': 'f', 'accessPolicyTransition.kind': 'k' };
    const spy = jest.spyOn(raw(), 'deleteOne');
    for (const filter of [
      {},
      { historyTransition: null, accessPolicyTransition: null },
      { _id: id.toHexString(), historyTransition: null, accessPolicyTransition: null },
      { _id: { $in: [id] }, historyTransition: null, accessPolicyTransition: null },
      { _id: id, accessPolicyTransition: null },
      { _id: id, historyTransition: null },
      { _id: id, historyTransition: null, accessPolicyTransition: null, ...marker, accessGeneration: 1 },
      { _id: id, historyTransition: null, ...marker },
      { _id: id, historyTransition: null, accessPolicyTransition: { operationId: id } },
    ]) {
      await expect(deletion.deleteOne(crowi, filter)).rejects.toMatchObject({ code: 'profile-violation' });
    }
    // Another key's writer has no delete at all.
    const drain = acquirePageWriteSite('service/page-history/materialize.ts#drainPendingHistoryEntry') as unknown as { deleteOne: typeof deletion.deleteOne };
    await expect(drain.deleteOne(crowi, { _id: id, historyTransition: null, accessPolicyTransition: null })).rejects.toMatchObject({
      code: 'profile-violation',
    });
    expect(spy).not.toHaveBeenCalled();
  });

  it('deletes the exact row in either transition form, and the closed view refuses the same names', async () => {
    const free = await raw().create({ path: `/w2-delete-${new Types.ObjectId().toHexString()}`, redirectTo: null, status: 'published', grant: 1 });
    ids.push(free._id);
    const operationId = new Types.ObjectId();
    const held = await raw().create({ path: `/w2-delete-${new Types.ObjectId().toHexString()}`, redirectTo: null, status: 'published', grant: 1 });
    ids.push(held._id);
    await mongoose.connection
      .collection('pages')
      .updateOne({ _id: held._id }, { $set: { accessPolicyTransition: { operationId, fence: 'f', kind: 'k' }, accessGeneration: 2 } });

    setPageWriteBoundaryMode(crowi, 'closed');
    expect(await deletion.deleteOne(crowi, { _id: free._id, historyTransition: null, accessPolicyTransition: null })).toMatchObject({ deletedCount: 1 });
    const joint = {
      _id: held._id,
      historyTransition: null,
      'accessPolicyTransition.operationId': operationId,
      'accessPolicyTransition.fence': 'f',
      'accessPolicyTransition.kind': 'k',
    };
    expect(await deletion.deleteOne(crowi, { ...joint, accessGeneration: 1 })).toMatchObject({ deletedCount: 0 });
    expect(await deletion.deleteOne(crowi, { ...joint, accessGeneration: 2 })).toMatchObject({ deletedCount: 1 });

    const view = crowi.model('Page');
    expect(() => view.pushRevision({} as never, {} as never)).toThrow(PageWriteBoundaryError);
    expect(() => view.removePage({} as never, {} as never)).toThrow(PageWriteBoundaryError);
    expect(() => view.deleteOne({ _id: free._id })).toThrow(PageWriteBoundaryError);
  });
});

describe('the like and unlike relation-write path under the closed Page view', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { createPageReadAuthorizer } = require('src/adapters/mongoose/page-read-authorizer') as typeof import('src/adapters/mongoose/page-read-authorizer');
  const { createMongoosePageRepository } = require('src/repository/mongoose/page-repository') as typeof import('src/repository/mongoose/page-repository');
  const { createPageViaApi, createTestUser } = require('src/test/test-helpers') as typeof import('src/test/test-helpers');
  const { createMongooseSeenRepository } = require('src/repository/mongoose/seen-repository') as typeof import('src/repository/mongoose/seen-repository');
  const { createMongooseUserRepository } = require('src/repository/mongoose/user-repository') as typeof import('src/repository/mongoose/user-repository');
  const { createSeenUsersLister } = require('src/service/page-relations-read') as typeof import('src/service/page-relations-read');
  const { createPageSeenWriteService } = require('src/service/page-seen-write') as typeof import('src/service/page-seen-write');
  /* eslint-enable @typescript-eslint/no-require-imports */

  afterEach(() => setPageWriteBoundaryMode(crowi, 'compatibility'));

  it('records a view through the closed Page model', async () => {
    const stamp = Date.now();
    const { user, accessToken } = await createTestUser({ name: 'seen', username: `seen-${stamp}`, email: `seen-${stamp}@example.test` });
    const page = await createPageViaApi(accessToken, `/user/${user.username}/seen-closed`, 'body');
    const Seen = crowi.model('Seen');
    const repository = createMongoosePageRepository(crowi.model('Page'));
    const authorizers = createPageReadAuthorizer(crowi, repository.viewStorage, repository.mutationStorage);
    const markPageSeen = createPageSeenWriteService({
      authorizer: authorizers.authorizeRelated,
      pages: repository,
      seen: createMongooseSeenRepository(Seen),
      listSeenUsers: createSeenUsersLister({ users: createMongooseUserRepository(crowi.model('User')) }),
    });

    try {
      setPageWriteBoundaryMode(crowi, 'closed');
      const result = await markPageSeen({ pageId: page._id, actorId: user._id.toString() });
      expect(result).toMatchObject({ kind: 'ok', count: 1 });
      expect(result.kind === 'ok' && result.users.map((viewer) => viewer.id)).toEqual([user._id.toString()]);
      expect(() => crowi.model('Page').updateOne({ _id: page._id }, { $set: { path: '/x' } })).toThrow(PageWriteBoundaryError);
    } finally {
      await Seen.removeByPageId(page._id);
    }
  });

  it('authorizes, checks existence and reads the response through the real repository while a raw Page write is still refused', async () => {
    const stamp = Date.now();
    const { user, accessToken } = await createTestUser({ name: 'rel', username: `rel-${stamp}`, email: `rel-${stamp}@example.test` });
    const page = await createPageViaApi(accessToken, `/user/${user.username}/relation-closed`, 'body');
    const repository = createMongoosePageRepository(crowi.model('Page'));
    const authorizers = createPageReadAuthorizer(crowi, repository.viewStorage, repository.mutationStorage);

    setPageWriteBoundaryMode(crowi, 'closed');
    const scope = await authorizers.authorizeMutation({ pageId: page._id, actorId: user._id.toString() });
    if (scope.kind !== 'allowed') throw new Error(`expected allowed, got ${scope.kind}`);
    expect(await repository.existsForRelationWrite(page._id)).toBe(true);
    expect((await repository.readMutationResponse(scope)).id).toBe(page._id);
    expect(() => crowi.model('Page').updateOne({ _id: page._id }, { $set: { path: '/x' } })).toThrow(PageWriteBoundaryError);
  });
});
