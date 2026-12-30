/** The types of the data import's page access provider: its mapping section, the details it keeps in the plan, its report. */
import type { BundleRef, DiagnosticId, Digest, ImportExpectedAccess } from '@crowi/import-contract';
import type { CanonicalPageAccessBinding } from 'src/models/page-access-canonical';
import type { ExistingAccessPage } from 'src/repository/import-access-target-repository';
import type {
  AccessActorFact,
  AccessChoices,
  AccessKind,
  AccessPolicyFact,
  AccessRoleFact,
  AccessSubject,
  Level,
  PositiveLevel,
  SyntheticAccessRole,
} from './access-types';
import type { AccessAfter, AccessChange, AccessValue, PlanRef, TargetId } from './plan-types';

export type AccessException = Readonly<{ page: BundleRef<'page'>; scope: 'page' | 'subtree' } & { [K in AccessKind]?: NonNullable<AccessChoices[K]> | 'stop' }>;

export type ImportAccessMapping = AccessChoices & Readonly<{ steward: TargetId; except?: readonly AccessException[] }>;

export type ExistingAccessScope = Readonly<{
  policy: AccessPolicyFact;
  anchorPath: string;
  roleIds: readonly TargetId[];
  pages: readonly ExistingAccessPage[];
}>;

export type AccessFacts = Readonly<{
  actors: readonly AccessActorFact[];
  roles: readonly AccessRoleFact[];
  stewardStateUserIds: readonly TargetId[];
  existingScopes: readonly ExistingAccessScope[];
}>;

export type AccessDecision = Readonly<{
  page: BundleRef<'page'>;
  kind: AccessKind;
  choice: NonNullable<AccessChoices[AccessKind]>;
  from?: 'default' | 'exception';
  subjects: readonly AccessSubject[];
  diagnosticIds: readonly DiagnosticId[];
  scopeDigest: Digest;
}>;

export type AccessPageResult = Readonly<{
  page: PlanRef;
  pageId: TargetId;
  policyId: TargetId;
  own: boolean;
  anchorPageId: TargetId;
  proofDigest: Digest;
}>;

export type AccessPolicyRow = Readonly<{ policyId: TargetId; bindings: readonly CanonicalPageAccessBinding[]; bindingDigest: Digest }>;

export type AccessProof = Readonly<{ digest: Digest; policyBindingDigest: Digest; levels: string }>;

/** Every reason of a row, in the order a row lists them: the order of the table of decisions and differences. */
export const REASON_ORDER = [
  'unknown-page',
  'recorded-access',
  'public-page',
  'file-like-page',
  'file-narrow-page',
  'history-like-page',
  'history-narrow-page',
  'cannot-express',
  'allowed-when-activated',
  'steward',
  'mapped-role',
  'source-wider',
  'follows-page',
] as const;

export type AccessReason = (typeof REASON_ORDER)[number];

export type ActivationIncrease = Readonly<{ userId: TargetId; before: Level; after: Level }>;

export type AccessChangeNote = Readonly<{
  subject: AccessSubject;
  action: AccessChange['action'];
  reasons: readonly AccessReason[];
  activationIncreases?: readonly ActivationIncrease[];
}>;

export type ExistingAccessLevel = ExistingAccessPage & Readonly<{ before: Level; after: Level }>;

export type ExistingAccessIncrease = Readonly<{
  userId: TargetId;
  name: string;
  status: number;
  policyId: TargetId;
  headRevision: TargetId;
  path: string;
  before: Level;
  after: Level;
  pages: readonly ExistingAccessLevel[];
  claimExceptions: readonly ExistingAccessLevel[];
}>;

export type AccessDiagnostic = Readonly<{
  id: DiagnosticId;
  subject: 'permission' | 'history-access';
  scope: 'entity' | 'selection';
  sourceRef: AccessSubject | null;
}>;

export type AccessDetails =
  | Readonly<{ stage: 'discovery' }>
  | Readonly<{
      stage: 'final';
      steward: AccessRoleFact;
      diagnostics: readonly AccessDiagnostic[];
      decisions: readonly AccessDecision[];
      facts: AccessFacts;
      syntheticRoles: readonly SyntheticAccessRole[];
      pages: readonly AccessPageResult[];
      policies: readonly AccessPolicyRow[];
      proofSubjects: Readonly<{ roleIds: readonly TargetId[]; userIds: readonly TargetId[] }>;
      proofs: readonly AccessProof[];
      notes: readonly AccessChangeNote[];
      existingIncreases: readonly ExistingAccessIncrease[];
    }>;

// ---------------------------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------------------------

export type AccessLevelDifference = Readonly<{
  page: BundleRef<'page'>;
  subject: AccessSubject;
  principal: 'everyone' | 'role' | 'person';
  targetId: TargetId | null;
  ref: PlanRef | null;
  name: string | null;
  expected: readonly (Level | null)[];
  candidate: Level | null;
}>;

export type AccessReader = Readonly<{
  id: TargetId;
  kind: 'person' | 'role';
  name: string;
  level: Level;
  status: number | null;
  grants: readonly Readonly<{ kind: 'everyone' | 'role' | 'exact-user' | 'synthetic-role'; id: TargetId }>[];
}>;

export type ReportPage = Readonly<{ ref: PlanRef; path: string; title: string | null }>;

export type AccessSummary = Readonly<{
  steward: AccessRoleFact;
  groups: readonly Readonly<{
    policyBindingDigest: Digest;
    pages: readonly ReportPage[];
    readers: readonly AccessReader[];
    everyone: Level;
  }>[];
  decisions: readonly AccessDecision[];
  syntheticRoles: readonly (SyntheticAccessRole & Readonly<{ roleId: TargetId }>)[];
  existingIncreases: readonly ExistingAccessIncrease[];
}>;

export type ExistingRoleAccess = Readonly<{
  roleId: TargetId;
  name: string;
  members: readonly Readonly<{ userId: TargetId; name: string; status: number }>[];
  levels: readonly Readonly<{ level: PositiveLevel; pages: readonly ReportPage[] }>[];
}>;

export type AccessReport = Readonly<{
  summary: AccessSummary | null;
  changes: readonly (AccessChange & Readonly<{ reasons: readonly AccessReason[] }>)[];
  accessBefores: readonly AccessValue<ImportExpectedAccess>[];
  accessAfters: readonly AccessValue<AccessAfter>[];
  activationIncreases: readonly Readonly<{
    userId: TargetId;
    name: string;
    pages: readonly (ReportPage & Readonly<{ before: Level; after: Level }>)[];
  }>[];
  pending: readonly Readonly<{
    page: BundleRef<'page'>;
    subjects: readonly AccessSubject[];
    kinds: readonly AccessKind[];
    diagnosticIds: readonly DiagnosticId[];
  }>[];
  levelDifferences: readonly AccessLevelDifference[];
  existingRoleAccess: readonly ExistingRoleAccess[];
  unlistedPeopleWarning?: true;
  /** The invited users among those with no name to show, so that they are not worded as merely unnamed. */
  invitedUserIds?: readonly TargetId[];
}>;
