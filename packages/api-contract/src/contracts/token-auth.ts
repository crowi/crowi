/**
 * RFC-0006 Phase 4 (Batch 1) — `tokenAuth` resource ported to
 * `@hono/zod-openapi` route definitions. Five endpoints:
 *
 *   POST /auth/login    — public, returns access/refresh tokens
 *   POST /auth/register — public, creates a pending account and returns
 *                          `{ status }` (email confirmation / admin approval);
 *                          no auth tokens until activated
 *   POST /auth/refresh  — public, exchanges a refresh token for new tokens
 *   POST /auth/logout   — auth required (server-side is stateless; the
 *                          client discards tokens — this is just an ACK)
 *   GET  /auth/me       — auth required, returns the current user
 *
 * The legacy ts-rest contract declared `authorization` as a required
 * request header on `tokenLogout` / `tokenMe`. We drop that here: the
 * `createJwtAuth` middleware reads `Authorization: Bearer ...` (or the
 * `crowi.accessToken` cookie fallback) before the handler runs, so the
 * header is not a route-level input.
 */
import { createRoute, z } from '@hono/zod-openapi';

import {
  RefreshTokenRequestSchema,
  RegisterPendingResponseSchema,
  TokenAuthLoginRequestSchema,
  TokenAuthRegisterRequestSchema,
  TokenAuthResponseSchema,
} from '../schemas/auth';
import { FederatedProviderSchema } from '../schemas/federated-auth';
import { SCOPES } from '../schemas/oauth';
import { TwoFactorChallengeResponseSchema } from '../schemas/two-factor';
import { ApiErrorSchema, ApplicationNotInstalledErrorSchema, AuthenticationRequiredErrorSchema, InternalServerErrorSchema } from '../schemas/common';

/** A correct password refused because password sign-in is limited to administrators: what this account can use instead. */
export const PasswordSignInNotAllowedResponseSchema = z.object({
  error: z.object({ code: z.literal('PASSWORD_SIGN_IN_NOT_ALLOWED'), message: z.string() }),
  providers: z.array(FederatedProviderSchema),
  passkey: z.boolean(),
});
export type PasswordSignInNotAllowedResponse = z.infer<typeof PasswordSignInNotAllowedResponseSchema>;

const TokenLogoutResponseSchema = z.object({ message: z.string() });

export const TokenMeResponseSchema = z.object({
  user: z.object({
    id: z.string(),
    username: z.string(),
    email: z.string().email().optional().describe('Omitted for a token that does not satisfy `profile:read`.'),
    name: z.string(),
    image: z.string().optional(),
    status: z.number(),
    admin: z.boolean().optional(),
    createdAt: z.string(),
  }),
  /** The credential the server authenticated for this request; `scopes` is exactly its granted set, sorted, with no umbrella expansion. */
  credential: z.object({
    kind: z.enum(['web', 'pat', 'oauth']),
    scopes: z.array(z.enum(SCOPES)),
  }),
  /** The web session may only set up a sign-in method until it has one. */
  signInSetupRequired: z.literal(true).optional(),
});
export type TokenMeResponse = z.infer<typeof TokenMeResponseSchema>;

export const tokenLoginRoute = createRoute({
  method: 'post',
  path: '/auth/login',
  tags: ['tokenAuth'],
  summary: 'Authenticate user and receive tokens',
  request: {
    body: {
      content: {
        'application/json': {
          schema: TokenAuthLoginRequestSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Successful login',
      content: { 'application/json': { schema: TokenAuthResponseSchema } },
    },
    202: {
      description: 'Second factor required; a pending challenge was issued',
      content: { 'application/json': { schema: TwoFactorChallengeResponseSchema } },
    },
    401: {
      description: 'Invalid email or password',
      content: { 'application/json': { schema: ApiErrorSchema } },
    },
    403: {
      description:
        'User account is not active, or (PASSWORD_SIGN_IN_NOT_ALLOWED) password sign-in is limited to administrators and this account has another way in',
      content: { 'application/json': { schema: z.union([PasswordSignInNotAllowedResponseSchema, ApiErrorSchema]) } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
    503: {
      description: 'Application is not installed',
      content: { 'application/json': { schema: ApplicationNotInstalledErrorSchema } },
    },
  },
});

export const tokenRegisterRoute = createRoute({
  method: 'post',
  path: '/auth/register',
  tags: ['tokenAuth'],
  summary: 'Register a new user; sends an activation email or queues for admin approval',
  request: {
    body: {
      content: {
        'application/json': {
          schema: TokenAuthRegisterRequestSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Registration accepted; activation pending (email confirmation or admin approval)',
      content: { 'application/json': { schema: RegisterPendingResponseSchema } },
    },
    400: {
      description: 'Registration failed (validation)',
      content: { 'application/json': { schema: ApiErrorSchema } },
    },
    403: {
      description: 'Registration is closed by the admin, the address is not allowed, or only external accounts may register (REGISTRATION_EXTERNAL_ONLY)',
      content: { 'application/json': { schema: ApiErrorSchema } },
    },
    409: {
      description: 'User with the same email or username already exists',
      content: { 'application/json': { schema: ApiErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
    503: {
      description: 'Application is not installed',
      content: { 'application/json': { schema: ApplicationNotInstalledErrorSchema } },
    },
  },
});

export const tokenRefreshRoute = createRoute({
  method: 'post',
  path: '/auth/refresh',
  tags: ['tokenAuth'],
  summary: 'Refresh access token using refresh token',
  request: {
    body: {
      content: {
        'application/json': {
          schema: RefreshTokenRequestSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Refreshed tokens',
      content: { 'application/json': { schema: TokenAuthResponseSchema } },
    },
    400: {
      description: 'Missing refresh token',
      content: { 'application/json': { schema: ApiErrorSchema } },
    },
    401: {
      description: 'Invalid or expired refresh token',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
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

export const tokenLogoutRoute = createRoute({
  method: 'post',
  path: '/auth/logout',
  tags: ['tokenAuth'],
  security: [{ bearerAuth: [] }],
  summary: 'Logout user and invalidate tokens',
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({ refreshToken: z.string().optional() }),
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Logged out successfully',
      content: { 'application/json': { schema: TokenLogoutResponseSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const tokenMeRoute = createRoute({
  method: 'get',
  path: '/auth/me',
  tags: ['tokenAuth'],
  security: [{ bearerAuth: [] }],
  summary: 'Get current user information and the credential used for this request',
  responses: {
    200: {
      description: 'Current user',
      content: { 'application/json': { schema: TokenMeResponseSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const tokenAuthRoutes = {
  tokenLoginRoute,
  tokenRegisterRoute,
  tokenRefreshRoute,
  tokenLogoutRoute,
  tokenMeRoute,
};
