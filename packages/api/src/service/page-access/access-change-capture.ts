import mongoose, { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import {
  type AuthorizationReadBudget,
  AuthorizationReadBudgetExceededError,
  guarded,
  isObjectId,
  readBudgetMaxTimeMs,
  SnapshotIntegrityError,
} from 'src/models/authorization-model-support';
import { type CanonicalPageAccessBinding, objectIdHex as hex, type PrincipalKey } from 'src/models/page-access-canonical';
import { readCurrentPolicyGrants } from 'src/models/page-access-grant';
import { type PolicySnapshotHead, readPageScopePoliciesByAnchors, readPolicyHeadsByPrincipals } from 'src/models/page-access-policy';
import { STATUS_DELETED } from 'src/models/page-visibility';
import { type RoleSnapshot, readActiveRoles, readEveryoneRole } from 'src/models/role';
import { findActiveUserIdsPrimary } from 'src/models/user';
import { readUserAuthorizationState, readUserAuthorizationStatesByIds, type UserAuthorizationSnapshot } from 'src/models/user-authorization-state';
import { type RegionMember, scanRegion, segmentRegex } from './anchor-resolver';
import { computeActionableManagers } from './policy-bindings';

/**
 * The bounded readers an access-change evaluation captures its evidence with. Every cursor-shaped entry takes
 * `{after, limit, budget}` and answers `{items, next, limitExceeded, incomplete}`:
 *
 * - `limitExceeded`: more than `limit` rows exist (or the row budget ran out); `items` holds the first `limit`.
 * - `incomplete`: the deadline / signal / byte budget stopped the read before it could tell; nothing is guessed.
 *
 * Reads go to the primary one batch at a time; the deadline, the signal and the byte budget are checked before every
 * batch, never inside a query that has already started, and every cursor is closed in a `finally`.
 */

export interface CaptureBudget extends AuthorizationReadBudget {
  batchSize: 100;
  remainingRows: number;
  remainingBytes: number;
}

export type CaptureIncomplete = 'deadline' | 'evidenceBytes';

export interface CapturePage<T, C = Types.ObjectId> {
  items: T[];
  next: C | null;
  limitExceeded: boolean;
  incomplete: CaptureIncomplete | null;
}

export const CAPTURE_BATCH_SIZE = 100;

export function newCaptureBudget(input: {
  deadline: number;
  signal?: AbortSignal;
  maxTimeMS: number;
  remainingBytes: number;
  remainingRows?: number;
}): CaptureBudget {
  return {
    deadline: input.deadline,
    signal: input.signal,
    maxTimeMS: input.maxTimeMS,
    batchSize: CAPTURE_BATCH_SIZE,
    remainingRows: input.remainingRows ?? Number.POSITIVE_INFINITY,
    remainingBytes: input.remainingBytes,
  };
}

export const sizeOf = (value: unknown): number => mongoose.mongo.BSON.calculateObjectSize({ v: value } as never);

const exhausted = (budget: CaptureBudget): CaptureIncomplete | null =>
  budget.signal?.aborted || Date.now() >= budget.deadline ? 'deadline' : budget.remainingBytes <= 0 ? 'evidenceBytes' : null;

const emptyPage = <T, C = Types.ObjectId>(incomplete: CaptureIncomplete | null = null): CapturePage<T, C> => ({
  items: [],
  next: null,
  limitExceeded: false,
  incomplete,
});

/** Run a budgeted read, turning a budget overrun (deadline, abort, driver maxTimeMS) into `deadline`. */
async function budgeted<T>(run: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; incomplete: CaptureIncomplete }> {
  try {
    return { ok: true, value: await run() };
  } catch (err) {
    if (err instanceof AuthorizationReadBudgetExceededError) return { ok: false, incomplete: 'deadline' };
    throw err;
  }
}

/**
 * The shared keyset loop. `fetch` returns up to `size` rows after a cursor in `_id` order; `process` turns the rows
 * that stay within `limit` into items (it may drop rows, as the nested-anchor scan does, but every fetched row counts
 * against `limit`). One row past `limit` is read as a sentinel and never processed.
 */
async function keysetCapture<Row, Item>(input: {
  budget: CaptureBudget;
  limit: number;
  after: Types.ObjectId | null;
  fetch: (after: Types.ObjectId | null, size: number) => Promise<Row[]>;
  idOf: (row: Row) => Types.ObjectId;
  process: (rows: Row[]) => Promise<Item[]> | Item[];
}): Promise<CapturePage<Item>> {
  const { budget, limit } = input;
  const items: Item[] = [];
  let cursor = input.after;
  let seen = 0;
  for (;;) {
    const stop = exhausted(budget);
    if (stop) return { items, next: null, limitExceeded: false, incomplete: stop };
    const size = Math.min(budget.batchSize, limit + 1 - seen);
    const fetched = await budgeted(() => input.fetch(cursor, size));
    if (!fetched.ok) return { items, next: null, limitExceeded: false, incomplete: fetched.incomplete };
    let rows = fetched.value;
    budget.remainingRows -= rows.length;
    budget.remainingBytes -= sizeOf(rows);
    const reachedEnd = rows.length < size;
    let limitExceeded = false;
    if (seen + rows.length > limit) {
      rows = rows.slice(0, limit - seen);
      limitExceeded = true;
    }
    if (budget.remainingRows < 0) {
      limitExceeded = true;
      rows = [];
    }
    if (budget.remainingBytes < 0) return { items, next: null, limitExceeded: false, incomplete: 'evidenceBytes' };
    const processed = await budgeted(async () => input.process(rows));
    if (!processed.ok) return { items, next: null, limitExceeded: false, incomplete: processed.incomplete };
    items.push(...processed.value);
    seen += rows.length;
    if (rows.length > 0) cursor = input.idOf(rows[rows.length - 1]);
    if (limitExceeded) return { items, next: cursor, limitExceeded: true, incomplete: null };
    if (reachedEnd) return { items, next: null, limitExceeded: false, incomplete: null };
  }
}

const afterFilter = (after: Types.ObjectId | null): Record<string, unknown> => (after ? { _id: { $gt: after } } : {});

/** Read Page rows through a native cursor so it is always closed, with the batch's server time capped. */
async function findPages(
  crowi: Crowi,
  budget: CaptureBudget,
  filter: Record<string, unknown>,
  projection: Record<string, 1>,
  size: number,
): Promise<Record<string, unknown>[]> {
  const maxTimeMS = readBudgetMaxTimeMs(budget);
  return guarded(
    'page',
    async () => {
      const cursor = crowi.model('Page').collection.find(filter, { projection, sort: { _id: 1 }, limit: size, maxTimeMS, readPreference: 'primary' });
      try {
        return (await cursor.toArray()) as Record<string, unknown>[];
      } finally {
        await cursor.close();
      }
    },
    budget,
  );
}

const PAGE_PROJECTION = {
  _id: 1,
  path: 1,
  redirectTo: 1,
  status: 1,
  creator: 1,
  accessGeneration: 1,
  effectiveAccessPolicyId: 1,
  accessPolicyTransition: 1,
} as const;

/** A Page as an evaluation sees it: lifecycle, the version counters a plan pins, and whether a transition marker is on it. */
export interface CapturedPage {
  pageId: Types.ObjectId;
  path: string;
  isStub: boolean;
  status: string | null;
  creator: Types.ObjectId | null;
  accessGeneration: number;
  policyId: Types.ObjectId | null;
  transitioning: boolean;
}

function toCapturedPage(row: Record<string, unknown>): CapturedPage {
  return {
    pageId: row._id as Types.ObjectId,
    path: typeof row.path === 'string' ? row.path : '',
    isStub: row.redirectTo !== undefined && row.redirectTo !== null,
    status: typeof row.status === 'string' ? row.status : null,
    creator: isObjectId(row.creator) ? row.creator : null,
    accessGeneration: typeof row.accessGeneration === 'number' ? row.accessGeneration : 0,
    policyId: isObjectId(row.effectiveAccessPolicyId) ? row.effectiveAccessPolicyId : null,
    transitioning: row.accessPolicyTransition !== undefined && row.accessPolicyTransition !== null,
  };
}

/**
 * Primary read of a User row by id, whatever its status. `null` when no such row exists. It never reads a deleted
 * user's identity: only the id and the status leave.
 */
export async function readUserRowPrimary(crowi: Crowi, userId: Types.ObjectId): Promise<{ id: Types.ObjectId; status: number } | null> {
  return guarded('user', async () => {
    const row = await crowi
      .model('User')
      .findOne({ _id: userId })
      .select('_id status')
      .read('primary')
      .lean<{ _id: Types.ObjectId; status: number } | null>()
      .exec();
    return row ? { id: row._id, status: row.status } : null;
  });
}

/**
 * Every Page whose pointer names `policyId` (live, trash, draft or redirect stub), counted by walking an `_id` keyset
 * up to `limit` + 1 rows. No `countDocuments`: the walk stops at the limit instead of counting an unbounded set.
 */
export async function capturePolicyReferences(
  crowi: Crowi,
  input: { policyId: Types.ObjectId | readonly Types.ObjectId[]; after: Types.ObjectId | null; limit: number; budget: CaptureBudget },
): Promise<CapturePage<CapturedPage>> {
  return keysetCapture({
    budget: input.budget,
    limit: input.limit,
    after: input.after,
    fetch: (after, size) =>
      findPages(
        crowi,
        input.budget,
        { effectiveAccessPolicyId: Array.isArray(input.policyId) ? { $in: input.policyId } : input.policyId, ...afterFilter(after) },
        PAGE_PROJECTION,
        size,
      ),
    idOf: (row) => row._id as Types.ObjectId,
    process: (rows) => rows.map(toCapturedPage),
  });
}

export interface NestedAnchor {
  pageId: Types.ObjectId;
  path: string;
}

/**
 * The anchor Pages inside a region other than its own root. The region's Pages are walked 100 at a time and each
 * batch's candidate ids are matched against the page-scope policies (budgeted), so the whole candidate walk counts
 * against `limit`; nothing is read as one unbounded array.
 */
export async function captureNestedAnchors(
  crowi: Crowi,
  input: { rootPath: string; rootPageId: Types.ObjectId | null; after: Types.ObjectId | null; limit: number; budget: CaptureBudget },
): Promise<CapturePage<NestedAnchor>> {
  const { budget } = input;
  const regionFilter = {
    path: { $regex: segmentRegex(input.rootPath) },
    redirectTo: null,
    status: { $ne: STATUS_DELETED },
    effectiveAccessPolicyId: { $type: 'objectId' },
  };
  return keysetCapture({
    budget,
    limit: input.limit,
    after: input.after,
    fetch: (after, size) => findPages(crowi, budget, { ...regionFilter, ...afterFilter(after) }, { _id: 1, path: 1, effectiveAccessPolicyId: 1 }, size),
    idOf: (row) => row._id as Types.ObjectId,
    process: async (rows) => {
      const candidates = rows.filter((row) => !(input.rootPageId && (row._id as Types.ObjectId).equals(input.rootPageId)));
      if (candidates.length === 0) return [];
      const policies = await readPageScopePoliciesByAnchors(
        crowi,
        candidates.map((row) => row._id as Types.ObjectId),
        budget,
      );
      const anchored = new Set(policies.map((head) => `${hex(head.anchorPageId as Types.ObjectId)}:${hex(head._id)}`));
      return candidates
        .filter((row) => anchored.has(`${hex(row._id as Types.ObjectId)}:${hex(row.effectiveAccessPolicyId as Types.ObjectId)}`))
        .map((row) => ({ pageId: row._id as Types.ObjectId, path: row.path as string }));
    },
  });
}

/**
 * The Pages an install or an inherit would re-point: the region under `rootPath` without the subtrees of its nested
 * anchors. The nested anchors are captured first (bounded) and handed to `scanRegion`, so its own unbounded
 * nested-anchor read never runs. The deadline is checked between batches; a batch query is capped by the budget only
 * with `limitRegionQueryTime`. `onBatch` sees each batch before the next is read and may stop the walk.
 */
export async function captureRegion(
  crowi: Crowi,
  input: {
    rootPath: string;
    rootPageId: Types.ObjectId | null;
    after: Types.ObjectId | null;
    limit: number;
    budget: CaptureBudget;
    limitRegionQueryTime?: boolean;
    onBatch?: (members: readonly RegionMember[]) => Promise<'continue' | 'stop'>;
  },
): Promise<CapturePage<RegionMember> & { nestedAnchors: NestedAnchor[] }> {
  const { budget } = input;
  const nested = await drain((after) =>
    captureNestedAnchors(crowi, { rootPath: input.rootPath, rootPageId: input.rootPageId, after, limit: input.limit, budget }),
  );
  if (nested.limitExceeded || nested.incomplete)
    return { ...emptyPage<RegionMember>(nested.incomplete), limitExceeded: nested.limitExceeded, nestedAnchors: nested.items };

  const members: RegionMember[] = [];
  let after = input.after;
  for (;;) {
    const stop = exhausted(budget);
    if (stop) return { items: members, next: null, limitExceeded: false, incomplete: stop, nestedAnchors: nested.items };
    const scanned = await budgeted(() =>
      guarded('page', () =>
        scanRegion(crowi, {
          rootPath: input.rootPath,
          rootPageId: input.rootPageId,
          excludeNestedAnchors: true,
          nestedAnchors: nested.items,
          after,
          limit: budget.batchSize,
          ...(input.limitRegionQueryTime ? { budget } : {}),
        }),
      ),
    );
    if (!scanned.ok) return { items: members, next: null, limitExceeded: false, incomplete: scanned.incomplete, nestedAnchors: nested.items };
    const batch = scanned.value;
    if (input.onBatch && (await input.onBatch(batch.members)) === 'stop')
      return { items: members, next: null, limitExceeded: false, incomplete: null, nestedAnchors: nested.items };
    budget.remainingRows -= batch.members.length;
    budget.remainingBytes -= sizeOf(batch.members.map((member) => ({ id: member._id, path: member.path, policy: member.effectiveAccessPolicyId })));
    members.push(...batch.members);
    if (members.length > input.limit || budget.remainingRows < 0) {
      return { items: members.slice(0, input.limit), next: null, limitExceeded: true, incomplete: null, nestedAnchors: nested.items };
    }
    if (budget.remainingBytes < 0) return { items: members, next: null, limitExceeded: false, incomplete: 'evidenceBytes', nestedAnchors: nested.items };
    if (!batch.next) return { items: members, next: null, limitExceeded: false, incomplete: null, nestedAnchors: nested.items };
    after = batch.next;
  }
}

/** Walk a cursor-shaped capture to its end, stopping at the first limit or incompleteness. */
async function drain<T>(
  page: (after: Types.ObjectId | null) => Promise<CapturePage<T>>,
): Promise<{ items: T[]; limitExceeded: boolean; incomplete: CaptureIncomplete | null }> {
  const items: T[] = [];
  let after: Types.ObjectId | null = null;
  for (;;) {
    const result = await page(after);
    items.push(...result.items);
    if (result.limitExceeded || result.incomplete) return { items, limitExceeded: result.limitExceeded, incomplete: result.incomplete };
    if (!result.next) return { items, limitExceeded: false, incomplete: null };
    after = result.next;
  }
}

/** Pages by id (anchor Pages of affected policies, region members' lifecycle), 100 per read. A missing Page is simply absent. */
export async function captureAnchorPages(crowi: Crowi, input: { ids: readonly Types.ObjectId[]; budget: CaptureBudget }): Promise<CapturePage<CapturedPage>> {
  const items: CapturedPage[] = [];
  for (let i = 0; i < input.ids.length; i += input.budget.batchSize) {
    const stop = exhausted(input.budget);
    if (stop) return emptyPage(stop);
    const ids = input.ids.slice(i, i + input.budget.batchSize);
    const fetched = await budgeted(() => findPages(crowi, input.budget, { _id: { $in: ids } }, PAGE_PROJECTION, ids.length));
    if (!fetched.ok) return { ...emptyPage<CapturedPage>(fetched.incomplete), items };
    input.budget.remainingRows -= fetched.value.length;
    input.budget.remainingBytes -= sizeOf(fetched.value);
    items.push(...fetched.value.map(toCapturedPage));
    if (input.budget.remainingBytes < 0) return { ...emptyPage<CapturedPage>('evidenceBytes'), items };
  }
  return { items, next: null, limitExceeded: false, incomplete: null };
}

export interface CapturedActiveUser {
  userId: Types.ObjectId;
  generation: number;
  roleIds: string[];
  claimPageIds: string[];
}

/** Active users in `_id` order, each with its authorization state read once per batch of 100 (a missing state row reads as generation 0 and empty sets). */
export async function captureActiveUsers(
  crowi: Crowi,
  input: { after: Types.ObjectId | null; limit: number; budget: CaptureBudget },
): Promise<CapturePage<CapturedActiveUser>> {
  const { budget } = input;
  return keysetCapture({
    budget,
    limit: input.limit,
    after: input.after,
    fetch: async (after, size) => {
      const maxTimeMS = readBudgetMaxTimeMs(budget);
      return guarded(
        'user',
        async () => {
          const User = crowi.model('User');
          const cursor = User.collection.find(
            { status: User.STATUS_ACTIVE, ...afterFilter(after) },
            { projection: { _id: 1 }, sort: { _id: 1 }, limit: size, maxTimeMS, readPreference: 'primary' },
          );
          try {
            return (await cursor.toArray()) as { _id: Types.ObjectId }[];
          } finally {
            await cursor.close();
          }
        },
        budget,
      );
    },
    idOf: (row) => row._id,
    process: async (rows) => {
      if (rows.length === 0) return [];
      const states = await readUserAuthorizationStatesByIds(
        crowi,
        rows.map((row) => row._id),
        budget,
      );
      return states.map(userOfState);
    },
  });
}

const userOfState = (state: UserAuthorizationSnapshot): CapturedActiveUser => ({
  userId: state.userId,
  generation: state.generation,
  roleIds: state.roleIds.map(hex).sort(),
  claimPageIds: state.claims.map((claim) => hex(claim.pageId)).sort(),
});

/** One user's authorization state by id, whatever the user's status: a missing row reads as generation 0 and empty sets. */
export async function captureUserState(
  crowi: Crowi,
  input: { userId: Types.ObjectId; budget: CaptureBudget },
): Promise<CapturedActiveUser | CaptureIncomplete> {
  const stop = exhausted(input.budget);
  if (stop) return stop;
  const read = await budgeted(() => readUserAuthorizationState(crowi, input.userId, input.budget));
  return read.ok ? userOfState(read.value) : read.incomplete;
}

export interface CapturedPrincipals {
  activeUserIds: Set<string>;
  activeRoles: RoleSnapshot[];
  everyone: RoleSnapshot | null;
}

/** The user and Role principals a binding set names, read by id (at most 256), independent of how many active users there are. */
export async function captureBoundPrincipals(
  crowi: Crowi,
  input: { userIds: readonly Types.ObjectId[]; roleIds: readonly Types.ObjectId[]; budget: CaptureBudget },
): Promise<{ principals: CapturedPrincipals } | { incomplete: CaptureIncomplete }> {
  const stop = exhausted(input.budget);
  if (stop) return { incomplete: stop };
  const read = await budgeted(async () => {
    const [users, roles, everyone] = await Promise.all([
      input.userIds.length > 0 ? findActiveUserIdsPrimary(crowi, { ids: input.userIds, limit: input.userIds.length }) : Promise.resolve([] as Types.ObjectId[]),
      input.roleIds.length > 0
        ? readActiveRoles(crowi, { ids: input.roleIds, limit: input.roleIds.length }, input.budget)
        : Promise.resolve({ items: [] as RoleSnapshot[] }),
      readEveryoneRole(crowi),
    ]);
    return { users, roles: roles.items, everyone };
  });
  if (!read.ok) return { incomplete: read.incomplete };
  input.budget.remainingBytes -= sizeOf(read.value.roles.map((role) => ({ id: role._id, name: role.normalizedName })));
  return { principals: { activeUserIds: new Set(read.value.users.map(hex)), activeRoles: [...read.value.roles], everyone: read.value.everyone } };
}

/** Policy heads that name any of `principalKeys`, walked to the end; `limitExceeded` when more than `limit` exist. */
export async function capturePolicyHeads(
  crowi: Crowi,
  input: { principalKeys: readonly PrincipalKey[]; after: Types.ObjectId | null; limit: number; budget: CaptureBudget },
): Promise<CapturePage<PolicySnapshotHead>> {
  const { budget } = input;
  return keysetCapture({
    budget,
    limit: input.limit,
    after: input.after,
    fetch: async (after, size) =>
      (await readPolicyHeadsByPrincipals(crowi, { principalKeys: input.principalKeys, after: after ?? undefined, limit: size }, budget)).items.slice(),
    idOf: (head) => head._id,
    process: (heads) => heads,
  });
}

export type CapturedBindings = { kind: 'ok'; bindings: readonly CanonicalPageAccessBinding[] } | { kind: 'unverifiable' };

/** The verified bindings of each head; a head whose snapshot fails verification is `unverifiable`, never an empty set. */
export async function captureVerifiedBindings(
  crowi: Crowi,
  input: { heads: readonly PolicySnapshotHead[]; budget: CaptureBudget },
): Promise<{ bindings: Map<string, CapturedBindings> } | { incomplete: CaptureIncomplete }> {
  const bindings = new Map<string, CapturedBindings>();
  for (const head of input.heads) {
    const key = `${hex(head._id)}:${head.headRevision ?? ''}`;
    if (bindings.has(key)) continue;
    const stop = exhausted(input.budget);
    if (stop) return { incomplete: stop };
    try {
      const read = await budgeted(() => readCurrentPolicyGrants(crowi, head, input.budget));
      if (!read.ok) return { incomplete: read.incomplete };
      input.budget.remainingBytes -= sizeOf(read.value);
      bindings.set(key, { kind: 'ok', bindings: read.value });
    } catch (err) {
      if (!(err instanceof SnapshotIntegrityError)) throw err;
      bindings.set(key, { kind: 'unverifiable' });
    }
  }
  return { bindings };
}

export const verifiedBindingsKey = (head: PolicySnapshotHead): string => `${hex(head._id)}:${head.headRevision ?? ''}`;

export interface WitnessRequest {
  key: string;
  bindings: readonly CanonicalPageAccessBinding[];
  virtualRemoval?: { roleId: Types.ObjectId; userId: Types.ObjectId };
}

/**
 * The actionable managers of each requested bindings set, by the existing finder, called once per distinct
 * (bindings, virtualRemoval) pair. Only an admin's plan asks for this; a non-admin's evaluation never reaches here.
 */
export async function captureManagerWitnesses(
  crowi: Crowi,
  input: { requests: readonly WitnessRequest[]; budget: CaptureBudget },
): Promise<{ witnesses: Map<string, PrincipalKey[]> } | { incomplete: CaptureIncomplete }> {
  const witnesses = new Map<string, PrincipalKey[]>();
  const byShape = new Map<string, PrincipalKey[]>();
  for (const request of input.requests) {
    const shape = `${JSON.stringify(request.bindings)}|${request.virtualRemoval ? `${hex(request.virtualRemoval.roleId)}:${hex(request.virtualRemoval.userId)}` : ''}`;
    let managers = byShape.get(shape);
    if (!managers) {
      const stop = exhausted(input.budget);
      if (stop) return { incomplete: stop };
      managers = await computeActionableManagers(crowi, request.bindings, request.virtualRemoval ? { virtualRemoval: request.virtualRemoval } : {});
      input.budget.remainingBytes -= sizeOf(managers);
      byShape.set(shape, managers);
    }
    witnesses.set(request.key, managers);
  }
  return { witnesses };
}
