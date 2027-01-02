import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { appendAuthorizationAuditEvent, readAuthorizationAuditEventByOperationId } from 'src/models/authorization-audit-event';
import { canonicalJson, isRecord, SnapshotIntegrityError, type SnapshotIntegrityCode } from 'src/models/authorization-model-support';
import {
  type AuthorizationOperationDocument,
  readAuthorizationOperationByIdentity,
  readAuthorizationOperationPrimary,
  readRepairCorrelation,
} from 'src/models/authorization-operation';
import { objectIdHex } from 'src/models/page-access-canonical';
import { checkRoleAdminWriteAvailability, readImportRoleCreation, readRoleAdminWriteEvidence } from 'src/models/role';
import { readImportRoleMembership } from 'src/models/role-membership';
import { insertImportedPerson, USER_UNIQUE_COLLATION } from 'src/models/user';
import { readImportActorState, readRoleIdsCasEvidence } from 'src/models/user-authorization-state';
import type {
  ImportAuditRecord,
  ImportOperationRecord,
  ImportPeopleRolesRepository,
  PersonCreationRow,
  PersonRow,
} from 'src/repository/import-people-roles-repository';
import {
  assertWritableImportStep,
  IMPORT_ACTOR_KEY_PREFIX,
  type ImportStepContext,
  readImportStepContext,
  SYSTEM_IMPORT_AUDIT_DETAIL,
} from 'src/service/import/authority';
import type { PlannedMembership, PlannedRole } from 'src/service/import/people-roles';
import { adminRequestFingerprint, auditTargetStrings, buildImportAdminRequest, startImportAdminOperation } from 'src/service/page-access/admin-operations';
import { readOperationProgress } from 'src/service/page-access/authorization-operations';
import { readRolePolicyUsePage } from 'src/service/page-access/admin-role-reads';
import { readRoleOwnership } from 'src/service/page-access/role-ownership';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';

const USE_PAGE_LIMIT = 100;

/** Fields an imported person never has at creation; the counters below may be absent or zero. */
const ABSENT_FIELDS = ['password', 'userId', 'googleId', 'githubId', 'image', 'introduction', 'mfaChallenges', 'mfaAttempts', 'lastUsedTotpStep'] as const;
const ZERO_COUNTERS = ['authVersion', 'passwordResetGeneration', 'emailChangeGeneration'] as const;

const iso = (value: unknown): string | null => (value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : null);

function toPersonRow(raw: Record<string, unknown>): PersonRow {
  return {
    userId: String(raw._id),
    username: typeof raw.username === 'string' ? raw.username : '',
    name: typeof raw.name === 'string' ? raw.name : '',
    email: typeof raw.email === 'string' ? raw.email : '',
    status: typeof raw.status === 'number' ? raw.status : 0,
    admin: raw.admin === true,
  };
}

function toCreationRow(raw: Record<string, unknown>): PersonCreationRow {
  const unexpected: string[] = ABSENT_FIELDS.filter((field) => raw[field] != null);
  unexpected.push(...ZERO_COUNTERS.filter((field) => raw[field] != null && raw[field] !== 0));
  const mfa = isRecord(raw.mfa) ? raw.mfa : {};
  if (mfa.totp != null || mfa.passkeys != null || mfa.passkeyUserHandle != null) unexpected.push('mfa');
  const provenance = raw.importProvenance;
  const number = (value: unknown): number | null => (typeof value === 'number' ? value : null);
  return {
    ...toPersonRow(raw),
    emailConfirmedAt: iso(raw.emailConfirmedAt),
    createdAt: iso(raw.createdAt),
    lang: typeof raw.lang === 'string' ? raw.lang : null,
    theme: typeof raw.theme === 'string' ? raw.theme : null,
    provenance: isRecord(provenance) ? { runId: String(provenance.runId), sourceRefDigest: String(provenance.sourceRefDigest) } : null,
    apiCredentialVersion: number(raw.apiCredentialVersion),
    mfaFenceVersion: number(raw.mfaFenceVersion),
    activationGeneration: number(raw.activationGeneration),
    unexpectedFields: unexpected,
  };
}

export function createImportPeopleRolesRepository(crowi: Crowi): ImportPeopleRolesRepository {
  const storeIdentity = Object.freeze({});
  const users = () => crowi.model('User').collection;
  const readRaw = (userId: string) => users().findOne({ _id: new Types.ObjectId(userId) }, { readPreference: 'primary' });

  const readAudit = async (operationId: string): Promise<ImportAuditRecord | null> => {
    const row = await readAuthorizationAuditEventByOperationId(crowi, operationId);
    if (!row) return null;
    return {
      at: row.at.toISOString(),
      actorId: row.actorId ? objectIdHex(row.actorId) : null,
      kind: row.kind,
      target: auditTargetStrings(row.target),
      outcome: row.outcome,
      detail: row.detail,
    };
  };

  const ownedByOther = async (field: 'username' | 'email', value: string, userId: string): Promise<boolean> =>
    (await users().findOne(
      { [field]: value, _id: { $ne: new Types.ObjectId(userId) } },
      { collation: USER_UNIQUE_COLLATION, projection: { _id: 1 }, readPreference: 'primary' },
    )) != null;

  /** The step's operation under its planned identity, compared with exactly what that step would accept. */
  const readOperation = async (
    context: ImportStepContext,
    step: Extract<PlannedRole, { kind: 'role.create' }> | PlannedMembership,
  ): Promise<{ operation: ImportOperationRecord | null; operationIdTaken: boolean }> => {
    const { session } = readImportStepContext(context);
    const importContext = { runId: session.runId, planDigest: session.planDigest, stepIndex: step.index, executionAt: session.executionAt };
    const expected = buildImportAdminRequest(step, importContext);
    const actorKey = `${IMPORT_ACTOR_KEY_PREFIX}${session.runId}`;
    const stored: AuthorizationOperationDocument | null = await readAuthorizationOperationByIdentity(crowi, {
      actorKey,
      command: expected.command,
      idempotencyKey: step.idempotencyKey,
    });
    if (!stored) {
      const held = await readAuthorizationOperationPrimary(crowi, new Types.ObjectId(step.operationId));
      return { operation: null, operationIdTaken: held !== null };
    }
    const progress = readOperationProgress(stored);
    const result = isRecord(stored.result) ? stored.result : null;
    const failure = result && isRecord(result.failure) ? result.failure : null;
    return {
      operationIdTaken: false,
      operation: {
        id: objectIdHex(stored._id),
        matchesIdentity: stored._id.toHexString() === step.operationId,
        state: stored.state,
        intentMatches:
          stored.kind === expected.kind &&
          stored.requestFingerprint === adminRequestFingerprint(expected.command, expected.request) &&
          canonicalJson(stored.intent) === canonicalJson(expected.intent),
        requiresRepair: progress.recovery === 'required' || readRepairCorrelation(stored) !== null,
        failureCode: typeof failure?.code === 'string' ? failure.code : null,
        invalidationAccepted: progress.invalidation?.accepted === true,
        result,
      },
    };
  };

  const readRoleRow = async (roleId: string, normalizedName: string, operationId: string | null) => {
    const { row, ...refusals } = await readImportRoleCreation(crowi, { roleId: new Types.ObjectId(roleId), normalizedName });
    if (!row) return { role: null, ...refusals };
    let ownReceipt: 'applied' | 'other' | 'none' = row.adminWrite ? 'other' : 'none';
    if (operationId && row.adminWrite?.operationId.toHexString() === operationId) {
      const evidence = await readRoleAdminWriteEvidence(crowi, { roleId: new Types.ObjectId(roleId), operationId: new Types.ObjectId(operationId) });
      ownReceipt = evidence.kind === 'applied' ? 'applied' : 'other';
    }
    return {
      ...refusals,
      role: {
        roleId,
        normalizedName: row.normalizedName,
        displayName: row.displayName,
        description: row.description,
        color: row.color,
        order: row.order,
        membership: row.membership,
        protected: row.protected,
        status: row.status,
        createdAt: iso(row.createdAt),
        stateRevision: row.stateRevision ? objectIdHex(row.stateRevision) : null,
        deactivatedByOperationId: row.deactivatedByOperationId ? objectIdHex(row.deactivatedByOperationId) : null,
        ownReceipt,
      },
    };
  };

  return Object.freeze({
    storeIdentity,
    readAudit,

    async readPerson(userId) {
      const raw = await readRaw(userId);
      return raw ? toPersonRow(raw) : null;
    },

    async readPersonCreation(input) {
      const raw = await readRaw(input.userId);
      const userId = new Types.ObjectId(input.userId);
      const [identity, activation, usernameOwnedByOther, emailOwnedByOther, operation, audit] = await Promise.all([
        crowi.model('UserIdentity').exists({ userId }).read('primary'),
        crowi.model('UserActivation').exists({ userId }).read('primary'),
        ownedByOther('username', input.username, input.userId),
        ownedByOther('email', input.email, input.userId),
        readAuthorizationOperationPrimary(crowi, new Types.ObjectId(input.auditOperationId)),
        readAudit(input.auditOperationId),
      ]);
      return {
        user: raw ? toCreationRow(raw) : null,
        hasIdentity: identity != null,
        hasActivation: activation != null,
        usernameOwnedByOther,
        emailOwnedByOther,
        operationIdTaken: operation !== null,
        audit,
      };
    },

    async insertPerson(context, step) {
      try {
        await insertImportedPerson(crowi, step, context);
        return 'inserted';
      } catch (err) {
        if (isDuplicateKeyError(err)) return 'identity-taken';
        throw err;
      }
    },

    async appendPersonAudit(context, step) {
      const { session } = await assertWritableImportStep(context);
      await appendAuthorizationAuditEvent(
        crowi,
        {
          operationId: step.auditOperationId,
          at: new Date(session.executionAt),
          actorId: null,
          kind: 'user.import',
          target: { userId: new Types.ObjectId(step.userId) },
          outcome: 'succeeded',
          detail: SYSTEM_IMPORT_AUDIT_DETAIL,
        },
        context,
      );
    },

    async readRoleCreation(context, step) {
      const [{ operation, operationIdTaken }, read, audit] = await Promise.all([
        readOperation(context, step),
        readRoleRow(step.roleId, step.normalizedName, step.operationId),
        readAudit(step.operationId),
      ]);
      return { operation, operationIdTaken, audit, ...read };
    },

    async executeRoleCreate(context) {
      await assertWritableImportStep(context);
      return startImportAdminOperation(crowi, context);
    },

    async readRole(roleId) {
      const { role } = await readRoleRow(roleId, '', null);
      if (!role) return null;
      const id = new Types.ObjectId(roleId);
      const [ownership, availability] = await Promise.all([
        readRoleOwnership(crowi, id),
        // No operation of this import holds a mapped Role, so any pending holder is another one.
        checkRoleAdminWriteAvailability(crowi, { roleId: id, operationId: new Types.ObjectId() }),
      ]);
      return { ...role, ownership: ownership.kind, adminWriteBusy: availability === 'busy' };
    },

    async readMembershipEvidence(context, step) {
      const userId = new Types.ObjectId(step.userId);
      const [actor, relation, { operation, operationIdTaken }, audit, cas] = await Promise.all([
        readImportActorState(crowi, userId),
        readImportRoleMembership(crowi, { roleId: new Types.ObjectId(step.roleId), userId }),
        readOperation(context, step),
        readAudit(step.operationId),
        readRoleIdsCasEvidence(crowi, { userId, operationId: new Types.ObjectId(step.operationId), expectedGeneration: step.before.generation }),
      ]);
      return {
        actor: { generation: actor.generation, roleIds: actor.roleIds.map(objectIdHex).sort(), createdAt: iso(actor.createdAt) },
        relation: relation ? { present: relation.present, actorGeneration: relation.actorGeneration, createdAt: relation.createdAt.toISOString() } : null,
        operation,
        operationIdTaken,
        audit,
        cas: cas.kind === 'own' ? { kind: 'own' as const, generation: cas.generation, roleIds: cas.roleIds.map(objectIdHex).sort() } : { kind: cas.kind },
      };
    },

    async executeMembershipAdd(context) {
      await assertWritableImportStep(context);
      return startImportAdminOperation(crowi, context);
    },

    async *readMappedRoleUses(roleId) {
      let after: Types.ObjectId | undefined;
      do {
        const page = await readRolePolicyUsePage(crowi, { roleId: new Types.ObjectId(roleId), after, limit: USE_PAGE_LIMIT });
        for (const { head, health } of page.items) {
          if ('code' in health) throw new SnapshotIntegrityError(health.code as SnapshotIntegrityCode);
          if (head.headRevision === null) throw new SnapshotIntegrityError('null-head');
          if (health.level === 'none') continue;
          yield {
            policyId: objectIdHex(head._id),
            headRevision: head.headRevision,
            anchorPageId: head.anchorPageId ? objectIdHex(head.anchorPageId) : null,
            level: health.level,
          };
        }
        after = page.next ?? undefined;
      } while (after);
    },
  });
}
