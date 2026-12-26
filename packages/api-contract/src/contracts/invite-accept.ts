/**
 * Public invite-acceptance routes.
 *
 *   GET  /invite/accept?token=  — preview the invited email (page header)
 *   POST /invite/accept         — set username/name/password, activate,
 *                                 and return login tokens
 *
 * Both are public (no JWT): the signed invite token is the credential.
 */
import { createRoute, z } from '@hono/zod-openapi';

import { SignInMethodRequiredResponseSchema, TokenAuthResponseSchema } from '../schemas/auth';
import { ApiErrorSchema, InternalServerErrorSchema } from '../schemas/common';
import { InviteAcceptRequestSchema, InvitePreviewResponseSchema } from '../schemas/invite-accept';
import { AuthRequestRejectedErrorSchema, TwoFactorChallengeResponseSchema } from '../schemas/two-factor';

export const invitePreviewRoute = createRoute({
  method: 'get',
  path: '/invite/accept',
  tags: ['inviteAccept'],
  summary: 'Preview an invite (returns the invited email) for the acceptance page',
  request: {
    query: InviteAcceptRequestSchema.pick({ token: true }),
  },
  responses: {
    200: {
      description: 'Invite is valid',
      content: { 'application/json': { schema: InvitePreviewResponseSchema } },
    },
    401: {
      description: 'Invite token is invalid or expired',
      content: { 'application/json': { schema: ApiErrorSchema } },
    },
    409: {
      description: 'Invite already accepted',
      content: { 'application/json': { schema: ApiErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const acceptInviteRoute = createRoute({
  method: 'post',
  path: '/invite/accept',
  tags: ['inviteAccept'],
  summary: 'Accept an invite: set credentials, activate the account, sign in',
  request: {
    body: {
      content: { 'application/json': { schema: InviteAcceptRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'Invite accepted; account activated and signed in, or (signInMethodRequired) done without a session',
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
      description: 'Invite token is invalid or expired',
      content: { 'application/json': { schema: ApiErrorSchema } },
    },
    403: {
      description: 'The request was rejected (the Origin is not allowed for an account with two-factor authentication)',
      content: { 'application/json': { schema: AuthRequestRejectedErrorSchema } },
    },
    404: {
      description: 'Invited user no longer exists',
      content: { 'application/json': { schema: ApiErrorSchema } },
    },
    409: {
      description: 'Invite already accepted, or username already taken',
      content: { 'application/json': { schema: ApiErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const inviteAcceptRoutes = {
  invitePreviewRoute,
  acceptInviteRoute,
};
