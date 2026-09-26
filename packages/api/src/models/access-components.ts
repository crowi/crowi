import { Schema, type Types } from 'mongoose';

/**
 * Whether a raw Mongo field was present on the stored row, kept separate from
 * its value: an absent field, an explicit `null` and a value are three
 * different on-disk states even though the read decision folds the first two
 * together. Only the protected-write boundary needs the distinction.
 */
export type RawFieldEvidence<T> = { present: false } | { present: true; value: T };

/** Absent and present-null both read as null; a value is returned as it is. */
export const nullOrValue = <T>(evidence: RawFieldEvidence<T | null>): T | null => (evidence.present && evidence.value !== null ? evidence.value : null);

/** The deterministic hash that fences a Page-only transition to the state it was started from. */
export type AccessFence = string;

/**
 * The pre-marker state of a Page, recorded on the marker so the transition's
 * fence stays reproducible after the Page moves on. ObjectIds are canonicalized
 * to lowercase hex when the fence is hashed; the marker stores them natively.
 */
export interface PageTransitionSourceDigestInputs {
  sourceGeneration: number;
  effectiveAccessPolicyId: RawFieldEvidence<Types.ObjectId | null>;
  path: string;
  status: RawFieldEvidence<string | null>;
  creator: RawFieldEvidence<Types.ObjectId | null>;
  grant: RawFieldEvidence<number | null>;
  grantedUsers: RawFieldEvidence<readonly Types.ObjectId[]>;
}

/**
 * The Page-only marker of an in-flight authorization transition. Only a Page
 * carries one — policies and actor snapshots have no transition state; their
 * versions advance by an atomic update of their own document.
 */
export interface PageAccessTransition {
  operationId: Types.ObjectId;
  kind: string;
  fence: AccessFence;
  sourceDigestInputs: PageTransitionSourceDigestInputs;
}

const rawEvidenceSchema = (valueType: unknown) =>
  new Schema(
    {
      present: { type: Boolean, required: true },
      // No default anywhere: an absent value stays absent so `{ present: false }` round-trips.
      value: { type: valueType as never, default: undefined },
    },
    { _id: false },
  );

const sourceDigestInputsSchema = new Schema(
  {
    sourceGeneration: { type: Number, required: true },
    effectiveAccessPolicyId: { type: rawEvidenceSchema(Schema.Types.ObjectId), required: true },
    path: { type: String, required: true },
    status: { type: rawEvidenceSchema(String), required: true },
    creator: { type: rawEvidenceSchema(Schema.Types.ObjectId), required: true },
    grant: { type: rawEvidenceSchema(Number), required: true },
    grantedUsers: { type: rawEvidenceSchema([Schema.Types.ObjectId]), required: true },
  },
  { _id: false },
);

/**
 * Runtime sub-schema of `Page.accessPolicyTransition`. Mongoose needs a Schema
 * value at the field declaration, so this is exported for `page.ts` (and its
 * test) alone; nothing else may build a second write surface on it.
 */
export const pageAccessTransitionSchema = new Schema(
  {
    operationId: { type: Schema.Types.ObjectId, required: true },
    kind: { type: String, required: true },
    fence: { type: String, required: true },
    sourceDigestInputs: { type: sourceDigestInputsSchema, required: true },
  },
  { _id: false },
);
