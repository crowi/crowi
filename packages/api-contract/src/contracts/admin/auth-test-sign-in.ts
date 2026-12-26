/**
 * `admin.auth-providers` test sign-in — an administrator tries a provider with their own account and reads
 * what a real sign-in would have done (RFC-0028 §6.1). Nothing is signed in, created or synced.
 *
 * Auth + install: every path sits under `/admin/auth/`, so the `createJwtAdminRequired(crowi)` the
 * `admin.auth` handler installs there covers them (web-session admin only).
 */
import { createRoute } from '@hono/zod-openapi';

import { AuthProviderNameParamSchema } from '../../schemas/admin/auth-providers';
import { AuthTestSignInCodeParamSchema, AuthTestSignInResultSchema, AuthTestSignInStartResponseSchema } from '../../schemas/admin/auth-test-sign-in';
import {
  AdminRequiredErrorSchema,
  ApiErrorSchema,
  AuthenticationRequiredErrorSchema,
  InternalServerErrorSchema,
  NotFoundErrorSchema,
} from '../../schemas/common';

const json = <T>(schema: T) => ({ 'application/json': { schema } });

const errorResponses = {
  401: { description: 'Authentication required', content: json(AuthenticationRequiredErrorSchema) },
  403: { description: 'Admin web session required', content: json(AdminRequiredErrorSchema) },
  500: { description: 'Internal server error', content: json(InternalServerErrorSchema) },
} as const;

export const startAuthTestSignInRoute = createRoute({
  method: 'post',
  path: '/admin/auth/providers/{name}/test-sign-in',
  tags: ['admin.auth-providers'],
  security: [{ bearerAuth: [] }],
  summary: 'Start a test sign-in with the provider',
  request: { params: AuthProviderNameParamSchema },
  responses: {
    200: { description: 'Authorization URL to navigate the browser to. Sets a 300s state cookie.', content: json(AuthTestSignInStartResponseSchema) },
    400: { description: 'The state cookie would be too large', content: json(ApiErrorSchema) },
    404: { description: 'NOT_FOUND (unknown or unconfigured provider)', content: json(NotFoundErrorSchema) },
    ...errorResponses,
  },
});

export const getAuthTestSignInResultRoute = createRoute({
  method: 'get',
  path: '/admin/auth/providers/{name}/test-sign-in/{code}',
  tags: ['admin.auth-providers'],
  security: [{ bearerAuth: [] }],
  summary: 'Read the result of a test sign-in',
  request: { params: AuthTestSignInCodeParamSchema },
  responses: {
    200: { description: 'The result. Readable for 10 minutes, only by the administrator who started the test.', content: json(AuthTestSignInResultSchema) },
    400: { description: 'VALIDATION_ERROR', content: json(ApiErrorSchema) },
    404: { description: 'NOT_FOUND (unknown, expired, or not this session’s result)', content: json(NotFoundErrorSchema) },
    ...errorResponses,
  },
});

export const adminAuthTestSignInRoutes = {
  startAuthTestSignInRoute,
  getAuthTestSignInResultRoute,
};
