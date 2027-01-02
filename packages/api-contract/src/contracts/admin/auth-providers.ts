/**
 * `admin.auth-providers` — the federated sign-in providers as an administrator sees them, the roles of a
 * provider's group, and applying those roles to every linked user now (RFC-0028).
 *
 * Auth + install: every path sits under `/admin/auth/`, so the `createJwtAdminRequired(crowi)` the
 * `admin.auth` handler installs there covers them (web-session admin only).
 */
import { createRoute } from '@hono/zod-openapi';

import {
  AuthProviderNameParamSchema,
  ExternalDirectoryUnavailableErrorSchema,
  ExternalRolesResponseSchema,
  ListAuthProvidersResponseSchema,
  SyncRunRequestSchema,
  SyncRunResultSchema,
  UpdateAuthProviderRequestSchema,
  AuthProviderSchema,
} from '../../schemas/admin/auth-providers';
import {
  AdminRequiredErrorSchema,
  ApiErrorSchema,
  AuthenticationRequiredErrorSchema,
  InternalServerErrorSchema,
  NotFoundErrorSchema,
  ValidationErrorSchema,
} from '../../schemas/common';

const json = <T>(schema: T) => ({ 'application/json': { schema } });

const authResponses = {
  401: { description: 'Authentication required', content: json(AuthenticationRequiredErrorSchema) },
  403: { description: 'Admin web session required', content: json(AdminRequiredErrorSchema) },
  500: { description: 'Internal server error', content: json(InternalServerErrorSchema) },
} as const;

const unknownProvider = { description: 'NOT_FOUND (no such sign-in provider)', content: json(NotFoundErrorSchema) };

export const listAuthProvidersRoute = createRoute({
  method: 'get',
  path: '/admin/auth/providers',
  tags: ['admin.auth-providers'],
  security: [{ bearerAuth: [] }],
  summary: 'List the registered OAuth 2.0 / OIDC sign-in providers',
  responses: {
    200: { description: 'Providers in name order', content: json(ListAuthProvidersResponseSchema) },
    ...authResponses,
  },
});

export const updateAuthProviderRoute = createRoute({
  method: 'patch',
  path: '/admin/auth/providers/{name}',
  tags: ['admin.auth-providers'],
  security: [{ bearerAuth: [] }],
  summary: 'Switch a sign-in provider on or off',
  description: 'Switching off keeps the client settings and the linked accounts, so switching on again restores sign-in.',
  request: { params: AuthProviderNameParamSchema, body: { content: json(UpdateAuthProviderRequestSchema), required: true } },
  responses: {
    200: { description: 'The provider after the change', content: json(AuthProviderSchema) },
    400: { description: 'VALIDATION_ERROR', content: json(ValidationErrorSchema) },
    404: unknownProvider,
    409: {
      description:
        'WOULD_LOCK_OUT_SELF (you could no longer sign in) or NO_USABLE_PROVIDER (registration is external-only and no provider would be left); nothing was saved',
      content: json(ApiErrorSchema),
    },
    ...authResponses,
  },
});

export const listExternalRolesRoute = createRoute({
  method: 'get',
  path: '/admin/auth/providers/{name}/external-roles',
  tags: ['admin.auth-providers'],
  security: [{ bearerAuth: [] }],
  summary: "List the roles of the provider's group",
  request: { params: AuthProviderNameParamSchema },
  responses: {
    200: { description: 'The roles, or why they could not be read', content: json(ExternalRolesResponseSchema) },
    404: unknownProvider,
    ...authResponses,
  },
});

export const createSyncRunRoute = createRoute({
  method: 'post',
  path: '/admin/auth/providers/{name}/sync-runs',
  tags: ['admin.auth-providers'],
  security: [{ bearerAuth: [] }],
  summary: "Apply the provider's current roles to every linked user",
  request: { params: AuthProviderNameParamSchema, body: { content: json(SyncRunRequestSchema), required: true } },
  responses: {
    200: { description: 'What the run did, and where to continue it', content: json(SyncRunResultSchema) },
    400: { description: 'VALIDATION_ERROR', content: json(ValidationErrorSchema) },
    404: unknownProvider,
    409: { description: 'EXTERNAL_DIRECTORY_UNAVAILABLE (nothing was changed)', content: json(ExternalDirectoryUnavailableErrorSchema) },
    ...authResponses,
  },
});

export const adminAuthProvidersRoutes = {
  listAuthProvidersRoute,
  updateAuthProviderRoute,
  listExternalRolesRoute,
  createSyncRunRoute,
};
