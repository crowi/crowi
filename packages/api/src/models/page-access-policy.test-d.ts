/**
 * The policy scope is a discriminated input; the persisted `scopeKey` / `anchorPageId` pair is derived, never passed.
 */
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { CompletePolicySnapshotRef } from 'src/service/page-access/policy-bindings';
import { insertHeadedPolicy, type PolicyScopeInput, readPolicyByScope } from './page-access-policy';

declare const crowi: Crowi;
declare const policyId: Types.ObjectId;
declare const anchorPageId: Types.ObjectId;
declare const snapshotRef: CompletePolicySnapshotRef;

// Case: rejects raw scopeKey and anchorPageId pairs and mismatched page scopes
// The two legal scopes.
insertHeadedPolicy(crowi, { policyId, scope: { kind: 'root' }, snapshotRef });
insertHeadedPolicy(crowi, { policyId, scope: { kind: 'page', anchorPageId }, snapshotRef });
readPolicyByScope(crowi, { kind: 'root' });
readPolicyByScope(crowi, { kind: 'page', anchorPageId });

// @ts-expect-error the raw persisted pair is not an input
insertHeadedPolicy(crowi, { policyId, scope: { scopeKey: 'root', anchorPageId }, snapshotRef });
// @ts-expect-error a raw scope key next to the discriminant is not accepted
insertHeadedPolicy(crowi, { policyId, scope: { kind: 'page', scopeKey: 'page:x', anchorPageId }, snapshotRef });
// @ts-expect-error a page scope needs its anchor
insertHeadedPolicy(crowi, { policyId, scope: { kind: 'page' }, snapshotRef });
// @ts-expect-error a root scope has no anchor
insertHeadedPolicy(crowi, { policyId, scope: { kind: 'root', anchorPageId }, snapshotRef });
// @ts-expect-error a mismatched pair cannot be expressed
readPolicyByScope(crowi, { kind: 'root', scopeKey: 'page:abc' });
// @ts-expect-error a bare string is not a scope
readPolicyByScope(crowi, 'root');
// @ts-expect-error a snapshot ref is required
insertHeadedPolicy(crowi, { policyId, scope: { kind: 'root' } });

export const scopes: PolicyScopeInput[] = [{ kind: 'root' }, { kind: 'page', anchorPageId }];
