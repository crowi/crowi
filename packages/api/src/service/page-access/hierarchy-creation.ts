import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import {
  CREATION_MARKER_KIND,
  type CreationCommand,
  type CreationReceipt,
  type CreationReceiptScope,
  creationInternalPath,
  type PageTransitionSourceDigestInputs,
  parseCreationReceipt,
} from 'src/models/access-components';
import { canonicalJson, guarded, isObjectId, mongoErrorCode, sha256Hex } from 'src/models/authorization-model-support';
import type { PageDocument } from 'src/models/page';
import { readRawPageRowForAuthorization } from 'src/models/page';
import { objectIdHex } from 'src/models/page-access-canonical';
import { acquirePageWriteSite } from 'src/models/page-write-site';
import { readPointerOperationGate } from 'src/models/pointer-operation-gate';
import type { RevisionDocument } from 'src/models/revision';
import type { UserDocument } from 'src/models/user';
import { readUserAuthorizationState } from 'src/models/user-authorization-state';
import { allocateContentSequence } from 'src/service/page-history/content-sequence';
import { assertOutboxAllowsContentSave } from 'src/service/page-history/pending-entry-shape';
import { AuthorizationUnstableError, type Decision, getPageAuthorizationService } from '../page-authorization';
import { readActiveUserPrimary, readRequestAuthority } from '../page-authorization-evaluator';
import {
  authorizeHierarchyCreateScope,
  type CommittedContentPointerWrite,
  commitContentPointerWrite,
  isOwnUserPageCreation,
  issueCreationPublicationContentWrite,
  PageWriteIndeterminateError,
  ProtectedPageWriteDeniedError,
  sameCreationScope,
} from '../page-authorization-write';
import { getActivationSnapshot } from './activation-snapshot';
import { readVerifiedBindings, resolveNearestAnchor } from './anchor-resolver';
import { readCreationGenesisPolicy } from './creation-genesis-policy';
import { assertLegacyAuthorizationWritable, getCutoverSnapshot } from './cutover-state';
import {
  type ImportCreationContext,
  ImportCreationContextError,
  type ImportCreationInput,
  type ImportCreationValues,
  importActorKey,
  importOwnerOf,
  readImportCreationContext,
  receiptMatchesImport,
  sameReceiptScope,
} from './import-creation';
import { computeFence } from './page-transition';
import {
  beginCreationPublicationWrite,
  CreationPathConflictError,
  creationStageDigest,
  getProtectedPageWritePendingHistoryEntry,
  ProtectedPageWriteConflictError,
} from './protected-page-write';
import { loadStagedCreationSeed, stageProtectedRevision } from './revision-staging';
import { ensureUserHomeAccessQuietly, isUserHomePagePath, userHomeNameOf } from './user-home-access';

/**
 * Creation without a lease (C): a new Page is staged and inserted where nothing can see it — at an internal path,
 * under its own creation marker, with no content pointer — and is published by one exact compare-and-set that moves
 * it to the requested path with its seed, its first pointer and its initial visibility, and clears the marker.
 *
 * The scope a creation was accepted under (the parent anchor, its policy head, epoch and manifest digest, or for
 * legacy authority only the authority) is fixed in a private receipt at the first successful authorization and is
 * compared again at every publication attempt: a different scope is never adopted, it is refused with
 * `CREATION_SCOPE_CHANGED` and the creation stays prepared until its author resumes or cancels it. A topology
 * operation that reaches a prepared creation fences it (C-3) by advancing the generation the publication pinned, so
 * a publication that captured the row before the topology can no longer land.
 */

const fenceWriter = acquirePageWriteSite('service/page-access/hierarchy-creation.ts#fenceProvisionalCreation');
const cancelWriter = acquirePageWriteSite('service/page-access/hierarchy-creation.ts#cancelHierarchyCreation');
const publicationWriter = acquirePageWriteSite('service/page-access/hierarchy-creation.ts#publishHierarchyCreation');

const PUBLISH_ATTEMPTS = 3;
const SWEEP_BATCH = 100;

/** The creations decided by an actor or an activation: the receipt alone can name them again. */
type ActorCreationContext =
  | Readonly<{ kind: 'user'; actorId: Types.ObjectId; command: 'pages.create' | 'drafts.create' }>
  | Readonly<{ kind: 'system'; command: 'user-home'; activationId: Types.ObjectId; userId: Types.ObjectId }>;

/**
 * Who a creation is for. A system creation is only ever a user's home Page, bound to that user's activation; an import
 * creation is named only by the context its run issued, never rebuilt from a receipt.
 */
export type HierarchyCreationContext = ActorCreationContext | Readonly<{ kind: 'import'; command: 'import.page.create'; importContext: ImportCreationContext }>;

function actorKeyOf(crowi: Crowi, context: HierarchyCreationContext): string {
  if (context.kind === 'import') return importActorKey(readImportCreationContext(crowi, context.importContext).values);
  return context.kind === 'user' ? objectIdHex(context.actorId) : `activation:${objectIdHex(context.activationId)}`;
}

const SYSTEM_ACTOR_KEY = /^activation:([0-9a-f]{24})$/;

/** The initial state a creation is inserted and published with. Fixed before the fingerprint is computed. */
export interface CreationInitialFields {
  grant: number;
  grantedUsers: readonly Types.ObjectId[];
  status: 'published' | 'draft';
  creator: Types.ObjectId | null;
  contentType: 'markdown' | 'artifact';
  format: string;
}

/** The request identity of a creation: who, which command, where, and a digest of what (body, initial ACL, kind). */
export function creationFingerprint(input: { command: CreationCommand; requestedPath: string; bodyDigest: string; initial: CreationInitialFields }): string {
  return sha256Hex(
    canonicalJson({
      version: 1,
      command: input.command,
      requestedPath: input.requestedPath,
      body: input.bodyDigest,
      grant: input.initial.grant,
      grantedUsers: input.initial.grantedUsers.map(objectIdHex),
      status: input.initial.status,
      creator: input.initial.creator ? objectIdHex(input.initial.creator) : null,
      contentType: input.initial.contentType,
      format: input.initial.format,
    }),
  );
}

export const bodyDigestOf = (body: string): string => sha256Hex(body);

/** What of an imported seed its request identity covers beyond the body digest. */
export type ImportSeedIdentity = Readonly<{ metaDigest: string; dateKnown: boolean }>;

/**
 * The request identity of an import's creation: every id, date, scope and policy digest the plan fixed, the seed's
 * digests and the step that owns it. A version of its own, so no ordinary request can share it.
 */
export function importCreationFingerprint(
  values: ImportCreationValues,
  input: { bodyDigest: string; initial: CreationInitialFields; seed: ImportSeedIdentity },
): string {
  const { policy, parentScope, ...identity } = values;
  return sha256Hex(
    canonicalJson({
      version: 2,
      command: 'import.page.create',
      ...identity,
      parentScope,
      policy:
        policy.kind === 'own'
          ? {
              kind: policy.kind,
              policyId: policy.allocation.policyId,
              headRevision: policy.allocation.headRevision,
              manifestId: policy.allocation.manifestId,
              operationId: policy.allocation.operationId,
              digest: policy.digest,
              managerlessConfirmed: policy.managerlessConfirmed,
            }
          : { kind: policy.kind, scope: policy.scope },
      body: input.bodyDigest,
      meta: input.seed.metaDigest,
      dateKnown: input.seed.dateKnown,
      initial: {
        grant: input.initial.grant,
        grantedUsers: input.initial.grantedUsers.map(objectIdHex),
        status: input.initial.status,
        creator: input.initial.creator ? objectIdHex(input.initial.creator) : null,
        contentType: input.initial.contentType,
        format: input.initial.format,
      },
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// Reading receipts
// ---------------------------------------------------------------------------------------------

export type CreationRow = Readonly<{
  pageId: Types.ObjectId;
  path: string;
  receipt: CreationReceipt;
  generation: number;
  marker: { operationId: Types.ObjectId; kind: string; fence: string } | null;
  revision: Types.ObjectId | null;
  creator: Types.ObjectId | null;
  /** The initial legacy ACL the creation was inserted with. */
  grant: number | undefined;
  grantedUsers: readonly Types.ObjectId[];
}>;

/** The row of a creation as the primary holds it now, or why there is none. */
export async function readCreationRow(crowi: Crowi, pageId: Types.ObjectId): Promise<CreationRow | 'missing' | 'malformed' | 'no-receipt'> {
  const row = (await readRawPageRowForAuthorization(crowi, pageId)) as Record<string, unknown> | null;
  if (!row) return 'missing';
  const receipt = parseCreationReceipt(row);
  if (receipt === 'malformed') return 'malformed';
  if (receipt === null) return 'no-receipt';
  const markerRaw = row.accessPolicyTransition as { operationId?: unknown; kind?: unknown; fence?: unknown } | null | undefined;
  const marker =
    markerRaw && isObjectId(markerRaw.operationId) && typeof markerRaw.kind === 'string' && typeof markerRaw.fence === 'string'
      ? { operationId: markerRaw.operationId, kind: markerRaw.kind, fence: markerRaw.fence }
      : null;
  return Object.freeze({
    pageId,
    path: typeof row.path === 'string' ? row.path : '',
    receipt,
    generation: typeof row.accessGeneration === 'number' ? row.accessGeneration : 0,
    marker,
    revision: isObjectId(row.revision) ? row.revision : null,
    creator: isObjectId(row.creator) ? row.creator : null,
    grant: typeof row.grant === 'number' ? row.grant : undefined,
    grantedUsers: Array.isArray(row.grantedUsers) ? row.grantedUsers.filter(isObjectId) : [],
  });
}

/** F-1a for a creation's initial ACL, with ids spelled the way the freeze check compares them. */
function assertInitialAcl(crowi: Crowi, initial: { grant?: number; grantedUsers: readonly Types.ObjectId[]; creator: Types.ObjectId | null }): void {
  assertLegacyAuthorizationWritable(crowi, {
    kind: 'initial-acl',
    grant: initial.grant,
    grantedUsers: initial.grantedUsers.map((id) => String(id)),
    creatorId: initial.creator ? String(initial.creator) : '',
  });
}

/** A prepared receipt with this exact request identity, from the primary. The partial unique index makes it at most one. */
async function findPreparedByIdentity(
  crowi: Crowi,
  identity: { actorKey: string; command: CreationCommand; requestedPath: string; fingerprint: string },
): Promise<Types.ObjectId | null> {
  const row = (await guarded('page', () =>
    crowi.model('Page').collection.findOne(
      {
        'creationReceipt.actorKey': identity.actorKey,
        'creationReceipt.command': identity.command,
        'creationReceipt.requestedPath': identity.requestedPath,
        'creationReceipt.fingerprint': identity.fingerprint,
        'creationReceipt.state': 'prepared',
      },
      { projection: { _id: 1 }, readPreference: 'primary' },
    ),
  )) as { _id: Types.ObjectId } | null;
  return row?._id ?? null;
}

// ---------------------------------------------------------------------------------------------
// The scope
// ---------------------------------------------------------------------------------------------

type ScopeAuthorization = { kind: 'allow'; scope: CreationReceiptScope } | { kind: 'denied'; decision: Exclude<Decision, 'allow'> };

/**
 * The scope `requestedPath` resolves to now under the current authority, without any actor decision: the
 * comparison half of C-2(c). `null` when it cannot be resolved (a broken anchor or root head).
 */
async function currentScope(crowi: Crowi, requestedPath: string): Promise<CreationReceiptScope | null> {
  const authority = readRequestAuthority(crowi);
  if (authority.mode === 'legacy') {
    return { authority: 'legacy', anchorPageId: null, policyId: null, headRevision: null, authorizationEpoch: null, manifestDigest: null };
  }
  const parent = await resolveNearestAnchor(crowi, requestedPath);
  if (parent.kind !== 'ok') return null;
  return {
    authority: 'model',
    anchorPageId: parent.anchor.anchorPageId,
    policyId: parent.anchor.policy._id,
    headRevision: parent.anchor.policy.headRevision,
    authorizationEpoch: parent.anchor.policy.authorizationEpoch,
    manifestDigest: parent.anchor.manifestDigest,
  };
}

/** The activation a system creation is bound to is still the live activation of an active user whose home is exactly this path. */
export async function verifyUserHomeActivation(
  crowi: Crowi,
  input: { activationId: Types.ObjectId; userId: Types.ObjectId; requestedPath: string },
): Promise<boolean> {
  const UserActivation = crowi.model('UserActivation');
  const activation = await UserActivation.findOne({ _id: input.activationId, userId: input.userId }).read('primary').lean().exec();
  if (!activation) return false;
  if (!(await readActiveUserPrimary(crowi, input.userId))) return false;
  const user = (await crowi.model('User').findById(input.userId).read('primary').exec()) as UserDocument | null;
  if (!user) return false;
  return crowi.model('Page').getUserPagePath(user) === input.requestedPath;
}

/**
 * The authority of the creation's own requester: a user's EDIT on the parent scope, or the system activation. An import
 * decides no actor: it is accepted only while the parent scope is still the one its plan fixed.
 */
async function authorizeCreationScope(crowi: Crowi, input: { context: HierarchyCreationContext; requestedPath: string }): Promise<ScopeAuthorization> {
  if (input.context.kind === 'import') {
    const { values, assertLive } = readImportCreationContext(crowi, input.context.importContext);
    await assertLive();
    const scope = await currentScope(crowi, input.requestedPath);
    if (!scope || !sameReceiptScope(scope, values.parentScope)) return { kind: 'denied', decision: 'deny-hidden' };
    return { kind: 'allow', scope };
  }
  if (input.context.kind === 'user') {
    const decided = await authorizeHierarchyCreateScope(crowi, input.requestedPath, input.context.actorId);
    if (decided.decision !== 'allow' || !decided.scope) return { kind: 'denied', decision: decided.decision === 'allow' ? 'deny-hidden' : decided.decision };
    return { kind: 'allow', scope: decided.scope };
  }
  const verified = await verifyUserHomeActivation(crowi, { ...input.context, requestedPath: input.requestedPath });
  if (!verified) return { kind: 'denied', decision: 'deny-hidden' };
  const scope = await currentScope(crowi, input.requestedPath);
  return scope ? { kind: 'allow', scope } : { kind: 'denied', decision: 'deny-hidden' };
}

/**
 * The receipt's requester, as the context its authority is decided under. `null` for an actor key no writer produces,
 * and for an import's receipt, whose context is issued by its run and never rebuilt from the row.
 */
function contextOfReceipt(receipt: CreationReceipt, creator: Types.ObjectId | null): ActorCreationContext | null {
  if (receipt.command === 'import.page.create') return null;
  if (receipt.command === 'user-home') {
    const match = SYSTEM_ACTOR_KEY.exec(receipt.actorKey);
    if (!match || !creator) return null;
    return { kind: 'system', command: 'user-home', activationId: new Types.ObjectId(match[1]), userId: creator };
  }
  if (!/^[0-9a-f]{24}$/.test(receipt.actorKey)) return null;
  return { kind: 'user', actorId: new Types.ObjectId(receipt.actorKey), command: receipt.command };
}

// ---------------------------------------------------------------------------------------------
// Prepare (C-1)
// ---------------------------------------------------------------------------------------------

/** Ids, dates and last updater of a creation, decided by the caller before it is prepared. */
export type ReservedCreation = Readonly<{
  pageId: Types.ObjectId;
  creationId: Types.ObjectId;
  seedRevisionId: Types.ObjectId;
  seedStageId: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
  lastUpdateUser: Types.ObjectId | null;
}>;

export interface PrepareHierarchyCreationInput {
  context: HierarchyCreationContext;
  requestedPath: string;
  bodyDigest: string;
  initial: CreationInitialFields;
  /** Build the seed Revision for a Page that does not exist yet: a detached snapshot of `{ _id: pageId, path: requestedPath }`. */
  prepareSeed: (ids: { pageId: Types.ObjectId; revisionId: Types.ObjectId }) => Promise<RevisionDocument>;
  /** The creation's terminal insert, owned by the Page model's own static. */
  insert: (doc: Record<string, unknown>) => Promise<void>;
  reserved?: ReservedCreation;
  /** Required for an import creation. */
  importSeed?: ImportSeedIdentity;
}

export type PrepareHierarchyCreationResult =
  | { kind: 'prepared'; pageId: Types.ObjectId; reused: boolean }
  | { kind: 'denied'; decision: Exclude<Decision, 'allow'> }
  | { kind: 'stage-failed' };

export const creationTargetDigest = (creationId: Types.ObjectId, requestedPath: string): string =>
  sha256Hex(JSON.stringify(['creation-v1', objectIdHex(creationId), requestedPath]));

/**
 * C-1: authorize, stage the seed under fixed ids, then insert the Page at its internal path with its creation
 * marker and prepared receipt. A prepared creation with the same request identity is reused (its staged seed and
 * scope included); a concurrent insert of the same identity loses to the unique index and reuses the winner. A
 * published or cancelled receipt is never matched: a new request after either makes a new creation.
 *
 * With `reserved` the creation may only be the reserved Page: any other row holding the identity or the reserved id
 * is a conflict, and nothing is staged or inserted over it.
 */
export async function prepareHierarchyCreation(crowi: Crowi, input: PrepareHierarchyCreationInput): Promise<PrepareHierarchyCreationResult> {
  if (!getActivationSnapshot(crowi).arms['page-marker-producers']) throw new ProtectedPageWriteDeniedError('deny-hidden');
  // F-1a, for every creation context (user, draft, user home): before the seed is staged or anything is inserted.
  assertInitialAcl(crowi, input.initial);
  const actorKey = actorKeyOf(crowi, input.context);
  const issued = input.context.kind === 'import' ? readImportCreationContext(crowi, input.context.importContext) : null;
  let fingerprint: string;
  if (input.context.kind === 'import') {
    if (!issued || !input.importSeed || !input.reserved) throw new ProtectedPageWriteDeniedError('deny-hidden');
    const { requestedPath, reserved } = input;
    const planned = issued.values;
    if (
      requestedPath !== planned.requestedPath ||
      objectIdHex(reserved.pageId) !== planned.pageId ||
      objectIdHex(reserved.creationId) !== planned.creationId ||
      objectIdHex(reserved.seedRevisionId) !== planned.seedRevisionId ||
      objectIdHex(reserved.seedStageId) !== planned.seedStageId
    ) {
      throw new ImportCreationContextError();
    }
    fingerprint = importCreationFingerprint(issued.values, { bodyDigest: input.bodyDigest, initial: input.initial, seed: input.importSeed });
  } else {
    fingerprint = creationFingerprint({
      command: input.context.command,
      requestedPath: input.requestedPath,
      bodyDigest: input.bodyDigest,
      initial: input.initial,
    });
  }
  const identity = { actorKey, command: input.context.command, requestedPath: input.requestedPath, fingerprint };

  const authorized = await authorizeCreationScope(crowi, { context: input.context, requestedPath: input.requestedPath });
  if (authorized.kind === 'denied') return authorized;

  const { reserved } = input;
  const reservationConflict = () => new ProtectedPageWriteConflictError({ code: 'page-write-conflict' });
  const existing = await findPreparedByIdentity(crowi, identity);
  if (existing) {
    if (reserved && !existing.equals(reserved.pageId)) throw reservationConflict();
    return { kind: 'prepared', pageId: existing, reused: true };
  }
  // Before the stage: re-staging the seed of a published Page would only fail as `stage-failed`, hiding the cause.
  if (reserved && (await readRawPageRowForAuthorization(crowi, reserved.pageId))) throw reservationConflict();

  const pageId = reserved?.pageId ?? new Types.ObjectId();
  const creationId = reserved?.creationId ?? new Types.ObjectId();
  const revisionId = reserved?.seedRevisionId ?? new Types.ObjectId();
  const stageId = reserved?.seedStageId ?? new Types.ObjectId();

  const seed = await input.prepareSeed({ pageId, revisionId });
  if (!seed._id.equals(revisionId) || !seed.page?.equals(pageId)) return { kind: 'stage-failed' };
  const staged = await stageProtectedRevision(crowi, {
    revision: seed,
    identity: { stageId, revisionId },
    pageId,
    accessVectorDigest: creationStageDigest(pageId, creationId),
    ...(issued ? { importCreationId: creationId } : {}),
  });
  if (staged.kind !== 'accepted') return { kind: 'stage-failed' };

  const internalPath = creationInternalPath(pageId);
  const present = <T>(value: T) => ({ present: true as const, value });
  const sourceDigestInputs: PageTransitionSourceDigestInputs = {
    sourceGeneration: 0,
    effectiveAccessPolicyId: present(null),
    path: internalPath,
    status: present(input.initial.status),
    creator: present(input.initial.creator),
    grant: present(input.initial.grant),
    grantedUsers: present([...input.initial.grantedUsers]),
  };
  const fence = computeFence({
    operationId: creationId,
    kind: CREATION_MARKER_KIND,
    targetDigest: creationTargetDigest(creationId, input.requestedPath),
    pageId,
    sourceDigestInputs,
  });
  const receipt: CreationReceipt = {
    creationId,
    actorKey,
    command: input.context.command,
    requestedPath: input.requestedPath,
    fingerprint,
    seedRevisionId: revisionId,
    seedStageId: stageId,
    initialGrant: input.initial.grant,
    initialGrantedUsers: [...input.initial.grantedUsers],
    contentType: input.initial.contentType,
    scope: authorized.scope,
    state: 'prepared',
    lastFencedBy: null,
    ...(issued ? { importOwner: importOwnerOf(issued.values) } : {}),
  };
  const now = new Date();
  const doc = {
    _id: pageId,
    path: internalPath,
    creator: input.initial.creator,
    lastUpdateUser: reserved ? reserved.lastUpdateUser : input.initial.creator,
    createdAt: reserved?.createdAt ?? now,
    updatedAt: reserved?.updatedAt ?? now,
    redirectTo: null,
    grant: input.initial.grant,
    grantedUsers: [...input.initial.grantedUsers],
    status: input.initial.status,
    effectiveAccessPolicyId: null,
    accessGeneration: 0,
    accessPolicyTransition: { operationId: creationId, kind: CREATION_MARKER_KIND, fence, sourceDigestInputs },
    creationReceipt: receipt,
  };
  for (let attempt = 1; ; attempt++) {
    try {
      await input.insert(doc);
      break;
    } catch (err) {
      if (mongoErrorCode(err) !== 11000) throw err;
      // Another request with the same identity inserted first. While it is prepared it is the creation this request
      // resumes, and this attempt's stage stays unadopted and invisible.
      const winner = await findPreparedByIdentity(crowi, identity);
      if (reserved && !winner?.equals(reserved.pageId)) throw reservationConflict();
      if (winner) return { kind: 'prepared', pageId: winner, reused: true };
      // The winner already published or was cancelled, so it no longer holds the identity: this request is a new
      // creation of its own, and its publication meets the occupied path like any other.
      if (attempt >= 2) throw err;
    }
  }
  return { kind: 'prepared', pageId, reused: false };
}

// ---------------------------------------------------------------------------------------------
// Finish (C-2)
// ---------------------------------------------------------------------------------------------

/** Who asks for a publication. The authority decided is always the receipt's own requester, never the asker's. */
export type CreationRequester =
  | Readonly<{ kind: 'author'; actorId: Types.ObjectId }>
  | Readonly<{ kind: 'admin' }>
  | Readonly<{ kind: 'internal' }>
  | Readonly<{ kind: 'import'; importContext: ImportCreationContext }>;

export type FinishHierarchyCreationResult =
  | { kind: 'created'; pageId: Types.ObjectId; page: PageDocument }
  | { kind: 'published'; pageId: Types.ObjectId }
  | { kind: 'pending'; pageId: Types.ObjectId; code: 'gate-busy' | 'contended' | 'indeterminate' | 'seed-missing' | 'malformed' }
  | { kind: 'scope-changed'; pageId: Types.ObjectId }
  | { kind: 'cancelled'; pageId: Types.ObjectId }
  | { kind: 'path-conflict'; pageId: Types.ObjectId }
  | { kind: 'denied'; pageId: Types.ObjectId; decision: Exclude<Decision, 'allow'> }
  | { kind: 'not-found' };

/**
 * Whether the asker may drive this creation at all: its author (never for a system receipt), or an explicit admin /
 * internal driver. An import's creation is driven only by the import requester of the same step, and by nobody else.
 */
function requesterMatches(crowi: Crowi, requester: CreationRequester, row: CreationRow): boolean {
  const { receipt } = row;
  if (requester.kind === 'import') {
    const { values } = readImportCreationContext(crowi, requester.importContext);
    return receiptMatchesImport(values, row.pageId, receipt) && row.creator !== null && objectIdHex(row.creator) === values.creatorId;
  }
  if (receipt.command === 'import.page.create') return false;
  if (requester.kind !== 'author') return true;
  return receipt.command !== 'user-home' && receipt.actorKey === objectIdHex(requester.actorId);
}

/** The owners C-2a captures on both sides of its decision: the authority, the parent scope and the actor's own state. */
async function captureCreationOwners(crowi: Crowi, receipt: CreationReceipt, context: ActorCreationContext): Promise<string> {
  const authority = readRequestAuthority(crowi);
  const scope = await currentScope(crowi, receipt.requestedPath);
  const actorId = context.kind === 'user' ? context.actorId : context.userId;
  const active = await readActiveUserPrimary(crowi, actorId);
  const state = await readUserAuthorizationState(crowi, actorId);
  return canonicalJson({
    authority,
    scope: scope
      ? {
          ...scope,
          anchorPageId: scope.anchorPageId ? objectIdHex(scope.anchorPageId) : null,
          policyId: scope.policyId ? objectIdHex(scope.policyId) : null,
        }
      : null,
    active,
    generation: state.generation,
    roles: state.roleIds.map(objectIdHex).sort(),
  });
}

type ReauthorizationRefusal = 'scope-changed' | Exclude<Decision, 'allow'> | 'gate-busy' | 'unstable' | 'policy-unavailable';

/**
 * C-2(c) and C-2a for one attempt: the gate is still empty at the epoch captured in (b), the authority and the scope
 * resolved now equal the receipt's, and the requester's authority holds on owners read identically before and after.
 */
async function reauthorizeCreation(
  crowi: Crowi,
  input: { receipt: CreationReceipt; context: ActorCreationContext; gateEpoch: number },
): Promise<{ ok: true } | { ok: false; refusal: ReauthorizationRefusal }> {
  const gate = await readPointerOperationGate(crowi);
  if (gate.operationId !== null || gate.epoch !== input.gateEpoch) return { ok: false, refusal: 'gate-busy' };
  const before = await captureCreationOwners(crowi, input.receipt, input.context);
  const scope = await currentScope(crowi, input.receipt.requestedPath);
  if (!scope || !sameCreationScope(scope, input.receipt.scope)) return { ok: false, refusal: 'scope-changed' };
  let decision: Decision;
  if (input.context.kind === 'system') {
    decision = (await verifyUserHomeActivation(crowi, { ...input.context, requestedPath: input.receipt.requestedPath })) ? 'allow' : 'deny-hidden';
  } else if (!(await readActiveUserPrimary(crowi, input.context.actorId))) {
    // Legacy authority takes an active account for granted on a request; a resume or sweep runs without one.
    decision = 'deny-hidden';
  } else if (scope.authority === 'legacy') {
    const service = getPageAuthorizationService(crowi);
    const resolved = await service.resolveAccessContext(input.context.actorId, { kind: 'query' });
    if (resolved.kind === 'unstable') return { ok: false, refusal: 'unstable' };
    decision = resolved.kind === 'ok' ? await service.decideScope(null, resolved.context, 'edit') : 'deny-hidden';
  } else {
    const parent = await resolveNearestAnchor(crowi, input.receipt.requestedPath);
    if (parent.kind !== 'ok') return { ok: false, refusal: 'scope-changed' };
    const bindings = await readVerifiedBindings(crowi, parent.anchor.policy);
    if (!bindings) return { ok: false, refusal: 'scope-changed' };
    const service = getPageAuthorizationService(crowi);
    const resolved = await service.resolveAccessContext(input.context.actorId, { kind: 'page', pageIds: [] });
    if (resolved.kind === 'unstable') return { ok: false, refusal: 'unstable' };
    decision = resolved.kind === 'ok' ? await service.decidePolicyLevel(bindings, resolved.context, 'edit') : 'deny-hidden';
    if (await isOwnUserPageCreation(crowi, input.receipt.requestedPath, input.context.actorId)) decision = 'allow';
  }
  const after = await captureCreationOwners(crowi, input.receipt, input.context);
  if (before !== after) return { ok: false, refusal: 'unstable' };
  if (decision !== 'allow') return { ok: false, refusal: decision };
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------
// The policy a publication points at
// ---------------------------------------------------------------------------------------------

type PublicationPolicy = { kind: 'ok'; effectiveAccessPolicyId: Types.ObjectId | null; evidence: string } | { kind: 'unavailable' };

/**
 * The pointer a publication writes: the parent scope's verified policy, or the Page's own verified genesis policy. An
 * own policy that is absent or not exactly the planned one gives nothing to publish; it never falls back to the
 * parent. Legacy authority writes no pointer.
 */
async function resolveCreationPublicationPolicy(
  crowi: Crowi,
  input: { importInput: ImportCreationInput | null; pageId: Types.ObjectId; scope: CreationReceiptScope },
): Promise<PublicationPolicy> {
  const policy = input.importInput?.values.policy;
  if (policy?.kind !== 'own') {
    const effectiveAccessPolicyId = input.scope.authority === 'model' ? input.scope.policyId : null;
    return { kind: 'ok', effectiveAccessPolicyId, evidence: `parent:${effectiveAccessPolicyId ? objectIdHex(effectiveAccessPolicyId) : ''}` };
  }
  const genesis = await readCreationGenesisPolicy(crowi, input.pageId, {
    policyId: new Types.ObjectId(policy.allocation.policyId),
    headRevision: policy.allocation.headRevision,
    digest: policy.digest,
  });
  if (genesis.kind !== 'ready') return { kind: 'unavailable' };
  const { head } = genesis;
  return {
    kind: 'ok',
    effectiveAccessPolicyId: head._id,
    evidence: `own:${objectIdHex(head._id)}:${head.headRevision}:${head.authorizationEpoch}:${policy.digest}`,
  };
}

/** A value a caller's check threw: it reaches the caller as it is, never classified as an outcome of the publication. */
type Thrown = { error: unknown };

/**
 * The import's last-moment check: the caller's own confirmation of who may read, then the scope and the policy as
 * captured, then that the step is still held and the gate is still empty at the captured epoch.
 */
async function reauthorizeImportCreation(
  crowi: Crowi,
  input: {
    importInput: ImportCreationInput;
    receipt: CreationReceipt;
    pageId: Types.ObjectId;
    gateEpoch: number;
    policyEvidence: string;
    thrown: Thrown[];
  },
): Promise<{ ok: true } | { ok: false; refusal: ReauthorizationRefusal }> {
  const ofCaller = async <T>(check: () => Promise<T>): Promise<T> => {
    try {
      return await check();
    } catch (error) {
      input.thrown.push({ error });
      throw error;
    }
  };
  if (!(await ofCaller(input.importInput.confirmPublication))) return { ok: false, refusal: 'deny-hidden' };
  const scope = await currentScope(crowi, input.receipt.requestedPath);
  if (!scope || !sameCreationScope(scope, input.receipt.scope)) return { ok: false, refusal: 'scope-changed' };
  const policy = await resolveCreationPublicationPolicy(crowi, { importInput: input.importInput, pageId: input.pageId, scope });
  if (policy.kind !== 'ok' || policy.evidence !== input.policyEvidence) return { ok: false, refusal: 'policy-unavailable' };
  await ofCaller(input.importInput.assertLive);
  const gate = await readPointerOperationGate(crowi);
  if (gate.operationId !== null || gate.epoch !== input.gateEpoch) return { ok: false, refusal: 'gate-busy' };
  return { ok: true };
}

/**
 * The publication's terminal write, in the order every content-pointer writer keeps: the outbox gate before the
 * write, the exact publication compare-and-set at this file's own site, then the content sequence, which never turns
 * an accepted publication into a failed one.
 */
async function publishHierarchyCreation(
  crowi: Crowi,
  pageId: Types.ObjectId,
  publication: ReturnType<typeof issueCreationPublicationContentWrite>,
  revision: RevisionDocument,
  options: { sequence: boolean },
): Promise<CommittedContentPointerWrite> {
  await assertOutboxAllowsContentSave(crowi, pageId, getProtectedPageWritePendingHistoryEntry(publication.base));
  const committed = await commitContentPointerWrite(crowi, {
    context: publication,
    revision,
    write: (filter, update) => publicationWriter.updateOne(crowi, filter, update),
  });
  // An import's history is numbered by the import itself.
  if (options.sequence) await allocateContentSequence(crowi, pageId, revision._id);
  return committed;
}

/**
 * C-2: publish a prepared creation. Each attempt captures the row (a) and the gate (b) in that order, compares the
 * scope (c), re-checks the requester on fresh owners (d / C-2a) and issues the one exact publication (e). A missed
 * compare-and-set starts again from a new capture, at most three times; a held gate publishes nothing. The receipt
 * is never changed by a refusal.
 */
export async function finishHierarchyCreation(
  crowi: Crowi,
  input: { pageId: Types.ObjectId; requester: CreationRequester },
): Promise<FinishHierarchyCreationResult> {
  const pageId = input.pageId;
  const Page = crowi.model('Page');
  for (let attempt = 1; attempt <= PUBLISH_ATTEMPTS; attempt++) {
    const row = await readCreationRow(crowi, pageId);
    if (row === 'missing' || row === 'no-receipt') return { kind: 'not-found' };
    if (row === 'malformed') return { kind: 'pending', pageId, code: 'malformed' };
    if (!requesterMatches(crowi, input.requester, row)) return { kind: 'not-found' };
    if (row.receipt.state === 'published') return { kind: 'published', pageId };
    if (row.receipt.state === 'cancelled') return { kind: 'cancelled', pageId };
    const importInput = input.requester.kind === 'import' ? readImportCreationContext(crowi, input.requester.importContext) : null;
    const actorContext = importInput ? null : contextOfReceipt(row.receipt, row.creator);
    if (!importInput && !actorContext) return { kind: 'pending', pageId, code: 'malformed' };
    // F-1a on a resent receipt: under the model authority a private legacy ACL accepted earlier is not published as
    // an inherited one. A frozen cutover still lets the maintenance resolve what was accepted before it froze.
    if (getCutoverSnapshot(crowi).mode === 'model') assertInitialAcl(crowi, { grant: row.grant, grantedUsers: row.grantedUsers, creator: row.creator });

    // (a) the row, then (b) the gate.
    const begun = await beginCreationPublicationWrite(crowi, pageId);
    if (begun.kind === 'missing') return { kind: 'not-found' };
    if (begun.kind === 'malformed') return { kind: 'pending', pageId, code: 'malformed' };
    if (begun.kind === 'not-prepared') {
      if (begun.state === 'published') return { kind: 'published', pageId };
      if (begun.state === 'cancelled') return { kind: 'cancelled', pageId };
      return { kind: 'not-found' };
    }
    if (begun.kind === 'conflict') continue;
    const gate = await readPointerOperationGate(crowi);
    if (gate.operationId !== null) return { kind: 'pending', pageId, code: 'gate-busy' };

    // (c) the scope the creation was accepted under, against the scope the requested path resolves to now.
    const scope = await currentScope(crowi, row.receipt.requestedPath);
    if (!scope || !sameCreationScope(scope, row.receipt.scope)) return { kind: 'scope-changed', pageId };

    const seed = await loadStagedCreationSeed(crowi, { revisionId: row.receipt.seedRevisionId, pageId, stageId: row.receipt.seedStageId });
    if (seed.kind === 'unreadable') return { kind: 'pending', pageId, code: 'indeterminate' };
    if (seed.kind !== 'ok') return { kind: 'pending', pageId, code: 'seed-missing' };

    // The seed of an import is the planned one, and its attribution is what the publication records.
    let seedAttribution: { authorId: Types.ObjectId; createdAt: Date } | null = null;
    if (importInput) {
      const { authorId, seedCreatedAt } = importInput.values;
      const author = seed.revision.author as unknown as Types.ObjectId | undefined;
      if (seed.revision.path !== row.receipt.requestedPath || String(author) !== authorId || seed.revision.createdAt?.toISOString() !== seedCreatedAt) {
        return { kind: 'pending', pageId, code: 'seed-missing' };
      }
      seedAttribution = { authorId: new Types.ObjectId(authorId), createdAt: new Date(seedCreatedAt) };
    }

    const policy = await resolveCreationPublicationPolicy(crowi, { importInput, pageId, scope });
    if (policy.kind !== 'ok') return { kind: 'pending', pageId, code: 'indeterminate' };

    let refusal: ReauthorizationRefusal | null = null;
    const thrown: Thrown[] = [];
    const actorId = actorContext ? (actorContext.kind === 'user' ? actorContext.actorId : actorContext.userId) : (seedAttribution?.authorId ?? null);
    const publication = issueCreationPublicationContentWrite({
      actorId,
      ...(seedAttribution ? { updatedAt: seedAttribution.createdAt } : {}),
      base: begun.base,
      contentType: row.receipt.contentType,
      // The pointer compared above: model authority's verified policy, and no pointer under legacy authority.
      pointer: { effectiveAccessPolicyId: policy.effectiveAccessPolicyId, authorizationPath: row.receipt.requestedPath },
      reauthorize: async () => {
        const outcome = importInput
          ? await reauthorizeImportCreation(crowi, {
              importInput,
              receipt: row.receipt,
              pageId,
              gateEpoch: gate.epoch,
              policyEvidence: policy.evidence,
              thrown,
            })
          : await reauthorizeCreation(crowi, { receipt: row.receipt, context: actorContext as ActorCreationContext, gateEpoch: gate.epoch });
        if (!outcome.ok) refusal = outcome.refusal;
        return outcome.ok;
      },
    });

    let committed: CommittedContentPointerWrite;
    try {
      committed = await publishHierarchyCreation(crowi, pageId, publication, seed.revision, { sequence: !importInput });
    } catch (err) {
      if (thrown.length > 0) throw thrown[0].error;
      if (err instanceof CreationPathConflictError) return { kind: 'path-conflict', pageId };
      if (err instanceof ProtectedPageWriteDeniedError) {
        const reason = refusal as ReauthorizationRefusal | null;
        if (reason === 'scope-changed') return { kind: 'scope-changed', pageId };
        if (reason === 'gate-busy') return { kind: 'pending', pageId, code: 'gate-busy' };
        if (reason === 'unstable') continue;
        if (reason === 'policy-unavailable') return { kind: 'pending', pageId, code: 'indeterminate' };
        return { kind: 'denied', pageId, decision: reason ?? 'deny-hidden' };
      }
      if (err instanceof ProtectedPageWriteConflictError) continue;
      if (err instanceof PageWriteIndeterminateError) return { kind: 'pending', pageId, code: 'indeterminate' };
      if (err instanceof AuthorizationUnstableError) continue;
      throw err;
    }

    // An import raises no create event and answers with no Page snapshot.
    if (importInput) return { kind: 'published', pageId };
    const page = await Page.snapshotCommittedWrite(committed);
    const actor = await crowi.model('User').findById(actorId).exec();
    if (row.receipt.command !== 'drafts.create') crowi.event('Page').emit('create', page, actor);
    // The user page's own access is in place before the creation is answered; an unfinished one is retried later.
    if (isUserHomePagePath(row.receipt.requestedPath)) await ensureUserHomeAccessQuietly(crowi, userHomeNameOf(row.receipt.requestedPath) as string);
    return { kind: 'created', pageId, page };
  }
  return { kind: 'pending', pageId, code: 'contended' };
}

// ---------------------------------------------------------------------------------------------
// Cancel (C-4) and fence (C-3)
// ---------------------------------------------------------------------------------------------

export type CancelHierarchyCreationResult =
  | { kind: 'cancelled'; pageId: Types.ObjectId; replay: boolean }
  | { kind: 'published'; pageId: Types.ObjectId }
  | { kind: 'indeterminate'; pageId: Types.ObjectId }
  | { kind: 'not-found' };

/**
 * Cancel a prepared creation: the exact compare-and-set of a prepared receipt with no content pointer, at the
 * generation read, to `cancelled` and the next generation. The marker stays, so the row stays hidden as a
 * tombstone; its id is never inserted again. A published creation (or one whose publication cannot be ruled out)
 * is never cancelled.
 */
export async function cancelHierarchyCreation(
  crowi: Crowi,
  input: { pageId: Types.ObjectId; requester: CreationRequester },
): Promise<CancelHierarchyCreationResult> {
  for (let attempt = 1; attempt <= PUBLISH_ATTEMPTS; attempt++) {
    const row = await readCreationRow(crowi, input.pageId);
    if (row === 'missing' || row === 'no-receipt' || row === 'malformed')
      return row === 'malformed' ? { kind: 'indeterminate', pageId: input.pageId } : { kind: 'not-found' };
    // An import's creation is never cancelled: aborting an import restores a backup.
    if (row.receipt.command === 'import.page.create' || !requesterMatches(crowi, input.requester, row)) return { kind: 'not-found' };
    if (row.receipt.state === 'cancelled') return { kind: 'cancelled', pageId: input.pageId, replay: true };
    if (row.receipt.state === 'published' || row.revision !== null) return { kind: 'published', pageId: input.pageId };
    if (!row.marker || row.marker.kind !== CREATION_MARKER_KIND || !row.marker.operationId.equals(row.receipt.creationId)) {
      return { kind: 'indeterminate', pageId: input.pageId };
    }
    const result = await guarded('page', () =>
      cancelWriter.updateOne(
        crowi,
        {
          _id: input.pageId,
          revision: null,
          accessGeneration: row.generation,
          'accessPolicyTransition.operationId': row.receipt.creationId,
          'accessPolicyTransition.kind': CREATION_MARKER_KIND,
          'creationReceipt.creationId': row.receipt.creationId,
          'creationReceipt.state': 'prepared',
        },
        { $set: { 'creationReceipt.state': 'cancelled', accessGeneration: row.generation + 1 } },
      ),
    );
    if (result.matchedCount === 1) return { kind: 'cancelled', pageId: input.pageId, replay: false };
  }
  return { kind: 'indeterminate', pageId: input.pageId };
}

export type FenceProvisionalCreationResult = { kind: 'fenced'; replay: boolean } | { kind: 'published' } | { kind: 'gone' } | { kind: 'contended' };

/**
 * C-3: a topology that reaches a prepared creation in its region advances the creation's generation and records
 * itself as the fencing operation, so a publication captured before it can no longer match. Path, seed and pointer
 * stay as they are, and the creation is not a member the topology moves. The same operation fences once: a
 * resend that finds itself recorded does nothing. A creation that published first is a normal Page to the caller.
 */
export async function fenceProvisionalCreation(
  crowi: Crowi,
  input: { pageId: Types.ObjectId; operationId: Types.ObjectId },
): Promise<FenceProvisionalCreationResult> {
  for (let attempt = 1; attempt <= PUBLISH_ATTEMPTS; attempt++) {
    const row = await readCreationRow(crowi, input.pageId);
    if (row === 'missing' || row === 'no-receipt' || row === 'malformed') return { kind: 'gone' };
    if (row.receipt.state === 'published') return { kind: 'published' };
    if (row.receipt.state === 'cancelled') return { kind: 'gone' };
    if (row.receipt.lastFencedBy?.equals(input.operationId)) return { kind: 'fenced', replay: true };
    const result = await guarded('page', () =>
      fenceWriter.updateOne(
        crowi,
        {
          _id: input.pageId,
          revision: null,
          accessGeneration: row.generation,
          'accessPolicyTransition.operationId': row.receipt.creationId,
          'accessPolicyTransition.kind': CREATION_MARKER_KIND,
          'creationReceipt.creationId': row.receipt.creationId,
          'creationReceipt.state': 'prepared',
        },
        { $set: { accessGeneration: row.generation + 1, 'creationReceipt.lastFencedBy': input.operationId } },
      ),
    );
    if (result.matchedCount === 1) return { kind: 'fenced', replay: false };
  }
  return { kind: 'contended' };
}

// ---------------------------------------------------------------------------------------------
// The explicit sweep (C-5)
// ---------------------------------------------------------------------------------------------

export type CreationSweepIssue = {
  code:
    | 'creation-scope-changed'
    | 'creation-seed-missing'
    | 'creation-actor-refused'
    | 'creation-path-conflict'
    | 'creation-malformed'
    | 'creation-pending'
    | 'creation-import-unpublished';
  pageId: string;
};

export type CreationSweepResult = { published: number; issues: CreationSweepIssue[]; next: Types.ObjectId | null };

/**
 * One administrator-invoked batch over prepared creations in `_id` order. Each is published only when its staged
 * seed and its requester's authority still hold under the scope it was accepted under; anything else is reported by
 * id and a fixed code and left prepared. Nothing here moves a creation to a wider scope, and cancelled receipts are
 * not visited at all.
 */
export async function sweepHierarchyCreations(crowi: Crowi, input: { after: Types.ObjectId | null; limit?: number }): Promise<CreationSweepResult> {
  const limit = Math.min(input.limit ?? SWEEP_BATCH, SWEEP_BATCH);
  const filter: Record<string, unknown> = { 'creationReceipt.state': 'prepared' };
  if (input.after) filter._id = { $gt: input.after };
  const rows = (await guarded('page', () =>
    crowi
      .model('Page')
      .collection.find(filter, { projection: { _id: 1 }, sort: { 'creationReceipt.state': 1, _id: 1 }, limit: limit + 1, readPreference: 'primary' })
      .toArray(),
  )) as unknown as { _id: Types.ObjectId }[];
  const batch = rows.slice(0, limit);
  const result: CreationSweepResult = { published: 0, issues: [], next: null };
  for (const { _id } of batch) {
    const pageId = objectIdHex(_id);
    const row = await readCreationRow(crowi, _id);
    if (typeof row !== 'string' && row.receipt.command === 'import.page.create') {
      result.issues.push({ code: 'creation-import-unpublished', pageId });
      continue;
    }
    const outcome = await finishHierarchyCreation(crowi, { pageId: _id, requester: { kind: 'admin' } });
    switch (outcome.kind) {
      case 'created':
        result.published += 1;
        break;
      case 'scope-changed':
        result.issues.push({ code: 'creation-scope-changed', pageId });
        break;
      case 'denied':
        result.issues.push({ code: 'creation-actor-refused', pageId });
        break;
      case 'path-conflict':
        result.issues.push({ code: 'creation-path-conflict', pageId });
        break;
      case 'pending':
        result.issues.push({
          code: outcome.code === 'seed-missing' ? 'creation-seed-missing' : outcome.code === 'malformed' ? 'creation-malformed' : 'creation-pending',
          pageId,
        });
        break;
      default:
        break;
    }
  }
  const last = batch[batch.length - 1];
  if (rows.length > limit && last) result.next = last._id;
  return result;
}

/** Which of `pageIds` still wait, hidden, for an import to publish them. A broken receipt counts, so its policy is left alone. */
export async function readUnpublishedImportPageIds(crowi: Crowi, pageIds: readonly Types.ObjectId[]): Promise<ReadonlySet<string>> {
  if (pageIds.length === 0) return new Set();
  const rows = (await guarded('page', () =>
    crowi
      .model('Page')
      .collection.find(
        { _id: { $in: [...pageIds] }, 'creationReceipt.command': 'import.page.create', 'creationReceipt.state': 'prepared' },
        { projection: { _id: 1 }, readPreference: 'primary' },
      )
      .toArray(),
  )) as unknown as { _id: Types.ObjectId }[];
  return new Set(rows.map((row) => objectIdHex(row._id)));
}

/** How many prepared creations exist, and up to `limit` of their ids: the recovery inventory's view. */
export async function listPreparedCreations(crowi: Crowi, input: { limit: number }): Promise<{ count: number; pageIds: string[] }> {
  const Page = crowi.model('Page');
  const filter = { 'creationReceipt.state': 'prepared' };
  const [count, rows] = await Promise.all([
    guarded('page', () => Page.collection.countDocuments(filter, { readPreference: 'primary' })),
    guarded('page', () =>
      Page.collection
        .find(filter, { projection: { _id: 1 }, sort: { 'creationReceipt.state': 1, _id: 1 }, limit: input.limit, readPreference: 'primary' })
        .toArray(),
    ),
  ]);
  return { count, pageIds: (rows as unknown as { _id: Types.ObjectId }[]).map((row) => objectIdHex(row._id)) };
}

/** A creation that was accepted but did not publish in this request. Carries the Page id and a fixed kind, nothing else. */
export class CreationNotPublishedError extends Error {
  readonly kind: 'pending' | 'scope-changed' | 'path-conflict' | 'cancelled';
  readonly pageId: Types.ObjectId;
  readonly code: string;

  constructor(kind: CreationNotPublishedError['kind'], pageId: Types.ObjectId, code: string = kind) {
    super(`page creation not published: ${kind}`);
    this.name = 'CreationNotPublishedError';
    this.kind = kind;
    this.pageId = pageId;
    this.code = code;
  }
}

/** Map a finish result that did not create a Page onto the error a model static throws for it, or `null` for a creation. */
export function creationErrorOf(result: FinishHierarchyCreationResult): Error | null {
  switch (result.kind) {
    case 'created':
      return null;
    case 'published':
      return new CreationNotPublishedError('pending', result.pageId, 'published');
    case 'pending':
      return new CreationNotPublishedError('pending', result.pageId, result.code);
    case 'scope-changed':
      return new CreationNotPublishedError('scope-changed', result.pageId);
    case 'path-conflict':
      return new CreationNotPublishedError('path-conflict', result.pageId);
    case 'cancelled':
      return new CreationNotPublishedError('cancelled', result.pageId);
    case 'denied':
      return new Error('Page is not granted for the user'); // PAGE_GRANT_ERROR
    case 'not-found':
      return new Error('Page not found');
  }
}

/**
 * The creation adapters this build publishes through the protocol: the user's Page create, the draft create and the
 * system home creation. A declaration the creation tests back, read by the `creation-protocol` closure.
 */
export const CREATION_PUBLICATION_ADAPTERS: Readonly<Record<'user' | 'draft' | 'user-home', boolean>> = Object.freeze({
  user: true,
  draft: true,
  'user-home': true,
});
