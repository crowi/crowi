/**
 * RFC-0006 Phase 4 Batch 9 — `admin.security` sub-contract ported to
 * `@hono/zod-openapi` route definitions.
 *
 *   GET /admin/security  — read the `security:*` settings
 *   PUT /admin/security  — persist the fields that are present
 *
 * Auth + install:
 *   - The handler installs `createJwtAdminRequired(crowi)` broadly on
 *     `/admin/security/*` plus the bare `/admin/security` path.
 */
import { createRoute } from '@hono/zod-openapi';

import {
  GetSecuritySettingsResponseSchema,
  TwoFactorRequirementErrorSchema,
  TwoFactorRequirementResponseSchema,
  UpdateSecuritySettingsRequestSchema,
  UpdateSecuritySettingsResponseSchema,
  UpdateTwoFactorRequirementRequestSchema,
} from '../../schemas/admin/security';
import {
  AdminRequiredErrorSchema,
  ApiErrorSchema,
  AuthenticationRequiredErrorSchema,
  InternalServerErrorSchema,
  ValidationErrorSchema,
} from '../../schemas/common';

export const getSecuritySettingsRoute = createRoute({
  method: 'get',
  path: '/admin/security',
  tags: ['admin.security'],
  security: [{ bearerAuth: [] }],
  summary: 'Get the current security:* settings',
  responses: {
    200: {
      description: 'Current security settings',
      content: { 'application/json': { schema: GetSecuritySettingsResponseSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Admin permission required',
      content: { 'application/json': { schema: AdminRequiredErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const updateSecuritySettingsRoute = createRoute({
  method: 'put',
  path: '/admin/security',
  tags: ['admin.security'],
  security: [{ bearerAuth: [] }],
  summary: 'Partially update security:* settings',
  description:
    'Writes only the fields present in the body; an omitted field keeps its stored value. `{}` is a no-op 200. The saves run in order (linkCardEnabled, registrationMode / registrationWhiteList / registrationMethods, htmlSanitizationEnabled, trustedProxyCidrs) and are not transactional: a 500 may leave earlier fields saved.',
  request: {
    body: {
      content: { 'application/json': { schema: UpdateSecuritySettingsRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'Updated settings (re-read from in-memory cache)',
      content: { 'application/json': { schema: UpdateSecuritySettingsResponseSchema } },
    },
    400: {
      description: 'Validation failed (an entry of trustedProxyCidrs is not an IP address or CIDR)',
      content: { 'application/json': { schema: ValidationErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Admin permission required',
      content: { 'application/json': { schema: AdminRequiredErrorSchema } },
    },
    409: {
      description:
        'NO_USABLE_PROVIDER (registrationMethods external-only needs a usable sign-in provider) or PASSWORD_SIGN_IN_ADMINS_ONLY (registrationMethods must stay external-only while password sign-in is for administrators only); nothing was saved',
      content: { 'application/json': { schema: ApiErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

const requirementError = (description: string) => ({
  description,
  content: { 'application/json': { schema: TwoFactorRequirementErrorSchema } },
});

const requirementResponses = {
  401: { description: 'Authentication required', content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } } },
  403: requirementError('Admin permission required, two-factor setup is required, or the request origin was rejected'),
  500: { description: 'Internal server error', content: { 'application/json': { schema: InternalServerErrorSchema } } },
};

export const getTwoFactorRequirementRoute = createRoute({
  method: 'get',
  path: '/admin/security/two-factor-requirement',
  tags: ['admin.security'],
  security: [{ bearerAuth: [] }],
  summary: 'Whether two-step verification is required, and what turning it on needs',
  responses: {
    200: { description: 'The requirement', content: { 'application/json': { schema: TwoFactorRequirementResponseSchema } } },
    ...requirementResponses,
  },
});

export const updateTwoFactorRequirementRoute = createRoute({
  method: 'put',
  path: '/admin/security/two-factor-requirement',
  tags: ['admin.security'],
  security: [{ bearerAuth: [] }],
  summary: 'Require two-step verification for password sign-ins, or stop requiring it',
  request: { body: { required: true, content: { 'application/json': { schema: UpdateTwoFactorRequirementRequestSchema } } } },
  responses: {
    200: { description: 'The requirement after the change', content: { 'application/json': { schema: TwoFactorRequirementResponseSchema } } },
    400: { description: 'Validation failed', content: { 'application/json': { schema: ValidationErrorSchema } } },
    409: requirementError('A condition for turning it on is not met, or the sign-in cookie did not come back; nothing was saved'),
    ...requirementResponses,
  },
});

export const adminSecurityRoutes = {
  getSecuritySettingsRoute,
  updateSecuritySettingsRoute,
  getTwoFactorRequirementRoute,
  updateTwoFactorRequirementRoute,
};

export type {
  GetSecuritySettingsResponse,
  RegistrationMethods,
  RegistrationMode,
  SecuritySettings,
  TwoFactorRequirementConditions,
  TwoFactorRequirementResponse,
  UpdateSecuritySettingsRequest,
  UpdateSecuritySettingsResponse,
  UpdateTwoFactorRequirementRequest,
} from '../../schemas/admin/security';
