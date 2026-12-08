/**
 * `access.roles` — read-only Role routes for an AI agent or an admin's CLI: the Role list, one Role, where it is
 * used, who holds it, and one user's Roles.
 *
 * Auth: the `roles:read` scope, an explicit-only scope that `read` / `write` do not imply, and an active admin
 * (a Web session, PAT or OAuth token). Every route answers `409 POLICY_MODEL_REQUIRED` while the deployment runs
 * legacy authority. These routes never change state; the raw `/admin/roles` routes stay Web-session-only.
 */
import { createRoute, z } from '@hono/zod-openapi';

import {
  AccessCursorQuerySchema,
  AccessRoleIdParamSchema,
  AccessRoleResponseSchema,
  AccessUserIdParamSchema,
  AccessUserRolesResponseSchema,
} from '../schemas/access-roles';
import { ListRoleMembersResponseSchema, ListRolesResponseSchema, RoleUsageResponseSchema } from '../schemas/admin/roles';
import { AdminRequiredErrorSchema, AuthenticationRequiredErrorSchema, InternalServerErrorSchema } from '../schemas/common';
import { InsufficientScopeErrorSchema } from '../schemas/oauth';
import { PageAccessErrorSchema } from '../schemas/page-access';
import { UserNotFoundErrorSchema } from '../schemas/user';

const json = <T>(schema: T) => ({ 'application/json': { schema } });

const commonResponses = {
  400: { description: 'VALIDATION_ERROR (id format, paging range, unknown query key)', content: json(PageAccessErrorSchema) },
  401: { description: 'Authentication required', content: json(AuthenticationRequiredErrorSchema) },
  403: {
    description: 'INSUFFICIENT_SCOPE (roles:read) / ADMIN_REQUIRED (the caller is not an active admin)',
    content: json(z.union([InsufficientScopeErrorSchema, AdminRequiredErrorSchema])),
  },
  500: { description: 'Internal server error', content: json(InternalServerErrorSchema) },
} as const;

const roleErrors = {
  404: { description: 'NOT_FOUND: no such Role', content: json(PageAccessErrorSchema) },
  409: { description: 'ROLE_INACTIVE / POLICY_MODEL_REQUIRED', content: json(PageAccessErrorSchema) },
  ...commonResponses,
} as const;

export const listAccessRolesRoute = createRoute({
  method: 'get',
  path: '/access-roles',
  tags: ['access.roles'],
  security: [{ bearerAuth: [] }],
  summary: 'List active Roles with a display-only member count',
  request: { query: AccessCursorQuerySchema },
  responses: {
    200: { description: 'One page of active Roles; pass `next` as `after` for the following page', content: json(ListRolesResponseSchema) },
    409: { description: 'POLICY_MODEL_REQUIRED', content: json(PageAccessErrorSchema) },
    ...commonResponses,
  },
});

export const getAccessUserRolesRoute = createRoute({
  method: 'get',
  path: '/access-roles/users/{userId}',
  tags: ['access.roles'],
  security: [{ bearerAuth: [] }],
  summary: "A user's explicit Roles and the implicit everyone Role",
  request: { params: AccessUserIdParamSchema },
  responses: {
    200: { description: 'The user’s active explicit Roles, and the everyone Role when one is active', content: json(AccessUserRolesResponseSchema) },
    404: { description: 'USER_NOT_FOUND: the user is missing or not active', content: json(UserNotFoundErrorSchema) },
    409: { description: 'POLICY_MODEL_REQUIRED', content: json(PageAccessErrorSchema) },
    ...commonResponses,
  },
});

export const getAccessRoleRoute = createRoute({
  method: 'get',
  path: '/access-roles/{roleId}',
  tags: ['access.roles'],
  security: [{ bearerAuth: [] }],
  summary: 'One active Role',
  request: { params: AccessRoleIdParamSchema },
  responses: {
    200: { description: 'The Role, without its external keys', content: json(AccessRoleResponseSchema) },
    ...roleErrors,
  },
});

export const getAccessRoleUsageRoute = createRoute({
  method: 'get',
  path: '/access-roles/{roleId}/usage',
  tags: ['access.roles'],
  security: [{ bearerAuth: [] }],
  summary: 'The current policies that name an active Role',
  description: 'An anchor Page path is returned only when the caller may read that Page; otherwise `path` is null.',
  request: { params: AccessRoleIdParamSchema, query: AccessCursorQuerySchema },
  responses: {
    200: { description: 'One page of policies; pass `next` as `after` for the following page', content: json(RoleUsageResponseSchema) },
    ...roleErrors,
  },
});

export const listAccessRoleMembersRoute = createRoute({
  method: 'get',
  path: '/access-roles/{roleId}/members',
  tags: ['access.roles'],
  security: [{ bearerAuth: [] }],
  summary: 'Members of an active Role',
  request: { params: AccessRoleIdParamSchema, query: AccessCursorQuerySchema },
  responses: {
    200: { description: 'One page of members, with a null user for a deleted User', content: json(ListRoleMembersResponseSchema) },
    ...roleErrors,
  },
});

export const accessRoleRoutes = {
  listAccessRolesRoute,
  getAccessUserRolesRoute,
  getAccessRoleRoute,
  getAccessRoleUsageRoute,
  listAccessRoleMembersRoute,
};
