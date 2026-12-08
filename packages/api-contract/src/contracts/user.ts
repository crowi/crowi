/**
 * RFC-0006 Phase 4 Batch 2 — `user` resource ported to
 * `@hono/zod-openapi` route definitions. Three endpoints:
 *
 *   GET /user/:username             — public profile + recent activity
 *   GET /user/:username/bookmarks   — paginated bookmark list
 *   GET /user/:username/pages       — paginated created-page list
 *
 * All three require JWT authentication and 404 on inactive / unknown
 * users; the Hono handler applies the shared `createJwtAuth` middleware
 * to `/user/*` so `c.get('user')` always resolves to the current user.
 *
 * Query parameters (`limit`, `offset`) reuse `PaginationRequestSchema`
 * with `z.coerce.number()` so callers can pass them as URL string params
 * — the contract surface stays byte-identical with the ts-rest era.
 */
import { createRoute, z } from '@hono/zod-openapi';

import { AuthenticationRequiredErrorSchema, InternalServerErrorSchema, ValidationErrorSchema } from '../schemas/common';
import { InsufficientScopeErrorSchema } from '../schemas/oauth';
import {
  ListUsersRequestSchema,
  ListUsersResponseSchema,
  PaginationRequestSchema,
  UserBookmarksResponseSchema,
  UserNotFoundErrorSchema,
  UserPageResponseSchema,
  UserPagesResponseSchema,
  UserSubpagesRequestSchema,
} from '../schemas/user';

const UsernameParamSchema = z.object({ username: z.string() });

export const getUserPageRoute = createRoute({
  method: 'get',
  path: '/user/{username}',
  tags: ['user'],
  security: [{ bearerAuth: [] }],
  summary: 'Get user page information',
  request: {
    params: UsernameParamSchema,
  },
  responses: {
    200: {
      description:
        "User profile with statistics (createdPagesCount, bookmarksCount, likesCount, commentsCount — the last two are the target user's OWN likes/comments, not activity their pages received) + recent activity",
      content: { 'application/json': { schema: UserPageResponseSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Missing profile:read and/or pages:read scope',
      content: { 'application/json': { schema: InsufficientScopeErrorSchema } },
    },
    404: {
      description: 'User not found',
      content: { 'application/json': { schema: UserNotFoundErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const getUserBookmarksRoute = createRoute({
  method: 'get',
  path: '/user/{username}/bookmarks',
  tags: ['user'],
  security: [{ bearerAuth: [] }],
  summary: 'Get user bookmarks (paginated)',
  request: {
    params: UsernameParamSchema,
    query: PaginationRequestSchema,
  },
  responses: {
    200: {
      description: 'Paginated bookmarks',
      content: { 'application/json': { schema: UserBookmarksResponseSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Missing profile:read and/or pages:read scope',
      content: { 'application/json': { schema: InsufficientScopeErrorSchema } },
    },
    404: {
      description: 'User not found',
      content: { 'application/json': { schema: UserNotFoundErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const getUserPagesRoute = createRoute({
  method: 'get',
  path: '/user/{username}/pages',
  tags: ['user'],
  security: [{ bearerAuth: [] }],
  summary: 'Get pages created by the user (paginated)',
  request: {
    params: UsernameParamSchema,
    query: PaginationRequestSchema,
  },
  responses: {
    200: {
      description: 'Paginated created pages',
      content: { 'application/json': { schema: UserPagesResponseSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Missing profile:read and/or pages:read scope',
      content: { 'application/json': { schema: InsufficientScopeErrorSchema } },
    },
    404: {
      description: 'User not found',
      content: { 'application/json': { schema: UserNotFoundErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

/**
 * `GET /user/{username}/subpages` — path-rooted, fully-recursive listing of
 * every page the caller may view under `/user/{username}/` (creator-agnostic;
 * contrast with `getUserPagesRoute`, which is creator-rooted). Requires BOTH
 * `profile:read` (resolving `{username}` is a profile-namespace lookup) and
 * `pages:read` (the payload is page-resource rows) — see the handler's two
 * `applyScope(...)` calls. `limit`/`offset` are validated by
 * `UserSubpagesRequestSchema` (bounded `limit`, unbounded `offset`); an
 * out-of-range or non-integer value 400s via the shared `defaultHook`, which
 * is why 400 is declared here (mirrors the `autocomplete` contract's
 * precedent for surfacing an auto-generated validation response).
 */
export const getUserSubpagesRoute = createRoute({
  method: 'get',
  path: '/user/{username}/subpages',
  tags: ['user'],
  security: [{ bearerAuth: [] }],
  summary: 'Get pages under /user/{username}/ (path-rooted, fully recursive, paginated)',
  request: {
    params: UsernameParamSchema,
    query: UserSubpagesRequestSchema,
  },
  responses: {
    200: {
      description: 'Paginated subpages (path-ascending, `_id` tie-break)',
      content: { 'application/json': { schema: UserPagesResponseSchema } },
    },
    400: {
      description: 'Invalid limit/offset',
      content: { 'application/json': { schema: ValidationErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Missing profile:read and/or pages:read scope',
      content: { 'application/json': { schema: InsufficientScopeErrorSchema } },
    },
    404: {
      description: 'User not found',
      content: { 'application/json': { schema: UserNotFoundErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

// Member directory — list active users (avatar + name + @username) for the
// special `/user/` portal. Plural `/users` so it never collides with the
// `/user/{username}` profile routes. Authenticated, non-admin.
export const listMembersRoute = createRoute({
  method: 'get',
  path: '/users',
  tags: ['user'],
  security: [{ bearerAuth: [] }],
  summary: 'List active users for the member directory (paginated, searchable)',
  request: {
    query: ListUsersRequestSchema,
  },
  responses: {
    200: {
      description: 'Paginated active users, name-ascending',
      content: { 'application/json': { schema: ListUsersResponseSchema } },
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

export const userRoutes = {
  getUserPageRoute,
  getUserBookmarksRoute,
  getUserPagesRoute,
  getUserSubpagesRoute,
  listMembersRoute,
};
