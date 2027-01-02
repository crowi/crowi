/**
 * Fixtures for the authorization model tests. The eight authority Models are module-private, so a test
 * reaches their collections through the driver and, when it has to spy on an issued query, through the
 * Mongoose registry — tests are outside the first-party source gate, which only polices production code.
 */
import mongoose, { type Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { AuthorizationModelOperationalError } from 'src/models/authorization-model-support';
import { canonicalizeBindings, type LowercaseObjectIdHex } from 'src/models/page-access-canonical';
import type { PolicyScopeInput, PolicySnapshotHead } from 'src/models/page-access-policy';
import { insertHeadedPolicy } from 'src/models/page-access-policy';
import type { UserDocument } from 'src/models/user';
import * as gateModel from 'src/models/pointer-operation-gate';
import { acquirePointerOperationGate, releasePointerOperationGate } from 'src/models/pointer-operation-gate';
import { setPageAccessTransition } from 'src/service/page-access/page-transition';
import { createSnapshot, type UnvalidatedBinding, validatePageAccessBindings } from 'src/service/page-access/policy-bindings';
import { Fixture } from './setup';

const ObjectId = mongoose.Types.ObjectId;

export const newId = (): Types.ObjectId => new ObjectId();
export const hexOf = (id: Types.ObjectId): string => id.toHexString().toLowerCase();

let sequence = 0;
const unique = (): string => `${Date.now().toString(36)}${(sequence++).toString(36)}`;

/** The driver collection behind an authority model, by Mongoose collection name. */
export const collectionOf = (
  name:
    | 'roles'
    | 'rolememberships'
    | 'pageaccesspolicies'
    | 'pageaccessgrants'
    | 'pageaccesssnapshotmanifests'
    | 'pagelinkclaims'
    | 'pagelinkshares'
    | 'userauthorizationstates'
    | 'authorizationoperations'
    | 'authorizationauditevents'
    | 'roleexternalkeys'
    | 'roleexternalkeywritestates'
    | 'authorizationactivationstates'
    | 'accesschangeplans'
    | 'pages'
    | 'users',
) => mongoose.connection.collection(name);

export async function makeUser(crowi: Crowi, opts: { status?: number } = {}): Promise<{ _id: Types.ObjectId }> {
  const User = crowi.model('User');
  const tag = unique();
  const [user] = (await Fixture.generate('User', [
    { name: `User ${tag}`, username: `u${tag}`, email: `u${tag}@example.com`, status: opts.status ?? User.STATUS_ACTIVE },
  ])) as [{ _id: Types.ObjectId }];
  return user;
}

/** Insert a Page row through the driver so absent properties stay absent. */
export async function insertRawPage(fields: Record<string, unknown> = {}): Promise<Types.ObjectId> {
  const _id = (fields._id as Types.ObjectId | undefined) ?? newId();
  await collectionOf('pages').insertOne({ path: `/authz-${unique()}`, ...fields, _id });
  return _id;
}

export async function clearCollections(...names: Parameters<typeof collectionOf>[0][]): Promise<void> {
  for (const name of names) await collectionOf(name).deleteMany({});
}

/**
 * `createSnapshot` for a fixture that publishes whatever it is given: when the snapshot needs confirming, it
 * confirms exactly the reason the snapshot asked for. Production code never confirms on anyone's behalf.
 */
export async function createConfirmedSnapshot(
  crowi: Crowi,
  input: Omit<Parameters<typeof createSnapshot>[1], 'confirmation'>,
): ReturnType<typeof createSnapshot> {
  // A page policy can only ever need confirming for `no-actionable-manager`, so one call covers it; a root
  // policy that needs another reason is told so and confirmed with exactly that reason.
  const digest = canonicalizeBindings(input.bindings).digest;
  const first = await createSnapshot(crowi, { ...input, confirmation: { destructive: true, digest, reason: 'no-actionable-manager' } });
  if (first.kind !== 'destructive-confirmation-required') return first;
  return createSnapshot(crowi, { ...input, confirmation: { destructive: true, digest: first.digest, reason: first.reason } });
}

/** Publish a fully-headed policy for `scope` (a fresh anchor page by default) and return its head. */
export async function publishPolicy(crowi: Crowi, bindings: readonly UnvalidatedBinding[], scope?: PolicyScopeInput): Promise<PolicySnapshotHead> {
  const validation = await validatePageAccessBindings(crowi, bindings);
  if (validation.kind !== 'ok') throw new Error(`fixture bindings rejected: ${JSON.stringify(validation)}`);
  const policyId = newId();
  const policyRevision = hexOf(newId()) as LowercaseObjectIdHex;
  const useScope: PolicyScopeInput = scope ?? { kind: 'page', anchorPageId: newId() };
  const input = {
    policyId,
    policyRevision,
    ownerOperationId: newId(),
    expectedHeadRevision: null,
    bindings: validation.bindings,
    scope: useScope.kind === 'page' ? { ...useScope, publisher: 'system' as const } : useScope,
  };
  const snapshot = await createConfirmedSnapshot(crowi, input);
  if (snapshot.kind !== 'complete') throw new Error(`fixture snapshot not complete: ${snapshot.kind}`);
  const inserted = await insertHeadedPolicy(crowi, { policyId, scope: useScope, snapshotRef: snapshot.ref });
  if (inserted.kind !== 'inserted') throw new Error(`fixture policy not inserted: ${inserted.kind}`);
  return inserted.policy;
}

export const binding = (principalType: 'role' | 'user' | 'linkClaimant', principalId: Types.ObjectId | '*', level: string): UnvalidatedBinding => ({
  principalType,
  principalId: principalId === '*' ? '*' : hexOf(principalId),
  level,
});

export interface QueryRecord {
  op: string;
  model: string;
  filter: Record<string, unknown>;
  options: Record<string, unknown>;
  fields: unknown;
}

/** Record every Mongoose query a block issues (op, model, filter, options), calling through to the real one. */
export function captureQueries(): { records: QueryRecord[]; restore: () => void } {
  const records: QueryRecord[] = [];
  const original = mongoose.Query.prototype.exec;
  const spy = jest.spyOn(mongoose.Query.prototype, 'exec').mockImplementation(function (this: mongoose.Query<unknown, unknown>, ...args: unknown[]) {
    const self = this as unknown as { op: string; model: { modelName: string }; _fields: unknown };
    records.push({
      op: self.op,
      model: self.model.modelName,
      filter: this.getFilter() as Record<string, unknown>,
      options: this.getOptions() as Record<string, unknown>,
      fields: self._fields,
    });
    return (original as (...a: unknown[]) => unknown).apply(this, args);
  } as never);
  return { records, restore: () => spy.mockRestore() };
}

export interface ReadBarrier {
  /** Resolves once `expected` matching queries are held at the same time; rejects if that takes more than three seconds. */
  entered: Promise<void>;
  /** Lets every held query (and any later one) run. */
  release: () => void;
  /** Releases, waits for every query that started to finish and removes the spy. */
  restore: () => Promise<void>;
  /** The most queries of any model that were in flight at one moment. */
  maxPending: number;
  /** Every query's start and end, in the order they happened. */
  events: { record: QueryRecord; phase: 'start' | 'end' }[];
}

/**
 * Hold the first `expected` queries matching `predicate` just before they reach the database, so a test can see which
 * other reads were started while they were pending. Later matching queries (a retry, the verification pass) run as usual.
 */
export function captureReadBarrier(predicate: (record: QueryRecord) => boolean, expected: number): ReadBarrier {
  const events: ReadBarrier['events'] = [];
  const inFlight = new Set<Promise<unknown>>();
  let pending = 0;
  let held = 0;
  let opened = false;
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = () => {
      opened = true;
      resolve();
    };
  });
  let reached!: () => void;
  let fail!: (error: Error) => void;
  const entered = new Promise<void>((resolve, reject) => {
    reached = resolve;
    fail = reject;
  });
  const timer = setTimeout(() => fail(new Error(`read barrier: fewer than ${expected} matching queries were pending after 3s (${held} held)`)), 3000);
  entered.then(
    () => clearTimeout(timer),
    () => undefined,
  );

  const barrier: ReadBarrier = {
    entered,
    release: open,
    maxPending: 0,
    events,
    restore: async () => {
      open();
      clearTimeout(timer);
      await Promise.allSettled([...inFlight]);
      spy.mockRestore();
    },
  };
  const original = mongoose.Query.prototype.exec;
  const spy = jest.spyOn(mongoose.Query.prototype, 'exec').mockImplementation(function (this: mongoose.Query<unknown, unknown>, ...args: unknown[]) {
    const self = this as unknown as { op: string; model: { modelName: string }; _fields: unknown };
    const record: QueryRecord = {
      op: self.op,
      model: self.model.modelName,
      filter: this.getFilter() as Record<string, unknown>,
      options: this.getOptions() as Record<string, unknown>,
      fields: self._fields,
    };
    events.push({ record, phase: 'start' });
    pending++;
    barrier.maxPending = Math.max(barrier.maxPending, pending);
    const hold = !opened && held < expected && predicate(record);
    if (hold && ++held === expected) reached();
    const run = (async () => {
      try {
        if (hold) await gate;
        return await (original as (...a: unknown[]) => Promise<unknown>).apply(this, args);
      } finally {
        pending--;
        events.push({ record, phase: 'end' });
      }
    })();
    inFlight.add(run);
    run.then(
      () => inFlight.delete(run),
      () => inFlight.delete(run),
    );
    return run;
  } as never);
  return barrier;
}

export const readPreferenceMode = (record: QueryRecord): string | undefined => (record.options.readPreference as { mode?: string } | undefined)?.mode;

export interface NativeCall {
  method: string;
  collection: string;
  args: unknown[];
}

/** Record driver-level collection calls (`findOne`, `updateOne`, ...) without changing their behavior. */
export function captureNativeCalls(methods: readonly string[]): { calls: NativeCall[]; restore: () => void } {
  const calls: NativeCall[] = [];
  const proto = mongoose.mongo.Collection.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const spies = methods.map((method) => {
    const original = proto[method];
    return jest.spyOn(proto, method).mockImplementation(function (this: { collectionName: string }, ...args: unknown[]) {
      calls.push({ method, collection: this.collectionName, args });
      return original.apply(this, args);
    } as never);
  });
  return { calls, restore: () => spies.forEach((spy) => spy.mockRestore()) };
}

/** The driver calls a database round trip is counted by; `findOne` goes through `find` and is counted there. */
const COUNTED_METHODS = ['find', 'updateOne', 'findOneAndUpdate', 'bulkWrite', 'deleteOne', 'deleteMany', 'aggregate', 'countDocuments'] as const;

const isLeaseRenewal = ({ collection, method, args }: NativeCall): boolean =>
  collection === 'authorizationoperations' && method === 'updateOne' && Array.isArray(args[1]) && 'lease.until' in (args[1][0] as { $set: object }).$set;

/** The number of database calls `run` issues, leaving lease renewals out: those are spaced by time, not by work. */
export async function countDatabaseCalls<T>(run: () => Promise<T>): Promise<{ result: T; count: number }> {
  const captured = captureNativeCalls(COUNTED_METHODS);
  try {
    const result = await run();
    return { result, count: captured.calls.filter((call) => !isLeaseRenewal(call)).length };
  } finally {
    captured.restore();
  }
}

/** What a raw driver failure carries: the collection, a filter and an id, none of which may reach an authorization error. */
export const DRIVER_FAILURE_TEXT = 'not authorized on crowi_test to execute command { find: "users", filter: { _id: 0123456789abcdef01234567 } }';

export const newDriverFailure = (): Error => new mongoose.mongo.MongoServerError({ message: DRIVER_FAILURE_TEXT, code: 13 });

/** Reject every Mongoose query of one model with `error`; queries of every other model run for real. */
export function failQueriesOf(modelName: string, error: Error = newDriverFailure()): { restore: () => void } {
  const original = mongoose.Query.prototype.exec;
  const spy = jest.spyOn(mongoose.Query.prototype, 'exec').mockImplementation(function (this: mongoose.Query<unknown, unknown>, ...args: unknown[]) {
    if ((this as unknown as { model: { modelName: string } }).model.modelName === modelName) return Promise.reject(error);
    return (original as (...a: unknown[]) => unknown).apply(this, args);
  } as never);
  return { restore: () => spy.mockRestore() };
}

/** Reject one driver-level method of one collection (e.g. the native `findOne` of `pages`) with `error`. */
export function failNativeCalls(collectionName: string, method: string, error: Error = newDriverFailure()): { restore: () => void } {
  const proto = mongoose.mongo.Collection.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const original = proto[method];
  const spy = jest.spyOn(proto, method).mockImplementation(function (this: { collectionName: string }, ...args: unknown[]) {
    if (this.collectionName === collectionName) return Promise.reject(error);
    return original.apply(this, args);
  } as never);
  return { restore: () => spy.mockRestore() };
}

/**
 * Delete a Page row with the driver, as another process would, right after the Revision for an explicit
 * update (or a redirect stub, or a seed) is prepared: the Page was loaded or created, its pointer update
 * has not run yet. `select` limits it to the prepared targets whose row should go; by default every one.
 */
export function deletePageRowAfterPrepareRevision(
  crowi: Crowi,
  select: (target: { _id: Types.ObjectId; path?: string }) => boolean = () => true,
): { restore: () => void } {
  const Page = crowi.model('Page');
  const Revision = crowi.model('Revision');
  const original = Revision.prepareRevision.bind(Revision);
  const spy = jest.spyOn(Revision, 'prepareRevision').mockImplementation((async (target: { _id: Types.ObjectId; path?: string }, ...rest: unknown[]) => {
    const prepared = await original(target as never, ...(rest as []));
    if (select(target)) await Page.collection.deleteOne({ _id: target._id });
    return prepared;
  }) as never);
  return { restore: () => spy.mockRestore() };
}

/** The error is the sanitized operational error, not the injected driver error, and nothing the driver said survives in it. */
export function expectRedactedOperationalError(thrown: unknown, injected: Error): void {
  expect(thrown).toBeInstanceOf(AuthorizationModelOperationalError);
  expect(thrown).not.toBe(injected);
  const error = thrown as AuthorizationModelOperationalError & { cause?: unknown };
  expect(error.code).toBe('operation-failed');
  expect(error.cause).toBeUndefined();
  expect(`${error.message} ${JSON.stringify(error)} ${error.stack ?? ''}`).not.toMatch(/not authorized|crowi_test|filter|0123456789abcdef|MongoServerError/);
}

/** An active ordinary Role with a unique name. */
export async function makeRole(crowi: Crowi, name = 'fixture-role'): Promise<Types.ObjectId> {
  const { createRole } = await import('src/models/role');
  const created = await createRole(crowi, { displayName: `${name}-${hexOf(newId())}` });
  if (created.kind !== 'created') throw new Error(`role fixture: ${created.kind}`);
  return created.role._id;
}

/** Add `roleId` to the user's actor snapshot through the sanctioned CAS, retrying on a generation race. */
export async function joinRole(crowi: Crowi, roleId: Types.ObjectId, userId: Types.ObjectId): Promise<void> {
  const { compareAndSetRoleIds, readUserAuthorizationState } = await import('src/models/user-authorization-state');
  for (let attempt = 0; attempt < 5; attempt++) {
    const state = await readUserAuthorizationState(crowi, userId);
    const result = await compareAndSetRoleIds(crowi, {
      kind: 'add-only',
      operationId: newId(),
      userId,
      expectedGeneration: state.generation,
      next: [...state.roleIds, roleId],
    });
    if (result.kind === 'accepted') return;
  }
  throw new Error('joinRole: could not win the actor CAS');
}

/** Record an exact Page claim for the user through the sanctioned CAS. */
export async function claimPageFor(crowi: Crowi, userId: Types.ObjectId, pageId: Types.ObjectId): Promise<void> {
  const { compareAndSetClaims, readUserAuthorizationState } = await import('src/models/user-authorization-state');
  for (let attempt = 0; attempt < 5; attempt++) {
    const state = await readUserAuthorizationState(crowi, userId);
    const result = await compareAndSetClaims(crowi, { userId, expectedGeneration: state.generation, next: [...state.claims, { pageId }] });
    if (result.kind === 'accepted') return;
  }
  throw new Error('claimPageFor: could not win the actor CAS');
}

/** The access key a share URL of the Page carries now. */
export async function accessKeyFor(crowi: Crowi, pageId: Types.ObjectId | string): Promise<string> {
  const { ensurePageLinkShare } = await import('src/models/page-link-share');
  const { accessKeyOf } = await import('src/service/page-access/link-share');
  const id = new ObjectId(String(pageId));
  const { nonce } = await ensurePageLinkShare(crowi, { pageId: id, actorId: id });
  return accessKeyOf(hexOf(id), nonce);
}

/** `Page.findPageByIdForSharedLinkAccess` as the opener of the Page's share URL calls it. */
export async function claimWithKey(crowi: Crowi, pageId: Types.ObjectId | string, user: UserDocument) {
  return crowi.model('Page').findPageByIdForSharedLinkAccess(pageId as Types.ObjectId, user, await accessKeyFor(crowi, pageId));
}

/** The input of a link claim made with the Page's current key. */
export async function linkClaim(crowi: Crowi, pageId: Types.ObjectId, actorId: Types.ObjectId) {
  return { pageId, actorId, action: 'add' as const, accessKey: await accessKeyFor(crowi, pageId) };
}

/** A real Page row governed by `head`, with sensible published defaults that `fields` can override. */
export async function pageUnder(head: PolicySnapshotHead | null, fields: Record<string, unknown> = {}): Promise<Types.ObjectId> {
  return insertRawPage({
    status: 'published',
    grant: 1,
    redirectTo: null,
    ...(head ? { effectiveAccessPolicyId: head._id, accessGeneration: 1 } : {}),
    ...fields,
  });
}

/** Remove every policy but the boot root, with its manifests and grants, so a case starts from the fresh-install policy set. */
export async function resetNonRootPolicies(): Promise<void> {
  const root = await collectionOf('pageaccesspolicies').findOne({ scopeKey: 'root' });
  const keep = root?._id;
  await collectionOf('pageaccesspolicies').deleteMany(keep ? { _id: { $ne: keep } } : {});
  await collectionOf('pageaccesssnapshotmanifests').deleteMany(keep ? { policyId: { $ne: keep } } : {});
  await collectionOf('pageaccessgrants').deleteMany(keep ? { policyId: { $ne: keep } } : {});
}

/** Insert `count` complete policies that all carry the same bindings, straight through the driver (for chunking tests). */
export async function insertBulkPolicies(
  count: number,
  bindings: readonly { principalType: 'role' | 'user' | 'linkClaimant'; principalId: string; level: string }[],
): Promise<Types.ObjectId[]> {
  const { canonicalizeBindings } = await import('src/models/page-access-canonical');
  const canonical = canonicalizeBindings(bindings as never);
  const ids: Types.ObjectId[] = [];
  const policies: Record<string, unknown>[] = [];
  const manifests: Record<string, unknown>[] = [];
  const grantRows: Record<string, unknown>[] = [];
  for (let i = 0; i < count; i++) {
    const policyId = newId();
    const anchor = newId();
    const revision = hexOf(newId());
    ids.push(policyId);
    policies.push({
      _id: policyId,
      scopeKey: `page:${hexOf(anchor)}`,
      anchorPageId: anchor,
      headRevision: revision,
      authorizationEpoch: 1,
      headPrincipals: [...canonical.principalKeys],
    });
    manifests.push({
      policyId,
      policyRevision: revision,
      ownerOperationId: null,
      expectedHeadRevision: null,
      digest: canonical.digest,
      principalKeys: [...canonical.principalKeys],
      bindingCount: canonical.sorted.length,
      state: 'complete',
    });
    for (const b of canonical.sorted)
      grantRows.push({ policyId, policyRevision: revision, principalType: b.principalType, principalId: b.principalId, level: b.level });
  }
  const insertChunked = async (name: Parameters<typeof collectionOf>[0], docs: Record<string, unknown>[]) => {
    for (let i = 0; i < docs.length; i += 1000) await collectionOf(name).insertMany(docs.slice(i, i + 1000));
  };
  await insertChunked('pageaccesspolicies', policies);
  await insertChunked('pageaccesssnapshotmanifests', manifests);
  await insertChunked('pageaccessgrants', grantRows);
  return ids;
}

/**
 * Deactivate an ordinary Role the way the delete operation does: preflight, take the Role's
 * administrative reservation for `operationId`, then write the tombstone that names it.
 */
export async function deactivateRoleAs(crowi: Crowi, roleId: Types.ObjectId, operationId: Types.ObjectId = newId()): Promise<string> {
  const { preflightRoleDeactivation, reserveRoleAdminWrite, deactivateRole } = await import('src/models/role');
  const preflight = await preflightRoleDeactivation(crowi, roleId);
  if (preflight.kind !== 'clear') return preflight.kind;
  const reserved = await reserveRoleAdminWrite(crowi, { roleId, operationId });
  if (reserved !== 'reserved') return reserved;
  return (await deactivateRole(crowi, { permit: preflight.permit, operationId })).kind;
}

/**
 * A complete page policy written straight through the driver, skipping the bindings validator: for evaluator cases
 * about stored data the validator no longer accepts (a link-claimant `manage` binding written before the cap).
 */
export async function publishRawPolicy(
  crowi: Crowi,
  bindings: readonly { principalType: 'role' | 'user' | 'linkClaimant'; principalId: string; level: string }[],
): Promise<PolicySnapshotHead> {
  const { readCurrentPolicy } = await import('src/models/page-access-policy');
  const [id] = await insertBulkPolicies(1, bindings);
  const head = await readCurrentPolicy(crowi, id);
  if (!head) throw new Error('raw policy fixture: not readable');
  return head;
}

/**
 * Run `fn` while another topology holds the pointer gate, so a Page creation under the marker arm is accepted but
 * left pending. The gate is handed back however `fn` ends.
 */
export async function withPointerGateHeld<T>(crowi: Crowi, fn: () => Promise<T>): Promise<T> {
  const holder = newId();
  const held = await acquirePointerOperationGate(crowi, { operationId: holder });
  if (held.kind !== 'acquired') throw new Error('pointer gate already held');
  try {
    return await fn();
  } finally {
    await releasePointerOperationGate(crowi, { operationId: holder, epoch: held.epoch });
  }
}

/** The ways a Page below an anchor can be one a pointer operation is unable to mark, and that nothing finishes. */
export const REGION_DAMAGE = ['a page without a pointer', 'a row that cannot be read', 'a marker whose operation is gone'] as const;

export async function damageRegionPage(crowi: Crowi, pageId: Types.ObjectId, damage: (typeof REGION_DAMAGE)[number]): Promise<void> {
  if (damage === 'a marker whose operation is gone') {
    const set = await setPageAccessTransition(crowi, { operationId: newId(), kind: 'pointer', targetDigest: 'a'.repeat(64), pageId });
    if (set.kind !== 'set') throw new Error(`fixture marker not set: ${set.kind}`);
    return;
  }
  const fields = damage === 'a page without a pointer' ? { effectiveAccessPolicyId: null } : { accessGeneration: 'broken' };
  await collectionOf('pages').updateOne({ _id: pageId }, { $set: fields });
}

/** Run `damage` after the next operation took the pointer gate, before it marks anything. */
export function damageOnceUnderGate(damage: () => Promise<unknown>): jest.SpyInstance {
  const acquire = gateModel.acquirePointerOperationGate;
  return jest.spyOn(gateModel, 'acquirePointerOperationGate').mockImplementationOnce(async (...args) => {
    const acquired = await acquire(...args);
    await damage();
    return acquired;
  });
}
