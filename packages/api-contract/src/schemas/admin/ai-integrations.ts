/**
 * Wire schemas for `/admin/ai-integrations` (external MCP clients, RFC-0022).
 *
 * A `client_id` is a URL, so it travels in a JSON body or the query string, never in a path segment. Names, hosts and redirect URIs originate in remote metadata documents: consumers render them as text only.
 */
import { z } from '@hono/zod-openapi';

import { ConflictErrorSchema } from '../common';

const ClientIdSchema = z.string().min(1).max(4096);
const ScopeCapSchema = z.enum(['read', 'read_write']);

export const AiIntegrationPolicySchema = z.object({
  enabled: z.boolean(),
  allowedHosts: z.array(z.string()),
  scopeCap: ScopeCapSchema,
});

export const AiIntegrationEndpointsSchema = z.object({
  issuer: z.string(),
  mcpUrl: z.string(),
  protectedResourceMetadataUrl: z.string(),
});

export const AiIntegrationSettingsResponseSchema = z.object({
  policy: AiIntegrationPolicySchema,
  /** `null` when the public URL of this instance cannot be built. */
  endpoints: AiIntegrationEndpointsSchema.nullable(),
});

/** The whole policy. Host syntax and count are validated by the server's policy writer, not here. */
export const UpdateAiIntegrationPolicyRequestSchema = AiIntegrationPolicySchema;

export const AdminUserRefSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  username: z.string().nullable(),
});

export const AiIntegrationClientSchema = z.object({
  clientId: z.string(),
  source: z.enum(['seeded', 'cimd']),
  status: z.enum(['pending', 'active', 'revoked']),
  displayName: z.string().nullable(),
  metadataHost: z.string().nullable(),
  /** The name the metadata document publishes now, only when it differs from the approved one. */
  currentMetadataName: z.string().nullable(),
  redirectUris: z.array(z.string()),
  publishedRedirectUris: z.array(z.string()).nullable(),
  metadataFetchedAt: z.string().datetime().nullable(),
  allowedScopes: z.array(z.string()),
  requestedBy: AdminUserRefSchema.nullable(),
  addedBy: AdminUserRefSchema.nullable(),
  approvedBy: AdminUserRefSchema.nullable(),
  revokedBy: AdminUserRefSchema.nullable(),
  approvedAt: z.string().datetime().nullable(),
  revokedAt: z.string().datetime().nullable(),
  lastAuthorizedAt: z.string().datetime().nullable(),
  /** Last code exchange or refresh; not advanced by each MCP request. */
  lastUsedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  connectionCount: z.number().int().nonnegative(),
  connectedUserCount: z.number().int().nonnegative(),
});

export const ListAiIntegrationClientsResponseSchema = z.object({
  clients: z.array(AiIntegrationClientSchema),
  truncated: z.boolean(),
});

export const AiIntegrationClientRequestSchema = z.object({
  clientId: ClientIdSchema,
});

/** `publishedRedirectUris` and `metadataName` are what the administrator was looking at; a mismatch refuses the approval. */
export const ApproveAiIntegrationClientRequestSchema = z.object({
  clientId: ClientIdSchema,
  publishedRedirectUris: z.array(z.string()),
  metadataName: z.string(),
});

export const AddAiIntegrationClientResponseSchema = z.object({
  outcome: z.enum(['added', 'approved', 'updated']),
  clientId: z.string(),
});

export const AiIntegrationClientStatusResponseSchema = z.object({
  clientId: z.string(),
  status: z.enum(['active', 'revoked']),
});

export const ListAiIntegrationConnectionsQuerySchema = z.object({
  clientId: ClientIdSchema,
});

export const AiIntegrationConnectionSchema = z.object({
  user: AdminUserRefSchema,
  resource: z.string().nullable(),
  scopes: z.array(z.string()),
  authorizedAt: z.string().datetime(),
  lastRefreshedAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
});

export const ListAiIntegrationConnectionsResponseSchema = z.object({
  connections: z.array(AiIntegrationConnectionSchema),
  truncated: z.boolean(),
});

export const AiIntegrationRefusalReasonSchema = z.enum([
  'seeded',
  'revoked',
  'disabled',
  'host-not-allowed',
  'invalid-document',
  'unusable-record',
  'metadata-changed',
  'wrong-state',
]);

export const AiIntegrationClientRefusedErrorSchema = ConflictErrorSchema.extend({
  error: z.object({
    code: z.literal('CONFLICT'),
    message: z.string(),
    reason: AiIntegrationRefusalReasonSchema,
  }),
});

export type AiIntegrationPolicy = z.infer<typeof AiIntegrationPolicySchema>;
export type AiIntegrationEndpointsInfo = z.infer<typeof AiIntegrationEndpointsSchema>;
export type AiIntegrationSettingsResponse = z.infer<typeof AiIntegrationSettingsResponseSchema>;
export type UpdateAiIntegrationPolicyRequest = z.infer<typeof UpdateAiIntegrationPolicyRequestSchema>;
export type AdminUserRef = z.infer<typeof AdminUserRefSchema>;
export type AiIntegrationClient = z.infer<typeof AiIntegrationClientSchema>;
export type ListAiIntegrationClientsResponse = z.infer<typeof ListAiIntegrationClientsResponseSchema>;
export type AiIntegrationClientRequest = z.infer<typeof AiIntegrationClientRequestSchema>;
export type ApproveAiIntegrationClientRequest = z.infer<typeof ApproveAiIntegrationClientRequestSchema>;
export type AddAiIntegrationClientResponse = z.infer<typeof AddAiIntegrationClientResponseSchema>;
export type AiIntegrationClientStatusResponse = z.infer<typeof AiIntegrationClientStatusResponseSchema>;
export type AiIntegrationConnection = z.infer<typeof AiIntegrationConnectionSchema>;
export type ListAiIntegrationConnectionsResponse = z.infer<typeof ListAiIntegrationConnectionsResponseSchema>;
export type AiIntegrationRefusalReason = z.infer<typeof AiIntegrationRefusalReasonSchema>;
export type AiIntegrationClientRefusedError = z.infer<typeof AiIntegrationClientRefusedErrorSchema>;
