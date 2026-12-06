/**
 * `access.changePlans` — a permission change proposed as an immutable, evaluated plan: preview a single command,
 * store it as a plan, read the plan's state, and ask for its outcome. A token proposes and reads; approving and
 * running a plan is a Web-session action of another contract.
 *
 * Auth: a page command (`page-policy.*`) needs `page-access:propose` and `pages:read`; a Role or membership command
 * needs `roles:propose` and `roles:read` and an active admin. Which scopes apply depends on the command's kind,
 * so the handler checks them rather than a route-level middleware; a missing scope answers `403 INSUFFICIENT_SCOPE`
 * with `details.requiredScope`. A plan id is visible only to its proposer and to the approver of its execution; anyone
 * else gets the same 404 as an unknown id.
 */
import { createRoute } from '@hono/zod-openapi';

import {
  AccessChangeApplyRequestSchema,
  AccessChangeErrorSchema,
  AccessChangeIdempotencyHeaderSchema,
  AccessChangePlanIdParamSchema,
  AccessChangePlanSchema,
  AccessChangePreviewSchema,
  AccessChangeProposeRequestSchema,
} from '../schemas/access-change-plans';

const json = <T>(schema: T) => ({ 'application/json': { schema } });

const errors = (...entries: [status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 503, description: string][]) =>
  Object.fromEntries(entries.map(([status, description]) => [status, { description, content: json(AccessChangeErrorSchema) }])) as Record<
    400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 503,
    { description: string; content: ReturnType<typeof json<typeof AccessChangeErrorSchema>> }
  >;

const proposeErrors = errors(
  [400, 'VALIDATION_ERROR (request shape, creation key, binding index / code)'],
  [401, 'Authentication required'],
  [403, 'INSUFFICIENT_SCOPE (details.requiredScope) / ADMIN_REQUIRED / PAGE_NOT_GRANTED / a non-active user'],
  [404, 'PAGE_NOT_FOUND / NOT_FOUND: the target is missing or not readable'],
  [409, 'POLICY_MODEL_REQUIRED / ROOT_PAGE_FOLLOWS_DEFAULT / IDEMPOTENCY_KEY_CONFLICT / PLAN_STALE (previewDigest no longer matches)'],
  [413, 'REQUEST_TOO_LARGE'],
  [422, 'NO_ACTIONABLE_MANAGER / IMPACT_INCOMPLETE (details.blockers)'],
  [429, 'RATE_LIMITED / PLAN_LIMIT_EXCEEDED (Retry-After)'],
  [500, 'INTERNAL_ERROR'],
  [503, 'IMPACT_BUSY (Retry-After) / AUTHORIZATION_UNAVAILABLE'],
);

export const previewAccessChangeRoute = createRoute({
  method: 'post',
  path: '/access-change-plans/preview',
  tags: ['access.changePlans'],
  security: [{ bearerAuth: [] }],
  summary: 'Evaluate one permission change without storing it',
  request: { body: { content: json(AccessChangeProposeRequestSchema), required: true } },
  responses: {
    200: {
      description: 'The evaluation. A change that cannot be stored is `approvable: false` with `impact.blockers`',
      content: json(AccessChangePreviewSchema),
    },
    ...proposeErrors,
  },
});

export const createAccessChangePlanRoute = createRoute({
  method: 'post',
  path: '/access-change-plans',
  tags: ['access.changePlans'],
  security: [{ bearerAuth: [] }],
  summary: 'Store one permission change as a plan that waits for a Web approval',
  description:
    "The `Idempotency-Key` is the plan's creation key (16..128 of `A-Za-z0-9_-`). A resend with the same key and request returns the stored plan with `replay: true`. An optional `previewDigest` makes the create fail with `409 PLAN_STALE` if the evaluation changed since the preview.",
  request: { headers: AccessChangeIdempotencyHeaderSchema, body: { content: json(AccessChangeProposeRequestSchema), required: true } },
  responses: {
    201: { description: 'The plan was stored', content: json(AccessChangePlanSchema) },
    200: { description: 'The same request was stored before: that plan, `replay: true`', content: json(AccessChangePlanSchema) },
    ...proposeErrors,
  },
});

const planErrors = errors(
  [400, 'VALIDATION_ERROR (plan id)'],
  [401, 'Authentication required'],
  [403, 'INSUFFICIENT_SCOPE (details.requiredScope) / a non-active user'],
  [404, 'NOT_FOUND: an unknown plan, or a plan the caller has no relation to'],
  [409, 'PLAN_EXPIRED / PLAN_STALE / PLAN_REJECTED / APPROVAL_REQUIRED'],
  [413, 'REQUEST_TOO_LARGE'],
  [429, 'RATE_LIMITED (Retry-After)'],
  [500, 'INTERNAL_ERROR'],
  [503, 'AUTHORIZATION_UNAVAILABLE'],
);

export const getAccessChangePlanRoute = createRoute({
  method: 'get',
  path: '/access-change-plans/{planId}',
  tags: ['access.changePlans'],
  security: [{ bearerAuth: [] }],
  summary: 'Read a plan: its state, execution outcome and, while the reader still holds the right, its evaluation',
  request: { params: AccessChangePlanIdParamSchema },
  responses: {
    200: {
      description: 'The plan as the caller may see it; `details` is `null` once the caller lost the right to see the evaluation',
      content: json(AccessChangePlanSchema),
    },
    ...planErrors,
  },
});

export const applyAccessChangePlanRoute = createRoute({
  method: 'post',
  path: '/access-change-plans/{planId}/apply',
  tags: ['access.changePlans'],
  security: [{ bearerAuth: [] }],
  summary: "Ask for a plan's outcome; this never runs the plan",
  description:
    'A plan waiting for approval answers `409 APPROVAL_REQUIRED` with its Web review URL, an expired one `409 PLAN_EXPIRED`. A plan that is running answers 202 and a finished one 200 with its outcome.',
  request: { params: AccessChangePlanIdParamSchema, body: { content: json(AccessChangeApplyRequestSchema), required: false } },
  responses: {
    200: { description: 'The plan finished (completed or failed)', content: json(AccessChangePlanSchema) },
    202: { description: 'The plan is running', content: json(AccessChangePlanSchema) },
    ...planErrors,
  },
});

export const accessChangePlanRoutes = {
  previewAccessChangeRoute,
  createAccessChangePlanRoute,
  getAccessChangePlanRoute,
  applyAccessChangePlanRoute,
};
