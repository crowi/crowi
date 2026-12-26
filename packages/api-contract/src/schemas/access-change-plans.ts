import { z } from '@hono/zod-openapi';
import type { ErrorCode } from '../errors/codes';
import { PrincipalNamesSchema, UpdateRootPolicyRequestSchema } from './admin/access';
import { PagePermissionLevelSchema } from './admin/roles';
import { AuthenticationRequiredErrorSchema, UserStatusErrorSchema, ValidationErrorSchema } from './common';
import { LinkClaimRetirementConfirmationSchema } from './page-access';

/**
 * Wire shapes of a permission-change plan (`/access-change-plans`): the single command a token proposes, the
 * evaluation stored with it (diff, impact, risk) and the plan's state. Ids are lowercase ObjectId hex, dates UTC ISO
 * strings. Every object is strict so an unknown field is a 400, never silently dropped. Display names and paths are
 * projected per reader at read time and are not part of what a plan's digest covers.
 */

const ObjectIdHexSchema = z.string().regex(/^[0-9a-f]{24}$/);
const IsoDateSchema = z.string().datetime();

const RoleValuesShape = {
  displayName: z.string().min(1).max(256),
  description: z.string().max(4096).optional(),
  color: z.string().max(64).nullable().optional(),
  order: z.number().finite().optional(),
};

const RoleCreateValuesSchema = z.strictObject(RoleValuesShape);
const RoleUpdateValuesSchema = z
  .strictObject({ ...RoleValuesShape, displayName: RoleValuesShape.displayName.optional() })
  .refine((values) => Object.values(values).some((value) => value !== undefined), { message: 'at least one value is required' });

/** The one command a plan carries. Which target, before / after and expected evidence apply is derived by the server. */
export const AccessChangeCommandSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('page-policy.replace'), pageId: ObjectIdHexSchema, bindings: UpdateRootPolicyRequestSchema.shape.bindings }),
  z.strictObject({ kind: z.literal('page-policy.inherit'), pageId: ObjectIdHexSchema }),
  z.strictObject({ kind: z.literal('role.create'), values: RoleCreateValuesSchema }),
  z.strictObject({ kind: z.literal('role.update'), roleId: ObjectIdHexSchema, values: RoleUpdateValuesSchema }),
  z.strictObject({ kind: z.literal('role.delete'), roleId: ObjectIdHexSchema }),
  z.strictObject({ kind: z.literal('membership.add'), roleId: ObjectIdHexSchema, userId: ObjectIdHexSchema }),
  z.strictObject({ kind: z.literal('membership.remove'), roleId: ObjectIdHexSchema, userId: ObjectIdHexSchema }),
]);
export type AccessChangeCommand = z.infer<typeof AccessChangeCommandSchema>;

/** A policy binding as the diff shows it: the same shape the page policy read returns. */
const AccessChangeBindingSchema = z.strictObject({
  principalType: z.enum(['role', 'user', 'linkClaimant']),
  principalId: z.string(),
  level: PagePermissionLevelSchema,
});

/** The policy a Page inherits from, named by a path only when the reader may read it (`null` for the root and an unreadable ancestor). */
export const AccessChangeInheritedSourceSchema = z.strictObject({
  policyId: ObjectIdHexSchema,
  kind: z.enum(['root', 'page']),
  path: z.string().nullable(),
});
export type AccessChangeInheritedSource = z.infer<typeof AccessChangeInheritedSourceSchema>;

export const AccessChangeRoleAttributesSchema = z.strictObject({
  displayName: z.string(),
  description: z.string().nullable(),
  color: z.string().nullable(),
  order: z.number(),
  status: z.enum(['active', 'inactive']),
});
export type AccessChangeRoleAttributes = z.infer<typeof AccessChangeRoleAttributesSchema>;

const LinkShareLevelSchema = z.enum(['read', 'comment', 'edit']).nullable();

export const AccessChangeDiffSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('page-policy'),
    pageId: ObjectIdHexSchema,
    path: z.string().nullable(),
    policyState: z.strictObject({ before: z.enum(['inherited', 'explicit']), after: z.enum(['inherited', 'explicit']) }),
    bindings: z.strictObject({ before: z.array(AccessChangeBindingSchema), after: z.array(AccessChangeBindingSchema) }),
    inheritedSource: z.strictObject({ before: AccessChangeInheritedSourceSchema.nullable(), after: AccessChangeInheritedSourceSchema.nullable() }),
    linkShare: z.strictObject({
      before: LinkShareLevelSchema,
      after: LinkShareLevelSchema,
      change: z.enum(['enabled', 'raised', 'lowered', 'disabled', 'unchanged']),
      explanation: z.string().nullable(),
    }),
  }),
  z.strictObject({
    kind: z.literal('role'),
    roleId: ObjectIdHexSchema,
    attributes: z.strictObject({ before: AccessChangeRoleAttributesSchema.nullable(), after: AccessChangeRoleAttributesSchema.nullable() }),
  }),
  z.strictObject({
    kind: z.literal('membership'),
    userId: ObjectIdHexSchema,
    roleId: ObjectIdHexSchema,
    roleIds: z.strictObject({ before: z.array(ObjectIdHexSchema), after: z.array(ObjectIdHexSchema) }),
  }),
]);
export type AccessChangeDiff = z.infer<typeof AccessChangeDiffSchema>;

const CountSchema = z.number().nullable();

/** Person and pair counts. Every one is `null` for a reader who is not an admin, and `null` when it could not be determined. */
export const AccessChangeImpactCountsSchema = z.strictObject({
  usersLosingRead: CountSchema,
  usersGainingRead: CountSchema,
  usersLosingManage: CountSchema,
  policyUserPairsLosingRead: CountSchema,
  policyUserPairsGainingRead: CountSchema,
  pageUserPairsLosingRead: CountSchema,
  pageUserPairsGainingRead: CountSchema,
  governedPageCount: CountSchema,
  descendantPageCount: CountSchema,
  trashPageCount: CountSchema,
  draftPageCount: CountSchema,
  retainedChildAnchorCount: CountSchema,
  affectedPolicyCount: CountSchema,
});
export type AccessChangeImpactCounts = z.infer<typeof AccessChangeImpactCountsSchema>;

/** What stops a plan from being approvable, or from being saved. The last variant appears only in a restore refusal. */
export const AccessChangeBlockerSchema = z.union([
  z.strictObject({
    code: z.literal('NO_ACTIONABLE_MANAGER'),
    reason: z.enum(['transition', 'already-managerless', 'no-exact-user-manager']),
    policyId: ObjectIdHexSchema,
  }),
  z.strictObject({
    code: z.literal('IMPACT_INCOMPLETE'),
    limit: z.enum(['activeUsers', 'policies', 'pages', 'userPolicyPairs', 'userPagePairs', 'evidenceBytes', 'deadline', 'unstable']),
  }),
  z.strictObject({ code: z.literal('NO_CHANGES') }),
  z.strictObject({ code: z.literal('ROLE_OWNED'), provider: z.string() }),
  z.strictObject({ code: z.literal('ROLE_OWNERSHIP_CONFLICT'), providers: z.array(z.string()) }),
  z.strictObject({
    reason: z.enum([
      'anchor-changed',
      'head-changed',
      'source-changed',
      'pages-repointed',
      'pages-trashed',
      'pages-moved',
      'pages-hidden',
      'receipt-unavailable',
      'receipt-unusable',
      'retained-policy-reused',
      'snapshot-missing',
    ]),
    count: z.number().int().optional(),
  }),
]);
export type AccessChangeBlocker = z.infer<typeof AccessChangeBlockerSchema>;

export const AccessChangeImpactSchema = z.strictObject({
  complete: z.boolean(),
  truncated: z.boolean(),
  unstable: z.boolean(),
  evaluatedAt: IsoDateSchema,
  limits: z.strictObject({
    activeUsers: z.literal(500),
    policies: z.literal(256),
    pages: z.literal(5000),
    userPolicyPairs: z.literal(128000),
    userPagePairs: z.literal(500000),
  }),
  counts: AccessChangeImpactCountsSchema,
  countsVisibility: z.enum(['admin', 'admin-only']),
  blockers: z.array(AccessChangeBlockerSchema),
  pages: z.array(z.strictObject({ pageId: ObjectIdHexSchema, path: z.string() })),
  hiddenCount: z.number().int(),
  displayTruncated: z.boolean(),
  alreadyManagerlessPolicyIds: z.array(ObjectIdHexSchema),
});
export type AccessChangeImpact = z.infer<typeof AccessChangeImpactSchema>;

export const AccessChangeRiskSchema = z.strictObject({
  expands: z.boolean(),
  contracts: z.boolean(),
  changesInheritance: z.boolean(),
  proposerLosesManage: z.boolean().nullable(),
  approverLosesManage: z.boolean().nullable(),
  noActionableManager: z.boolean().nullable(),
});
export type AccessChangeRisk = z.infer<typeof AccessChangeRiskSchema>;

const evaluationShape = {
  command: AccessChangeCommandSchema,
  hasChanges: z.boolean(),
  diff: AccessChangeDiffSchema,
  impact: AccessChangeImpactSchema,
  risk: AccessChangeRiskSchema,
  /** Whether the evaluation allows approval. It is not the reader's right to approve (`capabilities.canApprove`). */
  approvable: z.boolean(),
  ...PrincipalNamesSchema.shape,
};

/** A preview: the evaluation of a command, not stored. `previewDigest` lets the create that follows detect a change. */
export const AccessChangePreviewSchema = z.strictObject({ ...evaluationShape, previewDigest: z.string() });
export type AccessChangePreview = z.infer<typeof AccessChangePreviewSchema>;

/** The evaluation stored with a plan, as one reader may see it. */
export const AccessChangePlanDetailsSchema = z.strictObject(evaluationShape);
export type AccessChangePlanDetails = z.infer<typeof AccessChangePlanDetailsSchema>;

export const AccessChangeExecutionSchema = z.strictObject({
  operationId: ObjectIdHexSchema.optional(),
  outcome: z.enum(['pending', 'applied', 'applied-then-superseded', 'failed']),
  pendingReason: z.enum(['in-progress', 'evaluation-unavailable', 'recovery-required']).nullable(),
  failureCode: z
    .enum([
      'plan-stale',
      'authorization-lost',
      'no-actionable-manager',
      'approver-loses-manage',
      'evaluation-unavailable',
      'command-rejected',
      'recovery-closed',
    ])
    .nullable(),
  operationFailureCode: z.string().nullable(),
  retryAt: IsoDateSchema.nullable(),
});
export type AccessChangeExecution = z.infer<typeof AccessChangeExecutionSchema>;

/** What the reader may do with the plan right now; the web shows its buttons from this alone. */
export const AccessChangeCapabilitiesSchema = z.strictObject({
  canReview: z.boolean(),
  canApprove: z.boolean(),
  canResume: z.boolean(),
  canReject: z.boolean(),
});
export type AccessChangeCapabilities = z.infer<typeof AccessChangeCapabilitiesSchema>;

export const AccessChangePlanStateSchema = z.enum(['proposed', 'stale', 'rejected', 'expired', 'executing', 'completed', 'failed']);
export type AccessChangePlanState = z.infer<typeof AccessChangePlanStateSchema>;

/**
 * A stored plan as one reader sees it. `details` is `null` when the reader no longer holds the right to see the
 * evaluation (a page manager who lost MANAGE, a Role plan reader who is no longer an admin): the status stays,
 * the content does not. `reviewUrl` is `null` when the deployment has no trusted base URL.
 */
export const AccessChangePlanSchema = z.strictObject({
  planId: ObjectIdHexSchema,
  state: AccessChangePlanStateSchema,
  staleReason: z.enum(['no-actionable-manager', 'evidence-changed', 'restore-source-conflict']).nullable(),
  proposerId: ObjectIdHexSchema,
  createdAt: IsoDateSchema,
  expiresAt: IsoDateSchema,
  reviewUrl: z.string().nullable(),
  creationKey: z.string(),
  /** True only when a create returned the plan an earlier request with the same key stored. */
  replay: z.boolean(),
  digest: z.string(),
  restoreOfOperationId: ObjectIdHexSchema.nullable(),
  execution: AccessChangeExecutionSchema.nullable(),
  capabilities: AccessChangeCapabilitiesSchema,
  details: AccessChangePlanDetailsSchema.nullable(),
});
export type AccessChangePlan = z.infer<typeof AccessChangePlanSchema>;

export const AccessChangeProposeRequestSchema = z.strictObject({
  command: AccessChangeCommandSchema,
  previewDigest: z.string().optional(),
});
export type AccessChangeProposeRequest = z.infer<typeof AccessChangeProposeRequestSchema>;

/** The `Idempotency-Key` of a plan create: it is the plan's creation key, so the server never mints one. */
export const AccessChangeIdempotencyHeaderSchema = z.object({
  'idempotency-key': z.string().regex(/^[A-Za-z0-9_-]{16,128}$/),
});

export const AccessChangePlanIdParamSchema = z.object({ planId: ObjectIdHexSchema });

export const AccessChangeApplyRequestSchema = z.strictObject({});

/**
 * Every code a plan route answers with, across the propose / status / apply routes and the review / execution /
 * restore routes that share the envelope. Kept out of the global `ERROR_CODES` on purpose: these codes are
 * scoped to `/access-change-plans`, and the web's per-code message map is type-checked against `ERROR_CODES`.
 * Codes that `ERROR_CODES` already has are spelled with `satisfies ErrorCode[]` so a rename cannot drift.
 */
const SHARED_ERROR_CODES = [
  'VALIDATION_ERROR',
  'AUTHENTICATION_REQUIRED',
  'USER_REGISTERED',
  'USER_SUSPENDED',
  'USER_INVITED',
  'ADMIN_REQUIRED',
  'PAGE_NOT_GRANTED',
  'PAGE_NOT_FOUND',
  'NOT_FOUND',
  'IDEMPOTENCY_KEY_CONFLICT',
  'ROOT_PAGE_FOLLOWS_DEFAULT',
  'AUTHORIZATION_OPERATION_IN_PROGRESS',
  'POLICY_MODEL_REQUIRED',
  'DESTRUCTIVE_CONFIRMATION_REQUIRED',
  'INTERNAL_ERROR',
] as const satisfies readonly ErrorCode[];

export const ACCESS_CHANGE_ERROR_CODES = [
  ...SHARED_ERROR_CODES,
  'INSUFFICIENT_SCOPE',
  'WEB_APPROVAL_REQUIRED',
  'OPERATION_NOT_FOUND',
  'APPROVAL_REQUIRED',
  'PLAN_STALE',
  'PLAN_EXPIRED',
  'PLAN_REJECTED',
  'REVIEW_STALE',
  'RESTORE_CONFLICT',
  'REQUEST_TOO_LARGE',
  'NO_ACTIONABLE_MANAGER',
  'IMPACT_INCOMPLETE',
  'NO_CHANGES',
  'RESTORE_UNAVAILABLE',
  'PLAN_LIMIT_EXCEEDED',
  'RATE_LIMITED',
  'IMPACT_BUSY',
  'AUTHORIZATION_UNAVAILABLE',
] as const;
export const AccessChangeErrorCodeSchema = z.enum(ACCESS_CHANGE_ERROR_CODES);
export type AccessChangeErrorCode = z.infer<typeof AccessChangeErrorCodeSchema>;

const accessChangeErrorDetails = z.object({
  planId: ObjectIdHexSchema.optional(),
  operationId: ObjectIdHexSchema.optional(),
  creationKey: z.string().optional(),
  reviewUrl: z.string().nullable().optional(),
  retryAt: IsoDateSchema.optional(),
  blockers: z.array(AccessChangeBlockerSchema).optional(),
  requiredScope: z.string().optional(),
  // A link-claim refusal is only the shape above: one that lost a field must not pass as an ordinary detail.
  reason: z
    .string()
    .refine((reason) => reason !== 'link-claims-retired')
    .optional(),
});

/** The envelope the plan handlers and services return. Middleware-level failures keep their own bodies (see `AccessChangeErrorSchema`). */
export const AccessChangeApiErrorSchema = z.object({
  error: z.object({
    code: AccessChangeErrorCodeSchema,
    message: z.string(),
    details: z.union([LinkClaimRetirementConfirmationSchema, accessChangeErrorDetails]).optional(),
  }),
});
export type AccessChangeApiError = z.infer<typeof AccessChangeApiErrorSchema>;

/** Every error body a plan route can return: the envelope above, the zod failure (400), a non-active user (403) and an unauthenticated call (401). */
export const AccessChangeErrorSchema = z.union([AccessChangeApiErrorSchema, ValidationErrorSchema, UserStatusErrorSchema, AuthenticationRequiredErrorSchema]);
export type AccessChangeError = z.infer<typeof AccessChangeErrorSchema>;
