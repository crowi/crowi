/**
 * `/admin/search-misses` — recording of searches and the list of queries that
 * found nothing. The handler installs `createJwtAdminRequired(crowi)`.
 */
import { createRoute } from '@hono/zod-openapi';

import {
  AdminSearchMissQueriesRequestSchema,
  AdminSearchMissQueryListSchema,
  AdminSearchMissSettingsSchema,
  DeleteAdminSearchMissQueriesResponseSchema,
  UpdateAdminSearchMissSettingsRequestSchema,
} from '../../schemas/admin/search-misses';
import { AdminRequiredErrorSchema, AuthenticationRequiredErrorSchema, InternalServerErrorSchema, ValidationErrorSchema } from '../../schemas/common';

const errorResponses = {
  400: {
    description: 'Validation error',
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
  500: {
    description: 'Internal server error',
    content: { 'application/json': { schema: InternalServerErrorSchema } },
  },
};

export const getSearchMissSettingsRoute = createRoute({
  method: 'get',
  path: '/admin/search-misses',
  tags: ['admin.search-misses'],
  security: [{ bearerAuth: [] }],
  summary: 'Read the search recording settings and the number of stored records',
  responses: {
    200: {
      description: 'Recording settings',
      content: { 'application/json': { schema: AdminSearchMissSettingsSchema } },
    },
    ...errorResponses,
  },
});

export const updateSearchMissSettingsRoute = createRoute({
  method: 'put',
  path: '/admin/search-misses',
  tags: ['admin.search-misses'],
  security: [{ bearerAuth: [] }],
  summary: 'Update the search recording settings',
  description: 'Saving the retention period also moves the expiry of every stored record to match it.',
  request: {
    body: {
      content: { 'application/json': { schema: UpdateAdminSearchMissSettingsRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'Recording settings after saving',
      content: { 'application/json': { schema: AdminSearchMissSettingsSchema } },
    },
    ...errorResponses,
  },
});

export const listSearchMissQueryGroupsRoute = createRoute({
  method: 'get',
  path: '/admin/search-misses/queries',
  tags: ['admin.search-misses'],
  security: [{ bearerAuth: [] }],
  summary: 'List recorded queries, grouped by normalized text, most recent first',
  request: { query: AdminSearchMissQueriesRequestSchema },
  responses: {
    200: {
      description: 'Grouped queries',
      content: { 'application/json': { schema: AdminSearchMissQueryListSchema } },
    },
    ...errorResponses,
  },
});

export const deleteSearchMissQueriesRoute = createRoute({
  method: 'delete',
  path: '/admin/search-misses/queries',
  tags: ['admin.search-misses'],
  security: [{ bearerAuth: [] }],
  summary: 'Delete every stored search record',
  responses: {
    200: {
      description: 'Number of records deleted',
      content: { 'application/json': { schema: DeleteAdminSearchMissQueriesResponseSchema } },
    },
    ...errorResponses,
  },
});

export const adminSearchMissRoutes = {
  getSearchMissSettingsRoute,
  updateSearchMissSettingsRoute,
  listSearchMissQueryGroupsRoute,
  deleteSearchMissQueriesRoute,
};
