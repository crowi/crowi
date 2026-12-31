/**
 * `page.access` — a Page's access policy: the summary and the policy any reader may see (a manager edits the
 * policy), the Pages below that follow it, and the requests that set or remove the Page's own policy.
 *
 * Auth: these routes ride on the `/pages/*` JWT apply the revision handler installs. The reads need `pages:read`,
 * the writes `pages:write`. Every read but the summary, and both writes, answer
 * `409 POLICY_MODEL_REQUIRED` while the deployment runs legacy authority. A write needs an `Idempotency-Key`; a
 * resend with the same key answers from the operation it already started.
 */
import { createRoute, z } from '@hono/zod-openapi';

import { AdminIdempotencyHeaderSchema } from '../schemas/admin/roles';
import { AdminRequiredErrorSchema, AuthenticationRequiredErrorSchema, InternalServerErrorSchema } from '../schemas/common';
import { InsufficientScopeErrorSchema } from '../schemas/oauth';
import { PageNotFoundErrorSchema, PageNotGrantedErrorSchema } from '../schemas/page';
import { UserNotFoundErrorSchema } from '../schemas/user';
import {
  PageAccessAffectedPagesSchema,
  PageAccessCheckQuerySchema,
  PageAccessCheckSchema,
  PageAccessErrorSchema,
  PageAccessMutationResultSchema,
  PageAccessOperationProgressSchema,
  PageAccessPendingSchema,
  PageAccessPolicySchema,
  PageAccessSummarySchema,
  PageLinkClaimantsSchema,
  PageLinkClaimRevocationSchema,
  PageLinkShareErrorSchema,
  PageLinkShareKeySchema,
  RemovePageAccessPolicyRequestSchema,
  ReplacePageAccessPolicyRequestSchema,
  WebApprovalRequiredErrorSchema,
} from '../schemas/page-access';

const json = <T>(schema: T) => ({ 'application/json': { schema } });

const PageAccessParamSchema = z.object({ pageId: z.string().regex(/^[0-9a-f]{24}$/) });

/** `Prefer: respond-async` lets a write answer before the change has finished. */
const PageAccessWriteHeaderSchema = AdminIdempotencyHeaderSchema.extend({ prefer: z.string().optional() });

const readResponses = {
  400: { description: 'VALIDATION_ERROR (page id)', content: json(PageAccessErrorSchema) },
  401: { description: 'Authentication required', content: json(AuthenticationRequiredErrorSchema) },
  404: {
    description: 'PAGE_NOT_FOUND: missing, a redirect, not readable, in transition, or its policy cannot be verified',
    content: json(PageNotFoundErrorSchema),
  },
  500: { description: 'Internal server error', content: json(InternalServerErrorSchema) },
} as const;

const writeResponses = {
  202: {
    description:
      'Accepted and not finished yet: `AUTHORIZATION_INVALIDATION_PENDING` (resend with the same key to learn how it ended) or, only with `Prefer: respond-async`, `AUTHORIZATION_OPERATION_RUNNING` (read the operation progress)',
    content: json(PageAccessPendingSchema),
  },
  400: { description: 'VALIDATION_ERROR (request shape, idempotency key, binding index / code)', content: json(PageAccessErrorSchema) },
  401: { description: 'Authentication required', content: json(AuthenticationRequiredErrorSchema) },
  403: {
    description:
      'WEB_APPROVAL_REQUIRED (any OAuth / PAT credential; a token proposes the change as an access-change plan) / PAGE_NOT_GRANTED (the caller may read the Page but not manage it) / INSUFFICIENT_SCOPE',
    content: json(z.union([WebApprovalRequiredErrorSchema, PageNotGrantedErrorSchema, InsufficientScopeErrorSchema])),
  },
  404: { description: 'PAGE_NOT_FOUND: missing, a redirect, not readable or in transition', content: json(PageNotFoundErrorSchema) },
  409: {
    description:
      'POLICY_MODEL_REQUIRED / ROOT_PAGE_FOLLOWS_DEFAULT (any write on the top page `/`) / POLICY_REVISION_STALE / DESTRUCTIVE_CONFIRMATION_REQUIRED (details.digest / reason on a first refusal; reason link-claims-retired also carries linkClaimantCount and linkShareRevoked, and is confirmed with confirmationDigest or linkClaimConfirmationDigest) / AUTHORIZATION_OPERATION_IN_PROGRESS / IDEMPOTENCY_KEY_CONFLICT / a replayed refusal by its code only',
    content: json(PageAccessErrorSchema),
  },
  500: { description: 'Internal server error', content: json(InternalServerErrorSchema) },
} as const;

export const getPageAccessSummaryRoute = createRoute({
  method: 'get',
  path: '/pages/{pageId}/access/summary',
  tags: ['page.access'],
  security: [{ bearerAuth: [] }],
  summary: "The caller's level on a Page, whether it has its own policy, and where it inherits from",
  request: { params: PageAccessParamSchema },
  responses: {
    200: { description: 'The summary; every RBAC field is null under legacy authority', content: json(PageAccessSummarySchema) },
    403: { description: 'INSUFFICIENT_SCOPE', content: json(InsufficientScopeErrorSchema) },
    409: { description: 'POLICY_REVISION_STALE: the policy changed while it was read', content: json(PageAccessErrorSchema) },
    ...readResponses,
  },
});

export const getPageAccessPolicyRoute = createRoute({
  method: 'get',
  path: '/pages/{pageId}/access/policy',
  tags: ['page.access'],
  security: [{ bearerAuth: [] }],
  summary: 'Who holds which level on a Page and, for its manager, the revision to edit and the policy a removal would land on',
  request: { params: PageAccessParamSchema },
  responses: {
    200: {
      description:
        "The captured policy, to any reader of the Page. A manager gets the `view: 'manager'` variant, which adds the fields only an edit uses (`expectedRevision`, `inheritedPolicy`); every other reader gets the `view: 'reader'` variant, which omits them",
      content: json(PageAccessPolicySchema),
    },
    403: { description: 'INSUFFICIENT_SCOPE', content: json(InsufficientScopeErrorSchema) },
    409: { description: 'POLICY_MODEL_REQUIRED / POLICY_REVISION_STALE', content: json(PageAccessErrorSchema) },
    ...readResponses,
  },
});

export const getPageAccessAffectedPagesRoute = createRoute({
  method: 'get',
  path: '/pages/{pageId}/access/affected',
  tags: ['page.access'],
  security: [{ bearerAuth: [] }],
  summary: "The Pages below a Page whose access follows the Page's policy, and the deeper Pages that hold their own",
  request: { params: PageAccessParamSchema },
  responses: {
    200: { description: 'The affected Pages the caller may read, with counts of every affected Page', content: json(PageAccessAffectedPagesSchema) },
    403: {
      description: 'PAGE_NOT_GRANTED (readable, not manageable) / INSUFFICIENT_SCOPE',
      content: json(z.union([PageNotGrantedErrorSchema, InsufficientScopeErrorSchema])),
    },
    409: { description: 'POLICY_MODEL_REQUIRED', content: json(PageAccessErrorSchema) },
    ...readResponses,
  },
});

export const checkPageAccessRoute = createRoute({
  method: 'get',
  path: '/pages/{pageId}/access/check',
  tags: ['page.access'],
  security: [{ bearerAuth: [] }],
  summary: "A user's effective level on a Page, as the caller's own view of the Page explains it",
  description:
    "Without `userId` (or with the caller's own id) it answers the caller's level. For another user it needs the `roles:read` scope and an active admin, and evaluates that user's current state without impersonating them; `none` is a valid 200 result. The caller must be able to read the Page (otherwise 404), and the ancestor path in `inheritedFrom` is shown only when the caller may read it. The evaluation is pinned to the snapshot the caller read; a change in between answers 409 POLICY_REVISION_STALE.",
  request: { params: PageAccessParamSchema, query: PageAccessCheckQuerySchema },
  responses: {
    ...readResponses,
    200: { description: "The target user's effective level", content: json(PageAccessCheckSchema) },
    403: {
      description: 'INSUFFICIENT_SCOPE (pages:read, or roles:read for another user) / ADMIN_REQUIRED (another user, caller is not an admin)',
      content: json(z.union([InsufficientScopeErrorSchema, AdminRequiredErrorSchema])),
    },
    404: {
      description:
        'PAGE_NOT_FOUND: missing, a redirect, not readable by the caller, in transition, or its policy cannot be verified / USER_NOT_FOUND: the target user is missing or not active',
      content: json(z.union([PageNotFoundErrorSchema, UserNotFoundErrorSchema])),
    },
    409: { description: 'POLICY_MODEL_REQUIRED / POLICY_REVISION_STALE', content: json(PageAccessErrorSchema) },
  },
});

export const replacePageAccessPolicyRoute = createRoute({
  method: 'put',
  path: '/pages/{pageId}/access/policy',
  tags: ['page.access'],
  security: [{ bearerAuth: [] }],
  summary: "Install, reinstall or replace the Page's own policy over the state the caller read",
  request: {
    params: PageAccessParamSchema,
    headers: PageAccessWriteHeaderSchema,
    body: { content: json(ReplacePageAccessPolicyRequestSchema), required: true },
  },
  responses: {
    200: { description: "The operation's own result", content: json(PageAccessMutationResultSchema) },
    ...writeResponses,
  },
});

export const removePageAccessPolicyRoute = createRoute({
  method: 'delete',
  path: '/pages/{pageId}/access/policy',
  tags: ['page.access'],
  security: [{ bearerAuth: [] }],
  summary: "Remove the Page's own policy onto the inherited policy the caller reviewed",
  request: {
    params: PageAccessParamSchema,
    headers: PageAccessWriteHeaderSchema,
    body: { content: json(RemovePageAccessPolicyRequestSchema), required: true },
  },
  responses: {
    200: { description: "The operation's own result: the inherited policy the Page now uses", content: json(PageAccessMutationResultSchema) },
    ...writeResponses,
  },
});

export const getPageAccessOperationRoute = createRoute({
  method: 'get',
  path: '/pages/access-operations/{operationId}',
  tags: ['page.access'],
  security: [{ bearerAuth: [] }],
  summary: "The progress of one of the caller's own page policy changes or moves (Web session only)",
  request: { params: z.object({ operationId: z.string().regex(/^[0-9a-f]{24}$/) }) },
  responses: {
    200: { description: 'Where the change stands', content: json(PageAccessOperationProgressSchema) },
    400: { description: 'VALIDATION_ERROR (operation id)', content: json(PageAccessErrorSchema) },
    401: { description: 'Authentication required', content: json(AuthenticationRequiredErrorSchema) },
    403: {
      description: 'WEB_APPROVAL_REQUIRED (any OAuth / PAT credential) / INSUFFICIENT_SCOPE',
      content: json(z.union([WebApprovalRequiredErrorSchema, InsufficientScopeErrorSchema])),
    },
    404: {
      description: 'NOT_FOUND: an unknown operation, one of another user, or one that is neither a page policy change nor a move, trash, restore or delete',
      content: json(PageAccessErrorSchema),
    },
    500: { description: 'Internal server error', content: json(InternalServerErrorSchema) },
  },
});

const linkShareResponses = {
  400: { description: 'VALIDATION_ERROR (page id)', content: json(PageLinkShareErrorSchema) },
  401: { description: 'Authentication required', content: json(AuthenticationRequiredErrorSchema) },
  403: {
    description:
      'WEB_APPROVAL_REQUIRED (any OAuth / PAT credential) / PAGE_NOT_GRANTED (the caller may read the Page but not manage its share) / INSUFFICIENT_SCOPE',
    content: json(z.union([WebApprovalRequiredErrorSchema, PageNotGrantedErrorSchema, InsufficientScopeErrorSchema])),
  },
  404: { description: 'PAGE_NOT_FOUND: missing, a redirect, not readable or in transition', content: json(PageNotFoundErrorSchema) },
  500: { description: 'Internal server error', content: json(InternalServerErrorSchema) },
} as const;

export const getPageLinkShareRoute = createRoute({
  method: 'get',
  path: '/pages/{pageId}/access/link-share',
  tags: ['page.access'],
  security: [{ bearerAuth: [] }],
  summary: "The access key of the Page's share URL, for a manager of the share on a Web session",
  request: { params: PageAccessParamSchema },
  responses: {
    200: { description: 'The key', content: json(PageLinkShareKeySchema) },
    409: { description: 'LINK_SHARE_DISABLED: the Page does not share by link / POLICY_REVISION_STALE', content: json(PageLinkShareErrorSchema) },
    ...linkShareResponses,
  },
});

export const regeneratePageLinkShareRoute = createRoute({
  method: 'post',
  path: '/pages/{pageId}/access/link-share/regenerate',
  tags: ['page.access'],
  security: [{ bearerAuth: [] }],
  summary: 'Replace the access key, so the URLs handed out before stop admitting new people',
  request: { params: PageAccessParamSchema },
  responses: {
    200: { description: 'The new key', content: json(PageLinkShareKeySchema) },
    409: { description: 'LINK_SHARE_DISABLED: the Page does not share by link / POLICY_REVISION_STALE', content: json(PageLinkShareErrorSchema) },
    ...linkShareResponses,
  },
});

export const getPageLinkClaimantsRoute = createRoute({
  method: 'get',
  path: '/pages/{pageId}/access/link-share/claims',
  tags: ['page.access'],
  security: [{ bearerAuth: [] }],
  summary: 'The people who joined the Page through its link',
  request: { params: PageAccessParamSchema },
  responses: {
    200: { description: 'The count and up to 100 claimants', content: json(PageLinkClaimantsSchema) },
    409: { description: 'POLICY_MODEL_REQUIRED / POLICY_REVISION_STALE', content: json(PageLinkShareErrorSchema) },
    ...linkShareResponses,
  },
});

export const revokePageLinkClaimRoute = createRoute({
  method: 'delete',
  path: '/pages/{pageId}/access/link-share/claims/{userId}',
  tags: ['page.access'],
  security: [{ bearerAuth: [] }],
  summary: "Remove one person's link claim on the Page",
  request: { params: PageAccessParamSchema.extend({ userId: z.string().regex(/^[0-9a-f]{24}$/) }) },
  responses: {
    200: { description: 'Whether a claim was removed', content: json(PageLinkClaimRevocationSchema) },
    409: {
      description: 'POLICY_MODEL_REQUIRED / POLICY_REVISION_STALE / AUTHORIZATION_OPERATION_IN_PROGRESS: the claim could not be removed yet',
      content: json(PageLinkShareErrorSchema),
    },
    ...linkShareResponses,
  },
});

export const pageAccessRoutes = {
  getPageLinkShareRoute,
  regeneratePageLinkShareRoute,
  getPageLinkClaimantsRoute,
  revokePageLinkClaimRoute,
  getPageAccessSummaryRoute,
  getPageAccessPolicyRoute,
  getPageAccessAffectedPagesRoute,
  checkPageAccessRoute,
  replacePageAccessPolicyRoute,
  removePageAccessPolicyRoute,
  getPageAccessOperationRoute,
};
