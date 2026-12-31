import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { readActivationAndCutover } from 'src/models/authorization-activation-state';
import { readRawPageRowForAuthorization } from 'src/models/page';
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
import { claimSnapshotManifest, completeSnapshotManifest, type SnapshotManifestConflictReason } from 'src/models/page-access-snapshot-manifest';
import { compareLevel, isPagePermissionLevel, type PagePermissionLevel } from 'src/models/page-permission-level';
import { readActiveRoles, readAllActiveRoles, readEveryoneRole } from 'src/models/role';
import { findActiveUserIdsPrimary } from 'src/models/user';
import { findActiveEveryoneManageWitness, findActiveRoleManageWitness } from 'src/models/user-authorization-state';
import { actorManagesBindings } from './anchor-resolver';
import { composeWithDefault, followsDefaultOwnerOf, isFollowsDefaultHead, readDefaultHead } from './default-overlay';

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
  | 'everyone-invalid'
  | 'everyone-required';

/**
 * A destructive confirmation is bound to both the exact bindings (their canonical digest) and the reason
 * the caller was shown: a confirmation given for one reason never covers a different one, even for the
 * same bindings.
 */
export type SnapshotConfirmation = { destructive: false } | { destructive: true; digest: CanonicalBindingDigest; reason: PageDestructiveReason };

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

/** Why a policy write asks to be confirmed, for any scope (the contract's `DestructiveReasonSchema`). */
export type DestructiveReason = 'no-actionable-manager' | 'predecessor-unreadable' | 'root-everyone-lowered';

/**
 * Why a page policy write asks to be confirmed (the contract's `PageAccessDestructiveReasonSchema`): the shared
 * reasons, plus `caller-loses-manage` — someone could still manage the Page, but no longer the person publishing.
 */
export type PageDestructiveReason = DestructiveReason | 'caller-loses-manage';

/**
 * Who publishes a page policy: a person, whose own loss of MANAGE needs confirming, or the system (a recovery repair,
 * a move, the legacy migration), which has no MANAGE to lose.
 */
/** `user-home`: the server giving a user page its owner's MANAGE, which asks for no confirmation even with no other manager. */
export type PolicyPublisher = { actorId: Types.ObjectId } | 'system' | 'user-home';

/** Where a snapshot is published. A page scope names its publisher; the root's is always the system. */
export type SnapshotScope = { kind: 'root' } | { kind: 'page'; anchorPageId: Types.ObjectId; publisher: PolicyPublisher };

/** A scope published on no person's behalf: what a preview, which never asks `caller-loses-manage`, decides for. */
export type SystemSnapshotScope = { kind: 'root' } | { kind: 'page'; anchorPageId: Types.ObjectId; publisher: 'system' };

export type CreateSnapshotResult =
  | { kind: 'complete'; ref: CompletePolicySnapshotRef }
  | { kind: 'destructive-confirmation-required'; digest: CanonicalBindingDigest; reason: PageDestructiveReason }
  | { kind: 'conflict'; reason: SnapshotManifestConflictReason };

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

type ShapeResult =
  | { kind: 'ok'; candidates: { index: number; binding: CanonicalPageAccessBinding }[] }
  | { kind: 'invalid'; errors: Array<{ index: number; code: BindingValidationErrorCode }> }
  | { kind: 'limit-exceeded'; limit: typeof MAX_BINDINGS_PER_POLICY };

/** The checks every binding set passes before any principal is looked up: count, shape, level rules and duplicates. */
export function checkPageAccessBindingShapes(input: readonly UnvalidatedBinding[]): ShapeResult {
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
  return { kind: 'ok', candidates };
}

export const isUsableEveryone = (everyone: Awaited<ReturnType<typeof readEveryoneRole>>): boolean =>
  !!everyone && everyone.membership === 'implicit-all' && everyone.protected && everyone.normalizedName === 'everyone';

/** The Role principals of `candidates` that are not active Roles. */
async function inactiveRoleErrors(
  crowi: Crowi,
  candidates: readonly { index: number; binding: CanonicalPageAccessBinding }[],
): Promise<Array<{ index: number; code: BindingValidationErrorCode }>> {
  const roleCandidates = candidates.filter((c) => c.binding.principalType === 'role');
  if (roleCandidates.length === 0) return [];
  const ids = roleCandidates.map((c) => new Types.ObjectId(c.binding.principalId));
  const activeRoles = new Set((await readAllActiveRoles(crowi, ids)).map((role) => hex(role._id)));
  return roleCandidates.filter((c) => !activeRoles.has(c.binding.principalId)).map((c) => ({ index: c.index, code: 'inactive-principal' as const }));
}

/** Sort, digest and assess a binding set that passed validation. */
async function acceptedBindings(
  crowi: Crowi,
  candidates: readonly { binding: CanonicalPageAccessBinding }[],
): Promise<Extract<ValidateBindingsResult, { kind: 'ok' }>> {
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

/**
 * The single validation entrance for every producer of policy bindings. It checks every input, keeping
 * the caller's indexes in its errors and nothing else — never a name, id or path — and only on success
 * sorts the bindings into canonical order and computes the digest. Role and user principals must be
 * active, `none` is a user-override level only, `linkClaimant` is spelled `*` and reaches at most `edit`, and
 * `everyone` must be the protected implicit-all Role. A set bound for the root scope must also bind `everyone`; a
 * missing one is reported at index 0, as it belongs to no input binding.
 */
export async function validatePageAccessBindings(
  crowi: Crowi,
  input: readonly UnvalidatedBinding[],
  options: {
    scope?: PolicyScopeInput;
    /** The user page's owner: the server's own binding for them is not held to the active-user check. */
    ownerId?: string | null;
  } = {},
): Promise<ValidateBindingsResult> {
  const shapes = checkPageAccessBindingShapes(input);
  if (shapes.kind !== 'ok') return shapes;
  const { candidates } = shapes;

  const everyone = await readEveryoneRole(crowi);
  if (!everyone || !isUsableEveryone(everyone)) return { kind: 'invalid', errors: [{ index: 0, code: 'everyone-invalid' }] };

  const errors: Array<{ index: number; code: BindingValidationErrorCode }> = [];
  if (options.scope?.kind === 'root') {
    const everyoneHex = hex(everyone._id);
    if (!candidates.some((c) => c.binding.principalType === 'role' && c.binding.principalId === everyoneHex)) {
      errors.push({ index: 0, code: 'everyone-required' });
    }
  }
  errors.push(...(await inactiveRoleErrors(crowi, candidates)));
  const userCandidates = candidates.filter((c) => c.binding.principalType === 'user');
  if (userCandidates.length > 0) {
    const ids = userCandidates.map((c) => new Types.ObjectId(c.binding.principalId));
    const activeUsers = new Set((await findActiveUserIdsPrimary(crowi, { ids, limit: ids.length })).map(hex));
    for (const c of userCandidates) {
      const owners = c.binding.principalId === options.ownerId && c.binding.level === 'manage';
      if (!activeUsers.has(c.binding.principalId) && !owners) errors.push({ index: c.index, code: 'inactive-principal' });
    }
  }
  if (errors.length > 0) return { kind: 'invalid', errors: errors.sort((a, b) => a.index - b.index) };

  return acceptedBindings(crowi, candidates);
}

/**
 * The producer for a copy of bindings already stored: every one is kept as it is (a suspended user or an inactive Role
 * included), and only the shape is checked.
 */
export async function validateCopiedBindings(crowi: Crowi, input: readonly UnvalidatedBinding[]): Promise<ValidateBindingsResult> {
  const shapes = checkPageAccessBindingShapes(input);
  return shapes.kind === 'ok' ? acceptedBindings(crowi, shapes.candidates) : shapes;
}

/** The producer for the server's own user-page writes: a copy in which the owner's `manage` must already be. */
export async function validateUserHomeBindings(crowi: Crowi, input: readonly UnvalidatedBinding[], ownerId: string): Promise<ValidateBindingsResult> {
  const shapes = checkPageAccessBindingShapes(input);
  if (shapes.kind !== 'ok') return shapes;
  const owned = shapes.candidates.some((c) => c.binding.principalType === 'user' && c.binding.principalId === ownerId && c.binding.level === 'manage');
  if (!owned) return { kind: 'invalid', errors: [{ index: 0, code: 'no-bindings' }] };
  return acceptedBindings(crowi, shapes.candidates);
}

// ---------------------------------------------------------------------------------------------
// The legacy ACL migration (B-1 / B-1a)
// ---------------------------------------------------------------------------------------------

/** Raw legacy grant values, as `models/page-grants.ts` spells them. */
const LEGACY_GRANT_PUBLIC = 1;
const LEGACY_GRANT_RESTRICTED = 2;
const LEGACY_GRANT_SPECIFIED = 3;
const LEGACY_GRANT_OWNER = 4;

/** Whether a stored legacy grant is PUBLIC: an absent or zero grant reads as public, as the legacy model did. */
export const isLegacyPublicGrant = (grant: unknown): boolean => grant === undefined || grant === null || grant === 0 || grant === LEGACY_GRANT_PUBLIC;

export type LegacyAccessBlocker = 'unknown-grant' | 'malformed-id' | 'malformed-array' | 'creator-missing' | 'binding-limit';

export type LegacyAccessTarget =
  | {
      kind: 'ok';
      /** The canonical bindings the legacy ACL means, sorted. */
      bindings: readonly CanonicalPageAccessBinding[];
      digest: CanonicalBindingDigest;
      /** The actors holding an exact claim of this Page: everyone listed on a RESTRICTED Page but its creator, sorted hex. */
      claimants: readonly string[];
      /** Every user principal the bindings and claims name (dormant or not), sorted hex. */
      userIds: readonly string[];
    }
  | { kind: 'blocked'; code: LegacyAccessBlocker };

/** The raw ACL fields of one stored Page row, exactly as BSON holds them (absent and null included). */
export type RawLegacyAcl = Readonly<{ grant?: unknown; grantedUsers?: unknown; creator?: unknown }>;

const idHexOf = (value: unknown): string | null => {
  if (value instanceof Types.ObjectId) return hex(value);
  if (typeof value === 'object' && value !== null && typeof (value as { toHexString?: unknown }).toHexString === 'function') {
    const out = (value as { toHexString(): string }).toHexString().toLowerCase();
    return isLowercaseObjectIdHex(out) ? out : null;
  }
  return null;
};

/**
 * What a legacy ACL means in the policy model, as a pure function of the stored row. Missing, null, `0` and PUBLIC
 * grant `everyone: manage`; OWNER and SPECIFIED grant the creator and every listed user `manage`; RESTRICTED grants the
 * creator `manage` and link claimants `edit`, and every listed user but the creator holds an exact claim of the Page.
 * Duplicates collapse. An unknown grant, a malformed id or list, a missing creator where one is needed, or more than
 * 256 bindings is a blocker: nothing is cut, guessed or reissued. A listed user who is inactive or whose User row is
 * gone keeps the same binding (a dormant one).
 */
export function deriveLegacyAccessTarget(row: RawLegacyAcl, everyoneHex: string): LegacyAccessTarget {
  const grant = row.grant;
  const isPublic = isLegacyPublicGrant(grant);
  if (!isPublic && grant !== LEGACY_GRANT_RESTRICTED && grant !== LEGACY_GRANT_SPECIFIED && grant !== LEGACY_GRANT_OWNER) {
    return { kind: 'blocked', code: 'unknown-grant' };
  }
  if (isPublic) {
    const bindings = canonicalizeBindings([{ principalType: 'role', principalId: everyoneHex as LowercaseObjectIdHex, level: 'manage' }]);
    return { kind: 'ok', bindings: bindings.sorted, digest: bindings.digest, claimants: [], userIds: [] };
  }

  const listed = row.grantedUsers;
  if (listed !== undefined && listed !== null && !Array.isArray(listed)) return { kind: 'blocked', code: 'malformed-array' };
  const listedHexes: string[] = [];
  for (const entry of (listed as unknown[] | null | undefined) ?? []) {
    const value = idHexOf(entry);
    if (!value) return { kind: 'blocked', code: 'malformed-id' };
    listedHexes.push(value);
  }
  if (row.creator === undefined || row.creator === null) return { kind: 'blocked', code: 'creator-missing' };
  const creatorHex = idHexOf(row.creator);
  if (!creatorHex) return { kind: 'blocked', code: 'malformed-id' };

  const unique = (values: readonly string[]) => [...new Set(values)].sort();
  let bindings: CanonicalPageAccessBinding[];
  let claimants: string[] = [];
  if (grant === LEGACY_GRANT_RESTRICTED) {
    bindings = [
      { principalType: 'user', principalId: creatorHex as LowercaseObjectIdHex, level: 'manage' },
      { principalType: 'linkClaimant', principalId: '*', level: 'edit' },
    ];
    claimants = unique(listedHexes.filter((id) => id !== creatorHex));
  } else {
    bindings = unique([creatorHex, ...listedHexes]).map((id) => ({ principalType: 'user', principalId: id as LowercaseObjectIdHex, level: 'manage' }));
  }
  if (bindings.length > MAX_BINDINGS_PER_POLICY) return { kind: 'blocked', code: 'binding-limit' };
  const canonical = canonicalizeBindings(bindings);
  const userIds = unique([...canonical.sorted.filter((b) => b.principalType === 'user').map((b) => b.principalId), ...claimants]);
  return { kind: 'ok', bindings: canonical.sorted, digest: canonical.digest, claimants, userIds };
}

export type LegacyBindingsValidation = ValidateBindingsResult | { kind: 'not-migration-target' } | { kind: 'model-authority' };

/**
 * The migration's own validation entrance: the one producer that may keep a user principal who is no longer active.
 * It reads the cutover, the model-authority arm and the Page's raw ACL from the primary, derives the target with
 * `deriveLegacyAccessTarget`, and accepts `bindings` only when they are exactly that target. Every other check — shape,
 * duplicates, the protected `everyone`, the binding cap, active Roles — is the one ordinary producers pass. It refuses
 * outright under the model authority or with the arm on, so no running request can reach it.
 */
export async function validateLegacyPageAccessBindings(
  crowi: Crowi,
  input: { pageId: Types.ObjectId; bindings: readonly UnvalidatedBinding[] },
): Promise<LegacyBindingsValidation> {
  const activation = await readActivationAndCutover(crowi);
  if (activation.cutover.mode === 'model' || activation.arms['model-authority']) return { kind: 'model-authority' };

  const shapes = checkPageAccessBindingShapes(input.bindings);
  if (shapes.kind !== 'ok') return shapes;
  const everyone = await readEveryoneRole(crowi);
  if (!everyone || !isUsableEveryone(everyone)) return { kind: 'invalid', errors: [{ index: 0, code: 'everyone-invalid' }] };

  const row = await readRawPageRowForAuthorization(crowi, input.pageId);
  if (!row) return { kind: 'not-migration-target' };
  const target = deriveLegacyAccessTarget(row as RawLegacyAcl, hex(everyone._id));
  if (target.kind !== 'ok') return { kind: 'not-migration-target' };
  if (canonicalizeBindings(shapes.candidates.map((c) => c.binding)).digest !== target.digest) return { kind: 'not-migration-target' };

  const errors = await inactiveRoleErrors(crowi, shapes.candidates);
  if (errors.length > 0) return { kind: 'invalid', errors };
  return acceptedBindings(crowi, shapes.candidates);
}

export interface CreateSnapshotInput {
  policyId: Types.ObjectId;
  policyRevision: LowercaseObjectIdHex;
  ownerOperationId: Types.ObjectId | null;
  expectedHeadRevision: LowercaseObjectIdHex | null;
  bindings: ValidatedPageAccessBindings;
  scope: SnapshotScope;
  confirmation: SnapshotConfirmation;
  /** The physical `_id` of the snapshot manifest; the server assigns one when absent. */
  manifestId?: Types.ObjectId;
  /** Publish as a "follows the default" snapshot: `bindings` must be the owner's `manage` alone. */
  followsDefault?: boolean;
}

const everyoneLevelIn = (bindings: readonly CanonicalPageAccessBinding[], everyoneHex: string): PagePermissionLevel =>
  bindings.find((b) => b.principalType === 'role' && b.principalId === everyoneHex)?.level ?? 'none';

/**
 * The manager a Page would lose under `bindings`: every one of them (`no-actionable-manager`), or only the person
 * publishing it (`caller-loses-manage`), checked in that order. Shared by a publish and by a removal, which lands the
 * Page on bindings it does not publish.
 */
export async function managerLossReason(
  crowi: Crowi,
  bindings: readonly CanonicalPageAccessBinding[],
  publisher: PolicyPublisher,
): Promise<'no-actionable-manager' | 'caller-loses-manage' | null> {
  if (publisher === 'user-home') return null;
  if ((await computeActionableManagers(crowi, bindings)).length === 0) return 'no-actionable-manager';
  if (publisher !== 'system' && !(await actorManagesBindings(crowi, publisher.actorId, bindings))) return 'caller-loses-manage';
  return null;
}

/**
 * The root-only reasons: the root's current bindings cannot be read at all, so the change cannot be shown to be safe
 * (`predecessor-unreadable`), or the root's `everyone` access would drop (`root-everyone-lowered`).
 */
async function rootReason(
  crowi: Crowi,
  input: { policyId: Types.ObjectId; scope: SnapshotScope },
  canonicalBindings: readonly CanonicalPageAccessBinding[],
): Promise<'predecessor-unreadable' | 'root-everyone-lowered' | null> {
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
 * Decide whether publishing `bindings` needs an explicit destructive confirmation, and why: the manager loss first
 * (`managerLossReason`, which asks `caller-loses-manage` only of a person publishing a page policy), then the root-only
 * reasons. One reason is chosen per binding set, so a confirmation of it is never answered by a request for another.
 */
async function destructiveReason(
  crowi: Crowi,
  input: { policyId: Types.ObjectId; scope: SnapshotScope },
  canonicalBindings: readonly CanonicalPageAccessBinding[],
): Promise<PageDestructiveReason | null> {
  const publisher = input.scope.kind === 'page' ? input.scope.publisher : 'system';
  return (await managerLossReason(crowi, canonicalBindings, publisher)) ?? (await rootReason(crowi, input, canonicalBindings));
}

/**
 * The destructive confirmation publishing `bindings` as a snapshot of `policyId` would ask for, or null. A preview
 * shows exactly what `createSnapshot` will require of the execute; its scope is published on no person's behalf, so
 * `caller-loses-manage` never arises here.
 */
export async function destructiveConfirmationFor(
  crowi: Crowi,
  input: { policyId: Types.ObjectId; scope: SystemSnapshotScope; bindings: ValidatedPageAccessBindings },
): Promise<{ digest: CanonicalBindingDigest; reason: DestructiveReason } | null> {
  const canonical = canonicalizeBindings(input.bindings);
  const reason =
    (await computeActionableManagers(crowi, canonical.sorted)).length === 0 ? 'no-actionable-manager' : await rootReason(crowi, input, canonical.sorted);
  return reason === null ? null : { digest: canonical.digest, reason };
}

/** The current default composed for the one owner a marked snapshot stores. */
async function composedForOwner(crowi: Crowi, stored: readonly CanonicalPageAccessBinding[]): Promise<readonly CanonicalPageAccessBinding[]> {
  const [owner] = stored;
  if (stored.length !== 1 || owner.principalType !== 'user' || owner.level !== 'manage') throw new SnapshotIntegrityError('principal-mismatch');
  return composeWithDefault(await readCurrentPolicyGrants(crowi, await readDefaultHead(crowi)), owner.principalId);
}

/**
 * Build one complete, immutable policy snapshot: gate on the destructive confirmation first (without
 * claiming anything when it is missing), then claim the manifest, write the grant rows, read them back
 * from the primary, and complete the manifest. A durable operation that crashes anywhere in that sequence
 * resumes with the same owner and digest and converges on the same snapshot; a producer with a different
 * owner or content is turned away as a conflict before it can write a row.
 */
export async function createSnapshot(crowi: Crowi, input: CreateSnapshotInput): Promise<CreateSnapshotResult> {
  const canonical = canonicalizeBindings(input.bindings, { followsDefault: input.followsDefault });
  // A marked snapshot is confirmed on what it decides, the composed bindings; the manifest keeps what it stores.
  const judged = input.followsDefault ? canonicalizeBindings(await composedForOwner(crowi, canonical.sorted)) : canonical;

  const reason = await destructiveReason(crowi, input, judged.sorted);
  if (reason !== null && !(input.confirmation?.destructive === true && input.confirmation.digest === judged.digest && input.confirmation.reason === reason)) {
    return { kind: 'destructive-confirmation-required', digest: judged.digest, reason };
  }

  const claimed = await claimSnapshotManifest(crowi, {
    policyId: input.policyId,
    policyRevision: input.policyRevision,
    ownerOperationId: input.ownerOperationId,
    expectedHeadRevision: input.expectedHeadRevision,
    digest: canonical.digest,
    principalKeys: canonical.principalKeys,
    bindingCount: canonical.sorted.length,
    manifestId: input.manifestId,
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
      scope: SystemSnapshotScope;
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
 * snapshot that does not verify is never rebuilt here. A "follows the default" head starts from what it decides — the
 * current default composed for the owner its head names — so that nobody else's access changes, and its own snapshot is
 * not read. Ordinary producers keep `validatePageAccessBindings`.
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
  const followed = isFollowsDefaultHead(head);
  const owner = followsDefaultOwnerOf(head);
  if (followed && !owner) return { kind: 'snapshot-repair-required' };
  if (owner || (head.headRevision !== null && (await countGrantsForHead(crowi, head)) > 0)) {
    try {
      predecessor = owner
        ? composeWithDefault(await readCurrentPolicyGrants(crowi, await readDefaultHead(crowi)), owner)
        : await readCurrentPolicyGrants(crowi, head);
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

  const scope: SystemSnapshotScope = head.anchorPageId ? { kind: 'page', anchorPageId: head.anchorPageId, publisher: 'system' } : { kind: 'root' };
  const bindings = Object.freeze([...canonical.sorted]) as unknown as ValidatedPageAccessBindings;
  const confirmation = await destructiveConfirmationFor(crowi, { policyId: head._id, scope, bindings });
  return { kind: 'ok', head, scope, bindings, digest: canonical.digest, principalKeys: [...canonical.principalKeys], confirmation };
}
