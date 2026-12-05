/**
 * The types that keep the operation protocol honest: a "never started" failure needs the permit that only
 * a freshly created operation carries, and the resumer map is exhaustive over the known kinds.
 */
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { AuthorizationOperationDocument } from 'src/models/authorization-operation';
import {
  AUTHORIZATION_OPERATION_KINDS,
  type AuthorizationOperationKind,
  type AuthorizationOperationResumer,
  type AuthorizationOperationResumerMap,
  type BeginAuthorizationOperationResult,
  createDefaultResumerMap,
  type DurableIntentEvidenceInspector,
  failAuthorizationOperationAfterConflict,
  failAuthorizationOperationBeforeStart,
  failAuthorizationOperationInvalidIntent,
  type FreshStartPermit,
} from './authorization-operations';

declare const crowi: Crowi;
declare const operation: AuthorizationOperationDocument;
declare const operationId: Types.ObjectId;
declare const inspect: DurableIntentEvidenceInspector;
declare const created: Extract<BeginAuthorizationOperationResult, { kind: 'created' }>;
declare const resumed: Extract<BeginAuthorizationOperationResult, { kind: 'resume' }>;
declare const resumer: AuthorizationOperationResumer;

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

// Case: rejects before-start failure without a created fresh-start permit before any domain CAS

// Only the created branch carries a permit.
export const permit: FreshStartPermit = created.freshStartPermit;
// @ts-expect-error a resumed operation has no permit to fail as "never started"
export const resumedPermit = resumed.freshStartPermit;

// The before-start failure demands the permit.
failAuthorizationOperationBeforeStart(crowi, operation, 'token', created.freshStartPermit, inspect, { code: 'busy' });
// @ts-expect-error the permit argument is required
failAuthorizationOperationBeforeStart(crowi, operation, 'token', inspect, { code: 'busy' });
// @ts-expect-error a plain object is not a permit
failAuthorizationOperationBeforeStart(crowi, operation, 'token', {} as { permit: true }, inspect, { code: 'busy' });

// The other two failures are available from every acquired branch and take no permit.
failAuthorizationOperationAfterConflict(crowi, operationId, 'token', inspect, { code: 'stale' });
failAuthorizationOperationInvalidIntent(crowi, operation, 'token', 'audit-descriptor-missing');

// The resumer map is a closed mapped type over the known kinds: a missing key does not compile.
export const complete: AuthorizationOperationResumerMap = {
  'role-write': resumer,
  'role-delete': resumer,
  'membership-change': resumer,
  'claim-change': resumer,
  'policy-edit': resumer,
  'page-transition': resumer,
  'recovery-repair': resumer,
};
// @ts-expect-error every known kind (recovery-repair included) needs a resumer
export const incomplete: AuthorizationOperationResumerMap = {
  'role-write': resumer,
  'role-delete': resumer,
  'membership-change': resumer,
  'claim-change': resumer,
  'policy-edit': resumer,
  'page-transition': resumer,
};
export const kinds: AuthorizationOperationKind[] = ['role-write', 'recovery-repair'];
// @ts-expect-error an unknown kind is not part of the closed union
export const unknownKind: AuthorizationOperationKind = 'made-up';

// The production default map is built from one explicit key per kind, so it is exactly the mapped type, and the
// list of known kinds covers the whole union: neither can silently lose a kind.
export type DefaultMapIsExhaustive = Expect<Equal<keyof ReturnType<typeof createDefaultResumerMap>, AuthorizationOperationKind>>;
export type DefaultMapIsTheMappedType = Expect<Equal<ReturnType<typeof createDefaultResumerMap>, AuthorizationOperationResumerMap>>;
export type KindListCoversTheUnion = Expect<Equal<(typeof AUTHORIZATION_OPERATION_KINDS)[number], AuthorizationOperationKind>>;

// Only a created operation carries the permit; a resumed one has no such key at all.
export type CreatedCarriesThePermit = Expect<Equal<(typeof created)['freshStartPermit'], FreshStartPermit>>;
export type ResumedCarriesNoPermit = Expect<Equal<'freshStartPermit' extends keyof typeof resumed ? true : false, false>>;

/** The assertions above, gathered under the name the implementation map gives them. */
export type FreshStartPermitTypeAssertions = [
  CreatedCarriesThePermit,
  ResumedCarriesNoPermit,
  DefaultMapIsExhaustive,
  DefaultMapIsTheMappedType,
  KindListCoversTheUnion,
];

// Case: D-2a の external-key-write-uncertain を返す DurableIntentEvidenceInspector が型適合、未知 code は拒否
// An inspector may report an external-key command whose outcome was never recorded; any other code is outside the closed set.
export const uncertainInspector: DurableIntentEvidenceInspector = async () => ({ kind: 'indeterminate', code: 'external-key-write-uncertain' });
// @ts-expect-error an unknown indeterminate code is refused
export const unknownCodeInspector: DurableIntentEvidenceInspector = async () => ({ kind: 'indeterminate', code: 'external-key-maybe' });
