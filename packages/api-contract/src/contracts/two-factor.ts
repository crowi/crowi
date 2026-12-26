/**
 * Public second-factor verification.
 *
 *   POST /auth/two-factor/verify — exchange a pending challenge plus a code for login tokens
 *
 * The challenge token in the body and the browser-bound cookie set with the
 * 202 response are the credential; no JWT is involved.
 */
import { createRoute, z } from '@hono/zod-openapi';

import { SignInMethodRequiredResponseSchema, TokenAuthResponseSchema } from '../schemas/auth';
import { InternalServerErrorSchema, ValidationErrorSchema } from '../schemas/common';
import { AuthRequestRejectedErrorSchema, TwoFactorInvalidErrorSchema, TwoFactorVerifyRequestSchema } from '../schemas/two-factor';

export const twoFactorVerifyRoute = createRoute({
  method: 'post',
  path: '/auth/two-factor/verify',
  tags: ['twoFactor'],
  summary: 'Complete a two-factor sign-in challenge',
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: TwoFactorVerifyRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'Second factor accepted; signed in, or (signInMethodRequired) done without a session',
      content: { 'application/json': { schema: z.union([TokenAuthResponseSchema, SignInMethodRequiredResponseSchema]) } },
    },
    400: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ValidationErrorSchema } },
    },
    401: {
      description: 'The verification code was not accepted',
      content: { 'application/json': { schema: TwoFactorInvalidErrorSchema } },
    },
    403: {
      description: 'The request was rejected (Origin or Content-Type)',
      content: { 'application/json': { schema: AuthRequestRejectedErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const twoFactorRoutes = {
  twoFactorVerifyRoute,
};
