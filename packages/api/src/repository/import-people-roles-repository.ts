import type { ImportStepContext } from 'src/service/import/authority';
import type { ImportRoleUse, PlannedMembership, PlannedPerson, PlannedRole } from 'src/service/import/people-roles';

/**
 * The reads and writes the people / Role / membership import steps need. Every read is primary; every write takes the
 * step context that was just checked against the accepted plan and the run's claim. DTOs are plain values and never
 * carry a credential: a field's presence is reported, not its value.
 */

export interface PersonRow {
  userId: string;
  username: string;
  name: string;
  email: string;
  status: number;
  admin: boolean;
}

export interface PersonCreationRow extends PersonRow {
  emailConfirmedAt: string | null;
  createdAt: string | null;
  lang: string | null;
  theme: string | null;
  provenance: { runId: string; sourceRefDigest: string } | null;
  apiCredentialVersion: number | null;
  mfaFenceVersion: number | null;
  activationGeneration: number | null;
  /** Names of fields that must be absent (or zero) on an imported person and are not. */
  unexpectedFields: readonly string[];
}

export interface ImportAuditRecord {
  at: string;
  actorId: string | null;
  kind: string;
  target: Readonly<Record<string, string>>;
  outcome: string;
  detail: string | null;
}

export interface PersonCreationEvidence {
  user: PersonCreationRow | null;
  hasIdentity: boolean;
  hasActivation: boolean;
  usernameOwnedByOther: boolean;
  emailOwnedByOther: boolean;
  operationIdTaken: boolean;
  audit: ImportAuditRecord | null;
}

export interface ImportOperationRecord {
  id: string;
  matchesIdentity: boolean;
  state: 'pending' | 'succeeded' | 'failed';
  intentMatches: boolean;
  requiresRepair: boolean;
  failureCode: string | null;
  invalidationAccepted: boolean;
  result: Readonly<Record<string, unknown>> | null;
}

export interface RoleRecord {
  roleId: string;
  normalizedName: string;
  displayName: string;
  description: string;
  color: string | null;
  order: number;
  membership: string;
  protected: boolean;
  status: string;
  createdAt: string | null;
  stateRevision: string | null;
  deactivatedByOperationId: string | null;
  /** This step's own applied receipt on the Role; `foreign` means another operation wrote it last. */
  ownReceipt: 'applied' | 'other' | 'none';
}

export interface RoleCreationEvidence {
  operation: ImportOperationRecord | null;
  /** An operation holding the planned id under another identity. */
  operationIdTaken: boolean;
  role: RoleRecord | null;
  audit: ImportAuditRecord | null;
  reservedName: boolean;
  nameTaken: boolean;
  atCapacity: boolean;
}

export interface MappedRoleRecord extends RoleRecord {
  ownership: 'unowned' | 'owned' | 'conflicted';
  adminWriteBusy: boolean;
}

export interface ActorStateRecord {
  generation: number;
  roleIds: readonly string[];
  createdAt: string | null;
}

export interface MembershipEvidence {
  actor: ActorStateRecord;
  relation: { present: boolean; actorGeneration: number; createdAt: string } | null;
  operation: ImportOperationRecord | null;
  operationIdTaken: boolean;
  audit: ImportAuditRecord | null;
  cas: { kind: 'own'; generation: number; roleIds: readonly string[] } | { kind: 'absent' } | { kind: 'foreign' } | { kind: 'indeterminate' };
}

export interface ImportPeopleRolesRepository {
  /** Identity of the store this adapter was built on; an authority only accepts the store it was opened for. */
  readonly storeIdentity: object;
  readPerson(userId: string): Promise<PersonRow | null>;
  readPersonCreation(input: { userId: string; username: string; email: string; auditOperationId: string }): Promise<PersonCreationEvidence>;
  insertPerson(context: ImportStepContext, step: Extract<PlannedPerson, { kind: 'person.create' }>): Promise<'inserted' | 'identity-taken'>;
  appendPersonAudit(context: ImportStepContext, step: Extract<PlannedPerson, { kind: 'person.create' }>): Promise<void>;
  readRoleCreation(context: ImportStepContext, step: Extract<PlannedRole, { kind: 'role.create' }>): Promise<RoleCreationEvidence>;
  executeRoleCreate(context: ImportStepContext, step: Extract<PlannedRole, { kind: 'role.create' }>): Promise<'ran' | 'busy' | 'conflict'>;
  readRole(roleId: string): Promise<MappedRoleRecord | null>;
  /** `step` may be an earlier or later accepted step than the context's: its own values are compared. */
  readMembershipEvidence(context: ImportStepContext, step: PlannedMembership): Promise<MembershipEvidence>;
  executeMembershipAdd(context: ImportStepContext, step: PlannedMembership): Promise<'ran' | 'busy' | 'conflict'>;
  readAudit(operationId: string): Promise<ImportAuditRecord | null>;
  /** Every current policy binding of the Role, walked to the end; a broken snapshot throws. */
  readMappedRoleUses(roleId: string): AsyncIterable<ImportRoleUse>;
}
