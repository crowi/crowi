import type {
  AccessChangeBlocker,
  AccessChangeCommand,
  AccessChangeDiff,
  AccessChangeImpact,
  AccessChangeImpactCounts,
  AccessChangeInheritedSource,
  AccessChangeRiskSchema,
  AccessChangeRoleAttributes,
} from '@crowi/api-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { CREATION_MARKER_KIND } from 'src/models/access-components';
import {
  AuthorizationReadBudgetExceededError,
  canonicalJson,
  guarded,
  isObjectId,
  readBudgetMaxTimeMs,
  SnapshotIntegrityError,
} from 'src/models/authorization-model-support';
import {
  type CanonicalPageAccessBinding,
  canonicalizeBindings,
  FOLLOWS_DEFAULT_KEY,
  objectIdHex as hex,
  type PrincipalKey,
  principalKeyOf,
} from 'src/models/page-access-canonical';
import { type PolicySnapshotHead, readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import { compareLevel, type PagePermissionLevel } from 'src/models/page-permission-level';
import { isDraftStatusHiddenFrom, STATUS_DELETED } from 'src/models/page-visibility';
import { normalizeRoleName, type RoleSnapshot, readActiveRoles } from 'src/models/role';
import type { z } from 'zod';
import { loadRawPageVersionEvidence, PageEvidenceMalformedError, readRequestAuthority } from '../page-authorization-evaluator';
import {
  type CaptureBudget,
  type CapturedActiveUser,
  type CapturedPage,
  captureActiveUsers,
  captureAnchorPages,
  captureBoundPrincipals,
  captureManagerWitnesses,
  captureNestedAnchors,
  capturePolicyHeads,
  capturePolicyReferences,
  captureRegion,
  captureUserState,
  captureVerifiedBindings,
  newCaptureBudget,
  readUserRowPrimary,
  verifiedBindingsKey,
  type WitnessRequest,
} from './access-change-capture';
import { anchorCandidatePaths, anchorCovers, isTopPagePath } from './anchor-resolver';
import { composeWithDefault, followsDefaultOwnerOf, isFollowsDefaultHead } from './default-overlay';
import { type BindingActor, evaluateBindingLevel } from './effective-binding-level';
import { type BindingValidationErrorCode, checkPageAccessBindingShapes, MAX_BINDINGS_PER_POLICY, type UnvalidatedBinding } from './policy-bindings';
import { ownershipRefusal, type RoleOwnership, readRoleOwnership } from './role-ownership';
import { isPreviousOwnersPage, isUserHomePagePath, resolveUserHomeOwner, withOwnerBinding } from './user-home-access';

/**
 * The evaluation of one permission-change command: what it would change (diff), who and what that reaches (impact),
 * what direction it moves access in (risk), and whether the change may be proposed at all (manager guard).
 *
 * The evaluation is a pure function of captured evidence. The capture side lives in `access-change-capture` and the
 * orchestration (two captures, a structural check between them) in `evaluateAccessChangeImpact`; everything in this
 * half reads nothing from the database, so a stored plan's evidence and a fresh capture compare without a query.
 */

export type WitnessRule = 'any' | 'exact-user';

export type ImpactLimit = 'activeUsers' | 'policies' | 'pages' | 'userPolicyPairs' | 'userPagePairs' | 'evidenceBytes' | 'deadline' | 'unstable';

export const IMPACT_LIMITS = {
  activeUsers: 500,
  policies: 256,
  pages: 5000,
  userPolicyPairs: 128000,
  userPagePairs: 500000,
} as const;
export const IMPACT_EVIDENCE_BYTES = 2 * 1024 * 1024;
export const IMPACT_DEADLINE_MS = 10_000;
export const IMPACT_QUERY_MAX_TIME_MS = 2_000;
export const IMPACT_DISPLAY_PAGES = 50;

const PRINCIPAL_BATCH = 256;

// ---------------------------------------------------------------------------------------------
// Intent
// ---------------------------------------------------------------------------------------------

export interface AccessChangeRoleValues {
  displayName: string;
  description?: string;
  color?: string | null;
  order?: number;
}

/** The normalized command a plan carries. `requested` keeps the caller's binding order so a validation error can name its index. */
export type AccessChangeIntent =
  | {
      kind: 'page-policy.replace';
      pageId: string;
      bindings: CanonicalPageAccessBinding[];
      requested: Array<{ index: number; binding: CanonicalPageAccessBinding }>;
    }
  | { kind: 'page-policy.inherit'; pageId: string }
  | { kind: 'role.create'; generatedRoleId: string; values: AccessChangeRoleValues; normalizedName: string }
  | { kind: 'role.update'; roleId: string; values: Partial<AccessChangeRoleValues>; normalizedName: string | null }
  | { kind: 'role.delete'; roleId: string }
  | { kind: 'membership.add' | 'membership.remove'; roleId: string; userId: string };

export type PrepareIntentResult =
  | { kind: 'ok'; intent: AccessChangeIntent }
  | { kind: 'invalid'; errors: Array<{ index: number; code: BindingValidationErrorCode }> }
  | { kind: 'limit-exceeded'; limit: number };

/**
 * The wire command as an intent. A page-policy binding set is shape-checked here with the pure checker (no principal
 * is looked up); `role.create` takes the id the server generated for it, which then stays fixed in the stored plan.
 */
export function prepareAccessChangeIntent(command: AccessChangeCommand, generatedRoleId?: string): PrepareIntentResult {
  switch (command.kind) {
    case 'page-policy.replace': {
      const shapes = checkPageAccessBindingShapes(command.bindings as UnvalidatedBinding[]);
      if (shapes.kind === 'limit-exceeded') return { kind: 'limit-exceeded', limit: shapes.limit };
      if (shapes.kind === 'invalid') return { kind: 'invalid', errors: shapes.errors };
      const bindings = canonicalizeBindings(shapes.candidates.map((c) => c.binding)).sorted.map((b) => ({ ...b }));
      return { kind: 'ok', intent: { kind: command.kind, pageId: command.pageId, bindings, requested: shapes.candidates } };
    }
    case 'page-policy.inherit':
      return { kind: 'ok', intent: { kind: command.kind, pageId: command.pageId } };
    case 'role.create':
      return {
        kind: 'ok',
        intent: {
          kind: command.kind,
          generatedRoleId: generatedRoleId ?? new Types.ObjectId().toHexString(),
          values: command.values,
          normalizedName: normalizeRoleName(command.values.displayName),
        },
      };
    case 'role.update':
      return {
        kind: 'ok',
        intent: {
          kind: command.kind,
          roleId: command.roleId,
          values: command.values,
          normalizedName: command.values.displayName === undefined ? null : normalizeRoleName(command.values.displayName),
        },
      };
    case 'role.delete':
      return { kind: 'ok', intent: { kind: command.kind, roleId: command.roleId } };
    case 'membership.add':
    case 'membership.remove':
      return { kind: 'ok', intent: { kind: command.kind, roleId: command.roleId, userId: command.userId } };
  }
}

export const isPageIntent = (intent: AccessChangeIntent): intent is Extract<AccessChangeIntent, { kind: 'page-policy.replace' | 'page-policy.inherit' }> =>
  intent.kind === 'page-policy.replace' || intent.kind === 'page-policy.inherit';

// ---------------------------------------------------------------------------------------------
// Evidence
// ---------------------------------------------------------------------------------------------

export interface EvidencePolicy {
  policyId: string;
  headRevision: string | null;
  epoch: number;
  anchorPageId: string | null;
  /** The anchor Page's path, for naming the source of an inheritance; `null` for the root. */
  anchorPath: string | null;
  /** `null` when the snapshot could not be verified. */
  bindings: CanonicalPageAccessBinding[] | null;
  /** Set on a "follows the default" policy, whose `bindings` above are the current default composed for this owner. */
  followsDefault?: { ownerId: string };
}

export interface EvidencePage {
  pageId: string;
  path: string;
  status: string | null;
  creator: string | null;
  accessGeneration: number;
  policyId: string | null;
  transitioning: boolean;
  /** A Page under a "follows the default" policy, counted under the root (`policyId`) with this user always managing it. */
  homeOwnerId?: string;
}

export interface EvidenceUser {
  userId: string;
  generation: number;
  roleIds: string[];
  claimPageIds: string[];
}

export interface EvidenceRole {
  id: string;
  stateRevision: string | null;
  displayName: string;
  description: string | null;
  color: string | null;
  order: number;
  normalizedName: string;
  protected: boolean;
  implicitAll: boolean;
}

export interface EvidenceTarget {
  pageId: string;
  path: string;
  status: string | null;
  creator: string | null;
  accessGeneration: number;
  pointer: string | null;
  transitioning: boolean;
  /**
   * replace: edit an own policy; install: give an inheriting Page its own; inherit: drop an own policy; noop: inherit on a
   * Page that already does. On a user page's own policy, without re-pointing anything: individualize turns a "follows the
   * default" policy into an individual one, restore-default rewrites an individual one back.
   */
  mode: 'replace' | 'install' | 'inherit' | 'noop' | 'individualize' | 'restore-default';
  /** The owner of the user page range the target lies in: every individual policy written there gives them `manage`. */
  homeOwnerId?: string;
  governingPolicyId: string;
  /** What an inherit lands on: the nearest ancestor policy. */
  parentPolicyId: string | null;
  retainedPolicyId: string | null;
  /** Whether Pages other than the target still point at the retained policy. */
  retainedReferenced: boolean;
}

export interface AccessChangeEvidence {
  witnessRule: WitnessRule;
  proposerId: string;
  authority: { mode: string; version: number };
  everyone: EvidenceRole | null;
  /** Active Roles read by id: the ones the evaluated bindings name and the command's target Role. */
  roles: EvidenceRole[];
  /** Active users among the user principals the evaluated bindings name. */
  activeUserIds: string[];
  proposer: EvidenceUser | null;
  target: EvidenceTarget | null;
  targetRole: EvidenceRole | null;
  targetUser: { user: EvidenceUser; status: number; active: boolean } | null;
  /** Who manages the members of the target Role, for a membership command. */
  targetRoleOwnership: RoleOwnership | null;
  policies: EvidencePolicy[];
  /** The affected real Pages, by pageId. */
  pages: EvidencePage[];
  /** Every active user (a scan) when the command needs them; `null` when it does not. */
  users: EvidenceUser[] | null;
  nestedAnchorCount: number;
  /** Finder results of an admin's plan, by request key; `null` when the rule does not use them. */
  witnesses: Record<string, string[]> | null;
  limit: ImpactLimit | null;
  /** Whether the command changes anything the scans need to look at; `false` skips the scans. */
  scanned: boolean;
  /** The root head the "follows the default" policies here were composed from. */
  defaultPolicy?: { policyId: string; headRevision: string | null; epoch: number };
}

/** Two captures describe the same world when everything but the witnesses and the verdict matches. */
export const evidenceStabilityKey = (evidence: AccessChangeEvidence): string => canonicalJson({ ...evidence, witnesses: null, limit: null });

// ---------------------------------------------------------------------------------------------
// Link share
// ---------------------------------------------------------------------------------------------

export type LinkShareLevel = 'read' | 'comment' | 'edit';
export type LinkShareChange = 'enabled' | 'raised' | 'lowered' | 'disabled' | 'unchanged';

/** The level a policy's link holder binding gives, or `null` when it has none. */
export function linkShareOf(bindings: readonly { principalType: string; level: string }[]): LinkShareLevel | null {
  const found = bindings.find((b) => b.principalType === 'linkClaimant');
  return found && found.level !== 'manage' ? (found.level as LinkShareLevel) : null;
}

const LINK_RANK: Record<LinkShareLevel, number> = { read: 1, comment: 2, edit: 3 };

export function linkShareChange(before: LinkShareLevel | null, after: LinkShareLevel | null): LinkShareChange {
  if (before === after) return 'unchanged';
  if (after === null) return 'disabled';
  if (before === null) return 'enabled';
  return LINK_RANK[after] > LINK_RANK[before] ? 'raised' : 'lowered';
}

/** The fixed explanation of a link share change; it does not say who can actually claim. */
export function linkShareExplanation(change: LinkShareChange, after: LinkShareLevel | null): string | null {
  switch (change) {
    case 'enabled':
    case 'raised':
      return `Signed-in users who open a link to any page governed by this policy can get up to ${after} through the link. What each person actually gets also depends on their other permissions on the page.`;
    case 'lowered':
      return `Links to pages governed by this policy no longer give more than ${after}.`;
    case 'disabled':
      return 'Links to pages governed by this policy no longer give access.';
    case 'unchanged':
      return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Expands / contracts for a reader who must not see memberships
// ---------------------------------------------------------------------------------------------

const levelOf = (bindings: readonly CanonicalPageAccessBinding[], key: string): PagePermissionLevel | null =>
  bindings.find((b) => principalKeyOf(b) === key)?.level ?? null;

const rank = (level: PagePermissionLevel | null): number => compareLevel(level ?? 'none', 'none');

/**
 * Whether a change widens and/or narrows access, decided from the two binding sets alone: never a membership, an
 * active user or a claim, so what a non-admin is told cannot depend on what they were not shown.
 *
 * - A Role / `everyone` binding is compared level against level (a missing one is `none`).
 * - A user binding that was added, removed or changed counts for BOTH directions when either side has a Role,
 *   `everyone` or a read-or-better link holder binding: an exact user binding outranks Roles and claims, so dropping
 *   or adding one can move that user either way. With none of those, only its own level up or down counts.
 * - The link holder binding itself is judged by `linkShare`, never level by level.
 * - Re-using a retained policy replaces a head the reader was never shown, so it counts for both.
 */
export function computeNonAdminExpandsContracts(input: {
  before: readonly CanonicalPageAccessBinding[];
  after: readonly CanonicalPageAccessBinding[];
  linkShare: LinkShareChange;
  retainedReuse: boolean;
}): { expands: boolean; contracts: boolean } {
  let expands = input.linkShare === 'enabled' || input.linkShare === 'raised';
  let contracts = input.linkShare === 'lowered' || input.linkShare === 'disabled';
  const sides = [...input.before, ...input.after];
  const principalOverlay = sides.some((b) => b.principalType === 'role') || linkShareOf(input.before) !== null || linkShareOf(input.after) !== null;
  const keys = new Set(sides.filter((b) => b.principalType !== 'linkClaimant').map(principalKeyOf));
  for (const key of keys) {
    const was = levelOf(input.before, key);
    const now = levelOf(input.after, key);
    if (was === now) continue;
    if (key.startsWith('user:') && principalOverlay) {
      expands = true;
      contracts = true;
      continue;
    }
    const delta = rank(now) - rank(was);
    if (delta > 0) expands = true;
    if (delta < 0) contracts = true;
  }
  if (input.retainedReuse) return { expands: true, contracts: true };
  return { expands, contracts };
}

/**
 * Whether an exact user binding that outranked the link holder was dropped or lowered while some side shares by link.
 * Such a user can then claim through the link, whether or not a claim exists yet, so the change counts as widening.
 */
export function overrideLoosenedUnderLink(before: readonly CanonicalPageAccessBinding[], after: readonly CanonicalPageAccessBinding[]): boolean {
  if (linkShareOf(before) === null && linkShareOf(after) === null) return false;
  return before
    .filter((b) => b.principalType === 'user')
    .some((b) => {
      const now = levelOf(after, principalKeyOf(b));
      return now === null || rank(now) < rank(b.level);
    });
}

// ---------------------------------------------------------------------------------------------
// Principal validation and structural authorization from evidence
// ---------------------------------------------------------------------------------------------

/** The principals of a new binding set that are not usable: an inactive or missing Role / user, or a broken `everyone`. */
export function validateBindingsAgainstEvidence(
  requested: ReadonlyArray<{ index: number; binding: CanonicalPageAccessBinding }>,
  evidence: Pick<AccessChangeEvidence, 'everyone' | 'roles' | 'activeUserIds'>,
): Array<{ index: number; code: BindingValidationErrorCode }> {
  const everyone = evidence.everyone;
  if (!everyone || !everyone.implicitAll || !everyone.protected || everyone.normalizedName !== 'everyone') return [{ index: 0, code: 'everyone-invalid' }];
  const activeRoles = new Set(evidence.roles.map((r) => r.id));
  activeRoles.add(everyone.id);
  const activeUsers = new Set(evidence.activeUserIds);
  const errors: Array<{ index: number; code: BindingValidationErrorCode }> = [];
  for (const { index, binding } of requested) {
    if (binding.principalType === 'role' && !activeRoles.has(binding.principalId)) errors.push({ index, code: 'inactive-principal' });
    if (binding.principalType === 'user' && !activeUsers.has(binding.principalId)) errors.push({ index, code: 'inactive-principal' });
  }
  return errors.sort((a, b) => a.index - b.index);
}

/** The actor a level is decided for. Structural decisions never include a link claim. */
export function bindingActorOf(
  user: EvidenceUser,
  activeRoleIds: ReadonlySet<string>,
  everyoneId: string | null,
  adjust?: { drop?: string; add?: string },
): BindingActor {
  const roleIds = new Set(user.roleIds.filter((id) => activeRoleIds.has(id) && id !== adjust?.drop));
  if (adjust?.add) roleIds.add(adjust.add);
  if (everyoneId) roleIds.add(everyoneId);
  return { userId: user.userId, roleIds, claimPageIds: new Set(user.claimPageIds) };
}

const activeRoleIdsOf = (evidence: Pick<AccessChangeEvidence, 'roles' | 'everyone'>): Set<string> => {
  const ids = new Set(evidence.roles.map((r) => r.id));
  if (evidence.everyone) ids.add(evidence.everyone.id);
  return ids;
};

const policyByKey = (evidence: Pick<AccessChangeEvidence, 'policies'>): Map<string, EvidencePolicy> => new Map(evidence.policies.map((p) => [p.policyId, p]));

/**
 * R-3's structural MANAGE for an install / inherit, decided on the evidence: the proposer must hold MANAGE (on their
 * own principals, never a claim, never the admin flag) under every policy the region currently points at, and under
 * the retained policy when other Pages still point at it. An unverifiable snapshot cannot grant anything.
 */
export function authorizeStructuralFromEvidence(evidence: AccessChangeEvidence): 'allow' | 'forbidden' | 'unavailable' {
  const target = evidence.target;
  if (!target || (target.mode !== 'install' && target.mode !== 'inherit')) return 'allow';
  if (!evidence.proposer) return 'forbidden';
  const policies = policyByKey(evidence);
  const required = new Set(evidence.pages.map((p) => p.policyId).filter((id): id is string => id !== null));
  if (target.retainedPolicyId && target.retainedReferenced) required.add(target.retainedPolicyId);
  const actor = bindingActorOf(evidence.proposer, activeRoleIdsOf(evidence), evidence.everyone?.id ?? null);
  for (const policyId of [...required].sort()) {
    const policy = policies.get(policyId);
    if (!policy || policy.bindings === null) return 'unavailable';
    if (evaluateBindingLevel({ ...actor, claimPageIds: new Set() }, policy.bindings, null) !== 'manage') return 'forbidden';
  }
  return 'allow';
}

// ---------------------------------------------------------------------------------------------
// Scenario: what each policy / page / user looks like before and after
// ---------------------------------------------------------------------------------------------

interface PolicyEntry {
  policyId: string;
  before: readonly CanonicalPageAccessBinding[];
  after: readonly CanonicalPageAccessBinding[];
}

interface Scenario {
  hasChanges: boolean;
  entries: PolicyEntry[];
  pages: EvidencePage[];
  users: EvidenceUser[];
  actorAdjust: { drop?: string; add?: string } | null;
  /** Only this user is evaluated (a membership change moves one user). */
  singleUser: boolean;
}

const sameBindings = (a: readonly CanonicalPageAccessBinding[], b: readonly CanonicalPageAccessBinding[]): boolean =>
  canonicalJson(canonicalizeBindings(a).sorted) === canonicalJson(canonicalizeBindings(b).sorted);

function pageTargetBindings(
  evidence: AccessChangeEvidence,
  intent: Extract<AccessChangeIntent, { kind: 'page-policy.replace' | 'page-policy.inherit' }>,
): {
  before: CanonicalPageAccessBinding[];
  after: CanonicalPageAccessBinding[];
  stateBefore: 'inherited' | 'explicit';
  stateAfter: 'inherited' | 'explicit';
} | null {
  const target = evidence.target;
  if (!target) return null;
  const policies = policyByKey(evidence);
  const governing = policies.get(target.governingPolicyId);
  if (!governing?.bindings) return null;
  const stateBefore = target.mode === 'install' || target.mode === 'noop' || target.mode === 'individualize' ? 'inherited' : 'explicit';
  if (intent.kind === 'page-policy.replace') {
    return { before: governing.bindings, after: ownedBindings(intent.bindings, target.homeOwnerId), stateBefore, stateAfter: 'explicit' };
  }
  // inherit
  if (target.mode !== 'inherit' && target.mode !== 'restore-default') {
    return { before: governing.bindings, after: governing.bindings, stateBefore: 'inherited', stateAfter: 'inherited' };
  }
  const parent = target.parentPolicyId ? policies.get(target.parentPolicyId) : undefined;
  if (!parent?.bindings) return null;
  if (target.mode === 'inherit' || !target.homeOwnerId) return { before: governing.bindings, after: parent.bindings, stateBefore, stateAfter: 'inherited' };
  // The user page itself: back on the default under the root, and under an ancestor anchor an individual copy of it.
  const followsDefault = parent.anchorPageId === null;
  return {
    before: governing.bindings,
    after: followsDefault ? [...composeWithDefault(parent.bindings, target.homeOwnerId)] : ownedBindings(parent.bindings, target.homeOwnerId),
    stateBefore,
    stateAfter: followsDefault ? 'inherited' : 'explicit',
  };
}

/** `bindings` as an individual policy under a user page stores them: with the range's owner at `manage`. */
export function ownedBindings(bindings: readonly CanonicalPageAccessBinding[], ownerId: string | undefined): CanonicalPageAccessBinding[] {
  if (!ownerId) return [...bindings];
  return [...canonicalizeBindings(withOwnerBinding(bindings, ownerId) as CanonicalPageAccessBinding[]).sorted];
}

function buildScenario(evidence: AccessChangeEvidence, intent: AccessChangeIntent): Scenario {
  const policies = policyByKey(evidence);
  if (isPageIntent(intent)) {
    const sides = pageTargetBindings(evidence, intent);
    if (!sides) return { hasChanges: false, entries: [], pages: [], users: [], actorAdjust: null, singleUser: false };
    const stateChanged = sides.stateBefore !== sides.stateAfter;
    const hasChanges = stateChanged || !sameBindings(sides.before, sides.after);
    const entries: PolicyEntry[] = [];
    const seen = new Set<string>();
    for (const page of evidence.pages) {
      if (!page.policyId || seen.has(page.policyId)) continue;
      seen.add(page.policyId);
      const policy = policies.get(page.policyId);
      if (policy?.bindings) entries.push({ policyId: page.policyId, before: policy.bindings, after: sides.after });
    }
    return { hasChanges, entries, pages: evidence.pages, users: evidence.users ?? [], actorAdjust: null, singleUser: false };
  }
  const empty: Scenario = { hasChanges: false, entries: [], pages: [], users: [], actorAdjust: null, singleUser: false };
  if (intent.kind === 'role.create' || intent.kind === 'role.update') {
    return { ...empty, hasChanges: intent.kind === 'role.create' || roleAttributes(evidence, intent).changed };
  }
  const entries: PolicyEntry[] = evidence.policies
    .filter((p) => p.bindings !== null)
    .map((p) => ({ policyId: p.policyId, before: p.bindings as CanonicalPageAccessBinding[], after: p.bindings as CanonicalPageAccessBinding[] }));
  if (intent.kind === 'role.delete') {
    const holders = (evidence.users ?? []).filter((u) => u.roleIds.includes(intent.roleId));
    return { hasChanges: true, entries, pages: evidence.pages, users: holders, actorAdjust: { drop: intent.roleId }, singleUser: false };
  }
  const user = evidence.targetUser;
  const had = user?.user.roleIds.includes(intent.roleId) ?? false;
  const changes = intent.kind === 'membership.add' ? !had : had;
  const users = changes && user?.active ? [user.user] : [];
  return {
    hasChanges: changes,
    entries: changes ? entries : [],
    pages: changes ? evidence.pages : [],
    users,
    actorAdjust: intent.kind === 'membership.add' ? { add: intent.roleId } : { drop: intent.roleId },
    singleUser: true,
  };
}

// ---------------------------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------------------------

const toWireBindings = (bindings: readonly CanonicalPageAccessBinding[]) =>
  canonicalizeBindings(bindings).sorted.map((b) => ({ principalType: b.principalType, principalId: b.principalId, level: b.level }));

/** Where a state inherits from; a "follows the default" policy inherits from the root. */
const sourceOf = (policy: EvidencePolicy | undefined, evidence: Pick<AccessChangeEvidence, 'defaultPolicy'>): AccessChangeInheritedSource | null => {
  if (!policy) return null;
  if (policy.followsDefault && evidence.defaultPolicy) return { policyId: evidence.defaultPolicy.policyId, kind: 'root', path: null };
  return { policyId: policy.policyId, kind: policy.anchorPageId === null ? 'root' : 'page', path: policy.anchorPath };
};

const roleAttributesOf = (role: EvidenceRole): AccessChangeRoleAttributes => ({
  displayName: role.displayName,
  description: role.description,
  color: role.color,
  order: role.order,
  status: 'active',
});

function roleAttributes(
  evidence: Pick<AccessChangeEvidence, 'targetRole'>,
  intent: Extract<AccessChangeIntent, { kind: 'role.create' | 'role.update' | 'role.delete' }>,
): { before: AccessChangeRoleAttributes | null; after: AccessChangeRoleAttributes | null; changed: boolean } {
  if (intent.kind === 'role.create') {
    const v = intent.values;
    return {
      before: null,
      after: { displayName: v.displayName, description: v.description ? v.description : null, color: v.color ?? null, order: v.order ?? 0, status: 'active' },
      changed: true,
    };
  }
  const before = evidence.targetRole ? roleAttributesOf(evidence.targetRole) : null;
  if (!before) return { before: null, after: null, changed: false };
  if (intent.kind === 'role.delete') return { before, after: { ...before, status: 'inactive' }, changed: true };
  const v = intent.values;
  const after: AccessChangeRoleAttributes = {
    displayName: v.displayName ?? before.displayName,
    description: v.description === undefined ? before.description : v.description === '' ? null : v.description,
    color: v.color === undefined ? before.color : v.color,
    order: v.order ?? before.order,
    status: 'active',
  };
  return { before, after, changed: canonicalJson(before) !== canonicalJson(after) };
}

/**
 * The diff as a reader who may see everything would. Paths are the real ones: a projection for a reader without READ
 * on the Page replaces them with `null`, and none of them is part of any digest.
 */
export function buildAccessChangeDiff(evidence: AccessChangeEvidence, intent: AccessChangeIntent): AccessChangeDiff | null {
  if (isPageIntent(intent)) {
    const target = evidence.target;
    const sides = pageTargetBindings(evidence, intent);
    if (!target || !sides) return null;
    const policies = policyByKey(evidence);
    const governing = policies.get(target.governingPolicyId);
    const parent = target.parentPolicyId ? policies.get(target.parentPolicyId) : undefined;
    const before = linkShareOf(sides.before);
    const after = linkShareOf(sides.after);
    const change = linkShareChange(before, after);
    return {
      kind: 'page-policy',
      pageId: target.pageId,
      path: target.path,
      policyState: { before: sides.stateBefore, after: sides.stateAfter },
      bindings: { before: toWireBindings(sides.before), after: toWireBindings(sides.after) },
      inheritedSource: {
        before: sides.stateBefore === 'inherited' ? sourceOf(governing, evidence) : null,
        after:
          sides.stateAfter === 'inherited'
            ? sourceOf(intent.kind === 'page-policy.inherit' && (target.mode === 'inherit' || target.mode === 'restore-default') ? parent : governing, evidence)
            : null,
      },
      linkShare: { before, after, change, explanation: linkShareExplanation(change, after) },
    };
  }
  if (intent.kind === 'role.create' || intent.kind === 'role.update' || intent.kind === 'role.delete') {
    const attributes = roleAttributes(evidence, intent);
    return {
      kind: 'role',
      roleId: intent.kind === 'role.create' ? intent.generatedRoleId : intent.roleId,
      attributes: { before: attributes.before, after: attributes.after },
    };
  }
  const user = evidence.targetUser?.user;
  if (!user) return null;
  const before = [...user.roleIds].sort();
  const after = (intent.kind === 'membership.add' ? [...new Set([...before, intent.roleId])] : before.filter((id) => id !== intent.roleId)).sort();
  return { kind: 'membership', userId: intent.userId, roleId: intent.roleId, roleIds: { before, after } };
}

// ---------------------------------------------------------------------------------------------
// Manager guard
// ---------------------------------------------------------------------------------------------

export interface ManagerGuardResult {
  /** `NO_ACTIONABLE_MANAGER` blockers: a plan with one of these is never saved. */
  violations: Array<Extract<AccessChangeBlocker, { code: 'NO_ACTIONABLE_MANAGER' }>>;
  alreadyManagerlessPolicyIds: string[];
  /** `null` when the verdict could not be reached (the capture is incomplete or the check does not apply). */
  noActionableManager: boolean | null;
}

export const WITNESS_BEFORE = 'before';
export const WITNESS_AFTER = 'after';
export const witnessKeyBefore = (policyId: string): string => `before:${policyId}`;
export const witnessKeyRemoval = (policyId: string): string => `removal:${policyId}`;

const hasManage = (bindings: readonly CanonicalPageAccessBinding[], key: string): boolean =>
  bindings.some((b) => principalKeyOf(b) === key && b.level === 'manage');

/**
 * Whether the change leaves somebody who can act as manager, judged on captured evidence only; it reads nothing.
 *
 * - `exact-user` (a non-admin's page plan): the governing bindings after the change must name a user with an exact
 *   MANAGE binding who is active. Roles are not counted and no finder runs, so the answer cannot depend on
 *   who is in a Role.
 * - `any` (an admin's plan): the finder results already in the evidence decide, exactly as the execution path does.
 *   A page change needs a witness under the new governing bindings; removing a member needs one under every policy
 *   where the Role holds MANAGE. Policies that were already without a witness and are not made worse are reported,
 *   not refused.
 */
export function assessAccessChangeManagerGuard(evidence: AccessChangeEvidence, intent: AccessChangeIntent, witnessRule: WitnessRule): ManagerGuardResult {
  const none: ManagerGuardResult = { violations: [], alreadyManagerlessPolicyIds: [], noActionableManager: null };
  if (evidence.limit !== null && evidence.limit !== 'unstable') return none;
  const scenario = buildScenario(evidence, intent);
  if (!scenario.hasChanges) return { ...none, noActionableManager: false };
  const policies = policyByKey(evidence);

  if (isPageIntent(intent)) {
    const target = evidence.target;
    const sides = pageTargetBindings(evidence, intent);
    if (!target || !sides) return none;
    const afterPolicyId =
      intent.kind === 'page-policy.replace'
        ? target.mode === 'install'
          ? (target.retainedPolicyId ?? target.governingPolicyId)
          : target.governingPolicyId
        : target.mode === 'restore-default'
          ? target.governingPolicyId
          : (target.parentPolicyId ?? target.governingPolicyId);
    if (witnessRule === 'exact-user') {
      const active = new Set(evidence.activeUserIds);
      const ok = sides.after.some((b) => b.principalType === 'user' && b.level === 'manage' && active.has(b.principalId));
      if (ok) return { violations: [], alreadyManagerlessPolicyIds: [], noActionableManager: false };
      return {
        violations: [{ code: 'NO_ACTIONABLE_MANAGER', reason: 'no-exact-user-manager', policyId: afterPolicyId }],
        alreadyManagerlessPolicyIds: [],
        noActionableManager: true,
      };
    }
    const witnesses = evidence.witnesses;
    if (!witnesses) return none;
    const after = witnesses[WITNESS_AFTER];
    const before = witnesses[WITNESS_BEFORE];
    if (!after || !before) return none;
    if (after.length > 0) {
      return { violations: [], alreadyManagerlessPolicyIds: before.length === 0 ? [target.governingPolicyId] : [], noActionableManager: false };
    }
    return {
      violations: [{ code: 'NO_ACTIONABLE_MANAGER', reason: before.length === 0 ? 'already-managerless' : 'transition', policyId: afterPolicyId }],
      alreadyManagerlessPolicyIds: [],
      noActionableManager: true,
    };
  }

  if (witnessRule === 'exact-user' || (intent.kind !== 'membership.remove' && intent.kind !== 'membership.add')) {
    return { violations: [], alreadyManagerlessPolicyIds: [], noActionableManager: witnessRule === 'exact-user' ? null : false };
  }
  const witnesses = evidence.witnesses;
  if (!witnesses) return none;
  const roleKey = `role:${intent.roleId}`;
  const violations: ManagerGuardResult['violations'] = [];
  const already: string[] = [];
  for (const policy of [...policies.values()].sort((a, b) => (a.policyId < b.policyId ? -1 : 1))) {
    if (!policy.bindings) continue;
    const before = witnesses[witnessKeyBefore(policy.policyId)];
    if (!before) continue;
    if (intent.kind === 'membership.remove' && hasManage(policy.bindings, roleKey)) {
      const removal = witnesses[witnessKeyRemoval(policy.policyId)];
      if (removal && removal.length === 0) {
        violations.push({ code: 'NO_ACTIONABLE_MANAGER', reason: before.length === 0 ? 'already-managerless' : 'transition', policyId: policy.policyId });
        continue;
      }
    }
    if (before.length === 0) already.push(policy.policyId);
  }
  return { violations, alreadyManagerlessPolicyIds: already.sort(), noActionableManager: violations.length > 0 };
}

// ---------------------------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------------------------

export type AccessChangeRisk = z.infer<typeof AccessChangeRiskSchema>;

export interface AccessChangeExpected {
  witnessRule: WitnessRule;
  target: Record<string, unknown>;
}

export interface AccessChangeEvaluation {
  intent: AccessChangeIntent;
  hasChanges: boolean;
  diff: AccessChangeDiff;
  /** The exact impact, as an admin may see it. */
  impact: AccessChangeImpact;
  /** The exact risk, as an admin may see it. */
  risk: AccessChangeRisk;
  /** The expands / contracts a reader who must not see memberships gets (R-5). */
  nonAdminDirection: { expands: boolean; contracts: boolean };
  approvable: boolean;
  expected: AccessChangeExpected;
  guard: ManagerGuardResult;
}

const NULL_COUNTS: AccessChangeImpactCounts = {
  usersLosingRead: null,
  usersGainingRead: null,
  usersLosingManage: null,
  policyUserPairsLosingRead: null,
  policyUserPairsGainingRead: null,
  pageUserPairsLosingRead: null,
  pageUserPairsGainingRead: null,
  governedPageCount: null,
  descendantPageCount: null,
  trashPageCount: null,
  draftPageCount: null,
  retainedChildAnchorCount: null,
  affectedPolicyCount: null,
};

const ZERO_COUNTS: AccessChangeImpactCounts = Object.fromEntries(Object.keys(NULL_COUNTS).map((key) => [key, 0])) as AccessChangeImpactCounts;

interface Aggregates {
  counts: AccessChangeImpactCounts;
  anyIncrease: boolean;
  anyDecrease: boolean;
  tripped: ImpactLimit | null;
}

function aggregate(evidence: AccessChangeEvidence, scenario: Scenario, intent: AccessChangeIntent): Aggregates {
  const { entries, pages, users } = scenario;
  const activeRoles = activeRoleIdsOf(evidence);
  if (intent.kind === 'membership.add' || intent.kind === 'membership.remove') activeRoles.add(intent.roleId);
  const everyoneId = evidence.everyone?.id ?? null;
  const counts: AccessChangeImpactCounts = { ...ZERO_COUNTS };
  if (entries.length * users.length > IMPACT_LIMITS.userPolicyPairs)
    return { counts: NULL_COUNTS, anyIncrease: false, anyDecrease: false, tripped: 'userPolicyPairs' };
  if (pages.length * users.length > IMPACT_LIMITS.userPagePairs)
    return { counts: NULL_COUNTS, anyIncrease: false, anyDecrease: false, tripped: 'userPagePairs' };

  let anyIncrease = false;
  let anyDecrease = false;
  const adjust = scenario.actorAdjust ?? undefined;
  const losingRead = new Set<string>();
  const gainingRead = new Set<string>();
  const losingManage = new Set<string>();
  const actors = users.map((user) => ({
    user,
    before: bindingActorOf(user, activeRoles, everyoneId),
    after: bindingActorOf(user, activeRoles, everyoneId, adjust),
  }));

  for (const { user, before, after } of actors) {
    for (const entry of entries) {
      const l0 = evaluateBindingLevel(before, entry.before, null);
      const l1 = evaluateBindingLevel(after, entry.after, null);
      if (compareLevel(l0, 'read') >= 0 && compareLevel(l1, 'read') < 0) {
        counts.policyUserPairsLosingRead = (counts.policyUserPairsLosingRead ?? 0) + 1;
        losingRead.add(user.userId);
      }
      if (compareLevel(l0, 'read') < 0 && compareLevel(l1, 'read') >= 0) {
        counts.policyUserPairsGainingRead = (counts.policyUserPairsGainingRead ?? 0) + 1;
        gainingRead.add(user.userId);
      }
      if (compareLevel(l0, 'manage') >= 0 && compareLevel(l1, 'manage') < 0) losingManage.add(user.userId);
      const delta = compareLevel(l1, l0);
      if (delta > 0) anyIncrease = true;
      if (delta < 0) anyDecrease = true;
    }
  }

  const entryByPolicy = new Map(entries.map((e) => [e.policyId, e]));
  for (const page of pages) {
    const entry = page.policyId ? entryByPolicy.get(page.policyId) : undefined;
    if (!entry) continue;
    for (const { user, before, after } of actors) {
      // The owner manages their user page's range before and after, whatever the default says.
      if (page.homeOwnerId === user.userId) continue;
      if (isDraftStatusHiddenFrom(page.status, page.creator, user.userId)) continue;
      const l0 = evaluateBindingLevel(before, entry.before, page.pageId);
      const l1 = evaluateBindingLevel(after, entry.after, page.pageId);
      if (compareLevel(l0, 'read') >= 0 && compareLevel(l1, 'read') < 0) counts.pageUserPairsLosingRead = (counts.pageUserPairsLosingRead ?? 0) + 1;
      if (compareLevel(l0, 'read') < 0 && compareLevel(l1, 'read') >= 0) counts.pageUserPairsGainingRead = (counts.pageUserPairsGainingRead ?? 0) + 1;
      const delta = compareLevel(l1, l0);
      if (delta > 0) anyIncrease = true;
      if (delta < 0) anyDecrease = true;
    }
  }

  counts.usersLosingRead = losingRead.size;
  counts.usersGainingRead = gainingRead.size;
  counts.usersLosingManage = losingManage.size;
  counts.governedPageCount = pages.length;
  counts.descendantPageCount = isPageIntent(intent) && evidence.target ? pages.filter((p) => p.pageId !== evidence.target?.pageId).length : pages.length;
  counts.trashPageCount = pages.filter((p) => p.status === 'deleted').length;
  counts.draftPageCount = pages.filter((p) => p.status === 'draft').length;
  counts.retainedChildAnchorCount = evidence.nestedAnchorCount;
  counts.affectedPolicyCount = entries.length;
  return { counts, anyIncrease, anyDecrease, tripped: null };
}

function expectedOf(evidence: AccessChangeEvidence, intent: AccessChangeIntent): AccessChangeExpected {
  const policies = policyByKey(evidence);
  const version = (policyId: string | null) => {
    const policy = policyId ? policies.get(policyId) : undefined;
    return policy ? { policyId: policy.policyId, headRevision: policy.headRevision } : null;
  };
  const target = evidence.target;
  let body: Record<string, unknown> = {};
  if (isPageIntent(intent) && target) {
    body = {
      policy: version(target.governingPolicyId),
      page: { pointer: target.pointer, accessGeneration: target.accessGeneration },
      ...(target.mode !== 'replace' ? { parent: version(target.parentPolicyId ?? target.governingPolicyId) } : {}),
      ...(target.retainedPolicyId && target.retainedReferenced ? { retained: version(target.retainedPolicyId) } : {}),
    };
  } else if (intent.kind === 'role.update' || intent.kind === 'role.delete') {
    body = { stateRevision: evidence.targetRole?.stateRevision ?? null };
  } else if (intent.kind === 'membership.add' || intent.kind === 'membership.remove') {
    body = { stateRevision: evidence.targetRole?.stateRevision ?? null, roleIds: [...(evidence.targetUser?.user.roleIds ?? [])].sort() };
  }
  return { witnessRule: evidence.witnessRule, target: body };
}

const blockerSort = (a: AccessChangeBlocker, b: AccessChangeBlocker): number => {
  const x = canonicalJson(a);
  const y = canonicalJson(b);
  return x < y ? -1 : x > y ? 1 : 0;
};

/** What the execution of the plan would refuse, since a plan is carried out as an administrator and never as a sync. */
function ownershipBlockers(ownership: RoleOwnership | null): AccessChangeBlocker[] {
  const refusal = ownership && ownershipRefusal(ownership, null);
  if (refusal?.code === 'role-owned') return [{ code: 'ROLE_OWNED', provider: refusal.details.provider }];
  if (refusal?.code === 'role-ownership-conflict') return [{ code: 'ROLE_OWNERSHIP_CONFLICT', providers: refusal.details.providers }];
  return [];
}

/** The evaluation as a pure function of evidence. `null` when the evidence does not describe a usable target. */
export function computeAccessChangeEvaluation(evidence: AccessChangeEvidence, intent: AccessChangeIntent, evaluatedAt: Date): AccessChangeEvaluation | null {
  const diff = buildAccessChangeDiff(evidence, intent);
  if (!diff) return null;
  const scenario = buildScenario(evidence, intent);
  const roleOnly = intent.kind === 'role.create' || intent.kind === 'role.update';
  const limit = evidence.limit;
  const known = limit === null || limit === undefined;

  let aggregates: Aggregates = { counts: ZERO_COUNTS, anyIncrease: false, anyDecrease: false, tripped: null };
  if (!roleOnly && scenario.hasChanges) {
    if (!known) aggregates = { counts: NULL_COUNTS, anyIncrease: false, anyDecrease: false, tripped: null };
    else aggregates = aggregate(evidence, scenario, intent);
  }
  const tripped = limit ?? aggregates.tripped;

  const guard = assessAccessChangeManagerGuard(evidence, intent, evidence.witnessRule);
  const blockers: AccessChangeBlocker[] = [];
  if (tripped) blockers.push({ code: 'IMPACT_INCOMPLETE', limit: tripped });
  if (!scenario.hasChanges) blockers.push({ code: 'NO_CHANGES' });
  blockers.push(...guard.violations, ...ownershipBlockers(evidence.targetRoleOwnership));
  blockers.sort(blockerSort);

  let linkChange: LinkShareChange = 'unchanged';
  let beforeBindings: readonly CanonicalPageAccessBinding[] = [];
  let afterBindings: readonly CanonicalPageAccessBinding[] = [];
  if (diff.kind === 'page-policy') {
    linkChange = diff.linkShare.change;
    beforeBindings = diff.bindings.before as CanonicalPageAccessBinding[];
    afterBindings = diff.bindings.after as CanonicalPageAccessBinding[];
  }
  const exactExpands =
    aggregates.anyIncrease || linkChange === 'enabled' || linkChange === 'raised' || overrideLoosenedUnderLink(beforeBindings, afterBindings);
  const exactContracts = aggregates.anyDecrease || linkChange === 'lowered' || linkChange === 'disabled';
  const retainedReuse = !!evidence.target && evidence.target.mode === 'install' && !!evidence.target.retainedPolicyId && evidence.target.retainedReferenced;
  const nonAdminDirection =
    diff.kind === 'page-policy'
      ? computeNonAdminExpandsContracts({ before: beforeBindings, after: afterBindings, linkShare: linkChange, retainedReuse })
      : { expands: false, contracts: false };

  let proposerLosesManage: boolean | null = null;
  if (diff.kind === 'page-policy' && evidence.proposer && evidence.target) {
    const actor = bindingActorOf(evidence.proposer, activeRoleIdsOf(evidence), evidence.everyone?.id ?? null);
    proposerLosesManage = scenario.hasChanges ? evaluateBindingLevel(actor, afterBindings, evidence.target.pageId) !== 'manage' : false;
  }

  const pages = [...evidence.pages].sort((a, b) => (a.pageId < b.pageId ? -1 : 1));
  const display = pages.filter((p) => p.policyId !== null).slice(0, IMPACT_DISPLAY_PAGES);
  const complete = tripped === null;
  const impact: AccessChangeImpact = {
    complete,
    truncated: tripped !== null && tripped !== 'unstable',
    unstable: tripped === 'unstable',
    evaluatedAt: evaluatedAt.toISOString(),
    limits: { ...IMPACT_LIMITS },
    counts: complete ? aggregates.counts : NULL_COUNTS,
    countsVisibility: 'admin',
    blockers,
    pages: display.map((p) => ({ pageId: p.pageId, path: p.path })),
    hiddenCount: 0,
    displayTruncated: pages.length > IMPACT_DISPLAY_PAGES,
    alreadyManagerlessPolicyIds: guard.alreadyManagerlessPolicyIds,
  };
  const risk: AccessChangeRisk = {
    expands: complete ? exactExpands : nonAdminDirection.expands,
    contracts: complete ? exactContracts : nonAdminDirection.contracts,
    changesInheritance: diff.kind === 'page-policy' && diff.policyState.before !== diff.policyState.after,
    proposerLosesManage,
    approverLosesManage: null,
    noActionableManager: guard.noActionableManager,
  };
  const approvable = blockers.length === 0 && complete;
  return { intent, hasChanges: scenario.hasChanges, diff, impact, risk, nonAdminDirection, approvable, expected: expectedOf(evidence, intent), guard };
}

// ---------------------------------------------------------------------------------------------
// Comparison projection
// ---------------------------------------------------------------------------------------------

export const stripPaths = (diff: AccessChangeDiff): unknown => {
  if (diff.kind === 'role') return { ...diff, roleId: undefined };
  if (diff.kind !== 'page-policy') return diff;
  const source = (s: AccessChangeInheritedSource | null) => (s ? { policyId: s.policyId, kind: s.kind } : null);
  return { ...diff, path: undefined, inheritedSource: { before: source(diff.inheritedSource.before), after: source(diff.inheritedSource.after) } };
};

/**
 * What two evaluations of one plan are compared on, for the reader class `witnessRule` names. It leaves out times,
 * names and paths, a generated Role id, and what is shown per reader (proposer / approver loses manage). For a
 * non-admin plan the counts are null and expands / contracts are the membership-blind ones, so a change to what the
 * proposer was never shown cannot make two evaluations differ.
 */
export function comparisonProjection(evaluation: AccessChangeEvaluation, witnessRule: WitnessRule) {
  const adminView = witnessRule === 'any';
  const { impact, risk } = evaluation;
  return {
    command: evaluation.intent.kind === 'role.create' ? { ...evaluation.intent, generatedRoleId: undefined } : evaluation.intent,
    diff: stripPaths(evaluation.diff),
    impact: {
      complete: impact.complete,
      truncated: impact.truncated,
      unstable: impact.unstable,
      counts: adminView ? impact.counts : NULL_COUNTS,
      countsVisibility: adminView ? 'admin' : 'admin-only',
      blockers: impact.blockers,
      alreadyManagerlessPolicyIds: impact.alreadyManagerlessPolicyIds,
    },
    risk: {
      expands: adminView ? risk.expands : evaluation.nonAdminDirection.expands,
      contracts: adminView ? risk.contracts : evaluation.nonAdminDirection.contracts,
      changesInheritance: risk.changesInheritance,
      noActionableManager: risk.noActionableManager,
    },
    approvable: evaluation.approvable,
    expected: evaluation.expected,
  };
}

export const comparisonKey = (evaluation: AccessChangeEvaluation, witnessRule: WitnessRule): string =>
  canonicalJson(comparisonProjection(evaluation, witnessRule));

/** The comparison projection without the counts, which change as Pages and members are added under the target. */
const proposalKey = (evaluation: AccessChangeEvaluation, witnessRule: WitnessRule): string => {
  const { impact, ...rest } = comparisonProjection(evaluation, witnessRule);
  const { counts: _counts, ...shown } = impact;
  return canonicalJson({ ...rest, impact: shown });
};

/**
 * R-7 "re-evaluation match": a stored proposal and a fresh evaluation are the same when their comparison projections,
 * counts aside, are equal. A fresh evaluation that now breaks the manager guard is told apart from a plain difference. Both sides
 * are projected for the stored plan's `witnessRule`, never for whoever happens to be looking.
 */
export function compareAccessChangeEvidence(
  stored: { witnessRule: WitnessRule; evaluation: AccessChangeEvaluation },
  reevaluation: AccessChangeEvaluation,
): 'same' | 'manager-guard' | 'different' {
  if (reevaluation.guard.violations.length > 0 && stored.evaluation.guard.violations.length === 0) return 'manager-guard';
  return proposalKey(stored.evaluation, stored.witnessRule) === proposalKey(reevaluation, stored.witnessRule) ? 'same' : 'different';
}

// ---------------------------------------------------------------------------------------------
// Evaluation slot
// ---------------------------------------------------------------------------------------------

let evaluating = false;

/** The one evaluation a process runs at a time. There is no queue: a second caller is told to retry. */
export function acquireImpactEvaluationSlot(): (() => void) | null {
  if (evaluating) return null;
  evaluating = true;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    evaluating = false;
  };
}

// ---------------------------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------------------------

export type CaptureEvidenceOutcome =
  | { kind: 'ok'; evidence: AccessChangeEvidence }
  | { kind: 'not-found' }
  | { kind: 'target-unavailable' }
  | { kind: 'unavailable' }
  | { kind: 'forbidden' }
  | { kind: 'region-incomplete'; limit: ImpactLimit }
  | { kind: 'invalid-bindings'; errors: Array<{ index: number; code: BindingValidationErrorCode | 'limit-exceeded' }> };

interface CaptureInput {
  crowi: Crowi;
  intent: AccessChangeIntent;
  proposerId: Types.ObjectId;
  witnessRule: WitnessRule;
  budget: CaptureBudget;
  /** Capture A runs the finder and the structural check; capture B only re-reads what A read. */
  primary: boolean;
}

const roleEvidence = (role: RoleSnapshot): EvidenceRole => ({
  id: hex(role._id),
  stateRevision: role.stateRevision ? hex(role.stateRevision) : null,
  displayName: role.displayName,
  description: role.description === '' ? null : role.description,
  color: role.color,
  order: role.order,
  normalizedName: role.normalizedName,
  protected: role.protected,
  implicitAll: role.membership === 'implicit-all',
});

const pageEvidence = (page: CapturedPage): EvidencePage => ({
  pageId: hex(page.pageId),
  path: page.path,
  status: page.status,
  creator: page.creator ? hex(page.creator) : null,
  accessGeneration: page.accessGeneration,
  policyId: page.policyId ? hex(page.policyId) : null,
  transitioning: page.transitioning,
});

const userEvidence = (user: CapturedActiveUser): EvidenceUser => ({
  userId: hex(user.userId),
  generation: user.generation,
  roleIds: user.roleIds,
  claimPageIds: user.claimPageIds,
});

const sortById = <T extends { pageId?: string; userId?: string; id?: string; policyId?: string | null }>(items: T[]): T[] =>
  items.sort((a, b) => {
    const x = a.pageId ?? a.userId ?? a.id ?? a.policyId ?? '';
    const y = b.pageId ?? b.userId ?? b.id ?? b.policyId ?? '';
    return x < y ? -1 : x > y ? 1 : 0;
  });

const emptyEvidence = (input: CaptureInput): AccessChangeEvidence => {
  const authority = readRequestAuthority(input.crowi);
  return {
    witnessRule: input.witnessRule,
    proposerId: hex(input.proposerId),
    authority: { mode: authority.mode, version: authority.version },
    everyone: null,
    roles: [],
    activeUserIds: [],
    proposer: null,
    target: null,
    targetRole: null,
    targetUser: null,
    targetRoleOwnership: null,
    policies: [],
    pages: [],
    users: null,
    nestedAnchorCount: 0,
    witnesses: null,
    limit: null,
    scanned: false,
  };
};

/** The ancestor policy a Page would inherit from: the nearest real anchor above it, else the root. */
async function captureParentPolicy(
  crowi: Crowi,
  budget: CaptureBudget,
  page: { pageId: Types.ObjectId; path: string },
): Promise<{ kind: 'ok'; head: PolicySnapshotHead } | { kind: 'unavailable' }> {
  const candidates = anchorCandidatePaths(page.path);
  if (candidates.length > 0) {
    const maxTimeMS = readBudgetMaxTimeMs(budget);
    const rows = await guarded(
      'page',
      async () => {
        const cursor = crowi.model('Page').collection.find(
          { path: { $in: candidates } },
          {
            projection: { _id: 1, path: 1, redirectTo: 1, status: 1, effectiveAccessPolicyId: 1, 'accessPolicyTransition.kind': 1 },
            readPreference: 'primary',
            maxTimeMS,
          },
        );
        try {
          return (await cursor.toArray()) as Array<Record<string, unknown>>;
        } finally {
          await cursor.close();
        }
      },
      budget,
    );
    const ancestors = rows
      .filter(
        (row) =>
          (row._id as Types.ObjectId).toHexString() !== page.pageId.toHexString() &&
          (row.redirectTo === undefined || row.redirectTo === null) &&
          row.status !== STATUS_DELETED &&
          !((row.accessPolicyTransition as { kind?: unknown } | null | undefined)?.kind === CREATION_MARKER_KIND) &&
          isObjectId(row.effectiveAccessPolicyId),
      )
      .sort((a, b) => candidates.indexOf(a.path as string) - candidates.indexOf(b.path as string));
    for (const row of ancestors) {
      const head = await readCurrentPolicy(crowi, row.effectiveAccessPolicyId as Types.ObjectId, budget);
      if (!head) return { kind: 'unavailable' };
      if (head.anchorPageId?.equals(row._id as Types.ObjectId)) return { kind: 'ok', head };
    }
  }
  const root = await readPolicyByScope(crowi, { kind: 'root' }, budget);
  return root ? { kind: 'ok', head: root } : { kind: 'unavailable' };
}

const outermostCount = (rootPath: string, anchors: ReadonlyArray<{ path: string }>): number => {
  const anchorPaths = new Set([rootPath, ...anchors.map((a) => a.path)]);
  return anchors.filter((a) => !anchors.some((other) => anchorCovers(a.path, other.path, anchorPaths))).length;
};

/**
 * One capture of everything the command's evaluation reads, in the order R-3 / R-8 (g) needs: the target and the
 * region first (so the structural MANAGE check can refuse before the costly scans), then principals, users, pages
 * and, for an admin's plan, the finder results. Anything a limit or the deadline stops is recorded as the evidence's
 * `limit` and the later stages are skipped; nothing unread is guessed. All reads go to the primary.
 */
export async function captureAccessChangeEvidence(input: CaptureInput): Promise<CaptureEvidenceOutcome> {
  const ev = emptyEvidence(input);
  try {
    return await captureStages(input, ev);
  } catch (err) {
    if (err instanceof AuthorizationReadBudgetExceededError) {
      ev.limit ??= 'deadline';
      return { kind: 'ok', evidence: finishEvidence(ev) };
    }
    if (err instanceof SnapshotIntegrityError) {
      ev.limit ??= 'unstable';
      return { kind: 'ok', evidence: finishEvidence(ev) };
    }
    if (err instanceof PageEvidenceMalformedError) return { kind: 'target-unavailable' };
    throw err;
  }
}

function finishEvidence(ev: AccessChangeEvidence): AccessChangeEvidence {
  sortById(ev.policies);
  sortById(ev.pages);
  sortById(ev.roles);
  ev.activeUserIds = [...new Set(ev.activeUserIds)].sort();
  if (ev.users) sortById(ev.users);
  return ev;
}

const trip = (ev: AccessChangeEvidence, limit: ImpactLimit): void => {
  ev.limit ??= limit;
};

/** Read the active Roles and users among the named principals into the evidence (chunks of 256). */
async function loadPrincipals(input: CaptureInput, ev: AccessChangeEvidence, ids: { roleIds: Iterable<string>; userIds: Iterable<string> }): Promise<void> {
  const roleIds = [...new Set(ids.roleIds)].map((id) => new Types.ObjectId(id));
  const userIds = [...new Set(ids.userIds)].map((id) => new Types.ObjectId(id));
  const rounds = Math.max(1, Math.ceil(Math.max(roleIds.length, userIds.length) / PRINCIPAL_BATCH));
  for (let i = 0; i < rounds; i++) {
    const read = await captureBoundPrincipals(input.crowi, {
      userIds: userIds.slice(i * PRINCIPAL_BATCH, (i + 1) * PRINCIPAL_BATCH),
      roleIds: roleIds.slice(i * PRINCIPAL_BATCH, (i + 1) * PRINCIPAL_BATCH),
      budget: input.budget,
    });
    if ('incomplete' in read) return trip(ev, read.incomplete);
    const { principals } = read;
    if (principals.everyone) ev.everyone = roleEvidence(principals.everyone);
    for (const role of principals.activeRoles) if (!ev.roles.some((r) => r.id === hex(role._id))) ev.roles.push(roleEvidence(role));
    ev.activeUserIds.push(...principals.activeUserIds);
  }
}

const rolesAndUsersOf = (bindings: readonly CanonicalPageAccessBinding[]) => ({
  roleIds: bindings.filter((b) => b.principalType === 'role').map((b) => b.principalId),
  userIds: bindings.filter((b) => b.principalType === 'user').map((b) => b.principalId),
});

/** Add the heads' verified bindings to the evidence; an unverifiable snapshot leaves `bindings: null`. Returns false when the read stopped. */
async function addPolicies(input: CaptureInput, ev: AccessChangeEvidence, heads: readonly PolicySnapshotHead[]): Promise<boolean> {
  const fresh = heads.filter((head, i) => !ev.policies.some((p) => p.policyId === hex(head._id)) && heads.findIndex((h) => h._id.equals(head._id)) === i);
  if (fresh.length === 0) return true;
  const read = await captureVerifiedBindings(input.crowi, { heads: fresh, budget: input.budget });
  if ('incomplete' in read) {
    trip(ev, read.incomplete);
    return false;
  }
  const marked = fresh.some(isFollowsDefaultHead) ? await captureDefaultBindings(input, ev) : null;
  for (const head of fresh) {
    const entry = read.bindings.get(verifiedBindingsKey(head));
    const owner = followsDefaultOwnerOf(head);
    let bindings = entry?.kind === 'ok' ? entry.bindings.map((b) => ({ ...b })) : null;
    if (isFollowsDefaultHead(head)) bindings = bindings && owner && marked ? composeWithDefault(marked, owner).map((b) => ({ ...b })) : null;
    ev.policies.push({
      policyId: hex(head._id),
      headRevision: head.headRevision,
      epoch: head.authorizationEpoch,
      anchorPageId: head.anchorPageId ? hex(head.anchorPageId) : null,
      anchorPath: null,
      bindings,
      ...(owner ? { followsDefault: { ownerId: owner } } : {}),
    });
  }
  return true;
}

/** The root's bindings the marked policies are composed from, recording the head they were read at. `null` when unreadable. */
async function captureDefaultBindings(input: CaptureInput, ev: AccessChangeEvidence): Promise<readonly CanonicalPageAccessBinding[] | null> {
  const root = await readPolicyByScope(input.crowi, { kind: 'root' }, input.budget);
  if (!root) return null;
  ev.defaultPolicy = { policyId: hex(root._id), headRevision: root.headRevision, epoch: root.authorizationEpoch };
  const read = await captureVerifiedBindings(input.crowi, { heads: [root], budget: input.budget });
  if ('incomplete' in read) {
    trip(ev, read.incomplete);
    return null;
  }
  const entry = read.bindings.get(verifiedBindingsKey(root));
  return entry?.kind === 'ok' ? entry.bindings : null;
}

async function fillAnchorPaths(input: CaptureInput, ev: AccessChangeEvidence): Promise<void> {
  const anchored = ev.policies.filter((p) => p.anchorPageId !== null);
  if (anchored.length === 0) return;
  const read = await captureAnchorPages(input.crowi, { ids: anchored.map((p) => new Types.ObjectId(p.anchorPageId as string)), budget: input.budget });
  if (read.incomplete) return trip(ev, read.incomplete);
  const byId = new Map(read.items.map((page) => [hex(page.pageId), page.path]));
  for (const policy of anchored) policy.anchorPath = byId.get(policy.anchorPageId as string) ?? null;
}

async function captureStages(input: CaptureInput, ev: AccessChangeEvidence): Promise<CaptureEvidenceOutcome> {
  const { crowi, intent, budget } = input;
  const proposer = await captureUserState(crowi, { userId: input.proposerId, budget });
  if (typeof proposer === 'string') {
    trip(ev, proposer);
    return { kind: 'ok', evidence: finishEvidence(ev) };
  }
  ev.proposer = userEvidence(proposer);
  if (isPageIntent(intent)) return capturePageStages(input, ev, intent);
  return captureRoleStages(input, ev, intent);
}

async function capturePageStages(
  input: CaptureInput,
  ev: AccessChangeEvidence,
  intent: Extract<AccessChangeIntent, { kind: 'page-policy.replace' | 'page-policy.inherit' }>,
): Promise<CaptureEvidenceOutcome> {
  const { crowi, budget } = input;
  const pageId = new Types.ObjectId(intent.pageId);
  const page = await loadRawPageVersionEvidence(crowi, pageId);
  if (!page || page.redirectTo !== null || !page.effectiveAccessPolicyId || isTopPagePath(page.path)) return { kind: 'target-unavailable' };
  const governing = await readCurrentPolicy(crowi, page.effectiveAccessPolicyId, budget);
  if (!governing) return { kind: 'target-unavailable' };
  const own = !!governing.anchorPageId?.equals(pageId);
  const marked = isFollowsDefaultHead(governing);
  let homeOwner = await resolveUserHomeOwner(crowi, page.path);
  if (
    homeOwner &&
    intent.kind === 'page-policy.replace' &&
    (await isPreviousOwnersPage(crowi, { pageId, path: page.path, ownHead: own ? governing : null, ownerId: homeOwner }))
  ) {
    homeOwner = null;
  }
  let mode: EvidenceTarget['mode'];
  if (intent.kind === 'page-policy.replace') mode = !own ? 'install' : marked ? 'individualize' : 'replace';
  else if (!own || marked) mode = 'noop';
  else mode = homeOwner && isUserHomePagePath(page.path) ? 'restore-default' : 'inherit';
  const target: EvidenceTarget = {
    pageId: hex(pageId),
    path: page.path,
    status: page.status,
    creator: page.creator ? hex(page.creator) : null,
    accessGeneration: page.accessGeneration,
    pointer: hex(page.effectiveAccessPolicyId),
    transitioning: page.accessPolicyTransition !== null,
    mode,
    governingPolicyId: hex(governing._id),
    parentPolicyId: null,
    retainedPolicyId: null,
    retainedReferenced: false,
    ...(homeOwner ? { homeOwnerId: hex(homeOwner) } : {}),
  };
  ev.target = target;
  const heads: PolicySnapshotHead[] = [governing];

  let parent: PolicySnapshotHead | null = null;
  if (mode === 'inherit' || mode === 'restore-default') {
    const found = await captureParentPolicy(crowi, budget, { pageId, path: page.path });
    if (found.kind === 'unavailable') return { kind: 'unavailable' };
    parent = found.head;
    target.parentPolicyId = hex(parent._id);
    heads.push(parent);
  }
  let retained: PolicySnapshotHead | null = null;
  if (mode === 'install') {
    retained = await readPolicyByScope(crowi, { kind: 'page', anchorPageId: pageId }, budget);
    if (retained) {
      target.retainedPolicyId = hex(retained._id);
      const references = await capturePolicyReferences(crowi, { policyId: retained._id, after: null, limit: 1, budget });
      if (references.incomplete) return { kind: 'region-incomplete', limit: references.incomplete };
      target.retainedReferenced = references.items.length > 0;
      if (target.retainedReferenced) heads.push(retained);
    }
  }

  // The proposer's own principals decide the structural check, so the bindings they are judged under are read first.
  const regionMode = mode === 'install' || mode === 'inherit';
  let memberPages: EvidencePage[] = [];
  if (regionMode) {
    const region = await captureRegion(crowi, { rootPath: page.path, rootPageId: pageId, after: null, limit: IMPACT_LIMITS.pages, budget });
    if (region.limitExceeded) return { kind: 'region-incomplete', limit: 'pages' };
    if (region.incomplete) return { kind: 'region-incomplete', limit: region.incomplete };
    ev.nestedAnchorCount = outermostCount(page.path, region.nestedAnchors);
    const realIds = region.items.filter((m) => m.kind === 'page').map((m) => m._id);
    const captured = await captureAnchorPages(crowi, { ids: realIds, budget });
    if (captured.incomplete) return { kind: 'region-incomplete', limit: captured.incomplete };
    memberPages = captured.items.filter((p) => !p.isStub && !p.transitioning).map(pageEvidence);
    const memberPolicyIds = [...new Set(memberPages.map((p) => p.policyId).filter((id): id is string => id !== null))];
    if (memberPolicyIds.length + heads.length > IMPACT_LIMITS.policies) return { kind: 'region-incomplete', limit: 'policies' };
    for (const id of memberPolicyIds) {
      const head = heads.find((h) => hex(h._id) === id) ?? (await readCurrentPolicy(crowi, new Types.ObjectId(id), budget));
      if (!head) return { kind: 'region-incomplete', limit: 'unstable' };
      heads.push(head);
    }
    ev.pages = memberPages;
  }
  if (!(await addPolicies(input, ev, heads)))
    return regionMode ? { kind: 'region-incomplete', limit: ev.limit ?? 'deadline' } : { kind: 'ok', evidence: finishEvidence(ev) };
  if (regionMode && ev.policies.some((p) => p.bindings === null)) return { kind: 'region-incomplete', limit: 'unstable' };

  const all = ev.policies.flatMap((p) => p.bindings ?? []);
  const newBindings = intent.kind === 'page-policy.replace' ? ownedBindings(intent.bindings, target.homeOwnerId) : [];
  if (newBindings.length > MAX_BINDINGS_PER_POLICY) return { kind: 'invalid-bindings', errors: [{ index: MAX_BINDINGS_PER_POLICY, code: 'limit-exceeded' }] };
  const named = rolesAndUsersOf([...all, ...newBindings]);
  await loadPrincipals(input, ev, { roleIds: [...named.roleIds, ...(ev.proposer?.roleIds ?? [])], userIds: named.userIds });
  if (ev.limit && regionMode) return { kind: 'region-incomplete', limit: ev.limit };

  if (input.primary && regionMode) {
    const structural = authorizeStructuralFromEvidence(ev);
    if (structural === 'forbidden') return { kind: 'forbidden' };
    if (structural === 'unavailable') return { kind: 'region-incomplete', limit: 'unstable' };
  }
  if (intent.kind === 'page-policy.replace') {
    if (!ev.everyone) return { kind: 'unavailable' };
    // The server's own binding for the range's owner is not held to the active-user check.
    const errors = validateBindingsAgainstEvidence(
      intent.requested.filter(({ binding }) => !(binding.principalType === 'user' && binding.principalId === target.homeOwnerId)),
      ev,
    );
    if (errors.length > 0) return { kind: 'invalid-bindings', errors };
  }
  if (ev.limit) return { kind: 'ok', evidence: finishEvidence(ev) };

  await fillAnchorPaths(input, ev);
  const scenario = buildScenario(ev, intent);
  ev.scanned = scenario.hasChanges && mode !== 'noop';
  if (!ev.scanned) return { kind: 'ok', evidence: finishEvidence(ev) };

  if (mode === 'replace' || mode === 'individualize' || mode === 'restore-default') {
    const references = await capturePolicyReferences(crowi, { policyId: governing._id, after: null, limit: IMPACT_LIMITS.pages, budget });
    if (references.limitExceeded) trip(ev, 'pages');
    else if (references.incomplete) trip(ev, references.incomplete);
    else ev.pages = references.items.filter((p) => !p.isStub && !p.transitioning).map(pageEvidence);
    if (!ev.limit) {
      const nested: Array<{ path: string }> = [];
      let after: Types.ObjectId | null = null;
      for (;;) {
        const batch = await captureNestedAnchors(crowi, { rootPath: page.path, rootPageId: pageId, after, limit: IMPACT_LIMITS.pages, budget });
        nested.push(...batch.items);
        if (batch.limitExceeded) trip(ev, 'pages');
        if (batch.incomplete) trip(ev, batch.incomplete);
        if (batch.limitExceeded || batch.incomplete || !batch.next) break;
        after = batch.next;
      }
      ev.nestedAnchorCount = outermostCount(page.path, nested);
    }
  }
  if (ev.limit) return { kind: 'ok', evidence: finishEvidence(ev) };

  const users = await captureActiveUsers(crowi, { after: null, limit: IMPACT_LIMITS.activeUsers, budget });
  if (users.limitExceeded) trip(ev, 'activeUsers');
  else if (users.incomplete) trip(ev, users.incomplete);
  else ev.users = users.items.map(userEvidence);
  if (ev.limit) return { kind: 'ok', evidence: finishEvidence(ev) };

  if (input.primary && input.witnessRule === 'any') {
    const sides = pageTargetBindings(ev, intent);
    if (sides) {
      const requests: WitnessRequest[] = [
        { key: WITNESS_BEFORE, bindings: sides.before },
        { key: WITNESS_AFTER, bindings: sides.after },
      ];
      const read = await captureManagerWitnesses(crowi, { requests, budget });
      if ('incomplete' in read) trip(ev, read.incomplete);
      else ev.witnesses = Object.fromEntries([...read.witnesses].map(([key, managers]) => [key, managers.map(String)]));
    }
  }
  return { kind: 'ok', evidence: finishEvidence(ev) };
}

async function captureRoleStages(
  input: CaptureInput,
  ev: AccessChangeEvidence,
  intent: Exclude<AccessChangeIntent, { kind: 'page-policy.replace' | 'page-policy.inherit' }>,
): Promise<CaptureEvidenceOutcome> {
  const { crowi, budget } = input;
  if (intent.kind === 'role.create') return { kind: 'ok', evidence: finishEvidence(ev) };

  const roleId = new Types.ObjectId(intent.roleId);
  const found = await readActiveRoles(crowi, { ids: [roleId], limit: 1 }, budget);
  if (found.items.length === 0) return { kind: 'not-found' };
  ev.targetRole = roleEvidence(found.items[0]);
  ev.roles.push(ev.targetRole);
  if (intent.kind === 'role.update') return { kind: 'ok', evidence: finishEvidence(ev) };

  if (intent.kind === 'membership.add' || intent.kind === 'membership.remove') {
    ev.targetRoleOwnership = await readRoleOwnership(crowi, roleId);
    const userId = new Types.ObjectId(intent.userId);
    const row = await readUserRowPrimary(crowi, userId);
    if (!row) return { kind: 'not-found' };
    const state = await captureUserState(crowi, { userId, budget });
    if (typeof state === 'string') {
      trip(ev, state);
      return { kind: 'ok', evidence: finishEvidence(ev) };
    }
    await loadPrincipals(input, ev, { roleIds: [], userIds: [intent.userId] });
    ev.targetUser = { user: userEvidence(state), status: row.status, active: ev.activeUserIds.includes(intent.userId) };
    const had = state.roleIds.includes(intent.roleId);
    if (intent.kind === 'membership.add' ? had : !had) return { kind: 'ok', evidence: finishEvidence(ev) };
  }
  ev.scanned = true;

  const heads = await captureHeadsByPrincipal(input, ev, `role:${hex(roleId)}` as PrincipalKey, IMPACT_LIMITS.policies, 'policies');
  if (!heads) return { kind: 'ok', evidence: finishEvidence(ev) };
  if (!(await addPolicies(input, ev, heads))) return { kind: 'ok', evidence: finishEvidence(ev) };
  if (ev.policies.some((p) => p.bindings === null)) {
    trip(ev, 'unstable');
    return { kind: 'ok', evidence: finishEvidence(ev) };
  }
  await loadPrincipals(input, ev, {
    roleIds: [...rolesAndUsersOf(ev.policies.flatMap((p) => p.bindings ?? [])).roleIds, ...(ev.proposer?.roleIds ?? [])],
    userIds: [],
  });
  if (ev.limit) return { kind: 'ok', evidence: finishEvidence(ev) };

  const pages = new Map<string, EvidencePage>();
  for (const policy of ev.policies) {
    const references = await capturePolicyReferences(crowi, {
      policyId: new Types.ObjectId(policy.policyId),
      after: null,
      limit: IMPACT_LIMITS.pages + 1 - pages.size,
      budget,
    });
    if (references.limitExceeded) trip(ev, 'pages');
    else if (references.incomplete) trip(ev, references.incomplete);
    for (const reference of references.items) if (!reference.isStub && !reference.transitioning) pages.set(hex(reference.pageId), pageEvidence(reference));
    if (pages.size > IMPACT_LIMITS.pages) trip(ev, 'pages');
    if (ev.limit) return { kind: 'ok', evidence: finishEvidence(ev) };
  }
  if (!(await addDefaultFollowingPages(input, ev, heads, pages))) return { kind: 'ok', evidence: finishEvidence(ev) };
  ev.pages = [...pages.values()];

  if (intent.kind === 'role.delete') {
    const users = await captureActiveUsers(crowi, { after: null, limit: IMPACT_LIMITS.activeUsers, budget });
    if (users.limitExceeded) trip(ev, 'activeUsers');
    else if (users.incomplete) trip(ev, users.incomplete);
    else ev.users = users.items.map(userEvidence);
    return { kind: 'ok', evidence: finishEvidence(ev) };
  }

  if (input.primary && input.witnessRule === 'any') {
    const requests: WitnessRequest[] = [];
    for (const policy of ev.policies) {
      if (!policy.bindings) continue;
      requests.push({ key: witnessKeyBefore(policy.policyId), bindings: policy.bindings });
      if (intent.kind === 'membership.remove' && hasManage(policy.bindings, `role:${intent.roleId}`)) {
        requests.push({
          key: witnessKeyRemoval(policy.policyId),
          bindings: policy.bindings,
          virtualRemoval: { roleId, userId: new Types.ObjectId(intent.userId) },
        });
      }
    }
    const read = await captureManagerWitnesses(crowi, { requests, budget });
    if ('incomplete' in read) trip(ev, read.incomplete);
    else ev.witnesses = Object.fromEntries([...read.witnesses].map(([key, managers]) => [key, managers.map(String)]));
  }
  return { kind: 'ok', evidence: finishEvidence(ev) };
}

/**
 * When the root names the Role, its change reaches the Pages under the "follows the default" policies too. They are
 * counted as Pages of the root's policy with their owner always managing them, and add no policy of their own.
 * Returns false when a limit stopped the read.
 */
async function addDefaultFollowingPages(
  input: CaptureInput,
  ev: AccessChangeEvidence,
  heads: readonly PolicySnapshotHead[],
  pages: Map<string, EvidencePage>,
): Promise<boolean> {
  const root = heads.find((head) => head.scopeKey === 'root');
  if (!root) return true;
  const marked = await captureHeadsByPrincipal(input, ev, FOLLOWS_DEFAULT_KEY, IMPACT_LIMITS.pages, 'pages');
  if (!marked || ev.limit) return false;
  if (marked.length === 0) return true;
  ev.defaultPolicy = { policyId: hex(root._id), headRevision: root.headRevision, epoch: root.authorizationEpoch };
  const owners = new Map<string, string>();
  for (const head of marked) {
    const owner = followsDefaultOwnerOf(head);
    if (!owner) {
      trip(ev, 'unstable');
      return false;
    }
    owners.set(hex(head._id), owner);
  }
  const references = await capturePolicyReferences(input.crowi, {
    policyId: marked.map((head) => head._id),
    after: null,
    limit: IMPACT_LIMITS.pages + 1 - pages.size,
    budget: input.budget,
  });
  if (references.limitExceeded) trip(ev, 'pages');
  else if (references.incomplete) trip(ev, references.incomplete);
  for (const reference of references.items) {
    if (reference.isStub || reference.transitioning) continue;
    const page = pageEvidence(reference);
    pages.set(page.pageId, { ...page, policyId: hex(root._id), homeOwnerId: owners.get(page.policyId as string) as string });
  }
  if (pages.size > IMPACT_LIMITS.pages) trip(ev, 'pages');
  return !ev.limit;
}

/** Every current policy head naming the principal key, walked to the end; more than `limit` is a limit, not a guess. */
async function captureHeadsByPrincipal(
  input: CaptureInput,
  ev: AccessChangeEvidence,
  principalKey: PrincipalKey,
  limit: number,
  limitName: ImpactLimit,
): Promise<PolicySnapshotHead[] | null> {
  const heads: PolicySnapshotHead[] = [];
  let after: Types.ObjectId | null = null;
  for (;;) {
    const page = await capturePolicyHeads(input.crowi, { principalKeys: [principalKey], after, limit, budget: input.budget });
    heads.push(...page.items);
    if (page.limitExceeded) {
      trip(ev, limitName);
      return null;
    }
    if (page.incomplete) {
      trip(ev, page.incomplete);
      return null;
    }
    if (!page.next) return heads;
    after = page.next;
  }
}

// ---------------------------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------------------------

export type EvaluateAccessChangeOutcome =
  | { kind: 'evaluated'; evaluation: AccessChangeEvaluation; evidence: AccessChangeEvidence }
  | { kind: 'busy' }
  | Exclude<CaptureEvidenceOutcome, { kind: 'ok' }>;

export type EvaluateInput = { intent: AccessChangeIntent; proposerId: Types.ObjectId; witnessRule: WitnessRule; now?: Date; signal?: AbortSignal };

/**
 * Run `fn` while holding the process's one evaluation slot. A holder already in the slot makes this `busy` without
 * calling `fn`; the slot is released whether `fn` returns or throws.
 */
export async function withImpactEvaluationSlot<T>(fn: () => Promise<T>): Promise<T | { kind: 'busy' }> {
  const release = acquireImpactEvaluationSlot();
  if (!release) return { kind: 'busy' };
  try {
    return await fn();
  } finally {
    release();
  }
}

/** The evaluation itself, for a caller that already holds the slot (it never touches it). */
export async function evaluateAccessChangeImpactInSlot(crowi: Crowi, input: EvaluateInput): Promise<Exclude<EvaluateAccessChangeOutcome, { kind: 'busy' }>> {
  const started = Date.now();
  const newBudget = () =>
    newCaptureBudget({
      deadline: started + IMPACT_DEADLINE_MS,
      signal: input.signal,
      maxTimeMS: IMPACT_QUERY_MAX_TIME_MS,
      remainingBytes: IMPACT_EVIDENCE_BYTES,
    });
  const base = { crowi, intent: input.intent, proposerId: input.proposerId, witnessRule: input.witnessRule };
  const a = await captureAccessChangeEvidence({ ...base, budget: newBudget(), primary: true });
  if (a.kind !== 'ok') return a;
  const evidence = a.evidence;
  if (evidence.limit === null) {
    const b = await captureAccessChangeEvidence({ ...base, budget: newBudget(), primary: false });
    if (b.kind !== 'ok' || b.evidence.limit !== null || evidenceStabilityKey(b.evidence) !== evidenceStabilityKey(evidence)) evidence.limit = 'unstable';
  }
  const evaluation = computeAccessChangeEvaluation(evidence, input.intent, input.now ?? new Date());
  if (!evaluation) return { kind: 'target-unavailable' };
  return { kind: 'evaluated', evaluation, evidence };
}

/**
 * Evaluate one command. A process runs one evaluation at a time (no queue). Capture A reads the world and may refuse
 * (structural MANAGE, unusable principals); the result is computed from A alone; capture B re-reads the same
 * predicates without the finder, and any difference makes the result `unstable`, never a blend of the two.
 */
export async function evaluateAccessChangeImpact(crowi: Crowi, input: EvaluateInput): Promise<EvaluateAccessChangeOutcome> {
  return withImpactEvaluationSlot(() => evaluateAccessChangeImpactInSlot(crowi, input));
}
