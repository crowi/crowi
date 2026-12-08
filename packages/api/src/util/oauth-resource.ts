import type Crowi from 'src/crowi';

/** Dev fallback web origin when `CLIENT_URL` is unset (matches `.env.example`). */
export const DEV_CLIENT_BASE_URL = 'http://localhost:4302';

/** Path of the built-in MCP endpoint under the issuer origin. */
export const MCP_RESOURCE_PATH = '/api/mcp';

/** RFC 9728 well-known path of the protected resource metadata, at the origin root. */
export const PROTECTED_RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';

/** Scopes an external MCP client can obtain: advertised by both the resource metadata and the 401 challenge. */
export const MCP_PERMITTED_SCOPES: readonly string[] = ['pages:read', 'pages:write'];

/** The only inputs issuer / resource are ever derived from: never the request `Host`. */
export type ResourceSource = Pick<Crowi, 'getBaseUrl' | 'node_env'>;

export interface McpBinding {
  issuer: string;
  resource: string;
}

export type RequestedResource = { kind: 'none' } | { kind: 'mcp'; resource: string } | { kind: 'invalid' };

/**
 * Normalize a resource indicator to `scheme://host[:port]` + path, or null
 * when it cannot be normalized safely. Path is compared as written: anything
 * `new URL` would rewrite (dot segments, `\`, auto-encoding) is rejected
 * rather than silently canonicalized into a different resource.
 */
export function canonicalizeResource(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw === '' || /\s/.test(raw)) return null;
  if (raw.includes('#') || raw.includes('?') || raw.includes('\\')) return null;
  const m = /^(https?):\/\/([^/]*)(\/.*)?$/i.exec(raw);
  if (!m) return null;
  const authority = m[2];
  const rawPath = m[3] ?? '';
  if (authority === '' || authority.includes('@')) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.pathname !== (rawPath === '' ? '/' : rawPath)) return null;
  return `${u.protocol}//${u.host}${rawPath}`;
}

/** Public issuer origin (+ optional path prefix) from `CLIENT_URL`; null when unusable. */
export function buildIssuer(source: ResourceSource): string | null {
  const base = source.getBaseUrl();
  if (!base) return source.node_env === 'production' ? null : DEV_CLIENT_BASE_URL;
  if (base.includes('?') || base.includes('#')) return null;
  let u: URL;
  try {
    u = new URL(base);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') return null;
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
}

/** Issuer and MCP resource derived from the same input in one step. */
export function buildMcpBinding(source: ResourceSource): McpBinding | null {
  const issuer = buildIssuer(source);
  if (issuer === null) return null;
  const resource = canonicalizeResource(issuer + MCP_RESOURCE_PATH);
  if (resource === null) return null;
  return { issuer, resource };
}

export function buildMcpResource(source: ResourceSource): string | null {
  return buildMcpBinding(source)?.resource ?? null;
}

/** Where a client finds the resource metadata of the MCP URL; null when the MCP resource cannot be built. */
export function buildProtectedResourceMetadataUrl(source: ResourceSource): string | null {
  const resource = buildMcpResource(source);
  return resource === null ? null : new URL(resource).origin + PROTECTED_RESOURCE_METADATA_PATH;
}

/** Apply table R of the spec: classify a raw `resource` request value. */
export function resolveRequestedResource(source: ResourceSource, raw: unknown): RequestedResource {
  if (raw === undefined) return { kind: 'none' };
  const canonical = canonicalizeResource(raw);
  if (canonical === null) return { kind: 'invalid' };
  const expected = buildMcpResource(source);
  if (expected === null || canonical !== expected) return { kind: 'invalid' };
  return { kind: 'mcp', resource: canonical };
}
