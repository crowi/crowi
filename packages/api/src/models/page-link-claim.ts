import type { Model, Types } from 'mongoose';
import { model, Schema } from 'mongoose';
import type Crowi from 'src/crowi';
import {
  assertRuntimeBrand,
  ensureCollectionAndIndexes,
  guarded,
  type RelationWriteResult,
  reconcileRelationRows,
  resolveLimit,
  RUNTIME_BRANDS,
  writeRelationRow,
} from './authorization-model-support';
import type { AcceptedActorCas, AuthoritativeActorSnapshot } from './user-authorization-state';

const MODULE = 'page-link-claim';

const CLAIM_PAGE_LIMIT = 512;

interface ClaimFields {
  pageId: Types.ObjectId;
  userId: Types.ObjectId;
  present: boolean;
  actorGeneration: number;
  createdAt: Date;
}

// Deliberately no secret material and no permission level: a claim only says "this user holds the
// invite link of exactly this Page"; what it is worth comes from the policy's `linkClaimant` binding.
const claimSchema = new Schema<ClaimFields>(
  {
    pageId: { type: Schema.Types.ObjectId, required: true },
    userId: { type: Schema.Types.ObjectId, required: true },
    present: { type: Boolean, required: true },
    actorGeneration: { type: Number, required: true },
    createdAt: { type: Date, default: Date.now },
  },
  { autoIndex: false, autoCreate: false },
);
claimSchema.index({ pageId: 1, userId: 1 }, { unique: true });
claimSchema.index({ userId: 1, pageId: 1 });

let compiled: Model<ClaimFields> | undefined;

function compilePageLinkClaim(_crowi: Crowi) {
  compiled ??= model('PageLinkClaim', claimSchema) as unknown as Model<ClaimFields>;
  return compiled;
}

export async function ensurePageLinkClaimIndexes(crowi: Crowi): Promise<void> {
  await ensureCollectionAndIndexes(MODULE, compilePageLinkClaim(crowi), [
    { key: { pageId: 1, userId: 1 }, unique: true },
    { key: { userId: 1, pageId: 1 }, unique: false },
  ]);
}

async function writeClaim(crowi: Crowi, input: { pageId: Types.ObjectId; accepted: AcceptedActorCas }, present: boolean): Promise<RelationWriteResult> {
  assertRuntimeBrand(MODULE, input?.accepted, RUNTIME_BRANDS.acceptedActorCas, 'accepted actor capability');
  const { pageId, accepted } = input;
  const inTarget = accepted.kind === 'claims' && accepted.target.some((claim) => claim.pageId.equals(pageId));
  if (accepted.kind !== 'claims' || inTarget !== present) return { kind: 'rejected', reason: 'capability-mismatch' };

  return guarded(MODULE, async () => {
    const collection = compilePageLinkClaim(crowi).collection;
    const kind = await writeRelationRow(collection, { first: ['pageId', pageId], userId: accepted.userId }, { present, generation: accepted.generation });
    return { kind };
  });
}

/** Materialize `present: true` for a claim the actor CAS accepted into the claim set. */
export async function addPageLinkClaim(crowi: Crowi, input: { pageId: Types.ObjectId; accepted: AcceptedActorCas }): Promise<RelationWriteResult> {
  return writeClaim(crowi, input, true);
}

/** Materialize the `present: false` tombstone for a claim the actor CAS accepted out of the claim set. */
export async function removePageLinkClaim(crowi: Crowi, input: { pageId: Types.ObjectId; accepted: AcceptedActorCas }): Promise<RelationWriteResult> {
  return writeClaim(crowi, input, false);
}

/**
 * Bring every claim row of one actor to the authoritative snapshot, over rows strictly older than the
 * snapshot's generation only. Enumerates through the user-first index.
 */
export async function reconcilePageLinkClaimsForUser(crowi: Crowi, snapshot: AuthoritativeActorSnapshot): Promise<{ upserted: number; tombstoned: number }> {
  assertRuntimeBrand(MODULE, snapshot, RUNTIME_BRANDS.authoritativeActorSnapshot, 'authoritative actor snapshot');
  return guarded(MODULE, async () => {
    const Claim = compilePageLinkClaim(crowi);
    return reconcileRelationRows(Claim.collection, {
      firstField: 'pageId',
      userId: snapshot.userId,
      generation: snapshot.generation,
      wanted: snapshot.claims.map((claim) => claim.pageId),
      listPresent: async () =>
        (await Claim.find({ userId: snapshot.userId, present: true }).read('primary').lean<ClaimFields[]>().exec()).map((row) => row.pageId),
    });
  });
}

/**
 * Present claims, from either side. Page-keyed: the claimants of one Page, `userId`-ascending with an
 * exclusive cursor, default read preference. User-keyed: every claimed Page of one user, `pageId`-ascending
 * from the primary — an admin/recovery inventory view that the evaluator never calls.
 */
export async function readPageLinkClaims(
  crowi: Crowi,
  input: { pageId: Types.ObjectId; after?: Types.ObjectId; limit?: number },
): Promise<{ items: readonly Readonly<{ userId: Types.ObjectId }>[]; next: Types.ObjectId | null }>;
export async function readPageLinkClaims(crowi: Crowi, input: { userId: Types.ObjectId }): Promise<readonly Readonly<{ pageId: Types.ObjectId }>[]>;
export async function readPageLinkClaims(
  crowi: Crowi,
  input: { pageId: Types.ObjectId; after?: Types.ObjectId; limit?: number } | { userId: Types.ObjectId },
): Promise<{ items: readonly Readonly<{ userId: Types.ObjectId }>[]; next: Types.ObjectId | null } | readonly Readonly<{ pageId: Types.ObjectId }>[]> {
  if ('userId' in input) {
    const { userId } = input;
    return guarded(MODULE, async () => {
      const rows = await compilePageLinkClaim(crowi)
        .find({ userId, present: true })
        .select('pageId')
        .sort({ pageId: 1 })
        .read('primary')
        .lean<{ pageId: Types.ObjectId }[]>()
        .exec();
      return Object.freeze(rows.map((row) => Object.freeze({ pageId: row.pageId })));
    });
  }

  const limit = resolveLimit(MODULE, input.limit, { fallback: CLAIM_PAGE_LIMIT, max: CLAIM_PAGE_LIMIT });
  return guarded(MODULE, async () => {
    const filter: Record<string, unknown> = { pageId: input.pageId, present: true };
    if (input.after) filter.userId = { $gt: input.after };
    const rows = await compilePageLinkClaim(crowi)
      .find(filter)
      .select('userId')
      .sort({ userId: 1 })
      .limit(limit + 1)
      .lean<{ userId: Types.ObjectId }[]>()
      .exec();
    const page = rows.slice(0, limit);
    const next = rows.length > limit ? page[page.length - 1].userId : null;
    return Object.freeze({ items: Object.freeze(page.map((row) => Object.freeze({ userId: row.userId }))), next });
  });
}
