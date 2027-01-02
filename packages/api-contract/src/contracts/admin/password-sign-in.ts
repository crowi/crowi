/**
 * `admin.password-sign-in` — whether only administrators may sign in with a password.
 * Mounted under `/admin/auth/*`, so the handler's admin guard for that prefix covers it.
 */
import { createRoute } from '@hono/zod-openapi';

import { PasswordSignInStatusResponseSchema, UpdatePasswordSignInRequestSchema } from '../../schemas/admin/password-sign-in';
import {
  AdminRequiredErrorSchema,
  ApiErrorSchema,
  AuthenticationRequiredErrorSchema,
  InternalServerErrorSchema,
  ValidationErrorSchema,
} from '../../schemas/common';

const commonResponses = {
  401: { description: 'Authentication required', content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } } },
  403: { description: 'Admin permission required', content: { 'application/json': { schema: AdminRequiredErrorSchema } } },
  500: { description: 'Internal server error', content: { 'application/json': { schema: InternalServerErrorSchema } } },
};

export const getPasswordSignInRoute = createRoute({
  method: 'get',
  path: '/admin/auth/password-sign-in',
  tags: ['admin.auth'],
  security: [{ bearerAuth: [] }],
  summary: 'Who may sign in with a password, and what limiting it to administrators needs',
  responses: {
    200: { description: 'The setting and its conditions', content: { 'application/json': { schema: PasswordSignInStatusResponseSchema } } },
    ...commonResponses,
  },
});

export const updatePasswordSignInRoute = createRoute({
  method: 'put',
  path: '/admin/auth/password-sign-in',
  tags: ['admin.auth'],
  security: [{ bearerAuth: [] }],
  summary: 'Limit password sign-in to administrators, or open it to everyone',
  request: { body: { required: true, content: { 'application/json': { schema: UpdatePasswordSignInRequestSchema } } } },
  responses: {
    200: { description: 'The setting after the change', content: { 'application/json': { schema: PasswordSignInStatusResponseSchema } } },
    400: { description: 'Validation failed', content: { 'application/json': { schema: ValidationErrorSchema } } },
    409: {
      description: 'NO_USABLE_SIGN_IN_METHOD or ADMIN_PASSWORD_REQUIRED; nothing was saved',
      content: { 'application/json': { schema: ApiErrorSchema } },
    },
    ...commonResponses,
  },
});

export const adminPasswordSignInRoutes = {
  getPasswordSignInRoute,
  updatePasswordSignInRoute,
};

export type { PasswordSignInScope, PasswordSignInStatusResponse, UpdatePasswordSignInRequest } from '../../schemas/admin/password-sign-in';
