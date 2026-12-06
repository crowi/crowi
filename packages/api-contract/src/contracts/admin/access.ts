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
  RecoveryRepairErrorSchema,
  RecoveryRepairOperationParamSchema,
  RecoveryRepairResultSchema,
  RecoveryReportSchema,
  ResumeRecoveryRepairRequestSchema,
  RootPolicySchema,
  SweepRequestSchema,
  UpdateRootPolicyRequestSchema,
} from '../../schemas/admin/access';
import { AdminAuthorizationPendingSchema, AdminIdempotencyHeaderSchema, AdminRoleErrorSchema } from '../../schemas/admin/roles';
import { AdminRequiredErrorSchema, AuthenticationRequiredErrorSchema, InternalServerErrorSchema } from '../../schemas/common';
import {
  PageCreationCancelledResponseSchema,
  PageCreationConflictErrorSchema,
  PageCreationIdParamSchema,
  PageCreationPendingResponseSchema,
  PageCreationReceiptResponseSchema,
  PageNotFoundErrorSchema,
} from '../../schemas/page';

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

export const resumeAdminPageCreationRoute = createRoute({
  method: 'post',
  path: '/admin/access/creations/{pageId}/resume',
  tags: ['admin.access'],
  security: [{ bearerAuth: [] }],
  summary: "Publish an accepted page creation under its original requester's authority",
  description:
    'For a creation its author cannot resume (a user home, an abandoned request). The publication is decided by the original requester and the scope the creation was accepted under; the administrator does not stand in for either.',
  request: { params: PageCreationIdParamSchema },
  responses: {
    200: { description: 'Published (now, or earlier)', content: json(PageCreationReceiptResponseSchema) },
    202: { description: 'Not published yet', content: json(PageCreationPendingResponseSchema) },
    404: { description: 'No creation with this id, or its requester may not publish it', content: json(PageNotFoundErrorSchema) },
    409: { description: 'CREATION_SCOPE_CHANGED / PATH_CONFLICT / CREATION_CANCELLED', content: json(PageCreationConflictErrorSchema) },
    ...authResponses,
  },
});

export const cancelAdminPageCreationRoute = createRoute({
  method: 'delete',
  path: '/admin/access/creations/{pageId}',
  tags: ['admin.access'],
  security: [{ bearerAuth: [] }],
  summary: 'Cancel an accepted page creation that has not published',
  request: { params: PageCreationIdParamSchema },
  responses: {
    200: { description: 'Cancelled (now, or earlier)', content: json(PageCreationCancelledResponseSchema) },
    404: { description: 'No creation with this id', content: json(PageNotFoundErrorSchema) },
    409: { description: 'CREATION_NOT_CANCELLABLE', content: json(PageCreationConflictErrorSchema) },
    ...authResponses,
  },
});

export const getRecoveryRepairRoute = createRoute({
  method: 'get',
  path: '/admin/access/recovery/operations/{operationId}',
  tags: ['admin.access'],
  security: [{ bearerAuth: [] }],
  summary: 'The stored result of a recovery repair, by operation id (read-only)',
  description:
    'Repairs are applied only by the maintenance CLI (`crowi-admin access-repair`) while every API replica is stopped. This reads the result or progress code a repair stored; it never repairs anything.',
  request: { params: RecoveryRepairOperationParamSchema },
  responses: {
    200: { description: 'The repair finished: repaired, or stopped as REPAIR_INCOMPLETE', content: json(RecoveryRepairResultSchema) },
    202: { description: 'The repair is pending: its obligations, or a maintenance step, are still owed', content: json(RecoveryRepairResultSchema) },
    400: { description: 'VALIDATION_ERROR', content: json(RecoveryRepairErrorSchema) },
    404: { description: 'No recovery repair with this id', content: json(RecoveryRepairErrorSchema) },
    ...authResponses,
  },
});

export const resumeRecoveryRepairRoute = createRoute({
  method: 'post',
  path: '/admin/access/recovery/operations/{operationId}/resume',
  tags: ['admin.access'],
  security: [{ bearerAuth: [] }],
  summary: 'Retry the audit and invalidation a recovery repair still owes for the result it already stored',
  description:
    'Takes a strict empty body. It never runs a domain repair: a repair whose domain work is not finished answers 202 REPAIR_MAINTENANCE_REQUIRED and needs the maintenance CLI.',
  request: { params: RecoveryRepairOperationParamSchema, body: { content: json(ResumeRecoveryRepairRequestSchema), required: true } },
  responses: {
    200: { description: 'The repair finished: repaired, or stopped as REPAIR_INCOMPLETE', content: json(RecoveryRepairResultSchema) },
    202: { description: 'Obligations still pending, or the maintenance CLI is required', content: json(RecoveryRepairResultSchema) },
    400: { description: 'VALIDATION_ERROR', content: json(RecoveryRepairErrorSchema) },
    404: { description: 'No recovery repair with this id', content: json(RecoveryRepairErrorSchema) },
    ...authResponses,
  },
});

export const adminAccessRoutes = {
  resumeAdminPageCreationRoute,
  cancelAdminPageCreationRoute,
  getRootPolicyRoute,
  updateRootPolicyRoute,
  listAuthorizationAuditRoute,
  getRecoveryReportRoute,
  runAuthorizationSweepRoute,
  getRecoveryRepairRoute,
  resumeRecoveryRepairRoute,
};
