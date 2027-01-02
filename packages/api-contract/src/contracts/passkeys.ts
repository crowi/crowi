/**
 * Passkey sign-in (`/auth/passkeys/*`, anonymous) and the signed-in user's own
 * passkeys (`/me/passkeys*`, web session via the `Authorization` header only).
 */
import { createRoute, z } from '@hono/zod-openapi';

import { TokenAuthResponseSchema } from '../schemas/auth';
import { AuthenticationRequiredErrorSchema, InternalServerErrorSchema, UserStatusErrorSchema } from '../schemas/common';
import {
  PasskeyCapabilitySchema,
  PasskeyErrorSchema,
  PasskeyIdParamSchema,
  PasskeyMutationResponseSchema,
  PasskeyOptionsRequestSchema,
  PasskeyOptionsResponseSchema,
  PasskeyRegistrationAuthorizeRequestSchema,
  PasskeyRegistrationAuthorizeResponseSchema,
  PasskeyRegistrationCancelRequestSchema,
  PasskeyRegistrationFinishRequestSchema,
  PasskeyRegistrationStartRequestSchema,
  PasskeyRegistrationStartResponseSchema,
  PasskeyRenameRequestSchema,
  PasskeyStatusSchema,
  PasskeySummarySchema,
  PasskeyVerifyRequestSchema,
} from '../schemas/passkeys';

const passkeyError = (description: string) => ({ description, content: { 'application/json': { schema: PasskeyErrorSchema } } });
const jsonBody = <T extends z.ZodType>(schema: T) => ({ body: { required: true, content: { 'application/json': { schema } } } });
const ok = <T extends z.ZodType>(description: string, schema: T) => ({ description, content: { 'application/json': { schema } } });

const anonymousErrors = {
  400: passkeyError('Validation failed'),
  403: passkeyError('The request origin was rejected'),
  413: passkeyError('Request body is too large'),
  429: passkeyError('Too many attempts'),
  503: passkeyError('Passkeys are unavailable'),
};

export const passkeyCapabilityRoute = createRoute({
  method: 'get',
  path: '/auth/passkeys/capability',
  tags: ['auth'],
  summary: 'Whether this wiki can use passkeys',
  responses: { 200: ok('Availability', PasskeyCapabilitySchema) },
});

export const passkeyOptionsRoute = createRoute({
  method: 'post',
  path: '/auth/passkeys/options',
  tags: ['auth'],
  summary: 'Start a passwordless sign-in with a passkey',
  request: jsonBody(PasskeyOptionsRequestSchema),
  responses: { 200: ok('Request options', PasskeyOptionsResponseSchema), ...anonymousErrors },
});

export const passkeyVerifyRoute = createRoute({
  method: 'post',
  path: '/auth/passkeys/verify',
  tags: ['auth'],
  summary: 'Finish a passkey sign-in',
  request: jsonBody(PasskeyVerifyRequestSchema),
  responses: {
    200: ok('Signed in', TokenAuthResponseSchema),
    401: passkeyError('The passkey sign-in failed (one body for every cause)'),
    503: passkeyError('Passkeys are unavailable'),
  },
});

const meErrors = {
  400: passkeyError('Validation or verification failed'),
  401: ok('Authentication required', AuthenticationRequiredErrorSchema),
  403: passkeyError('Not a web session, or the request origin was rejected, or the account is not active'),
  409: passkeyError('The passkey state does not allow this'),
  413: passkeyError('Request body is too large'),
  429: passkeyError('Too many attempts'),
  500: ok('Internal server error', InternalServerErrorSchema),
  503: passkeyError('Passkeys are unavailable'),
};

const secured = { tags: ['me'], security: [{ bearerAuth: [] }] };

export const passkeyStatusRoute = createRoute({
  method: 'get',
  path: '/me/passkeys',
  ...secured,
  summary: "The current user's passkeys",
  responses: {
    200: ok('Passkeys', PasskeyStatusSchema),
    401: ok('Authentication required', AuthenticationRequiredErrorSchema),
    403: ok('Not a web session, the origin was rejected, or the account is not active', z.union([PasskeyErrorSchema, UserStatusErrorSchema])),
    503: passkeyError('Passkeys are unavailable'),
  },
});

export const passkeyRegistrationStartRoute = createRoute({
  method: 'post',
  path: '/me/passkeys/registration/start',
  ...secured,
  summary: 'Start adding a passkey',
  request: jsonBody(PasskeyRegistrationStartRequestSchema),
  responses: { 200: ok('Intent', PasskeyRegistrationStartResponseSchema), ...meErrors },
});

export const passkeyRegistrationAuthorizeRoute = createRoute({
  method: 'post',
  path: '/me/passkeys/registration/authorize',
  ...secured,
  summary: 'Confirm the owner before the browser creates a passkey',
  request: jsonBody(PasskeyRegistrationAuthorizeRequestSchema),
  responses: { 200: ok('Creation options', PasskeyRegistrationAuthorizeResponseSchema), ...meErrors },
});

export const passkeyRegistrationFinishRoute = createRoute({
  method: 'post',
  path: '/me/passkeys/registration/finish',
  ...secured,
  summary: 'Store the passkey the browser created',
  request: jsonBody(PasskeyRegistrationFinishRequestSchema),
  responses: { 200: ok('Added; a new token pair', PasskeyMutationResponseSchema), ...meErrors },
});

export const passkeyRegistrationCancelRoute = createRoute({
  method: 'post',
  path: '/me/passkeys/registration/cancel',
  ...secured,
  summary: 'Give up a registration',
  request: jsonBody(PasskeyRegistrationCancelRequestSchema),
  responses: { 204: { description: 'Released' }, ...meErrors },
});

export const passkeyRenameRoute = createRoute({
  method: 'patch',
  path: '/me/passkeys/{id}',
  ...secured,
  summary: 'Rename a passkey',
  request: { params: PasskeyIdParamSchema, ...jsonBody(PasskeyRenameRequestSchema) },
  responses: { 200: ok('Renamed', PasskeySummarySchema), 404: passkeyError('No such passkey'), ...meErrors },
});

export const passkeyRemoveRoute = createRoute({
  method: 'delete',
  path: '/me/passkeys/{id}',
  ...secured,
  summary: 'Remove a passkey',
  request: { params: PasskeyIdParamSchema },
  responses: { 200: ok('Removed; a new token pair', PasskeyMutationResponseSchema), 404: passkeyError('No such passkey'), ...meErrors },
});

export const passkeyRoutes = {
  passkeyCapabilityRoute,
  passkeyOptionsRoute,
  passkeyVerifyRoute,
  passkeyStatusRoute,
  passkeyRegistrationStartRoute,
  passkeyRegistrationAuthorizeRoute,
  passkeyRegistrationFinishRoute,
  passkeyRegistrationCancelRoute,
  passkeyRenameRoute,
  passkeyRemoveRoute,
};
