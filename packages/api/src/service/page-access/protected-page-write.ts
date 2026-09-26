import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { nullOrValue, type RawFieldEvidence } from 'src/models/access-components';
import { AuthorizationModelOperationalError, sameIdOrValue } from 'src/models/authorization-model-support';
import { objectIdHex } from 'src/models/page-access-canonical';
import { readCurrentPolicy } from 'src/models/page-access-policy';
import { readSnapshotManifest } from 'src/models/page-access-snapshot-manifest';
import type { PagePermissionLevel } from 'src/models/page-permission-level';
import { readActiveRoles } from 'src/models/role';
import { readUserAuthorizationState } from 'src/models/user-authorization-state';
import { PAGE_CONTENT_COMMAND_PROFILES, type PageContentCommandId } from './page-write-registry';
import {
  type AccessVector,
  type AuthorizationPageSnapshot,
  AuthorizationUnstableError,
  type Decision,
  getPageAuthorizationService,
  serializeAccessVectorV1,
} from '../page-authorization';
import {
  decisionEvidenceKey,
  loadRawPageVersionEvidence,
  PageEvidenceMalformedError,
  type PageVersionEvidence,
  readActiveUserPrimary,
  readRequestAuthority,
} from '../page-authorization-evaluator';

/**
 * The write protocol later phases attach their Page writers to: begin from one snapshot of the Page,
 * re-check every remote authorization owner and the Page itself immediately before the write, build a
 * filter that pins everything the decision rested on, and issue exactly one conditional update.
 *
 * Nothing calls this in this release. `Page.pushRevision` keeps its `{ _id }`-only update (and its
 * last-writer-wins behaviour) until the owner leaf activates the base-pinned compare-and-set, Revision
 * staging and reader reachability together as one arm; activating any one of them alone would let a
 * losing writer's Revision become readable, or make a conflict nobody can act on. This module defines the
 * primitives, their types and the closed outcomes, and the activation check that refuses a partial arm.
 *
 * The residual window is stated, not hidden: the Page-local fields are pinned by the update itself, but
 * the policy, the actor's snapshot, the Roles, the User and the authority version live in other
 * documents that a single-node update cannot compare. A change to one of them after the final read and
 * before the update can let ONE attempt that finished its checks land under the old authorization; the
 * next attempt sees the new versions. Attempts on different Pages are independent.
 */

const MAX_ATTEMPTS = 3;

// ---------------------------------------------------------------------------------------------
// The opaque base
// ---------------------------------------------------------------------------------------------

declare const protectedWriteBaseBrand: unique symbol;

/**
 * What a write derived its content from: the Page's two content pointers, its path and its collab epoch,
 * each with its raw presence (absent, null or a value). It is created only by `beginProtectedPageWrite`
 * and cannot be built, edited or rebuilt from a later read — the write commits against the state it began
 * from, never against a fresher one.
 */
export type ProtectedWriteBaseEvidence = { readonly [protectedWriteBaseBrand]: true };

interface BaseState {
  pageId: Types.ObjectId;
  revision: RawFieldEvidence<Types.ObjectId | null>;
  currentRevision: RawFieldEvidence<Types.ObjectId | null>;
  path: RawFieldEvidence<string | null>;
  collabLifecycleVersion: RawFieldEvidence<number | null>;
}

const bases = new WeakMap<object, BaseState>();

function mintBase(evidence: PageVersionEvidence): ProtectedWriteBaseEvidence {
  const base = Object.freeze({}) as ProtectedWriteBaseEvidence;
  bases.set(base, {
    pageId: evidence.pageId,
    revision: evidence.raw.revision,
    currentRevision: evidence.raw.currentRevision,
    path: evidence.raw.path,
    collabLifecycleVersion: evidence.raw.collabLifecycleVersion,
  });
  return base;
}

function baseState(base: ProtectedWriteBaseEvidence): BaseState {
  const state = bases.get(base);
  if (!state) throw new ProtectedPageWriteInputError();
  return state;
}

/** An argument this module did not create (a base built by hand, a command that does not exist). */
export class ProtectedPageWriteInputError extends Error {
  readonly code = 'protected-write-input';

  constructor() {
    super('protected page write input is invalid');
    this.name = 'ProtectedPageWriteInputError';
  }
}

/** The compare-and-set matched nothing: the Page is no longer what the write was derived from. Carries a code and nothing else. */
export class ProtectedPageWriteConflictError extends Error {
  readonly code = 'page-write-conflict';

  constructor(_init: { code: 'page-write-conflict' }) {
    super('page write conflict');
    this.name = 'ProtectedPageWriteConflictError';
  }
}

// ---------------------------------------------------------------------------------------------
// Begin
// ---------------------------------------------------------------------------------------------

/** The Page as a writer may read it: normalized data only, no way to write it back. */
export type ProtectedWritePageInput = Readonly<{
  pageId: Types.ObjectId;
  path: string;
  revision: Types.ObjectId | null;
  currentRevision: Types.ObjectId | null;
  collabLifecycleVersion: number;
  redirectTo: string | null;
  status: PageVersionEvidence['status'];
  creator: Types.ObjectId | null;
  grant: PageVersionEvidence['grant'];
  grantedUsers: readonly Types.ObjectId[];
}>;

export interface BeginProtectedPageWriteInput {
  pageId: Types.ObjectId;
  actorId: Types.ObjectId;
  requiredLevel: PagePermissionLevel;
}

export type BeginProtectedPageWriteResult =
  | { kind: 'ok'; page: ProtectedWritePageInput; expectedVector: AccessVector; base: ProtectedWriteBaseEvidence }
  | { kind: 'not-found' }
  | { kind: 'denied'; decision: Exclude<Decision, 'allow'> };

function toSnapshot(evidence: PageVersionEvidence): AuthorizationPageSnapshot {
  return {
    _id: evidence.pageId,
    redirectTo: evidence.redirectTo,
    effectiveAccessPolicyId: evidence.effectiveAccessPolicyId,
    accessGeneration: evidence.accessGeneration,
    accessPolicyTransition: evidence.accessPolicyTransition,
    status: evidence.status,
    creator: evidence.creator,
    grant: evidence.grant,
    grantedUsers: evidence.grantedUsers,
  };
}

async function loadEvidence(crowi: Crowi, pageId: Types.ObjectId): Promise<PageVersionEvidence | null | 'malformed'> {
  try {
    return await loadRawPageVersionEvidence(crowi, pageId);
  } catch (err) {
    if (err instanceof PageEvidenceMalformedError) return 'malformed';
    throw err;
  }
}

/**
 * Take the ONE snapshot a protected write derives from. The Page is read once, through the evidence
 * loader, from the primary; the read-only Page input, the base and the actor's active vector all come from
 * that read, and the caller must build the body, the Revision and the command set from this `page` and
 * from nothing loaded afterwards.
 */
export async function beginProtectedPageWrite(crowi: Crowi, input: BeginProtectedPageWriteInput): Promise<BeginProtectedPageWriteResult> {
  const evidence = await loadEvidence(crowi, input.pageId);
  if (evidence === null) return { kind: 'not-found' };
  if (evidence === 'malformed') return { kind: 'denied', decision: 'deny-hidden' };

  const service = getPageAuthorizationService(crowi);
  const snapshot = toSnapshot(evidence);
  const probed = await service.createCollabAuthorizationProbe()(snapshot, input.actorId);
  if (probed.kind !== 'versioned') return { kind: 'denied', decision: 'deny-hidden' };

  const resolved = await service.resolveAccessContext(input.actorId, { kind: 'page', pageIds: [input.pageId] });
  if (resolved.kind === 'unstable') throw new AuthorizationUnstableError();
  if (resolved.kind !== 'ok') return { kind: 'denied', decision: 'deny-hidden' };
  const decision = await service.decide(snapshot, resolved.context, input.requiredLevel);
  if (decision !== 'allow') return { kind: 'denied', decision };

  return {
    kind: 'ok',
    page: Object.freeze({
      pageId: evidence.pageId,
      path: evidence.path,
      revision: evidence.revision,
      currentRevision: evidence.currentRevision,
      collabLifecycleVersion: evidence.collabLifecycleVersion,
      redirectTo: evidence.redirectTo,
      status: evidence.status,
      creator: evidence.creator,
      grant: evidence.grant,
      grantedUsers: evidence.grantedUsers,
    }),
    expectedVector: probed.vector,
    base: mintBase(evidence),
  };
}

// ---------------------------------------------------------------------------------------------
// The predicate
// ---------------------------------------------------------------------------------------------

/** A value's raw presence kept exactly: an absent field must be absent, a present one must equal. */
const exactWithPresence = <T>(evidence: RawFieldEvidence<T | null>): T | null | { $exists: false } => (evidence.present ? evidence.value : { $exists: false });

/**
 * The filter of the one conditional update, field by field. `revision`, `currentRevision`, `path` and
 * `collabLifecycleVersion` come from the BASE the content was derived from; everything else comes from
 * the FINAL evidence read a moment before the write. `redirectTo` and both transition fields are pinned
 * null-or-absent, so a legacy row that never had them still matches and a stub or a marked Page never does.
 * Under model authority the legacy `grant` and `grantedUsers` are no longer decision inputs and drop out.
 */
export function protectedPageWritePredicate(
  finalEvidence: PageVersionEvidence,
  base: ProtectedWriteBaseEvidence,
  expectedVector: AccessVector,
): Record<string, unknown> {
  const from = baseState(base);
  const raw = finalEvidence.raw;
  const predicate: Record<string, unknown> = {
    _id: expectedVector.pageId,
    redirectTo: null,
    effectiveAccessPolicyId: nullOrValue(raw.effectiveAccessPolicyId),
    accessGeneration: raw.accessGeneration.present && typeof raw.accessGeneration.value === 'number' ? raw.accessGeneration.value : { $exists: false },
    accessPolicyTransition: null,
    revision: nullOrValue(from.revision),
    currentRevision: nullOrValue(from.currentRevision),
    path: exactWithPresence(from.path),
    collabLifecycleVersion: exactWithPresence(from.collabLifecycleVersion),
    historyTransition: null,
    status: nullOrValue(raw.status as RawFieldEvidence<string | null>),
    creator: nullOrValue(raw.creator),
  };
  if (expectedVector.authorityMode === 'legacy') {
    predicate.grant = nullOrValue(raw.grant as RawFieldEvidence<number | null>);
    predicate.grantedUsers = raw.grantedUsers.present ? [...raw.grantedUsers.value] : { $exists: false };
  }
  return predicate;
}

// ---------------------------------------------------------------------------------------------
// Revalidation
// ---------------------------------------------------------------------------------------------

export interface RevalidateProtectedPageWriteInput {
  pageId: Types.ObjectId;
  actorId: Types.ObjectId;
  requiredLevel: PagePermissionLevel;
  expectedVector: AccessVector;
  base: ProtectedWriteBaseEvidence;
}

export type ProtectedPageWriteValidation =
  /** `base` is the one the attempt began from: the commit takes the lifecycle epoch from it and from nothing else. */
  | { kind: 'ok'; predicate: Record<string, unknown>; pageEvidence: PageVersionEvidence; base: ProtectedWriteBaseEvidence }
  | { kind: 'denied'; decision: Exclude<Decision, 'allow'> }
  | { kind: 'conflict'; reason: 'access-vector-changed' | 'content-base-changed' };

/** The remote owners a decision rested on, as one comparable value: authority, actor, Roles, and the Page's governing policy and its manifest. */
async function captureRemoteOwners(crowi: Crowi, actorId: Types.ObjectId, evidence: PageVersionEvidence): Promise<string> {
  const authority = readRequestAuthority(crowi);
  const userActive = await readActiveUserPrimary(crowi, actorId);
  const actor = await readUserAuthorizationState(crowi, actorId);
  const roles = actor.roleIds.length > 0 ? await readActiveRoles(crowi, { ids: actor.roleIds }) : { items: [] };
  const policyId = evidence.effectiveAccessPolicyId;
  const policy = policyId ? await readCurrentPolicy(crowi, policyId) : null;
  const manifest = policy?.headRevision ? await readSnapshotManifest(crowi, { policyId: policy._id, policyRevision: policy.headRevision }) : null;
  return JSON.stringify({
    authority,
    userActive,
    actor: { generation: actor.generation, roleIds: actor.roleIds.map(objectIdHex).sort(), claims: actor.claims.map((c) => objectIdHex(c.pageId)).sort() },
    activeRoles: roles.items.map((role) => objectIdHex(role._id)).sort(),
    policy: policy ? { id: objectIdHex(policy._id), headRevision: policy.headRevision, epoch: policy.authorizationEpoch } : null,
    manifest: manifest ? { state: manifest.state, digest: manifest.bindingDigest } : null,
  });
}

const sameRaw = <T>(a: RawFieldEvidence<T | null>, b: RawFieldEvidence<T | null>): boolean => {
  if (a.present !== b.present) return false;
  if (!a.present || !b.present) return true;
  return sameIdOrValue(a.value, b.value);
};

const sameVector = (a: AccessVector, b: AccessVector): boolean => JSON.stringify(serializeAccessVectorV1(a)) === JSON.stringify(serializeAccessVectorV1(b));

/**
 * Immediately before the write, in this order: read every remote owner the decision rests on from the
 * primary, rebuild the decision and the actor's vector, read the owners again and compare; read the Page
 * once more; and only if nothing moved classify. A difference discards the whole attempt — the old decision is never reused — up to three times,
 * then the attempt is reported as unstable. A different vector is a conflict; a Page whose content
 * pointers, path or epoch moved since the base, that became a redirect stub, or that a transition holds,
 * is a `content-base-changed`. The final Page read is used to authorize and to pin the write, but its
 * pointers, path and epoch are never adopted as the base.
 */
export async function revalidateProtectedPageWrite(crowi: Crowi, input: RevalidateProtectedPageWriteInput): Promise<ProtectedPageWriteValidation> {
  const service = getPageAuthorizationService(crowi);
  const base = baseState(input.base);

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const decided = await loadEvidence(crowi, input.pageId);
    if (decided === null || decided === 'malformed') return { kind: 'conflict', reason: 'content-base-changed' };
    const snapshot = toSnapshot(decided);

    // The owners are read on both sides of the decision: a change while it was being built means the
    // decision may rest on a mix of old and new state, so the whole attempt is discarded.
    const before = await captureRemoteOwners(crowi, input.actorId, decided);
    const resolved = await service.resolveAccessContext(input.actorId, { kind: 'page', pageIds: [input.pageId] });
    if (resolved.kind === 'unstable') throw new AuthorizationUnstableError();
    if (resolved.kind !== 'ok') return { kind: 'denied', decision: 'deny-hidden' };
    const decision = await service.decide(snapshot, resolved.context, input.requiredLevel);
    const probed = await service.createCollabAuthorizationProbe()(snapshot, input.actorId);
    const after = await captureRemoteOwners(crowi, input.actorId, decided);
    if (before !== after) continue;

    const final = await loadEvidence(crowi, input.pageId);
    if (final === null || final === 'malformed') return { kind: 'conflict', reason: 'content-base-changed' };
    if (decisionEvidenceKey(final) !== decisionEvidenceKey(decided)) continue;

    if (decision !== 'allow') return { kind: 'denied', decision };
    if (probed.kind !== 'versioned') return { kind: 'denied', decision: 'deny-hidden' };
    if (!sameVector(probed.vector, input.expectedVector)) return { kind: 'conflict', reason: 'access-vector-changed' };

    const baseDrifted =
      !sameRaw(final.raw.revision, base.revision) ||
      !sameRaw(final.raw.currentRevision, base.currentRevision) ||
      !sameRaw(final.raw.path, base.path) ||
      !sameRaw(final.raw.collabLifecycleVersion, base.collabLifecycleVersion);
    if (baseDrifted || final.redirectTo !== null || final.historyTransition !== null || final.accessPolicyTransition !== null) {
      return { kind: 'conflict', reason: 'content-base-changed' };
    }
    return { kind: 'ok', predicate: protectedPageWritePredicate(final, input.base, input.expectedVector), pageEvidence: final, base: input.base };
  }
  throw new AuthorizationUnstableError();
}

// ---------------------------------------------------------------------------------------------
// Command sets and the commit
// ---------------------------------------------------------------------------------------------

declare const lifecycleEpochBrand: unique symbol;

/**
 * The collab epoch a lifecycle owner may write. Only `buildLifecycleOwnerCommandSet` produces one (from the opaque
 * base): a number written by a caller, or arithmetic on an epoch, is a plain `number` and does not fit.
 */
export type LifecycleEpoch = number & { readonly [lifecycleEpochBrand]: true };

type ContentCommandFields = {
  revision: Types.ObjectId;
  contentType: 'markdown' | 'artifact';
  lastUpdateUser?: Types.ObjectId | null;
  updatedAt?: Date;
};

/**
 * What a generic content write may set. It cannot name an epoch, a Yjs field or `grantedUsers`. The lifecycle
 * fields are declared `never` rather than left out so that a lifecycle-owner set whose epoch was edited cannot
 * be accepted here as a generic set: an object with a stray epoch fits neither member of the commit's union.
 */
export type ContentCommandSet = ContentCommandFields & {
  currentRevision?: never;
  yjsState?: never;
  yjsCheckpointAt?: never;
  collabLifecycleVersion?: never;
};

/** What a lifecycle-owning content write sets: the content fields plus the Yjs reset and the epoch derived from the base. */
export type LifecycleOwnerCommandSet = ContentCommandFields & {
  currentRevision: Types.ObjectId;
  yjsState: null;
  yjsCheckpointAt: null;
  collabLifecycleVersion: LifecycleEpoch;
};

export function buildContentCommandSet(input: {
  revisionId: Types.ObjectId;
  contentType: 'markdown' | 'artifact';
  actorId?: Types.ObjectId | null;
  updatedAt?: Date;
}): ContentCommandSet {
  const set: ContentCommandSet = { revision: input.revisionId, contentType: input.contentType };
  if (input.updatedAt !== undefined) {
    set.lastUpdateUser = input.actorId ?? null;
    set.updatedAt = input.updatedAt;
  }
  return set;
}

/** The one epoch a lifecycle owner may write: the base's own epoch plus one, a missing or null epoch counting as 0. */
function nextLifecycleEpoch(base: ProtectedWriteBaseEvidence): LifecycleEpoch {
  const epoch = baseState(base).collabLifecycleVersion;
  return ((epoch.present && typeof epoch.value === 'number' ? epoch.value : 0) + 1) as LifecycleEpoch;
}

/** The epoch is base + 1, computed here from the opaque base; no caller can pass one. */
export function buildLifecycleOwnerCommandSet(
  base: ProtectedWriteBaseEvidence,
  input: { revisionId: Types.ObjectId; contentType: 'markdown' | 'artifact'; actorId?: Types.ObjectId | null; updatedAt?: Date },
): LifecycleOwnerCommandSet {
  return {
    ...buildContentCommandSet(input),
    currentRevision: input.revisionId,
    yjsState: null,
    yjsCheckpointAt: null,
    collabLifecycleVersion: nextLifecycleEpoch(base),
  };
}

export interface CommitProtectedPageUpdateInput {
  validation: Extract<ProtectedPageWriteValidation, { kind: 'ok' }>;
  command: PageContentCommandId;
  commandSet: ContentCommandSet | LifecycleOwnerCommandSet;
  /** The command's own site writer; this module has no site of its own and never reaches the Page model. */
  write: (filter: Record<string, unknown>, update: { $set: Record<string, unknown> }) => Promise<{ matchedCount: number }>;
}

/**
 * Issue the one conditional update. The command set must be exactly the keys its profile allows — an
 * extra field is refused before anything is written — and the update is the literal `{ $set }` of it,
 * with no other operator, no version field and no array atomics. A match count of zero is the conflict,
 * reported without the filter; a match with no modification is success; a driver failure is a separate,
 * sanitized error and is never turned into a conflict.
 */
export async function commitProtectedPageUpdate(_crowi: Crowi, input: CommitProtectedPageUpdateInput): Promise<void> {
  const profile = PAGE_CONTENT_COMMAND_PROFILES[input.command];
  if (!profile) throw new ProtectedPageWriteInputError();
  const keys = Object.keys(input.commandSet).sort();
  const withTimestamps = [...profile.always, ...profile.timestamped].sort();
  const withoutTimestamps = [...profile.always].sort();
  const exact = (expected: readonly string[]) => expected.length === keys.length && expected.every((key, i) => key === keys[i]);
  if (!exact(withTimestamps) && !exact(withoutTimestamps)) throw new ProtectedPageWriteInputError();
  // The commit boundary, not the builder, is what guarantees the epoch: a set copied and edited after the builder
  // returned (or built by hand) still has the right keys, so its epoch is compared with the base's own next epoch.
  if ((profile.always as readonly string[]).includes('collabLifecycleVersion')) {
    const epoch = (input.commandSet as { collabLifecycleVersion?: unknown }).collabLifecycleVersion;
    if (epoch !== nextLifecycleEpoch(input.validation.base)) throw new ProtectedPageWriteInputError();
  }

  let matched: number;
  try {
    matched = (await input.write(input.validation.predicate, { $set: { ...input.commandSet } })).matchedCount;
  } catch {
    throw new AuthorizationModelOperationalError('protected-page-write');
  }
  if (matched === 0) throw new ProtectedPageWriteConflictError({ code: 'page-write-conflict' });
}

// ---------------------------------------------------------------------------------------------
// Revision staging: types and the boundary classifier
// ---------------------------------------------------------------------------------------------

/** Optional on a Revision: absent means a committed (or legacy) row. Written only once the staging arm is active. */
export type RevisionAuthorizationStage = { id: Types.ObjectId; pageId: Types.ObjectId; accessVectorDigest: string };

/** One attempt's fixed identities: a retry reuses them, so an accepted write is found again instead of duplicated. */
export type RevisionStageAttemptIdentity = Readonly<{ stageId: Types.ObjectId; revisionId: Types.ObjectId }>;

export type RevisionStageBoundary = 'publish-base' | 'insert-stage' | 'page-cas' | 'publish-candidate';

export type RevisionStageBoundaryOutcome =
  | { kind: 'accepted' }
  | { kind: 'not-applied' }
  | { kind: 'lost' }
  | { kind: 'recovery-required'; code: 'missing-evidence' | 'corrupt-evidence' };

/** What a primary read-back of the boundary's target found. */
export type RevisionStageReadback = 'target' | 'base' | 'other' | 'missing' | 'corrupt' | 'primary-unreadable';

/**
 * Classify one of the four write boundaries from what the PRIMARY says afterwards, never from whether the
 * call threw: the exact target is accepted (a retry with the same identities converges on it), the exact
 * base means the write did not happen, another state means another writer won, and a missing or corrupt row,
 * or a primary that cannot be read, cannot be judged. A secondary is never consulted.
 */
export function classifyRevisionStageBoundary(_boundary: RevisionStageBoundary, readback: RevisionStageReadback): RevisionStageBoundaryOutcome {
  switch (readback) {
    case 'target':
      return { kind: 'accepted' };
    case 'base':
      return { kind: 'not-applied' };
    case 'other':
      return { kind: 'lost' };
    case 'corrupt':
      return { kind: 'recovery-required', code: 'corrupt-evidence' };
    case 'missing':
    case 'primary-unreadable':
      return { kind: 'recovery-required', code: 'missing-evidence' };
  }
}

/** Lineage cleanup follows only an accepted pointer outcome; a loser, a no-op or an unjudged write never triggers it. */
export const mayRunLineageCleanup = (outcome: RevisionStageBoundaryOutcome): boolean => outcome.kind === 'accepted';

export type LineageCleanupScope =
  | { kind: 'previous-epoch'; pageId: Types.ObjectId; epoch: number }
  | { kind: 'snapshot-bounded'; pageId: Types.ObjectId; rowIds: readonly Types.ObjectId[] };

/**
 * Run the cleanup for an accepted outcome, bounded to the previous epoch's rows or to the row ids collected
 * before the body snapshot. A failed cleanup is reported and never fails the (already successful) write.
 */
export async function runLineageCleanup(
  outcome: RevisionStageBoundaryOutcome,
  scope: LineageCleanupScope,
  cleanup: (scope: LineageCleanupScope) => Promise<void>,
): Promise<'skipped' | 'cleaned' | 'cleanup-failed'> {
  if (!mayRunLineageCleanup(outcome)) return 'skipped';
  try {
    await cleanup(scope);
    return 'cleaned';
  } catch {
    return 'cleanup-failed';
  }
}

// ---------------------------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------------------------

/** The three parts of one writer arm. They are switched on together or not at all. */
export interface ProtectedWriteArmParts {
  basePinnedCas: boolean;
  revisionStaging: boolean;
  readerReachability: boolean;
}

export type ProtectedWriteArmReadiness = { ok: true } | { ok: false; missing: readonly (keyof ProtectedWriteArmParts)[] };

/** Refuse to activate a writer arm that lacks any of its parts, and name what is missing. */
export function assertProtectedWriteArmComplete(parts: ProtectedWriteArmParts): ProtectedWriteArmReadiness {
  const missing = (Object.keys(parts) as (keyof ProtectedWriteArmParts)[]).filter((key) => !parts[key]);
  return missing.length === 0 ? { ok: true } : { ok: false, missing };
}

/** The gateway a writer is attached to: the primitives above under one name. */
export interface ProtectedPageWriteGateway {
  begin: typeof beginProtectedPageWrite;
  revalidate: typeof revalidateProtectedPageWrite;
  predicate: typeof protectedPageWritePredicate;
  commit: typeof commitProtectedPageUpdate;
  classifyBoundary: typeof classifyRevisionStageBoundary;
  assertArmComplete: typeof assertProtectedWriteArmComplete;
}

export const ProtectedPageWriteGateway: ProtectedPageWriteGateway = Object.freeze({
  begin: beginProtectedPageWrite,
  revalidate: revalidateProtectedPageWrite,
  predicate: protectedPageWritePredicate,
  commit: commitProtectedPageUpdate,
  classifyBoundary: classifyRevisionStageBoundary,
  assertArmComplete: assertProtectedWriteArmComplete,
});
