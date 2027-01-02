import { z } from '@hono/zod-openapi';
import { DeletedUserMarkerSchema } from '../user-public';
import { ConfirmationDigestSchema, PagePermissionLevelSchema } from './roles';

/**
 * Wire shapes of the access administration routes (`/admin/access`): the root policy, the administrators'
 * audit trail, the recovery listing and the explicit sweep. Ids are lowercase ObjectId hex, dates ISO
 * strings. None of these carries an operation intent, a User's email, or a Page's path, title or body; a User is named
 * (name and username) only where the root policy binds them.
 */

const ObjectIdHexSchema = z.string().regex(/^[0-9a-f]{24}$/);

export const PageAccessBindingSchema = z.object({
  principalType: z.enum(['role', 'user', 'linkClaimant']),
  principalId: z.string(),
  level: PagePermissionLevelSchema,
});
export type PageAccessBinding = z.infer<typeof PageAccessBindingSchema>;

/**
 * Display names of the active Roles a policy binds, keyed by Role id. A bound Role missing here is inactive or deleted;
 * `everyone` is named by `everyoneRoleId` instead.
 */
export const BoundRoleNamesSchema = z.record(ObjectIdHexSchema, z.string());

/**
 * Name and username of every user a policy binds, keyed by user id, whether or not the user is still active. A bound
 * user missing here no longer exists. Never an email.
 */
export const BoundUserNamesSchema = z.record(ObjectIdHexSchema, z.object({ name: z.string(), username: z.string(), deleted: DeletedUserMarkerSchema }));

/**
 * Names for the principals a response binds, resolved when it is read: `everyoneRoleId` labels the implicit Role,
 * and a Role or user missing from the maps is inactive or deleted (Roles) or no longer exists (users).
 */
export const PrincipalNamesSchema = z.object({
  everyoneRoleId: ObjectIdHexSchema,
  roleNames: BoundRoleNamesSchema,
  userNames: BoundUserNamesSchema,
});
export type PrincipalNames = z.infer<typeof PrincipalNamesSchema>;

/**
 * The root policy's current head. `healthy` only says its grant rows and manifest verify — not that every
 * principal it names is active. An unhealthy head still reports the revision that was captured, so a
 * replacement can be published over it. `everyoneRoleId` names the Role every replacement must bind.
 */
export const RootPolicySchema = z.discriminatedUnion('health', [
  z.object({
    health: z.literal('healthy'),
    policyId: ObjectIdHexSchema,
    headRevision: ObjectIdHexSchema,
    authorizationEpoch: z.number().int(),
    bindings: z.array(PageAccessBindingSchema),
    ...PrincipalNamesSchema.shape,
  }),
  z.object({
    health: z.literal('unhealthy'),
    code: z.string(),
    policyId: ObjectIdHexSchema,
    headRevision: ObjectIdHexSchema.nullable(),
    authorizationEpoch: z.number().int(),
    bindings: z.null(),
    /** `roleNames` and `userNames` are always empty: no binding could be read to name. */
    ...PrincipalNamesSchema.shape,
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
  'recovery.repair',
  'user.password-reset',
  'user.identity-unlink',
  'user.email-change',
  'page-creation.cancel',
  'link-claim.add',
  'link-claim.remove',
  'link-share.regenerate',
  'user.import',
  'page.import',
] as const;

export const AuthorizationAuditEventSchema = z.object({
  id: ObjectIdHexSchema,
  at: z.string(),
  /** `null` only for a data import's own row, whose `detail` is `system-import`. */
  actorId: ObjectIdHexSchema.nullable(),
  kind: z.enum(AUTHORIZATION_AUDIT_KINDS),
  target: z.object({
    roleId: ObjectIdHexSchema.optional(),
    userId: ObjectIdHexSchema.optional(),
    policyId: ObjectIdHexSchema.optional(),
    pageId: ObjectIdHexSchema.optional(),
    operationId: ObjectIdHexSchema.optional(),
    provider: z.string().optional(),
  }),
  operationId: ObjectIdHexSchema,
  outcome: z.enum(['succeeded', 'failed', 'refused']),
  detail: z.string().nullable(),
  /** Present only when the change executed an approved permission-change plan. */
  proposal: z
    .object({
      planId: ObjectIdHexSchema,
      digest: z.string(),
      proposerId: ObjectIdHexSchema,
      approverId: ObjectIdHexSchema,
      credentialKind: z.enum(['web', 'pat', 'oauth']),
      clientId: z.string().optional(),
      tokenId: ObjectIdHexSchema.optional(),
    })
    .optional(),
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
  /** Name and username of each actor and target user in `items`, keyed by user id. A user missing here no longer exists. Never an email. */
  userNames: BoundUserNamesSchema,
});
export type ListAuthorizationAuditResponse = z.infer<typeof ListAuthorizationAuditResponseSchema>;

// ---------------------------------------------------------------------------------------------
// Recovery repair (RFC-0026 §9)
// ---------------------------------------------------------------------------------------------

/** The closed codes a repair preview, result or refusal carries. Nothing else of a stored operation reaches the wire. */
export const RECOVERY_REPAIR_CODES = [
  'REPAIR_PREVIEW_STALE',
  'REPAIR_BUSY',
  'REPAIR_TARGET_MISSING',
  'REPAIR_RESOLVER_UNAVAILABLE',
  'REPAIR_ARM_REQUIRED',
  'SNAPSHOT_REPAIR_REQUIRED',
  'RESTORE_METADATA_REQUIRED',
  'REPAIR_MAINTENANCE_REQUIRED',
  'REPAIR_EVIDENCE_UNPROVEN',
  'REPAIR_CHILD_PENDING',
  'REPAIR_AUDIT_CONFLICT',
  'REPAIR_INCOMPLETE',
  'AUTHORIZATION_INVALIDATION_PENDING',
  /** The chosen target may let more people read the Page than the policy it followed: the apply must acknowledge it. */
  'REPAIR_ACCESS_MAY_WIDEN',
] as const;
export const RecoveryRepairCodeSchema = z.enum(RECOVERY_REPAIR_CODES);
export type RecoveryRepairCode = z.infer<typeof RecoveryRepairCodeSchema>;

const ConfirmationSha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * One repair command. Every variant is applied only by the maintenance CLI while every API replica is stopped; the
 * HTTP surface reads results and retries the obligations of a repair that already decided its outcome.
 */
export const RecoveryRepairCommandSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('add-manager'), policyId: ObjectIdHexSchema, principalType: z.enum(['role', 'user']), principalId: ObjectIdHexSchema }).strict(),
  z.object({ kind: z.literal('repoint-page'), pageId: ObjectIdHexSchema, targetPolicyId: ObjectIdHexSchema }).strict(),
  z.object({ kind: z.literal('resume-operation'), operationId: ObjectIdHexSchema }).strict(),
  z.object({ kind: z.literal('repair-marker'), pageId: ObjectIdHexSchema, operationId: ObjectIdHexSchema }).strict(),
  z.object({ kind: z.literal('adopt-marker'), pageId: ObjectIdHexSchema, operationId: ObjectIdHexSchema, targetPolicyId: ObjectIdHexSchema }).strict(),
  z.object({ kind: z.literal('close-unproven-operation'), operationId: ObjectIdHexSchema }).strict(),
  z.object({ kind: z.literal('reconcile-relations'), userId: ObjectIdHexSchema }).strict(),
]);
export type RecoveryRepairCommand = z.infer<typeof RecoveryRepairCommandSchema>;
export type RecoveryRepairKind = RecoveryRepairCommand['kind'];
export const RECOVERY_REPAIR_KINDS = [
  'add-manager',
  'repoint-page',
  'resume-operation',
  'repair-marker',
  'adopt-marker',
  'close-unproven-operation',
  'reconcile-relations',
] as const satisfies readonly RecoveryRepairKind[];

/**
 * How a repair target compares with the policy the Page followed: `kept` is that very policy, `not-wider` reaches no
 * one more than any policy it may have followed, `may-widen` is anything else (including what cannot be compared).
 */
export const RecoveryRepairAccessSchema = z.enum(['kept', 'not-wider', 'may-widen']);
export type RecoveryRepairAccess = z.infer<typeof RecoveryRepairAccessSchema>;

const Generation = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const Epoch = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

/** What a preview read for each kind; the apply echoes it and is refused when the primary moved since. */
export const RECOVERY_REPAIR_EXPECTED_SCHEMAS = {
  'add-manager': z.object({ policyRevision: ObjectIdHexSchema.nullable(), policyEpoch: Epoch }).strict(),
  // `access` is optional so that a repair stored by a build that did not record it still reads back.
  'repoint-page': z
    .object({ pageGeneration: Generation, targetRevision: ObjectIdHexSchema, targetEpoch: Epoch, access: RecoveryRepairAccessSchema.optional() })
    .strict(),
  'resume-operation': z.object({ operationId: ObjectIdHexSchema }).strict(),
  'repair-marker': z.object({ pageGeneration: Generation, operationId: ObjectIdHexSchema }).strict(),
  'adopt-marker': z
    .object({
      pageGeneration: Generation,
      operationId: ObjectIdHexSchema,
      targetRevision: ObjectIdHexSchema,
      targetEpoch: Epoch,
      access: RecoveryRepairAccessSchema.optional(),
    })
    .strict(),
  'close-unproven-operation': z.object({ operationId: ObjectIdHexSchema }).strict(),
  'reconcile-relations': z.object({ userId: ObjectIdHexSchema }).strict(),
} as const satisfies Record<RecoveryRepairKind, z.ZodTypeAny>;
export type RecoveryRepairExpected = z.infer<(typeof RECOVERY_REPAIR_EXPECTED_SCHEMAS)[RecoveryRepairKind]>;

export const RecoveryRepairConsequenceSchema = z.enum([
  'grant-manage',
  'restore-pointer',
  'resume-fixed-intent',
  'release-marker',
  'preserve-state-retire-unknown',
  'rebuild-relations',
]);
export type RecoveryRepairConsequence = z.infer<typeof RecoveryRepairConsequenceSchema>;

/** One policy a `repoint-page` / `adopt-marker` repair can point the Page at. */
export const RecoveryRepairTargetSchema = z.object({
  policyId: ObjectIdHexSchema,
  source: z.enum(['own', 'inherited']),
  access: RecoveryRepairAccessSchema,
  /** The bindings compared (the default composed in for a policy that follows it); null when they cannot be verified. */
  bindings: z.array(PageAccessBindingSchema).nullable(),
  /**
   * How many active users can read a published Page under this target: `total` without any link share, `onlyHere` those
   * the other target shuts out (null without another counted target), `byLink` whether holding the link is enough to
   * read. Null when they could not be counted. Shown by a preview only; it decides nothing and is not confirmed.
   */
  readers: z.object({ total: z.number().int().nonnegative(), onlyHere: z.number().int().nonnegative().nullable(), byLink: z.boolean() }).nullable().optional(),
});
export type RecoveryRepairTarget = z.infer<typeof RecoveryRepairTargetSchema>;

/** What helps the operator choose a target. It decides nothing and is not part of the confirmation digest. */
export const RecoveryRepairEvidenceSchema = z.object({
  /** The action of the Page's latest access policy history entry, or null when there is none. */
  lastChange: z.enum(['install', 'replace', 'remove', 'follow']).nullable(),
  /** How many Pages below this one follow its own policy. */
  pagesFollowingOwn: z.number().int().nonnegative(),
  /** The Page's own policy when its row exists but cannot be offered as the `own` target; `add-manager` takes it as `policyId`. */
  unusableOwnPolicyId: z.string().nullable(),
});
export type RecoveryRepairEvidence = z.infer<typeof RecoveryRepairEvidenceSchema>;

/** A read-only preview: what the apply must echo, the confirmation digest, and what the repair will do. */
export const RecoveryRepairPreviewSchema = z.object({
  command: RecoveryRepairCommandSchema,
  expected: z.record(z.string(), z.union([z.string(), z.number(), z.null()])),
  confirmationDigest: ConfirmationSha256Schema,
  consequence: RecoveryRepairConsequenceSchema,
  executable: z.boolean(),
  code: RecoveryRepairCodeSchema.optional(),
  /** add-manager only: the merged bindings need the destructive confirmation `createSnapshot` checks. */
  bindingConfirmationDigest: ConfirmationSha256Schema.optional(),
  confirmationReason: DestructiveReasonSchema.optional(),
  /** repoint-page and adopt-marker only. */
  targets: z.array(RecoveryRepairTargetSchema).optional(),
  evidence: RecoveryRepairEvidenceSchema.optional(),
});
export type RecoveryRepairPreview = z.infer<typeof RecoveryRepairPreviewSchema>;

/**
 * The maintenance CLI's apply request: the command, the expected values its preview returned, the confirmation
 * digest, and an explicit `confirm`. Only `add-manager` may carry the binding confirmation, and its expected must be
 * the one of its own kind.
 */
export const RecoveryRepairRequestSchema = z
  .object({
    command: RecoveryRepairCommandSchema,
    expected: z.record(z.string(), z.unknown()),
    confirmationDigest: ConfirmationSha256Schema,
    confirm: z.literal(true),
    confirmDestructive: z.literal(true).optional(),
    confirmationReason: DestructiveReasonSchema.optional(),
    bindingConfirmationDigest: ConfirmationSha256Schema.optional(),
    /** repoint-page and adopt-marker only: the operator accepts a target that may widen who can read the Page. */
    acknowledgeWiden: z.literal(true).optional(),
  })
  .strict()
  .superRefine((request, ctx) => {
    const expected = RECOVERY_REPAIR_EXPECTED_SCHEMAS[request.command.kind].safeParse(request.expected);
    if (!expected.success) ctx.addIssue({ code: 'custom', path: ['expected'], message: 'expected does not match the command kind' });
    const destructive = [request.confirmDestructive, request.confirmationReason, request.bindingConfirmationDigest];
    const given = destructive.filter((value) => value !== undefined).length;
    if (given > 0 && (request.command.kind !== 'add-manager' || given !== destructive.length)) {
      ctx.addIssue({ code: 'custom', path: ['confirmDestructive'], message: 'binding confirmation is add-manager only and needs all three fields' });
    }
    if (request.acknowledgeWiden !== undefined && request.command.kind !== 'repoint-page' && request.command.kind !== 'adopt-marker') {
      ctx.addIssue({ code: 'custom', path: ['acknowledgeWiden'], message: 'acknowledgeWiden is for repoint-page and adopt-marker only' });
    }
  });
export type RecoveryRepairRequest = z.infer<typeof RecoveryRepairRequestSchema>;

/** A repair's stored result, by operation id: repaired, still pending (with why), or stopped (`partial` says whether this repair changed anything). */
export const RecoveryRepairResultSchema = z.discriminatedUnion('outcome', [
  z.object({
    operationId: ObjectIdHexSchema,
    outcome: z.literal('repaired'),
    targetOperationId: ObjectIdHexSchema.optional(),
    resolution: z.enum(['applied', 'applied-then-superseded', 'never-applied', 'closed-unproven', 'relations-reconciled']),
  }),
  z.object({
    operationId: ObjectIdHexSchema,
    outcome: z.literal('pending'),
    code: RecoveryRepairCodeSchema,
    /** Present when the repair already stopped without repairing and only its notification is owed. */
    expectedOutcome: z.literal('failed').optional(),
  }),
  z.object({ operationId: ObjectIdHexSchema, outcome: z.literal('failed'), code: z.literal('REPAIR_INCOMPLETE'), partial: z.boolean() }),
]);
export type RecoveryRepairResult = z.infer<typeof RecoveryRepairResultSchema>;

export const RecoveryRepairErrorSchema = z.object({
  error: z.object({
    code: z.union([RecoveryRepairCodeSchema, z.enum(['VALIDATION_ERROR', 'NOT_FOUND'])]),
    message: z.string(),
    operationId: ObjectIdHexSchema.optional(),
  }),
});
export type RecoveryRepairError = z.infer<typeof RecoveryRepairErrorSchema>;

export const RecoveryRepairOperationParamSchema = z.object({ operationId: ObjectIdHexSchema });

/** The obligation retry takes no input: a strict empty object. */
export const ResumeRecoveryRepairRequestSchema = z.object({}).strict();

/**
 * What can be done about one listed row: a maintenance command by kind, the HTTP obligation retry of a repair that
 * already decided its result, or the entry point a preceding leaf owns (creation resume / cancel, search-work
 * repair). A guide, not a permission: the CLI re-checks everything on the primary.
 */
export const RecoveryActionSchema = z.object({
  kind: z.enum([...RECOVERY_REPAIR_KINDS, 'retry-obligations', 'resume-repair', 'creation-resume', 'creation-cancel', 'search-work-repair']),
  mode: z.enum(['online', 'maintenance']),
  available: z.boolean(),
  repairOperationId: ObjectIdHexSchema.optional(),
  code: RecoveryRepairCodeSchema.optional(),
});
export type RecoveryAction = z.infer<typeof RecoveryActionSchema>;

const Responsible = {
  repairOwner: z.literal('feature-rbac-phase5-recovery-repair'),
  repairAvailable: z.boolean(),
  repairActions: z.array(RecoveryActionSchema),
};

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
 * The recovery listing. Every row names the leaf that owns its repair and what can be done about it. Categories can
 * overlap; a total is what the walk observed, and each list keeps its first 200 rows.
 */
export const RecoveryReportSchema = z.object({
  categories: z.object({
    // `policyId` is null for a page that holds no pointer at all.
    'dangling-pointer': category({ pageId: ObjectIdHexSchema, policyId: ObjectIdHexSchema.nullable() }),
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
    /** A marked Page whose stored evidence cannot be read: only its id, and the restore it needs. */
    'malformed-marker-evidence': category({
      pageId: ObjectIdHexSchema,
      operationId: ObjectIdHexSchema.optional(),
      code: z.literal('RESTORE_METADATA_REQUIRED'),
    }),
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
