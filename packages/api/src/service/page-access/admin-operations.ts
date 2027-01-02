import { randomBytes } from 'node:crypto';
import type { AccessChangeCommand } from '@crowi/api-contract';
import { Types } from 'mongoose';
import { ROLE_SYNC_PROVIDER_NAME } from 'src/auth/external-roles';
import type Crowi from 'src/crowi';
import {
  type AuthorizationAuditEventEntry,
  type AuthorizationAuditKind,
  appendAuthorizationAuditEvent,
  readAuthorizationAuditEventByOperationId,
} from 'src/models/authorization-audit-event';
import { type AuthorizationAuditProposal, isAuthorizationAuditProposal } from 'src/models/authorization-audit-proposal';
import { AuthorizationModelValidationError, canonicalJson, isRecord, SnapshotIntegrityError, sha256Hex } from 'src/models/authorization-model-support';
import {
  type AuthorizationOperationDocument,
  readAuthorizationOperationByIdentity,
  readAuthorizationOperationPrimary,
} from 'src/models/authorization-operation';
import { isLowercaseObjectIdHex, type LowercaseObjectIdHex, objectIdHex } from 'src/models/page-access-canonical';
import { readPolicyByScope } from 'src/models/page-access-policy';
import {
  type AdminRoleResult,
  applyRoleWrite,
  checkRoleAdminWriteAvailability,
  deactivateRole,
  preflightRoleDeactivation,
  type RoleWriteValues,
  readActiveRoles,
  readRoleAdminWriteEvidence,
  readRoleDeactivationState,
  releaseRoleAdminReservation,
  reserveRoleAdminWrite,
} from 'src/models/role';
import { cleanupRoleExternalKeys } from 'src/models/role-external-key';
import {
  applyRoleExternalKeyWrite,
  type ExternalKeyAction,
  type ExternalKeyPair,
  type ExternalKeyWriteResult,
  readRoleExternalKeyWriteEvidence,
  releaseRoleExternalKeyReservation,
  reserveRoleExternalKeyWrite,
} from 'src/models/role-external-key-write-state';
import { addRoleMembership, removeRoleMembership } from 'src/models/role-membership';
import {
  type AcceptedActorCas,
  assessManagerLoss,
  compareAndSetRoleIds,
  MAX_ROLES_PER_USER,
  type ManagerLossDigest,
  type ManagerLossResult,
  readRoleIdsCasEvidence,
  readUserAuthorizationState,
  reconcileActorRelations,
  replayRoleRemoval,
} from 'src/models/user-authorization-state';
import {
  assertLiveImportStep,
  IMPORT_ACTOR_KEY_PREFIX,
  IMPORT_MEMBERSHIP_ADD_COMMAND,
  IMPORT_ROLE_CREATE_COMMAND,
  type ImportIntentContext,
  type ImportStepContext,
  importIntentContextOf,
  isImportOperation,
  matchesImportOperation,
  SYSTEM_IMPORT_AUDIT_DETAIL,
} from 'src/service/import/authority';
import type { PlannedMembership, PlannedRole } from 'src/service/import/people-roles';
import { readRequestAuthority } from '../page-authorization-evaluator';
import { runPlanValidationGate, wrapResumerWithPlanSettlement } from './access-change-execution';
import { readRoleMappingConfirmationFacts } from './admin-role-reads';
import type {
  AuditAppender,
  AuthorizationOperationPorts,
  DurableIntentEvidence,
  DurableIntentEvidenceInspector,
  InvalidationPublisher,
} from './authorization-operation-types';
import {
  type AuthorizationOperationDispatcher,
  type AuthorizationOperationResumer,
  advanceOperationProgress,
  beginAuthorizationOperation,
  consumeFreshStartPermit,
  createAuthorizationOperationDispatcher,
  createDefaultAuthorizationPorts,
  createOperationHandle,
  type DispatchContext,
  type FreshStartPermit,
  failAuthorizationOperationAfterConflict,
  failAuthorizationOperationBeforeStart,
  failAuthorizationOperationInvalidIntent,
  inspectPolicyIntentEvidence,
  type OperationHandle,
  parseCommonIntent,
  type ResumeOutcome,
  readOperationProgress,
  readPlanContext,
  readPolicyEditIntent,
  renewOperation,
  requireRecovery,
  runActorStateStep,
  runPolicyHeadStep,
  type SettleResult,
  settleOperationFromEvidence,
} from './authorization-operations';
import { createClaimChangeResumer, createVisibilityResumer } from './mutation-operations';
import { registerPageAccessOperationResumers } from './operation-registration';
import {
  type CanonicalBindingDigest,
  createSnapshot,
  type DestructiveReason,
  type SnapshotConfirmation,
  type UnvalidatedBinding,
  validatePageAccessBindings,
} from './policy-bindings';
import { isRoleSyncingProvider, ownershipRefusal, readRoleOwnership } from './role-ownership';

/**
 * The four administrative operation kinds: Role writes (create, update, external-key set / unset / label), Role
 * deletion, membership changes and the root-policy replacement. Each runs on the shared operation protocol:
 * a fixed intent accepted once per idempotency key, a domain compare-and-set that stores its own receipt,
 * then the audit and invalidation obligations, then one terminal result built only from that receipt.
 *
 * A request that finds its evidence cannot be judged stays pending and flagged; nothing here guesses a
 * success or a failure. Without a registered invalidation port an applied change stays pending too, and
 * the route reports it as accepted-but-not-finished rather than as a success.
 */

export type AdminOperationKind = 'role-write' | 'role-delete' | 'membership-change' | 'policy-edit';
export type RoleWriteAction = 'create' | 'update' | ExternalKeyAction;
export type MembershipAction = 'add' | 'remove';
export type AdminAction = RoleWriteAction | 'delete' | MembershipAction | 'root-replace';

/** The success discriminant stored in an operation's result. Never `failed`, and a success never carries `failure`. */
export type SuccessKind = 'applied' | 'applied-then-superseded';

// ---------------------------------------------------------------------------------------------
// Audit descriptor
// ---------------------------------------------------------------------------------------------

/** What one admin operation's audit row will say. Server-built before begin, stored in the intent, never taken from a client. */
export type AdminAuditDescriptor = {
  at: string;
  /** `null` only on a data import's `system-import` row. */
  actorId: string | null;
  kind: AuthorizationAuditKind;
  target: { roleId?: string; userId?: string; policyId?: string; pageId?: string; provider?: string };
  outcome: 'succeeded';
  detail?: string;
  /** Set only when the operation executes an approved permission-change plan. */
  proposal?: AuthorizationAuditProposal;
};

const AUDIT_KIND_OF: Record<AdminAction, AuthorizationAuditKind> = {
  create: 'role.create',
  update: 'role.update',
  'external-key.set': 'external-key.set',
  'external-key.unset': 'external-key.unset',
  // A label change has no audit kind of its own; its descriptor's `detail` tells it apart.
  'external-key.label': 'external-key.set',
  delete: 'role.delete',
  add: 'membership.add',
  remove: 'membership.remove',
  'root-replace': 'root-policy.replace',
};

const DETAIL_CODE = /^[a-z0-9-]{1,64}$/;
const CONFIRMATION_DIGEST = /^[0-9a-f]{64}$/;
export const EXTERNAL_KEY_PROVIDER = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const EXTERNAL_SYNC_DETAIL_PREFIX = 'external-sync-';

/** A null actor is the data import's alone: `system-import`, on a Role creation, a membership addition or a Page. */
const isImportAuditActor = (audit: Record<string, unknown>): boolean =>
  audit.actorId === null &&
  audit.detail === SYSTEM_IMPORT_AUDIT_DETAIL &&
  (audit.kind === 'role.create' || audit.kind === 'membership.add' || audit.kind === 'page.import');

const hasAuditActor = (audit: Record<string, unknown>): boolean =>
  isImportAuditActor(audit) || (isLowercaseObjectIdHex(audit.actorId) && audit.detail !== SYSTEM_IMPORT_AUDIT_DETAIL);

const isExternalKeyAction = (action: unknown): action is ExternalKeyAction =>
  action === 'external-key.set' || action === 'external-key.unset' || action === 'external-key.label';

const isCanonicalIso = (value: unknown): value is string =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;

/** The target keys each action's audit row names, taken from the fixed domain intent. */
function expectedAuditTarget(kind: AdminOperationKind, intent: Record<string, unknown>): { action: AdminAction; target: Record<string, string> } | null {
  switch (kind) {
    case 'role-write': {
      const write = readRoleWriteIntent(intent);
      if (!write) return null;
      const roleId = objectIdHex(write.roleId);
      if (write.action === 'create' || write.action === 'update') return { action: write.action, target: { roleId } };
      return { action: write.action, target: { roleId, provider: write.pair.provider } };
    }
    case 'role-delete': {
      const roleId = intent.roleId;
      return isLowercaseObjectIdHex(roleId) ? { action: 'delete', target: { roleId } } : null;
    }
    case 'membership-change': {
      const membership = readMembershipIntent(intent);
      if (!membership) return null;
      return { action: membership.action, target: { roleId: objectIdHex(membership.roleId), userId: objectIdHex(membership.userId) } };
    }
    case 'policy-edit': {
      const policy = readPolicyEditIntent({ intent });
      return policy ? { action: 'root-replace', target: { policyId: objectIdHex(policy.policyId) } } : null;
    }
  }
}

/**
 * The stored audit descriptor of an admin operation, checked against the operation's own fixed intent:
 * every required field present, the kind of this action, exactly this action's target keys with this
 * intent's ids, `succeeded`. Anything else — absent, null, a missing field, a mismatch — is refused, so no
 * operation starts, and no resumed one reaches a success, without the audit row its change must leave.
 */
export function validateAdminAuditDescriptor(kind: AdminOperationKind, intent: unknown): AdminAuditDescriptor | null {
  if (!isRecord(intent)) return null;
  const audit = intent.audit;
  if (!isRecord(audit)) return null;
  const expected = expectedAuditTarget(kind, intent);
  if (!expected) return null;
  const allowedKeys = new Set(['at', 'actorId', 'kind', 'target', 'outcome', 'detail', 'proposal']);
  if (Object.keys(audit).some((key) => !allowedKeys.has(key))) return null;
  if (!isCanonicalIso(audit.at) || !hasAuditActor(audit)) return null;
  if (audit.actorId === null && !('importContext' in intent)) return null;
  if (audit.kind !== AUDIT_KIND_OF[expected.action] || audit.outcome !== 'succeeded') return null;
  if (audit.detail !== undefined && (typeof audit.detail !== 'string' || !DETAIL_CODE.test(audit.detail))) return null;
  if (audit.proposal !== undefined && !isAuthorizationAuditProposal(audit.proposal)) return null;
  const target = audit.target;
  if (!isRecord(target)) return null;
  const targetKeys = Object.keys(target).sort();
  if (targetKeys.join() !== Object.keys(expected.target).sort().join()) return null;
  for (const [key, value] of Object.entries(expected.target)) if (target[key] !== value) return null;
  return audit as AdminAuditDescriptor;
}

/** The audit kinds a link claim or its share record leaves; they are not admin operations. */
const LINK_AUDIT_KINDS: readonly AuthorizationAuditKind[] = ['link-claim.add', 'link-claim.remove', 'link-share.regenerate'];

/** Whether a stored descriptor is well formed on its own (the appender has no intent to compare it with). */
function isWellFormedDescriptor(audit: unknown): audit is AdminAuditDescriptor {
  if (!isRecord(audit)) return false;
  if (!isCanonicalIso(audit.at) || !hasAuditActor(audit) || audit.outcome !== 'succeeded') return false;
  if (![...Object.values(AUDIT_KIND_OF), ...LINK_AUDIT_KINDS, 'page.import'].includes(audit.kind as AuthorizationAuditKind)) return false;
  if (audit.detail !== undefined && (typeof audit.detail !== 'string' || !DETAIL_CODE.test(audit.detail))) return false;
  if (audit.proposal !== undefined && !isAuthorizationAuditProposal(audit.proposal)) return false;
  if (!isRecord(audit.target)) return false;
  for (const [key, value] of Object.entries(audit.target)) {
    if (key === 'provider') {
      if (typeof value !== 'string' || !EXTERNAL_KEY_PROVIDER.test(value)) return false;
    } else if (!['roleId', 'userId', 'policyId', 'pageId'].includes(key) || !isLowercaseObjectIdHex(value)) {
      return false;
    }
  }
  return true;
}

/** A stored row's target with its ids as hex strings, the form an expected target is written in. */
export const auditTargetStrings = (target: AuthorizationAuditEventEntry['target']): Record<string, string> =>
  Object.fromEntries(Object.entries(target).map(([key, value]) => [key, typeof value === 'string' ? value : value.toHexString()]));

/**
 * The production audit port for the four kinds: it writes the operation's stored descriptor as the
 * administrators-only audit row, keyed by the operation id. A malformed descriptor is refused, so the
 * obligation stays pending instead of writing a row that says something else. A null actor is accepted only
 * by the appender holding the data import's step, which also confirms the stored row is that very one.
 */
export function createAdminAuditAppender(importStep?: ImportStepContext): AuditAppender {
  return async (crowi, payload) => {
    if (!isRecord(payload) || typeof payload.operationId !== 'string' || !isLowercaseObjectIdHex(payload.operationId)) {
      throw new AuthorizationModelValidationError('admin-operations', 'audit payload');
    }
    const audit = payload.audit;
    if (!isWellFormedDescriptor(audit)) throw new AuthorizationModelValidationError('admin-operations', 'audit descriptor');
    if (audit.actorId === null && !importStep) throw new AuthorizationModelValidationError('admin-operations', 'audit actor');
    const target: { roleId?: Types.ObjectId; userId?: Types.ObjectId; policyId?: Types.ObjectId; pageId?: Types.ObjectId; provider?: string } = {};
    if (audit.target.roleId) target.roleId = new Types.ObjectId(audit.target.roleId);
    if (audit.target.userId) target.userId = new Types.ObjectId(audit.target.userId);
    if (audit.target.policyId) target.policyId = new Types.ObjectId(audit.target.policyId);
    if (audit.target.pageId) target.pageId = new Types.ObjectId(audit.target.pageId);
    if (audit.target.provider) target.provider = audit.target.provider;
    await appendAuthorizationAuditEvent(
      crowi,
      {
        operationId: payload.operationId,
        at: new Date(audit.at),
        actorId: audit.actorId === null ? null : new Types.ObjectId(audit.actorId),
        kind: audit.kind,
        target,
        outcome: audit.outcome,
        ...(audit.detail ? { detail: audit.detail } : {}),
        ...(audit.proposal ? { proposal: audit.proposal } : {}),
      },
      importStep,
    );
    if (audit.actorId !== null) return;
    // `existing` alone does not prove the row says what this step says.
    const stored = await readAuthorizationAuditEventByOperationId(crowi, payload.operationId);
    const matches =
      stored !== null &&
      stored.actorId === null &&
      stored.at.toISOString() === audit.at &&
      stored.kind === audit.kind &&
      stored.outcome === audit.outcome &&
      stored.detail === audit.detail &&
      canonicalJson(auditTargetStrings(stored.target)) === canonicalJson(audit.target);
    if (!matches) throw new AuthorizationModelValidationError('admin-operations', 'audit mismatch');
  };
}

// ---------------------------------------------------------------------------------------------
// Recovery repair adapters (D-3 / D-9)
// ---------------------------------------------------------------------------------------------

const ADMIN_KINDS: readonly string[] = ['role-write', 'role-delete', 'membership-change'];

/** The admin kind a stored operation is, when it is one: the root policy replacement is the only admin `policy-edit`. */
function adminKindOf(operation: Pick<AuthorizationOperationDocument, 'kind' | 'command'>): AdminOperationKind | null {
  if (ADMIN_KINDS.includes(String(operation.kind))) return operation.kind as AdminOperationKind;
  if (operation.kind === 'policy-edit' && operation.command === ROOT_REPLACE_COMMAND) return 'policy-edit';
  return null;
}

export type RepairAuditDescriptor = { kind: 'descriptor'; descriptor: AdminAuditDescriptor } | { kind: 'none' } | { kind: 'invalid' };

/**
 * D-3: the audit a known operation a repair drives must leave, checked against the operation's own fixed intent the
 * way its owner checks it. An admin kind must carry its full descriptor and a link claim carries one about its own Page
 * (one accepted before claims were audited carries none); every other known kind's contract is no audit row at all, so
 * a stored descriptor there is as invalid as a missing one on an admin kind.
 */
export function readRepairAuditDescriptor(operation: Pick<AuthorizationOperationDocument, 'kind' | 'command' | 'intent'>): RepairAuditDescriptor {
  const kind = adminKindOf(operation);
  if (kind) {
    const descriptor = validateAdminAuditDescriptor(kind, operation.intent);
    return descriptor ? { kind: 'descriptor', descriptor } : { kind: 'invalid' };
  }
  if (operation.kind === 'claim-change' && isRecord(operation.intent) && operation.intent.audit !== null) {
    const { audit, pageId } = operation.intent;
    return isWellFormedDescriptor(audit) && LINK_AUDIT_KINDS.includes(audit.kind) && audit.target.pageId === pageId
      ? { kind: 'descriptor', descriptor: audit }
      : { kind: 'invalid' };
  }
  return isRecord(operation.intent) && operation.intent.audit === null ? { kind: 'none' } : { kind: 'invalid' };
}

/**
 * D-9: what closing an admin operation as unproven converges, without guessing its outcome. A membership change brings
 * the actor's relation rows to the current canonical state; a Role write or deletion gives back only the reservations
 * it still holds in the `reserved` phase (an issuing or applied receipt stays as evidence). A policy edit keeps the
 * current head. Nothing here re-applies the stored intent.
 */
export async function convergeClosedAdminOperation(crowi: Crowi, operation: AuthorizationOperationDocument): Promise<'done' | 'not-admin'> {
  const kind = adminKindOf(operation);
  if (!kind) return 'not-admin';
  switch (kind) {
    case 'membership-change': {
      const membership = readMembershipIntent(operation.intent);
      if (membership) await reconcileActorRelations(crowi, membership.userId);
      return 'done';
    }
    case 'role-write': {
      const write = readRoleWriteIntent(operation.intent);
      if (!write) return 'done';
      await releaseRoleAdminReservation(crowi, { roleId: write.roleId, operationId: operation._id });
      if (isExternalKeyWrite(write)) await releaseRoleExternalKeyReservation(crowi, { operationId: operation._id, pair: write.pair });
      return 'done';
    }
    case 'role-delete': {
      const intent = operation.intent;
      if (isRecord(intent) && isLowercaseObjectIdHex(intent.roleId))
        await releaseRoleAdminReservation(crowi, { roleId: new Types.ObjectId(intent.roleId), operationId: operation._id });
      return 'done';
    }
    case 'policy-edit':
      return 'done';
  }
}

// ---------------------------------------------------------------------------------------------
// Intents
// ---------------------------------------------------------------------------------------------

/** The member count and `manage` flag an administrator was shown before a Role's first mapping to a role-syncing provider. */
export type RoleMappingConfirmation = { memberCount: number; managesPolicy: boolean };

type ExternalKeyCommand =
  | { action: 'external-key.set'; roleId: Types.ObjectId; pair: ExternalKeyPair; label?: string; confirmation?: RoleMappingConfirmation }
  | { action: 'external-key.unset'; roleId: Types.ObjectId; pair: ExternalKeyPair }
  | { action: 'external-key.label'; roleId: Types.ObjectId; pair: ExternalKeyPair; label: string | null };

type RoleWriteIntent =
  | { action: 'create'; roleId: Types.ObjectId; values: RoleWriteValues & { displayName: string }; stateRevision?: Types.ObjectId; createdAt?: Date }
  | { action: 'update'; roleId: Types.ObjectId; expectedNormalizedName?: string; expectedStateRevision?: Types.ObjectId | null; values: RoleWriteValues }
  | ExternalKeyCommand;

const isExternalKeyWrite = (write: RoleWriteIntent): write is ExternalKeyCommand => isExternalKeyAction(write.action);

function readMappingConfirmation(raw: unknown): RoleMappingConfirmation | null {
  if (!isRecord(raw)) return null;
  const { memberCount, managesPolicy } = raw;
  if (typeof memberCount !== 'number' || !Number.isSafeInteger(memberCount) || memberCount < 0 || typeof managesPolicy !== 'boolean') return null;
  return { memberCount, managesPolicy };
}

/**
 * A plan's captured `stateRevision`, stored as lowercase hex (or `null` for a Role that never had one). `undefined`
 * means the intent compares nothing, and `'invalid'` is a stored value that is neither.
 */
function readExpectedStateRevision(raw: unknown): Types.ObjectId | null | undefined | 'invalid' {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  return isLowercaseObjectIdHex(raw) ? new Types.ObjectId(raw) : 'invalid';
}

function readValues(raw: unknown): RoleWriteValues | null {
  if (!isRecord(raw)) return null;
  const values: RoleWriteValues = {};
  if (raw.displayName !== undefined) {
    if (typeof raw.displayName !== 'string') return null;
    values.displayName = raw.displayName;
  }
  if (raw.description !== undefined) {
    if (typeof raw.description !== 'string') return null;
    values.description = raw.description;
  }
  if (raw.color !== undefined) {
    if (raw.color !== null && typeof raw.color !== 'string') return null;
    values.color = raw.color as string | null;
  }
  if (raw.order !== undefined) {
    if (typeof raw.order !== 'number' || !Number.isFinite(raw.order)) return null;
    values.order = raw.order;
  }
  return values;
}

function readRoleWriteIntent(intent: unknown): RoleWriteIntent | null {
  if (!isRecord(intent) || !isRecord(intent.roleWrite)) return null;
  const write = intent.roleWrite;
  if (!isLowercaseObjectIdHex(write.roleId)) return null;
  const roleId = new Types.ObjectId(write.roleId);
  if (write.action === 'create') {
    const values = readValues(write.values);
    if (!values || typeof values.displayName !== 'string') return null;
    const create = { action: 'create' as const, roleId, values: { ...values, displayName: values.displayName } };
    if (intent.importContext === undefined) return create;
    if (!isLowercaseObjectIdHex(write.stateRevision) || !isCanonicalIso(write.createdAt)) return null;
    return { ...create, stateRevision: new Types.ObjectId(write.stateRevision), createdAt: new Date(write.createdAt) };
  }
  if (write.action === 'update') {
    const values = readValues(write.values);
    if (!values) return null;
    if (write.expectedNormalizedName !== undefined && typeof write.expectedNormalizedName !== 'string') return null;
    if (values.displayName !== undefined && typeof write.expectedNormalizedName !== 'string') return null;
    const expectedStateRevision = readExpectedStateRevision(write.expectedStateRevision);
    if (expectedStateRevision === 'invalid') return null;
    return {
      action: 'update',
      roleId,
      values,
      ...(typeof write.expectedNormalizedName === 'string' ? { expectedNormalizedName: write.expectedNormalizedName } : {}),
      ...(expectedStateRevision !== undefined ? { expectedStateRevision } : {}),
    };
  }
  if (!isExternalKeyAction(write.action)) return null;
  const raw = write.pair;
  if (!isRecord(raw) || typeof raw.provider !== 'string' || typeof raw.externalId !== 'string') return null;
  const pair = { provider: raw.provider, externalId: raw.externalId };
  switch (write.action) {
    case 'external-key.set': {
      if (write.label !== undefined && typeof write.label !== 'string') return null;
      const confirmation = write.confirmation === undefined ? undefined : readMappingConfirmation(write.confirmation);
      if (confirmation === null) return null;
      return {
        action: write.action,
        roleId,
        pair,
        ...(typeof write.label === 'string' ? { label: write.label } : {}),
        ...(confirmation ? { confirmation } : {}),
      };
    }
    case 'external-key.unset':
      return { action: write.action, roleId, pair };
    case 'external-key.label':
      if (write.label !== null && typeof write.label !== 'string') return null;
      return { action: write.action, roleId, pair, label: write.label };
  }
}

type MembershipIntent = {
  action: MembershipAction;
  userId: Types.ObjectId;
  roleId: Types.ObjectId;
  expectedGeneration: number;
  nextRoleIds: Types.ObjectId[] | null;
  confirmationDigest: string | null;
  /** A plan's captured role set of the user; the post-acceptance validation compares it, the command itself does not read it. */
  expectedRoleIds: Types.ObjectId[] | null;
  /** Set when role sync issued this change: the only way it may touch a Role that provider owns. */
  externalSyncProvider: string | null;
};

/**
 * The sync marker is kept in the stored intent, so a resumed operation is judged exactly like a new one. A
 * plan's intent never carries it, whatever its `detail` says.
 */
function readExternalSyncProvider(intent: Record<string, unknown>): string | null {
  if (readPlanContext(intent) !== null) return null;
  const detail = isRecord(intent.audit) ? intent.audit.detail : undefined;
  if (typeof detail !== 'string' || !detail.startsWith(EXTERNAL_SYNC_DETAIL_PREFIX)) return null;
  const provider = detail.slice(EXTERNAL_SYNC_DETAIL_PREFIX.length);
  return ROLE_SYNC_PROVIDER_NAME.test(provider) ? provider : null;
}

function readMembershipIntent(intent: unknown): MembershipIntent | null {
  if (!isRecord(intent) || !isRecord(intent.membership)) return null;
  const m = intent.membership;
  if (m.action !== 'add' && m.action !== 'remove') return null;
  if (!isLowercaseObjectIdHex(m.userId) || !isLowercaseObjectIdHex(m.roleId)) return null;
  if (typeof m.expectedGeneration !== 'number' || !Number.isSafeInteger(m.expectedGeneration) || m.expectedGeneration < 0) return null;
  let nextRoleIds: Types.ObjectId[] | null = null;
  if (m.action === 'add') {
    if (!Array.isArray(m.nextRoleIds) || !m.nextRoleIds.every(isLowercaseObjectIdHex)) return null;
    nextRoleIds = (m.nextRoleIds as string[]).map((id) => new Types.ObjectId(id));
  }
  let expectedRoleIds: Types.ObjectId[] | null = null;
  if (m.expectedRoleIds !== undefined) {
    if (!Array.isArray(m.expectedRoleIds) || !m.expectedRoleIds.every(isLowercaseObjectIdHex)) return null;
    expectedRoleIds = (m.expectedRoleIds as string[]).map((id) => new Types.ObjectId(id));
  }
  if (
    m.confirmationDigest !== undefined &&
    m.confirmationDigest !== null &&
    (typeof m.confirmationDigest !== 'string' || !CONFIRMATION_DIGEST.test(m.confirmationDigest))
  )
    return null;
  return {
    action: m.action,
    userId: new Types.ObjectId(m.userId),
    roleId: new Types.ObjectId(m.roleId),
    expectedGeneration: m.expectedGeneration,
    nextRoleIds,
    confirmationDigest: typeof m.confirmationDigest === 'string' ? m.confirmationDigest : null,
    expectedRoleIds,
    externalSyncProvider: readExternalSyncProvider(intent),
  };
}

/**
 * The membership intent as one execution reads it. A plan operation compares the generation its post-acceptance
 * validation latched, not the one captured when the plan was proposed (the window between them is far longer than a
 * raw request's, and a claim or link-share step moves the generation without changing the role set). Every reader of
 * the expected generation goes through this value, so none of them can still see the proposal-time number.
 */
function readExecutableMembership(operation: Pick<AuthorizationOperationDocument, 'intent' | 'progress'>): MembershipIntent | null {
  const membership = readMembershipIntent(operation.intent);
  if (!membership || readPlanContext(operation.intent) === null) return membership;
  const latch = readOperationProgress(operation).planValidation;
  return latch?.code === 'passed' && typeof latch.actorGeneration === 'number' ? { ...membership, expectedGeneration: latch.actorGeneration } : membership;
}

type PolicyEditIntent = {
  policyId: Types.ObjectId;
  policyRevision: LowercaseObjectIdHex;
  expectedHeadRevision: LowercaseObjectIdHex | null;
  bindings: UnvalidatedBinding[];
  confirmation: { destructive: false } | { destructive: true; digest: string; reason: DestructiveReason };
};

const DESTRUCTIVE_REASONS: readonly DestructiveReason[] = ['no-actionable-manager', 'predecessor-unreadable', 'root-everyone-lowered'];

function readRootPolicyIntent(operation: Pick<AuthorizationOperationDocument, 'intent'>): PolicyEditIntent | null {
  const policy = readPolicyEditIntent(operation);
  const intent = operation.intent;
  if (!policy || !isRecord(intent) || !Array.isArray(intent.bindings)) return null;
  const bindings: UnvalidatedBinding[] = [];
  for (const raw of intent.bindings) {
    if (!isRecord(raw) || typeof raw.principalType !== 'string' || typeof raw.principalId !== 'string' || typeof raw.level !== 'string') return null;
    bindings.push({ principalType: raw.principalType, principalId: raw.principalId, level: raw.level });
  }
  const c = intent.confirmation;
  if (!isRecord(c)) return null;
  let confirmation: PolicyEditIntent['confirmation'];
  if (c.destructive === false) confirmation = { destructive: false };
  else if (c.destructive === true && typeof c.digest === 'string' && DESTRUCTIVE_REASONS.includes(c.reason as DestructiveReason))
    confirmation = { destructive: true, digest: c.digest, reason: c.reason as DestructiveReason };
  else return null;
  return {
    policyId: policy.policyId,
    policyRevision: policy.policyRevision as LowercaseObjectIdHex,
    expectedHeadRevision: policy.expectedHeadRevision as LowercaseObjectIdHex | null,
    bindings,
    confirmation,
  };
}

/** The intent of a stored admin operation, checked in full: its kind's domain part, the common part, and the audit descriptor against both. */
function readAdminIntent(kind: AdminOperationKind, operation: Pick<AuthorizationOperationDocument, 'intent'>): { ok: true } | { ok: false; code: string } {
  const common = parseCommonIntent(operation.intent);
  if (!common.ok) return { ok: false, code: common.code };
  const intent = operation.intent as Record<string, unknown>;
  const invalidation = common.value.invalidation;
  switch (kind) {
    case 'role-write': {
      const write = readRoleWriteIntent(intent);
      if (!write) return { ok: false, code: 'role-write-intent-invalid' };
      if (invalidation.kind !== 'role' || invalidation.roleId !== objectIdHex(write.roleId)) return { ok: false, code: 'invalidation-descriptor-missing' };
      break;
    }
    case 'role-delete': {
      if (!isLowercaseObjectIdHex(intent.roleId) || readExpectedStateRevision(intent.expectedStateRevision) === 'invalid')
        return { ok: false, code: 'role-delete-intent-invalid' };
      if (invalidation.kind !== 'role' || invalidation.roleId !== intent.roleId) return { ok: false, code: 'invalidation-descriptor-missing' };
      break;
    }
    case 'membership-change': {
      const membership = readMembershipIntent(intent);
      if (!membership) return { ok: false, code: 'membership-intent-invalid' };
      if (invalidation.kind !== 'actor' || invalidation.userId !== objectIdHex(membership.userId))
        return { ok: false, code: 'invalidation-descriptor-missing' };
      break;
    }
    case 'policy-edit': {
      const policy = readRootPolicyIntent(operation);
      if (!policy) return { ok: false, code: 'policy-intent-invalid' };
      if (invalidation.kind !== 'policy' || invalidation.policyId !== objectIdHex(policy.policyId))
        return { ok: false, code: 'invalidation-descriptor-missing' };
      break;
    }
  }
  if (!validateAdminAuditDescriptor(kind, intent)) return { ok: false, code: 'audit-descriptor-missing' };
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------
// Success envelopes and their HTTP mapping
// ---------------------------------------------------------------------------------------------

export type AdminSuccessInput =
  | { kind: 'role-write'; action: 'create' | 'update'; operationId: Types.ObjectId; role: AdminRoleResult }
  | { kind: 'role-write'; action: ExternalKeyAction; operationId: Types.ObjectId; externalKey: ExternalKeyWriteResult }
  | { kind: 'role-delete'; operationId: Types.ObjectId; roleId: Types.ObjectId }
  | { kind: 'membership-change'; success: SuccessKind; operationId: Types.ObjectId; roleIds: readonly Types.ObjectId[]; generation: number }
  | { kind: 'policy-edit'; success: SuccessKind; operationId: Types.ObjectId; policyId: Types.ObjectId; policyRevision: string };

/** The result an admin operation stores on success: a plain envelope built only from this operation's own receipt. */
export function buildAdminSuccessResult(input: AdminSuccessInput): Record<string, unknown> {
  const operationId = objectIdHex(input.operationId);
  switch (input.kind) {
    case 'role-write':
      if ('role' in input) return { kind: 'applied', operationId, role: { ...input.role } };
      return { kind: 'applied', operationId, externalKey: { ...input.externalKey } };
    case 'role-delete':
      return { kind: 'applied', operationId, roleId: objectIdHex(input.roleId), status: 'inactive' };
    case 'membership-change':
      return { kind: input.success, operationId, roleIds: [...input.roleIds].map(objectIdHex).sort(), generation: input.generation };
    case 'policy-edit':
      return { kind: input.success, operationId, policyId: objectIdHex(input.policyId), policyRevision: input.policyRevision };
  }
}

export type AdminSuccessResponse = { status: 200 | 201; body: Record<string, unknown> };

const isSuccessKind = (value: unknown): value is SuccessKind => value === 'applied' || value === 'applied-then-superseded';

/**
 * The HTTP status and body of a succeeded admin operation, from its stored terminal result and its fixed kind
 * and action alone. The first response and every same-key replay go through here, so they are identical; the
 * current Role, User or policy head is never read to rebuild them. Anything that is not a well-formed stored
 * success of this kind is `null`.
 */
export function mapAdminSuccessResponse(operation: {
  kind: AdminOperationKind;
  action: AdminAction;
  state?: string;
  result: unknown;
}): AdminSuccessResponse | null {
  if (operation.state !== undefined && operation.state !== 'succeeded') return null;
  const result = operation.result;
  if (!isRecord(result) || 'failure' in result || !isSuccessKind(result.kind) || !isLowercaseObjectIdHex(result.operationId)) return null;
  const base = { operationId: result.operationId, outcome: result.kind };
  switch (operation.kind) {
    case 'role-write':
      if (result.kind !== 'applied') return null;
      if (operation.action === 'create' || operation.action === 'update') {
        if (!isRecord(result.role)) return null;
        return { status: operation.action === 'create' ? 201 : 200, body: { ...base, role: result.role } };
      }
      if (isExternalKeyAction(operation.action)) {
        return isRecord(result.externalKey) ? { status: 200, body: { ...base, externalKey: result.externalKey } } : null;
      }
      return null;
    case 'role-delete':
      if (result.kind !== 'applied' || !isLowercaseObjectIdHex(result.roleId) || result.status !== 'inactive') return null;
      return { status: 200, body: { ...base, roleId: result.roleId, status: 'inactive' } };
    case 'membership-change':
      if (!Array.isArray(result.roleIds) || typeof result.generation !== 'number') return null;
      return { status: 200, body: { ...base, roleIds: result.roleIds, generation: result.generation } };
    case 'policy-edit':
      if (!isLowercaseObjectIdHex(result.policyId) || !isLowercaseObjectIdHex(result.policyRevision)) return null;
      return { status: 200, body: { ...base, policyId: result.policyId, policyRevision: result.policyRevision } };
  }
}

// ---------------------------------------------------------------------------------------------
// Evidence inspectors
// ---------------------------------------------------------------------------------------------

const corrupt: DurableIntentEvidence = { kind: 'indeterminate', code: 'corrupt-evidence' };

/** Role writes: this operation's own receipts on the Role and, for an external key, on the private pair record. */
export const inspectRoleWriteIntentEvidence: DurableIntentEvidenceInspector = async (crowi, operation) => {
  const write = readRoleWriteIntent(operation.intent);
  if (!write) return corrupt;
  const progress = readOperationProgress(operation);
  const role = await readRoleAdminWriteEvidence(crowi, { roleId: write.roleId, operationId: operation._id });
  if (role.kind === 'applied') return { kind: 'applied-current' };
  if (role.kind === 'corrupt') return corrupt;
  if (isExternalKeyWrite(write)) {
    const pair = await readRoleExternalKeyWriteEvidence(crowi, { pair: write.pair, operationId: operation._id });
    if (pair.kind === 'applied') return { kind: 'applied-current' };
    if (pair.kind === 'issuing') return { kind: 'indeterminate', code: 'external-key-write-uncertain' };
    if (pair.kind === 'corrupt') return corrupt;
    if (pair.kind === 'not-applied') return { kind: 'absent' };
    if (pair.kind === 'reserved') return { kind: 'prepared-only' };
  }
  if (role.kind === 'reserved') return { kind: 'prepared-only' };
  // Its own applied receipt gone while the operation recorded applying it: the evidence contradicts itself.
  if (progress.domainApplied === true) return corrupt;
  return { kind: 'absent' };
};

/** Role deletion: the tombstone is this operation's only when it names this operation. */
export const inspectRoleDeleteIntentEvidence: DurableIntentEvidenceInspector = async (crowi, operation) => {
  const intent = operation.intent;
  if (!isRecord(intent) || !isLowercaseObjectIdHex(intent.roleId)) return corrupt;
  const roleId = new Types.ObjectId(intent.roleId);
  const progress = readOperationProgress(operation);
  const state = await readRoleDeactivationState(crowi, roleId);
  if (state.kind === 'inactive' && state.deactivatedByOperationId?.equals(operation._id)) return { kind: 'applied-current' };
  if (progress.domainApplied === true) return corrupt;
  if (state.kind === 'active') {
    const own = await readRoleAdminWriteEvidence(crowi, { roleId, operationId: operation._id });
    return own.kind === 'reserved' ? { kind: 'prepared-only' } : { kind: 'absent' };
  }
  return { kind: 'absent' };
};

/**
 * Membership: this operation's own receipt on the actor row, or its recorded CAS completion. One generation
 * on without either is another operation's change; two or more cannot be told apart from this operation's
 * own change having been superseded, and is not judged.
 */
export const inspectMembershipIntentEvidence: DurableIntentEvidenceInspector = async (crowi, operation) => {
  const membership = readExecutableMembership(operation);
  if (!membership) return corrupt;
  const progress = readOperationProgress(operation);
  const evidence = await readRoleIdsCasEvidence(crowi, {
    userId: membership.userId,
    operationId: operation._id,
    expectedGeneration: membership.expectedGeneration,
  });
  if (evidence.kind === 'own') return evidence.currentGeneration === evidence.generation ? { kind: 'applied-current' } : { kind: 'applied-superseded' };
  if (evidence.kind === 'indeterminate') return corrupt;
  const current = evidence.kind === 'foreign' ? evidence.generation : membership.expectedGeneration;
  if (progress.cas?.completed === true && typeof progress.cas.generation === 'number') {
    if (current < progress.cas.generation) return corrupt;
    return current === progress.cas.generation ? { kind: 'applied-current' } : { kind: 'applied-superseded' };
  }
  if (current === membership.expectedGeneration || current === membership.expectedGeneration + 1) return { kind: 'absent' };
  return corrupt;
};

/**
 * For a just-created operation that has issued no domain write, "nothing started" is proven by the unspent
 * permit, whatever the actor row looks like after other operations moved it on. Only for this operation,
 * and only for the before-start failure.
 */
const freshInspector =
  (createdId: Types.ObjectId, inspect: DurableIntentEvidenceInspector): DurableIntentEvidenceInspector =>
  async (crowi, operation) =>
    operation._id.equals(createdId) ? { kind: 'absent' } : inspect(crowi, operation);

const INSPECTORS: Record<AdminOperationKind, DurableIntentEvidenceInspector> = {
  'role-write': inspectRoleWriteIntentEvidence,
  'role-delete': inspectRoleDeleteIntentEvidence,
  'membership-change': inspectMembershipIntentEvidence,
  'policy-edit': inspectPolicyIntentEvidence,
};

// ---------------------------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------------------------

/** Data a first failure response may carry besides its code. A replayed failure never carries any of it. */
export type AdminFailureDetails = {
  policies?: { policyId: string; anchorPageId: string | null; level?: string }[];
  members?: boolean;
  digest?: string;
  reason?: string;
  integrityCode?: string;
  roleId?: string;
  userId?: string;
  bindingErrors?: { index: number; code: string }[];
  provider?: string;
  providers?: string[];
  memberCount?: number;
  managesPolicy?: boolean;
};

type Refusal = { code: string; details?: AdminFailureDetails };

type ExecOutcome =
  | { kind: 'completed' }
  | { kind: 'failed'; code: string; details?: AdminFailureDetails }
  | { kind: 'port-not-registered' }
  /** The domain change applied and its audit / invalidation / terminal result is still owed: answered as accepted-pending. */
  | { kind: 'obligations-pending' }
  | { kind: 'pending'; pendingReason?: string; retryAt?: Date }
  | { kind: 'lease-lost' };

interface Exec {
  handle: OperationHandle;
  context: DispatchContext;
  inspect: DurableIntentEvidenceInspector;
  /** Present only for the request that created the operation, and only until its first domain write. */
  permit: FreshStartPermit | null;
}

/**
 * Where the operation stands when this holder starts. The request that just created it, with its permit
 * unspent, has written nothing, so nothing of it can have applied, whatever other operations did to the
 * same rows meanwhile.
 */
const initialEvidence = async (exec: Exec): Promise<DurableIntentEvidence> =>
  exec.permit ? { kind: 'absent' } : exec.inspect(exec.handle.crowi, exec.handle.operation);

const spend = (exec: Exec): void => {
  if (exec.permit) consumeFreshStartPermit(exec.permit);
};

/**
 * End the operation as a refusal. A just-created operation that wrote nothing fails as "never started";
 * anything else fails as a conflict, and only when its evidence shows nothing of it was applied.
 */
async function fail(exec: Exec, code: string, details?: AdminFailureDetails): Promise<ExecOutcome> {
  const { handle } = exec;
  let outcome: 'failed' | 'must-resume' | 'lease-lost' = 'must-resume';
  if (exec.permit) {
    outcome = await failAuthorizationOperationBeforeStart(handle.crowi, handle.operation, handle.token, exec.permit, freshInspector(handle.id, exec.inspect), {
      code,
    });
  }
  if (outcome === 'must-resume') outcome = await failAuthorizationOperationAfterConflict(handle.crowi, handle.id, handle.token, exec.inspect, { code });
  if (outcome === 'failed') return { kind: 'failed', code, details };
  return outcome === 'lease-lost' ? { kind: 'lease-lost' } : { kind: 'pending' };
}

/** Finish an applied change: audit, invalidation, then the stored success envelope. */
async function finish(exec: Exec, results: { applied: SettleResult; appliedSuperseded: SettleResult }): Promise<ExecOutcome> {
  const settled = await settleOperationFromEvidence(exec.handle, exec.context, exec.inspect, { preparedOnly: 'resume', results });
  switch (settled.kind) {
    case 'succeeded':
      return { kind: 'completed' };
    case 'failed':
      return { kind: 'failed', code: settled.code };
    case 'pending':
      if (settled.reason === 'port-not-registered') return { kind: 'port-not-registered' };
      return settled.reason === 'obligations' ? { kind: 'obligations-pending' } : { kind: 'pending' };
    case 'recovery-required':
      return { kind: 'pending' };
    case 'lease-lost':
      return { kind: 'lease-lost' };
  }
}

async function flagForRecovery(exec: Exec, code: string): Promise<ExecOutcome> {
  const marked = await requireRecovery(exec.handle, code);
  return marked === 'marked' ? { kind: 'pending' } : { kind: 'lease-lost' };
}

const leaseHeld = async (exec: Exec): Promise<boolean> => (await renewOperation(exec.handle)) === 'ok';

const markApplied = async (exec: Exec): Promise<boolean> =>
  (await advanceOperationProgress(exec.handle, { firstDurableStep: true, domainApplied: true })) === 'recorded';

/** Classify an integrity failure met while judging a Role's policies: the scope pair itself, or the snapshot behind a head. */
const integrityFailureCode = (err: SnapshotIntegrityError): string => (err.code === 'scope-mismatch' ? 'policy-scope-mismatch' : 'policy-unusable');

// ---- role-write ----

const roleResultOf = (result: Readonly<Record<string, unknown>>): AdminRoleResult | null =>
  isLowercaseObjectIdHex(result.id) && typeof result.displayName === 'string' ? (result as unknown as AdminRoleResult) : null;

const externalKeyResultOf = (result: Readonly<Record<string, unknown>>): ExternalKeyWriteResult | null =>
  typeof result.provider === 'string' && typeof result.externalId === 'string' && typeof result.roleId === 'string' && typeof result.present === 'boolean'
    ? (result as unknown as ExternalKeyWriteResult)
    : null;

function roleWriteResults(exec: Exec, write: RoleWriteIntent, receipt: Readonly<Record<string, unknown>>) {
  const operationId = exec.handle.id;
  let applied: Record<string, unknown> | null = null;
  if (write.action === 'create' || write.action === 'update') {
    const role = roleResultOf(receipt);
    if (role) applied = buildAdminSuccessResult({ kind: 'role-write', action: write.action, operationId, role });
  } else {
    const externalKey = externalKeyResultOf(receipt);
    if (externalKey) applied = buildAdminSuccessResult({ kind: 'role-write', action: write.action, operationId, externalKey });
  }
  return applied ? { applied, appliedSuperseded: applied } : null;
}

async function finishRoleWrite(exec: Exec, write: RoleWriteIntent, receipt: Readonly<Record<string, unknown>>): Promise<ExecOutcome> {
  const results = roleWriteResults(exec, write, receipt);
  if (!results) return flagForRecovery(exec, 'corrupt-evidence');
  return finish(exec, results);
}

const ROLE_WRITE_FAILURE: Record<string, string> = {
  'duplicate-name': 'role-name-taken',
  'limit-exceeded': 'role-limit-exceeded',
  'reserved-name': 'validation-error',
  'stale-identity': 'role-identity-stale',
  'stale-revision': 'role-revision-stale',
  protected: 'role-protected',
  inactive: 'role-inactive',
  missing: 'not-found',
};

async function executeRoleWrite(exec: Exec): Promise<ExecOutcome> {
  const { handle } = exec;
  const crowi = handle.crowi;
  const operationId = handle.id;
  const write = readRoleWriteIntent(handle.operation.intent) as RoleWriteIntent;

  const evidence = await initialEvidence(exec);
  if (evidence.kind === 'applied-current' || evidence.kind === 'applied-superseded') {
    const own = await readRoleAdminWriteEvidence(crowi, { roleId: write.roleId, operationId });
    if (own.kind === 'applied') return finishRoleWrite(exec, write, own.result);
    // The external key applied under the private pair record, and the Role has not taken the receipt yet.
    if (!isExternalKeyWrite(write)) return flagForRecovery(exec, 'corrupt-evidence');
    const pair = await readRoleExternalKeyWriteEvidence(crowi, { pair: write.pair, operationId });
    if (pair.kind !== 'applied') return flagForRecovery(exec, 'corrupt-evidence');
    return transferExternalKeyReceipt(exec, write, pair.result);
  }
  if (evidence.kind === 'indeterminate') return flagForRecovery(exec, evidence.code);

  if (write.action === 'create') {
    spend(exec);
    if (!(await leaseHeld(exec))) return { kind: 'lease-lost' };
    const applied = await applyRoleWrite(crowi, { operationId, intent: write });
    if (applied.kind === 'applied') {
      if (!(await markApplied(exec))) return { kind: 'lease-lost' };
      return finishRoleWrite(exec, write, applied.result);
    }
    // An import's plan is judged against the reserved name too, so it is recorded as that and not as a validation error.
    const code = exec.context.importStep && applied.kind === 'reserved-name' ? 'role-reserved' : ROLE_WRITE_FAILURE[applied.kind];
    return code ? fail(exec, code) : { kind: 'pending' };
  }

  // A later write to a Role another pending operation holds never runs, and never waits to run later.
  if ((await checkRoleAdminWriteAvailability(crowi, { roleId: write.roleId, operationId })) === 'busy') {
    return fail(exec, 'authorization-operation-in-progress');
  }
  const state = await readRoleDeactivationState(crowi, write.roleId);
  if (state.kind === 'missing') return fail(exec, 'not-found');
  if (state.kind === 'inactive') return fail(exec, 'role-inactive');

  if (isExternalKeyWrite(write)) {
    const pairEvidence = await readRoleExternalKeyWriteEvidence(crowi, { pair: write.pair, operationId });
    if (pairEvidence.kind === 'not-applied') {
      await releaseRoleAdminReservation(crowi, { roleId: write.roleId, operationId });
      return fail(exec, pairEvidence.code);
    }
  }

  spend(exec);
  const reserved = await reserveRoleAdminWrite(crowi, { roleId: write.roleId, operationId });
  if (reserved === 'busy') return fail(exec, 'authorization-operation-in-progress');
  if (reserved !== 'reserved') return fail(exec, ROLE_WRITE_FAILURE[reserved]);

  if (write.action === 'update') {
    if (!(await leaseHeld(exec))) return { kind: 'lease-lost' };
    const applied = await applyRoleWrite(crowi, { operationId, intent: write });
    if (applied.kind === 'applied') {
      if (!(await markApplied(exec))) return { kind: 'lease-lost' };
      return finishRoleWrite(exec, write, applied.result);
    }
    await releaseRoleAdminReservation(crowi, { roleId: write.roleId, operationId });
    const code = ROLE_WRITE_FAILURE[applied.kind];
    return code ? fail(exec, code) : { kind: 'pending' };
  }

  // Judged while the Role is reserved, so two providers cannot both find it free and take it.
  if (write.action === 'external-key.set' && isRoleSyncingProvider(crowi, write.pair.provider)) {
    const refusal = await roleSyncMappingRefusal(crowi, write);
    if (refusal) {
      await releaseRoleExternalKeyReservation(crowi, { operationId, pair: write.pair });
      await releaseRoleAdminReservation(crowi, { roleId: write.roleId, operationId });
      return fail(exec, refusal.code, refusal.details);
    }
  }

  const pairReserved = await reserveRoleExternalKeyWrite(crowi, { operationId, roleId: write.roleId, pair: write.pair, action: write.action });
  if (pairReserved === 'busy') {
    await releaseRoleAdminReservation(crowi, { roleId: write.roleId, operationId });
    return fail(exec, 'authorization-operation-in-progress');
  }
  if (!(await leaseHeld(exec))) return { kind: 'lease-lost' };
  const written = await applyRoleExternalKeyWrite(crowi, {
    operationId,
    roleId: write.roleId,
    pair: write.pair,
    action: write.action,
    ...(write.action !== 'external-key.unset' ? { label: write.label } : {}),
  });
  switch (written.kind) {
    case 'applied':
      if (!(await markApplied(exec))) return { kind: 'lease-lost' };
      return transferExternalKeyReceipt(exec, write, written.result);
    case 'taken':
    case 'stale':
      await releaseRoleAdminReservation(crowi, { roleId: write.roleId, operationId });
      return fail(exec, written.kind === 'taken' ? 'external-key-taken' : 'external-key-stale');
    case 'uncertain':
      return flagForRecovery(exec, 'external-key-write-uncertain');
    case 'not-reserved':
      await releaseRoleExternalKeyReservation(crowi, { operationId, pair: write.pair });
      await releaseRoleAdminReservation(crowi, { roleId: write.roleId, operationId });
      return { kind: 'pending' };
  }
}

/** Why a Role may not be mapped to this role-syncing provider, or `null` when it may. */
async function roleSyncMappingRefusal(crowi: Crowi, write: Extract<ExternalKeyCommand, { action: 'external-key.set' }>): Promise<Refusal | null> {
  const [role] = (await readActiveRoles(crowi, { ids: [write.roleId] })).items;
  if (!role) return { code: 'role-inactive' };
  if (role.membership === 'implicit-all') return { code: 'role-implicit' };

  const ownership = await readRoleOwnership(crowi, write.roleId);
  const owners = ownership.kind === 'owned' ? [ownership.provider] : ownership.kind === 'conflicted' ? ownership.providers : [];
  const other = owners.find((provider) => provider !== write.pair.provider);
  if (other !== undefined) return { code: 'external-key-owner-conflict', details: { provider: other } };
  if (owners.length > 0) return null;

  const facts = await readRoleMappingConfirmationFacts(crowi, write.roleId);
  if (!write.confirmation) return { code: 'mapping-confirmation-required', details: facts };
  const current = write.confirmation.memberCount === facts.memberCount && write.confirmation.managesPolicy === facts.managesPolicy;
  return current ? null : { code: 'mapping-confirmation-stale', details: facts };
}

/** Copy the pair record's own receipt onto the Role's reservation, then finish from it. */
async function transferExternalKeyReceipt(exec: Exec, write: ExternalKeyCommand, receipt: ExternalKeyWriteResult): Promise<ExecOutcome> {
  const applied = await applyRoleWrite(exec.handle.crowi, {
    operationId: exec.handle.id,
    intent: { action: write.action, roleId: write.roleId, receipt: { ...receipt } },
  });
  if (applied.kind !== 'applied') return flagForRecovery(exec, 'corrupt-evidence');
  return finishRoleWrite(exec, write, applied.result);
}

// ---- role-delete ----

async function executeRoleDelete(exec: Exec): Promise<ExecOutcome> {
  const { handle } = exec;
  const crowi = handle.crowi;
  const operationId = handle.id;
  const deleteIntent = handle.operation.intent as { roleId: string; expectedStateRevision?: string | null };
  const roleId = new Types.ObjectId(deleteIntent.roleId);
  const expectedStateRevision = readExpectedStateRevision(deleteIntent.expectedStateRevision) as Types.ObjectId | null | undefined;
  const deleteResults = () => {
    const applied = buildAdminSuccessResult({ kind: 'role-delete', operationId, roleId });
    return { applied, appliedSuperseded: applied };
  };
  const finishDelete = async (): Promise<ExecOutcome> => {
    // The mappings of the tombstoned Role go; the private evidence of earlier key writes stays.
    await cleanupRoleExternalKeys(crowi, roleId);
    return finish(exec, deleteResults());
  };
  const releaseOwn = () => releaseRoleAdminReservation(crowi, { roleId, operationId });

  const evidence = await initialEvidence(exec);
  if (evidence.kind === 'applied-current' || evidence.kind === 'applied-superseded') return finishDelete();
  if (evidence.kind === 'indeterminate') return flagForRecovery(exec, evidence.code);

  const state = await readRoleDeactivationState(crowi, roleId);
  if (state.kind === 'missing') return fail(exec, 'not-found');
  if (state.kind === 'inactive') {
    const available = await checkRoleAdminWriteAvailability(crowi, { roleId, operationId });
    return fail(exec, available === 'busy' ? 'authorization-operation-in-progress' : 'role-inactive');
  }
  if ((await checkRoleAdminWriteAvailability(crowi, { roleId, operationId })) === 'busy') return fail(exec, 'authorization-operation-in-progress');

  let preflight: Awaited<ReturnType<typeof preflightRoleDeactivation>>;
  try {
    preflight = await preflightRoleDeactivation(crowi, roleId);
  } catch (err) {
    if (!(err instanceof SnapshotIntegrityError)) throw err;
    await releaseOwn();
    return fail(exec, integrityFailureCode(err), { integrityCode: err.code, roleId: objectIdHex(roleId) });
  }
  switch (preflight.kind) {
    case 'missing':
      await releaseOwn();
      return fail(exec, 'not-found');
    case 'protected':
      await releaseOwn();
      return fail(exec, 'role-protected');
    case 'already-inactive':
      await releaseOwn();
      return fail(exec, 'role-inactive');
    case 'in-use':
      await releaseOwn();
      return fail(exec, 'role-in-use', {
        policies: preflight.policies.map((p) => ({
          policyId: objectIdHex(p.policyId),
          anchorPageId: p.anchorPageId ? objectIdHex(p.anchorPageId) : null,
          level: p.level,
        })),
        members: preflight.members,
      });
    case 'clear':
      break;
  }

  spend(exec);
  const reserved = await reserveRoleAdminWrite(crowi, { roleId, operationId });
  if (reserved === 'busy') return fail(exec, 'authorization-operation-in-progress');
  if (reserved === 'missing') return fail(exec, 'not-found');
  if (reserved === 'inactive') return fail(exec, 'role-inactive');
  if (!(await leaseHeld(exec))) return { kind: 'lease-lost' };
  const deactivated = await deactivateRole(crowi, {
    permit: preflight.permit,
    operationId,
    ...(expectedStateRevision !== undefined ? { expectedStateRevision } : {}),
  });
  if (deactivated.kind === 'deactivated') {
    if (!(await markApplied(exec))) return { kind: 'lease-lost' };
    return finishDelete();
  }
  // Whatever happened, the tombstone decides: this operation's own, or someone else's.
  const after = await readRoleDeactivationState(crowi, roleId);
  if (after.kind === 'inactive' && after.deactivatedByOperationId?.equals(operationId)) {
    if (!(await markApplied(exec))) return { kind: 'lease-lost' };
    return finishDelete();
  }
  await releaseOwn();
  if (after.kind === 'missing') return fail(exec, 'not-found');
  if (after.kind === 'inactive') return fail(exec, 'role-inactive');
  if (deactivated.kind === 'stale-revision') return fail(exec, 'role-revision-stale');
  return deactivated.kind === 'protected' ? fail(exec, 'role-protected') : fail(exec, 'authorization-operation-in-progress');
}

// ---- membership-change ----

/**
 * The membership result built from the actor's state as it stands once its relation rows are reconciled. Used
 * where the evidence, not this holder, decides whether the change is still current: an applied change another
 * write has moved past reports the state after that write, never the set this operation wrote.
 */
function snapshotResult(exec: Exec, membership: MembershipIntent, success: SuccessKind) {
  return async (): Promise<Record<string, unknown>> => {
    const crowi = exec.handle.crowi;
    await reconcileActorRelations(crowi, membership.userId);
    const snapshot = await readUserAuthorizationState(crowi, membership.userId);
    // Reported as still current, the state must be exactly the one this operation's own change produced; anything
    // later is left pending for a person rather than stored as this operation's result.
    if (success === 'applied' && snapshot.generation !== membership.expectedGeneration + 1) {
      throw new AuthorizationModelValidationError('admin-operations', 'membership snapshot');
    }
    return buildAdminSuccessResult({
      kind: 'membership-change',
      success,
      operationId: exec.handle.id,
      roleIds: snapshot.roleIds,
      generation: snapshot.generation,
    });
  };
}

/**
 * Materialize the relation row the accepted capability vouches for, then finish. Still current, the result is
 * that capability's own set; superseded by the time the evidence is judged, it is the reconciled state after.
 */
async function materializeAndFinish(exec: Exec, membership: MembershipIntent, accepted: AcceptedActorCas): Promise<ExecOutcome> {
  const crowi = exec.handle.crowi;
  const importStep = exec.context.importStep;
  const written =
    membership.action === 'add'
      ? await addRoleMembership(crowi, {
          roleId: membership.roleId,
          accepted,
          ...(importStep ? { createdAt: importExecutionAt(importStep) } : {}),
        })
      : await removeRoleMembership(crowi, { roleId: membership.roleId, accepted });
  if (written.kind === 'rejected') return { kind: 'pending' };
  if (accepted.kind !== 'roleIds') return { kind: 'pending' };
  // Another change that moved the actor past this one may not have written its own relation rows yet.
  if ((await readUserAuthorizationState(crowi, membership.userId)).generation !== accepted.generation) {
    // An import never rebuilds other relation rows: it stops and its step judges what happened.
    if (importStep) return { kind: 'pending' };
    await reconcileActorRelations(crowi, membership.userId);
  }
  return finish(exec, {
    applied: buildAdminSuccessResult({
      kind: 'membership-change',
      success: 'applied',
      operationId: exec.handle.id,
      roleIds: accepted.target,
      generation: accepted.generation,
    }),
    appliedSuperseded: snapshotResult(exec, membership, 'applied-then-superseded'),
  });
}

/**
 * An applied change whose own capability is no longer available: report the reconciled state, as current or as
 * superseded. The relation rows are reconciled before the obligations run, not only when the result is built,
 * because a pending obligation (an unregistered port) stops short of building it.
 */
async function finishSuperseded(exec: Exec, membership: MembershipIntent): Promise<ExecOutcome> {
  await reconcileActorRelations(exec.handle.crowi, membership.userId);
  return finish(exec, {
    applied: snapshotResult(exec, membership, 'applied'),
    appliedSuperseded: snapshotResult(exec, membership, 'applied-then-superseded'),
  });
}

async function membershipPreflight(exec: Exec, membership: MembershipIntent): Promise<ExecOutcome | null> {
  const crowi = exec.handle.crowi;
  const [active] = (await readActiveRoles(crowi, { ids: [membership.roleId] })).items;
  if (membership.action === 'add') {
    if (!active) {
      const state = await readRoleDeactivationState(crowi, membership.roleId);
      return fail(exec, state.kind === 'missing' ? 'not-found' : 'role-inactive');
    }
    if (active.membership === 'implicit-all') return fail(exec, 'role-implicit');
    const user = await crowi.model('User').findById(membership.userId).select('_id').lean().exec();
    if (!user) return fail(exec, 'not-found');
  } else {
    const state = await readRoleDeactivationState(crowi, membership.roleId);
    if (state.kind === 'missing') return fail(exec, 'not-found');
    if (active?.membership === 'implicit-all') return fail(exec, 'role-implicit');
  }
  const refusal = ownershipRefusal(await readRoleOwnership(crowi, membership.roleId), membership.externalSyncProvider);
  if (refusal) return fail(exec, refusal.code, refusal.details);
  const actor = await readUserAuthorizationState(crowi, membership.userId);
  if (actor.generation !== membership.expectedGeneration) return fail(exec, 'actor-generation-stale');
  if (exec.context.importStep && membership.expectedRoleIds && sortedUniqueHex(actor.roleIds).join() !== sortedUniqueHex(membership.expectedRoleIds).join()) {
    return fail(exec, 'actor-generation-stale');
  }
  const isMember = actor.roleIds.some((id) => id.equals(membership.roleId));
  if (membership.action === 'add' && isMember) return fail(exec, 'already-a-member');
  if (membership.action === 'remove' && !isMember) return fail(exec, 'not-a-member');
  if (membership.action === 'add' && actor.roleIds.length >= MAX_ROLES_PER_USER) return fail(exec, 'role-limit-exceeded');
  return null;
}

async function executeMembership(exec: Exec): Promise<ExecOutcome> {
  const { handle } = exec;
  const crowi = handle.crowi;
  const operationId = handle.id;
  const membership = readExecutableMembership(handle.operation) as MembershipIntent;

  const evidence = await initialEvidence(exec);
  if (evidence.kind === 'indeterminate') return flagForRecovery(exec, evidence.code);
  if (evidence.kind === 'applied-superseded') return exec.context.importStep ? { kind: 'pending' } : finishSuperseded(exec, membership);
  if (evidence.kind === 'applied-current') {
    // The same step replayed from this operation's own receipt: the capability it minted, without a new write.
    const replay =
      membership.action === 'add'
        ? await compareAndSetRoleIds(crowi, {
            kind: 'add-only',
            operationId,
            userId: membership.userId,
            expectedGeneration: membership.expectedGeneration,
            next: membership.nextRoleIds ?? [],
          })
        : await replayRoleRemoval(crowi, {
            operationId,
            userId: membership.userId,
            roleId: membership.roleId,
            expectedGeneration: membership.expectedGeneration,
          });
    if (replay.kind === 'accepted') return materializeAndFinish(exec, membership, replay.accepted);
    return exec.context.importStep ? { kind: 'pending' } : finishSuperseded(exec, membership);
  }

  // Nothing of this operation has applied, so a resumed one is validated exactly like a new one: a holder that
  // crashed between begin and here never checked the Role, the User or the current membership.
  const refused = await membershipPreflight(exec, membership);
  if (refused) return refused;

  let assessment: ManagerLossResult | null = null;
  if (membership.action === 'remove') {
    try {
      assessment = await assessManagerLoss(crowi, { roleId: membership.roleId, userId: membership.userId, expectedGeneration: membership.expectedGeneration });
    } catch (err) {
      if (!(err instanceof SnapshotIntegrityError)) throw err;
      return fail(exec, integrityFailureCode(err), { integrityCode: err.code, roleId: objectIdHex(membership.roleId), userId: objectIdHex(membership.userId) });
    }
  }

  spend(exec);
  if (!(await leaseHeld(exec))) return { kind: 'lease-lost' };
  const importStep = exec.context.importStep;
  const step = await runActorStateStep(handle, {
    userId: membership.userId,
    expectedGeneration: membership.expectedGeneration,
    ...(importStep ? { importStep } : {}),
    cas: () =>
      membership.action === 'add'
        ? compareAndSetRoleIds(crowi, {
            kind: 'add-only',
            operationId,
            userId: membership.userId,
            expectedGeneration: membership.expectedGeneration,
            next: membership.nextRoleIds ?? [],
            ...(importStep ? { executionAt: importExecutionAt(importStep) } : {}),
          })
        : compareAndSetRoleIds(crowi, {
            kind: 'remove',
            operationId,
            userId: membership.userId,
            expectedGeneration: membership.expectedGeneration,
            roleId: membership.roleId,
            assessment: (assessment as ManagerLossResult).assessment,
            ...(membership.confirmationDigest ? { confirmation: { destructive: true, digest: membership.confirmationDigest as ManagerLossDigest } } : {}),
          }),
  });
  switch (step.kind) {
    case 'accepted':
      return materializeAndFinish(exec, membership, step.accepted);
    case 'superseded-applied':
      return finishSuperseded(exec, membership);
    case 'foreign-winner':
      return fail(exec, 'actor-generation-stale');
    case 'indeterminate':
      return { kind: 'pending' };
    case 'lease-lost':
      return { kind: 'lease-lost' };
    case 'rejected':
      if (step.reason === 'destructive-confirmation-required' && assessment?.kind === 'loss') {
        return fail(exec, 'destructive-confirmation-required', {
          digest: assessment.digest,
          reason: 'no-actionable-manager',
          policies: assessment.policies.map((p) => ({ policyId: objectIdHex(p.policyId), anchorPageId: p.anchorPageId ? objectIdHex(p.anchorPageId) : null })),
        });
      }
      if (step.reason === 'role-limit-exceeded' || step.reason === 'not-a-member') return fail(exec, step.reason);
      // An assessment or superset mismatch is this code's own inconsistency: it stays pending for a person.
      return { kind: 'pending' };
  }
}

// ---- policy-edit ----

function policyResults(exec: Exec, policy: PolicyEditIntent) {
  const base = { operationId: exec.handle.id, policyId: policy.policyId, policyRevision: policy.policyRevision };
  return {
    applied: buildAdminSuccessResult({ kind: 'policy-edit', success: 'applied', ...base }),
    appliedSuperseded: buildAdminSuccessResult({ kind: 'policy-edit', success: 'applied-then-superseded', ...base }),
  };
}

async function executePolicyEdit(exec: Exec): Promise<ExecOutcome> {
  const { handle } = exec;
  const crowi = handle.crowi;
  const policy = readRootPolicyIntent(handle.operation) as PolicyEditIntent;

  // Only a publication this operation can prove settles it early; an unpublished or half-written snapshot of its
  // own, or a broken predecessor elsewhere, is first driven through its snapshot and the head step.
  const evidence = await initialEvidence(exec);
  if (evidence.kind === 'applied-current' || evidence.kind === 'applied-superseded') return finish(exec, policyResults(exec, policy));

  const validation = await validatePageAccessBindings(crowi, policy.bindings, { scope: { kind: 'root' } });
  if (validation.kind === 'invalid') return fail(exec, 'validation-error', { bindingErrors: validation.errors.map((e) => ({ index: e.index, code: e.code })) });
  if (validation.kind === 'limit-exceeded') return fail(exec, 'validation-error');

  const confirmation: SnapshotConfirmation = policy.confirmation.destructive
    ? { destructive: true, digest: policy.confirmation.digest as CanonicalBindingDigest, reason: policy.confirmation.reason }
    : { destructive: false };
  spend(exec);
  if (!(await leaseHeld(exec))) return { kind: 'lease-lost' };
  const snapshot = await createSnapshot(crowi, {
    policyId: policy.policyId,
    policyRevision: policy.policyRevision,
    ownerOperationId: handle.id,
    expectedHeadRevision: policy.expectedHeadRevision,
    bindings: validation.bindings,
    scope: { kind: 'root' },
    confirmation,
  });
  if (snapshot.kind === 'destructive-confirmation-required') {
    return fail(exec, 'destructive-confirmation-required', { digest: snapshot.digest, reason: snapshot.reason });
  }
  if (snapshot.kind === 'conflict') return fail(exec, 'policy-snapshot-conflict', { reason: snapshot.reason });

  if (!(await leaseHeld(exec))) return { kind: 'lease-lost' };
  const published = await runPolicyHeadStep(handle, { policyId: policy.policyId, expectedHeadRevision: policy.expectedHeadRevision, ref: snapshot.ref });
  switch (published.kind) {
    case 'published':
    case 'applied-superseded':
      return finish(exec, policyResults(exec, policy));
    case 'stale-prepared':
      return fail(exec, 'policy-revision-stale');
    case 'invalid-snapshot':
      return fail(exec, 'policy-snapshot-invalid');
    case 'recovery-required':
      return { kind: 'pending' };
    case 'lease-lost':
      return { kind: 'lease-lost' };
  }
}

const EXECUTORS: Record<AdminOperationKind, (exec: Exec) => Promise<ExecOutcome>> = {
  'role-write': executeRoleWrite,
  'role-delete': executeRoleDelete,
  'membership-change': executeMembership,
  'policy-edit': executePolicyEdit,
};

/** Run a kind against an operation this caller holds. A stored intent that is no longer well formed fails as invalid, before any write. */
async function executeHeld(
  kind: AdminOperationKind,
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  token: string,
  context: DispatchContext,
  permit: FreshStartPermit | null,
): Promise<ExecOutcome> {
  // An import operation advances only under the live step it was accepted for; anyone else leaves it pending untouched.
  if (isImportOperation(operation) && !(context.importStep && matchesImportOperation(context.importStep, operation))) {
    return { kind: 'pending' };
  }
  const parsed = readAdminIntent(kind, operation);
  if (!parsed.ok) {
    const failed = await failAuthorizationOperationInvalidIntent(crowi, operation, token, parsed.code);
    return failed === 'failed' ? { kind: 'failed', code: parsed.code } : { kind: 'lease-lost' };
  }
  const exec: Exec = { handle: createOperationHandle(crowi, operation, token), context, inspect: INSPECTORS[kind], permit };
  // A plan operation takes nothing before its post-acceptance validation has passed; a raw one goes straight on.
  const gate = await runPlanValidationGate(exec.handle, { permit, inspector: INSPECTORS[kind] });
  if (gate.kind === 'failed') return { kind: 'failed', code: gate.code };
  if (gate.kind === 'pending') return { kind: 'pending', pendingReason: gate.pendingReason, retryAt: gate.retryAt };
  if (gate.kind === 'lease-lost') return { kind: 'lease-lost' };
  return EXECUTORS[kind](exec);
}

// ---------------------------------------------------------------------------------------------
// Resumers and the dispatcher
// ---------------------------------------------------------------------------------------------

function createAdminResumer(kind: AdminOperationKind): AuthorizationOperationResumer {
  return {
    inspectDurableIntentEvidence: INSPECTORS[kind],
    async resume(crowi, operation, token, context): Promise<ResumeOutcome> {
      const effective: DispatchContext = context ?? {
        ports: { ...createDefaultAuthorizationPorts(), ...createAdminDispatcherPorts({}) },
        portNotRegistered: () => undefined,
      };
      const outcome = await executeHeld(kind, crowi, operation, token, effective, null);
      switch (outcome.kind) {
        case 'completed':
          return 'completed';
        case 'failed':
          return 'failed';
        case 'lease-lost':
          return 'lease-lost';
        default:
          return 'pending';
      }
    },
  };
}

export const createRoleWriteResumer = (): AuthorizationOperationResumer => createAdminResumer('role-write');
export const createRoleDeleteResumer = (): AuthorizationOperationResumer => createAdminResumer('role-delete');
export const createMembershipChangeResumer = (): AuthorizationOperationResumer => createAdminResumer('membership-change');
export const createPolicyEditResumer = (): AuthorizationOperationResumer => createAdminResumer('policy-edit');

function createAdminDispatcherPorts(ports: Partial<AuthorizationOperationPorts>): Partial<AuthorizationOperationPorts> {
  return { auditAppender: createAdminAuditAppender(), ...ports };
}

/**
 * The dispatcher the admin routes, the admin sweep and the Page mutation routes share: real resumers for the four
 * admin kinds, the visibility and link-claim operations, the admin audit appender, and whatever other ports the
 * caller supplies.
 * The invalidation port is the default one: the production runtime wherever the server started one.
 */
export function createAdminAuthorizationDispatcher(crowi: Crowi, ports: Partial<AuthorizationOperationPorts> = {}): AuthorizationOperationDispatcher {
  const resolvedPorts: AuthorizationOperationPorts = { ...createDefaultAuthorizationPorts(), ...createAdminDispatcherPorts(ports) };
  const resumers = {
    'role-write': createRoleWriteResumer(),
    'role-delete': createRoleDeleteResumer(),
    'membership-change': createMembershipChangeResumer(),
    // The page access operations route by their stored command: the root replacement, the page policy commands and
    // the hierarchy operations, the visibility change (with its shared transition fallback) and the link claim.
    ...registerPageAccessOperationResumers(
      {
        rootPolicyEdit: createPolicyEditResumer(),
        visibility: createVisibilityResumer({ ports: resolvedPorts }),
        claimChange: createClaimChangeResumer({ ports: resolvedPorts }),
      },
      { ports: resolvedPorts },
    ),
  };
  // A plan operation's row follows its operation to a terminal wherever the operation is driven from (request or sweep).
  const wrapped = Object.fromEntries(Object.entries(resumers).map(([kind, resumer]) => [kind, wrapResumerWithPlanSettlement(resumer)])) as typeof resumers;
  return createAuthorizationOperationDispatcher(crowi, { resumers: wrapped, ports: resolvedPorts });
}

// ---------------------------------------------------------------------------------------------
// Request entry points
// ---------------------------------------------------------------------------------------------

export interface AdminOperationContext {
  dispatcher: AuthorizationOperationDispatcher;
  actorId: Types.ObjectId;
  idempotencyKey: string;
}

export type AdminOperationOutcome =
  | { kind: 'succeeded'; response: AdminSuccessResponse }
  | { kind: 'failed'; code: string; replay: boolean; details?: AdminFailureDetails; operationId?: string }
  | { kind: 'pending'; operationId: string; pendingReason?: string; retryAt?: string }
  | { kind: 'busy'; operationId: string; retryAt: string }
  | { kind: 'idempotency-conflict' }
  | { kind: 'invalid-request' }
  | { kind: 'internal-error' };

/** One admin request as the entry point accepts it: its kind and action, its command name, the request fingerprint input and its fixed intent. */
export interface AdminOperationRequest {
  kind: AdminOperationKind;
  action: AdminAction;
  command: string;
  request: unknown;
  intent: Record<string, unknown>;
}

/** The fingerprint of the request itself, never of anything read from the database for it. */
export const adminRequestFingerprint = (command: string, request: unknown): string => sha256Hex(canonicalJson({ command, request }));

const newOwner = (): string => `admin:${randomBytes(8).toString('hex')}`;

const failureOf = (result: unknown): string | null => {
  if (!isRecord(result) || !isRecord(result.failure)) return null;
  return typeof result.failure.code === 'string' ? result.failure.code : null;
};

/**
 * Accept one admin request and drive it as far as it goes now. The audit descriptor is checked against the
 * intent before anything is written: an operation without the audit its change must leave is never begun.
 */
export async function startAdminOperation(crowi: Crowi, context: AdminOperationContext, request: AdminOperationRequest): Promise<AdminOperationOutcome> {
  if (!validateAdminAuditDescriptor(request.kind, request.intent) || !readAdminIntent(request.kind, { intent: request.intent }).ok) {
    return { kind: 'internal-error' };
  }
  const begun = await beginAuthorizationOperation(crowi, {
    kind: request.kind,
    actorKey: objectIdHex(context.actorId),
    command: request.command,
    idempotencyKey: context.idempotencyKey,
    requestFingerprint: adminRequestFingerprint(request.command, request.request),
    intent: request.intent,
    owner: newOwner(),
  });
  switch (begun.kind) {
    case 'invalid-envelope':
      return { kind: 'invalid-request' };
    case 'idempotency-conflict':
      return { kind: 'idempotency-conflict' };
    case 'busy':
      return { kind: 'busy', operationId: objectIdHex(begun.operationId), retryAt: begun.retryAt.toISOString() };
    case 'replay': {
      if (begun.state === 'failed') {
        const code = failureOf(begun.result);
        return code ? { kind: 'failed', code, replay: true } : { kind: 'internal-error' };
      }
      const response = mapAdminSuccessResponse({ kind: request.kind, action: request.action, state: 'succeeded', result: begun.result });
      return response ? { kind: 'succeeded', response } : { kind: 'internal-error' };
    }
    case 'created':
    case 'resume': {
      let unregistered = false;
      const dispatchContext: DispatchContext = {
        ports: context.dispatcher.ports,
        portNotRegistered: () => {
          unregistered = true;
        },
      };
      const permit = begun.kind === 'created' ? begun.freshStartPermit : null;
      const outcome = await executeHeld(request.kind, crowi, begun.operation, begun.token, dispatchContext, permit);
      const operationId = objectIdHex(begun.operation._id);
      switch (outcome.kind) {
        case 'completed': {
          const stored = await readAuthorizationOperationPrimary(crowi, begun.operation._id);
          const response = stored ? mapAdminSuccessResponse({ kind: request.kind, action: request.action, state: stored.state, result: stored.result }) : null;
          return response ? { kind: 'succeeded', response } : { kind: 'internal-error' };
        }
        case 'failed':
          return { kind: 'failed', code: outcome.code, replay: false, details: outcome.details, operationId };
        case 'port-not-registered':
        case 'obligations-pending':
          return { kind: 'pending', operationId };
        default:
          // A plan operation waiting on its post-acceptance validation is accepted-pending; a raw request that
          // stops short of a result is still an internal error.
          if (outcome.kind === 'pending' && readPlanContext(begun.operation.intent) !== null) {
            return {
              kind: 'pending',
              operationId,
              ...(outcome.pendingReason ? { pendingReason: outcome.pendingReason } : {}),
              ...(outcome.retryAt ? { retryAt: outcome.retryAt.toISOString() } : {}),
            };
          }
          return unregistered ? { kind: 'pending', operationId } : { kind: 'internal-error' };
      }
    }
  }
}

const auditBase = (context: AdminOperationContext, kind: AuthorizationAuditKind, target: AdminAuditDescriptor['target']): AdminAuditDescriptor => ({
  at: new Date().toISOString(),
  actorId: objectIdHex(context.actorId),
  kind,
  target,
  outcome: 'succeeded',
});

export type RoleWriteRequest =
  | { action: 'create'; values: RoleWriteValues & { displayName: string } }
  | { action: 'update'; roleId: Types.ObjectId; expectedNormalizedName?: string; values: RoleWriteValues }
  | ExternalKeyCommand;

const ROLE_WRITE_COMMAND: Record<RoleWriteAction, string> = {
  create: 'admin.roles.create',
  update: 'admin.roles.update',
  'external-key.set': 'admin.roles.external-key.set',
  'external-key.unset': 'admin.roles.external-key.unset',
  'external-key.label': 'admin.roles.external-key.label',
};

/** Create, update, or set / unset / label one external key of a Role. */
export async function runRoleWrite(crowi: Crowi, context: AdminOperationContext, request: RoleWriteRequest): Promise<AdminOperationOutcome> {
  // A create picks its Role id before begin, so every holder of the operation inserts the same row.
  const roleId = request.action === 'create' ? new Types.ObjectId() : request.roleId;
  const roleHex = objectIdHex(roleId);
  const roleWrite: Record<string, unknown> = { action: request.action, roleId: roleHex };
  let target: AdminAuditDescriptor['target'] = { roleId: roleHex };
  let fingerprintInput: Record<string, unknown>;
  if (request.action === 'create') {
    roleWrite.values = { ...request.values };
    fingerprintInput = { values: request.values };
  } else if (request.action === 'update') {
    roleWrite.values = { ...request.values };
    if (request.expectedNormalizedName !== undefined) roleWrite.expectedNormalizedName = request.expectedNormalizedName;
    fingerprintInput = { roleId: roleHex, values: request.values, expectedNormalizedName: request.expectedNormalizedName ?? null };
  } else {
    roleWrite.pair = { provider: request.pair.provider, externalId: request.pair.externalId };
    target = { roleId: roleHex, provider: request.pair.provider };
    // What only some requests carry enters the fingerprint only when given, so an operation stored without it still replays.
    const extra: Record<string, unknown> = {};
    if (request.action === 'external-key.label') extra.label = request.label;
    if (request.action === 'external-key.set') {
      if (request.label !== undefined) extra.label = request.label;
      if (request.confirmation !== undefined) extra.confirmation = request.confirmation;
    }
    Object.assign(roleWrite, extra);
    fingerprintInput = { roleId: roleHex, pair: request.pair, ...extra };
  }
  const audit = auditBase(context, AUDIT_KIND_OF[request.action], target);
  return startAdminOperation(crowi, context, {
    kind: 'role-write',
    action: request.action,
    command: ROLE_WRITE_COMMAND[request.action],
    request: fingerprintInput,
    intent: {
      roleWrite,
      audit: request.action === 'external-key.label' ? { ...audit, detail: 'label' } : audit,
      invalidation: { kind: 'role', roleId: roleHex },
    },
  });
}

/** Deactivate a Role: an operation-owned tombstone, never a physical delete. */
export async function runRoleDelete(crowi: Crowi, context: AdminOperationContext, request: { roleId: Types.ObjectId }): Promise<AdminOperationOutcome> {
  const roleHex = objectIdHex(request.roleId);
  return startAdminOperation(crowi, context, {
    kind: 'role-delete',
    action: 'delete',
    command: 'admin.roles.delete',
    request: { roleId: roleHex },
    intent: { roleId: roleHex, audit: auditBase(context, 'role.delete', { roleId: roleHex }), invalidation: { kind: 'role', roleId: roleHex } },
  });
}

export type MembershipChangeRequest = (
  | { action: 'add'; roleId: Types.ObjectId; userId: Types.ObjectId }
  | { action: 'remove'; roleId: Types.ObjectId; userId: Types.ObjectId; confirmDestructive?: boolean; confirmationDigest?: string }
) & {
  /** Role sync only: the provider on whose report the change is made. No HTTP request can set it. */
  externalSyncProvider?: string;
};

/** The command name a membership change is stored under: part of the operation's identity. */
export const membershipCommandOf = (action: MembershipAction): string => (action === 'add' ? 'admin.roles.members.add' : 'admin.roles.members.remove');

const sortedUniqueHex = (ids: readonly Types.ObjectId[]): string[] => [...new Set(ids.map(objectIdHex))].sort();

/** Add one user to, or remove one user from, an explicit Role. */
export async function runMembershipChange(crowi: Crowi, context: AdminOperationContext, request: MembershipChangeRequest): Promise<AdminOperationOutcome> {
  const roleHex = objectIdHex(request.roleId);
  const userHex = objectIdHex(request.userId);
  const syncProvider = request.externalSyncProvider;
  if (syncProvider !== undefined && !ROLE_SYNC_PROVIDER_NAME.test(syncProvider)) return { kind: 'invalid-request' };
  // The expected generation and, for an add, the next set are read now and fixed in the intent; the fingerprint
  // is the request alone, so a resend under the same key reaches the stored operation whatever the row reads now.
  const actor = await readUserAuthorizationState(crowi, request.userId);
  const membership: Record<string, unknown> = { userId: userHex, roleId: roleHex, action: request.action, expectedGeneration: actor.generation };
  let fingerprintInput: Record<string, unknown> = { roleId: roleHex, userId: userHex };
  if (request.action === 'add') {
    membership.nextRoleIds = sortedUniqueHex([...actor.roleIds, request.roleId]);
  } else {
    const confirmed = request.confirmDestructive === true && typeof request.confirmationDigest === 'string';
    // A digest that is not one this server could have returned is a malformed request, refused before anything begins.
    if (confirmed && !CONFIRMATION_DIGEST.test(request.confirmationDigest as string)) return { kind: 'invalid-request' };
    if (confirmed) membership.confirmationDigest = request.confirmationDigest;
    fingerprintInput = { ...fingerprintInput, confirmationDigest: confirmed ? request.confirmationDigest : null };
  }
  if (syncProvider !== undefined) fingerprintInput = { ...fingerprintInput, externalSync: syncProvider };
  const audit = auditBase(context, AUDIT_KIND_OF[request.action], { roleId: roleHex, userId: userHex });
  return startAdminOperation(crowi, context, {
    kind: 'membership-change',
    action: request.action,
    command: membershipCommandOf(request.action),
    request: fingerprintInput,
    intent: {
      membership,
      audit: syncProvider === undefined ? audit : { ...audit, detail: `${EXTERNAL_SYNC_DETAIL_PREFIX}${syncProvider}` },
      invalidation: { kind: 'actor', userId: userHex },
    },
  });
}

export type RootPolicyEditRequest = {
  expectedRevision: string | null;
  bindings: UnvalidatedBinding[];
  confirmDestructive?: boolean;
  confirmationDigest?: string;
  confirmationReason?: DestructiveReason;
};

export type RootPolicyEditOutcome =
  | AdminOperationOutcome
  | { kind: 'root-missing' }
  | { kind: 'scope-mismatch' }
  /** Link claims left over from before could not all be retired, so the edit that would share by link again was not started. */
  | { kind: 'link-claims-pending' }
  | { kind: 'invalid-bindings'; errors: { index: number; code: string }[] };

const ROOT_REPLACE_COMMAND = 'admin.access.root-policy.replace';

const bindingSortKey = (b: UnvalidatedBinding): string => JSON.stringify([b.principalType, b.principalId, b.level]);

/** The root replacement as its sender wrote it, in a canonical order: the same request fingerprints the same, whatever the database says. */
const rootPolicyFingerprintInput = (request: RootPolicyEditRequest) => ({
  expectedRevision: request.expectedRevision,
  bindings: request.bindings
    .map((b) => ({ principalType: b.principalType, principalId: b.principalId, level: b.level }))
    .sort((a, b) => (bindingSortKey(a) < bindingSortKey(b) ? -1 : bindingSortKey(a) > bindingSortKey(b) ? 1 : 0)),
  confirmDestructive: request.confirmDestructive === true,
  confirmationDigest: request.confirmationDigest ?? null,
  confirmationReason: request.confirmationReason ?? null,
});

/**
 * Replace the root policy's bindings with a new snapshot published over the revision the caller read. A resend
 * under a key that already names an operation goes to that operation first: its stored result or its resume is
 * never replaced by a fresh judgement of Roles and Users that may have changed since.
 */
export async function runRootPolicyEdit(crowi: Crowi, context: AdminOperationContext, request: RootPolicyEditRequest): Promise<RootPolicyEditOutcome> {
  if (request.confirmationDigest !== undefined && !CONFIRMATION_DIGEST.test(request.confirmationDigest)) return { kind: 'invalid-request' };
  const fingerprintInput = rootPolicyFingerprintInput(request);
  const existing = await readAuthorizationOperationByIdentity(crowi, {
    actorKey: objectIdHex(context.actorId),
    command: ROOT_REPLACE_COMMAND,
    idempotencyKey: context.idempotencyKey,
  });
  if (existing) {
    return startAdminOperation(crowi, context, {
      kind: 'policy-edit',
      action: 'root-replace',
      command: ROOT_REPLACE_COMMAND,
      request: fingerprintInput,
      intent: isRecord(existing.intent) ? existing.intent : {},
    });
  }

  let root: Awaited<ReturnType<typeof readPolicyByScope>>;
  try {
    root = await readPolicyByScope(crowi, { kind: 'root' });
  } catch (err) {
    if (err instanceof SnapshotIntegrityError && err.code === 'scope-mismatch') return { kind: 'scope-mismatch' };
    throw err;
  }
  if (!root) return { kind: 'root-missing' };
  const validation = await validatePageAccessBindings(crowi, request.bindings, { scope: { kind: 'root' } });
  if (validation.kind === 'invalid') return { kind: 'invalid-bindings', errors: validation.errors.map((e) => ({ index: e.index, code: e.code })) };
  if (validation.kind === 'limit-exceeded') return { kind: 'invalid-bindings', errors: [{ index: validation.limit, code: 'limit-exceeded' }] };

  // A confirmation exists only when the caller confirmed exactly these bindings for a named reason; the server never substitutes a reason.
  const confirmed =
    request.confirmDestructive === true &&
    request.confirmationDigest === validation.digest &&
    request.confirmationReason !== undefined &&
    DESTRUCTIVE_REASONS.includes(request.confirmationReason);
  const confirmation = confirmed ? { destructive: true, digest: validation.digest, reason: request.confirmationReason } : { destructive: false };
  const policyHex = objectIdHex(root._id);
  const { retireDisabledLinkClaimsUnder, retireRootLinkClaimsBefore } = await import('./link-share');
  // Before the cutover the default decides nothing yet, and the claims of the Pages that follow it are the legacy ones.
  const retires = readRequestAuthority(crowi).mode === 'model';
  if (
    retires &&
    (await retireRootLinkClaimsBefore(crowi, { policyId: root._id, bindings: validation.bindings, actorId: context.actorId })).kind === 'incomplete'
  ) {
    return { kind: 'link-claims-pending' };
  }
  const outcome = await startAdminOperation(crowi, context, {
    kind: 'policy-edit',
    action: 'root-replace',
    command: ROOT_REPLACE_COMMAND,
    request: fingerprintInput,
    intent: {
      policy: { policyId: policyHex, policyRevision: objectIdHex(new Types.ObjectId()), expectedHeadRevision: request.expectedRevision },
      bindings: validation.bindings.map((b) => ({ principalType: b.principalType, principalId: b.principalId, level: b.level })),
      confirmation,
      audit: auditBase(context, 'root-policy.replace', { policyId: policyHex }),
      invalidation: { kind: 'policy', policyId: policyHex },
    },
  });
  if (retires && outcome.kind === 'succeeded') await retireDisabledLinkClaimsUnder(crowi, { policyId: root._id, actorId: context.actorId });
  return outcome;
}

// ---------------------------------------------------------------------------------------------
// Data import
// ---------------------------------------------------------------------------------------------

const importExecutionAt = (context: ImportStepContext): Date => new Date(assertLiveImportStep(context).session.executionAt);

/** No api replica or client is running during an import, so publishing only checks that the target is this step's own. */
const importInvalidationPublisher =
  (step: Extract<PlannedRole, { kind: 'role.create' }> | PlannedMembership): InvalidationPublisher =>
  async (_crowi, target) => {
    const expected =
      isRecord(target) &&
      (step.kind === 'role.create' ? target.kind === 'role' && target.roleId === step.roleId : target.kind === 'actor' && target.userId === step.userId);
    if (!expected) throw new AuthorizationModelValidationError('admin-operations', 'import invalidation target');
  };

/** The command, fingerprint input and intent one planned step is accepted under: the plan's values only. */
export function buildImportAdminRequest(step: Extract<PlannedRole, { kind: 'role.create' }> | PlannedMembership, importContext: ImportIntentContext) {
  const audit = (kind: AuthorizationAuditKind, target: AdminAuditDescriptor['target']): AdminAuditDescriptor => ({
    at: importContext.executionAt,
    actorId: null,
    kind,
    target,
    outcome: 'succeeded',
    detail: SYSTEM_IMPORT_AUDIT_DETAIL,
  });
  if (step.kind === 'role.create') {
    const values = { displayName: step.displayName, description: step.description, color: step.color, order: step.order };
    return {
      step,
      kind: 'role-write' as const,
      command: IMPORT_ROLE_CREATE_COMMAND,
      request: {
        importContext,
        roleId: step.roleId,
        stateRevision: step.stateRevision,
        createdAt: importContext.executionAt,
        values,
        normalizedName: step.normalizedName,
      },
      intent: {
        importContext,
        roleWrite: { action: 'create', roleId: step.roleId, values, stateRevision: step.stateRevision, createdAt: importContext.executionAt },
        audit: audit('role.create', { roleId: step.roleId }),
        invalidation: { kind: 'role', roleId: step.roleId },
      },
    };
  }
  return {
    step,
    kind: 'membership-change' as const,
    command: IMPORT_MEMBERSHIP_ADD_COMMAND,
    request: { importContext, userId: step.userId, roleId: step.roleId, before: step.before, after: step.after, relationBefore: step.relationBefore },
    intent: {
      importContext,
      membership: {
        action: 'add',
        userId: step.userId,
        roleId: step.roleId,
        expectedGeneration: step.before.generation,
        nextRoleIds: [...step.after.roleIds],
        expectedRoleIds: [...step.before.roleIds],
      },
      audit: audit('membership.add', { roleId: step.roleId, userId: step.userId }),
      invalidation: { kind: 'actor', userId: step.userId },
    },
  };
}

/**
 * Accept or resume the current import step's operation and drive it once. The intent, the idempotency key and the
 * operation id come from the accepted plan, so a resend after a crash reaches the same operation; its state is judged
 * by the caller from the store, not from this answer.
 */
export async function startImportAdminOperation(crowi: Crowi, context: ImportStepContext): Promise<'ran' | 'busy' | 'conflict'> {
  const info = assertLiveImportStep(context);
  const planned = info.step;
  if (planned.kind !== 'role.create' && planned.kind !== 'membership.add') throw new AuthorizationModelValidationError('admin-operations', 'import step kind');
  const { kind, step, command, request, intent } = buildImportAdminRequest(planned, importIntentContextOf(info));
  const begun = await beginAuthorizationOperation(crowi, {
    kind,
    actorKey: `${IMPORT_ACTOR_KEY_PREFIX}${info.session.runId}`,
    command,
    idempotencyKey: step.idempotencyKey,
    requestFingerprint: adminRequestFingerprint(command, request),
    intent,
    owner: newOwner(),
    importStep: { context, operationId: new Types.ObjectId(step.operationId), createdAt: new Date(info.session.executionAt) },
  });
  switch (begun.kind) {
    case 'invalid-envelope':
    case 'idempotency-conflict':
      return 'conflict';
    case 'busy':
      return 'busy';
    case 'replay':
      return 'ran';
    case 'created':
    case 'resume': {
      const dispatchContext: DispatchContext = {
        ports: {
          ...createDefaultAuthorizationPorts(),
          auditAppender: createAdminAuditAppender(context),
          invalidationPublisher: importInvalidationPublisher(step),
        },
        portNotRegistered: () => undefined,
        importStep: context,
      };
      await executeHeld(kind, crowi, begun.operation, begun.token, dispatchContext, begun.kind === 'created' ? begun.freshStartPermit : null);
      return 'ran';
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Plan admission
// ---------------------------------------------------------------------------------------------

/** What an approved permission-change plan fixes about one Role or membership command. */
export interface PlanAdminCommand {
  command: Extract<AccessChangeCommand, { kind: 'role.create' | 'role.update' | 'role.delete' | 'membership.add' | 'membership.remove' }>;
  /** The Role id a `role.create` plan generated when it was proposed. */
  generatedRoleId: string | null;
  /** The Role's normalized name when the plan was captured (a rename compares it). */
  expectedNormalizedName: string | null;
  /** The Role's `stateRevision` when the plan was captured, as lowercase hex (`null` for a Role that never had one). */
  expectedStateRevision: string | null;
  /** The target user's Role ids and generation when the plan was captured. */
  expectedRoleIds: readonly string[];
  expectedGeneration: number;
  approverId: Types.ObjectId;
  at: Date;
  planContext: { planId: string; digest: string; executionId: string; restoreOfOperationId: string | null };
  proposal: AuthorizationAuditProposal;
}

/**
 * The request `startAdminOperation` accepts for an approved plan. The intent is built once, at approval, from what the
 * plan captured; a resume replays the stored intent and never calls this again. The request fingerprint covers the
 * plan and its execution, never anything read from the database.
 */
export function buildPlanAdminRequest(input: PlanAdminCommand): AdminOperationRequest {
  const { command } = input;
  const audit = (kind: AuthorizationAuditKind, target: AdminAuditDescriptor['target']): AdminAuditDescriptor => ({
    at: input.at.toISOString(),
    actorId: objectIdHex(input.approverId),
    kind,
    target,
    outcome: 'succeeded',
    proposal: input.proposal,
  });
  const request = { planId: input.planContext.planId, executionId: input.planContext.executionId };
  const common = { planContext: input.planContext };
  switch (command.kind) {
    case 'role.create':
    case 'role.update': {
      const roleHex = command.kind === 'role.create' ? (input.generatedRoleId as string) : command.roleId;
      const action = command.kind === 'role.create' ? 'create' : 'update';
      const roleWrite: Record<string, unknown> = { action, roleId: roleHex, values: { ...command.values } };
      if (command.kind === 'role.update') {
        if (input.expectedNormalizedName !== null) roleWrite.expectedNormalizedName = input.expectedNormalizedName;
        roleWrite.expectedStateRevision = input.expectedStateRevision;
      }
      return {
        kind: 'role-write',
        action,
        command: ROLE_WRITE_COMMAND[action],
        request,
        intent: { roleWrite, audit: audit(AUDIT_KIND_OF[action], { roleId: roleHex }), invalidation: { kind: 'role', roleId: roleHex }, ...common },
      };
    }
    case 'role.delete':
      return {
        kind: 'role-delete',
        action: 'delete',
        command: 'admin.roles.delete',
        request,
        intent: {
          roleId: command.roleId,
          expectedStateRevision: input.expectedStateRevision,
          audit: audit('role.delete', { roleId: command.roleId }),
          invalidation: { kind: 'role', roleId: command.roleId },
          ...common,
        },
      };
    case 'membership.add':
    case 'membership.remove': {
      const action = command.kind === 'membership.add' ? 'add' : 'remove';
      const membership: Record<string, unknown> = {
        userId: command.userId,
        roleId: command.roleId,
        action,
        expectedGeneration: input.expectedGeneration,
        expectedRoleIds: [...input.expectedRoleIds].sort(),
      };
      if (action === 'add') membership.nextRoleIds = [...new Set([...input.expectedRoleIds, command.roleId])].sort();
      return {
        kind: 'membership-change',
        action,
        command: membershipCommandOf(action),
        request,
        intent: {
          membership,
          audit: audit(action === 'add' ? 'membership.add' : 'membership.remove', { roleId: command.roleId, userId: command.userId }),
          invalidation: { kind: 'actor', userId: command.userId },
          ...common,
        },
      };
    }
  }
}
