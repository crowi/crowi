/**
 * The types and strict schemas of the import target plan: the plan file, the
 * mapping file an operator writes, the report and the provider boundaries.
 * The rules that compute a plan live in the modules that import these.
 */
import {
  type BodyLocation,
  BodyLocationSchema,
  type BundleManifest,
  type BundleRef,
  type CheckpointSupport,
  canonicalJson,
  type DateString,
  type DiagnosticId,
  type Digest,
  DigestSchema,
  decodeBundleRef,
  type ExtractionDecision,
  type ImportBundleErrorCode,
  type ImportBundleErrorContext,
  type ImportExpectedAccess,
  ImportExpectedAccessSchema,
  type ImportPermissionBinding,
  type JsonValue,
  type LinkRecord,
  type RefKind,
  type ReportedCapabilities,
  STREAM_KINDS,
  type StreamKind,
  sha256Hex,
  type ValidationDecisionSummary,
  type ValidationDiagnosticSummary,
} from '@crowi/import-contract';
import type { AllocatedIdentity, AncestorFact, ImportPlanTargetReader, RegionOccupant } from 'src/repository/import-plan-target-repository';
import { z } from 'zod';
import type { ActorRoles, ImportRoleUse, PersonIdentity, PlannedMembership, PlannedPerson, PlannedRole, RoleIdentity, RoleRelation } from './people-roles';
import type { AccessReport } from './plan-access-types';

export type {
  ActorRoles,
  AllocatedIdentity,
  AncestorFact,
  ImportPlanTargetReader,
  ImportRoleUse,
  PersonIdentity,
  PlannedMembership,
  PlannedPerson,
  PlannedRole,
  RegionOccupant,
  RoleIdentity,
  RoleRelation,
};

const MIB = 1024 * 1024;

export const IMPORT_PLAN_LIMITS = Object.freeze({
  planBytes: 256 * MIB,
  planJsonNodes: 16_777_216,
  planWorkingBytes: 8 * 1024 * MIB,
  mappingBytes: 32 * MIB,
  jsonDepth: 64,
} as const);

export type PlanCode =
  | 'mapping-invalid'
  | 'mapping-bundle-mismatch'
  | 'mapping-ref-invalid'
  | 'mapped-person-unusable'
  | 'mapped-role-unusable'
  | 'author-missing'
  | 'helper-author-missing'
  | 'decision-missing'
  | 'empty-body-decision'
  | 'link-decision-missing'
  | 'source-address-visible'
  | 'decision-invalid'
  | 'current-not-last'
  | 'prefix-invalid'
  | 'prefix-occupied'
  | 'path-collision'
  | 'path-too-long'
  | 'identity-taken'
  | 'role-name-invalid'
  | 'role-limit'
  | 'target-origin-missing'
  | 'target-not-ready'
  | 'preparation-rejected'
  | 'target-changed'
  | 'plan-io-invalid'
  | 'import.bound.exceeded';

export type TargetId = string;
export type PlanRef =
  | BundleRef
  | 'helper/root'
  | 'helper/revision/root'
  | 'helper/run'
  | `helper/person/${string}`
  | `helper/role/${string}`
  | `helper/membership/${string}`;

// ---------------------------------------------------------------------------------------------
// Scalar schemas
// ---------------------------------------------------------------------------------------------

export const TargetIdSchema = z.string().regex(/^[0-9a-f]{24}$/);
export const digest = DigestSchema;
export const text = z.string();
export const count = z.number().int().nonnegative();
const integer = z.number().int();
export const targetIds = z.array(TargetIdSchema);

const dateString = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine((value) => !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value);

const HELPER_REF = /^helper\/(?:root|revision\/root|run|(?:person|role|membership)\/.+)$/;

const isBundleRefOf = (value: string, kinds: readonly RefKind[]): boolean => {
  try {
    return kinds.includes(decodeBundleRef(value).entityKind);
  } catch {
    return false;
  }
};

const REF_KINDS = STREAM_KINDS.filter((kind): kind is RefKind => kind !== 'diagnostic');

export const bundleRef = <K extends RefKind>(...kinds: K[]) => z.custom<BundleRef<K>>((value) => typeof value === 'string' && isBundleRefOf(value, kinds));

const anyBundleRef = bundleRef<RefKind>(...REF_KINDS);

export const PlanRefSchema = z.custom<PlanRef>((value) => typeof value === 'string' && (HELPER_REF.test(value) || isBundleRefOf(value, REF_KINDS)));

/** A plan reference to a page, revision, person, role or membership: the bundle kind, or its helper form. */
const planRefOf = <R extends PlanRef>(kind: RefKind, helper: RegExp) =>
  z.custom<R>((value) => typeof value === 'string' && (helper.test(value) || isBundleRefOf(value, [kind])));

const pagePlanRef = planRefOf<BundleRef<'page'> | 'helper/root'>('page', /^helper\/root$/);
const revisionPlanRef = planRefOf<BundleRef<'revision'> | 'helper/revision/root'>('revision', /^helper\/revision\/root$/);
const personPlanRef = planRefOf<BundleRef<'person'> | `helper/person/${string}`>('person', /^helper\/person\/.+$/);
const rolePlanRef = planRefOf<BundleRef<'role'> | `helper/role/${string}`>('role', /^helper\/role\/.+$/);
const membershipPlanRef = planRefOf<BundleRef<'roleMembership'> | `helper/membership/${string}`>('roleMembership', /^helper\/membership\/.+$/);

// ---------------------------------------------------------------------------------------------
// Role order
// ---------------------------------------------------------------------------------------------

/** The canonical decimal form of a finite IEEE 754 number (`-0` for negative zero). */
export type RoleOrder = string;

export function encodeRoleOrder(order: number): RoleOrder {
  if (!Number.isFinite(order)) throw new TypeError('role order must be a finite number');
  return Object.is(order, -0) ? '-0' : String(order);
}

export function decodeRoleOrder(value: RoleOrder): number {
  const order = Number(value);
  if (!Number.isFinite(order) || encodeRoleOrder(order) !== value) throw new TypeError('role order is not canonical');
  return order;
}

const roleOrder = z.string().refine((value) => {
  const order = Number(value);
  return Number.isFinite(order) && encodeRoleOrder(order) === value;
});

export type PlannedRoleIdentity = Readonly<Omit<RoleIdentity, 'order'> & { order: RoleOrder }>;

// ---------------------------------------------------------------------------------------------
// Target facts (read through the reader port)
// ---------------------------------------------------------------------------------------------

export type TargetPolicyHead = Readonly<{ policyId: TargetId; headRevision: string; epoch: number; digest: Digest }>;

export type TargetFacts = Readonly<{
  identity: Digest;
  buildVersion: string;
  activation: Readonly<{
    revisionStaging: true;
    pageMarkerProducers: true;
    modelAuthority: true;
    mode: 'model';
    cutoverVersion: number;
    evidenceDigest: Digest | null;
  }>;
  root: TargetPolicyHead;
  everyoneId: TargetId;
  gateEpoch: number;
  origins: readonly string[];
  originInputs: Readonly<{ operator: readonly string[]; configured: readonly string[]; backlinkOrigins: readonly string[]; loopbackInternal: boolean }>;
  upload: Readonly<{ maxBytes: number; allowedMime: readonly string[] }>;
  storage: Readonly<{ driverName: string }> | null;
  search: Readonly<{ driverName: string }> | null;
  ancestors: readonly AncestorFact[];
}>;

const policyHead = z.strictObject({ policyId: TargetIdSchema, headRevision: text, epoch: integer, digest }) satisfies z.ZodType<TargetPolicyHead>;

const ancestorFact = z.strictObject({
  id: TargetIdSchema,
  path: text,
  authorizationPath: text.nullable(),
  status: text.nullable(),
  redirectTo: text.nullable(),
  requestedPath: text.nullable(),
  transitionOwner: TargetIdSchema.nullable(),
  revision: TargetIdSchema.nullable(),
  currentRevision: TargetIdSchema.nullable(),
  accessGeneration: integer.nullable(),
  effectiveAccessPolicyId: TargetIdSchema.nullable(),
  ownedPolicy: policyHead.nullable(),
}) satisfies z.ZodType<AncestorFact>;

const driver = z.strictObject({ driverName: text }).nullable();

const targetFacts = z.strictObject({
  identity: digest,
  buildVersion: text,
  activation: z.strictObject({
    revisionStaging: z.literal(true),
    pageMarkerProducers: z.literal(true),
    modelAuthority: z.literal(true),
    mode: z.literal('model'),
    cutoverVersion: integer,
    evidenceDigest: digest.nullable(),
  }),
  root: policyHead,
  everyoneId: TargetIdSchema,
  gateEpoch: integer,
  origins: z.array(text),
  originInputs: z.strictObject({ operator: z.array(text), configured: z.array(text), backlinkOrigins: z.array(text), loopbackInternal: z.boolean() }),
  upload: z.strictObject({ maxBytes: count, allowedMime: z.array(text) }),
  storage: driver,
  search: driver,
  ancestors: z.array(ancestorFact),
}) satisfies z.ZodType<TargetFacts>;

// ---------------------------------------------------------------------------------------------
// People, roles, memberships
// ---------------------------------------------------------------------------------------------

export type PersonCreateStep = Readonly<Omit<Extract<PlannedPerson, { kind: 'person.create' }>, 'index' | 'runId'>>;
export type MappedPersonIdentity = Readonly<Omit<PersonIdentity, 'email'> & { emailDigest: Digest }>;

export type PersonPlanEntry = Readonly<{
  ref: PlanRef;
  claimCollisionUserIds: readonly TargetId[];
  originalUsernameDigest: Digest | null;
}> &
  (
    | Readonly<{ step: PersonCreateStep; syntheticEmail: string; reason: 'retained' | 'invalid' | 'collision' | 'missing' | 'fallback' }>
    | Readonly<{ step: Readonly<{ kind: 'person.map'; expected: MappedPersonIdentity }>; syntheticEmail: null; reason: 'mapped' }>
  );

export type RoleCreateStep = Readonly<Omit<Extract<PlannedRole, { kind: 'role.create' }>, 'index' | 'runId' | 'order'> & { order: RoleOrder }>;

export type RolePlanEntry = Readonly<{
  ref: PlanRef;
  step: RoleCreateStep | Readonly<{ kind: 'role.map'; expected: PlannedRoleIdentity }>;
  reason: 'mapped' | 'retained' | 'collision';
  originalNameDigest: Digest;
}>;

export type MembershipStep = Readonly<Omit<PlannedMembership, 'index' | 'runId' | 'role'> & { role: PlannedRoleIdentity }>;

export type MembershipPlanEntry = Readonly<{
  ref: PlanRef;
  refs: readonly BundleRef<'roleMembership'>[];
  personRefs: readonly PlanRef[];
  roleRefs: readonly PlanRef[];
  step: MembershipStep;
  existingPolicyPaths: readonly string[];
}>;

const personCreateStep = z.strictObject({
  kind: z.literal('person.create'),
  userId: TargetIdSchema,
  sourceRefDigest: digest,
  username: text,
  name: text,
  auditOperationId: text,
}) satisfies z.ZodType<PersonCreateStep>;

const mappedPerson = z.strictObject({
  userId: TargetIdSchema,
  username: text,
  name: text,
  emailDigest: digest,
  status: integer,
  admin: z.boolean(),
}) satisfies z.ZodType<MappedPersonIdentity>;

const personBase = { ref: personPlanRef, claimCollisionUserIds: targetIds, originalUsernameDigest: digest.nullable() };

const personEntry = z.union([
  z.strictObject({
    ...personBase,
    step: personCreateStep,
    syntheticEmail: text,
    reason: z.enum(['retained', 'invalid', 'collision', 'missing', 'fallback']),
  }),
  z.strictObject({
    ...personBase,
    step: z.strictObject({ kind: z.literal('person.map'), expected: mappedPerson }),
    syntheticEmail: z.null(),
    reason: z.literal('mapped'),
  }),
]) satisfies z.ZodType<PersonPlanEntry>;

const roleValues = {
  displayName: text,
  normalizedName: text,
  description: text,
  color: text.nullable(),
  order: roleOrder,
};

const roleIdentity = z.strictObject({
  roleId: TargetIdSchema,
  stateRevision: text.nullable(),
  ...roleValues,
  membership: z.literal('explicit'),
  protected: z.boolean(),
}) satisfies z.ZodType<PlannedRoleIdentity>;

const roleEntry = z.strictObject({
  ref: rolePlanRef,
  step: z.union([
    z.strictObject({
      kind: z.literal('role.create'),
      roleId: TargetIdSchema,
      stateRevision: text,
      ...roleValues,
      operationId: text,
      idempotencyKey: text,
    }),
    z.strictObject({ kind: z.literal('role.map'), expected: roleIdentity }),
  ]),
  reason: z.enum(['mapped', 'retained', 'collision']),
  originalNameDigest: digest,
}) satisfies z.ZodType<RolePlanEntry>;

const actorRoles = z.strictObject({ generation: count, roleIds: targetIds, createdAt: dateString.nullable() }) satisfies z.ZodType<ActorRoles>;
const relation = z.strictObject({ present: z.boolean(), actorGeneration: count, createdAt: dateString }).nullable() satisfies z.ZodType<RoleRelation>;
const roleUse = z.strictObject({
  policyId: TargetIdSchema,
  headRevision: text,
  anchorPageId: TargetIdSchema.nullable(),
  level: z.enum(['read', 'comment', 'edit', 'manage']),
}) satisfies z.ZodType<ImportRoleUse>;

const membershipEntry = z.strictObject({
  ref: membershipPlanRef,
  refs: z.array(bundleRef('roleMembership')),
  personRefs: z.array(personPlanRef),
  roleRefs: z.array(rolePlanRef),
  step: z.strictObject({
    kind: z.literal('membership.add'),
    userId: TargetIdSchema,
    roleId: TargetIdSchema,
    role: roleIdentity,
    mappedRole: z.boolean(),
    before: actorRoles,
    after: actorRoles,
    relationBefore: relation,
    disposition: z.enum(['add', 'already-member']),
    operationId: text,
    idempotencyKey: text,
    existingPolicyUses: z.array(roleUse),
  }),
  existingPolicyPaths: z.array(text),
}) satisfies z.ZodType<MembershipPlanEntry>;

// ---------------------------------------------------------------------------------------------
// Pages, revisions, attachments, links
// ---------------------------------------------------------------------------------------------

export type PagePlan = Readonly<{
  ref: PlanRef;
  pageId: TargetId;
  parent: PlanRef | null;
  path: string;
  originalCandidate: Readonly<{ segments: readonly string[] }> | Readonly<{ digest: Digest }>;
  reason: 'retained' | 'normalized' | 'root' | 'helper' | 'invalid' | 'collision';
  pageKind: 'ordinary' | 'portal';
  creatorId: TargetId;
  createdAt: DateString;
  updatedAt: DateString;
  lastUpdateUserId: TargetId;
  currentRevisionId: TargetId;
  creationId: TargetId;
  creationKey: string;
  internalPath: string;
  parentProjectionChanged: boolean;
}>;

export type SelectedRevisionPlan = Readonly<{
  ref: PlanRef;
  pageRef: PlanRef;
  revisionId: TargetId;
  sourceOrdinal: number | null;
  sequence: number;
  parentRevisionId: TargetId | null;
  stageId: TargetId;
  revisionKey: string;
  historyOperationId: string;
  historyEntryId: TargetId;
  authorId: TargetId;
  createdAt: DateString;
  dateKnown: boolean;
  sourceBodyDigest: Digest;
  sourceBodyBytes: number;
  bodyConversion: 'none' | 'empty' | 'whitespace' | 'helper';
  selected: true;
}>;

export type ExcludedRevisionPlan = Readonly<{ ref: BundleRef<'revision'>; pageRef: PlanRef; sourceOrdinal: number; selected: false }>;

export type RevisionPlan = SelectedRevisionPlan | ExcludedRevisionPlan;

export type AttachmentPlan = Readonly<{
  ref: BundleRef<'attachment'>;
  pageRef: PlanRef;
  pageId: TargetId;
  attachmentId: TargetId;
  authorId: TargetId;
  originalNameDigest: Digest;
  fileName: string;
  blobKey: string;
  recordKey: string;
  size: number;
  sha256: Digest;
  createdAt: DateString;
  derivativeKeys: readonly string[];
  effectiveMime: string;
  originalName: string;
}>;

const pagePlan = z.strictObject({
  ref: pagePlanRef,
  pageId: TargetIdSchema,
  parent: pagePlanRef.nullable(),
  path: text,
  originalCandidate: z.union([z.strictObject({ segments: z.array(text) }), z.strictObject({ digest })]),
  reason: z.enum(['retained', 'normalized', 'root', 'helper', 'invalid', 'collision']),
  pageKind: z.enum(['ordinary', 'portal']),
  creatorId: TargetIdSchema,
  createdAt: dateString,
  updatedAt: dateString,
  lastUpdateUserId: TargetIdSchema,
  currentRevisionId: TargetIdSchema,
  creationId: TargetIdSchema,
  creationKey: text,
  internalPath: text,
  parentProjectionChanged: z.boolean(),
}) satisfies z.ZodType<PagePlan>;

const revisionPlan = z.union([
  z.strictObject({
    ref: revisionPlanRef,
    pageRef: pagePlanRef,
    revisionId: TargetIdSchema,
    sourceOrdinal: count.nullable(),
    sequence: count,
    parentRevisionId: TargetIdSchema.nullable(),
    stageId: TargetIdSchema,
    revisionKey: text,
    historyOperationId: text,
    historyEntryId: TargetIdSchema,
    authorId: TargetIdSchema,
    createdAt: dateString,
    dateKnown: z.boolean(),
    sourceBodyDigest: digest,
    sourceBodyBytes: count,
    bodyConversion: z.enum(['none', 'empty', 'whitespace', 'helper']),
    selected: z.literal(true),
  }),
  z.strictObject({ ref: bundleRef('revision'), pageRef: pagePlanRef, sourceOrdinal: count, selected: z.literal(false) }),
]) satisfies z.ZodType<RevisionPlan>;

const attachmentPlan = z.strictObject({
  ref: bundleRef('attachment'),
  pageRef: pagePlanRef,
  pageId: TargetIdSchema,
  attachmentId: TargetIdSchema,
  authorId: TargetIdSchema,
  originalNameDigest: digest,
  fileName: text,
  blobKey: text,
  recordKey: text,
  size: count,
  sha256: digest,
  createdAt: dateString,
  derivativeKeys: z.array(text),
  effectiveMime: text,
  originalName: text,
}) satisfies z.ZodType<AttachmentPlan>;

export type LinkPlan = Readonly<{
  ref: BundleRef<'link'>;
  revision: BundleRef<'revision'>;
  location: BodyLocation;
  classification: 'source' | 'external' | 'unresolved';
  targetRef: BundleRef | null;
  disposition: 'rewrite' | 'retain-external' | 'inert' | 'drop-fragment' | 'excluded-revision';
  diagnosticId: DiagnosticId | null;
  destinationDigest: Digest;
}>;

export const LinkPlanSchema = z.strictObject({
  ref: bundleRef('link'),
  revision: bundleRef('revision'),
  location: BodyLocationSchema,
  classification: z.enum(['source', 'external', 'unresolved']),
  targetRef: anyBundleRef.nullable(),
  disposition: z.enum(['rewrite', 'retain-external', 'inert', 'drop-fragment', 'excluded-revision']),
  diagnosticId: text.min(1).nullable(),
  destinationDigest: digest,
}) satisfies z.ZodType<LinkPlan>;

export function digestLinkDestination(record: Pick<LinkRecord, 'classification' | 'destination'>): Digest {
  return sha256Hex(canonicalJson([record.classification, record.destination], IMPORT_PLAN_LIMITS.planBytes, IMPORT_PLAN_LIMITS.planJsonNodes));
}

// ---------------------------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------------------------

export type PlanDecisionSubject =
  | 'diagnostic'
  | 'extraction'
  | 'empty-body'
  | 'link'
  | 'author'
  | 'helper-author'
  | 'source-address'
  | 'original-body'
  | 'attachment';

export type PlanDecision = Readonly<{
  id: string;
  subject: PlanDecisionSubject;
  ref: PlanRef | null;
  action: string;
  scopeDigest: Digest;
  person?: BundleRef<'person'>;
  historyPage?: BundleRef<'page'>;
}>;

const DECISION_ACTIONS: Record<PlanDecisionSubject, readonly string[]> = {
  diagnostic: ['accept-missing-parent', 'accept-preserve-path', 'accept-static', 'accept-loss', 'exclude-revision'],
  extraction: ['exclude-from-selection', 'accept-conversion-loss', 'accept-ordering-conversion'] satisfies readonly ExtractionDecision['action'][],
  'empty-body': ['accept-empty-body'],
  link: ['inert-link', 'drop-fragment'],
  author: ['missing-person', 'map-person'],
  'helper-author': ['missing-person', 'map-person'],
  'source-address': ['keep', 'stop'],
  'original-body': ['keep-original'],
  attachment: ['leave-out'],
};

const planDecision = z
  .strictObject({
    id: text.min(1),
    subject: z.enum(['diagnostic', 'extraction', 'empty-body', 'link', 'author', 'helper-author', 'source-address', 'original-body', 'attachment']),
    ref: PlanRefSchema.nullable(),
    action: text,
    scopeDigest: digest,
    person: bundleRef('person').optional(),
    historyPage: bundleRef('page').optional(),
  })
  .superRefine((decision, ctx) => {
    const wrong = (field: string) => ctx.addIssue({ code: 'custom', path: [field] });
    if (!DECISION_ACTIONS[decision.subject].includes(decision.action)) wrong('action');
    if ((decision.person !== undefined) !== (decision.action === 'map-person')) wrong('person');
    if ((decision.historyPage !== undefined) !== (decision.action === 'exclude-revision')) wrong('historyPage');
    const revisionOnly = decision.action === 'exclude-revision' || decision.subject === 'original-body';
    if (revisionOnly && !(decision.ref?.startsWith('revision/') ?? false)) wrong('ref');
    if (decision.subject === 'attachment' && !(decision.ref?.startsWith('attachment/') ?? false)) wrong('ref');
  }) satisfies z.ZodType<PlanDecision>;

export function computePlanDecisionScopeDigest(
  bundleDigest: Digest,
  subject: PlanDecisionSubject,
  ref: PlanRef | null,
  action: string,
  evidence: JsonValue,
): Digest {
  return sha256Hex(canonicalJson([bundleDigest, subject, ref, action, evidence], IMPORT_PLAN_LIMITS.planBytes, IMPORT_PLAN_LIMITS.planJsonNodes));
}

// ---------------------------------------------------------------------------------------------
// Provider contributions
// ---------------------------------------------------------------------------------------------

export type PolicyAllocation = Readonly<{
  pageRef: PlanRef;
  policyId: TargetId;
  headRevision: TargetId;
  manifestId: TargetId;
  operationId: TargetId;
  idempotencyKey: string;
}>;

export type ImportPermissionLevel = ImportPermissionBinding['level'];

export type AccessPrincipal = Readonly<{
  principal: 'person' | 'role';
  targetId: TargetId;
  ref: PlanRef | null;
  name: string;
  level: ImportPermissionLevel;
}>;

export type AccessAfter = Readonly<
  Omit<ImportExpectedAccess, 'everyone' | 'anonymous' | 'linkClaimant' | 'principals'> & {
    everyone: ImportPermissionLevel;
    anonymous: ImportPermissionLevel;
    linkClaimant: ImportPermissionLevel;
    principals: readonly AccessPrincipal[];
  }
>;

/** One distinct `before` or `after` of a plan: the rows name it by the digest of its canonical bytes. */
export type AccessValue<T> = Readonly<{ digest: Digest; value: T }>;

export type AccessChange = Readonly<{
  subject: BundleRef<'page' | 'revision' | 'attachment'>;
  page: BundleRef<'page'>;
  action:
    | 'replace-page-access'
    | 'narrow-page-access'
    | 'expose-history'
    | 'replace-attachment-access'
    | 'narrow-history-access'
    | 'narrow-attachment-access'
    | 'accept-recorded-access'
    | 'change-page-access';
  diagnosticIds: readonly DiagnosticId[];
  before: Digest | null;
  after: Digest;
  targetPolicyId: TargetId;
}>;

export type HistorySelection = Readonly<{
  page: BundleRef<'page'>;
  choice: 'all' | 'current-only';
  approval: 'none' | 'exclude-history' | 'narrow-page' | 'expose-history';
  diagnosticIds: readonly DiagnosticId[];
}>;

export type AccessContribution = Readonly<{
  selectedRevisionRefs: readonly PlanRef[];
  syntheticRoles: readonly Readonly<{ ref: PlanRef; name: string }>[];
  syntheticMemberships: readonly Readonly<{ person: PlanRef; role: PlanRef }>[];
  resolvedDecisionIds: readonly DiagnosticId[];
  historySelections: readonly HistorySelection[];
  accessChanges: readonly AccessChange[];
  accessBefores: readonly AccessValue<ImportExpectedAccess>[];
  accessAfters: readonly AccessValue<AccessAfter>[];
  explicitPolicies: readonly (PolicyAllocation & Readonly<{ bindingCount: number }>)[];
  details: JsonValue;
}>;

export const permissionLevel = z.enum(['none', 'read', 'comment', 'edit', 'manage']);
export const diagnosticIds = z.array(text.min(1));

const policyAllocationShape = {
  pageRef: pagePlanRef,
  policyId: TargetIdSchema,
  headRevision: TargetIdSchema,
  manifestId: TargetIdSchema,
  operationId: TargetIdSchema,
  idempotencyKey: text,
};

const accessChange = z.strictObject({
  subject: bundleRef('page', 'revision', 'attachment'),
  page: bundleRef('page'),
  action: z.enum([
    'replace-page-access',
    'narrow-page-access',
    'expose-history',
    'replace-attachment-access',
    'narrow-history-access',
    'narrow-attachment-access',
    'accept-recorded-access',
    'change-page-access',
  ]),
  diagnosticIds,
  before: digest.nullable(),
  after: digest,
  targetPolicyId: TargetIdSchema,
}) satisfies z.ZodType<AccessChange>;

const accessAfter = z.strictObject({
  everyone: permissionLevel,
  anonymous: permissionLevel,
  linkClaimant: permissionLevel,
  principals: z.array(
    z.strictObject({
      principal: z.enum(['person', 'role']),
      targetId: TargetIdSchema,
      ref: PlanRefSchema.nullable(),
      name: text,
      level: permissionLevel,
    }),
  ),
}) satisfies z.ZodType<AccessAfter>;

const jsonValue = z.custom<JsonValue>((value) => value !== undefined);

export const AccessContributionSchema = z.strictObject({
  selectedRevisionRefs: z.array(revisionPlanRef),
  syntheticRoles: z.array(z.strictObject({ ref: rolePlanRef, name: text })),
  syntheticMemberships: z.array(z.strictObject({ person: personPlanRef, role: rolePlanRef })),
  resolvedDecisionIds: diagnosticIds,
  historySelections: z.array(
    z.strictObject({
      page: bundleRef('page'),
      choice: z.enum(['all', 'current-only']),
      approval: z.enum(['none', 'exclude-history', 'narrow-page', 'expose-history']),
      diagnosticIds,
    }),
  ),
  accessChanges: z.array(accessChange),
  accessBefores: z.array(z.strictObject({ digest, value: ImportExpectedAccessSchema })),
  accessAfters: z.array(z.strictObject({ digest, value: accessAfter })),
  explicitPolicies: z.array(z.strictObject({ ...policyAllocationShape, bindingCount: count })),
  details: jsonValue,
}) satisfies z.ZodType<AccessContribution>;

export type AttachmentContribution = Readonly<{
  ref: BundleRef<'attachment'>;
  effectiveMime: string;
  size: number;
  sha256: Digest;
  fileName: string;
  originalName: string;
}>;

export type AttachmentRefusalReason = 'disallowed-mime' | 'too-large';

export type RefusedAttachment = Readonly<{
  ref: BundleRef<'attachment'>;
  pageRef: PlanRef;
  fileName: string;
  reasons: readonly AttachmentRefusalReason[];
  size: number;
  maxBytes: number;
  scopeDigest: Digest;
}>;

export type AttachmentPreparation = Readonly<{ attachments: readonly AttachmentContribution[]; refused: readonly RefusedAttachment[] }>;

export type BodyContribution = Readonly<{
  ref: PlanRef;
  bodySha256: Digest;
  bodyBytes: number;
  metadataWithinBudget: true;
  metaSha256: Digest;
  includeLoopback: boolean;
  backlinkOriginsSha256: Digest;
  /** The heading anchors the links of this revision were given, in the order of its link plans. */
  fragments: readonly Readonly<{ link: BundleRef<'link'>; anchorId: string; targetRevision: BundleRef<'revision'> }>[];
  /** Links whose source address stays visible in the text. */
  sourceAddressesKept: number;
}>;

const attachmentContribution = z.strictObject({
  ref: bundleRef('attachment'),
  effectiveMime: text,
  size: count,
  sha256: digest,
  fileName: text,
  originalName: text,
}) satisfies z.ZodType<AttachmentContribution>;

export const BodyContributionSchema = z.strictObject({
  ref: revisionPlanRef,
  bodySha256: digest,
  bodyBytes: count,
  metadataWithinBudget: z.literal(true),
  metaSha256: digest,
  includeLoopback: z.boolean(),
  backlinkOriginsSha256: digest,
  fragments: z.array(z.strictObject({ link: bundleRef('link'), anchorId: text.min(1), targetRevision: bundleRef('revision') })),
  sourceAddressesKept: count,
}) satisfies z.ZodType<BodyContribution>;

export type PlannedAccessSection = Readonly<{ kind: 'pending' }> | Readonly<{ kind: 'complete'; value: AccessContribution }>;

export type PlannedPreparationSection =
  | Readonly<{ kind: 'pending' }>
  | Readonly<{ kind: 'complete'; attachments: readonly AttachmentContribution[]; revisions: readonly BodyContribution[] }>;

// ---------------------------------------------------------------------------------------------
// Counts, steps, the plan
// ---------------------------------------------------------------------------------------------

export type PlanCounts = Readonly<{
  source: Readonly<Record<StreamKind, number>>;
  peopleCreate: number;
  peopleMap: number;
  rolesCreate: number;
  rolesMap: number;
  membershipAdd: number;
  membershipAlready: number;
  pageOrdinary: number;
  pagePortal: number;
  helperPages: number;
  revisionsSelected: number;
  revisionsExcluded: number;
  attachments: number;
  explicitPolicies: number;
  steps: number;
  sourceBodyBytes: number;
  selectedSourceBodyBytes: number;
  preparedBodyBytes: number;
  uniqueBundleBlobBytes: number;
  targetOriginalBlobBytes: number;
}>;

const planCounts = z.strictObject({
  source: z.strictObject(Object.fromEntries(STREAM_KINDS.map((kind) => [kind, count])) as Record<StreamKind, typeof count>),
  peopleCreate: count,
  peopleMap: count,
  rolesCreate: count,
  rolesMap: count,
  membershipAdd: count,
  membershipAlready: count,
  pageOrdinary: count,
  pagePortal: count,
  helperPages: count,
  revisionsSelected: count,
  revisionsExcluded: count,
  attachments: count,
  explicitPolicies: count,
  steps: count,
  sourceBodyBytes: count,
  selectedSourceBodyBytes: count,
  preparedBodyBytes: count,
  uniqueBundleBlobBytes: count,
  targetOriginalBlobBytes: count,
}) satisfies z.ZodType<PlanCounts>;

export const STEP_KINDS = [
  'person.create',
  'person.map',
  'role.create',
  'role.map',
  'membership.add',
  'attachment.store',
  'page.create',
  'revision.append',
  'page.verify',
  'run.verify',
] as const;

export type StepKind = (typeof STEP_KINDS)[number];

export type ImportPlanStep = Readonly<{ index: number; kind: StepKind; ref: PlanRef; targetId: TargetId }>;

const planStep = z.strictObject({
  index: count,
  kind: z.enum(STEP_KINDS),
  ref: PlanRefSchema,
  targetId: TargetIdSchema,
}) satisfies z.ZodType<ImportPlanStep>;

export type ImportPlan = Readonly<{
  version: '1.0';
  bundleDigest: Digest;
  mappingDigest: Digest;
  sourceIdentityDigest: Digest;
  bundleVersion: '1.0';
  contractVersion: '1.0';
  adapter: Readonly<{ name: string; version: string }>;
  target: TargetFacts;
  migrationIdentity: Digest;
  runId: TargetId;
  executionAt: DateString;
  prefix: string;
  rolePrefix: string;
  sourceAddressText: 'stop' | 'keep';
  people: readonly PersonPlanEntry[];
  roles: readonly RolePlanEntry[];
  memberships: readonly MembershipPlanEntry[];
  pages: readonly PagePlan[];
  revisions: readonly RevisionPlan[];
  attachments: readonly AttachmentPlan[];
  decisions: readonly PlanDecision[];
  links: readonly LinkPlan[];
  permissions: Extract<PlannedAccessSection, { kind: 'complete' }>;
  preparation: Extract<PlannedPreparationSection, { kind: 'complete' }>;
  counts: PlanCounts;
  steps: readonly ImportPlanStep[];
}>;

/** The complete branch only: a plan file never holds a pending section, a candidate or an unused slot. */
export const ImportPlanSchema = z.strictObject({
  version: z.literal('1.0'),
  bundleDigest: digest,
  mappingDigest: digest,
  sourceIdentityDigest: digest,
  bundleVersion: z.literal('1.0'),
  contractVersion: z.literal('1.0'),
  adapter: z.strictObject({ name: text.min(1), version: text.min(1) }),
  target: targetFacts,
  migrationIdentity: digest,
  runId: TargetIdSchema,
  executionAt: dateString,
  prefix: text,
  rolePrefix: text,
  sourceAddressText: z.enum(['stop', 'keep']),
  people: z.array(personEntry),
  roles: z.array(roleEntry),
  memberships: z.array(membershipEntry),
  pages: z.array(pagePlan),
  revisions: z.array(revisionPlan),
  attachments: z.array(attachmentPlan),
  decisions: z.array(planDecision),
  links: z.array(LinkPlanSchema),
  permissions: z.strictObject({ kind: z.literal('complete'), value: AccessContributionSchema }),
  preparation: z.strictObject({ kind: z.literal('complete'), attachments: z.array(attachmentContribution), revisions: z.array(BodyContributionSchema) }),
  counts: planCounts,
  steps: z.array(planStep),
}) satisfies z.ZodType<ImportPlan>;

/** A page of a plan still being built: the values C6 settles may be absent, and it keeps its allocated policy slots. */
export type DraftPage = Readonly<
  Omit<PagePlan, 'creatorId' | 'createdAt' | 'updatedAt' | 'lastUpdateUserId' | 'currentRevisionId'> & {
    creatorId: TargetId | null;
    createdAt: DateString | null;
    updatedAt: DateString | null;
    lastUpdateUserId: TargetId | null;
    currentRevisionId: TargetId | null;
    policySlots: readonly PolicyAllocation[];
  }
>;

/** A revision whose selection is not settled yet (`selected: null`), or a settled one. An undecided author is null. */
export type DraftRevision = RevisionPlan | Readonly<Omit<SelectedRevisionPlan, 'selected' | 'authorId'> & { selected: null; authorId: TargetId | null }>;

export type DraftAttachment = Readonly<
  Omit<AttachmentPlan, 'size' | 'sha256' | 'fileName' | 'originalName' | 'effectiveMime'> & {
    size: number | null;
    sha256: Digest | null;
    fileName: string | null;
    originalName: string | null;
    effectiveMime: string | null;
  }
>;

export type ImportTargetDraft = Readonly<
  Omit<ImportPlan, 'steps' | 'permissions' | 'preparation' | 'revisions' | 'pages' | 'attachments' | 'counts'> & {
    permissions: PlannedAccessSection;
    preparation: PlannedPreparationSection;
    pages: readonly DraftPage[];
    revisions: readonly DraftRevision[];
    attachments: readonly DraftAttachment[];
    counts: PlanCounts | null;
  }
>;

// ---------------------------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------------------------

export type AcceptKinds = Readonly<{
  unresolvedLinks?: 'text';
  lostFragments?: 'drop';
  emptyBodies?: 'note';
  missingParents?: 'root' | 'preserve-path';
  missingAuthors?: MissingAuthor;
  conversionLosses?: 'accept';
  omittedData?: 'accept';
  sourceAddresses?: 'keep';
}>;

export type IssueSubject = Readonly<{
  kind: 'page' | 'person' | 'role' | 'unresolved';
  ref: PlanRef | null;
  path: string | null;
  title: string | null;
  name: string | null;
}>;

export type PlanIssue = Readonly<{
  code: PlanCode;
  refs: readonly PlanRef[];
  diagnosticId?: DiagnosticId;
  targetIds: readonly TargetId[];
  field?: string;
  reason?: string;
  observed?: number;
  limit?: number;
  decisionKind?: keyof AcceptKinds | 'refusedFiles';
  /** The revision could still be imported with its original text. */
  originalBodyAvailable?: boolean;
  subjects: readonly IssueSubject[];
}>;

export type NameReport = Readonly<{ ref: PlanRef; from: string | null; to: string; reason: string; targetId: TargetId }>;

export type MembershipUseReport = Readonly<{
  userId: TargetId;
  username: string;
  roleId: TargetId;
  roleName: string;
  suspended: boolean;
  uses: readonly (ImportRoleUse & Readonly<{ path: string }>)[];
}>;

export type PlanLoss = Readonly<{
  kind: keyof AcceptKinds | 'historyExcluded' | 'futureDate' | 'extraction' | 'originalBody';
  ref: PlanRef | null;
  diagnosticId: DiagnosticId | null;
  subjects: readonly IssueSubject[];
  action: string;
  count: number;
}>;

/** A link whose decision is missing, or that lost something. Not stored in the plan. */
export type LinkItem = Readonly<{
  ref: BundleRef<'link'>;
  revision: BundleRef<'revision'>;
  subject: IssueSubject;
  location: BodyLocation;
  text: string | null;
}>;

/** A file the upload rules refuse, and whether the mapping file agreed to leave it out. */
export type RefusedAttachmentReport = Readonly<Omit<RefusedAttachment, 'scopeDigest'> & { page: IssueSubject; accepted: boolean }>;

export type ImportPlanReport = Readonly<{
  state: 'ready' | 'decisions-missing' | 'target-unusable' | 'permissions-pending' | 'preparation-pending';
  issues: readonly PlanIssue[];
  complete: boolean;
  counts: { readonly [K in keyof PlanCounts]: PlanCounts[K] | null } | null;
  prefix: string | null;
  origins: readonly string[];
  names: readonly NameReport[];
  existingRoleUses: readonly MembershipUseReport[];
  accessChanges: readonly AccessChange[];
  /** The values the rows name by digest; empty without rows. */
  accessBefores: readonly AccessValue<ImportExpectedAccess>[];
  accessAfters: readonly AccessValue<AccessAfter>[];
  /** What the access check found, for the report only. */
  access?: AccessReport;
  decisions: readonly PlanDecision[];
  losses: readonly PlanLoss[];
  emailMatches: readonly Readonly<{ person: PlanRef; userIds: readonly TargetId[] }>[];
  planDigest: Digest | null;
  linkItems: readonly LinkItem[];
  /** Path and title of the pages that `names` and `accessChanges` name by reference. */
  pages: readonly IssueSubject[];
  /** Every refused attachment in byte order of its reference; absent when none was refused. */
  refusedAttachments?: readonly RefusedAttachmentReport[];
}>;

/** A validation report reduced to identifiers, closed values and digests. */
export type ProtectedValidationReport = Readonly<{
  status: 'valid' | 'invalid';
  phase: 'manifest' | 'physical' | 'whole';
  issues: readonly Readonly<{
    code: ImportBundleErrorCode;
    context: Readonly<Pick<ImportBundleErrorContext, 'stream' | 'line' | 'field' | 'limit' | 'ref' | 'diagnosticId'>>;
  }>[];
  issueCount: number;
  issuesTruncated: boolean;
  diagnosticCountsComplete: boolean;
  diagnosticCountsByCode: readonly Readonly<{ code: string; count: number }>[];
  warnings: readonly ValidationDiagnosticSummary[];
  warningCount: number;
  warningsTruncated: boolean;
  losses: readonly ValidationDiagnosticSummary[];
  lossCount: number;
  lossesTruncated: boolean;
  requiredDecisions: readonly ValidationDiagnosticSummary[];
  requiredDecisionCount: number;
  acceptedExtractionDecisions: readonly ValidationDecisionSummary[];
  acceptedExtractionDecisionCount: number;
  acceptedExtractionDecisionsTruncated: boolean;
  bundleDigest: Digest | null;
  capabilities: (ReportedCapabilities & Readonly<{ checkpoint: CheckpointSupport }>) | null;
  counts: Readonly<Record<StreamKind, number>> | null;
  blobCount: number | null;
}>;

// ---------------------------------------------------------------------------------------------
// Mapping file
// ---------------------------------------------------------------------------------------------

export type MissingAuthor = BundleRef<'person'> | 'missing-person';
/** The exception actions that are words rather than a person. */
export const EXCEPTION_WORDS = ['text', 'drop', 'note', 'root', 'accept', 'keep', 'stop', 'original'] as const;
export type ExceptionAction = (typeof EXCEPTION_WORDS)[number] | MissingAuthor;

export type MappingException = Readonly<({ ref: PlanRef; diagnostic?: never } | { diagnostic: DiagnosticId; ref?: never }) & { action: ExceptionAction }>;

export type ImportMappingFile = Readonly<{
  version: '1.0';
  bundleDigest: Digest;
  prefix: string;
  rolePrefix: string;
  targetOrigins: readonly string[];
  rootPage: BundleRef<'page'> | null;
  twins?: readonly Readonly<{ ordinary: BundleRef<'page'>; portal: BundleRef<'page'> }>[];
  people?: readonly Readonly<{ person: BundleRef<'person'>; userId: TargetId }>[];
  roles?: readonly Readonly<{ role: BundleRef<'role'>; roleId: TargetId }>[];
  helperAuthor?: MissingAuthor;
  /** `refusedFiles` leaves out every file the upload rules refuse; it is not an approval of a kind of item. */
  accept?: AcceptKinds & Readonly<{ refusedFiles?: 'leave-out' }>;
  except?: readonly MappingException[];
  access?: JsonValue;
  /** What each field decides and the values it takes, for the person who fills the file; the planner ignores it. */
  _help?: Readonly<Record<string, readonly string[]>>;
}>;

const missingAuthor = z.union([z.literal('missing-person'), bundleRef('person')]);
const exceptionAction = z.union([z.enum(EXCEPTION_WORDS), missingAuthor]);

const mappingException = z.union([
  z.strictObject({ ref: PlanRefSchema, action: exceptionAction }),
  z.strictObject({ diagnostic: text.min(1), action: exceptionAction }),
]);

export const ImportMappingFileSchema = z
  .strictObject({
    version: z.literal('1.0'),
    bundleDigest: digest,
    prefix: text,
    rolePrefix: text,
    targetOrigins: z.array(text).default([]),
    rootPage: bundleRef('page').nullable(),
    twins: z.array(z.strictObject({ ordinary: bundleRef('page'), portal: bundleRef('page') })).default([]),
    people: z.array(z.strictObject({ person: bundleRef('person'), userId: TargetIdSchema })).default([]),
    roles: z.array(z.strictObject({ role: bundleRef('role'), roleId: TargetIdSchema })).default([]),
    helperAuthor: missingAuthor.optional(),
    accept: z
      .strictObject({
        unresolvedLinks: z.literal('text').optional(),
        lostFragments: z.literal('drop').optional(),
        emptyBodies: z.literal('note').optional(),
        missingParents: z.enum(['root', 'preserve-path']).optional(),
        missingAuthors: missingAuthor.optional(),
        conversionLosses: z.literal('accept').optional(),
        omittedData: z.literal('accept').optional(),
        sourceAddresses: z.literal('keep').optional(),
        refusedFiles: z.literal('leave-out').optional(),
      })
      .optional(),
    except: z.array(mappingException).default([]),
    access: jsonValue.optional(),
    _help: z.record(z.string(), z.array(z.string())).optional(),
  })
  .superRefine((mapping, ctx) => {
    const unique = (path: string, values: readonly string[]) => {
      if (new Set(values).size !== values.length) ctx.addIssue({ code: 'custom', path: [path] });
    };
    unique(
      'twins',
      mapping.twins.flatMap((twin) => [twin.ordinary, twin.portal]),
    );
    unique(
      'people',
      mapping.people.map((entry) => entry.person),
    );
    unique(
      'roles',
      mapping.roles.map((entry) => entry.role),
    );
    unique(
      'except',
      mapping.except.map((entry) => JSON.stringify(['ref' in entry ? entry.ref : null, 'diagnostic' in entry ? entry.diagnostic : null, entry.action])),
    );
    // One bundle cannot both keep the source hierarchy and put some missing parents at the root.
    if (mapping.accept?.missingParents === 'preserve-path' && mapping.except.some((entry) => entry.action === 'root')) {
      ctx.addIssue({ code: 'custom', path: ['except'] });
    }
  }) satisfies z.ZodType<ImportMappingFile, unknown>;

// ---------------------------------------------------------------------------------------------
// Planner inputs and provider boundary
// ---------------------------------------------------------------------------------------------

export type ImportPlanInput = Readonly<{ bundleDir: string; mappingFile: string; target: ImportPlanTargetReader; signal?: AbortSignal }>;

export type PlanResult =
  | Readonly<{ kind: 'bundle-invalid'; validation: ProtectedValidationReport }>
  | Readonly<{ kind: 'decisions-missing' | 'target-unusable'; report: ImportPlanReport }>
  | Readonly<{ kind: 'permissions-pending' | 'preparation-pending'; targetPlan: ImportTargetDraft; report: ImportPlanReport }>
  | Readonly<{ kind: 'ready'; plan: ImportPlan; report: ImportPlanReport }>;

export type BundleInput = Readonly<{ dir: string; manifest: BundleManifest; bundleDigest: Digest; signal?: AbortSignal }>;

export type AccessInput = Readonly<{
  mode: 'plan';
  draft: ImportTargetDraft;
  bundle: BundleInput;
  mappingAccess: JsonValue | null;
  requiredDecisions: readonly ValidationDiagnosticSummary[];
  target: ImportPlanTargetReader;
}>;

export type AccessRecheckInput = Readonly<{
  mode: 'recheck';
  accepted: ImportPlan;
  access: AccessContribution;
  bundle: BundleInput;
  requiredDecisions: readonly ValidationDiagnosticSummary[];
  target: ImportPlanTargetReader;
}>;

export type PreparationInput =
  | Readonly<{
      mode: 'plan';
      draft: ImportTargetDraft;
      bundle: BundleInput;
      access: Extract<PlannedAccessSection, { kind: 'complete' }>;
      decisions: readonly PlanDecision[];
      target: ImportPlanTargetReader;
    }>
  | Readonly<{
      mode: 'recheck';
      accepted: ImportPlan;
      bundle: BundleInput;
      access: Extract<PlannedAccessSection, { kind: 'complete' }>;
      decisions: readonly PlanDecision[];
      target: ImportPlanTargetReader;
    }>;

export type Contribution<T> = Readonly<{ kind: 'complete'; value: T }> | Readonly<{ kind: 'issues'; issues: readonly PlanIssue[]; complete: boolean }>;

/** Trusted core code that only reads. */
export interface ImportPlanProviders {
  access?: {
    plan(input: AccessInput | AccessRecheckInput): Promise<Contribution<AccessContribution> & Readonly<{ report?: AccessReport }>>;
    parse(value: unknown): AccessContribution;
    /** Checks what only the sealed bundle can settle; throws when it does not agree. */
    verify(value: AccessContribution, facts: Readonly<{ bundleDigest: Digest; requiredDecisions: readonly ValidationDiagnosticSummary[] }>): void;
  };
  attachments?: { plan(input: PreparationInput): Promise<Contribution<AttachmentPreparation>>; parse(value: unknown): AttachmentContribution[] };
  bodies?: {
    plan(input: PreparationInput): Promise<Contribution<{ revisions: readonly BodyContribution[]; links: readonly LinkPlan[] }>>;
    parse(value: unknown): BodyContribution[];
  };
}
