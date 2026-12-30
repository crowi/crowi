/** Shared by the tests of an imported Page's creation: fault injection on the driver writes, and the done state. */
import mongoose, { Types } from 'mongoose';
import type { PlannedPageCreation } from 'src/service/import/page-publication';
import { IMPORT_POLICY_CREATE_COMMAND } from 'src/service/import/plan-allocation';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { binding, clearCollections, collectionOf, hexOf, makeUser, resetNonRootPolicies } from './authorization-fixtures';
import { EXECUTION_AT, type PageStepOptions, TestImportRun } from './import-fixtures';
import { enableArmsForTest, resetArmsForTest } from './page-write-helpers';
import { crowi } from './setup';

export type Actor = { _id: Types.ObjectId };
export type Written = { collection: string; method: string };

export const WRITE_COLLECTIONS = [
  'pages',
  'revisions',
  'authorizationoperations',
  'pageaccesssnapshotmanifests',
  'pageaccessgrants',
  'pageaccesspolicies',
  'authorizationauditevents',
] as const;
const WRITE_METHODS = ['insertOne', 'insertMany', 'updateOne', 'updateMany', 'findOneAndUpdate', 'bulkWrite'] as const;

export const raw = (name: string) => mongoose.connection.collection(name);
export const oid = (value: string) => new Types.ObjectId(value);

/**
 * Observe every write the step issues, and optionally fail one. `before` and `after` stop the process there: the
 * write is, or is not, applied and nothing later lands. `lost-ack` applies one write and only loses its answer.
 */
export function interceptWrites(fail?: { at: number; when: 'before' | 'after' | 'lost-ack' }) {
  const written: Written[] = [];
  const spies: jest.SpyInstance[] = [];
  for (const name of WRITE_COLLECTIONS) {
    const collection = raw(name) as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const method of WRITE_METHODS) {
      if (typeof collection[method] !== 'function') continue;
      const original = collection[method];
      spies.push(
        jest.spyOn(collection, method).mockImplementation(async function (this: unknown, ...args: unknown[]) {
          written.push({ collection: name, method });
          const failing = fail && written.length === fail.at;
          const stopped = fail && fail.when !== 'lost-ack' && written.length > fail.at;
          if (stopped || (failing && fail.when === 'before')) throw new Error('injected stop before the write');
          const result = await original.apply(collection, args);
          if (failing) throw new Error('injected lost acknowledgement');
          return result;
        }),
      );
    }
  }
  return { written, restore: () => spies.forEach((spy) => spy.mockRestore()) };
}

/** A crashed run's lease has to lapse before the next run takes its operation back. */
export const expireLeases = () => raw('authorizationoperations').updateMany({ state: 'pending' }, { $set: { 'lease.until': new Date(0) } });

export const nthWrite =
  (collection: string, nth = 1) =>
  (written: Written[]) => {
    const indices = written.flatMap((w, i) => (w.collection === collection ? [i + 1] : []));
    return indices[nth - 1];
  };

export type PageCreationActors = { creator: Actor; author: Actor; reader: Actor };

/** The accounts, the model authority and a clean store around each test of a file. */
export function registerPageCreationHooks(actors: PageCreationActors): void {
  beforeAll(async () => {
    actors.creator = await makeUser(crowi);
    actors.author = await makeUser(crowi);
    actors.reader = await makeUser(crowi);
  });

  beforeEach(async () => {
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    await enableArmsForTest('page-marker-producers');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections('pages', 'authorizationoperations', 'authorizationauditevents');
    await raw('revisions').deleteMany({});
    await resetNonRootPolicies();
  });
}

export const OWN = 'own policy' as const;
export const INHERIT = 'inherited policy' as const;

/** The plan, execution and assertion helpers of one test file's accounts. */
export function pageCreationWorld(actors: PageCreationActors) {
  const own = () => [binding('user', actors.reader._id, 'manage')];
  const plan = async (overrides: Partial<PageStepOptions> = {}) => {
    const run = new TestImportRun(crowi);
    const step = await run.page({ path: '/import/page', creatorId: actors.creator._id, authorId: actors.author._id, own: own(), ...overrides });
    return { run, step };
  };
  const planOf = (kind: typeof OWN | typeof INHERIT) => plan(kind === OWN ? {} : { own: undefined });

  const counts = async () => ({
    pages: await raw('pages').countDocuments({}),
    revisions: await raw('revisions').countDocuments({}),
    policies: await collectionOf('pageaccesspolicies').countDocuments({ scopeKey: { $ne: 'root' } }),
    manifests: await collectionOf('pageaccesssnapshotmanifests').countDocuments({ policyId: { $exists: true }, state: { $exists: true } }),
    operations: await collectionOf('authorizationoperations').countDocuments({}),
    audits: await collectionOf('authorizationauditevents').countDocuments({}),
  });

  /** Exactly one Page, one version, the planned permission and one audit row, with the planned values. */
  async function expectDone(run: TestImportRun, step: PlannedPageCreation) {
    const isOwn = step.policy.kind === 'own';
    const page = (await raw('pages').findOne({ _id: oid(step.page.pageId) })) as Record<string, any>;
    const revisions = (await raw('revisions').find({}).toArray()) as Record<string, any>[];
    const [revision] = revisions;
    const finalPolicyId = step.policy.kind === 'own' ? step.policy.allocation.policyId : step.parentScope.policyId;
    expect(await raw('pages').countDocuments({})).toBe(1);
    expect(page.path).toBe(step.page.path);
    expect(page.authorizationPath).toBe(step.page.path);
    expect(page.accessPolicyTransition).toBeNull();
    expect(page.accessGeneration).toBe(1);
    expect(page.status).toBe('published');
    expect(page.grant).toBe(1);
    expect(page.grantedUsers).toEqual([]);
    expect(hexOf(page.creator)).toBe(step.page.creatorId);
    expect(page.createdAt.toISOString()).toBe(step.page.createdAt);
    expect(page.updatedAt.toISOString()).toBe(step.seed.createdAt);
    expect(hexOf(page.lastUpdateUser)).toBe(step.seed.authorId);
    expect(hexOf(page.revision)).toBe(step.seed.revisionId);
    expect(hexOf(page.effectiveAccessPolicyId)).toBe(finalPolicyId);
    expect(page.creationReceipt.state).toBe('published');
    expect(page.historySequence).toBe(1);
    expect(page.pendingHistoryEntry ?? null).toBeNull();
    expect(page.historyTracking.trackingStartedAt.toISOString()).toBe(EXECUTION_AT);

    expect(revisions).toHaveLength(1);
    expect(hexOf(revision._id)).toBe(step.seed.revisionId);
    expect(revision.authorizationStage).toBeUndefined();
    expect(revision.historySequence).toBe(1);
    expect(revision.historyOperationId).toBe(step.seed.historyOperationId);
    expect(hexOf(revision.author)).toBe(step.seed.authorId);
    expect(revision.createdAt.toISOString()).toBe(step.seed.createdAt);
    expect(revision.body).toBe(run.prepared.get(step.seed.ref)?.body);

    const found = await counts();
    expect(found).toMatchObject({ policies: isOwn ? 1 : 0, operations: isOwn ? 1 : 0, audits: 1 });
    if (step.policy.kind === 'own') {
      const { allocation, bindings } = step.policy;
      const manifests = await collectionOf('pageaccesssnapshotmanifests')
        .find({ policyId: oid(allocation.policyId) })
        .toArray();
      expect(manifests).toHaveLength(1);
      expect(manifests[0]).toMatchObject({ state: 'complete' });
      expect(hexOf(manifests[0]._id as Types.ObjectId)).toBe(allocation.manifestId);
      const grants = await collectionOf('pageaccessgrants')
        .find({ policyId: oid(allocation.policyId) })
        .toArray();
      expect(grants.map((g) => [g.principalType, String(g.principalId), g.level])).toEqual(bindings.map((b) => [b.principalType, b.principalId, b.level]));
      const operation = (await collectionOf('authorizationoperations').findOne({}))!;
      expect(operation).toMatchObject({ state: 'succeeded', command: IMPORT_POLICY_CREATE_COMMAND, idempotencyKey: allocation.idempotencyKey });
      expect(hexOf(operation._id as Types.ObjectId)).toBe(allocation.operationId);
    }
    const audit = (await collectionOf('authorizationauditevents').findOne({}))!;
    expect(audit).toMatchObject({ actorId: null, kind: 'page.import', detail: 'system-import', outcome: 'succeeded' });
    expect(audit.operationId).toBe(step.policy.kind === 'own' ? step.policy.allocation.operationId : step.page.creationId);
    expect((audit.at as Date).toISOString()).toBe(EXECUTION_AT);
    expect([hexOf(audit.target.pageId), hexOf(audit.target.policyId)]).toEqual([step.page.pageId, finalPolicyId]);
  }

  /** The runner's retry: run the same accepted step until it reports done. */
  async function resume(run: TestImportRun, step: PlannedPageCreation) {
    for (let attempt = 0; attempt < 3; attempt++) {
      await expireLeases();
      const result = await run.execute(step);
      if (result.kind === 'applied' || result.kind === 'already-applied') return result;
    }
    throw new Error('the step did not converge');
  }

  /** Stop the run right before the write matching `stop`, leaving the store at that row of the table. */
  async function stopBefore(run: TestImportRun, step: PlannedPageCreation, stop: (written: Written[]) => number) {
    const full = await planOf(step.policy.kind === 'own' ? OWN : INHERIT);
    const trace = interceptWrites();
    await full.run.execute(full.step);
    trace.restore();
    await clear();
    const failure = interceptWrites({ at: stop(trace.written), when: 'before' });
    await run.execute(step).finally(failure.restore);
    await expireLeases();
  }

  const clear = async () => {
    await clearCollections('pages', 'authorizationoperations', 'authorizationauditevents');
    await raw('revisions').deleteMany({});
    await resetNonRootPolicies();
  };

  return { plan, planOf, counts, expectDone, resume, stopBefore, clear };
}
