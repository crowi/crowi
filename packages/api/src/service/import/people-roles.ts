import { UsernameSchema, UserPublicStatus } from '@crowi/api-contract';
import { canonicalJson, SnapshotIntegrityError } from 'src/models/authorization-model-support';
import { isLowercaseObjectIdHex } from 'src/models/page-access-canonical';
import type { PagePermissionLevel } from 'src/models/page-permission-level';
import { normalizeRoleName } from 'src/models/role';
import { MAX_ROLES_PER_USER } from 'src/models/user-authorization-state';
import type {
  ImportAuditRecord,
  MembershipEvidence,
  PersonCreationEvidence,
  PersonRow,
  RoleCreationEvidence,
} from 'src/repository/import-people-roles-repository';
import { INITIAL_API_CREDENTIAL_VERSION } from 'src/util/jwt';
import { createLogger } from 'src/util/logger';
import { importPlaceholderEmail } from 'src/util/reserved-account-email';
import {
  assertImportStep,
  type ImportAuthority,
  ImportAuthorityError,
  type ImportStepContext,
  type ImportStepInfo,
  readImportStepContext,
  SYSTEM_IMPORT_AUDIT_DETAIL,
} from './authority';
import type { ImportResumeOwnedRows } from './page-publication';

export type ImportStepIdentity = Readonly<{ index: number; runId: string }>;
export type PersonIdentity = Readonly<{ userId: string; username: string; name: string; email: string; status: number; admin: boolean }>;
export type RoleIdentity = Readonly<{
  roleId: string;
  stateRevision: string | null;
  displayName: string;
  normalizedName: string;
  description: string;
  color: string | null;
  order: number;
  membership: 'explicit';
  protected: boolean;
}>;
export type ActorRoles = Readonly<{ generation: number; roleIds: readonly string[]; createdAt: string | null }>;
export type RoleRelation = Readonly<{ present: boolean; actorGeneration: number; createdAt: string }> | null;

export type PlannedPerson = ImportStepIdentity &
  (
    | Readonly<{ kind: 'person.create'; userId: string; sourceRefDigest: string; username: string; name: string; auditOperationId: string }>
    | Readonly<{ kind: 'person.map'; expected: PersonIdentity }>
  );

export type PlannedRole = ImportStepIdentity &
  (
    | Readonly<{
        kind: 'role.create';
        roleId: string;
        stateRevision: string;
        normalizedName: string;
        displayName: string;
        description: string;
        color: string | null;
        order: number;
        operationId: string;
        idempotencyKey: string;
      }>
    | Readonly<{ kind: 'role.map'; expected: RoleIdentity }>
  );

export type ImportRoleUse = Readonly<{ policyId: string; headRevision: string; anchorPageId: string | null; level: Exclude<PagePermissionLevel, 'none'> }>;

export type PlannedMembership = ImportStepIdentity &
  Readonly<{
    kind: 'membership.add';
    userId: string;
    roleId: string;
    role: RoleIdentity;
    mappedRole: boolean;
    before: ActorRoles;
    after: ActorRoles;
    relationBefore: RoleRelation;
    disposition: 'add' | 'already-member';
    operationId: string;
    idempotencyKey: string;
    existingPolicyUses: readonly ImportRoleUse[];
  }>;

export type ImportStepMode = 'apply' | 'verify';

export type ImportStepCode =
  | 'authority-invalid'
  | 'plan-value-invalid'
  | 'target-missing'
  | 'target-changed'
  | 'identity-taken'
  | 'role-name-taken'
  | 'role-reserved'
  | 'role-limit'
  | 'role-owned'
  | 'role-implicit'
  | 'role-inactive'
  | 'role-agent'
  | 'policy-use-changed'
  | 'actor-generation-stale'
  | 'membership-limit'
  | 'relation-conflict'
  | 'operation-missing'
  | 'operation-conflict'
  | 'operation-busy'
  | 'operation-failed'
  | 'receipt-conflict'
  | 'audit-conflict'
  | 'bundle-damaged'
  | 'page-permission-model-required'
  | 'page-path-conflict'
  | 'creation-scope-changed'
  | 'creation-seed-conflict'
  | 'revision-stage-conflict'
  | 'policy-snapshot-conflict'
  | 'page-history-incomplete'
  | 'page-access-mismatch'
  | 'target-operation-busy'
  | 'storage-error';

export type ImportStepResult =
  | { kind: 'applied' | 'already-applied'; targetId: string; operationId?: string; existingRoleAddition?: boolean }
  | { kind: 'conflict' | 'recovery-required'; code: ImportStepCode; targetId: string; operationId?: string };

type Stop = { stop: 'conflict' | 'recovery-required'; code: ImportStepCode };
const conflict = (code: ImportStepCode): Stop => ({ stop: 'conflict', code });
const recovery = (code: ImportStepCode): Stop => ({ stop: 'recovery-required', code });
const isStop = (value: unknown): value is Stop => typeof value === 'object' && value !== null && 'stop' in value;

/** The plan, not the store, is wrong. */
class PlanValueError extends Error {}

interface Run {
  context: ImportStepContext;
  info: ImportStepInfo;
  /** A step the run already counted done: it is only read back, and anything missing is a conflict. */
  completed: boolean;
}

const same = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);
const sameSet = (a: readonly string[], b: readonly string[]): boolean => same([...a].sort(), [...b].sort());

const SHA256 = /^[0-9a-f]{64}$/;
const IDEMPOTENCY_KEY = /^[\x20-\x7e]{1,256}$/;
const hasControlCharacter = (value: string): boolean => [...value].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);
const bytes = (value: string): number => Buffer.byteLength(value, 'utf8');
const isIso = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
const isGeneration = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const check = (valid: boolean): void => {
  if (!valid) throw new PlanValueError();
};

function checkRoleValues(values: { displayName: string; normalizedName: string; description: string; color: string | null; order: number }): void {
  check(typeof values.displayName === 'string' && bytes(values.displayName) >= 1 && bytes(values.displayName) <= 256);
  check(values.normalizedName === normalizeRoleName(values.displayName) && values.normalizedName !== '');
  check(typeof values.description === 'string' && bytes(values.description) <= 4096);
  check(values.color === null || (typeof values.color === 'string' && bytes(values.color) <= 64));
  check(typeof values.order === 'number' && Number.isFinite(values.order));
}

async function runStep(
  authority: ImportAuthority,
  step: PlannedPerson | PlannedRole | PlannedMembership,
  mode: ImportStepMode,
  target: { targetId: string; operationId?: string },
  body: (run: Run) => Promise<Stop | { wrote: boolean; existingRoleAddition?: boolean }>,
): Promise<ImportStepResult> {
  let outcome: Stop | { wrote: boolean; existingRoleAddition?: boolean };
  try {
    const context = await assertImportStep(authority, step, mode);
    const info = readImportStepContext(context);
    outcome = await body({ context, info, completed: step.index < info.completedSteps });
  } catch (err) {
    if (err instanceof ImportAuthorityError) outcome = conflict('authority-invalid');
    else if (err instanceof PlanValueError) outcome = conflict('plan-value-invalid');
    // The message, stack and values of a failure are never reported: they can quote the plan's people.
    else outcome = recovery('storage-error');
  }
  if (!isStop(outcome)) {
    return {
      kind: outcome.wrote ? 'applied' : 'already-applied',
      ...target,
      ...(outcome.existingRoleAddition !== undefined ? { existingRoleAddition: outcome.existingRoleAddition } : {}),
    };
  }
  createLogger('crowi:service:import').warn('import step stopped', { index: step.index, kind: step.kind, code: outcome.code, ...target });
  return { kind: outcome.stop, code: outcome.code, ...target };
}

/** What a step that may not write reports when it is not done yet, or was recorded done and has gone missing. */
const unfinished = (run: Run, missing: ImportStepCode = 'target-missing'): Stop => (run.completed ? conflict(missing) : recovery('operation-missing'));

// ---------------------------------------------------------------------------------------------
// Audit rows
// ---------------------------------------------------------------------------------------------

const auditMatches = (audit: ImportAuditRecord, run: Run, kind: string, target: Record<string, string>): boolean =>
  audit.at === run.info.session.executionAt &&
  audit.actorId === null &&
  audit.kind === kind &&
  audit.outcome === 'succeeded' &&
  audit.detail === SYSTEM_IMPORT_AUDIT_DETAIL &&
  same(audit.target, target);

// ---------------------------------------------------------------------------------------------
// People (P / X)
// ---------------------------------------------------------------------------------------------

type PersonCreate = Extract<PlannedPerson, { kind: 'person.create' }>;

function judgePersonCreation(run: Run, step: PersonCreate, evidence: PersonCreationEvidence): Stop | 'absent' | 'audit-missing' | 'done' {
  if (evidence.operationIdTaken) return conflict('operation-conflict');
  if (!evidence.user && evidence.audit) return conflict('target-missing');
  if (evidence.usernameOwnedByOther || evidence.emailOwnedByOther) return conflict('identity-taken');
  const user = evidence.user;
  if (!user) return 'absent';
  const expected =
    user.userId === step.userId &&
    user.name === step.name &&
    user.username === step.username &&
    user.email === importPlaceholderEmail(step.userId) &&
    user.status === UserPublicStatus.SUSPENDED &&
    !user.admin &&
    user.emailConfirmedAt === null &&
    user.createdAt === run.info.session.executionAt &&
    user.lang === 'en' &&
    user.theme === 'system' &&
    same(user.provenance, { runId: run.info.session.runId, sourceRefDigest: step.sourceRefDigest }) &&
    user.apiCredentialVersion === INITIAL_API_CREDENTIAL_VERSION &&
    user.mfaFenceVersion === 0 &&
    user.activationGeneration === 0 &&
    user.unexpectedFields.length === 0;
  if (!expected || evidence.hasIdentity || evidence.hasActivation) return conflict('target-changed');
  if (evidence.audit && !auditMatches(evidence.audit, run, 'user.import', { userId: step.userId })) return conflict('audit-conflict');
  return evidence.audit ? 'done' : 'audit-missing';
}

const readPersonCreation = (run: Run, step: PersonCreate) =>
  run.info.session.repository.readPersonCreation({
    userId: step.userId,
    username: step.username,
    email: importPlaceholderEmail(step.userId),
    auditOperationId: step.auditOperationId,
  });

async function createPerson(run: Run, step: PersonCreate): Promise<Stop | { wrote: boolean }> {
  check(isLowercaseObjectIdHex(step.userId) && isLowercaseObjectIdHex(step.auditOperationId));
  check(SHA256.test(step.sourceRefDigest) && UsernameSchema.safeParse(step.username).success);
  check(typeof step.name === 'string' && bytes(step.name) >= 1 && bytes(step.name) <= 256 && !hasControlCharacter(step.name));
  const { repository } = run.info.session;
  let wrote = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const state = judgePersonCreation(run, step, await readPersonCreation(run, step));
    if (isStop(state)) return state;
    if (state === 'done') return { wrote };
    if (!run.info.writable) return unfinished(run);
    if (state === 'absent') {
      // A lost unique race is judged by the re-read.
      if ((await repository.insertPerson(run.context, step)) === 'inserted') wrote = true;
    } else {
      await repository.appendPersonAudit(run.context, step);
      wrote = true;
    }
  }
  return recovery('storage-error');
}

/** A mapped person is read only: the exact account, active or suspended, with the identity the plan saw. */
export function judgeMappedPerson(expected: PersonIdentity, row: PersonRow | null): Stop | null {
  if (!row) return conflict('target-missing');
  // A deleted, invited or pending account has no stable public profile.
  if (row.status !== UserPublicStatus.ACTIVE && row.status !== UserPublicStatus.SUSPENDED) return conflict('target-changed');
  return same(row, expected) ? null : conflict('target-changed');
}

export async function executePersonStep(step: PlannedPerson, authority: ImportAuthority, mode: ImportStepMode): Promise<ImportStepResult> {
  const target = step.kind === 'person.create' ? { targetId: step.userId, operationId: step.auditOperationId } : { targetId: step.expected.userId };
  return runStep(authority, step, mode, target, async (run) => {
    const planned = run.info.step as PlannedPerson;
    if (planned.kind === 'person.create') return createPerson(run, planned);
    check(isLowercaseObjectIdHex(planned.expected.userId));
    const stop = judgeMappedPerson(planned.expected, await run.info.session.repository.readPerson(planned.expected.userId));
    return stop ?? { wrote: false };
  });
}

// ---------------------------------------------------------------------------------------------
// Roles (R / X)
// ---------------------------------------------------------------------------------------------

type RoleCreate = Extract<PlannedRole, { kind: 'role.create' }>;

const CREATE_REFUSALS: Record<string, ImportStepCode> = {
  'role-reserved': 'role-reserved',
  'role-name-taken': 'role-name-taken',
  'role-limit-exceeded': 'role-limit',
};

function judgeRoleCreation(run: Run, step: RoleCreate, evidence: RoleCreationEvidence): Stop | 'run' | 'done' {
  const { operation, role, audit } = evidence;
  if (!operation && evidence.operationIdTaken) return conflict('operation-conflict');
  if (operation && (!operation.matchesIdentity || !operation.intentMatches)) return conflict('operation-conflict');
  if (audit && !auditMatches(audit, run, 'role.create', { roleId: step.roleId })) return conflict('audit-conflict');
  const roleMatches =
    role !== null &&
    role.normalizedName === step.normalizedName &&
    role.displayName === step.displayName &&
    role.description === step.description &&
    role.color === step.color &&
    role.order === step.order &&
    role.membership === 'explicit' &&
    !role.protected &&
    role.status === 'active' &&
    role.deactivatedByOperationId === null &&
    role.createdAt === run.info.session.executionAt &&
    role.stateRevision === step.stateRevision;
  if (role && (!roleMatches || role.ownReceipt !== 'applied')) return conflict('target-changed');

  if (!operation) {
    if (role) return conflict('operation-missing');
    if (audit) return conflict('target-missing');
    if (run.completed) return conflict('operation-missing');
    if (evidence.reservedName) return recovery('role-reserved');
    if (evidence.nameTaken) return recovery('role-name-taken');
    if (evidence.atCapacity) return recovery('role-limit');
    return 'run';
  }
  if (operation.state === 'failed') {
    const refusal = operation.failureCode ? CREATE_REFUSALS[operation.failureCode] : undefined;
    if (refusal && !role && !audit && !run.completed) return recovery(refusal);
    return conflict('operation-failed');
  }
  if (operation.state === 'succeeded') {
    if (!role || !audit) return conflict('target-missing');
    const result = operation.result as { kind?: unknown; role?: { id?: unknown } } | null;
    if (result?.kind !== 'applied' || result.role?.id !== step.roleId || !operation.invalidationAccepted) return conflict('operation-conflict');
    return 'done';
  }
  if (operation.requiresRepair) return recovery('receipt-conflict');
  if (run.completed) return conflict('operation-missing');
  if (!role && audit) return conflict('target-missing');
  return 'run';
}

async function createRole(run: Run, step: RoleCreate): Promise<Stop | { wrote: boolean }> {
  check(isLowercaseObjectIdHex(step.roleId) && isLowercaseObjectIdHex(step.stateRevision) && isLowercaseObjectIdHex(step.operationId));
  check(IDEMPOTENCY_KEY.test(step.idempotencyKey));
  checkRoleValues(step);
  const { repository } = run.info.session;
  const observe = async () => judgeRoleCreation(run, step, await repository.readRoleCreation(run.context, step));

  let state = await observe();
  if (state === 'done') return { wrote: false };
  if (isStop(state)) return state;
  if (!run.info.writable) return unfinished(run, 'operation-missing');
  const ran = await repository.executeRoleCreate(run.context, step);
  if (ran === 'busy') return recovery('operation-busy');
  if (ran === 'conflict') return conflict('operation-conflict');
  state = await observe();
  if (isStop(state)) return state;
  return state === 'done' ? { wrote: true } : recovery('operation-busy');
}

/** A Role that takes members by hand: active, explicit, owned by no sync provider and held by no pending operation. */
async function judgeAssignableRole(run: Run, roleId: string, expected: RoleIdentity | null): Promise<Stop | null> {
  const role = await run.info.session.repository.readRole(roleId);
  if (!role) return conflict('target-missing');
  if (role.status !== 'active') return conflict('role-inactive');
  if (role.membership === 'implicit-all') return conflict('role-implicit');
  if (role.ownership !== 'unowned') return conflict('role-owned');
  if (role.adminWriteBusy) return recovery('operation-busy');
  if (!expected) return null;
  const matches = (['normalizedName', 'displayName', 'description', 'color', 'order', 'membership', 'protected', 'stateRevision'] as const).every(
    (key) => role[key] === expected[key],
  );
  return matches ? null : conflict('target-changed');
}

export async function executeRoleStep(step: PlannedRole, authority: ImportAuthority, mode: ImportStepMode): Promise<ImportStepResult> {
  const target = step.kind === 'role.create' ? { targetId: step.roleId, operationId: step.operationId } : { targetId: step.expected.roleId };
  return runStep(authority, step, mode, target, async (run) => {
    const planned = run.info.step as PlannedRole;
    if (planned.kind === 'role.create') return createRole(run, planned);
    check(isLowercaseObjectIdHex(planned.expected.roleId));
    checkRoleValues(planned.expected);
    return (await judgeAssignableRole(run, planned.expected.roleId, planned.expected)) ?? { wrote: false };
  });
}

// ---------------------------------------------------------------------------------------------
// Memberships (M)
// ---------------------------------------------------------------------------------------------

function checkActorRoles(actor: ActorRoles): void {
  check(isGeneration(actor.generation) && actor.roleIds.every(isLowercaseObjectIdHex));
  check(same(actor.roleIds, [...new Set(actor.roleIds)].sort()));
  check(actor.createdAt === null ? actor.generation === 0 && actor.roleIds.length === 0 : isIso(actor.createdAt));
}

function checkMembershipPlan(run: Run, step: PlannedMembership): void {
  check(isLowercaseObjectIdHex(step.userId) && isLowercaseObjectIdHex(step.roleId) && isLowercaseObjectIdHex(step.operationId));
  check(IDEMPOTENCY_KEY.test(step.idempotencyKey) && step.role.roleId === step.roleId);
  const { before, after, relationBefore } = step;
  checkActorRoles(before);
  checkActorRoles(after);
  if (relationBefore)
    check(isGeneration(relationBefore.actorGeneration) && relationBefore.actorGeneration <= before.generation && isIso(relationBefore.createdAt));
  if (step.disposition === 'add') {
    check(!before.roleIds.includes(step.roleId) && !relationBefore?.present);
    check(sameSet(after.roleIds, [...before.roleIds, step.roleId]) && after.generation === before.generation + 1);
    check(after.createdAt === (before.createdAt ?? run.info.session.executionAt));
  } else {
    check(step.disposition === 'already-member' && before.roleIds.includes(step.roleId) && relationBefore?.present === true);
    check(same(before, after));
  }
}

/** The identity a planned Role has once its own step ran: the mapped one as seen, or what a created one is given. */
export const plannedRoleIdentity = (role: PlannedRole): RoleIdentity =>
  role.kind === 'role.map'
    ? role.expected
    : {
        roleId: role.roleId,
        stateRevision: role.stateRevision,
        displayName: role.displayName,
        normalizedName: role.normalizedName,
        description: role.description,
        color: role.color,
        order: role.order,
        membership: 'explicit',
        protected: false,
      };

async function judgePlannedReferences(run: Run, step: PlannedMembership): Promise<Stop | null> {
  const { session } = run.info;
  const person = await session.expectedPerson(step.userId);
  if (!person) return conflict('plan-value-invalid');
  if (person.kind === 'person.map') {
    const stop = judgeMappedPerson(person.expected, await session.repository.readPerson(step.userId));
    if (stop) return stop;
  } else {
    const state = judgePersonCreation(run, person, await readPersonCreation(run, person));
    if (isStop(state)) return state;
    if (state !== 'done') return unfinished(run);
  }

  const role = await session.expectedRole(step.roleId);
  if (!role) return conflict('plan-value-invalid');
  const identity = plannedRoleIdentity(role);
  if (!same(identity, step.role) || step.mappedRole !== (role.kind === 'role.map')) return conflict('plan-value-invalid');
  return judgeAssignableRole(run, step.roleId, identity);
}

/** Every existing binding the Role already has, compared one by one with what the plan showed. */
async function judgeRoleUses(run: Run, step: PlannedMembership): Promise<Stop | null> {
  const { session, mode } = run.info;
  const excludeNew = mode === 'verify' || run.completed;
  let position = 0;
  try {
    for await (const use of session.repository.readMappedRoleUses(step.roleId)) {
      if (excludeNew && session.isPlannedNewPolicy(use.policyId)) continue;
      if (position >= step.existingPolicyUses.length || !same(use, step.existingPolicyUses[position])) return conflict('policy-use-changed');
      position++;
    }
  } catch (err) {
    if (err instanceof SnapshotIntegrityError) return conflict('policy-use-changed');
    throw err;
  }
  return position === step.existingPolicyUses.length ? null : conflict('policy-use-changed');
}

const actorIs = (actor: MembershipEvidence['actor'], expected: ActorRoles): boolean =>
  actor.generation === expected.generation && actor.createdAt === expected.createdAt && sameSet(actor.roleIds, expected.roleIds);

const relationIs = (relation: MembershipEvidence['relation'], expected: RoleRelation): boolean => same(relation, expected);

const relationAfter = (run: Run, step: PlannedMembership): NonNullable<RoleRelation> => ({
  present: true,
  actorGeneration: step.after.generation,
  createdAt: step.relationBefore?.createdAt ?? run.info.session.executionAt,
});

const ownCas = (evidence: MembershipEvidence, step: PlannedMembership): boolean =>
  evidence.cas.kind === 'own' && evidence.cas.generation === step.after.generation && sameSet(evidence.cas.roleIds, step.after.roleIds);

/**
 * Whether the actor row is where the accepted plan says it stands now: the completed steps folded in, or also the
 * current step's own add when its set change already landed, with the latest such add's receipt as the evidence.
 */
async function followsPlan(run: Run, userId: string, actor: MembershipEvidence['actor']): Promise<boolean> {
  const { session, completedSteps } = run.info;
  let upper = completedSteps - 1;
  if (!actorIs(actor, await session.expectedActorAt(upper, userId))) {
    if (!actorIs(actor, await session.expectedActorAt(completedSteps, userId))) return false;
    upper = completedSteps;
  }
  for (let index = upper; index >= 0; index--) {
    const step = await session.readAcceptedStep(index);
    if (step?.kind !== 'membership.add' || step.userId !== userId || step.disposition !== 'add') continue;
    const evidence = await session.repository.readMembershipEvidence(run.context, step);
    if (!actorIs(evidence.actor, step.after) || !ownCas(evidence, step)) return false;
    const operation = evidence.operation;
    if (!operation?.matchesIdentity || !operation.intentMatches) return false;
    if (index === completedSteps) return operation.state === 'pending';
    return (
      operation.state === 'succeeded' &&
      evidence.audit !== null &&
      auditMatches(evidence.audit, run, 'membership.add', { roleId: step.roleId, userId: step.userId })
    );
  }
  return upper === completedSteps - 1;
}

async function judgeMembership(run: Run, step: PlannedMembership, evidence: MembershipEvidence): Promise<Stop | 'run' | 'done'> {
  const { actor, relation, operation, audit } = evidence;
  if (!operation && evidence.operationIdTaken) return conflict('operation-conflict');
  if (operation && (!operation.matchesIdentity || !operation.intentMatches)) return conflict('operation-conflict');
  if (audit && !auditMatches(audit, run, 'membership.add', { roleId: step.roleId, userId: step.userId })) return conflict('audit-conflict');

  if (step.disposition === 'already-member') {
    if (operation || audit) return conflict('operation-conflict');
    if (!relation?.present || !relationIs(relation, step.relationBefore)) return conflict('relation-conflict');
    if (actorIs(actor, step.before)) return 'done';
    return run.completed && (await followsPlan(run, step.userId, actor)) ? 'done' : conflict('actor-generation-stale');
  }

  if (!operation) {
    if (run.completed) return conflict('operation-missing');
    if (audit) return conflict('audit-conflict');
    if (actorIs(actor, step.before) && relationIs(relation, step.relationBefore) && evidence.cas.kind === 'absent') return 'run';
    return relation?.present ? conflict('relation-conflict') : conflict('actor-generation-stale');
  }
  if (operation.state === 'failed') return conflict('operation-failed');
  if (operation.state === 'pending') {
    if (operation.requiresRepair) return recovery('receipt-conflict');
    if (run.completed) return conflict('operation-missing');
    if (evidence.cas.kind === 'absent' && actorIs(actor, step.before) && relationIs(relation, step.relationBefore) && !audit) return 'run';
    if (ownCas(evidence, step) && actorIs(actor, step.after)) {
      if (relationIs(relation, step.relationBefore) && !audit) return 'run';
      if (relationIs(relation, relationAfter(run, step))) return 'run';
    }
    return conflict('receipt-conflict');
  }

  const result = operation.result as { kind?: unknown; roleIds?: unknown; generation?: unknown } | null;
  if (
    result?.kind !== 'applied' ||
    !Array.isArray(result.roleIds) ||
    !sameSet(result.roleIds as string[], step.after.roleIds) ||
    result.generation !== step.after.generation ||
    !operation.invalidationAccepted
  ) {
    return conflict('operation-conflict');
  }
  if (!audit || !relation?.present) return conflict('target-missing');
  if (actorIs(actor, step.after) && ownCas(evidence, step) && relationIs(relation, relationAfter(run, step))) return 'done';
  // A later planned add moved the actor past this one; this pair's row stays as this step wrote it.
  const stillThisPair =
    relation.createdAt === relationAfter(run, step).createdAt &&
    relation.actorGeneration >= step.after.generation &&
    relation.actorGeneration <= actor.generation;
  return run.completed && stillThisPair && (await followsPlan(run, step.userId, actor)) ? 'done' : conflict('relation-conflict');
}

export async function executeMembershipStep(step: PlannedMembership, authority: ImportAuthority, mode: ImportStepMode): Promise<ImportStepResult> {
  return runStep(authority, step, mode, { targetId: step.userId, operationId: step.operationId }, async (run) => {
    const planned = run.info.step as PlannedMembership;
    checkMembershipPlan(run, planned);
    if (planned.disposition === 'add' && planned.before.roleIds.length >= MAX_ROLES_PER_USER) return conflict('membership-limit');
    const blocked = (await judgePlannedReferences(run, planned)) ?? (await judgeRoleUses(run, planned));
    if (blocked) return blocked;

    const { repository } = run.info.session;
    const existingRoleAddition = planned.mappedRole && planned.disposition === 'add';
    const observe = async () => judgeMembership(run, planned, await repository.readMembershipEvidence(run.context, planned));

    let state = await observe();
    if (state === 'done') return { wrote: false, existingRoleAddition };
    if (isStop(state)) return state;
    if (!run.info.writable) return unfinished(run, 'operation-missing');
    const ran = await repository.executeMembershipAdd(run.context, planned);
    if (ran === 'busy') return recovery('operation-busy');
    if (ran === 'conflict') return conflict('operation-conflict');
    state = await observe();
    if (isStop(state)) return state;
    return state === 'done' ? { wrote: true, existingRoleAddition } : recovery('operation-busy');
  });
}

// ---------------------------------------------------------------------------------------------
// Resume
// ---------------------------------------------------------------------------------------------

/**
 * The exact operation the current step's own half-finished Role creation or membership add holds, for the pending
 * inventory to leave out. Reads only; the same judgement as the step itself, so a state no correct run leaves stops here.
 */
export async function readPeopleRolesResumeOwnedRows(
  step: PlannedRole | PlannedMembership,
  authority: ImportAuthority,
): Promise<{ kind: 'owned'; owned: ImportResumeOwnedRows } | Extract<ImportStepResult, { kind: 'conflict' | 'recovery-required' }>> {
  const target =
    step.kind === 'membership.add'
      ? { targetId: step.userId, operationId: step.operationId }
      : step.kind === 'role.create'
        ? { targetId: step.roleId, operationId: step.operationId }
        : { targetId: step.expected.roleId };
  let operationIds: string[] = [];
  const result = await runStep(authority, step, 'verify', target, async (run) => {
    const planned = run.info.step as PlannedRole | PlannedMembership;
    const { repository } = run.info.session;
    if (planned.kind === 'role.create') {
      const evidence = await repository.readRoleCreation(run.context, planned);
      const state = judgeRoleCreation(run, planned, evidence);
      if (isStop(state)) return state;
      if (state === 'run' && evidence.operation?.state === 'pending') operationIds = [planned.operationId];
    } else if (planned.kind === 'membership.add' && planned.disposition === 'add') {
      checkMembershipPlan(run, planned);
      const evidence = await repository.readMembershipEvidence(run.context, planned);
      const state = await judgeMembership(run, planned, evidence);
      if (isStop(state)) return state;
      if (state === 'run' && evidence.operation?.state === 'pending') operationIds = [planned.operationId];
    }
    return { wrote: false };
  });
  if (result.kind === 'conflict' || result.kind === 'recovery-required') return result;
  return { kind: 'owned', owned: Object.freeze({ pageIds: Object.freeze([]), operationIds: Object.freeze(operationIds) }) };
}
