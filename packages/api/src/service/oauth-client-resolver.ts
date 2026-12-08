/**
 * The one place OAuth client rows are turned into something the OAuth and MCP
 * boundaries act on (RFC-0022 §5.1), plus the admission rules per path.
 *
 * Nothing here may import from `hono/`: `hono/middleware/auth.ts` imports this.
 */
import type { Scope } from '@crowi/api-contract';
import Debug from 'debug';

import type Crowi from 'src/crowi';
import type { OAuthClientDocument, OAuthClientSource, OAuthClientStatus } from 'src/models/oauth-client';

import { EXTERNAL_CLIENT_SCOPES, type ExternalOAuthPolicy, permittedExternalScopes, readExternalOAuthPolicy } from './external-oauth-policy';

export type { OAuthClientSource, OAuthClientStatus };

const debug = Debug('crowi:service:oauth-client-resolver');

export interface OAuthClientResolution {
  clientId: string;
  /** seeded: `name`; cimd: `approvedName`, or `clientId` while never approved. */
  displayName: string;
  /** cimd: lower-cased hostname of `client_id`; seeded: null. */
  metadataHost: string | null;
  /** seeded: `redirectUris`; cimd: the approved snapshot. */
  redirectUris: readonly string[];
  allowedScopes: readonly string[];
  type: 'public' | 'confidential';
  source: OAuthClientSource;
  /** Always false for cimd (a row claiming otherwise resolves as unknown). */
  trusted: boolean;
  firstParty: boolean;
  status: OAuthClientStatus;
}

export type ResolveOAuthClientMode = { kind: 'record' };
export type ResolveOAuthClientResult = { ok: true; client: OAuthClientResolution } | { ok: false; reason: 'unknown' };

export type OAuthClientPath = 'authorize' | 'exchange' | 'refresh' | 'mcp' | 'device';
export type OAuthClientAdmission = { ok: true; client: OAuthClientResolution; permittedScopes: readonly Scope[] | null } | { ok: false };

/** Hostname of an external `client_id`, or null when it is not a plain `https:` URL. */
const externalClientHost = (clientId: string): string | null => {
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '' || url.hash !== '') return null;
  return url.hostname.toLowerCase();
};

/**
 * Hydration does not validate, and raw updates skip the schema hook, so every
 * value that decides trust is checked here. A row that fails is unknown; it is
 * never repaired into an acceptable one.
 */
const toResolution = (doc: OAuthClientDocument): OAuthClientResolution | null => {
  const { clientId, source, status, type } = doc;
  if (status !== 'pending' && status !== 'active' && status !== 'revoked') return null;
  const common = { clientId, type, source, status };

  if (source === 'seeded') {
    return {
      ...common,
      displayName: doc.name,
      metadataHost: null,
      redirectUris: [...doc.redirectUris],
      allowedScopes: [...doc.allowedScopes],
      trusted: doc.trusted,
      firstParty: doc.firstParty,
    };
  }

  if (source !== 'cimd') return null;
  const metadataHost = externalClientHost(clientId);
  if (metadataHost === null) return null;
  if (type !== 'public' || doc.secretHash !== null || doc.firstParty !== false || doc.trusted !== false) return null;
  return {
    ...common,
    displayName: doc.approvedName ?? clientId,
    metadataHost,
    redirectUris: [...doc.approvedRedirectUris],
    allowedScopes: narrowToPermittedScopes(doc.allowedScopes, EXTERNAL_CLIENT_SCOPES),
    trusted: false,
    firstParty: false,
  };
};

/** A database failure throws; it is never reported as `unknown`. */
export async function resolveOAuthClient(
  crowi: Crowi,
  clientId: string,
  _mode: ResolveOAuthClientMode = { kind: 'record' },
): Promise<ResolveOAuthClientResult> {
  const doc = await crowi.model('OAuthClient').findByClientId(clientId);
  const client = doc ? toResolution(doc) : null;
  return client ? { ok: true, client } : { ok: false, reason: 'unknown' };
}

/** Whether `client` may use `path`. An external client is never admitted without a policy. */
export function admitOAuthClient(client: OAuthClientResolution, policy: ExternalOAuthPolicy | null, path: OAuthClientPath): boolean {
  if (client.source === 'seeded') return true;
  if (policy === null || path === 'device') return false;
  if (!policy.enabled || client.metadataHost === null || !policy.allowedHosts.includes(client.metadataHost)) return false;
  // A client returned to `pending` keeps its existing connections; only new authorizations stop.
  return path === 'authorize' ? client.status === 'active' : client.status !== 'revoked';
}

/** Resolve and admit in one step. Seeded clients never cause a policy read. */
export async function resolveAdmittedOAuthClient(crowi: Crowi, clientId: string, path: OAuthClientPath): Promise<OAuthClientAdmission> {
  const resolved = await resolveOAuthClient(crowi, clientId);
  if (!resolved.ok) return { ok: false };
  const { client } = resolved;
  const policy = client.source === 'cimd' ? await readExternalOAuthPolicy(crowi) : null;
  if (!admitOAuthClient(client, policy, path)) return { ok: false };
  return { ok: true, client, permittedScopes: policy ? permittedExternalScopes(policy) : null };
}

/**
 * Narrow scopes to an external client's permitted set by exact string match:
 * umbrella scopes are dropped rather than expanded. `null` (seeded) keeps all.
 */
export function narrowToPermittedScopes<T extends string>(scopes: Iterable<T>, permitted: readonly string[] | null): T[] {
  const all = [...scopes];
  return permitted === null ? all : all.filter((scope) => permitted.includes(scope));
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

/**
 * Display names for a set of client ids. Never throws: a failed lookup must not
 * stop a session list or revocation, and callers fall back to the raw id.
 */
export async function resolveOAuthClientNames(crowi: Crowi, clientIds: readonly string[]): Promise<Map<string, string>> {
  try {
    const docs = await crowi
      .model('OAuthClient')
      .find({ clientId: { $in: [...clientIds] } })
      .exec();
    const names = new Map<string, string>();
    for (const doc of docs) {
      const client = toResolution(doc);
      if (client) names.set(client.clientId, client.displayName);
    }
    return names;
  } catch {
    debug('client name lookup failed');
    return new Map();
  }
}
