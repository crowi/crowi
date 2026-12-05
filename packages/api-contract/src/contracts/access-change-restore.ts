/**
 * `access.changeRestore` — propose the reverse of a page-policy change that a plan completed, as a new plan. A restore
 * is an ordinary plan (impact evaluation, manager guard, Web approval); it is refused while a later change touched the
 * pages the original change re-pointed.
 *
 * Auth: `page-access:propose` and `pages:read`, checked by the handler (a missing scope answers
 * `403 INSUFFICIENT_SCOPE` with `details.requiredScope`). An operation the caller cannot MANAGE the anchor of answers
 * the same 404 as an unknown id.
 */
import { createRoute } from '@hono/zod-openapi';

import {
  AccessChangeErrorSchema,
  AccessChangeIdempotencyHeaderSchema,
  AccessChangePlanSchema,
  AccessChangePreviewSchema,
} from '../schemas/access-change-plans';
import { RestorePolicyRequestSchema } from '../schemas/access-change-restore';

const json = <T>(schema: T) => ({ 'application/json': { schema } });

const errors = (...entries: [status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 503, description: string][]) =>
  Object.fromEntries(entries.map(([status, description]) => [status, { description, content: json(AccessChangeErrorSchema) }])) as Record<
    400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 503,
    { description: string; content: ReturnType<typeof json<typeof AccessChangeErrorSchema>> }
  >;

const restoreErrors = errors(
  [400, 'VALIDATION_ERROR (request shape, operation id, creation key)'],
  [401, 'Authentication required'],
  [403, 'INSUFFICIENT_SCOPE (details.requiredScope) / a non-active user'],
  [404, 'OPERATION_NOT_FOUND: unknown, not a plan-completed policy change, or the caller cannot manage its page'],
  [409, 'POLICY_MODEL_REQUIRED / IDEMPOTENCY_KEY_CONFLICT / RESTORE_CONFLICT (details.blockers) / domain conflict'],
  [413, 'REQUEST_TOO_LARGE'],
  [422, 'RESTORE_UNAVAILABLE (details.blockers) / IMPACT_INCOMPLETE (details.blockers) / NO_ACTIONABLE_MANAGER / validation'],
  [429, 'RATE_LIMITED / PLAN_LIMIT_EXCEEDED (Retry-After)'],
  [500, 'INTERNAL_ERROR'],
  [503, 'IMPACT_BUSY (Retry-After) / AUTHORIZATION_UNAVAILABLE'],
);

export const previewPolicyRestoreRoute = createRoute({
  method: 'post',
  path: '/access-change-plans/restore-policy/preview',
  tags: ['access.changeRestore'],
  security: [{ bearerAuth: [] }],
  summary: 'Evaluate the restore of a completed page-policy change without storing it',
  description: 'Takes no `Idempotency-Key`. A change made to the re-pointed pages since the original change refuses with `409 RESTORE_CONFLICT`.',
  request: { body: { content: json(RestorePolicyRequestSchema), required: true } },
  responses: {
    200: { description: 'The evaluation of the reverse change', content: json(AccessChangePreviewSchema) },
    ...restoreErrors,
  },
});

export const createPolicyRestoreRoute = createRoute({
  method: 'post',
  path: '/access-change-plans/restore-policy',
  tags: ['access.changeRestore'],
  security: [{ bearerAuth: [] }],
  summary: 'Store the restore of a completed page-policy change as a plan that waits for a Web approval',
  description:
    "The `Idempotency-Key` is the plan's creation key (16..128 of `A-Za-z0-9_-`). A resend with the same key and operation returns the stored plan with `replay: true`; the same key with another operation is `409 IDEMPOTENCY_KEY_CONFLICT`.",
  request: { headers: AccessChangeIdempotencyHeaderSchema, body: { content: json(RestorePolicyRequestSchema), required: true } },
  responses: {
    201: { description: 'The plan was stored; its `restoreOfOperationId` is the operation', content: json(AccessChangePlanSchema) },
    200: { description: 'The same request was stored before: that plan, `replay: true`', content: json(AccessChangePlanSchema) },
    ...restoreErrors,
  },
});

export const accessChangeRestoreRoutes = {
  previewPolicyRestoreRoute,
  createPolicyRestoreRoute,
};
