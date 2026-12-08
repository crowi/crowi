/**
 * The facade's public types: what a database boundary may hand in, and what nothing outside the service can build.
 */
import type { Types } from 'mongoose';
import type { PageAccessTransition } from 'src/models/access-components';
import type { RawPageRow } from 'src/models/page';
// @ts-expect-error the internal scope delegate is not exported
import { decideScopeByModel } from './page-authorization-evaluator';
import {
  type AccessContext,
  type AccessScope,
  type AccessVector,
  type AuthorizationPageSnapshot,
  type AuthorizationUserRef,
  type CollabAuthorizationProbeResult,
  type ModelAccessVector,
  serializeAccessVectorV1,
} from './page-authorization';
import type { ModelAccessHandle, PageVersionEvidence, ResolveModelAccessContextResult } from './page-authorization-evaluator';

declare const id: Types.ObjectId;
declare const other: Types.ObjectId;
declare const marker: PageAccessTransition;
declare const rawRow: RawPageRow;

// Case: accepts missing undefined null populated and unpopulated database boundary evidence without casts
// Case: allows a type only PageAccessTransition import shared by the page document snapshot and evidence types
// The database boundary: absent, undefined, null, populated and bare refs are all expressible without a cast.
export const absent: AuthorizationPageSnapshot = { _id: id };
export const explicitUndefined: AuthorizationPageSnapshot = {
  _id: id,
  status: undefined,
  creator: undefined,
  grant: undefined,
  grantedUsers: undefined,
  redirectTo: undefined,
};
export const nulls: AuthorizationPageSnapshot = {
  _id: id,
  status: null,
  creator: null,
  grant: null,
  grantedUsers: null,
  redirectTo: null,
  revision: null,
  currentRevision: null,
  accessPolicyTransition: null,
};
export const populated: AuthorizationPageSnapshot = { _id: id, creator: { _id: other }, grantedUsers: [{ _id: other }, id] };
export const withMarker: AuthorizationPageSnapshot = { _id: id, accessPolicyTransition: marker, effectiveAccessPolicyId: id, accessGeneration: 3 };
export const ref: AuthorizationUserRef = { _id: id };
// A native projection with properties simply absent has the same shape.
export const fromProjection: Pick<AuthorizationPageSnapshot, '_id' | 'grant'> = { _id: id };

// `PageAccessTransition` is a shared type-only import: the snapshot and the evidence use the same one.
export type SharedTransition = AuthorizationPageSnapshot['accessPolicyTransition'] extends PageAccessTransition | null | undefined ? true : never;
export type EvidenceTransition = PageVersionEvidence['accessPolicyTransition'] extends PageAccessTransition | null ? true : never;

// Case: prevents external construction brand access and mutation of an access context
// The opaque access context is built by the service alone.
declare const context: AccessContext;
// @ts-expect-error a literal cannot be an access context
export const forged: AccessContext = { actorId: id, actorGeneration: 0, authorityMode: 'legacy', authorityVersion: 0, scope: { kind: 'query' } };
// @ts-expect-error public fields are readonly
context.actorGeneration = 1;
if (context.scope.kind === 'page') {
  // @ts-expect-error the scope's page list cannot be mutated
  context.scope.pageIds.push(id);
  // @ts-expect-error nor replaced
  context.scope.pageIds = [];
}
// @ts-expect-error the scope object is readonly
context.scope = { kind: 'query' };
// @ts-expect-error there is no actor-batch scope
export const actorBatch: AccessScope = { kind: 'actors', actorIds: [id] };

// Case: rejects opaque model handles decideScopeByModel imports and nonexhaustive delegate results
// The model handle is opaque and no exhaustive-ignoring delegate is exported.
// @ts-expect-error a literal is not a handle
export const handle: ModelAccessHandle = {};
export const unused = decideScopeByModel;
export function exhaustive(result: ResolveModelAccessContextResult): string {
  switch (result.kind) {
    case 'ok':
      return 'ok';
    case 'denied':
      return result.reason;
    case 'unstable':
      return String(result.attempts);
    default: {
      const never: never = result;
      return never;
    }
  }
}

// Case: allows only the exported raw evidence loader to construct branded PageVersionEvidence
// Evidence can only come from the sanctioned loader: not from a literal, a hydrated row or a raw row.
// @ts-expect-error a literal has neither the fields nor the brand
export const evidenceLiteral: PageVersionEvidence = { pageId: id };
// @ts-expect-error a raw row is not evidence
export const fromRaw: PageVersionEvidence = rawRow;
declare const evidence: PageVersionEvidence;
// The brand is a symbol-keyed property: no string key names it, so it cannot be spelled out to build one.
export type NoStringBrand = 'pageVersionEvidenceBrand' extends keyof PageVersionEvidence ? never : true;
export const rawPresence = evidence.raw.currentRevision.present;

// Case: rejects nullable model policy ids fabricated epochs and unversioned probe serialization
// A model vector always has a policy and a positive epoch; nothing nullable or fabricated is accepted.
export const goodVector: ModelAccessVector = {
  authorityMode: 'model',
  pageId: id,
  pageAccessGeneration: 1,
  effectivePolicyId: id,
  policyAuthorizationEpoch: 1,
  actorId: other,
  actorAuthorizationGeneration: 1,
  authorityVersion: 1,
  pageLifecycleDigest: 'a'.repeat(64),
};
// @ts-expect-error the policy id of a model vector is never null
export const nullPolicy: ModelAccessVector = { ...goodVector, effectivePolicyId: null };
// @ts-expect-error a fabricated or absent epoch is not representable
export const noEpoch: ModelAccessVector = { ...goodVector, policyAuthorizationEpoch: null };
// @ts-expect-error every field is required
export const incomplete: ModelAccessVector = { authorityMode: 'model', pageId: id };

// Case: prevents an unversioned probe result from reaching the vector serializer
// An unversioned probe result carries no vector, so it cannot reach the serializer.
export function serializeProbe(result: CollabAuthorizationProbeResult): unknown {
  if (result.kind === 'versioned') return serializeAccessVectorV1(result.vector);
  // @ts-expect-error an unversioned denial has no vector
  serializeAccessVectorV1(result.vector);
  // @ts-expect-error nor is the denial itself a vector
  serializeAccessVectorV1(result);
  return null;
}
export const legacyAccepted: AccessVector = {
  authorityMode: 'legacy',
  pageId: id,
  pageAccessGeneration: 0,
  effectivePolicyId: null,
  actorId: other,
  authorityVersion: 0,
  legacyPageAuthorizationDigest: 'a'.repeat(64),
};
