/**
 * Unvalidated bindings cannot reach the snapshot API, the destructive confirmation is mandatory, branded and bound to its reason, and
 * the privileged boot helpers are private.
 */
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { ensureEveryoneRoleAtBoot } from 'src/models/role';
import {
  type CanonicalBindingDigest,
  createSnapshot,
  type CompletePolicySnapshotRef,
  type DestructiveReason,
  type SnapshotConfirmation,
  type ValidateBindingsResult,
  validatePageAccessBindings,
} from './policy-bindings';
// @ts-expect-error the exemption function is module-private
import { acceptRootBootstrapBindings } from './access-policy-bootstrap';

declare const crowi: Crowi;
declare const policyId: Types.ObjectId;
declare const result: ValidateBindingsResult;
declare const ref: CompletePolicySnapshotRef;
declare const rawBindings: { principalType: string; principalId: string; level: string }[];

// Case: rejects invalid object id casing duplicate principals and forbidden levels before the snapshot API
// Case: keeps both privileged bootstrap helpers private and exposes only the fixed effect coordinator
const base = { policyId, policyRevision: 'a'.repeat(24) as never, ownerOperationId: null, expectedHeadRevision: null, scope: { kind: 'root' } as const };

if (result.kind === 'ok') {
  // The validated bindings, and only they, are accepted.
  createSnapshot(crowi, { ...base, bindings: result.bindings, confirmation: { destructive: false } });
  // The validator's digest and a published ref's digest are usable as a confirmation without a cast.
  const fromValidator: SnapshotConfirmation = { destructive: true, digest: result.digest, reason: 'no-actionable-manager' };
  const fromRef: SnapshotConfirmation = { destructive: true, digest: ref.digest, reason: 'root-everyone-lowered' };
  createSnapshot(crowi, { ...base, bindings: result.bindings, confirmation: fromValidator });
  createSnapshot(crowi, { ...base, bindings: result.bindings, confirmation: fromRef });

  // @ts-expect-error the confirmation is mandatory
  createSnapshot(crowi, { ...base, bindings: result.bindings });
  // @ts-expect-error an unbranded string is not a canonical digest
  createSnapshot(crowi, { ...base, bindings: result.bindings, confirmation: { destructive: true, digest: 'deadbeef', reason: 'no-actionable-manager' } });
  // @ts-expect-error a destructive confirmation must carry the digest
  createSnapshot(crowi, { ...base, bindings: result.bindings, confirmation: { destructive: true, reason: 'no-actionable-manager' } });

  // Case: D-6 の reason 必須と branded digest / bindings
  // A destructive confirmation names the reason it was given for; one without a reason, or with a reason outside the closed set, is refused.
  // @ts-expect-error the reason is mandatory
  createSnapshot(crowi, { ...base, bindings: result.bindings, confirmation: { destructive: true, digest: result.digest } });
  // @ts-expect-error the reason is a closed set
  createSnapshot(crowi, { ...base, bindings: result.bindings, confirmation: { destructive: true, digest: result.digest, reason: 'because' } });
  const reason: DestructiveReason = 'predecessor-unreadable';
  createSnapshot(crowi, { ...base, bindings: result.bindings, confirmation: { destructive: true, digest: result.digest, reason } });
  const digest: CanonicalBindingDigest = result.digest;
  void digest;
}

// @ts-expect-error raw bindings have not been validated
createSnapshot(crowi, { ...base, bindings: rawBindings, confirmation: { destructive: false } });
const uppercaseLiteral = [{ principalType: 'role', principalId: 'ABCDEF', level: 'read' }];
// @ts-expect-error a literal with an uppercase or unbranded id is not a validated set
createSnapshot(crowi, { ...base, bindings: uppercaseLiteral, confirmation: { destructive: false } });
const duplicateLiteral = [
  { principalType: 'role', principalId: 'a'.repeat(24), level: 'none' },
  { principalType: 'role', principalId: 'a'.repeat(24), level: 'none' },
];
// @ts-expect-error a duplicate-principal or forbidden-level array cannot be passed as validated bindings
createSnapshot(crowi, { ...base, bindings: duplicateLiteral, confirmation: { destructive: false } });

// The boot helper for `everyone` is fixed-effect: it accepts no name, status, metadata or binding.
ensureEveryoneRoleAtBoot(crowi);
// @ts-expect-error no arbitrary input
ensureEveryoneRoleAtBoot(crowi, { displayName: 'x' });
validatePageAccessBindings(crowi, rawBindings);
export const unused = acceptRootBootstrapBindings;
