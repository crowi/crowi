/**
 * `access.changeApproval` — the Web-session side of a permission-change plan: re-evaluate it for the approver
 * (review), approve it and run it through the existing command (approve / resume), or reject it. A token calls none
 * of these: every route answers `403 WEB_APPROVAL_REQUIRED` unless the caller holds a Web session.
 *
 * Auth: Web session only. A plan is visible to its proposer, to the approver of its execution and to a Web reviewer
 * who holds the right to manage the target now; anyone else gets the same 404 as an unknown id.
 */
import { createRoute, z } from '@hono/zod-openapi';

import {
  AccessChangeApprovalRequestSchema,
  AccessChangeEmptyRequestSchema,
  AccessChangeRejectRequestSchema,
  AccessChangeRejectionSchema,
  AccessChangeReviewSchema,
} from '../schemas/access-change-approval';
import { AccessChangeErrorSchema, AccessChangePlanIdParamSchema, AccessChangePlanSchema } from '../schemas/access-change-plans';

const json = <T>(schema: T) => ({ 'application/json': { schema } });

/** `Prefer: respond-async` lets an approval or a retry answer with the running plan before it has finished. */
const ExecutionHeaderSchema = z.object({ prefer: z.string().optional() });

const errors = (...entries: [status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 503, description: string][]) =>
  Object.fromEntries(entries.map(([status, description]) => [status, { description, content: json(AccessChangeErrorSchema) }])) as Record<
    400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 503,
    { description: string; content: ReturnType<typeof json<typeof AccessChangeErrorSchema>> }
  >;

const common = [
  [400, 'VALIDATION_ERROR (plan id, request shape)'],
  [401, 'Authentication required'],
  [403, 'WEB_APPROVAL_REQUIRED (not a Web session) / a non-active user'],
  [404, 'NOT_FOUND: an unknown plan, or a plan the caller has no relation to'],
  [413, 'REQUEST_TOO_LARGE'],
  [429, 'RATE_LIMITED (Retry-After)'],
  [500, 'INTERNAL_ERROR'],
] as [400 | 401 | 403 | 404 | 413 | 429 | 500, string][];

const reviewErrors = errors(
  ...common,
  [409, 'PLAN_EXPIRED / PLAN_STALE (the evaluation changed or a restore source conflicts) / PLAN_REJECTED'],
  [422, 'NO_ACTIONABLE_MANAGER / IMPACT_INCOMPLETE (details.blockers)'],
  [503, 'IMPACT_BUSY (Retry-After) / AUTHORIZATION_UNAVAILABLE'],
);

const approveErrors = errors(
  ...common,
  [
    409,
    'REVIEW_STALE / PLAN_STALE / PLAN_EXPIRED / PLAN_REJECTED / AUTHORIZATION_OPERATION_IN_PROGRESS (a page topology operation is running) / DESTRUCTIVE_CONFIRMATION_REQUIRED (details.reason link-claims-retired with digest, linkClaimantCount and linkShareRevoked; resend with linkClaimConfirmationDigest)',
  ],
  [422, 'NO_CHANGES / NO_ACTIONABLE_MANAGER / IMPACT_INCOMPLETE (details.blockers)'],
  [503, 'IMPACT_BUSY (Retry-After) / AUTHORIZATION_UNAVAILABLE'],
);

const resumeErrors = errors(
  ...common,
  [409, 'AUTHORIZATION_OPERATION_IN_PROGRESS / PLAN_EXPIRED / PLAN_REJECTED / PLAN_STALE'],
  [503, 'AUTHORIZATION_UNAVAILABLE'],
);

const rejectErrors = errors(
  ...common,
  [409, 'PLAN_EXPIRED / PLAN_STALE / PLAN_REJECTED / the plan is already executing or finished'],
  [503, 'AUTHORIZATION_UNAVAILABLE'],
);

export const reviewAccessChangePlanRoute = createRoute({
  method: 'post',
  path: '/access-change-plans/{planId}/review',
  tags: ['access.changeApproval'],
  security: [{ bearerAuth: [] }],
  summary: 'Re-evaluate a plan for the current approver and store it as the latest review',
  request: { params: AccessChangePlanIdParamSchema, body: { content: json(AccessChangeEmptyRequestSchema), required: false } },
  responses: {
    200: { description: 'The re-evaluation and the acknowledgements an approval must carry', content: json(AccessChangeReviewSchema) },
    ...reviewErrors,
  },
});

export const approveAccessChangePlanRoute = createRoute({
  method: 'post',
  path: '/access-change-plans/{planId}/approve',
  tags: ['access.changeApproval'],
  security: [{ bearerAuth: [] }],
  summary: 'Approve a reviewed plan and run it through the existing command',
  description:
    'The body names the proposal digest, the review it saw and the exact set of acknowledgements that review required. Execution is fixed by a single compare-and-set, so a second approval returns the stored execution.',
  request: {
    params: AccessChangePlanIdParamSchema,
    headers: ExecutionHeaderSchema,
    body: { content: json(AccessChangeApprovalRequestSchema), required: true },
  },
  responses: {
    200: { description: 'The plan finished (completed or failed)', content: json(AccessChangePlanSchema) },
    202: { description: 'The plan is running or waiting for a retry', content: json(AccessChangePlanSchema) },
    ...approveErrors,
  },
});

export const resumeAccessChangePlanRoute = createRoute({
  method: 'post',
  path: '/access-change-plans/{planId}/resume',
  tags: ['access.changeApproval'],
  security: [{ bearerAuth: [] }],
  summary: "Continue an approved plan's execution; only the approver of the stored execution may",
  request: {
    params: AccessChangePlanIdParamSchema,
    headers: ExecutionHeaderSchema,
    body: { content: json(AccessChangeEmptyRequestSchema), required: false },
  },
  responses: {
    200: { description: 'The plan finished (completed or failed)', content: json(AccessChangePlanSchema) },
    202: { description: 'The plan is running or waiting for a retry', content: json(AccessChangePlanSchema) },
    ...resumeErrors,
  },
});

export const rejectAccessChangePlanRoute = createRoute({
  method: 'post',
  path: '/access-change-plans/{planId}/reject',
  tags: ['access.changeApproval'],
  security: [{ bearerAuth: [] }],
  summary: 'Reject a plan that has not been approved',
  request: { params: AccessChangePlanIdParamSchema, body: { content: json(AccessChangeRejectRequestSchema), required: true } },
  responses: {
    200: { description: 'The plan is rejected', content: json(AccessChangeRejectionSchema) },
    ...rejectErrors,
  },
});

export const accessChangeApprovalRoutes = {
  reviewAccessChangePlanRoute,
  approveAccessChangePlanRoute,
  resumeAccessChangePlanRoute,
  rejectAccessChangePlanRoute,
};
