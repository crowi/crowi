/**
 * `admin.ai-integrations` — external MCP client policy, client inventory and connections (RFC-0022).
 *
 * Admin web session only: the handler installs `createJwtAdminRequired(crowi)` on `/admin/ai-integrations/*` plus the bare path.
 */
import { createRoute } from '@hono/zod-openapi';

import {
  AddAiIntegrationClientResponseSchema,
  AiIntegrationClientRefusedErrorSchema,
  AiIntegrationClientRequestSchema,
  AiIntegrationClientStatusResponseSchema,
  AiIntegrationSettingsResponseSchema,
  ApproveAiIntegrationClientRequestSchema,
  ListAiIntegrationClientsResponseSchema,
  ListAiIntegrationConnectionsQuerySchema,
  ListAiIntegrationConnectionsResponseSchema,
  UpdateAiIntegrationPolicyRequestSchema,
} from '../../schemas/admin/ai-integrations';
import {
  AdminRequiredErrorSchema,
  AuthenticationRequiredErrorSchema,
  InternalServerErrorSchema,
  NotFoundErrorSchema,
  ServiceUnavailableErrorSchema,
  ValidationErrorSchema,
} from '../../schemas/common';

const json = <S>(description: string, schema: S) => ({ description, content: { 'application/json': { schema } } });

const adminErrors = {
  401: json('Authentication required', AuthenticationRequiredErrorSchema),
  403: json('Admin permission required', AdminRequiredErrorSchema),
  500: json('Internal server error', InternalServerErrorSchema),
};
const invalid = { 400: json('Invalid request', ValidationErrorSchema) };
const refused = { 409: json('Refused for the reason in `error.reason`', AiIntegrationClientRefusedErrorSchema) };
const notFound = { 404: json('No such external client', NotFoundErrorSchema) };

export const getAiIntegrationSettingsRoute = createRoute({
  method: 'get',
  path: '/admin/ai-integrations',
  tags: ['admin.ai-integrations'],
  security: [{ bearerAuth: [] }],
  summary: 'Get the external client policy and the public endpoints',
  responses: { 200: json('Current policy and endpoints', AiIntegrationSettingsResponseSchema), ...adminErrors },
});

export const updateAiIntegrationPolicyRoute = createRoute({
  method: 'put',
  path: '/admin/ai-integrations',
  tags: ['admin.ai-integrations'],
  security: [{ bearerAuth: [] }],
  summary: 'Replace the external client policy',
  request: { body: { content: { 'application/json': { schema: UpdateAiIntegrationPolicyRequestSchema } } } },
  responses: { 200: json('Saved policy and endpoints', AiIntegrationSettingsResponseSchema), ...invalid, ...adminErrors },
});

export const listAiIntegrationClientsRoute = createRoute({
  method: 'get',
  path: '/admin/ai-integrations/clients',
  tags: ['admin.ai-integrations'],
  security: [{ bearerAuth: [] }],
  summary: 'List OAuth clients',
  responses: { 200: json('Client inventory', ListAiIntegrationClientsResponseSchema), ...adminErrors },
});

export const addAiIntegrationClientRoute = createRoute({
  method: 'post',
  path: '/admin/ai-integrations/clients',
  tags: ['admin.ai-integrations'],
  security: [{ bearerAuth: [] }],
  summary: 'Add an external client by its metadata document URL and approve it',
  request: { body: { content: { 'application/json': { schema: AiIntegrationClientRequestSchema } } } },
  responses: {
    200: json('Client added or already known', AddAiIntegrationClientResponseSchema),
    ...invalid,
    ...refused,
    503: json('The metadata document cannot be fetched right now', ServiceUnavailableErrorSchema),
    ...adminErrors,
  },
});

export const approveAiIntegrationClientRoute = createRoute({
  method: 'post',
  path: '/admin/ai-integrations/clients/approve',
  tags: ['admin.ai-integrations'],
  security: [{ bearerAuth: [] }],
  summary: 'Approve a pending external client',
  request: { body: { content: { 'application/json': { schema: ApproveAiIntegrationClientRequestSchema } } } },
  responses: { 200: json('Approved', AiIntegrationClientStatusResponseSchema), ...invalid, ...notFound, ...refused, ...adminErrors },
});

export const revokeAiIntegrationClientRoute = createRoute({
  method: 'post',
  path: '/admin/ai-integrations/clients/revoke',
  tags: ['admin.ai-integrations'],
  security: [{ bearerAuth: [] }],
  summary: 'Revoke an external client',
  request: { body: { content: { 'application/json': { schema: AiIntegrationClientRequestSchema } } } },
  responses: { 200: json('Revoked', AiIntegrationClientStatusResponseSchema), ...invalid, ...notFound, ...refused, ...adminErrors },
});

export const listAiIntegrationConnectionsRoute = createRoute({
  method: 'get',
  path: '/admin/ai-integrations/connections',
  tags: ['admin.ai-integrations'],
  security: [{ bearerAuth: [] }],
  summary: 'List the connections of a client',
  request: { query: ListAiIntegrationConnectionsQuerySchema },
  responses: { 200: json('Connections derived from live refresh tokens', ListAiIntegrationConnectionsResponseSchema), ...invalid, ...adminErrors },
});

export const adminAiIntegrationsRoutes = {
  getAiIntegrationSettingsRoute,
  updateAiIntegrationPolicyRoute,
  listAiIntegrationClientsRoute,
  addAiIntegrationClientRoute,
  approveAiIntegrationClientRoute,
  revokeAiIntegrationClientRoute,
  listAiIntegrationConnectionsRoute,
};
