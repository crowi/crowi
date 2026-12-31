import type { Model, Types } from 'mongoose';
import { model, Schema } from 'mongoose';
import type Crowi from 'src/crowi';
import type { CompletePolicySnapshotRef } from 'src/service/page-access/policy-bindings';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';
import {
  type AuthorizationReadBudget,
  applyReadBudget,
  ensureCollectionAndIndexes,
  guarded,
  resolveLimit,
  SnapshotIntegrityError,
  sameStringList,
} from './authorization-model-support';
import { type LowercaseObjectIdHex, objectIdHex, type PrincipalKey } from './page-access-canonical';
import { readSnapshotManifest } from './page-access-snapshot-manifest';

const MODULE = 'page-access-policy';

const POLICY_PAGE_LIMIT = 2048;
const INVENTORY_PAGE_LIMIT = 100;
const INVENTORY_PAGE_MAX = 200;

interface PolicyFields {
  scopeKey: string;
  anchorPageId?: Types.ObjectId;
  headRevision: string | null;
  authorizationEpoch: number;
  headPrincipals: string[];
  createdAt: Date;
}

type PolicyRow = PolicyFields & { _id: Types.ObjectId };

const policySchema = new Schema<PolicyFields>(
  {
    scopeKey: { type: String, required: true },
    anchorPageId: { type: Schema.Types.ObjectId },
    headRevision: { type: String, default: null },
    authorizationEpoch: { type: Number, required: true },
    headPrincipals: { type: [String], default: [] },
    createdAt: { type: Date, default: Date.now },
  },
  { autoIndex: false, autoCreate: false },
);
policySchema.index({ scopeKey: 1 }, { unique: true });
policySchema.index({ headPrincipals: 1 });

let compiled: Model<PolicyFields> | undefined;

function compilePageAccessPolicy(_crowi: Crowi) {
  compiled ??= model('PageAccessPolicy', policySchema) as unknown as Model<PolicyFields>;
  return compiled;
}

/** Where a policy applies: the root, or the subtree of one anchor Page. Callers never see the persisted key pair. */
export type PolicyScopeInput = { kind: 'root' } | { kind: 'page'; anchorPageId: Types.ObjectId };

/** A policy head as captured at one instant; a `null` `headRevision` is kept as-is so the reader can fail closed. */
export type PolicySnapshotHead = Readonly<{
  _id: Types.ObjectId;
  scopeKey: string;
  anchorPageId: Types.ObjectId | null;
  headRevision: LowercaseObjectIdHex | null;
  authorizationEpoch: number;
  headPrincipals: readonly PrincipalKey[];
}>;

/** The canonical persisted pair for a scope: the single place a `scopeKey` is spelled. */
function deriveScope(scope: PolicyScopeInput): { scopeKey: string; anchorPageId: Types.ObjectId | null } {
  return scope.kind === 'root'
    ? { scopeKey: 'root', anchorPageId: null }
    : { scopeKey: `page:${objectIdHex(scope.anchorPageId)}`, anchorPageId: scope.anchorPageId };
}

/** A stored pair that is not the canonical pair of any scope is corruption, never a policy to evaluate. */
function assertScopeConsistent(row: PolicyRow): void {
  const anchor = row.anchorPageId ?? null;
  const expected = anchor ? `page:${objectIdHex(anchor)}` : 'root';
  if (row.scopeKey !== expected) throw new SnapshotIntegrityError('scope-mismatch');
}

function toHead(row: PolicyRow): PolicySnapshotHead {
  assertScopeConsistent(row);
  return Object.freeze({
    _id: row._id,
    scopeKey: row.scopeKey,
    anchorPageId: row.anchorPageId ?? null,
    headRevision: (row.headRevision ?? null) as LowercaseObjectIdHex | null,
    // A missing or non-numeric epoch surfaces as 0, which the evaluator rejects as an invalid epoch.
    authorizationEpoch: typeof row.authorizationEpoch === 'number' ? row.authorizationEpoch : 0,
    headPrincipals: Object.freeze([...(row.headPrincipals ?? [])]) as readonly PrincipalKey[],
  });
}

export async function ensurePageAccessPolicyIndexes(crowi: Crowi): Promise<void> {
  await ensureCollectionAndIndexes(MODULE, compilePageAccessPolicy(crowi), [{ key: { scopeKey: 1 }, unique: true }, { key: { headPrincipals: 1 } }]);
}

export async function readCurrentPolicy(crowi: Crowi, policyId: Types.ObjectId, budget?: AuthorizationReadBudget): Promise<PolicySnapshotHead | null> {
  return guarded(
    MODULE,
    async () => {
      const row = await applyReadBudget(compilePageAccessPolicy(crowi).findById(policyId).read('primary'), budget).lean<PolicyRow | null>().exec();
      return row ? toHead(row) : null;
    },
    budget,
  );
}

/** Several current heads by id, one primary read. A missing id has no entry; the root head (no anchor) is returned like any other. */
export async function readCurrentPolicies(
  crowi: Crowi,
  policyIds: readonly Types.ObjectId[],
  budget?: AuthorizationReadBudget,
): Promise<readonly PolicySnapshotHead[]> {
  if (policyIds.length === 0) return Object.freeze([]);
  return guarded(
    MODULE,
    async () => {
      const rows = await applyReadBudget(
        compilePageAccessPolicy(crowi)
          .find({ _id: { $in: [...policyIds] } })
          .read('primary'),
        budget,
      )
        .lean<PolicyRow[]>()
        .exec();
      return Object.freeze(rows.map(toHead));
    },
    budget,
  );
}

export async function readPolicyByScope(crowi: Crowi, scope: PolicyScopeInput, budget?: AuthorizationReadBudget): Promise<PolicySnapshotHead | null> {
  const { scopeKey } = deriveScope(scope);
  return guarded(
    MODULE,
    async () => {
      const row = await applyReadBudget(compilePageAccessPolicy(crowi).findOne({ scopeKey }).read('primary'), budget).lean<PolicyRow | null>().exec();
      return row ? toHead(row) : null;
    },
    budget,
  );
}

/** The id of this Page's own policy row, whatever it holds: one also stays behind after the Page went back to following its parent. */
export async function findPolicyIdOfPage(crowi: Crowi, pageId: Types.ObjectId): Promise<Types.ObjectId | null> {
  const { scopeKey } = deriveScope({ kind: 'page', anchorPageId: pageId });
  return guarded(MODULE, async () => {
    const row = await compilePageAccessPolicy(crowi).collection.findOne({ scopeKey }, { projection: { _id: 1 }, readPreference: 'primary' });
    return row ? (row._id as Types.ObjectId) : null;
  });
}

/** Whether any page-scope policy row exists, whatever it holds. The root row is created on legacy boots too, so it does not count. */
export async function hasPageScopePolicy(crowi: Crowi): Promise<boolean> {
  return guarded(
    MODULE,
    async () =>
      (await compilePageAccessPolicy(crowi).collection.findOne({ scopeKey: { $ne: 'root' } }, { projection: { _id: 1 }, readPreference: 'primary' })) !== null,
  );
}

/**
 * Policy heads whose principal summary intersects `principalKeys`, from the primary in `_id`
 * order with an exclusive cursor. Heads without a revision are returned too, so the caller
 * can fail closed on them instead of never learning they exist.
 */
export async function readPolicyHeadsByPrincipals(
  crowi: Crowi,
  input: { principalKeys: readonly PrincipalKey[]; after?: Types.ObjectId; limit?: number },
  budget?: AuthorizationReadBudget,
): Promise<{ items: readonly PolicySnapshotHead[]; next: Types.ObjectId | null }> {
  const limit = resolveLimit(MODULE, input.limit, { fallback: POLICY_PAGE_LIMIT, max: POLICY_PAGE_LIMIT });
  if (input.principalKeys.length === 0) return Object.freeze({ items: Object.freeze([]), next: null });
  return guarded(
    MODULE,
    async () => {
      const filter: Record<string, unknown> = { headPrincipals: { $in: [...input.principalKeys] } };
      if (input.after) filter._id = { $gt: input.after };
      const rows = await applyReadBudget(
        compilePageAccessPolicy(crowi)
          .find(filter)
          .sort({ _id: 1 })
          .limit(limit + 1)
          .read('primary'),
        budget,
      )
        .lean<PolicyRow[]>()
        .exec();
      const page = rows.slice(0, limit);
      const next = rows.length > limit ? page[page.length - 1]._id : null;
      return Object.freeze({ items: Object.freeze(page.map(toHead)), next });
    },
    budget,
  );
}

/**
 * Every policy head, from the primary in `_id` order with an exclusive cursor: the recovery listing's walk.
 * A row whose scope pair is not canonical stops the walk with a `scope-mismatch` instead of being skipped,
 * since a listing that silently leaves one out would read as complete.
 */
export async function scanPolicyHeadsForInventory(
  crowi: Crowi,
  input: { after?: Types.ObjectId; limit?: number } = {},
): Promise<{ items: readonly PolicySnapshotHead[]; next: Types.ObjectId | null }> {
  const limit = resolveLimit(MODULE, input.limit, { fallback: INVENTORY_PAGE_LIMIT, max: INVENTORY_PAGE_MAX });
  return guarded(MODULE, async () => {
    const rows = await compilePageAccessPolicy(crowi)
      .find(input.after ? { _id: { $gt: input.after } } : {})
      .sort({ _id: 1 })
      .limit(limit + 1)
      .read('primary')
      .lean<PolicyRow[]>()
      .exec();
    const page = rows.slice(0, limit);
    const next = rows.length > limit ? page[page.length - 1]._id : null;
    return Object.freeze({ items: Object.freeze(page.map(toHead)), next });
  });
}

export type InsertHeadedPolicyResult =
  | { kind: 'inserted'; policy: PolicySnapshotHead }
  | { kind: 'duplicate-scope' | 'duplicate-id'; policy: PolicySnapshotHead | null }
  | { kind: 'invalid-snapshot' };

/** Whether `ref` names a complete manifest that really says what the ref claims, with the predecessor the caller expects. */
async function verifyRef(crowi: Crowi, ref: CompletePolicySnapshotRef, expectedPredecessor: LowercaseObjectIdHex | null): Promise<boolean> {
  if (ref.expectedHeadRevision !== expectedPredecessor) return false;
  const manifest = await readSnapshotManifest(crowi, { policyId: ref.policyId, policyRevision: ref.policyRevision });
  return (
    manifest !== null &&
    manifest.state === 'complete' &&
    manifest.bindingDigest === ref.digest &&
    manifest.bindingCount === ref.bindingCount &&
    manifest.expectedPredecessorRevision === expectedPredecessor &&
    sameStringList(manifest.principalSummary, ref.principalKeys)
  );
}

/**
 * Publish a NEW policy as one fully-headed document (`authorizationEpoch: 1`), from a complete
 * snapshot whose predecessor is `null`. The write is a `$setOnInsert` upsert on the scope's
 * unique key, so exactly one racing caller inserts; every caller — winner and loser alike —
 * reports the policy it re-reads from the primary, never the id it generated locally.
 */
export async function insertHeadedPolicy(
  crowi: Crowi,
  input: { policyId: Types.ObjectId; scope: PolicyScopeInput; snapshotRef: CompletePolicySnapshotRef },
): Promise<InsertHeadedPolicyResult> {
  const { policyId, scope, snapshotRef } = input;
  return guarded(MODULE, async () => {
    if (!snapshotRef.policyId.equals(policyId) || !(await verifyRef(crowi, snapshotRef, null))) return { kind: 'invalid-snapshot' as const };

    const Policy = compilePageAccessPolicy(crowi);
    const pair = deriveScope(scope);
    let inserted = false;
    let collided = false;
    try {
      const result = await Policy.collection.updateOne(
        { scopeKey: pair.scopeKey },
        {
          $setOnInsert: {
            _id: policyId,
            scopeKey: pair.scopeKey,
            ...(pair.anchorPageId ? { anchorPageId: pair.anchorPageId } : {}),
            headRevision: snapshotRef.policyRevision,
            authorizationEpoch: 1,
            headPrincipals: [...snapshotRef.principalKeys],
            createdAt: new Date(),
          },
        },
        { upsert: true },
      );
      inserted = result.upsertedCount === 1;
    } catch (err) {
      // A collision on another unique index is classified by the re-read below.
      if (!isDuplicateKeyError(err)) throw err;
      collided = true;
    }

    const winner = await readPolicyByScope(crowi, scope);
    if (inserted) return winner ? { kind: 'inserted' as const, policy: winner } : { kind: 'duplicate-scope' as const, policy: null };
    if (collided && !winner) return { kind: 'duplicate-id' as const, policy: await readCurrentPolicy(crowi, policyId) };
    return { kind: 'duplicate-scope' as const, policy: winner };
  });
}

/**
 * Move a policy's head to a new complete snapshot in one compare-and-set on the head revision
 * the caller last saw (`null` for a policy with no head). The snapshot must name that same
 * revision as its predecessor, so a snapshot built against a different head can never be
 * published. The epoch advances by exactly one on success; a lost race leaves the snapshot
 * unreachable rather than half-applied.
 */
export async function swapHead(
  crowi: Crowi,
  policyId: Types.ObjectId,
  expectedRevision: LowercaseObjectIdHex | null,
  snapshotRef: CompletePolicySnapshotRef,
): Promise<'ok' | 'stale' | 'missing' | 'invalid-snapshot'> {
  return guarded(MODULE, async () => {
    if (!snapshotRef.policyId.equals(policyId) || !(await verifyRef(crowi, snapshotRef, expectedRevision))) return 'invalid-snapshot' as const;
    const Policy = compilePageAccessPolicy(crowi);
    const result = await Policy.updateOne(
      { _id: policyId, headRevision: expectedRevision },
      { $set: { headRevision: snapshotRef.policyRevision, headPrincipals: [...snapshotRef.principalKeys] }, $inc: { authorizationEpoch: 1 } },
    );
    if (result.matchedCount === 1) return 'ok' as const;
    const exists = await Policy.exists({ _id: policyId }).read('primary');
    return exists ? ('stale' as const) : ('missing' as const);
  });
}

/**
 * The page-scope policies whose anchor Page is one of `anchorPageIds`, from the primary. A policy row alone does not
 * make its Page an anchor — the Page must also point at it — so the caller pairs these with the Pages it read.
 */
export async function readPageScopePoliciesByAnchors(
  crowi: Crowi,
  anchorPageIds: readonly Types.ObjectId[],
  budget?: AuthorizationReadBudget,
): Promise<readonly PolicySnapshotHead[]> {
  if (anchorPageIds.length === 0) return Object.freeze([]);
  return guarded(
    MODULE,
    async () => {
      const rows = await applyReadBudget(
        compilePageAccessPolicy(crowi)
          .find({ scopeKey: { $in: anchorPageIds.map((id) => `page:${objectIdHex(id)}`) } })
          .read('primary'),
        budget,
      )
        .lean<PolicyRow[]>()
        .exec();
      return Object.freeze(rows.map(toHead));
    },
    budget,
  );
}

/** Every page-scope policy, from the primary in `_id` order with an exclusive cursor: the anchor candidates a region scan pairs with its Pages. */
export async function scanPageScopePolicies(
  crowi: Crowi,
  input: { after?: Types.ObjectId; limit?: number } = {},
): Promise<{ items: readonly PolicySnapshotHead[]; next: Types.ObjectId | null }> {
  const limit = resolveLimit(MODULE, input.limit, { fallback: INVENTORY_PAGE_MAX, max: POLICY_PAGE_LIMIT });
  return guarded(MODULE, async () => {
    const filter: Record<string, unknown> = { scopeKey: { $regex: '^page:' } };
    if (input.after) filter._id = { $gt: input.after };
    const rows = await compilePageAccessPolicy(crowi)
      .find(filter)
      .sort({ _id: 1 })
      .limit(limit + 1)
      .read('primary')
      .lean<PolicyRow[]>()
      .exec();
    const page = rows.slice(0, limit);
    const next = rows.length > limit ? page[page.length - 1]._id : null;
    return Object.freeze({ items: Object.freeze(page.map(toHead)), next });
  });
}
