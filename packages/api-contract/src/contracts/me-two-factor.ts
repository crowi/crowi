/**
 * The signed-in user's own two-factor settings, under `/me/*`.
 *
 * **Web session via the `Authorization` header only**: PAT, OAuth and cookie
 * credentials are refused. Every state-changing route also requires an allowed
 * `Origin`.
 */
import { createRoute } from '@hono/zod-openapi';

import { AuthenticationRequiredErrorSchema, InternalServerErrorSchema } from '../schemas/common';
import {
  TwoFactorAcknowledgeRequestSchema,
  TwoFactorAcknowledgeResponseSchema,
  TwoFactorBackupCodesResponseSchema,
  TwoFactorDisableRequestSchema,
  TwoFactorDisableResponseSchema,
  TwoFactorFactorRequestSchema,
  TwoFactorSelfServiceErrorSchema,
  TwoFactorSetupConfirmRequestSchema,
  TwoFactorSetupRequestSchema,
  TwoFactorSetupResponseSchema,
  TwoFactorStatusResponseSchema,
} from '../schemas/me-two-factor';

const selfServiceError = (description: string) => ({
  description,
  content: { 'application/json': { schema: TwoFactorSelfServiceErrorSchema } },
});

const authenticationRequired = {
  description: 'Authentication required',
  content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
};

const internalError = {
  description: 'Internal server error',
  content: { 'application/json': { schema: InternalServerErrorSchema } },
};

const commonErrors = {
  400: selfServiceError('Validation failed, or the current password or code is wrong'),
  401: authenticationRequired,
  403: selfServiceError('Not a web session, or the request origin was rejected'),
  409: selfServiceError('The two-factor state does not allow this'),
  500: internalError,
};

const codeCheckingErrors = {
  ...commonErrors,
  429: selfServiceError('Too many verification attempts'),
  503: selfServiceError('Secret encryption is not available'),
};

export const getTwoFactorStatusRoute = createRoute({
  method: 'get',
  path: '/me/two-factor',
  tags: ['me'],
  security: [{ bearerAuth: [] }],
  summary: "The current user's two-factor state",
  responses: {
    200: { description: 'Two-factor state', content: { 'application/json': { schema: TwoFactorStatusResponseSchema } } },
    401: authenticationRequired,
    403: selfServiceError('Not a web session'),
    500: internalError,
  },
});

export const startTwoFactorSetupRoute = createRoute({
  method: 'post',
  path: '/me/two-factor/setup',
  tags: ['me'],
  security: [{ bearerAuth: [] }],
  summary: 'Start enrolling an authenticator app',
  request: { body: { required: true, content: { 'application/json': { schema: TwoFactorSetupRequestSchema } } } },
  responses: {
    200: { description: 'Pending enrollment', content: { 'application/json': { schema: TwoFactorSetupResponseSchema } } },
    ...commonErrors,
    503: selfServiceError('Secret encryption is not available'),
  },
});

export const confirmTwoFactorSetupRoute = createRoute({
  method: 'post',
  path: '/me/two-factor/setup/confirm',
  tags: ['me'],
  security: [{ bearerAuth: [] }],
  summary: 'Turn two-factor authentication on with a code from the enrolled app',
  request: { body: { required: true, content: { 'application/json': { schema: TwoFactorSetupConfirmRequestSchema } } } },
  responses: {
    200: {
      description: 'Enabled; the backup codes (shown once) and a new token pair',
      content: { 'application/json': { schema: TwoFactorBackupCodesResponseSchema } },
    },
    ...codeCheckingErrors,
  },
});

export const acknowledgeBackupCodesRoute = createRoute({
  method: 'post',
  path: '/me/two-factor/backup-codes/acknowledge',
  tags: ['me'],
  security: [{ bearerAuth: [] }],
  summary: 'Record that the backup codes were saved',
  request: { body: { required: true, content: { 'application/json': { schema: TwoFactorAcknowledgeRequestSchema } } } },
  responses: {
    200: { description: 'Whether that set is confirmed', content: { 'application/json': { schema: TwoFactorAcknowledgeResponseSchema } } },
    ...commonErrors,
  },
});

export const regenerateBackupCodesRoute = createRoute({
  method: 'post',
  path: '/me/two-factor/backup-codes/regenerate',
  tags: ['me'],
  security: [{ bearerAuth: [] }],
  summary: 'Replace the backup codes',
  request: { body: { required: true, content: { 'application/json': { schema: TwoFactorFactorRequestSchema } } } },
  responses: {
    200: {
      description: 'The new backup codes (shown once) and a new token pair',
      content: { 'application/json': { schema: TwoFactorBackupCodesResponseSchema } },
    },
    ...codeCheckingErrors,
  },
});

export const disableTwoFactorRoute = createRoute({
  method: 'delete',
  path: '/me/two-factor',
  tags: ['me'],
  security: [{ bearerAuth: [] }],
  summary: 'Turn two-factor authentication off',
  request: { body: { required: true, content: { 'application/json': { schema: TwoFactorDisableRequestSchema } } } },
  responses: {
    200: { description: 'Disabled; sign in again', content: { 'application/json': { schema: TwoFactorDisableResponseSchema } } },
    ...codeCheckingErrors,
  },
});

export const meTwoFactorRoutes = {
  getTwoFactorStatusRoute,
  startTwoFactorSetupRoute,
  confirmTwoFactorSetupRoute,
  acknowledgeBackupCodesRoute,
  regenerateBackupCodesRoute,
  disableTwoFactorRoute,
};
