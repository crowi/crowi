/**
 * `admin.roles` — Role administration: the Role list, create / update / delete, members, where a Role is
 * used, and its external identity keys.
 *
 * Auth + install: the handler installs `createJwtAdminRequired(crowi)` on `/admin/roles/*` and the bare
 * `/admin/roles`, so every route is web-session admin only (a PAT or OAuth token is refused even for an admin).
 * Every mutation requires an `Idempotency-Key`.
 */
import { createRoute } from '@hono/zod-openapi';

import {
  AddRoleMemberRequestSchema,
  AdminAuthorizationPendingSchema,
  AdminCursorQuerySchema,
  AdminExternalKeyResultSchema,
  AdminIdempotencyHeaderSchema,
  AdminMembershipResultSchema,
  AdminRoleDeleteResultSchema,
  AdminRoleErrorSchema,
  AdminRoleIdParamSchema,
  AdminRoleMemberParamSchema,
  AdminRoleWriteResultSchema,
  CreateRoleRequestSchema,
  ExternalKeyLabelRequestSchema,
  ExternalKeyLookupResponseSchema,
  ExternalKeyPairSchema,
  ListRoleExternalKeysResponseSchema,
  ListRoleMembersResponseSchema,
  ListRolesResponseSchema,
  RemoveRoleMemberRequestSchema,
  RoleUsageResponseSchema,
  SetExternalKeyRequestSchema,
  UpdateRoleRequestSchema,
} from '../../schemas/admin/roles';
import { AdminRequiredErrorSchema, AuthenticationRequiredErrorSchema, InternalServerErrorSchema } from '../../schemas/common';

const json = <T>(schema: T) => ({ 'application/json': { schema } });

const authResponses = {
  401: { description: 'Authentication required', content: json(AuthenticationRequiredErrorSchema) },
  403: { description: 'Admin web session required', content: json(AdminRequiredErrorSchema) },
  500: { description: 'Internal server error', content: json(InternalServerErrorSchema) },
} as const;

const readErrors = {
  400: { description: 'VALIDATION_ERROR', content: json(AdminRoleErrorSchema) },
  404: { description: 'NOT_FOUND', content: json(AdminRoleErrorSchema) },
  409: { description: 'ROLE_INACTIVE / POLICY_SCOPE_MISMATCH', content: json(AdminRoleErrorSchema) },
  ...authResponses,
} as const;

const mutationErrors = {
  202: {
    description: 'Applied and audited; the invalidation is not accepted yet (AUTHORIZATION_INVALIDATION_PENDING)',
    content: json(AdminAuthorizationPendingSchema),
  },
  400: { description: 'VALIDATION_ERROR', content: json(AdminRoleErrorSchema) },
  404: { description: 'NOT_FOUND', content: json(AdminRoleErrorSchema) },
  409: { description: 'Refused; a replayed refusal carries its code only', content: json(AdminRoleErrorSchema) },
  ...authResponses,
} as const;

export const listRolesRoute = createRoute({
  method: 'get',
  path: '/admin/roles',
  tags: ['admin.roles'],
  security: [{ bearerAuth: [] }],
  summary: 'List active Roles with a display-only member count',
  request: { query: AdminCursorQuerySchema },
  responses: {
    200: { description: 'One page of active Roles', content: json(ListRolesResponseSchema) },
    400: { description: 'VALIDATION_ERROR', content: json(AdminRoleErrorSchema) },
    ...authResponses,
  },
});

export const lookupRoleExternalKeyRoute = createRoute({
  method: 'get',
  path: '/admin/roles/external-key',
  tags: ['admin.roles'],
  security: [{ bearerAuth: [] }],
  summary: 'Which Role an external identity pair maps to right now',
  request: { query: ExternalKeyPairSchema },
  responses: {
    200: { description: 'The current mapping, or null', content: json(ExternalKeyLookupResponseSchema) },
    400: { description: 'VALIDATION_ERROR (field names only)', content: json(AdminRoleErrorSchema) },
    ...authResponses,
  },
});

export const createRoleRoute = createRoute({
  method: 'post',
  path: '/admin/roles',
  tags: ['admin.roles'],
  security: [{ bearerAuth: [] }],
  summary: 'Create a Role',
  request: { headers: AdminIdempotencyHeaderSchema, body: { content: json(CreateRoleRequestSchema) } },
  responses: {
    201: { description: 'Created', content: json(AdminRoleWriteResultSchema) },
    ...mutationErrors,
  },
});

export const updateRoleRoute = createRoute({
  method: 'put',
  path: '/admin/roles/{id}',
  tags: ['admin.roles'],
  security: [{ bearerAuth: [] }],
  summary: 'Rename a Role and / or change its description, color and order',
  request: { params: AdminRoleIdParamSchema, headers: AdminIdempotencyHeaderSchema, body: { content: json(UpdateRoleRequestSchema) } },
  responses: {
    200: { description: 'Updated', content: json(AdminRoleWriteResultSchema) },
    ...mutationErrors,
  },
});

export const deleteRoleRoute = createRoute({
  method: 'delete',
  path: '/admin/roles/{id}',
  tags: ['admin.roles'],
  security: [{ bearerAuth: [] }],
  summary: 'Deactivate a Role (an operation-owned tombstone; no physical delete)',
  request: { params: AdminRoleIdParamSchema, headers: AdminIdempotencyHeaderSchema },
  responses: {
    200: { description: 'Deactivated', content: json(AdminRoleDeleteResultSchema) },
    ...mutationErrors,
  },
});

export const listRoleMembersRoute = createRoute({
  method: 'get',
  path: '/admin/roles/{id}/members',
  tags: ['admin.roles'],
  security: [{ bearerAuth: [] }],
  summary: 'Members of a Role (active or inactive), with a null user for a deleted User',
  request: { params: AdminRoleIdParamSchema, query: AdminCursorQuerySchema },
  responses: {
    200: { description: 'One page of members', content: json(ListRoleMembersResponseSchema) },
    ...readErrors,
  },
});

export const addRoleMemberRoute = createRoute({
  method: 'post',
  path: '/admin/roles/{id}/members',
  tags: ['admin.roles'],
  security: [{ bearerAuth: [] }],
  summary: 'Add one user to an explicit Role',
  request: { params: AdminRoleIdParamSchema, headers: AdminIdempotencyHeaderSchema, body: { content: json(AddRoleMemberRequestSchema) } },
  responses: {
    200: { description: 'Added', content: json(AdminMembershipResultSchema) },
    ...mutationErrors,
  },
});

export const removeRoleMemberRoute = createRoute({
  method: 'delete',
  path: '/admin/roles/{id}/members/{userId}',
  tags: ['admin.roles'],
  security: [{ bearerAuth: [] }],
  summary: 'Remove one user from a Role (a deleted User or an inactive Role included)',
  request: {
    params: AdminRoleMemberParamSchema,
    headers: AdminIdempotencyHeaderSchema,
    body: { content: json(RemoveRoleMemberRequestSchema), required: false },
  },
  responses: {
    200: { description: 'Removed', content: json(AdminMembershipResultSchema) },
    ...mutationErrors,
  },
});

export const getRoleUsageRoute = createRoute({
  method: 'get',
  path: '/admin/roles/{id}/usage',
  tags: ['admin.roles'],
  security: [{ bearerAuth: [] }],
  summary: 'The current policies that name an active Role, with their health',
  request: { params: AdminRoleIdParamSchema, query: AdminCursorQuerySchema },
  responses: {
    200: { description: 'One page of policies', content: json(RoleUsageResponseSchema) },
    ...readErrors,
  },
});

export const listRoleExternalKeysRoute = createRoute({
  method: 'get',
  path: '/admin/roles/{id}/external-keys',
  tags: ['admin.roles'],
  security: [{ bearerAuth: [] }],
  summary: 'The external identity pairs currently mapped to a Role (any status)',
  request: { params: AdminRoleIdParamSchema, query: AdminCursorQuerySchema },
  responses: {
    200: { description: 'One page of mappings', content: json(ListRoleExternalKeysResponseSchema) },
    ...readErrors,
  },
});

export const setRoleExternalKeyRoute = createRoute({
  method: 'put',
  path: '/admin/roles/{id}/external-key',
  tags: ['admin.roles'],
  security: [{ bearerAuth: [] }],
  summary: 'Map an external identity pair to this Role',
  request: { params: AdminRoleIdParamSchema, headers: AdminIdempotencyHeaderSchema, body: { content: json(SetExternalKeyRequestSchema) } },
  responses: {
    200: { description: 'Mapped', content: json(AdminExternalKeyResultSchema) },
    ...mutationErrors,
  },
});

export const updateRoleExternalKeyLabelRoute = createRoute({
  method: 'patch',
  path: '/admin/roles/{id}/external-key',
  tags: ['admin.roles'],
  security: [{ bearerAuth: [] }],
  summary: 'Change or remove the label of a mapping of this Role',
  request: { params: AdminRoleIdParamSchema, headers: AdminIdempotencyHeaderSchema, body: { content: json(ExternalKeyLabelRequestSchema) } },
  responses: {
    200: { description: 'Label changed', content: json(AdminExternalKeyResultSchema) },
    ...mutationErrors,
  },
});

export const unsetRoleExternalKeyRoute = createRoute({
  method: 'delete',
  path: '/admin/roles/{id}/external-key',
  tags: ['admin.roles'],
  security: [{ bearerAuth: [] }],
  summary: 'Remove exactly this pair from this Role',
  request: { params: AdminRoleIdParamSchema, headers: AdminIdempotencyHeaderSchema, body: { content: json(ExternalKeyPairSchema) } },
  responses: {
    200: { description: 'Unmapped', content: json(AdminExternalKeyResultSchema) },
    ...mutationErrors,
  },
});

export const adminRolesRoutes = {
  listRolesRoute,
  lookupRoleExternalKeyRoute,
  createRoleRoute,
  updateRoleRoute,
  deleteRoleRoute,
  listRoleMembersRoute,
  addRoleMemberRoute,
  removeRoleMemberRoute,
  getRoleUsageRoute,
  listRoleExternalKeysRoute,
  setRoleExternalKeyRoute,
  updateRoleExternalKeyLabelRoute,
  unsetRoleExternalKeyRoute,
};
