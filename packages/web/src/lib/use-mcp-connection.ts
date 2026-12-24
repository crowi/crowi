'use client';

import { DiscoveryResponseSchema, ProtectedResourceMetadataSchema } from '@crowi/api-contract';
import { useQuery } from '@tanstack/react-query';
import { apiClient } from './api-client';
import { fetchWithTimeout } from './fetch-timeout';

export const mcpConnectionKeys = {
  all: ['mcp-connection'] as const,
  availability: (endpoint: string) => ['mcp-connection', 'oauth-availability', endpoint] as const,
};

/** The scope cap and the external AI service hosts allowed on this wiki (`GET /me/mcp-connection`). */
export function useMcpConnection() {
  return useQuery({
    queryKey: mcpConnectionKeys.all,
    queryFn: async () => {
      const response = await apiClient.me['mcp-connection'].$get();
      if (!response.ok) {
        throw new Error('Failed to fetch MCP connection details');
      }
      return response.json();
    },
  });
}

/**
 * Whether a local MCP tool can connect to `endpoint` by signing in through the
 * browser. `insecure`: the tools refuse a non-loopback `http:` server.
 * `unavailable`: the OAuth metadata at the endpoint's origin is missing or does
 * not describe this endpoint (no or a different `CLIENT_URL`, a proxy that does
 * not forward `/.well-known/*`, or an api on another origin).
 */
export type McpOAuthAvailability = 'checking' | 'available' | 'insecure' | 'unavailable';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const isSecureEnough = (url: URL): boolean => url.protocol === 'https:' || LOOPBACK_HOSTS.has(url.hostname) || url.hostname.endsWith('.localhost');

/** The document at `url` when it answers 200 and matches `schema`, otherwise null. */
async function fetchDocument<T>(url: string, schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false } }): Promise<T | null> {
  const response = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } });
  if (response.status !== 200) return null;
  const parsed = schema.safeParse(await response.json());
  return parsed.success ? parsed.data : null;
}

async function checkOAuthMetadata(endpoint: string, origin: string): Promise<boolean> {
  const [resource, server] = await Promise.all([
    fetchDocument(`${origin}/.well-known/oauth-protected-resource`, ProtectedResourceMetadataSchema),
    fetchDocument(`${origin}/.well-known/oauth-authorization-server`, DiscoveryResponseSchema),
  ]);
  return resource !== null && server !== null && resource.resource === endpoint && server.issuer === resource.authorization_servers[0];
}

export function useMcpOAuthAvailability(endpoint: string): McpOAuthAvailability {
  let url: URL | null;
  try {
    url = new URL(endpoint);
  } catch {
    url = null;
  }
  const secure = url !== null && isSecureEnough(url);
  const origin = url?.origin ?? '';
  const query = useQuery({
    queryKey: mcpConnectionKeys.availability(endpoint),
    queryFn: () => checkOAuthMetadata(endpoint, origin),
    enabled: secure,
    retry: false,
  });
  if (url === null) return 'unavailable';
  if (!secure) return 'insecure';
  if (query.isPending) return 'checking';
  return query.data === true ? 'available' : 'unavailable';
}
