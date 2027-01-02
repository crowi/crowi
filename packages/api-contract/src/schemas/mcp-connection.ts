import { z } from '@hono/zod-openapi';

import { ScopeCapSchema } from './admin/ai-integrations';

/**
 * Wire schema for `GET /me/mcp-connection`: what a signed-in user needs to
 * connect an AI tool to this wiki, and nothing about the administrator's
 * client catalogue.
 *
 * `scopeCap` is the administrator's cap, the same source as the scopes the MCP
 * endpoint advertises. `externalHosts` lists the hosts allowed while external
 * clients are enabled, in the stored order, and is empty while they are off.
 */
export const McpConnectionResponseSchema = z.object({
  scopeCap: ScopeCapSchema,
  externalHosts: z.array(z.string()),
});
export type McpConnectionResponse = z.infer<typeof McpConnectionResponseSchema>;
