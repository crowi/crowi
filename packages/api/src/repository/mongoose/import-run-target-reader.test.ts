import mongoose, { Types } from 'mongoose';
import { createRegistry } from 'src/migration/registry';
import type { ImportRunTargetReader } from 'src/repository/import-plan-target-repository';
import { assertImportResumeRead, ImportAuthorityError } from 'src/service/import/authority';
import { loadActivationSnapshot } from 'src/service/page-access/activation-arm';
import { loadCutoverSnapshot } from 'src/service/page-access/cutover-state';
import { captureNativeCalls, clearCollections, hexOf, newId, pageUnder, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { TestImportRun } from 'src/test/import-fixtures';
import { crowi } from 'src/test/setup';

import { createImportPlanTargetReader, type ImportPlanTargetReaderContext } from './import-plan-target-repository';

const context: ImportPlanTargetReaderContext = { buildVersion: 'build-1', configuredStorageDriver: 'local', configuredSearchDriver: 'mongo' };
const makeReader = (overrides: Partial<ImportPlanTargetReaderContext> = {}): ImportRunTargetReader =>
  createImportPlanTargetReader(crowi, { ...context, ...overrides });

const db = () => mongoose.connection.db as NonNullable<typeof mongoose.connection.db>;
const raw = (name: string) => db().collection(name);
const rejects = (reason: string) => ({ code: 'target-not-ready', reason });
const NOTHING = { pageIds: [], operationIds: [] };

const collect = async <T>(source: AsyncIterable<T>): Promise<T[]> => {
  const out: T[] = [];
  for await (const item of source) out.push(item);
  return out;
};
const pathsOf = (occupants: readonly { path: string }[]) => occupants.map((occupant) => occupant.path).sort();

const insert = (fields: Record<string, unknown>) => pageUnder(null, fields);

const pendingBlockingMigration = () => {
  const gating = createRegistry()
    .byLayer('preflight')
    .find((def) => !def.explicitOnly && def.severity === 'blocking');
  if (!gating) throw new Error('no blocking preflight migration');
  return jest.spyOn(gating, 'isPending').mockResolvedValue(true);
};

const pendingOperation = async () => {
  const operationId = hexOf(newId());
  const { insertedId } = await raw('pagehistoryoperations').insertOne({ operationId, result: null });
  return { operationId, remove: () => raw('pagehistoryoperations').deleteOne({ _id: insertedId }) };
};

beforeAll(async () => {
  await crowi.drainSideEffects();
  await raw('authorizationactivationstates').replaceOne(
    { _id: 'global' as never },
    {
      _id: 'global' as never,
      arms: { 'revision-staging': true, 'page-marker-producers': true, 'model-authority': true },
      cutover: { mode: 'model', version: 0, changedAt: new Date(), evidence: null },
    },
    { upsert: true },
  );
  await loadActivationSnapshot(crowi);
  await loadCutoverSnapshot(crowi);
  await crowi.model('Page').init();
});

afterEach(async () => {
  jest.restoreAllMocks();
  await crowi.drainSideEffects();
  await clearCollections('pages');
  await resetNonRootPolicies();
});

describe('import run target state (AC-4)', () => {
  it('reads the fixed state without looking at pending work or migrations', async () => {
    const reader = makeReader();
    const facts = await reader.readTargetFacts(['https://old.example.com']);
    expect(await reader.readFixedTargetFacts(['https://old.example.com'])).toEqual(facts);
    const pending = await pendingOperation();
    pendingBlockingMigration();
    try {
      expect(await reader.readFixedTargetFacts(['https://old.example.com'])).toEqual(facts);
      await expect(reader.assertNoPendingImportMigration()).rejects.toMatchObject(rejects('migration'));
      // Pending comes before migration and origin.
      await expect(reader.readTargetFacts(['nonsense'])).rejects.toMatchObject(rejects('pending'));
    } finally {
      await pending.remove();
    }
    await expect(reader.readTargetFacts(['nonsense'])).rejects.toMatchObject(rejects('migration'));
    jest.restoreAllMocks();
    await expect(reader.assertNoPendingImportMigration()).resolves.toBeUndefined();
    await expect(reader.readTargetFacts(['nonsense'])).rejects.toMatchObject({ code: 'mapping-invalid', reason: 'origin' });
  });

  it('refuses a held gate in the fixed state', async () => {
    const gate = { _id: 'global' as never };
    const before = await raw('pointeroperationgates').findOne(gate);
    await raw('pointeroperationgates').updateOne(gate, { $set: { operationId: newId() } }, { upsert: true });
    try {
      await expect(makeReader().readFixedTargetFacts([])).rejects.toMatchObject(rejects('gate'));
    } finally {
      if (before) await raw('pointeroperationgates').replaceOne(gate, before);
      else await raw('pointeroperationgates').deleteOne(gate);
    }
  });

  it('leaves out only the rows the current step owns from the pending work', async () => {
    const run = new TestImportRun(crowi);
    const ctx = await assertImportResumeRead(run.open());
    const reader = makeReader();
    await expect(reader.assertResumePending(ctx, NOTHING)).resolves.toBeUndefined();
    const own = await insert({ path: '/imported/half', creationReceipt: { state: 'prepared', requestedPath: '/imported/half' } });
    const owned = { pageIds: [hexOf(own)], operationIds: [] };
    await expect(reader.assertResumePending(ctx, NOTHING)).rejects.toMatchObject(rejects('pending'));
    await expect(reader.assertResumePending(ctx, owned)).resolves.toBeUndefined();
    await insert({ path: '/imported/other', creationReceipt: { state: 'prepared', requestedPath: '/imported/other' } });
    await expect(reader.assertResumePending(ctx, owned)).rejects.toMatchObject(rejects('pending'));
  });

  it('passes a lost claim and an abort on as they are', async () => {
    const run = new TestImportRun(crowi);
    const ctx = await assertImportResumeRead(run.open());
    run.claimLost = true;
    await expect(makeReader().assertResumePending(ctx, NOTHING)).rejects.toBeInstanceOf(ImportAuthorityError);
    const reason = new Error('stopped by the operator');
    const reader = makeReader({ signal: AbortSignal.abort(reason) });
    await expect(reader.assertResumePending(ctx, NOTHING)).rejects.toBe(reason);
    await expect(reader.readFixedTargetFacts([])).rejects.toBe(reason);
    await expect(reader.readPathOccupants(['/a'])).rejects.toBe(reason);
  });
});

describe('rows that hold a path (AC-6)', () => {
  const target = '/imported/café page';
  const nfd = target.normalize('NFD');
  const trashNfd = '/trash/imported/gone café'.normalize('NFD');

  const seed = async () => {
    await insert({ path: target });
    await insert({ path: nfd });
    await insert({ path: '/imported/café+page' });
    await insert({ path: trashNfd });
    await insert({ path: '/elsewhere/authorized', authorizationPath: '/imported/authorized' });
    await insert({ path: '/internal/prepared', creationReceipt: { state: 'prepared', requestedPath: '/imported/prepared' } });
    await insert({ path: '/moved/published', creationReceipt: { state: 'published', requestedPath: '/imported/published' } });
    await insert({ path: '/moved/cancelled', creationReceipt: { state: 'cancelled', requestedPath: '/imported/cancelled' } });
    await insert({ path: '/imported/portal/' });
    await insert({ path: '/other' });
  };
  const asked = [
    target,
    '/imported/gone café',
    '/imported/authorized',
    '/imported/prepared',
    '/imported/published',
    '/imported/cancelled',
    '/imported/portal/',
  ];
  const held = [target, nfd, '/imported/café+page', trashNfd, '/elsewhere/authorized', '/internal/prepared', '/imported/portal/'];

  it('finds them by path, by authorization path and by a prepared request, as the region scan does', async () => {
    await seed();
    const reader = makeReader();
    expect(pathsOf(await reader.readPathOccupants(asked))).toEqual([...held].sort());
    const region = await collect(reader.scanRegion('/imported'));
    expect(pathsOf(region)).toEqual([...held].sort());
    const byId = (rows: typeof region) => [...rows].sort((a, b) => a.id.localeCompare(b.id));
    expect(byId(await reader.readPathOccupants(asked))).toEqual(byId(region));
    expect(await reader.readPathOccupants(['/imported/portal', '/imported/absent'])).toEqual([]);
  });

  it('asks only the indexes', async () => {
    await raw('pages').insertMany(Array.from({ length: 300 }, (_, i) => ({ path: `/wide/${i}`, status: 'published' })));
    const capture = captureNativeCalls(['find']);
    try {
      await makeReader().readPathOccupants(['/wide/1', '/wide/1/']);
    } finally {
      capture.restore();
    }
    const reads = capture.calls.filter((call) => call.collection === 'pages');
    expect(reads).toHaveLength(1);
    const explained = await raw('pages')
      .find(reads[0].args[0] as Record<string, unknown>)
      .explain('executionStats');
    expect(JSON.stringify(explained.queryPlanner.winningPlan)).not.toContain('COLLSCAN');
    expect(explained.executionStats.totalDocsExamined).toBeLessThanOrEqual(2);
  });
});

describe('writes (AC-8)', () => {
  const snapshot = async () => {
    const names = (await db().listCollections().toArray()).map((collection) => collection.name).sort();
    return Promise.all(names.map(async (name) => [name, await raw(name).find({}).sort({ _id: 1 }).toArray()]));
  };

  it('leaves every collection as it was after every method', async () => {
    await insert({ path: '/imported/page', _id: new Types.ObjectId() });
    const ctx = await assertImportResumeRead(new TestImportRun(crowi).open());
    const before = await snapshot();
    const reader = makeReader();
    await reader.readFixedTargetFacts([]);
    // The raw page leaves a migration pending, which is read all the same.
    await reader.assertNoPendingImportMigration().catch(() => {});
    await reader.assertResumePending(ctx, NOTHING);
    await reader.readPathOccupants(['/imported/page']);
    await collect(reader.scanRegion('/imported'));
    expect(await snapshot()).toEqual(before);
  });
});
