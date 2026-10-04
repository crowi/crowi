import { Schema, Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { deriveLiveCommandStatics, PAGE_WRITE_COMMANDS, PAGE_WRITE_SITES } from 'src/service/page-access/page-write-registry';
import { creationFor, updatePageForTest } from 'src/test/page-write-helpers';
import { crowi, Fixture } from 'src/test/setup';
import type { PageModel } from './page';
import {
  getPageWriteBoundaryMode,
  installPageWriteBoundary,
  isPageWriteBoundaryClosed,
  isPageWriteBoundaryViewInstalled,
  type PageWriteBoundaryController,
} from './page-write-boundary';
import { acquirePageWriteSite, PageWriteBoundaryError } from './page-write-site';

/**
 * The stable Page model view: compatibility passes everything through, closed forwards only reads and the
 * live sanctioned commands, decided by static name. These tests install the view over the shared test
 * Crowi and put the raw model back afterwards.
 */
describe('Page write boundary', () => {
  let raw: PageModel;
  let user: { _id: Types.ObjectId };
  const paths = new Set<string>();

  beforeAll(async () => {
    raw = crowi.model('Page');
    const [created] = (await Fixture.generate('User', [{ name: 'Boundary Tester', username: 'boundary-tester', email: 'boundary-tester@example.com' }])) as [
      { _id: Types.ObjectId },
    ];
    user = created;
  });

  afterEach(async () => {
    crowi.model('Page', raw);
    await raw.deleteMany({ path: { $in: [...paths] } });
    paths.clear();
  });

  const install = (liveCommandStatics: readonly string[] = deriveLiveCommandStatics()) => installPageWriteBoundary(crowi, { liveCommandStatics });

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
    // Phase 1 installs no view: the model is the raw one and the boundary reports compatibility.
    expect(isPageWriteBoundaryViewInstalled(crowi)).toBe(false);
    expect(getPageWriteBoundaryMode(crowi)).toBe('compatibility');
    expect(crowi.model('Page')).toBe(raw);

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
    const { view, controller } = install();
    const captured = crowi.model('Page');
    expect(captured).toBe(view);
    expect(crowi.model('Page')).toBe(view);
    expect(isPageWriteBoundaryViewInstalled(crowi)).toBe(true);

    const page = await insertPage('capture');
    // Compatibility: the captured reference updates like the raw model.
    await captured.updateOne({ _id: page._id }, { $set: { status: 'wip' } });

    controller.setMode('closed');
    expect(isPageWriteBoundaryClosed(crowi)).toBe(true);
    expect(crowi.model('Page')).toBe(view);
    // The same reference, captured before the mode changed, is bound by the new mode.
    expect(() => captured.updateOne({ _id: page._id }, { $set: { status: 'published' } })).toThrow(PageWriteBoundaryError);
    expect((await raw.findById(page._id).lean())?.status).toBe('wip');

    controller.setMode('compatibility');
    await captured.updateOne({ _id: page._id }, { $set: { status: 'published' } });
    expect((await raw.findById(page._id).lean())?.status).toBe('published');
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
    const { view, controller } = install();
    controller.setMode('closed');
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
      'packages/api/src/service/page-history/deletion.ts#deletePageWithMode:deleteOne',
      'service/page-access/hierarchy-operations.ts#markRedirectStub',
    ]) {
      expect({ key, landed: site(key)?.landed, interlocked: site(key)?.interlocked, owner: site(key)?.ownerLeaf }).toEqual({
        key,
        landed: true,
        interlocked: true,
        owner: OWNER,
      });
    }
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
