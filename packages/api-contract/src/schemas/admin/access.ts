import { z } from '@hono/zod-openapi';
import { ConfirmationDigestSchema, PagePermissionLevelSchema } from './roles';

/**
 * Wire shapes of the access administration routes (`/admin/access`): the root policy, the administrators'
 * audit trail, the recovery listing and the explicit sweep. Ids are lowercase ObjectId hex, dates ISO
 * strings. None of these carries an operation intent, a User's email, or a Page's path, title or body.
 */

const ObjectIdHexSchema = z.string().regex(/^[0-9a-f]{24}$/);

export const PageAccessBindingSchema = z.object({
  principalType: z.enum(['role', 'user', 'linkClaimant']),
  principalId: z.string(),
  level: PagePermissionLevelSchema,
});
export type PageAccessBinding = z.infer<typeof PageAccessBindingSchema>;

/**
 * The root policy's current head. `healthy` only says its grant rows and manifest verify — not that every
 * principal it names is active. An unhealthy head still reports the revision that was captured, so a
 * replacement can be published over it.
 */
export const RootPolicySchema = z.discriminatedUnion('health', [
  z.object({
    health: z.literal('healthy'),
    policyId: ObjectIdHexSchema,
    headRevision: ObjectIdHexSchema,
    authorizationEpoch: z.number().int(),
    bindings: z.array(PageAccessBindingSchema),
  }),
  z.object({
    health: z.literal('unhealthy'),
    code: z.string(),
    policyId: ObjectIdHexSchema,
    headRevision: ObjectIdHexSchema.nullable(),
    authorizationEpoch: z.number().int(),
    bindings: z.null(),
  }),
]);
export type RootPolicy = z.infer<typeof RootPolicySchema>;

export const DestructiveReasonSchema = z.enum(['no-actionable-manager', 'predecessor-unreadable', 'root-everyone-lowered']);
export type DestructiveReason = z.infer<typeof DestructiveReasonSchema>;

/**
 * A replacement of the root's bindings over the revision the caller read. A replacement that would need a
 * destructive confirmation must echo the digest and the reason the refusal returned, with a new key.
 */
export const UpdateRootPolicyRequestSchema = z.object({
  expectedRevision: z.string().nullable(),
  bindings: z.array(z.object({ principalType: z.string(), principalId: z.string(), level: z.string() })),
  confirmDestructive: z.boolean().optional(),
  confirmationDigest: ConfirmationDigestSchema.optional(),
  confirmationReason: DestructiveReasonSchema.optional(),
});
export type UpdateRootPolicyRequest = z.infer<typeof UpdateRootPolicyRequestSchema>;

/** `applied-then-superseded`: this edit's own revision was published and a later edit has since replaced it. */
export const AdminRootPolicyResultSchema = z.object({
  operationId: ObjectIdHexSchema,
  outcome: z.enum(['applied', 'applied-then-superseded']),
  policyId: ObjectIdHexSchema,
  policyRevision: ObjectIdHexSchema,
});
export type AdminRootPolicyResult = z.infer<typeof AdminRootPolicyResultSchema>;

export const AUTHORIZATION_AUDIT_KINDS = [
  'role.create',
  'role.update',
  'role.delete',
  'membership.add',
  'membership.remove',
  'external-key.set',
  'external-key.unset',
  'root-policy.replace',
] as const;

export const AuthorizationAuditEventSchema = z.object({
  id: ObjectIdHexSchema,
  at: z.string(),
  actorId: ObjectIdHexSchema,
  kind: z.enum(AUTHORIZATION_AUDIT_KINDS),
  target: z.object({
    roleId: ObjectIdHexSchema.optional(),
    userId: ObjectIdHexSchema.optional(),
    policyId: ObjectIdHexSchema.optional(),
    provider: z.string().optional(),
  }),
  operationId: ObjectIdHexSchema,
  outcome: z.enum(['succeeded', 'failed', 'refused']),
  detail: z.string().nullable(),
});
export type AuthorizationAuditEvent = z.infer<typeof AuthorizationAuditEventSchema>;

/** An opaque audit cursor: pass `next` back as `after`, with the same `roleId` filter it was read under. */
export const AuthorizationAuditCursorSchema = z.string().max(512);

export const ListAuthorizationAuditQuerySchema = z.object({
  after: AuthorizationAuditCursorSchema.optional(),
  limit: z.coerce.number().int().optional(),
  roleId: z.string().optional(),
});

export const ListAuthorizationAuditResponseSchema = z.object({
  items: z.array(AuthorizationAuditEventSchema),
  next: AuthorizationAuditCursorSchema.nullable(),
});
export type ListAuthorizationAuditResponse = z.infer<typeof ListAuthorizationAuditResponseSchema>;

const Responsible = { repairOwner: z.literal('feature-rbac-phase5-recovery-repair'), repairAvailable: z.literal(false) };

const OperationKindLabelSchema = z.enum([
  'role-write',
  'role-delete',
  'membership-change',
  'claim-change',
  'policy-edit',
  'page-transition',
  'recovery-repair',
  'unknown',
]);

const category = <T extends z.ZodRawShape>(shape: T) =>
  z.object({ items: z.array(z.object({ ...shape, ...Responsible })), total: z.number().int(), truncated: z.boolean() });

/**
 * The recovery listing. Every row names the leaf that owns its repair and says no repair is available here.
 * Categories can overlap; a total is what the walk observed, and each list keeps its first 200 rows.
 */
export const RecoveryReportSchema = z.object({
  categories: z.object({
    'dangling-pointer': category({ pageId: ObjectIdHexSchema, policyId: ObjectIdHexSchema }),
    'head-without-rows': category({ policyId: ObjectIdHexSchema, anchorPageId: ObjectIdHexSchema.nullable(), headRevision: ObjectIdHexSchema }),
    'manager-less': category({ policyId: ObjectIdHexSchema, anchorPageId: ObjectIdHexSchema.nullable(), headRevision: ObjectIdHexSchema }),
    'stale-marker': category({ pageId: ObjectIdHexSchema, operationId: ObjectIdHexSchema, code: z.string() }),
    'expired-operation': category({ operationId: ObjectIdHexSchema, kind: OperationKindLabelSchema, code: z.string() }),
    'marker-value-diverged': category({ operationId: ObjectIdHexSchema, pageId: ObjectIdHexSchema }),
    'recovery-required-operation': category({
      operationId: ObjectIdHexSchema,
      kind: OperationKindLabelSchema,
      code: z.string(),
      pageId: ObjectIdHexSchema.optional(),
      policyId: ObjectIdHexSchema.optional(),
      userId: ObjectIdHexSchema.optional(),
      roleId: ObjectIdHexSchema.optional(),
    }),
    'pending-creation': category({ pageId: ObjectIdHexSchema, code: z.string() }),
    'held-search-work': category({ pageId: ObjectIdHexSchema, ticket: z.number().int(), code: z.string() }),
    'pointer-gate': category({ operationId: ObjectIdHexSchema, code: z.string() }),
  }),
  healthIssues: category({ policyId: ObjectIdHexSchema, headRevision: ObjectIdHexSchema.nullable(), code: z.string() }),
});
export type RecoveryReport = z.infer<typeof RecoveryReportSchema>;

const stage = <T extends z.ZodTypeAny>(after: T) =>
  z.union([z.object({ done: z.literal(true) }), z.object({ done: z.literal(false), after: after.nullable() })]);

/** The sweep's continuation cursor on the wire: pass `nextCursor` back as `cursor` to continue. */
export const AuthorizationSweepCursorSchema = z.object({
  version: z.literal(1),
  operations: stage(z.object({ until: z.string(), id: z.string() })),
  markers: stage(z.object({ operationId: z.string(), pageId: z.string() })),
  revisions: stage(z.object({ pageId: z.string(), revisionId: z.string() })),
});
export type AuthorizationSweepCursor = z.infer<typeof AuthorizationSweepCursorSchema>;

/** The cursor of one of the sweep's own batches (prepared creations, owed search work): where to continue, or done. */
export const SweepBatchCursorSchema = z.union([z.object({ done: z.literal(true) }), z.object({ done: z.literal(false), after: ObjectIdHexSchema.nullable() })]);
export type SweepBatchCursor = z.infer<typeof SweepBatchCursorSchema>;

export const SweepRequestSchema = z.object({
  cursor: AuthorizationSweepCursorSchema.optional(),
  batchSize: z.number().int().optional(),
  creationCursor: SweepBatchCursorSchema.optional(),
  searchWorkCursor: SweepBatchCursorSchema.optional(),
});
export type SweepRequest = z.infer<typeof SweepRequestSchema>;

/**
 * One sweep run. `completed` counts operations that ended (in failure too) and terminal markers released, so it
 * never means everything is repaired; `issue: 'sweep-not-quiescent'` means work kept appearing.
 */
export const AuthorizationSweepWireSchema = z.object({
  counts: z.object({
    resumed: z.number().int(),
    completed: z.number().int(),
    pending: z.number().int(),
    publishedRevisions: z.number().int(),
    issues: z.number().int(),
  }),
  issues: z.array(z.object({ code: z.string(), operationId: z.string().optional(), pageId: z.string().optional(), revisionId: z.string().optional() })),
  issue: z.literal('sweep-not-quiescent').optional(),
  nextCursor: AuthorizationSweepCursorSchema.nullable(),
  /** One batch of prepared creations, each published only under the scope it was accepted in; the rest are reported. */
  creations: z.object({
    published: z.number().int(),
    issues: z.array(z.object({ code: z.string(), pageId: ObjectIdHexSchema })),
    nextCursor: SweepBatchCursorSchema,
  }),
  /** One batch of owed search work, driven by the ordinary worker; a held owner is never touched here. */
  searchWork: z.object({
    processed: z.number().int(),
    failures: z.array(z.object({ pageId: ObjectIdHexSchema, reason: z.string() })),
    nextCursor: SweepBatchCursorSchema,
  }),
});
export type AuthorizationSweepReport = z.infer<typeof AuthorizationSweepWireSchema>;
