/**
 * Reads one OAuth client row and turns it into what the OAuth and MCP
 * boundaries act on (RFC-0022 §5.1). Below both the resolver and the metadata
 * document resolution, so neither imports the other.
 */
import { CROWI_MCP_CLIENT_ID } from '@crowi/api-contract';

import type Crowi from 'src/crowi';
import type { OAuthClientDocument, OAuthClientSource, OAuthClientStatus } from 'src/models/oauth-client';

import { EXTERNAL_CLIENT_SCOPES, externalScopesOf } from './external-oauth-policy';
import { findFixedExternalClient } from './fixed-external-client';

/**
 * What `crowi-mcp` is, regardless of its row. The row exists so sessions and
 * revocation have a client to name; editing it must not skip consent or widen
 * the redirect targets or scopes, so trust, redirects and scopes come from here.
 */
export const CROWI_MCP_REDIRECT_URIS: readonly string[] = ['http://127.0.0.1', 'http://localhost'];
export const CROWI_MCP_SCOPES = EXTERNAL_CLIENT_SCOPES;

export interface OAuthClientResolution {
  clientId: string;
  /** seeded: `name`; cimd: `approvedName`, or `clientId` while no document was verified. */
  displayName: string;
  /** cimd: lower-cased hostname of `client_id`, or the service's host for a fixed external client; seeded: null. */
  metadataHost: string | null;
  /** seeded: `redirectUris`; cimd: `approvedRedirectUris`, from the last verified document. */
  redirectUris: readonly string[];
  allowedScopes: readonly string[];
  /** cimd: from the metadata document; seeded: unused and empty. */
  grantTypes: readonly string[];
  type: 'public' | 'confidential';
  source: OAuthClientSource;
  /** Always false for cimd (a row claiming otherwise resolves as unknown). */
  trusted: boolean;
  firstParty: boolean;
  status: OAuthClientStatus;
  /**
   * Not stored: true for every external client and for `crowi-mcp`. Such a
   * client's codes and tokens are always bound to the MCP resource, never
   * device-flow, and narrowed to what the user chose on the consent screen.
   */
  mcpOnly: boolean;
}

/**
 * Narrow scopes to an external client's permitted set by exact string match:
 * umbrella scopes are dropped rather than expanded. `null` (seeded) keeps all.
 */
export function narrowToPermittedScopes<T extends string>(scopes: Iterable<T>, permitted: readonly string[] | null): T[] {
  const all = [...scopes];
  return permitted === null ? all : all.filter((scope) => permitted.includes(scope));
}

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
export function toOAuthClientResolution(doc: OAuthClientDocument): OAuthClientResolution | null {
  const { clientId, source, status, type } = doc;
  if (status !== 'pending' && status !== 'active' && status !== 'revoked') return null;
  const common = { clientId, type, source, status, grantTypes: [...(doc.grantTypes ?? [])] };

  if (source === 'seeded') {
    if (clientId === CROWI_MCP_CLIENT_ID) {
      return {
        ...common,
        displayName: doc.name,
        metadataHost: null,
        redirectUris: [...CROWI_MCP_REDIRECT_URIS],
        allowedScopes: [...CROWI_MCP_SCOPES],
        trusted: false,
        firstParty: true,
        mcpOnly: true,
      };
    }
    return {
      ...common,
      displayName: doc.name,
      metadataHost: null,
      redirectUris: [...doc.redirectUris],
      allowedScopes: [...doc.allowedScopes],
      trusted: doc.trusted,
      firstParty: doc.firstParty,
      mcpOnly: false,
    };
  }

  if (source !== 'cimd') return null;
  // Redirects of a fixed client come from the code, so editing its row never widens them.
  const fixed = findFixedExternalClient(clientId);
  const metadataHost = fixed ? fixed.host : externalClientHost(clientId);
  if (metadataHost === null) return null;
  if (type !== 'public' || doc.secretHash !== null || doc.firstParty !== false || doc.trusted !== false) return null;
  return {
    ...common,
    displayName: doc.approvedName ?? clientId,
    metadataHost,
    redirectUris: [...(fixed?.redirectUris ?? doc.approvedRedirectUris)],
    allowedScopes: externalScopesOf(doc.allowedScopes),
    trusted: false,
    firstParty: false,
    mcpOnly: true,
  };
}

/** A database failure throws; it is never reported as a missing record. */
export async function readOAuthClientRecord(crowi: Crowi, clientId: string): Promise<OAuthClientResolution | null> {
  const doc = await crowi.model('OAuthClient').findByClientId(clientId);
  return doc ? toOAuthClientResolution(doc) : null;
}
