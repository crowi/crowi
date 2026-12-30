/**
 * Wire schemas for `/admin/ai-integrations` (external MCP clients, RFC-0022).
 *
 * A `client_id` is a URL, so it travels in a JSON body or the query string, never in a path segment. Names, hosts and redirect URIs originate in remote metadata documents: consumers render them as text only.
 */
import { z } from '@hono/zod-openapi';

import { ConflictErrorSchema } from '../common';

const ClientIdSchema = z.string().min(1).max(4096);
/** The administrator's cap on what external clients may do; also what `GET /me/mcp-connection` reports. */
export const ScopeCapSchema = z.enum(['read', 'read_write']);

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
  /** Identifies the stored policy; sent back with a change so that a save from an out-of-date form is refused. */
  revision: z.string(),
  /** `null` when the public URL of this instance cannot be built. */
  endpoints: AiIntegrationEndpointsSchema.nullable(),
});

/** The whole policy and the revision it was edited from. Host syntax and count are validated by the server's policy writer, not here. */
export const UpdateAiIntegrationPolicyRequestSchema = AiIntegrationPolicySchema.extend({ revision: z.string() });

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
  redirectUris: z.array(z.string()),
  allowedScopes: z.array(z.string()),
  requestedBy: AdminUserRefSchema.nullable(),
  revokedBy: AdminUserRefSchema.nullable(),
  revokedAt: z.string().datetime().nullable(),
  lastAuthorizedAt: z.string().datetime().nullable(),
  /**
   * When a token was last issued (code exchange or refresh, roughly hourly while in use); not advanced by each MCP request.
   * External clients: the newer of the row's own record and the active tokens; first-party apps: the active tokens only.
   */
  lastUsedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  connectionCount: z.number().int().nonnegative(),
  connectedUserCount: z.number().int().nonnegative(),
  /** The current policy stops this client: external clients are off or its host is not listed. Its connections resume when it is allowed again. */
  blockedByPolicy: z.boolean(),
});

export const ListAiIntegrationClientsResponseSchema = z.object({
  clients: z.array(AiIntegrationClientSchema),
  truncated: z.boolean(),
});

export const AiIntegrationClientRequestSchema = z.object({
  clientId: ClientIdSchema,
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

export const AiIntegrationRefusalReasonSchema = z.enum(['wrong-state', 'policy-changed']);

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
export type AiIntegrationClientStatusResponse = z.infer<typeof AiIntegrationClientStatusResponseSchema>;
export type AiIntegrationConnection = z.infer<typeof AiIntegrationConnectionSchema>;
export type ListAiIntegrationConnectionsResponse = z.infer<typeof ListAiIntegrationConnectionsResponseSchema>;
export type AiIntegrationRefusalReason = z.infer<typeof AiIntegrationRefusalReasonSchema>;
export type AiIntegrationClientRefusedError = z.infer<typeof AiIntegrationClientRefusedErrorSchema>;
