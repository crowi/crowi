import { PAGE_OPERATION_REQUIREMENTS, type PageWriteRefusalDetails } from '@crowi/api-contract';
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import {
  CREATION_MARKER_KIND,
  type CreationReceipt,
  creationInternalPath,
  nullOrValue,
  parseCreationReceipt,
  type RawFieldEvidence,
} from 'src/models/access-components';
import { AuthorizationModelOperationalError, mongoErrorCode, sameIdOrValue, sameObjectIdList, sha256Hex } from 'src/models/authorization-model-support';
import { objectIdHex } from 'src/models/page-access-canonical';
import { readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import { readSnapshotManifest } from 'src/models/page-access-snapshot-manifest';
import type { PagePermissionLevel } from 'src/models/page-permission-level';
import { readActiveRoles } from 'src/models/role';
import { readUserAuthorizationState } from 'src/models/user-authorization-state';
import { assertLiveImportStep, ImportAuthorityError, type ImportStepContext } from 'src/service/import/authority';
import {
  type AccessContext,
  type AccessVector,
  type AuthorizationPageSnapshot,
  AuthorizationUnstableError,
  type Decision,
  getPageAuthorizationService,
  serializeAccessVectorV1,
} from '../page-authorization';
import {
  decisionEvidenceKey,
  loadRawCreationWriteSnapshot,
  loadRawPageVersionEvidence,
  loadRawPageWriteSnapshot,
  PageEvidenceMalformedError,
  type PageVersionEvidence,
  type RawPageWriteSnapshot,
  readActiveUserPrimary,
  readRequestAuthority,
} from '../page-authorization-evaluator';
import { isFollowsDefaultHead } from './default-overlay';
import { PAGE_CONTENT_COMMAND_PROFILES, PAGE_CREATION_PUBLICATION_PROFILE, PAGE_CREATION_SEED_PROFILE, type PageContentCommandId } from './page-write-registry';

/**
 * The write protocol every Page content writer goes through: begin from one snapshot of the Page,
 * re-check every remote authorization owner and the Page itself immediately before the write, build a
 * filter that pins everything the decision rested on, and issue exactly one conditional update.
 *
 * Three kinds of attempt share one opaque base: a user write (decided for an actor at a level), a
 * maintenance write (a migration or a URL replacement: no actor is authorized, but the same Page-local
 * state is pinned), and the seed of a Page that was just inserted (pinned to the identity of the insert).
 * The base-pinned compare-and-set runs in every mode; Revision staging and its publish are switched on with
 * the `revision-staging` arm, and this module also holds the check that refuses a partial writer arm.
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

export type ProtectedWriteBaseKind = 'user' | 'maintenance' | 'creation' | 'creation-publication' | 'import-revision';

/** The fields an inserted Page was created with; its seed is pinned to exactly these. */
export type CreationRowIdentity = Readonly<{
  pageId: Types.ObjectId;
  path: string;
  creator: Types.ObjectId | null;
  status: string | null;
  grant: number | null;
  grantedUsers: readonly Types.ObjectId[];
  redirectTo: string | null;
  collabLifecycleVersion: number;
}>;

interface BaseState {
  kind: ProtectedWriteBaseKind;
  pageId: Types.ObjectId;
  revision: RawFieldEvidence<Types.ObjectId | null>;
  currentRevision: RawFieldEvidence<Types.ObjectId | null>;
  path: RawFieldEvidence<string | null>;
  collabLifecycleVersion: RawFieldEvidence<number | null>;
  evidence: Readonly<PageVersionEvidence>;
  projection: Readonly<Record<string, unknown>>;
  pendingHistoryEntry: unknown;
  creation: CreationRowIdentity | null;
  publication: CreationPublicationIdentity | null;
}

const bases = new WeakMap<object, BaseState>();

const freezeEvidence = (evidence: PageVersionEvidence): Readonly<PageVersionEvidence> => {
  Object.freeze(evidence.raw);
  return Object.freeze(evidence);
};

function mintBase(
  kind: ProtectedWriteBaseKind,
  snapshot: RawPageWriteSnapshot,
  creation: CreationRowIdentity | null = null,
  publication: CreationPublicationIdentity | null = null,
): ProtectedWriteBaseEvidence {
  const evidence = freezeEvidence(snapshot.evidence);
  const base = Object.freeze({}) as ProtectedWriteBaseEvidence;
  bases.set(base, {
    kind,
    pageId: evidence.pageId,
    revision: evidence.raw.revision,
    currentRevision: evidence.raw.currentRevision,
    path: evidence.raw.path,
    collabLifecycleVersion: evidence.raw.collabLifecycleVersion,
    evidence,
    projection: snapshot.projection,
    pendingHistoryEntry: snapshot.pendingHistoryEntry,
    creation,
    publication,
  });
  return base;
}

function baseState(base: ProtectedWriteBaseEvidence): BaseState {
  const state = bases.get(base);
  if (!state) throw new ProtectedPageWriteInputError();
  return state;
}

/**
 * The Page version evidence the attempt began from — the very object the begin read produced, frozen. Nothing
 * re-reads the Page or rebuilds evidence here: a reachability check or a content-type lookup of this attempt
 * uses exactly the snapshot the write is pinned to. Only an authentic base answers.
 */
export function getProtectedPageWriteBaseEvidence(base: ProtectedWriteBaseEvidence): Readonly<PageVersionEvidence> {
  return baseState(base).evidence;
}

/** What kind of attempt the base belongs to. */
export function getProtectedPageWriteBaseKind(base: ProtectedWriteBaseEvidence): ProtectedWriteBaseKind {
  return baseState(base).kind;
}

const copyProjection = (value: unknown): unknown => {
  if (value instanceof Date) return new Date(value.getTime());
  if (Array.isArray(value)) return Object.freeze(value.map(copyProjection));
  if (typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, copyProjection(inner)])));
  }
  return value;
};

/**
 * The response fields of the row the attempt began from, as a fresh frozen copy. A committed write builds its
 * response from this, the command set it sent and the Revision it saved — never from a read after the write.
 */
export function getProtectedPageWriteResponseBase(base: ProtectedWriteBaseEvidence): Readonly<Record<string, unknown>> {
  return copyProjection(baseState(base).projection) as Readonly<Record<string, unknown>>;
}

/** The history outbox slot as the begin read saw it; a content save checks it before anything is persisted. */
export function getProtectedPageWritePendingHistoryEntry(base: ProtectedWriteBaseEvidence): unknown {
  return baseState(base).pendingHistoryEntry;
}

/** The insert identity a creation base was opened for. */
export function getCreationRowIdentity(base: ProtectedWriteBaseEvidence): CreationRowIdentity {
  const state = baseState(base);
  if (state.kind !== 'creation' || !state.creation) throw new ProtectedPageWriteInputError();
  return state.creation;
}

/**
 * The digest a staged Revision of this attempt carries. A user write digests the actor's access vector; a
 * maintenance or creation write has no actor vector and digests its kind and the base it was derived from, so
 * a system write never carries a forged user vector.
 */
export function revisionStageDigest(base: ProtectedWriteBaseEvidence, expectedVector: AccessVector | null): string {
  const state = baseState(base);
  if (state.kind === 'user') {
    if (!expectedVector) throw new ProtectedPageWriteInputError();
    return sha256Hex(JSON.stringify(serializeAccessVectorV1(expectedVector)));
  }
  const raw = (evidence: RawFieldEvidence<unknown>) => (evidence.present ? [true, evidence.value === null ? null : String(evidence.value)] : [false]);
  return sha256Hex(
    JSON.stringify([
      'system-stage-v1',
      state.kind,
      objectIdHex(state.pageId),
      raw(state.revision),
      raw(state.currentRevision),
      raw(state.path),
      raw(state.collabLifecycleVersion),
    ]),
  );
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
  /** Ask for a readable-refusal diagnosis on a denial. The realtime save path leaves it off and evaluates nothing extra. */
  diagnoseRefusal?: true;
}

export type BeginProtectedPageWriteResult =
  | { kind: 'ok'; page: ProtectedWritePageInput; expectedVector: AccessVector; base: ProtectedWriteBaseEvidence }
  | { kind: 'not-found' }
  | { kind: 'denied'; decision: Exclude<Decision, 'allow'>; refusal?: PageWriteRefusalDetails };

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

async function loadSnapshot(crowi: Crowi, pageId: Types.ObjectId): Promise<RawPageWriteSnapshot | null | 'malformed'> {
  try {
    return await loadRawPageWriteSnapshot(crowi, pageId);
  } catch (err) {
    if (err instanceof PageEvidenceMalformedError) return 'malformed';
    throw err;
  }
}

/**
 * Whether a refused edit may be explained as "readable but below edit". Decided from the very evidence and context the
 * refusal came from, and only under model authority that is still the one in force: the Page's own read decision is
 * the only thing consulted, so a caller who cannot read the Page gets no diagnosis (the caller sees a 404 instead).
 */
async function pageWriteRefusalDetails(
  crowi: Crowi,
  evidence: Readonly<PageVersionEvidence>,
  context: AccessContext,
  decision: Decision,
  requiredLevel: PagePermissionLevel,
): Promise<PageWriteRefusalDetails | undefined> {
  if (decision !== 'deny-forbidden' || requiredLevel !== PAGE_OPERATION_REQUIREMENTS.editContent.level) return undefined;
  if (context.authorityMode !== 'model') return undefined;
  const service = getPageAuthorizationService(crowi);
  const write = await service.decideRevisionPage(evidence, context, requiredLevel, { lifecycle: 'live' });
  if (write !== 'deny-forbidden') return undefined;
  const read = await service.decideRevisionPage(evidence, context, 'read', { lifecycle: 'live', readEntry: true });
  if (read !== 'allow') return undefined;
  const current = readRequestAuthority(crowi);
  if (current.mode !== context.authorityMode || current.version !== context.authorityVersion) return undefined;
  return { requiredLevel: PAGE_OPERATION_REQUIREMENTS.editContent.level };
}

const pageInputOf = (evidence: PageVersionEvidence): ProtectedWritePageInput =>
  Object.freeze({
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
  });

/**
 * Take the ONE snapshot a protected write derives from. The Page is read once, through the evidence
 * loader, from the primary; the read-only Page input, the base and the actor's active vector all come from
 * that read, and the caller must build the body, the Revision and the command set from this `page` and
 * from nothing loaded afterwards.
 */
export async function beginProtectedPageWrite(crowi: Crowi, input: BeginProtectedPageWriteInput): Promise<BeginProtectedPageWriteResult> {
  const raw = await loadSnapshot(crowi, input.pageId);
  if (raw === null) return { kind: 'not-found' };
  if (raw === 'malformed') return { kind: 'denied', decision: 'deny-hidden' };
  const evidence = raw.evidence;

  const service = getPageAuthorizationService(crowi);
  const snapshot = toSnapshot(evidence);
  const probed = await service.createCollabAuthorizationProbe()(snapshot, input.actorId);
  if (probed.kind !== 'versioned') return { kind: 'denied', decision: 'deny-hidden' };

  const resolved = await service.resolveAccessContext(input.actorId, { kind: 'page', pageIds: [input.pageId] });
  if (resolved.kind === 'unstable') throw new AuthorizationUnstableError();
  if (resolved.kind !== 'ok') return { kind: 'denied', decision: 'deny-hidden' };
  const decision = await service.decide(snapshot, resolved.context, input.requiredLevel);
  if (decision !== 'allow') {
    const refusal = input.diagnoseRefusal ? await pageWriteRefusalDetails(crowi, evidence, resolved.context, decision, input.requiredLevel) : undefined;
    return refusal ? { kind: 'denied', decision, refusal } : { kind: 'denied', decision };
  }

  return { kind: 'ok', page: pageInputOf(evidence), expectedVector: probed.vector, base: mintBase('user', raw) };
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
  return pageWritePredicate(finalEvidence, base, expectedVector.pageId, expectedVector.authorityMode === 'legacy');
}

/**
 * The same filter for a system write: there is no actor vector, so the Page-local permission fields are pinned
 * as the final read shows them in every authority — a maintenance rewrite must not land on a Page whose
 * visibility moved under it any more than a user write may.
 */
function maintenancePageWritePredicate(finalEvidence: PageVersionEvidence, base: ProtectedWriteBaseEvidence): Record<string, unknown> {
  return pageWritePredicate(finalEvidence, base, finalEvidence.pageId, true);
}

function pageWritePredicate(
  finalEvidence: PageVersionEvidence,
  base: ProtectedWriteBaseEvidence,
  pageId: Types.ObjectId,
  pinLegacyAcl: boolean,
): Record<string, unknown> {
  const from = baseState(base);
  const raw = finalEvidence.raw;
  const predicate: Record<string, unknown> = {
    _id: pageId,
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
  if (pinLegacyAcl) {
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
  /** See `BeginProtectedPageWriteInput.diagnoseRefusal`. */
  diagnoseRefusal?: true;
}

export type ProtectedPageWriteValidation =
  /** `base` is the one the attempt began from: the commit takes the lifecycle epoch from it and from nothing else. */
  | { kind: 'ok'; predicate: Record<string, unknown>; pageEvidence: PageVersionEvidence; base: ProtectedWriteBaseEvidence }
  | { kind: 'denied'; decision: Exclude<Decision, 'allow'>; refusal?: PageWriteRefusalDetails }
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
  // A marked policy decides by the root too.
  const root = policy && isFollowsDefaultHead(policy) ? await readPolicyByScope(crowi, { kind: 'root' }) : null;
  return JSON.stringify({
    authority,
    userActive,
    actor: { generation: actor.generation, roleIds: actor.roleIds.map(objectIdHex).sort(), claims: actor.claims.map((c) => objectIdHex(c.pageId)).sort() },
    activeRoles: roles.items.map((role) => objectIdHex(role._id)).sort(),
    policy: policy ? { id: objectIdHex(policy._id), headRevision: policy.headRevision, epoch: policy.authorizationEpoch } : null,
    manifest: manifest ? { state: manifest.state, digest: manifest.bindingDigest } : null,
    ...(root ? { default: { headRevision: root.headRevision, epoch: root.authorizationEpoch } } : {}),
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
  if (base.kind !== 'user' || !base.pageId.equals(input.pageId)) throw new ProtectedPageWriteInputError();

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

    if (decision !== 'allow') {
      const refusal = input.diagnoseRefusal ? await pageWriteRefusalDetails(crowi, decided, resolved.context, decision, input.requiredLevel) : undefined;
      return refusal ? { kind: 'denied', decision, refusal } : { kind: 'denied', decision };
    }
    if (probed.kind !== 'versioned') return { kind: 'denied', decision: 'deny-hidden' };
    if (!sameVector(probed.vector, input.expectedVector)) return { kind: 'conflict', reason: 'access-vector-changed' };

    if (contentBaseMoved(final, base)) return { kind: 'conflict', reason: 'content-base-changed' };
    return { kind: 'ok', predicate: protectedPageWritePredicate(final, input.base, input.expectedVector), pageEvidence: final, base: input.base };
  }
  throw new AuthorizationUnstableError();
}

/** Whether the Page moved off the content base, became a redirect stub, or is held by a transition. */
function contentBaseMoved(final: PageVersionEvidence, base: BaseState): boolean {
  const baseDrifted =
    !sameRaw(final.raw.revision, base.revision) ||
    !sameRaw(final.raw.currentRevision, base.currentRevision) ||
    !sameRaw(final.raw.path, base.path) ||
    !sameRaw(final.raw.collabLifecycleVersion, base.collabLifecycleVersion);
  return baseDrifted || final.redirectTo !== null || final.historyTransition !== null || final.accessPolicyTransition !== null;
}

// ---------------------------------------------------------------------------------------------
// Maintenance writes
// ---------------------------------------------------------------------------------------------

export type BeginMaintenancePageWriteResult =
  | { kind: 'ok'; page: ProtectedWritePageInput; base: ProtectedWriteBaseEvidence }
  | { kind: 'not-found' }
  | { kind: 'malformed' };

/**
 * Begin a system rewrite of one Page. No actor is authorized — a migration or a URL replacement runs as the
 * operator — and no actor is invented to stand in for one; the attempt is still pinned to one snapshot of the
 * Page exactly like a user write, so it can only land on the content it was derived from.
 */
export async function beginMaintenancePageWrite(crowi: Crowi, pageId: Types.ObjectId): Promise<BeginMaintenancePageWriteResult> {
  const snapshot = await loadSnapshot(crowi, pageId);
  if (snapshot === null) return { kind: 'not-found' };
  if (snapshot === 'malformed') return { kind: 'malformed' };
  return { kind: 'ok', page: pageInputOf(snapshot.evidence), base: mintBase('maintenance', snapshot) };
}

/** Read the Page once more and pin the commit to the base and to its Page-local state; a moved base is a conflict, never adopted. */
export async function revalidateMaintenancePageWrite(crowi: Crowi, base: ProtectedWriteBaseEvidence): Promise<ProtectedPageWriteValidation> {
  const state = baseState(base);
  if (state.kind !== 'maintenance') throw new ProtectedPageWriteInputError();
  const final = await loadEvidence(crowi, state.pageId);
  if (final === null || final === 'malformed') return { kind: 'conflict', reason: 'content-base-changed' };
  if (contentBaseMoved(final, state)) return { kind: 'conflict', reason: 'content-base-changed' };
  return { kind: 'ok', predicate: maintenancePageWritePredicate(final, base), pageEvidence: final, base };
}

// ---------------------------------------------------------------------------------------------
// A data import's later version
// ---------------------------------------------------------------------------------------------

/** Begin the pointer move of one planned later version: only the live step of that Page's append gets a base. */
export async function beginImportedRevisionWrite(crowi: Crowi, context: ImportStepContext, pageId: Types.ObjectId): Promise<BeginMaintenancePageWriteResult> {
  const { step } = assertLiveImportStep(context);
  if (step.kind !== 'revision.append' || step.pageId !== pageId.toHexString()) throw new ImportAuthorityError();
  const snapshot = await loadSnapshot(crowi, pageId);
  if (snapshot === null) return { kind: 'not-found' };
  if (snapshot === 'malformed') return { kind: 'malformed' };
  return { kind: 'ok', page: pageInputOf(snapshot.evidence), base: mintBase('import-revision', snapshot) };
}

/** The maintenance re-read and predicate, further pinned to where the plan says the Page stands. */
export async function revalidateImportedRevisionWrite(
  crowi: Crowi,
  base: ProtectedWriteBaseEvidence,
  pins: Readonly<Record<string, unknown>>,
): Promise<ProtectedPageWriteValidation> {
  const state = baseState(base);
  if (state.kind !== 'import-revision') throw new ProtectedPageWriteInputError();
  const final = await loadEvidence(crowi, state.pageId);
  if (final === null || final === 'malformed') return { kind: 'conflict', reason: 'content-base-changed' };
  if (contentBaseMoved(final, state)) return { kind: 'conflict', reason: 'content-base-changed' };
  return { kind: 'ok', predicate: { ...maintenancePageWritePredicate(final, base), ...pins }, pageEvidence: final, base };
}

// ---------------------------------------------------------------------------------------------
// The seed of a just-inserted Page
// ---------------------------------------------------------------------------------------------

export type BeginCreationPageWriteResult = { kind: 'ok'; base: ProtectedWriteBaseEvidence } | { kind: 'conflict' };

/** Whether the row is still exactly the insert, with no content pointer and no transition. */
function rowMatchesInsert(evidence: PageVersionEvidence, identity: CreationRowIdentity): boolean {
  const statusMatches = evidence.status === identity.status;
  const creatorMatches = identity.creator === null ? evidence.creator === null : evidence.creator?.equals(identity.creator) === true;
  return (
    evidence.pageId.equals(identity.pageId) &&
    evidence.path === identity.path &&
    statusMatches &&
    creatorMatches &&
    evidence.grant === identity.grant &&
    sameObjectIdList(evidence.grantedUsers, identity.grantedUsers) &&
    evidence.redirectTo === identity.redirectTo &&
    evidence.revision === null &&
    evidence.currentRevision === null &&
    evidence.collabLifecycleVersion === identity.collabLifecycleVersion &&
    evidence.historyTransition === null &&
    evidence.accessPolicyTransition === null
  );
}

/**
 * Open the seed write of a Page this process just inserted. The base is the inserted row as read back: it must
 * still be exactly the insert (same id, path, creator, status, initial visibility, redirect target and epoch)
 * with no content pointer yet. Anything else — the row is gone, another writer seeded it, or it moved — is a
 * conflict; the seed never adopts a fresher row.
 */
export async function beginCreationPageWrite(crowi: Crowi, identity: CreationRowIdentity): Promise<BeginCreationPageWriteResult> {
  const snapshot = await loadSnapshot(crowi, identity.pageId);
  if (snapshot === null || snapshot === 'malformed' || !rowMatchesInsert(snapshot.evidence, identity)) return { kind: 'conflict' };
  return { kind: 'ok', base: mintBase('creation', snapshot, identity) };
}

export interface RevalidateCreationPageWriteInput {
  base: ProtectedWriteBaseEvidence;
  /**
   * The creation's own authority, decided again immediately before the seed: a user creation re-checks the
   * actor's scope, a system creation confirms its trusted context. A refusal leaves the Page unseeded.
   */
  reauthorize: () => Promise<boolean>;
}

export type CreationPageWriteValidation =
  | { kind: 'ok'; predicate: Record<string, unknown>; base: ProtectedWriteBaseEvidence }
  | { kind: 'denied' }
  | { kind: 'conflict'; reason: 'content-base-changed' };

/**
 * The seed's filter pins the insert identity — id, path, creator, status, initial visibility, the policy pointer
 * and generation the row carries, both content pointers unset, the epoch and both transitions null. A redirect
 * stub pins the redirect target it was inserted with; every other Page pins it null.
 */
export async function revalidateCreationPageWrite(crowi: Crowi, input: RevalidateCreationPageWriteInput): Promise<CreationPageWriteValidation> {
  const state = baseState(input.base);
  if (state.kind !== 'creation' || !state.creation) throw new ProtectedPageWriteInputError();
  if (!(await input.reauthorize())) return { kind: 'denied' };
  const final = await loadEvidence(crowi, state.pageId);
  if (final === null || final === 'malformed' || !rowMatchesInsert(final, state.creation)) return { kind: 'conflict', reason: 'content-base-changed' };
  const identity = state.creation;
  const raw = final.raw;
  const predicate: Record<string, unknown> = {
    _id: identity.pageId,
    path: identity.path,
    creator: identity.creator,
    status: identity.status,
    grant: identity.grant,
    // An empty identity list also stands for a row that never had the field; the filter pins what the row holds.
    grantedUsers: raw.grantedUsers.present ? [...identity.grantedUsers] : { $exists: false },
    redirectTo: identity.redirectTo,
    effectiveAccessPolicyId: nullOrValue(raw.effectiveAccessPolicyId),
    accessGeneration: raw.accessGeneration.present && typeof raw.accessGeneration.value === 'number' ? raw.accessGeneration.value : { $exists: false },
    revision: null,
    currentRevision: null,
    collabLifecycleVersion: exactWithPresence(raw.collabLifecycleVersion),
    historyTransition: null,
    accessPolicyTransition: null,
  };
  return { kind: 'ok', predicate, base: input.base };
}

/** What a seed sets: the first content pointer and the initial visibility fixed at insert, plus the initial timestamps. */
export type CreationSeedCommandSet = Readonly<{
  revision: Types.ObjectId;
  contentType: 'markdown' | 'artifact';
  grant: number | null;
  grantedUsers: readonly Types.ObjectId[];
  lastUpdateUser: Types.ObjectId | null;
  updatedAt: Date;
}>;

/** The seed of a creation base. Its visibility comes from the insert identity, never from the caller. */
export function buildCreationSeedCommandSet(
  base: ProtectedWriteBaseEvidence,
  input: { revisionId: Types.ObjectId; contentType: 'markdown' | 'artifact'; actorId: Types.ObjectId | null; updatedAt: Date },
): CreationSeedCommandSet {
  const identity = getCreationRowIdentity(base);
  return Object.freeze({
    revision: input.revisionId,
    contentType: input.contentType,
    grant: identity.grant,
    grantedUsers: Object.freeze([...identity.grantedUsers]),
    lastUpdateUser: input.actorId,
    updatedAt: input.updatedAt,
  });
}

export interface CommitCreationPageSeedInput {
  validation: Extract<CreationPageWriteValidation, { kind: 'ok' }>;
  commandSet: CreationSeedCommandSet;
  write: (filter: Record<string, unknown>, update: { $set: Record<string, unknown> }) => Promise<{ matchedCount: number }>;
}

/**
 * Write the seed once. The set must be exactly the seed profile's keys and carry the insert's own visibility —
 * a seed cannot be used to change who may read the Page. Zero matches is the conflict; a driver failure is the
 * sanitized operational error.
 */
export async function commitCreationPageSeed(_crowi: Crowi, input: CommitCreationPageSeedInput): Promise<void> {
  const identity = getCreationRowIdentity(input.validation.base);
  const keys = Object.keys(input.commandSet).sort();
  const expected = [...PAGE_CREATION_SEED_PROFILE].sort();
  if (keys.length !== expected.length || !expected.every((key, i) => key === keys[i])) throw new ProtectedPageWriteInputError();
  if (input.commandSet.grant !== identity.grant || !sameObjectIdList(input.commandSet.grantedUsers, identity.grantedUsers))
    throw new ProtectedPageWriteInputError();

  let matched: number;
  try {
    matched = (await input.write(input.validation.predicate, { $set: { ...input.commandSet, grantedUsers: [...input.commandSet.grantedUsers] } })).matchedCount;
  } catch {
    throw new AuthorizationModelOperationalError('protected-page-write');
  }
  if (matched === 0) throw new ProtectedPageWriteConflictError({ code: 'page-write-conflict' });
}

// ---------------------------------------------------------------------------------------------
// The publication of a creation held at its internal path
// ---------------------------------------------------------------------------------------------

/**
 * What the publication of one creation is pinned to: the Page id, the creation's own marker (its id, fence and the
 * generation the publish was captured at) and the fixed seed and initial visibility its receipt names. Captured once
 * by `beginCreationPublicationWrite`; the commit compares against these and never against a fresher read.
 */
export type CreationPublicationIdentity = Readonly<{
  pageId: Types.ObjectId;
  creationId: Types.ObjectId;
  fence: string;
  generation: number;
  internalPath: string;
  requestedPath: string;
  seedRevisionId: Types.ObjectId;
  seedStageId: Types.ObjectId;
  initialGrant: number;
  initialGrantedUsers: readonly Types.ObjectId[];
  contentType: 'markdown' | 'artifact';
  receipt: Readonly<CreationReceipt>;
}>;

/** The digest the staged seed of a creation carries: derived from the Page and the creation, never from an actor vector. */
export function creationStageDigest(pageId: Types.ObjectId, creationId: Types.ObjectId): string {
  return sha256Hex(JSON.stringify(['creation-stage-v1', objectIdHex(pageId), objectIdHex(creationId)]));
}

/** The publish's own unique-path loss: another Page holds the requested path. The creation stays prepared. */
export class CreationPathConflictError extends Error {
  readonly code = 'creation-path-conflict';

  constructor() {
    super('creation path conflict');
    this.name = 'CreationPathConflictError';
  }
}

type CreationRowRead =
  | { kind: 'ok'; snapshot: RawPageWriteSnapshot; receipt: CreationReceipt }
  | { kind: 'missing' }
  | { kind: 'malformed' }
  | { kind: 'not-prepared'; receipt: CreationReceipt | null };

/** One primary read of the row, and the receipt and the write snapshot both derived from that one read. */
async function readCreationRow(crowi: Crowi, pageId: Types.ObjectId): Promise<CreationRowRead> {
  let loaded: Awaited<ReturnType<typeof loadRawCreationWriteSnapshot>>;
  try {
    loaded = await loadRawCreationWriteSnapshot(crowi, pageId);
  } catch (err) {
    if (err instanceof PageEvidenceMalformedError) return { kind: 'malformed' };
    throw err;
  }
  if (!loaded) return { kind: 'missing' };
  const receipt = parseCreationReceipt({ creationReceipt: loaded.receipt });
  if (receipt === 'malformed') return { kind: 'malformed' };
  const snapshot = loaded.snapshot;
  if (!receipt || receipt.state !== 'prepared') return { kind: 'not-prepared', receipt };
  return { kind: 'ok', snapshot, receipt };
}

/** Whether a row is still a prepared creation held by its own marker, with no content pointer, no redirect and no history transition. */
function isHeldCreation(evidence: PageVersionEvidence, receipt: CreationReceipt): boolean {
  const marker = evidence.accessPolicyTransition;
  return (
    marker !== null &&
    marker.kind === CREATION_MARKER_KIND &&
    marker.operationId.equals(receipt.creationId) &&
    evidence.revision === null &&
    evidence.currentRevision === null &&
    evidence.redirectTo === null &&
    evidence.historyTransition === null &&
    evidence.path === creationInternalPath(evidence.pageId)
  );
}

export type BeginCreationPublicationWriteResult =
  | { kind: 'ok'; base: ProtectedWriteBaseEvidence; identity: CreationPublicationIdentity }
  | { kind: 'missing' }
  | { kind: 'malformed' }
  | { kind: 'not-prepared'; state: CreationReceipt['state'] | null }
  | { kind: 'conflict' };

/**
 * C-2(a): capture the creation as it stands — its marker, its generation and its receipt — from one read. Only a
 * row that is still a prepared creation under its own marker, with no content pointer, opens a publication base.
 */
export async function beginCreationPublicationWrite(crowi: Crowi, pageId: Types.ObjectId): Promise<BeginCreationPublicationWriteResult> {
  const read = await readCreationRow(crowi, pageId);
  if (read.kind === 'missing' || read.kind === 'malformed') return { kind: read.kind };
  if (read.kind === 'not-prepared') return { kind: 'not-prepared', state: read.receipt?.state ?? null };
  const evidence = read.snapshot.evidence;
  if (!isHeldCreation(evidence, read.receipt)) return { kind: 'conflict' };
  const marker = evidence.accessPolicyTransition as NonNullable<PageVersionEvidence['accessPolicyTransition']>;
  const identity: CreationPublicationIdentity = Object.freeze({
    pageId,
    creationId: read.receipt.creationId,
    fence: marker.fence,
    generation: evidence.accessGeneration,
    internalPath: evidence.path,
    requestedPath: read.receipt.requestedPath,
    seedRevisionId: read.receipt.seedRevisionId,
    seedStageId: read.receipt.seedStageId,
    initialGrant: read.receipt.initialGrant,
    initialGrantedUsers: Object.freeze([...read.receipt.initialGrantedUsers]),
    contentType: read.receipt.contentType,
    receipt: Object.freeze({ ...read.receipt }),
  });
  return { kind: 'ok', base: mintBase('creation-publication', read.snapshot, null, identity), identity };
}

/** The identity a publication base was opened for. */
export function getCreationPublicationIdentity(base: ProtectedWriteBaseEvidence): CreationPublicationIdentity {
  const state = baseState(base);
  if (state.kind !== 'creation-publication' || !state.publication) throw new ProtectedPageWriteInputError();
  return state.publication;
}

export interface RevalidateCreationPublicationWriteInput {
  base: ProtectedWriteBaseEvidence;
  /** C-2a: the creation's authority decided again on fresh owners immediately before the publish. A refusal publishes nothing. */
  reauthorize: () => Promise<boolean>;
}

export type CreationPublicationValidation =
  | { kind: 'ok'; predicate: Record<string, unknown>; base: ProtectedWriteBaseEvidence }
  | { kind: 'denied' }
  | { kind: 'conflict'; reason: 'content-base-changed' };

/** An import's publication also pins the step that owns the receipt and the seed it staged; nothing else adds a condition. */
function importReceiptPredicate(identity: CreationPublicationIdentity): Record<string, unknown> {
  const owner = identity.receipt.importOwner;
  if (!owner) return {};
  return {
    'creationReceipt.importOwner.runId': owner.runId,
    'creationReceipt.importOwner.stepIndex': owner.stepIndex,
    'creationReceipt.importOwner.planDigest': owner.planDigest,
    'creationReceipt.importOwner.creationKey': owner.creationKey,
    'creationReceipt.importOwner.valuesDigest': owner.valuesDigest,
    'creationReceipt.seedRevisionId': identity.seedRevisionId,
    'creationReceipt.seedStageId': identity.seedStageId,
  };
}

/**
 * The publication's filter pins only what C-2(e) names: the id, the creation's marker id, kind and fence, the
 * captured generation, a prepared receipt of this creation and the absence of a content pointer — never a
 * comparison of the initial field contents. A fence (C-3), a cancel or another publish moves one of those, so the
 * write matches nothing. `accessPolicyTransition: null` is deliberately not required: the marker is the creation's own.
 */
export async function revalidateCreationPublicationWrite(crowi: Crowi, input: RevalidateCreationPublicationWriteInput): Promise<CreationPublicationValidation> {
  const state = baseState(input.base);
  if (state.kind !== 'creation-publication' || !state.publication) throw new ProtectedPageWriteInputError();
  const identity = state.publication;
  if (!(await input.reauthorize())) return { kind: 'denied' };
  const read = await readCreationRow(crowi, identity.pageId);
  if (read.kind !== 'ok' || !isHeldCreation(read.snapshot.evidence, read.receipt)) return { kind: 'conflict', reason: 'content-base-changed' };
  const evidence = read.snapshot.evidence;
  const marker = evidence.accessPolicyTransition as NonNullable<PageVersionEvidence['accessPolicyTransition']>;
  if (!read.receipt.creationId.equals(identity.creationId) || marker.fence !== identity.fence || evidence.accessGeneration !== identity.generation) {
    return { kind: 'conflict', reason: 'content-base-changed' };
  }
  const predicate: Record<string, unknown> = {
    _id: identity.pageId,
    path: identity.internalPath,
    redirectTo: null,
    revision: null,
    currentRevision: null,
    historyTransition: null,
    'accessPolicyTransition.operationId': identity.creationId,
    'accessPolicyTransition.kind': CREATION_MARKER_KIND,
    'accessPolicyTransition.fence': identity.fence,
    accessGeneration: identity.generation,
    'creationReceipt.creationId': identity.creationId,
    'creationReceipt.state': 'prepared',
    ...importReceiptPredicate(identity),
  };
  return { kind: 'ok', predicate, base: input.base };
}

/** What a publication sets. Its visibility and seed come from the receipt; only the pointer is the caller's, resolved for the scope it was accepted under. */
export type CreationPublicationCommandSet = Readonly<{
  path: string;
  effectiveAccessPolicyId: Types.ObjectId | null;
  authorizationPath: string | null;
  revision: Types.ObjectId;
  contentType: 'markdown' | 'artifact';
  grant: number;
  grantedUsers: readonly Types.ObjectId[];
  lastUpdateUser: Types.ObjectId | null;
  updatedAt: Date;
  accessGeneration: number;
  accessPolicyTransition: null;
  'creationReceipt.state': 'published';
}>;

export function buildCreationPublicationCommandSet(
  base: ProtectedWriteBaseEvidence,
  input: { pointer: { effectiveAccessPolicyId: Types.ObjectId | null; authorizationPath: string | null }; actorId: Types.ObjectId | null; updatedAt: Date },
): CreationPublicationCommandSet {
  const identity = getCreationPublicationIdentity(base);
  return Object.freeze({
    path: identity.requestedPath,
    effectiveAccessPolicyId: input.pointer.effectiveAccessPolicyId,
    authorizationPath: input.pointer.authorizationPath,
    revision: identity.seedRevisionId,
    contentType: identity.contentType,
    grant: identity.initialGrant,
    grantedUsers: Object.freeze([...identity.initialGrantedUsers]),
    lastUpdateUser: input.actorId,
    updatedAt: input.updatedAt,
    accessGeneration: identity.generation + 1,
    accessPolicyTransition: null,
    'creationReceipt.state': 'published' as const,
  });
}

export interface CommitCreationPublicationInput {
  validation: Extract<CreationPublicationValidation, { kind: 'ok' }>;
  commandSet: CreationPublicationCommandSet;
  write: (filter: Record<string, unknown>, update: { $set: Record<string, unknown> }) => Promise<{ matchedCount: number }>;
}

/**
 * Write the publication once. The set must be exactly the publication profile's keys and carry the receipt's own
 * path, seed, visibility and the next generation — a publication cannot be used to change who may read the Page.
 * Zero matches is the conflict; a lost unique path is `CreationPathConflictError`; any other driver failure is the
 * sanitized operational error.
 */
export async function commitCreationPublication(_crowi: Crowi, input: CommitCreationPublicationInput): Promise<void> {
  const identity = getCreationPublicationIdentity(input.validation.base);
  const keys = Object.keys(input.commandSet).sort();
  const expected = [...PAGE_CREATION_PUBLICATION_PROFILE].sort();
  if (keys.length !== expected.length || !expected.every((key, i) => key === keys[i])) throw new ProtectedPageWriteInputError();
  const set = input.commandSet;
  if (
    set.grant !== identity.initialGrant ||
    !sameObjectIdList(set.grantedUsers, identity.initialGrantedUsers) ||
    set.path !== identity.requestedPath ||
    !set.revision.equals(identity.seedRevisionId) ||
    set.contentType !== identity.contentType ||
    set.accessGeneration !== identity.generation + 1 ||
    set.accessPolicyTransition !== null ||
    set['creationReceipt.state'] !== 'published'
  ) {
    throw new ProtectedPageWriteInputError();
  }

  let matched: number;
  try {
    matched = (await input.write(input.validation.predicate, { $set: { ...set, grantedUsers: [...set.grantedUsers] } })).matchedCount;
  } catch (err) {
    if (mongoErrorCode(err) === 11000) throw new CreationPathConflictError();
    throw new AuthorizationModelOperationalError('protected-page-write');
  }
  if (matched === 0) throw new ProtectedPageWriteConflictError({ code: 'page-write-conflict' });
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
/** Which kind of attempt each content command may commit: a direct push is a user's, a maintenance rewrite is the operator's. */
const COMMAND_BASE_KINDS: Readonly<Record<PageContentCommandId, readonly ProtectedWriteBaseKind[]>> = {
  'push-revision': ['user'],
  'update-page': ['user', 'maintenance'],
  'maintenance-rewrite': ['maintenance'],
  'import-revision-append': ['import-revision'],
};

export async function commitProtectedPageUpdate(_crowi: Crowi, input: CommitProtectedPageUpdateInput): Promise<void> {
  const profile = PAGE_CONTENT_COMMAND_PROFILES[input.command];
  if (!profile) throw new ProtectedPageWriteInputError();
  if (!COMMAND_BASE_KINDS[input.command].includes(baseState(input.validation.base).kind)) throw new ProtectedPageWriteInputError();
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
export type RevisionAuthorizationStage = {
  id: Types.ObjectId;
  pageId: Types.ObjectId;
  accessVectorDigest: string;
  /** The creation this seed belongs to, on a data import's seed only: a sweep never publishes or removes such a stage. */
  importCreationId?: Types.ObjectId;
};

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
