import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import {
  type CanonicalBindingDigest,
  type CanonicalPageAccessBinding,
  canonicalizeBindings,
  objectIdHex as hex,
  isLowercaseObjectIdHex,
  type LowercaseObjectIdHex,
  type PrincipalKey,
  principalKeyOf,
  type ValidatedPageAccessBindings,
} from 'src/models/page-access-canonical';
import { countGrantsForHead, readCurrentPolicyGrants, readSnapshotGrants, SnapshotIntegrityError, upsertSnapshotGrants } from 'src/models/page-access-grant';
import { type PolicyScopeInput, type PolicySnapshotHead, readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import { claimSnapshotManifest, completeSnapshotManifest } from 'src/models/page-access-snapshot-manifest';
import { compareLevel, isPagePermissionLevel, type PagePermissionLevel } from 'src/models/page-permission-level';
import { readActiveRoles, readEveryoneRole } from 'src/models/role';
import { findActiveUserIdsPrimary } from 'src/models/user';
import { findActiveEveryoneManageWitness, findActiveRoleManageWitness } from 'src/models/user-authorization-state';

export type { CanonicalBindingDigest, CanonicalPageAccessBinding, LowercaseObjectIdHex, PrincipalKey, ValidatedPageAccessBindings };

/** Every policy holds between 1 and this many bindings. */
export const MAX_BINDINGS_PER_POLICY = 256;

export type BindingValidationErrorCode =
  | 'no-bindings'
  | 'invalid-principal-type'
  | 'invalid-principal-id'
  | 'invalid-level'
  | 'none-not-allowed'
  | 'invalid-link-claimant-id'
  | 'link-claimant-manage-not-allowed'
  | 'duplicate-principal'
  | 'inactive-principal'
  | 'everyone-invalid';

/**
 * A destructive confirmation is bound to both the exact bindings (their canonical digest) and the reason
 * the caller was shown: a confirmation given for one reason never covers a different one, even for the
 * same bindings.
 */
export type SnapshotConfirmation = { destructive: false } | { destructive: true; digest: CanonicalBindingDigest; reason: DestructiveReason };

export type ValidateBindingsResult =
  | {
      kind: 'ok';
      bindings: ValidatedPageAccessBindings;
      principalKeys: PrincipalKey[];
      actionableManagers: PrincipalKey[];
      canonicalBytes: Uint8Array;
      digest: CanonicalBindingDigest;
    }
  | { kind: 'invalid'; errors: Array<{ index: number; code: BindingValidationErrorCode }> }
  | { kind: 'limit-exceeded'; limit: typeof MAX_BINDINGS_PER_POLICY };

/** Everything a published snapshot is identified by; a policy head can only be pointed at one of these. */
export type CompletePolicySnapshotRef = {
  policyId: Types.ObjectId;
  policyRevision: LowercaseObjectIdHex;
  expectedHeadRevision: LowercaseObjectIdHex | null;
  digest: CanonicalBindingDigest;
  principalKeys: readonly PrincipalKey[];
  bindingCount: number;
};

export type DestructiveReason = 'no-actionable-manager' | 'predecessor-unreadable' | 'root-everyone-lowered';

export type CreateSnapshotResult =
  | { kind: 'complete'; ref: CompletePolicySnapshotRef }
  | { kind: 'destructive-confirmation-required'; digest: CanonicalBindingDigest; reason: DestructiveReason }
  | { kind: 'conflict'; reason: 'different-owner' | 'different-digest' | 'not-writing' | 'null-owner-no-resume' };

/** A binding as a caller supplies it, before any of it has been checked. */
export interface UnvalidatedBinding {
  principalType: string;
  principalId: string;
  level: string;
}

/**
 * Which manage-holding principals of `bindings` can actually be exercised today: an active user with
 * an exact MANAGE binding, or a Role/`everyone` MANAGE binding with an active member who has no exact
 * override on this policy (a user who has one is judged by that override instead, so is never a
 * witness through a Role). `virtualRemoval` evaluates the world after `userId` leaves `roleId`, which
 * is how removing a member is checked before it happens. Each witness read is primary-pinned and bounded,
 * so exhausting the search budget can only under-report managers.
 */
export async function computeActionableManagers(
  crowi: Crowi,
  bindings: readonly CanonicalPageAccessBinding[],
  options: { virtualRemoval?: { roleId: Types.ObjectId; userId: Types.ObjectId } } = {},
): Promise<PrincipalKey[]> {
  const manageBindings = bindings.filter((b) => b.level === 'manage' && b.principalType !== 'linkClaimant');
  if (manageBindings.length === 0) return [];

  const overriddenUserIds = bindings.filter((b) => b.principalType === 'user').map((b) => new Types.ObjectId(b.principalId));
  const everyone = await readEveryoneRole(crowi);
  const everyoneHex = everyone ? hex(everyone._id) : null;

  const userIds = manageBindings.filter((b) => b.principalType === 'user').map((b) => new Types.ObjectId(b.principalId));
  const roleIds = manageBindings.filter((b) => b.principalType === 'role' && b.principalId !== everyoneHex).map((b) => new Types.ObjectId(b.principalId));
  const activeUsers =
    userIds.length > 0 ? new Set((await findActiveUserIdsPrimary(crowi, { ids: userIds, limit: userIds.length })).map(hex)) : new Set<string>();
  const activeRoles = roleIds.length > 0 ? new Set((await readActiveRoles(crowi, { ids: roleIds })).items.map((r) => hex(r._id))) : new Set<string>();

  const managers: PrincipalKey[] = [];
  for (const binding of manageBindings) {
    if (binding.principalType === 'user') {
      if (activeUsers.has(binding.principalId)) managers.push(principalKeyOf(binding));
      continue;
    }
    if (binding.principalType !== 'role') continue;
    if (binding.principalId === everyoneHex) {
      if (await findActiveEveryoneManageWitness(crowi, { excludeUserIds: overriddenUserIds })) managers.push(principalKeyOf(binding));
      continue;
    }
    if (!activeRoles.has(binding.principalId)) continue;
    const roleId = new Types.ObjectId(binding.principalId);
    const removal = options.virtualRemoval;
    const exclude = removal && removal.roleId.equals(roleId) ? [...overriddenUserIds, removal.userId] : overriddenUserIds;
    if (await findActiveRoleManageWitness(crowi, roleId, { excludeUserIds: exclude })) managers.push(principalKeyOf(binding));
  }
  return managers;
}

/**
 * The single validation entrance for every producer of policy bindings. It checks every input, keeping
 * the caller's indexes in its errors and nothing else — never a name, id or path — and only on success
 * sorts the bindings into canonical order and computes the digest. Role and user principals must be
 * active, `none` is a user-override level only, `linkClaimant` is spelled `*` and reaches at most `edit`, and
 * `everyone` must be the protected implicit-all Role.
 */
export async function validatePageAccessBindings(crowi: Crowi, input: readonly UnvalidatedBinding[]): Promise<ValidateBindingsResult> {
  if (input.length > MAX_BINDINGS_PER_POLICY) return { kind: 'limit-exceeded', limit: MAX_BINDINGS_PER_POLICY };
  if (input.length === 0) return { kind: 'invalid', errors: [{ index: 0, code: 'no-bindings' }] };

  const errors: Array<{ index: number; code: BindingValidationErrorCode }> = [];
  const candidates: { index: number; binding: CanonicalPageAccessBinding }[] = [];
  const seen = new Set<string>();

  input.forEach((raw, index) => {
    const push = (code: BindingValidationErrorCode) => errors.push({ index, code });
    if (raw === null || typeof raw !== 'object') return push('invalid-principal-type');
    const { principalType, principalId, level } = raw;
    if (principalType !== 'role' && principalType !== 'user' && principalType !== 'linkClaimant') return push('invalid-principal-type');
    if (!isPagePermissionLevel(level)) return push('invalid-level');
    if (principalType === 'linkClaimant') {
      if (principalId !== '*') return push('invalid-link-claimant-id');
      if (level === 'none') return push('none-not-allowed');
      // A link claim reaches one exact Page; it never confers authority over a policy, and no confirmation changes that.
      if (level === 'manage') return push('link-claimant-manage-not-allowed');
    } else {
      if (!isLowercaseObjectIdHex(principalId)) return push('invalid-principal-id');
      if (principalType === 'role' && level === 'none') return push('none-not-allowed');
    }
    const binding = { principalType, principalId, level } as CanonicalPageAccessBinding;
    const key = principalKeyOf(binding);
    if (seen.has(key)) return push('duplicate-principal');
    seen.add(key);
    candidates.push({ index, binding });
  });
  if (errors.length > 0) return { kind: 'invalid', errors };

  const everyone = await readEveryoneRole(crowi);
  if (!everyone || everyone.membership !== 'implicit-all' || !everyone.protected || everyone.normalizedName !== 'everyone') {
    return { kind: 'invalid', errors: [{ index: 0, code: 'everyone-invalid' }] };
  }

  const roleCandidates = candidates.filter((c) => c.binding.principalType === 'role');
  const userCandidates = candidates.filter((c) => c.binding.principalType === 'user');
  if (roleCandidates.length > 0) {
    const activeRoles = new Set<string>();
    let after: Types.ObjectId | undefined;
    do {
      const page = await readActiveRoles(crowi, { ids: roleCandidates.map((c) => new Types.ObjectId(c.binding.principalId)), after });
      for (const role of page.items) activeRoles.add(hex(role._id));
      after = page.next ?? undefined;
    } while (after);
    for (const c of roleCandidates) if (!activeRoles.has(c.binding.principalId)) errors.push({ index: c.index, code: 'inactive-principal' });
  }
  if (userCandidates.length > 0) {
    const ids = userCandidates.map((c) => new Types.ObjectId(c.binding.principalId));
    const activeUsers = new Set((await findActiveUserIdsPrimary(crowi, { ids, limit: ids.length })).map(hex));
    for (const c of userCandidates) if (!activeUsers.has(c.binding.principalId)) errors.push({ index: c.index, code: 'inactive-principal' });
  }
  if (errors.length > 0) return { kind: 'invalid', errors: errors.sort((a, b) => a.index - b.index) };

  const canonical = canonicalizeBindings(candidates.map((c) => c.binding));
  const actionableManagers = await computeActionableManagers(crowi, canonical.sorted);
  return {
    kind: 'ok',
    bindings: Object.freeze([...canonical.sorted]) as unknown as ValidatedPageAccessBindings,
    principalKeys: [...canonical.principalKeys],
    actionableManagers,
    canonicalBytes: canonical.bytes,
    digest: canonical.digest,
  };
}

export interface CreateSnapshotInput {
  policyId: Types.ObjectId;
  policyRevision: LowercaseObjectIdHex;
  ownerOperationId: Types.ObjectId | null;
  expectedHeadRevision: LowercaseObjectIdHex | null;
  bindings: ValidatedPageAccessBindings;
  scope: PolicyScopeInput;
  confirmation: SnapshotConfirmation;
}

const everyoneLevelIn = (bindings: readonly CanonicalPageAccessBinding[], everyoneHex: string): PagePermissionLevel =>
  bindings.find((b) => b.principalType === 'role' && b.principalId === everyoneHex)?.level ?? 'none';

/**
 * Decide whether publishing `bindings` needs an explicit destructive confirmation, and why. The three
 * reasons, in priority order, are: nobody would be able to manage the Page (`no-actionable-manager`);
 * the root's current bindings cannot be read at all, so the change cannot be shown to be safe
 * (`predecessor-unreadable`); or the root's `everyone` access would drop (`root-everyone-lowered`).
 */
async function destructiveReason(
  crowi: Crowi,
  input: Pick<CreateSnapshotInput, 'policyId' | 'scope'>,
  canonicalBindings: readonly CanonicalPageAccessBinding[],
): Promise<DestructiveReason | null> {
  if ((await computeActionableManagers(crowi, canonicalBindings)).length === 0) return 'no-actionable-manager';

  // A policy that already exists is the root only if its stored identity says so; the scope the caller
  // declares is trusted only for a policy that has no row yet. Otherwise pairing the root's id with a
  // page scope would skip the root-only check below.
  const stored = await readCurrentPolicy(crowi, input.policyId);
  const targetsRoot = stored ? stored.scopeKey === 'root' : input.scope.kind === 'root';
  if (!targetsRoot) return null;

  const predecessor = stored ?? (await readPolicyByScope(crowi, { kind: 'root' }));
  if (!predecessor) return null;
  let previous: readonly CanonicalPageAccessBinding[];
  try {
    previous = await readCurrentPolicyGrants(crowi, predecessor);
  } catch (err) {
    if (err instanceof SnapshotIntegrityError) return 'predecessor-unreadable';
    throw err;
  }
  const everyone = await readEveryoneRole(crowi);
  if (!everyone) return null;
  const everyoneHex = hex(everyone._id);
  return compareLevel(everyoneLevelIn(canonicalBindings, everyoneHex), everyoneLevelIn(previous, everyoneHex)) < 0 ? 'root-everyone-lowered' : null;
}

/**
 * The destructive confirmation publishing `bindings` as a snapshot of `policyId` would ask for, or null. A preview
 * shows exactly what `createSnapshot` will require of the execute.
 */
export async function destructiveConfirmationFor(
  crowi: Crowi,
  input: Pick<CreateSnapshotInput, 'policyId' | 'scope' | 'bindings'>,
): Promise<{ digest: CanonicalBindingDigest; reason: DestructiveReason } | null> {
  const canonical = canonicalizeBindings(input.bindings);
  const reason = await destructiveReason(crowi, input, canonical.sorted);
  return reason === null ? null : { digest: canonical.digest, reason };
}

/**
 * Build one complete, immutable policy snapshot: gate on the destructive confirmation first (without
 * claiming anything when it is missing), then claim the manifest, write the grant rows, read them back
 * from the primary, and complete the manifest. A durable operation that crashes anywhere in that sequence
 * resumes with the same owner and digest and converges on the same snapshot; a producer with a different
 * owner or content is turned away as a conflict before it can write a row.
 */
export async function createSnapshot(crowi: Crowi, input: CreateSnapshotInput): Promise<CreateSnapshotResult> {
  const canonical = canonicalizeBindings(input.bindings);

  const reason = await destructiveReason(crowi, input, canonical.sorted);
  if (
    reason !== null &&
    !(input.confirmation?.destructive === true && input.confirmation.digest === canonical.digest && input.confirmation.reason === reason)
  ) {
    return { kind: 'destructive-confirmation-required', digest: canonical.digest, reason };
  }

  const claimed = await claimSnapshotManifest(crowi, {
    policyId: input.policyId,
    policyRevision: input.policyRevision,
    ownerOperationId: input.ownerOperationId,
    expectedHeadRevision: input.expectedHeadRevision,
    digest: canonical.digest,
    principalKeys: canonical.principalKeys,
    bindingCount: canonical.sorted.length,
  });
  if (claimed.kind === 'conflict') return { kind: 'conflict', reason: claimed.reason };

  await upsertSnapshotGrants(crowi, { claim: claimed.claim, bindings: input.bindings });
  const written = await readSnapshotGrants(crowi, { policyId: input.policyId, policyRevision: input.policyRevision });
  const readback = canonicalizeBindings(written);
  if (written.length !== canonical.sorted.length) throw new SnapshotIntegrityError('count-mismatch');
  if (readback.digest !== canonical.digest) throw new SnapshotIntegrityError('digest-mismatch');

  const completed = await completeSnapshotManifest(crowi, { claim: claimed.claim });
  if (completed.kind === 'conflict') return { kind: 'conflict', reason: completed.reason };
  return { kind: 'complete', ref: completed.ref };
}

// ---------------------------------------------------------------------------------------------
// Recovery repair: adding a manager to an existing policy (D-6)
// ---------------------------------------------------------------------------------------------

export type RecoveryManagerAdditionResult =
  | {
      kind: 'ok';
      head: PolicySnapshotHead;
      scope: PolicyScopeInput;
      bindings: ValidatedPageAccessBindings;
      digest: CanonicalBindingDigest;
      principalKeys: PrincipalKey[];
      /** The destructive confirmation `createSnapshot` will ask of these bindings, or null. */
      confirmation: { digest: CanonicalBindingDigest; reason: DestructiveReason } | null;
    }
  | { kind: 'policy-missing' }
  | { kind: 'stale' }
  /** A non-empty head whose snapshot does not verify, or a broken scope or epoch: never overwritten from here. */
  | { kind: 'snapshot-repair-required' }
  | { kind: 'inactive-principal' }
  | { kind: 'no-witness' }
  | { kind: 'limit-exceeded' }
  | { kind: 'everyone-invalid' };

/**
 * The one producer allowed to keep bindings of a principal that is no longer active: a recovery repair that gives one
 * active principal MANAGE on an existing policy. It reads the head and its complete snapshot from the primary itself;
 * every binding other than the selected principal's is copied exactly as the verified predecessor stored it (a Role
 * deactivated since, a User suspended since, an exact-user override, a link-claimant grant), and only the selected
 * principal goes through the active-principal check and becomes `manage`. The merged set must give that principal an
 * actionable MANAGE witness. A head with no revision, or a revision with no grant rows, starts from empty; a non-empty
 * snapshot that does not verify is never rebuilt here. Ordinary producers keep `validatePageAccessBindings`.
 */
export async function validateRecoveryManagerAddition(
  crowi: Crowi,
  input: {
    policyId: Types.ObjectId;
    /** What the preview read; omitted by the preview itself. */
    expectedRevision?: LowercaseObjectIdHex | null;
    expectedEpoch?: number;
    principalType: 'role' | 'user';
    principalId: Types.ObjectId;
  },
): Promise<RecoveryManagerAdditionResult> {
  let head: PolicySnapshotHead | null;
  try {
    head = await readCurrentPolicy(crowi, input.policyId);
  } catch (err) {
    if (err instanceof SnapshotIntegrityError) return { kind: 'snapshot-repair-required' };
    throw err;
  }
  if (!head) return { kind: 'policy-missing' };
  if (!Number.isSafeInteger(head.authorizationEpoch) || head.authorizationEpoch < 1) return { kind: 'snapshot-repair-required' };
  if (input.expectedRevision !== undefined && head.headRevision !== input.expectedRevision) return { kind: 'stale' };
  if (input.expectedEpoch !== undefined && head.authorizationEpoch !== input.expectedEpoch) return { kind: 'stale' };

  let predecessor: readonly CanonicalPageAccessBinding[] = [];
  if (head.headRevision !== null && (await countGrantsForHead(crowi, head)) > 0) {
    try {
      predecessor = await readCurrentPolicyGrants(crowi, head);
    } catch (err) {
      if (err instanceof SnapshotIntegrityError) return { kind: 'snapshot-repair-required' };
      throw err;
    }
  }

  const everyone = await readEveryoneRole(crowi);
  if (!everyone || everyone.membership !== 'implicit-all' || !everyone.protected || everyone.normalizedName !== 'everyone') return { kind: 'everyone-invalid' };

  const selectedHex = hex(input.principalId);
  if (input.principalType === 'role') {
    const active = await readActiveRoles(crowi, { ids: [input.principalId] });
    if (!active.items.some((role) => hex(role._id) === selectedHex)) return { kind: 'inactive-principal' };
  } else {
    const active = await findActiveUserIdsPrimary(crowi, { ids: [input.principalId], limit: 1 });
    if (!active.some((id) => hex(id) === selectedHex)) return { kind: 'inactive-principal' };
  }

  const selected = { principalType: input.principalType, principalId: selectedHex, level: 'manage' } as CanonicalPageAccessBinding;
  const selectedKey = principalKeyOf(selected);
  const merged = [...predecessor.filter((binding) => principalKeyOf(binding) !== selectedKey), selected];
  if (merged.length > MAX_BINDINGS_PER_POLICY) return { kind: 'limit-exceeded' };

  const canonical = canonicalizeBindings(merged);
  const managers = await computeActionableManagers(crowi, canonical.sorted);
  if (!managers.includes(selectedKey)) return { kind: 'no-witness' };

  const scope: PolicyScopeInput = head.anchorPageId ? { kind: 'page', anchorPageId: head.anchorPageId } : { kind: 'root' };
  const bindings = Object.freeze([...canonical.sorted]) as unknown as ValidatedPageAccessBindings;
  const confirmation = await destructiveConfirmationFor(crowi, { policyId: head._id, scope, bindings });
  return { kind: 'ok', head, scope, bindings, digest: canonical.digest, principalKeys: [...canonical.principalKeys], confirmation };
}
