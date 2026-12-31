import { z } from '@hono/zod-openapi';
import { DeletedUserMarkerSchema } from './user-public';
import { DestructiveReasonSchema, PageAccessBindingSchema, PrincipalNamesSchema, UpdateRootPolicyRequestSchema } from './admin/access';
import { PageOperationsSchema } from './page-caller-access';
import {
  ADMIN_AUTHORIZATION_ERROR_CODES,
  AdminAuthorizationPendingSchema,
  AdminRoleErrorSchema,
  ConfirmationDigestSchema,
  PagePermissionLevelSchema,
} from './admin/roles';

/**
 * Wire shapes of a Page's access policy (`/pages/{pageId}/access/*`): the summary and the policy every reader may
 * see (a manager edits the policy), and the requests that set or remove the Page's own policy. Ids and revisions are
 * lowercase ObjectId hex. No user's email appears here. Role and user names appear only in a policy read, and only for
 * the principals that policy (or, for a manager, its removal target) binds. An ancestor is named only by a path the
 * caller may read (`path: null` otherwise), never by its id.
 */

const ObjectIdHexSchema = z.string().regex(/^[0-9a-f]{24}$/);

/** Where a Page inherits its policy from: the root scope (`path: null`) or an ancestor anchor whose path is shown only when readable. */
export const PageAccessInheritedFromSchema = z.object({
  kind: z.enum(['root', 'page']),
  path: z.string().nullable(),
});
export type PageAccessInheritedFrom = z.infer<typeof PageAccessInheritedFromSchema>;

/** Query of the effective-level check: another user's id (lowercase hex), absent for the caller. Unknown keys are refused. */
export const PageAccessCheckQuerySchema = z.strictObject({ userId: ObjectIdHexSchema.optional() });
export type PageAccessCheckQuery = z.infer<typeof PageAccessCheckQuerySchema>;

/** A user's effective level on a Page as the caller's view explains it; `none` is a valid result. */
export const PageAccessCheckSchema = z.object({
  pageId: ObjectIdHexSchema,
  userId: ObjectIdHexSchema,
  policyState: z.enum(['explicit', 'inherited']),
  inheritedFrom: PageAccessInheritedFromSchema.nullable(),
  /**
   * `caller-credential` for the caller (the level and operations are what this credential may do), `target-account`
   * for another user (the account's own result; `operations` is null).
   */
  evaluation: z.enum(['caller-credential', 'target-account']),
  /** The account's level before any credential's scopes apply. */
  accountLevel: PagePermissionLevelSchema,
  effectiveLevel: PagePermissionLevelSchema,
  operations: PageOperationsSchema.nullable(),
  canManage: z.boolean(),
});
export type PageAccessCheck = z.infer<typeof PageAccessCheckSchema>;

/**
 * What the caller may know about a Page's access. Under legacy authority every RBAC field is `null`: the legacy
 * visibility applies and nothing of the policy is evaluated or shown.
 */
export const PageAccessSummarySchema = z.discriminatedUnion('authorityMode', [
  z.object({
    authorityMode: z.literal('model'),
    /** The account's level before the credential's scopes apply. */
    accountLevel: PagePermissionLevelSchema,
    /** The highest level at or below `accountLevel` the caller's credential covers by scope. */
    effectiveLevel: PagePermissionLevelSchema,
    /** What the caller's credential may attempt on this Page. */
    operations: PageOperationsSchema,
    /** Whether the caller manages the Page by account level (raw manage, independent of the credential). */
    canManage: z.boolean(),
    policyState: z.enum(['explicit', 'inherited']),
    inheritedFrom: PageAccessInheritedFromSchema.nullable(),
    linkClaimantEnabled: z.boolean(),
    /**
     * Whether the Page may hold a policy of its own. `false` only for the top page `/`, whose access is always the
     * wiki-wide default (the root policy): it always reads as inherited from the root, and a PUT or DELETE there
     * answers `409 ROOT_PAGE_FOLLOWS_DEFAULT`.
     */
    ownPolicyAllowed: z.boolean(),
  }),
  z.object({
    authorityMode: z.literal('legacy'),
    accountLevel: z.null(),
    operations: z.null(),
    effectiveLevel: z.null(),
    canManage: z.literal(false),
    policyState: z.null(),
    inheritedFrom: z.null(),
    linkClaimantEnabled: z.null(),
  }),
]);
export type PageAccessSummary = z.infer<typeof PageAccessSummarySchema>;

/** The effective policy a request compares against: the id and head revision of the policy the Page inherits right now. */
export const PageAccessInheritedSourceSchema = z.object({
  policyId: ObjectIdHexSchema,
  headRevision: ObjectIdHexSchema,
});
export type PageAccessInheritedSource = z.infer<typeof PageAccessInheritedSourceSchema>;

/** The policy a removal would land on, captured with the Page's own policy ignored. */
export const PageAccessInheritedPolicySchema = z.object({
  policyId: ObjectIdHexSchema,
  headRevision: ObjectIdHexSchema,
  authorizationEpoch: z.number().int(),
  inheritedFrom: PageAccessInheritedFromSchema,
  bindings: z.array(PageAccessBindingSchema),
});
export type PageAccessInheritedPolicy = z.infer<typeof PageAccessInheritedPolicySchema>;

/** What every reader of a Page's policy sees: who holds which level on it, with those principals named. */
const pageAccessPolicyFields = {
  policyState: z.enum(['explicit', 'inherited']),
  policyId: ObjectIdHexSchema,
  headRevision: ObjectIdHexSchema,
  authorizationEpoch: z.number().int(),
  bindings: z.array(PageAccessBindingSchema),
  /** Names the principals bound in `bindings` and, for a manager, in `inheritedPolicy.bindings`. */
  ...PrincipalNamesSchema.shape,
};

/**
 * The policy in effect for a Page. `policyId` / `headRevision` / `bindings` are the captured head; for an inherited
 * Page they are the inherited policy's, so a first own policy starts from them. A caller who manages the Page reads
 * the `manager` view, which adds what only an edit uses: `expectedRevision`, the own head revision of an explicit
 * Page, and `inheritedPolicy`, its removal target. Both are `null` for an inherited Page. Any other reader reads the
 * `reader` view.
 */
export const PageAccessPolicySchema = z.discriminatedUnion('view', [
  z.object({ view: z.literal('reader'), ...pageAccessPolicyFields }),
  z.object({
    view: z.literal('manager'),
    ...pageAccessPolicyFields,
    expectedRevision: ObjectIdHexSchema.nullable(),
    inheritedPolicy: PageAccessInheritedPolicySchema.nullable(),
  }),
]);
export type PageAccessPolicy = z.infer<typeof PageAccessPolicySchema>;

/**
 * Why a page policy write asks to be confirmed: the reasons every policy write shares, plus `caller-loses-manage`
 * — the change leaves someone able to manage the Page, but no longer the person sending it — and
 * `link-claims-retired`, which tells that people who joined through a shared link lose access or that shared links
 * stop working.
 */
export const PageAccessDestructiveReasonSchema = z.enum([...DestructiveReasonSchema.options, 'caller-loses-manage', 'link-claims-retired']);
export type PageAccessDestructiveReason = z.infer<typeof PageAccessDestructiveReasonSchema>;

const confirmationFields = {
  confirmDestructive: z.boolean().optional(),
  confirmationDigest: ConfirmationDigestSchema.optional(),
  confirmationReason: PageAccessDestructiveReasonSchema.optional(),
  /** The link-claim confirmation carried along with a confirmation of another reason. */
  linkClaimConfirmationDigest: ConfirmationDigestSchema.optional(),
};

/**
 * What a `link-claims-retired` refusal tells: how many people who joined through a shared link lose access (`null`
 * when it could not be counted), and whether shared links of the re-pointed Pages stop working (`null` when it could
 * not be checked). `digest` is what the resend confirms. A count of 0 is only reported when shared links stop working.
 */
export const LinkClaimRetirementConfirmationSchema = z
  .object({
    reason: z.literal('link-claims-retired'),
    digest: ConfirmationDigestSchema,
    linkClaimantCount: z.number().int().min(0).nullable(),
    linkShareRevoked: z.boolean().nullable(),
  })
  .refine((details) => details.linkClaimantCount !== 0 || details.linkShareRevoked === true, {
    message: 'a count of 0 is only reported when shared links stop working',
  });
export type LinkClaimRetirementConfirmation = z.infer<typeof LinkClaimRetirementConfirmationSchema>;

/**
 * Set the Page's own policy. With `expectedRevision: null` the Page is inherited now and the request carries the
 * source it inherits from; with a revision the Page's own policy is replaced over that revision. The bindings
 * are passed through as written — their meaning is validated by the server, and errors come back by index.
 */
export const ReplacePageAccessPolicyRequestSchema = z.union([
  z
    .object({
      expectedRevision: z.null(),
      expectedInheritedSource: PageAccessInheritedSourceSchema,
      bindings: UpdateRootPolicyRequestSchema.shape.bindings,
      ...confirmationFields,
    })
    .strict(),
  z
    .object({
      expectedRevision: ObjectIdHexSchema,
      bindings: UpdateRootPolicyRequestSchema.shape.bindings,
      ...confirmationFields,
    })
    .strict(),
]);
export type ReplacePageAccessPolicyRequest = z.infer<typeof ReplacePageAccessPolicyRequestSchema>;

/** Remove the Page's own policy over its revision, onto the inherited source the caller reviewed. */
export const RemovePageAccessPolicyRequestSchema = z
  .object({
    expectedRevision: ObjectIdHexSchema,
    expectedInheritedSource: PageAccessInheritedSourceSchema,
    ...confirmationFields,
  })
  .strict();
export type RemovePageAccessPolicyRequest = z.infer<typeof RemovePageAccessPolicyRequestSchema>;

/** The operation's own result: for a PUT the Page's own policy, for a DELETE the inherited one it now uses. */
export const PageAccessMutationResultSchema = z.object({
  operationId: ObjectIdHexSchema,
  outcome: z.enum(['applied', 'applied-then-superseded']),
  action: z.enum(['put', 'delete']),
  policyId: ObjectIdHexSchema,
  policyRevision: ObjectIdHexSchema,
});
export type PageAccessMutationResult = z.infer<typeof PageAccessMutationResultSchema>;

/**
 * The 202 of a policy write: the change is accepted and either an invalidation is still owed
 * (`AUTHORIZATION_INVALIDATION_PENDING`, resend with the same key) or it is still running
 * (`AUTHORIZATION_OPERATION_RUNNING`, only to a caller that sent `Prefer: respond-async`; read its progress).
 */
export const PageAccessPendingSchema = z.union([
  AdminAuthorizationPendingSchema,
  z.object({
    operationId: ObjectIdHexSchema,
    outcome: z.literal('running'),
    code: z.literal('AUTHORIZATION_OPERATION_RUNNING'),
  }),
]);
export type PageAccessPending = z.infer<typeof PageAccessPendingSchema>;

/** `GET /pages/access-operations/{operationId}`: counts, stage and ending of one of the caller's own policy changes. */
export const PageAccessOperationProgressSchema = z.object({
  operationId: ObjectIdHexSchema,
  state: z.enum(['running', 'waiting', 'needs-recovery', 'applied', 'applied-then-superseded', 'failed']),
  /** Null once the change has ended. */
  stage: z.enum(['preparing', 'writing', 'releasing', 'finishing']).nullable(),
  /** Pages finished and pages in all; both null until the Pages are counted. */
  done: z.number().int().nullable(),
  total: z.number().int().nullable(),
  /** The public code of a failed change. */
  code: z.string().nullable(),
});
export type PageAccessOperationProgress = z.infer<typeof PageAccessOperationProgressSchema>;

/** A Page named in the affected-pages read: only Pages the caller may read are named. */
export const PageAccessAffectedPageSchema = z.object({
  pageId: ObjectIdHexSchema,
  path: z.string(),
});
export type PageAccessAffectedPage = z.infer<typeof PageAccessAffectedPageSchema>;

/** One group of the affected-pages read: up to `limit` readable Pages in path order, and how many there are in all. */
export const PageAccessAffectedGroupSchema = z.object({
  pages: z.array(PageAccessAffectedPageSchema),
  /** Every Page of the group, readable or not. */
  total: z.number().int(),
  /** The Pages of the group the caller may not read: counted, never named. */
  hiddenCount: z.number().int(),
});
export type PageAccessAffectedGroup = z.infer<typeof PageAccessAffectedGroupSchema>;

/**
 * The Pages below a Page whose access follows the Page's policy, as a manager reads them before changing it.
 * `affected` are the Pages the Page governs (RFC-0026 R-2: below it, not under a deeper Page with its own policy),
 * the Page itself excluded; `ownPolicy` are the deeper Pages with their own policy whose subtrees a change leaves
 * alone. `truncated` is true when the region was larger than the read scans, so the counts are lower bounds.
 */
export const PageAccessAffectedPagesSchema = z.object({
  affected: PageAccessAffectedGroupSchema,
  ownPolicy: PageAccessAffectedGroupSchema,
  limit: z.number().int(),
  truncated: z.boolean(),
});
export type PageAccessAffectedPages = z.infer<typeof PageAccessAffectedPagesSchema>;

export const PAGE_ACCESS_ERROR_CODES = [...ADMIN_AUTHORIZATION_ERROR_CODES, 'POLICY_MODEL_REQUIRED', 'ROOT_PAGE_FOLLOWS_DEFAULT'] as const;

/**
 * A refusal of a policy read or write, in the admin authorization envelope. `POLICY_MODEL_REQUIRED` means the
 * deployment still runs legacy authority. `ROOT_PAGE_FOLLOWS_DEFAULT` refuses any write on the top page `/`. A first destructive-confirmation refusal carries `details.digest` and
 * `details.reason`; a replayed refusal carries its code only.
 */
const existingAccessErrorDetails = AdminRoleErrorSchema.shape.error.shape.details.unwrap().extend({
  // A link-claim refusal is only the shape above: one that lost a field must not pass as an ordinary detail.
  reason: z
    .string()
    .refine((reason) => reason !== 'link-claims-retired')
    .optional(),
});

export const PageAccessErrorSchema = z.object({
  error: AdminRoleErrorSchema.shape.error.extend({
    code: z.enum(PAGE_ACCESS_ERROR_CODES),
    details: z.union([LinkClaimRetirementConfirmationSchema, existingAccessErrorDetails]).optional(),
  }),
});
export type PageAccessError = z.infer<typeof PageAccessErrorSchema>;

/**
 * A policy PUT / DELETE made with a token. A token proposes a change as a plan and never writes a policy; the
 * Web session of a Page manager is the only credential that does. Strict so a new field is a contract change.
 */
export const WebApprovalRequiredErrorSchema = z.strictObject({
  error: z.strictObject({
    code: z.literal('WEB_APPROVAL_REQUIRED'),
    message: z.string(),
  }),
});
export type WebApprovalRequiredError = z.infer<typeof WebApprovalRequiredErrorSchema>;

/** The key a share URL of the Page carries (`/<pageId>?access=<accessKey>`). Only a manager of the share reads it. */
export const PageLinkShareKeySchema = z.object({ accessKey: z.string() });
export type PageLinkShareKey = z.infer<typeof PageLinkShareKeySchema>;

/** Who joined the Page through its link: the count, and up to 100 of them in `userId` order. */
export const PageLinkClaimantsSchema = z.object({
  claimantCount: z.number().int(),
  claimants: z.array(z.object({ userId: z.string(), username: z.string(), name: z.string(), deleted: DeletedUserMarkerSchema })),
  claimantsTruncated: z.boolean(),
});
export type PageLinkClaimants = z.infer<typeof PageLinkClaimantsSchema>;

/** `revoked` is false when the user held no claim. */
export const PageLinkClaimRevocationSchema = z.object({ revoked: z.boolean() });
export type PageLinkClaimRevocation = z.infer<typeof PageLinkClaimRevocationSchema>;

export const PageLinkShareErrorSchema = z.object({
  error: z.object({
    code: z.enum(['VALIDATION_ERROR', 'POLICY_MODEL_REQUIRED', 'LINK_SHARE_DISABLED', 'POLICY_REVISION_STALE', 'AUTHORIZATION_OPERATION_IN_PROGRESS']),
    message: z.string(),
  }),
});
export type PageLinkShareError = z.infer<typeof PageLinkShareErrorSchema>;
