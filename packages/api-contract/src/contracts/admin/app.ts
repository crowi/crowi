/**
 * RFC-0006 Phase 4 Batch 9 — `admin.app` sub-contract ported to
 * `@hono/zod-openapi` route definitions.
 *
 *   GET  /admin/app   — read the current `app:*` slice (plus derived fields)
 *   PUT  /admin/app   — partial update of the `app:*` slice
 *
 * Auth + install:
 *   - Both endpoints sit under `/admin/app` and are admin-only. The
 *     handler installs `createJwtAdminRequired(crowi)` on the path itself
 *     (broad apply with `/admin/app/*` covers any future nested route
 *     and a literal `/admin/app` apply covers the bare path).
 *
 * Validation envelope:
 *   - The PUT route emits the custom `AppSettingsValidationErrorSchema`
 *     `{ bodyResult: { issues, name } }` shape on body validation
 *     failure instead of the global `ValidationErrorSchema`. The api
 *     handler passes the hook that produces it (`.openapi()` ignores a
 *     `hook` declared on the route definition).
 */
import { createRoute } from '@hono/zod-openapi';

import {
  AppSettingsValidationErrorSchema,
  GetAppSettingsResponseSchema,
  UpdateAppSettingsRequestSchema,
  UpdateAppSettingsResponseSchema,
} from '../../schemas/admin/app';
import { AdminRequiredErrorSchema, AuthenticationRequiredErrorSchema, InternalServerErrorSchema } from '../../schemas/common';

export const getAppSettingsRoute = createRoute({
  method: 'get',
  path: '/admin/app',
  tags: ['admin.app'],
  security: [{ bearerAuth: [] }],
  summary: 'Read the current App settings (incl. AWS upload section)',
  responses: {
    200: {
      description: 'Current `app:*` slice plus derived read-only fields',
      content: { 'application/json': { schema: GetAppSettingsResponseSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Admin permission required',
      content: { 'application/json': { schema: AdminRequiredErrorSchema } },
    },
  },
});

export const updateAppSettingsRoute = createRoute({
  method: 'put',
  path: '/admin/app',
  tags: ['admin.app'],
  security: [{ bearerAuth: [] }],
  summary: 'Update App settings — partial updates per section',
  request: {
    body: {
      content: { 'application/json': { schema: UpdateAppSettingsRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'Update succeeded',
      content: { 'application/json': { schema: UpdateAppSettingsResponseSchema } },
    },
    400: {
      description: 'Body validation failed (legacy `{ bodyResult }` envelope)',
      content: { 'application/json': { schema: AppSettingsValidationErrorSchema } },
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

export const adminAppRoutes = {
  getAppSettingsRoute,
  updateAppSettingsRoute,
};

// Re-export types so existing consumers keep compiling.
export type {
  AppSettingsValidationError,
  GetAppSettingsResponse,
  UpdateAppSettingsRequest,
  UpdateAppSettingsResponse,
} from '../../schemas/admin/app';
