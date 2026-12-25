/**
 * Public self-service password-reset routes.
 *
 *   POST /auth/forgot-password — email a reset link (always 200)
 *   GET  /auth/reset-password?token= — validate token for the page
 *   POST /auth/reset-password  — set new password; returns login tokens
 *
 * All public: the signed reset token is the credential.
 */
import { createRoute, z } from '@hono/zod-openapi';

import { SignInMethodRequiredResponseSchema, TokenAuthResponseSchema } from '../schemas/auth';
import { ApiErrorSchema, InternalServerErrorSchema } from '../schemas/common';
import { ForgotPasswordRequestSchema, ForgotPasswordResponseSchema, ResetPasswordRequestSchema } from '../schemas/password-reset';
import { AuthRequestRejectedErrorSchema, TwoFactorChallengeResponseSchema } from '../schemas/two-factor';

export const forgotPasswordRoute = createRoute({
  method: 'post',
  path: '/auth/forgot-password',
  tags: ['passwordReset'],
  summary: 'Request a password-reset link by email (always succeeds)',
  request: {
    body: {
      content: { 'application/json': { schema: ForgotPasswordRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'Accepted (a link is sent if the email maps to an active account)',
      content: { 'application/json': { schema: ForgotPasswordResponseSchema } },
    },
    400: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ApiErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const validateResetTokenRoute = createRoute({
  method: 'get',
  path: '/auth/reset-password',
  tags: ['passwordReset'],
  summary: 'Validate a password-reset token (page preflight)',
  request: {
    query: ResetPasswordRequestSchema.pick({ token: true }),
  },
  responses: {
    200: {
      description: 'Token is valid',
      content: { 'application/json': { schema: ForgotPasswordResponseSchema } },
    },
    401: {
      description: 'Token is invalid or expired',
      content: { 'application/json': { schema: ApiErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const selfResetPasswordRoute = createRoute({
  method: 'post',
  path: '/auth/reset-password',
  tags: ['passwordReset'],
  summary: 'Set a new password with a reset token; signs the user in',
  request: {
    body: {
      content: { 'application/json': { schema: ResetPasswordRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'Password updated; signed in, or (signInMethodRequired) done without a session',
      content: { 'application/json': { schema: z.union([TokenAuthResponseSchema, SignInMethodRequiredResponseSchema]) } },
    },
    202: {
      description: 'Second factor required; a pending challenge was issued',
      content: { 'application/json': { schema: TwoFactorChallengeResponseSchema } },
    },
    400: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ApiErrorSchema } },
    },
    401: {
      description: 'Token is invalid or expired',
      content: { 'application/json': { schema: ApiErrorSchema } },
    },
    403: {
      description: 'The request was rejected (the Origin is not allowed for an account with two-factor authentication)',
      content: { 'application/json': { schema: AuthRequestRejectedErrorSchema } },
    },
    404: {
      description: 'Associated user no longer exists',
      content: { 'application/json': { schema: ApiErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const passwordResetRoutes = {
  forgotPasswordRoute,
  validateResetTokenRoute,
  selfResetPasswordRoute,
};
