/**
 * The model-free, read-only port through which the import planner looks at the
 * target wiki. There is deliberately no write method.
 */

import type { ImportResumeReadContext } from 'src/service/import/authority';
import type { ImportResumeOwnedRows } from 'src/service/import/page-publication';
import type { ActorRoles, ImportRoleUse, PersonIdentity, RoleIdentity, RoleRelation } from 'src/service/import/people-roles';
import type { TargetFacts, TargetId, TargetPolicyHead } from 'src/service/import/plan-types';

export type RegionOccupant = Readonly<{
  id: TargetId;
  path: string;
  authorizationPath: string | null;
  status: string | null;
  redirectTo: string | null;
  requestedPath: string | null;
  transitionOwner: TargetId | null;
}>;

export type AncestorFact = RegionOccupant &
  Readonly<{
    revision: TargetId | null;
    currentRevision: TargetId | null;
    accessGeneration: number | null;
    effectiveAccessPolicyId: TargetId | null;
    ownedPolicy: TargetPolicyHead | null;
  }>;

export type AllocatedIdentity =
  | Readonly<{
      kind: 'user' | 'role' | 'page' | 'revision' | 'attachment' | 'policy' | 'audit-operation' | 'history-operation' | 'history-entry' | 'creation' | 'stage';
      id: string;
    }>
  | Readonly<{ kind: 'manifest'; id: TargetId; policyId: TargetId; policyRevision: TargetId }>
  | Readonly<{ kind: 'operation'; id: TargetId; actorKey: string; command: string; idempotencyKey: string }>;

export interface ImportPlanTargetReader {
  /** `ancestors` is returned empty; `readAncestors` fills it. A wiki that is not ready fails with a fixed reason. */
  readTargetFacts(operatorOrigins: readonly string[]): Promise<TargetFacts>;
  /** Every raw page, receipt and trashed page under the prefix. */
  scanRegion(prefix: string): AsyncIterable<RegionOccupant>;
  /** A path with no row is simply absent from the result. */
  readAncestors(paths: readonly string[]): Promise<AncestorFact[]>;
  isCreatablePath(path: string): boolean;
  decodePath(path: string): string | null;
  readPeople(
    ids: readonly TargetId[],
    usernames: readonly string[],
    emails: readonly string[],
  ): Promise<{
    people: PersonIdentity[];
    ineligibleIds: TargetId[];
    usernameConflicts: { value: string; userIds: TargetId[] }[];
    emailConflicts: { value: string; userIds: TargetId[] }[];
  }>;
  readRoles(
    ids: readonly TargetId[],
    names: readonly string[],
  ): Promise<{ roles: RoleIdentity[]; invalidRoleIds: TargetId[]; occupiedNormalizedNames: string[]; activeCount: number }>;
  normalizeRoleCandidate(displayName: string): { normalizedName: string; reserved: boolean; validPresentation: boolean };
  readActorRoles(userId: TargetId, roleIds: readonly TargetId[]): Promise<{ actor: ActorRoles; relations: { roleId: TargetId; value: RoleRelation }[] }>;
  /** The path of the anchor page of each use, `/` for the root. */
  readMappedRoleUses(roleId: TargetId): AsyncIterable<ImportRoleUse & { path: string }>;
  checkAllocatedIds(ids: readonly AllocatedIdentity[]): Promise<AllocatedIdentity[]>;
}

/** The reader of a run: the target judged in the parts a run checks at different times. */
export interface ImportRunTargetReader extends ImportPlanTargetReader {
  /** As `readTargetFacts`, without looking for pending work or pending migrations. */
  readFixedTargetFacts(operatorOrigins: readonly string[]): Promise<TargetFacts>;
  /** Fails with the reason `migration` when a gating migration is pending. */
  assertNoPendingImportMigration(): Promise<void>;
  /** Fails with the reason `pending` when work other than the current step's own rows is unfinished. */
  assertResumePending(ctx: ImportResumeReadContext, owned: ImportResumeOwnedRows): Promise<void>;
  /**
   * The rows that hold one of the paths, found by index. A stored value with a percent encoding other than `+`, with
   * only some spaces written `+`, or of mixed normalization is only found by `scanRegion`.
   */
  readPathOccupants(paths: readonly string[]): Promise<RegionOccupant[]>;
}
