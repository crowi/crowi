/**
 * The boundary the OAuth and MCP paths resolve clients through (RFC-0022 §5.1),
 * plus the admission rules per path.
 *
 * Nothing here may import from `hono/`: `hono/middleware/auth.ts` imports this.
 */
import type { Scope } from '@crowi/api-contract';
import Debug from 'debug';
import type { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import type { OAuthClientSource, OAuthClientStatus } from 'src/models/oauth-client';

import {
  DEFAULT_EXTERNAL_OAUTH_POLICY,
  type ExternalOAuthPolicy,
  isHostAllowed,
  permittedExternalScopes,
  readExternalOAuthPolicy,
  readPermittedExternalScopes,
} from './external-oauth-policy';
import { resolveCimdClientWithMetadata } from './oauth-cimd/resolve';
import { CROWI_MCP_SCOPES, type OAuthClientResolution, readOAuthClientRecord, toOAuthClientResolution } from './oauth-client-record';

export { narrowToPermittedScopes, type OAuthClientResolution } from './oauth-client-record';
export type { OAuthClientSource, OAuthClientStatus };

const debug = Debug('crowi:service:oauth-client-resolver');

/** `fetch` retrieves an external client's metadata document first; `record` never leaves the database. */
export type ResolveOAuthClientMode = { kind: 'record' } | { kind: 'fetch'; userId: Types.ObjectId };
/** `unavailable`: the metadata document could not be fetched right now. */
export type ResolveOAuthClientResult = { ok: true; client: OAuthClientResolution } | { ok: false; reason: 'unknown' | 'unavailable' };

export type OAuthClientPath = 'authorize' | 'exchange' | 'refresh' | 'mcp' | 'device';
export type OAuthClientAdmission =
  | { ok: true; client: OAuthClientResolution; permittedScopes: readonly Scope[] | null }
  | { ok: false; reason?: 'unavailable' };

/** A database failure throws; it is never reported as `unknown`. */
export async function resolveOAuthClient(crowi: Crowi, clientId: string, mode: ResolveOAuthClientMode = { kind: 'record' }): Promise<ResolveOAuthClientResult> {
  if (mode.kind === 'fetch') {
    const outcome = await resolveCimdClientWithMetadata(crowi, clientId, mode.userId);
    if (outcome.kind === 'resolved') return { ok: true, client: outcome.client };
    // A seeded client has no document: it falls through to its record.
    if (outcome.kind !== 'seeded') return { ok: false, reason: outcome.kind === 'unavailable' ? 'unavailable' : 'unknown' };
  }
  const client = await readOAuthClientRecord(crowi, clientId);
  return client ? { ok: true, client } : { ok: false, reason: 'unknown' };
}

/**
 * Whether `client` may use `path`. An external client is never admitted without a policy.
 * An MCP-only client never uses the device flow: its tokens would not be bound to MCP.
 */
export function admitOAuthClient(client: OAuthClientResolution, policy: ExternalOAuthPolicy | null, path: OAuthClientPath): boolean {
  if (client.source === 'seeded') return !(client.mcpOnly && path === 'device');
  if (policy === null || path === 'device') return false;
  if (!isHostAllowed(policy, client.metadataHost)) return false;
  // A `pending` row left by an earlier build keeps its existing connections; the next authorization activates it.
  return path === 'authorize' ? client.status === 'active' : client.status !== 'revoked';
}

/**
 * Resolve and admit in one step. The policy never admits or refuses a seeded
 * client, but its scope cap bounds what a new sign-in of an MCP-only one
 * (`crowi-mcp`) can be granted: a tool that asks for no scope would otherwise
 * be offered write access on a read-only wiki. Its existing connections keep
 * the scopes they were granted.
 */
export async function resolveAdmittedOAuthClient(
  crowi: Crowi,
  clientId: string,
  path: OAuthClientPath,
  mode?: ResolveOAuthClientMode,
): Promise<OAuthClientAdmission> {
  const resolved = await resolveOAuthClient(crowi, clientId, mode);
  if (!resolved.ok) return resolved.reason === 'unavailable' ? { ok: false, reason: 'unavailable' } : { ok: false };
  const { client } = resolved;
  const policy = client.source === 'cimd' ? await readExternalOAuthPolicy(crowi) : null;
  if (!admitOAuthClient(client, policy, path)) return { ok: false };
  if (policy) return { ok: true, client, permittedScopes: permittedExternalScopes(policy) };
  if (!client.mcpOnly) return { ok: true, client, permittedScopes: null };
  return { ok: true, client, permittedScopes: path === 'authorize' ? await readPermittedExternalScopes(crowi) : CROWI_MCP_SCOPES };
}

/**
 * Catalogue timestamps of an external client (no-op for seeded ones). Nothing is
 * decided from them, so a failed write is only logged.
 */
export async function touchExternalOAuthClient(crowi: Crowi, client: OAuthClientResolution, field: 'lastAuthorizedAt' | 'lastUsedAt'): Promise<void> {
  if (client.source !== 'cimd') return;
  try {
    await crowi.model('OAuthClient').updateOne({ clientId: client.clientId, source: 'cimd' }, { $set: { [field]: new Date() } });
  } catch (err) {
    debug('%s update failed: %s', field, err instanceof Error ? err.name : typeof err);
  }
}

export type OAuthClientSummary = Pick<OAuthClientResolution, 'displayName' | 'metadataHost' | 'source' | 'status'> & {
  /** An external client the current policy does not let connect. */
  blockedByPolicy: boolean;
};

/**
 * What a session list shows about a set of client ids. An id without a usable
 * record is absent. Never throws: a failed lookup must not stop a session list
 * or revocation, and is `null` so it is not mistaken for missing records.
 */
export async function resolveOAuthClientSummaries(crowi: Crowi, clientIds: readonly string[]): Promise<Map<string, OAuthClientSummary> | null> {
  try {
    const docs = await crowi
      .model('OAuthClient')
      .find({ clientId: { $in: [...clientIds] } })
      .exec();
    const policy = docs.some((doc) => doc.source === 'cimd') ? await readExternalOAuthPolicy(crowi) : null;
    const summaries = new Map<string, OAuthClientSummary>();
    for (const doc of docs) {
      const client = toOAuthClientResolution(doc);
      if (!client) continue;
      const { clientId, displayName, metadataHost, source, status } = client;
      summaries.set(clientId, {
        displayName,
        metadataHost,
        source,
        status,
        blockedByPolicy: source === 'cimd' && !isHostAllowed(policy ?? DEFAULT_EXTERNAL_OAUTH_POLICY, metadataHost),
      });
    }
    return summaries;
  } catch {
    debug('client summary lookup failed');
    return null;
  }
}
