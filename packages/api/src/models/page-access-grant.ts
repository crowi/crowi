import type { Model, Types } from 'mongoose';
import { model, Schema } from 'mongoose';
import type Crowi from 'src/crowi';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';
import {
  AuthorizationModelValidationError,
  type AuthorizationReadBudget,
  applyReadBudget,
  assertRuntimeBrand,
  ensureCollectionAndIndexes,
  guarded,
  RUNTIME_BRANDS,
  SnapshotIntegrityError,
  sameObjectId,
  sameStringList,
} from './authorization-model-support';
import {
  type CanonicalPageAccessBinding,
  canonicalizeBindings,
  FOLLOWS_DEFAULT_KEY,
  isLowercaseObjectIdHex,
  type LowercaseObjectIdHex,
  objectIdHex,
  principalKeyOf,
  type ValidatedPageAccessBindings,
} from './page-access-canonical';
import type { PolicySnapshotHead } from './page-access-policy';
import { readSnapshotManifest, readSnapshotManifests, type SnapshotManifestClaim, type SnapshotManifestView } from './page-access-snapshot-manifest';
import { isPagePermissionLevel } from './page-permission-level';

export { SnapshotIntegrityError };

const MODULE = 'page-access-grant';

interface GrantFields {
  policyId: Types.ObjectId;
  policyRevision: string;
  principalType: 'role' | 'user' | 'linkClaimant';
  principalId: string;
  level: string;
}

const grantSchema = new Schema<GrantFields>(
  {
    policyId: { type: Schema.Types.ObjectId, required: true },
    policyRevision: { type: String, required: true },
    principalType: { type: String, enum: ['role', 'user', 'linkClaimant'], required: true },
    principalId: { type: String, required: true },
    level: { type: String, enum: ['none', 'read', 'comment', 'edit', 'manage'], required: true },
  },
  { autoIndex: false, autoCreate: false },
);
grantSchema.index({ policyId: 1, policyRevision: 1, principalType: 1, principalId: 1 }, { unique: true });

let compiled: Model<GrantFields> | undefined;

function compilePageAccessGrant(_crowi: Crowi) {
  compiled ??= model('PageAccessGrant', grantSchema) as unknown as Model<GrantFields>;
  return compiled;
}

export async function ensurePageAccessGrantIndexes(crowi: Crowi): Promise<void> {
  await ensureCollectionAndIndexes(MODULE, compilePageAccessGrant(crowi), [
    { key: { policyId: 1, policyRevision: 1, principalType: 1, principalId: 1 }, unique: true },
  ]);
}

/** A stored row as a canonical binding, or `null` when its shape breaks the binding rules. */
/** A stored binding read back, or `null` when it is malformed: Roles and the link holder never at `none`, the link holder spelled `*`. */
export function toStoredBinding(row: { principalType?: unknown; principalId?: unknown; level?: unknown }): CanonicalPageAccessBinding | null {
  const { principalType, principalId, level } = row;
  if (!isPagePermissionLevel(level)) return null;
  if (principalType === 'linkClaimant') {
    return principalId === '*' && level !== 'none' ? { principalType: 'linkClaimant', principalId: '*', level } : null;
  }
  if (principalType === 'role') {
    return isLowercaseObjectIdHex(principalId) && level !== 'none' ? { principalType: 'role', principalId, level } : null;
  }
  if (principalType === 'user') {
    return isLowercaseObjectIdHex(principalId) ? { principalType: 'user', principalId, level } : null;
  }
  return null;
}

async function readGrantRows(
  crowi: Crowi,
  policyId: Types.ObjectId,
  policyRevision: string,
  bounded?: { budget: AuthorizationReadBudget; maxRows: number },
): Promise<CanonicalPageAccessBinding[]> {
  const query = compilePageAccessGrant(crowi).find({ policyId, policyRevision }).sort({ principalType: 1, principalId: 1 }).read('primary');
  const rows = await (bounded ? applyReadBudget(query.limit(bounded.maxRows), bounded.budget) : query).lean<GrantFields[]>().exec();
  return toVerifiedBindings(rows);
}

/** Stored rows of one snapshot, in canonical order, as bindings: a malformed row or a repeated principal breaks the snapshot. */
function toVerifiedBindings(rows: readonly GrantFields[]): CanonicalPageAccessBinding[] {
  const bindings: CanonicalPageAccessBinding[] = [];
  for (const row of rows) {
    const binding = toStoredBinding(row);
    if (!binding) throw new SnapshotIntegrityError('malformed-row');
    bindings.push(binding);
  }
  // The unique index forbids duplicates; a repeated principal means the index is missing or bypassed.
  for (let i = 1; i < bindings.length; i++) {
    if (principalKeyOf(bindings[i]) === principalKeyOf(bindings[i - 1])) throw new SnapshotIntegrityError('malformed-row');
  }
  return bindings;
}

/**
 * Insert the snapshot's grant rows for a claimed `(policyId, policyRevision)`. Only the
 * matching manifest claim may write, and only while the manifest is still `writing` with the
 * claimed owner and digest, so a competing producer can never add a row to another's snapshot
 * and a complete snapshot is immutable. Each row is an idempotent `$setOnInsert`, which is
 * what makes a crashed producer's replay converge on the same rows.
 */
export async function upsertSnapshotGrants(
  crowi: Crowi,
  input: { claim: SnapshotManifestClaim; bindings: ValidatedPageAccessBindings },
): Promise<{ written: number }> {
  assertRuntimeBrand(MODULE, input?.claim, RUNTIME_BRANDS.snapshotManifestClaim, 'manifest claim');
  const { claim, bindings } = input;
  const canonical = canonicalizeBindings(bindings);
  if (canonical.digest !== claim.digest || bindings.length !== claim.bindingCount) {
    throw new AuthorizationModelValidationError(MODULE, 'bindings do not match the claimed snapshot');
  }

  return guarded(MODULE, async () => {
    const manifest = await readSnapshotManifest(crowi, { policyId: claim.policyId, policyRevision: claim.policyRevision });
    if (!manifest || manifest.bindingDigest !== claim.digest || !sameObjectId(manifest.ownerOperationId, claim.ownerOperationId)) {
      throw new AuthorizationModelValidationError(MODULE, 'claim no longer matches its manifest');
    }
    if (manifest.state !== 'writing') return { written: 0 };

    const Grant = compilePageAccessGrant(crowi);
    try {
      const result = await Grant.bulkWrite(
        canonical.sorted.map((binding) => ({
          updateOne: {
            filter: { policyId: claim.policyId, policyRevision: claim.policyRevision, principalType: binding.principalType, principalId: binding.principalId },
            update: { $setOnInsert: { level: binding.level } },
            upsert: true,
          },
        })),
        { ordered: false },
      );
      return { written: result.upsertedCount };
    } catch (err) {
      // A concurrent resumer with the same claim inserting the same row first is a
      // benign collision; the read-back verifies the final content either way.
      const writeErrors = (err as { writeErrors?: { err?: unknown }[] }).writeErrors;
      const onlyDuplicates =
        isDuplicateKeyError(err) || (Array.isArray(writeErrors) && writeErrors.length > 0 && writeErrors.every((e) => isDuplicateKeyError(e.err)));
      if (!onlyDuplicates) throw err;
      return { written: 0 };
    }
  });
}

/** Every grant row of one snapshot in canonical order, from the primary, each verified to be a well-formed binding. */
export async function readSnapshotGrants(
  crowi: Crowi,
  input: { policyId: Types.ObjectId; policyRevision: LowercaseObjectIdHex },
): Promise<readonly CanonicalPageAccessBinding[]> {
  return guarded(MODULE, async () => Object.freeze((await readGrantRows(crowi, input.policyId, input.policyRevision)).map((b) => Object.freeze(b))));
}

type SnapshotRef = { policyId: Types.ObjectId; policyRevision: LowercaseObjectIdHex };

/** The rows of one snapshot verified against its manifest; `headPrincipals`, when given, must equal the manifest's summary. */
async function readVerifiedRows(
  crowi: Crowi,
  ref: SnapshotRef,
  headPrincipals: readonly string[] | null,
  budget?: AuthorizationReadBudget,
): Promise<readonly CanonicalPageAccessBinding[]> {
  const manifest = verifyManifest(await readSnapshotManifest(crowi, { policyId: ref.policyId, policyRevision: ref.policyRevision }, budget), headPrincipals);
  // One row past the manifest's count is enough to prove a mismatch without reading an unbounded set.
  const rows = await readGrantRows(crowi, ref.policyId, ref.policyRevision, budget ? { budget, maxRows: manifest.bindingCount + 1 } : undefined);
  return verifyBindings(manifest, rows);
}

/** The manifest half of a snapshot's verification: it exists, it is complete and, against a head, it summarizes the head's principals. */
function verifyManifest(manifest: SnapshotManifestView | null, headPrincipals: readonly string[] | null): SnapshotManifestView {
  if (!manifest) throw new SnapshotIntegrityError('manifest-missing');
  if (manifest.state !== 'complete') throw new SnapshotIntegrityError('manifest-incomplete');
  if (headPrincipals !== null && !sameStringList(manifest.principalSummary, headPrincipals)) throw new SnapshotIntegrityError('principal-mismatch');
  // The default is composed for exactly one user, so a marked snapshot naming none or several has no owner to compose for.
  if (manifest.principalSummary.includes(FOLLOWS_DEFAULT_KEY) && manifest.principalSummary.filter((key) => key.startsWith('user:')).length !== 1) {
    throw new SnapshotIntegrityError('principal-mismatch');
  }
  return manifest;
}

/** The rows half: they match the manifest's count and canonical digest. */
function verifyBindings(manifest: SnapshotManifestView, bindings: CanonicalPageAccessBinding[]): readonly CanonicalPageAccessBinding[] {
  if (bindings.length !== manifest.bindingCount) throw new SnapshotIntegrityError('count-mismatch');
  if (canonicalizeBindings(bindings).digest !== manifest.bindingDigest) throw new SnapshotIntegrityError('digest-mismatch');
  return Object.freeze(bindings.map((b) => Object.freeze(b)));
}

/**
 * The bindings of one exact snapshot, by revision rather than from the live head, verified against its manifest:
 * it must exist and be complete, and the rows must match its count and canonical digest. Any failure throws a
 * `SnapshotIntegrityError`. Snapshots are immutable, so the same revision always reads the same.
 */
export async function readVerifiedSnapshotGrants(
  crowi: Crowi,
  ref: SnapshotRef,
  budget?: AuthorizationReadBudget,
): Promise<readonly CanonicalPageAccessBinding[]> {
  return guarded(MODULE, () => readVerifiedRows(crowi, ref, null, budget), budget);
}

/**
 * The bindings of a captured policy head, verified as `readVerifiedSnapshotGrants` verifies a snapshot, and also
 * against the head: it must carry a revision, and the manifest's principal summary must equal the head's. Any failure
 * throws a `SnapshotIntegrityError` instead of yielding an empty or partial set.
 */
export async function readCurrentPolicyGrants(
  crowi: Crowi,
  head: PolicySnapshotHead,
  budget?: AuthorizationReadBudget,
): Promise<readonly CanonicalPageAccessBinding[]> {
  return guarded(
    MODULE,
    async () => {
      if (head.headRevision == null) throw new SnapshotIntegrityError('null-head');
      return readVerifiedRows(crowi, { policyId: head._id, policyRevision: head.headRevision }, head.headPrincipals, budget);
    },
    budget,
  );
}

export type CurrentPolicyGrantsOutcome = { kind: 'ok'; bindings: readonly CanonicalPageAccessBinding[] } | { kind: 'invalid'; error: SnapshotIntegrityError };

/** Exact snapshot pairs per `$or`: every arm is a prefix equality on the unique index. */
const SNAPSHOT_REF_CHUNK = 512;

const snapshotKey = (policyId: Types.ObjectId, policyRevision: string): string => `${objectIdHex(policyId)}:${policyRevision}`;

/**
 * `readCurrentPolicyGrants` for many captured heads in one manifest read and one grant read (per chunk of heads),
 * with the same verification in the same order, so each head gets the bindings or the integrity error its own read
 * would have produced. One head's failure never affects another's outcome; a driver failure fails the whole call.
 * The outcomes are in the order of `heads`.
 */
export async function readCurrentPolicyGrantsForHeads(crowi: Crowi, heads: readonly PolicySnapshotHead[]): Promise<readonly CurrentPolicyGrantsOutcome[]> {
  // One ref per snapshot: a snapshot repeated across two chunks would otherwise collect its rows twice.
  const uniqueRefs = new Map<string, { policyId: Types.ObjectId; policyRevision: LowercaseObjectIdHex }>();
  for (const head of heads)
    if (head.headRevision != null) uniqueRefs.set(snapshotKey(head._id, head.headRevision), { policyId: head._id, policyRevision: head.headRevision });
  const refs = [...uniqueRefs.values()];
  if (refs.length === 0) return heads.map(() => ({ kind: 'invalid', error: new SnapshotIntegrityError('null-head') }));

  const manifests = new Map<string, SnapshotManifestView>();
  for (const view of await readSnapshotManifests(crowi, refs)) manifests.set(snapshotKey(view.policyId, view.policyRevision), view);
  const rowsBySnapshot = await guarded(MODULE, async () => {
    const grouped = new Map<string, GrantFields[]>();
    for (let i = 0; i < refs.length; i += SNAPSHOT_REF_CHUNK) {
      const rows = await compilePageAccessGrant(crowi)
        .find({ $or: refs.slice(i, i + SNAPSHOT_REF_CHUNK).map((ref) => ({ policyId: ref.policyId, policyRevision: ref.policyRevision })) })
        .sort({ policyId: 1, policyRevision: 1, principalType: 1, principalId: 1 })
        .read('primary')
        .lean<GrantFields[]>()
        .exec();
      for (const row of rows) {
        const key = snapshotKey(row.policyId, row.policyRevision);
        const group = grouped.get(key);
        if (group) group.push(row);
        else grouped.set(key, [row]);
      }
    }
    return grouped;
  });

  return heads.map((head): CurrentPolicyGrantsOutcome => {
    try {
      if (head.headRevision == null) throw new SnapshotIntegrityError('null-head');
      const key = snapshotKey(head._id, head.headRevision);
      const manifest = verifyManifest(manifests.get(key) ?? null, head.headPrincipals);
      return { kind: 'ok', bindings: verifyBindings(manifest, toVerifiedBindings(rowsBySnapshot.get(key) ?? [])) };
    } catch (err) {
      if (err instanceof SnapshotIntegrityError) return { kind: 'invalid', error: err };
      throw err;
    }
  });
}

/**
 * How many grant rows the captured head's revision has, from the primary; a head without a revision has
 * none. A count only, for the recovery listing: it verifies nothing about the manifest.
 */
export async function countGrantsForHead(crowi: Crowi, head: PolicySnapshotHead): Promise<number> {
  if (head.headRevision == null) return 0;
  const revision = head.headRevision;
  return guarded(MODULE, async () => compilePageAccessGrant(crowi).countDocuments({ policyId: head._id, policyRevision: revision }).read('primary').exec());
}
