import type { Model, Types } from 'mongoose';
import { model, Schema } from 'mongoose';
import type Crowi from 'src/crowi';
import type { CompletePolicySnapshotRef } from 'src/service/page-access/policy-bindings';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';
import {
  AuthorizationModelValidationError,
  type AuthorizationReadBudget,
  applyReadBudget,
  assertRuntimeBrand,
  ensureCollectionAndIndexes,
  guarded,
  isObjectId,
  RUNTIME_BRANDS,
  sameObjectId,
  sameStringList,
} from './authorization-model-support';
import { type CanonicalBindingDigest, type LowercaseObjectIdHex, objectIdHex, type PrincipalKey } from './page-access-canonical';
import { chunked } from './page-list-read-filter';

const MODULE = 'page-access-snapshot-manifest';

interface ManifestFields {
  policyId: Types.ObjectId;
  policyRevision: string;
  ownerOperationId: Types.ObjectId | null;
  expectedHeadRevision: string | null;
  digest: string;
  principalKeys: string[];
  bindingCount: number;
  state: 'writing' | 'complete';
  createdAt: Date;
}

const manifestSchema = new Schema<ManifestFields>(
  {
    policyId: { type: Schema.Types.ObjectId, required: true },
    policyRevision: { type: String, required: true },
    ownerOperationId: { type: Schema.Types.ObjectId, default: null },
    expectedHeadRevision: { type: String, default: null },
    digest: { type: String, required: true },
    principalKeys: { type: [String], default: [] },
    bindingCount: { type: Number, required: true },
    state: { type: String, enum: ['writing', 'complete'], required: true },
    createdAt: { type: Date, default: Date.now },
  },
  { autoIndex: false, autoCreate: false },
);
manifestSchema.index({ policyId: 1, policyRevision: 1 }, { unique: true });

let compiled: Model<ManifestFields> | undefined;

function compilePageAccessSnapshotManifest(_crowi: Crowi) {
  compiled ??= model('PageAccessSnapshotManifest', manifestSchema) as unknown as Model<ManifestFields>;
  return compiled;
}

export type SnapshotManifestConflictReason = 'different-owner' | 'different-digest' | 'different-id' | 'not-writing' | 'null-owner-no-resume';

/** What a manifest claim binds: the grant writer and the completer act only for this exact snapshot identity. */
export interface SnapshotManifestClaimInput {
  policyId: Types.ObjectId;
  policyRevision: LowercaseObjectIdHex;
  ownerOperationId: Types.ObjectId | null;
  expectedHeadRevision: LowercaseObjectIdHex | null;
  digest: CanonicalBindingDigest;
  principalKeys: readonly PrincipalKey[];
  bindingCount: number;
  /** The physical `_id` the manifest must have; the server assigns one when absent. */
  manifestId?: Types.ObjectId;
}

declare const snapshotManifestClaimBrand: unique symbol;
export type SnapshotManifestClaim = Readonly<SnapshotManifestClaimInput & { state: 'writing' | 'complete'; readonly [snapshotManifestClaimBrand]: true }>;

export type SnapshotManifestView = Readonly<{
  manifestId: Types.ObjectId;
  policyId: Types.ObjectId;
  policyRevision: LowercaseObjectIdHex;
  ownerOperationId: Types.ObjectId | null;
  expectedPredecessorRevision: LowercaseObjectIdHex | null;
  bindingDigest: CanonicalBindingDigest;
  principalSummary: readonly PrincipalKey[];
  bindingCount: number;
  state: 'writing' | 'complete';
}>;

export type ClaimSnapshotManifestResult = { kind: 'claimed'; claim: SnapshotManifestClaim } | { kind: 'conflict'; reason: SnapshotManifestConflictReason };

export type CompleteSnapshotManifestResult =
  | { kind: 'completed'; ref: CompletePolicySnapshotRef }
  | { kind: 'already-complete'; ref: CompletePolicySnapshotRef }
  | { kind: 'conflict'; reason: SnapshotManifestConflictReason };

function toView(row: ManifestFields & { _id: Types.ObjectId }): SnapshotManifestView {
  return Object.freeze({
    manifestId: row._id,
    policyId: row.policyId,
    policyRevision: row.policyRevision as LowercaseObjectIdHex,
    ownerOperationId: row.ownerOperationId ?? null,
    expectedPredecessorRevision: (row.expectedHeadRevision ?? null) as LowercaseObjectIdHex | null,
    bindingDigest: row.digest as CanonicalBindingDigest,
    principalSummary: Object.freeze([...(row.principalKeys ?? [])]) as readonly PrincipalKey[],
    bindingCount: row.bindingCount,
    state: row.state,
  });
}

export async function ensurePageAccessSnapshotManifestIndexes(crowi: Crowi): Promise<void> {
  await ensureCollectionAndIndexes(MODULE, compilePageAccessSnapshotManifest(crowi), [{ key: { policyId: 1, policyRevision: 1 }, unique: true }]);
}

/** The persisted manifest of one exact `(policyId, policyRevision)`, read from the primary; `null` when absent. */
export async function readSnapshotManifest(
  crowi: Crowi,
  input: { policyId: Types.ObjectId; policyRevision: LowercaseObjectIdHex },
  budget?: AuthorizationReadBudget,
): Promise<SnapshotManifestView | null> {
  return guarded(
    MODULE,
    async () => {
      const row = await applyReadBudget(
        compilePageAccessSnapshotManifest(crowi).findOne({ policyId: input.policyId, policyRevision: input.policyRevision }).read('primary'),
        budget,
      )
        .lean<(ManifestFields & { _id: Types.ObjectId }) | null>()
        .exec();
      return row ? toView(row) : null;
    },
    budget,
  );
}

/** Exact snapshot pairs per `$or`: every arm is an equality on the unique index. */
const SNAPSHOT_REF_CHUNK = 512;

/** The persisted manifests of many exact `(policyId, policyRevision)` pairs, from the primary; an absent pair has no view. */
export async function readSnapshotManifests(
  crowi: Crowi,
  refs: readonly { policyId: Types.ObjectId; policyRevision: LowercaseObjectIdHex }[],
): Promise<readonly SnapshotManifestView[]> {
  return guarded(MODULE, async () => {
    const views: SnapshotManifestView[] = [];
    for (let i = 0; i < refs.length; i += SNAPSHOT_REF_CHUNK) {
      const rows = await compilePageAccessSnapshotManifest(crowi)
        .find({ $or: refs.slice(i, i + SNAPSHOT_REF_CHUNK).map((ref) => ({ policyId: ref.policyId, policyRevision: ref.policyRevision })) })
        .read('primary')
        .lean<(ManifestFields & { _id: Types.ObjectId })[]>()
        .exec();
      for (const row of rows) views.push(toView(row));
    }
    return views;
  });
}

const IMPORT_ID_CHUNK = 200;

/** Which of `ids` already name a manifest, from the primary. */
export async function readOccupiedImportManifestIds(crowi: Crowi, ids: readonly Types.ObjectId[]): Promise<string[]> {
  if (!Array.isArray(ids) || !ids.every(isObjectId)) throw new AuthorizationModelValidationError(MODULE, 'ids must be ObjectIds');
  const unique = [...new Map(ids.map((id) => [objectIdHex(id), id])).values()];
  return guarded(MODULE, async () => {
    const occupied: string[] = [];
    for (const chunk of chunked(unique, IMPORT_ID_CHUNK)) {
      const rows = await compilePageAccessSnapshotManifest(crowi)
        .find({ _id: { $in: chunk } })
        .select('_id')
        .read('primary')
        .lean<{ _id: Types.ObjectId }[]>()
        .exec();
      for (const row of rows) occupied.push(objectIdHex(row._id));
    }
    return occupied.sort();
  });
}

const mintClaim = (input: SnapshotManifestClaimInput, state: 'writing' | 'complete'): SnapshotManifestClaim =>
  Object.freeze({
    ...input,
    principalKeys: Object.freeze([...input.principalKeys]),
    state,
    [RUNTIME_BRANDS.snapshotManifestClaim]: true,
  }) as unknown as SnapshotManifestClaim;

/** Why an existing manifest does not belong to the caller asking to claim or complete it, or `null` when it does. */
function classifyMismatch(view: SnapshotManifestView, input: SnapshotManifestClaimInput): SnapshotManifestConflictReason | null {
  if (!sameObjectId(view.ownerOperationId, input.ownerOperationId)) return 'different-owner';
  if (
    view.bindingDigest !== input.digest ||
    view.bindingCount !== input.bindingCount ||
    view.expectedPredecessorRevision !== input.expectedHeadRevision ||
    !sameStringList(view.principalSummary, input.principalKeys)
  ) {
    return 'different-digest';
  }
  if (input.manifestId && !view.manifestId.equals(input.manifestId)) return 'different-id';
  return null;
}

/**
 * Claim `(policyId, policyRevision)` for one producer with a `$setOnInsert` so exactly one
 * caller creates the manifest. A later caller gets the claim back only when it presents the
 * same owner operation and the same canonical content; anything else is a conflict and
 * never receives a capability, so it cannot write a single grant row. A manifest without an
 * owner is never resumable — each boot attempt uses a fresh policy id and revision.
 */
export async function claimSnapshotManifest(crowi: Crowi, input: SnapshotManifestClaimInput): Promise<ClaimSnapshotManifestResult> {
  return guarded(MODULE, async () => {
    const Manifest = compilePageAccessSnapshotManifest(crowi);
    const identity = { policyId: input.policyId, policyRevision: input.policyRevision };
    let duplicate = false;
    try {
      const result = await Manifest.collection.updateOne(
        identity,
        {
          $setOnInsert: {
            ...(input.manifestId ? { _id: input.manifestId } : {}),
            ownerOperationId: input.ownerOperationId,
            expectedHeadRevision: input.expectedHeadRevision,
            digest: input.digest,
            principalKeys: [...input.principalKeys],
            bindingCount: input.bindingCount,
            state: 'writing',
            createdAt: new Date(),
          },
        },
        { upsert: true },
      );
      if (result.upsertedCount === 1) return { kind: 'claimed' as const, claim: mintClaim(input, 'writing') };
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
      duplicate = true;
    }

    const existing = await readSnapshotManifest(crowi, identity);
    // A duplicate with no manifest of this identity means another snapshot holds the requested `_id`.
    if (!existing) return { kind: 'conflict' as const, reason: duplicate && input.manifestId ? ('different-id' as const) : ('not-writing' as const) };
    const mismatch = classifyMismatch(existing, input);
    if (mismatch) return { kind: 'conflict' as const, reason: mismatch };
    if (existing.ownerOperationId === null) return { kind: 'conflict' as const, reason: 'null-owner-no-resume' as const };
    return { kind: 'claimed' as const, claim: mintClaim(input, existing.state) };
  });
}

/**
 * Move a manifest `writing` → `complete` in one compare-and-set pinned to the claim's owner,
 * digest and count. A caller that finds it already complete is told so — but only a durable
 * (owned) operation may resume from there; an unowned boot manifest that already completed is
 * a conflict, because nothing but the crashed boot ever knew its ids.
 */
export async function completeSnapshotManifest(crowi: Crowi, input: { claim: SnapshotManifestClaim }): Promise<CompleteSnapshotManifestResult> {
  assertRuntimeBrand(MODULE, input?.claim, RUNTIME_BRANDS.snapshotManifestClaim, 'manifest claim');
  const claim = input.claim;
  return guarded(MODULE, async () => {
    const Manifest = compilePageAccessSnapshotManifest(crowi);
    const ref = (): CompletePolicySnapshotRef => ({
      policyId: claim.policyId,
      policyRevision: claim.policyRevision,
      expectedHeadRevision: claim.expectedHeadRevision,
      digest: claim.digest,
      principalKeys: claim.principalKeys,
      bindingCount: claim.bindingCount,
    });

    const result = await Manifest.updateOne(
      {
        policyId: claim.policyId,
        policyRevision: claim.policyRevision,
        state: 'writing',
        ownerOperationId: claim.ownerOperationId,
        digest: claim.digest,
        bindingCount: claim.bindingCount,
      },
      { $set: { state: 'complete' } },
    );
    if (result.matchedCount === 1) return { kind: 'completed' as const, ref: ref() };

    const view = await readSnapshotManifest(crowi, { policyId: claim.policyId, policyRevision: claim.policyRevision });
    if (!view || view.state !== 'complete') return { kind: 'conflict' as const, reason: 'not-writing' as const };
    const mismatch = classifyMismatch(view, claim);
    if (mismatch) return { kind: 'conflict' as const, reason: mismatch };
    if (view.ownerOperationId === null) return { kind: 'conflict' as const, reason: 'null-owner-no-resume' as const };
    return { kind: 'already-complete' as const, ref: ref() };
  });
}

const MANIFEST_SCAN_MAX = 100;

/**
 * Every manifest, from the primary in `_id` order with an exclusive cursor, as its read-only view: the reconciliation's
 * walk for snapshots no head names (left by an interrupted producer) and for incomplete ones. Never a write.
 */
export async function scanSnapshotManifests(
  crowi: Crowi,
  input: { after?: Types.ObjectId | null; limit?: number } = {},
): Promise<{ items: readonly (SnapshotManifestView & { id: Types.ObjectId })[]; next: Types.ObjectId | null }> {
  const limit = Math.min(Math.max(input.limit ?? MANIFEST_SCAN_MAX, 1), MANIFEST_SCAN_MAX);
  return guarded(MODULE, async () => {
    const filter: Record<string, unknown> = input.after ? { _id: { $gt: input.after } } : {};
    const rows = await compilePageAccessSnapshotManifest(crowi)
      .find(filter)
      .sort({ _id: 1 })
      .limit(limit + 1)
      .read('primary')
      .lean<(ManifestFields & { _id: Types.ObjectId })[]>()
      .exec();
    const page = rows.slice(0, limit);
    const next = rows.length > limit ? page[page.length - 1]._id : null;
    return Object.freeze({ items: Object.freeze(page.map((row) => Object.freeze({ ...toView(row), id: row._id }))), next });
  });
}
