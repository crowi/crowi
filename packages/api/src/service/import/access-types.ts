/**
 * The types of the data import's page access computation: what the source wiki allowed, what an
 * operator decided, and what the target wiki should hold afterwards.
 */
import type { BundleRef, Digest, ImportExpectedAccess, ImportPermissionBinding } from '@crowi/import-contract';
import type { CanonicalPageAccessBinding } from 'src/models/page-access-canonical';
import type { ImportPermissionLevel, PlanRef, TargetId } from './plan-types';

export type Level = ImportPermissionLevel;
export type PositiveLevel = Exclude<Level, 'none'>;
export type AccessSubject = BundleRef<'page' | 'attachment' | 'revision'>;

/** The readers an operator names instead of the source's: everyone and target Roles. */
export type ReaderSet = Readonly<{ everyone?: PositiveLevel; roles?: readonly Readonly<{ id: TargetId; level: PositiveLevel }>[] }>;

export type AccessChoices = Readonly<{
  unknownPages?: ReaderSet | 'use-recorded-access';
  publicPages?: ReaderSet;
  differentFiles?: 'like-page' | 'narrow-page';
  differentHistory?: 'current-only' | 'like-page' | 'narrow-page';
  cannotExpress?: 'narrow-page' | 'allow-when-activated';
}>;
export type AccessKind = keyof AccessChoices;

/** The values left once the priority of exceptions has been resolved. A `stop` omits its key. */
export type ExpandedPageDecisions = Readonly<
  Omit<AccessChoices, 'unknownPages'> & {
    unknownPages?: Readonly<{ choice: ReaderSet | 'use-recorded-access'; from: 'default' | 'exception' }>;
  }
>;

export type SourceAccess = Readonly<{
  coverage: 'absent' | 'partial' | 'complete';
  expectedAccess: ImportExpectedAccess | null;
  /** Empty for a past revision. */
  bindings: readonly ImportPermissionBinding[];
}>;

export type PageAccessSource = Readonly<{
  page: BundleRef<'page'>;
  access: SourceAccess;
  /** A permission diagnostic expanded onto this page still awaits a decision. */
  permissionLoss: boolean;
  historyAccess: 'same-as-page' | 'narrower' | 'unknown';
  /** A history-access diagnostic still awaits a decision. */
  historyDiagnostic: boolean;
  attachments: readonly Readonly<{ ref: BundleRef<'attachment'>; access: SourceAccess; permissionLoss: boolean }>[];
  pastRevisions: readonly Readonly<{ ref: BundleRef<'revision'>; access: SourceAccess }>[];
  decisions: ExpandedPageDecisions;
}>;

export type PageAccessInput = PageAccessSource | Readonly<{ page: 'helper/root' }>;

export type AccessDescriptor = Readonly<{ kind: 'baseline' }> | Readonly<{ kind: 'role'; roleId: TargetId }> | Readonly<{ kind: 'actor'; userId: TargetId }>;

export type SourceOutcome = Readonly<{ ref: PlanRef | null; level: Level | null }>;

/**
 * The target wiki as it will be after the import. The caller guarantees:
 * - `actors` are every target user that is not deleted and every person to be created; `active` only for an active status
 * - `roleIds` and `roles` are the Roles that will be valid, without `everyone` (the steward Role is among `roles`
 *   unless it is `everyone`)
 * - every source person is in some actor's `sourceRefs`, every source role in some Role's
 * - `stewardCandidateUserIds` are every user id whose authorization state will hold the steward Role, including
 *   deleted, missing and suspended users, in byte order
 */
export type AccessUniverse = Readonly<{
  everyoneRoleId: TargetId;
  stewardRoleId: TargetId;
  recordedAccessEligible: boolean;
  historyAvailable: boolean;
  actors: readonly Readonly<{ userId: TargetId; active: boolean; roleIds: readonly TargetId[]; sourceRefs: readonly BundleRef<'person'>[] }>[];
  roles: readonly Readonly<{ roleId: TargetId; sourceRefs: readonly BundleRef<'role'>[] }>[];
  sourceRoles: ReadonlyMap<BundleRef<'person'>, readonly BundleRef<'role'>[]>;
  stewardCandidateUserIds: readonly TargetId[];
}>;

export type SyntheticAccessRole = Readonly<{ ref: PlanRef; name: string; people: readonly PlanRef[] }>;

export type AccessActorFact = Readonly<{
  userId: TargetId;
  name: string;
  status: number;
  generation: number;
  roleIds: readonly TargetId[];
  claimPageIds: readonly TargetId[];
}>;

export type AccessRoleFact = Readonly<{
  roleId: TargetId;
  name: string;
  stateRevision: TargetId | null;
  membership: 'implicit-all' | 'explicit';
  protected: boolean;
}>;

export type AccessPolicyFact = Readonly<{
  policyId: TargetId;
  headRevision: TargetId;
  authorizationEpoch: number;
  anchorPageId: TargetId | null;
  digest: Digest;
  bindings: readonly CanonicalPageAccessBinding[];
}>;
