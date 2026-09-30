/**
 * `admin.access` — the root policy, the administrators' audit trail, the recovery listing and the explicit
 * authorization sweep.
 *
 * Auth + install: the handler installs `createJwtAdminRequired(crowi)` on `/admin/access/*` and the bare
 * `/admin/access`, so every route is web-session admin only. The root-policy replacement requires an
 * `Idempotency-Key`; the sweep does not (each run is a new sweep, and each operation it resumes keeps its own).
 */
import { createRoute } from '@hono/zod-openapi';

import {
  AdminRootPolicyResultSchema,
  AuthorizationSweepWireSchema,
  ListAuthorizationAuditQuerySchema,
  ListAuthorizationAuditResponseSchema,
  RecoveryReportSchema,
  RootPolicySchema,
  SweepRequestSchema,
  UpdateRootPolicyRequestSchema,
} from '../../schemas/admin/access';
import { AdminAuthorizationPendingSchema, AdminIdempotencyHeaderSchema, AdminRoleErrorSchema } from '../../schemas/admin/roles';
import { AdminRequiredErrorSchema, AuthenticationRequiredErrorSchema, InternalServerErrorSchema } from '../../schemas/common';

const json = <T>(schema: T) => ({ 'application/json': { schema } });

const authResponses = {
  401: { description: 'Authentication required', content: json(AuthenticationRequiredErrorSchema) },
  403: { description: 'Admin web session required', content: json(AdminRequiredErrorSchema) },
  500: { description: 'Internal server error', content: json(InternalServerErrorSchema) },
} as const;

export const getRootPolicyRoute = createRoute({
  method: 'get',
  path: '/admin/access/root-policy',
  tags: ['admin.access'],
  security: [{ bearerAuth: [] }],
  summary: 'The root policy head, healthy or unhealthy, with the captured revision',
  responses: {
    200: { description: 'The root policy head', content: json(RootPolicySchema) },
    404: { description: 'NOT_FOUND', content: json(AdminRoleErrorSchema) },
    409: { description: 'POLICY_SCOPE_MISMATCH', content: json(AdminRoleErrorSchema) },
    ...authResponses,
  },
});

export const updateRootPolicyRoute = createRoute({
  method: 'put',
  path: '/admin/access/root-policy',
  tags: ['admin.access'],
  security: [{ bearerAuth: [] }],
  summary: 'Replace the root policy bindings over the revision the caller read',
  request: { headers: AdminIdempotencyHeaderSchema, body: { content: json(UpdateRootPolicyRequestSchema) } },
  responses: {
    200: { description: 'Published', content: json(AdminRootPolicyResultSchema) },
    202: { description: 'Published and audited; the invalidation is not accepted yet', content: json(AdminAuthorizationPendingSchema) },
    400: { description: 'VALIDATION_ERROR (binding index / code)', content: json(AdminRoleErrorSchema) },
    404: { description: 'NOT_FOUND', content: json(AdminRoleErrorSchema) },
    409: { description: 'Refused; a replayed refusal carries its code only', content: json(AdminRoleErrorSchema) },
    ...authResponses,
  },
});

export const listAuthorizationAuditRoute = createRoute({
  method: 'get',
  path: '/admin/access/audit',
  tags: ['admin.access'],
  security: [{ bearerAuth: [] }],
  summary: 'The authorization audit trail, newest first, optionally for one Role',
  request: { query: ListAuthorizationAuditQuerySchema },
  responses: {
    200: { description: 'One page of audit rows', content: json(ListAuthorizationAuditResponseSchema) },
    400: { description: 'VALIDATION_ERROR', content: json(AdminRoleErrorSchema) },
    ...authResponses,
  },
});

export const getRecoveryReportRoute = createRoute({
  method: 'get',
  path: '/admin/access/recovery',
  tags: ['admin.access'],
  security: [{ bearerAuth: [] }],
  summary: 'What is broken or stuck, by identifier, and who owns repairing it (read-only)',
  responses: {
    200: { description: 'The recovery listing', content: json(RecoveryReportSchema) },
    409: { description: 'POLICY_SCOPE_MISMATCH', content: json(AdminRoleErrorSchema) },
    ...authResponses,
  },
});

export const runAuthorizationSweepRoute = createRoute({
  method: 'post',
  path: '/admin/access/recovery/sweep',
  tags: ['admin.access'],
  security: [{ bearerAuth: [] }],
  summary: 'Run the existing authorization sweep once',
  request: { body: { content: json(SweepRequestSchema), required: false } },
  responses: {
    200: { description: 'The sweep report', content: json(AuthorizationSweepWireSchema) },
    400: { description: 'VALIDATION_ERROR (cursor / batch size)', content: json(AdminRoleErrorSchema) },
    ...authResponses,
  },
});

export const adminAccessRoutes = {
  getRootPolicyRoute,
  updateRootPolicyRoute,
  listAuthorizationAuditRoute,
  getRecoveryReportRoute,
  runAuthorizationSweepRoute,
};
