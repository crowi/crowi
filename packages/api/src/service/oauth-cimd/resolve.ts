/**
 * Resolution of an external client that fetches its metadata document and
 * records what it says (RFC-0022 §5). Only an authorization request comes
 * here; every other path reads the record alone.
 */
import type { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';

import { readExternalOAuthPolicy } from '../external-oauth-policy';
import { findFixedExternalClient } from '../fixed-external-client';
import { type OAuthClientResolution, readOAuthClientRecord, toOAuthClientResolution } from '../oauth-client-record';
import { CIMD_CLIENT_ID_MAX_BYTES, parseCimdClientId } from './client-id';
import { getValidatedClientMetadata } from './metadata-cache';
import type { ValidatedClientMetadata } from './validate';

type CimdRefusal = 'invalid-client-id' | 'disabled' | 'host-not-allowed' | 'revoked' | 'invalid-document' | 'unavailable' | 'unusable-record';

export type CimdResolveOutcome = { kind: 'resolved'; client: OAuthClientResolution } | { kind: 'seeded' } | { kind: CimdRefusal };

/**
 * The host allow-list is the only admission: a document that passed validation
 * becomes the name and redirect set the client is judged by. Each step is one
 * conditional write, so a concurrent revocation is never undone and an older
 * fetch never replaces a newer one.
 */
const recordMetadata = async (crowi: Crowi, metadata: ValidatedClientMetadata, fetchedAt: Date, requestedBy: Types.ObjectId): Promise<void> => {
  const OAuthClient = crowi.model('OAuthClient');
  const { clientId, host } = metadata;
  const current = {
    lastMetadata: { clientName: metadata.name, redirectUris: metadata.redirectUris, fetchedAt },
    allowedScopes: metadata.allowedScopes,
    grantTypes: metadata.grantTypes,
    approvedName: metadata.name,
    approvedRedirectUris: metadata.redirectUris,
    status: 'active' as const,
  };

  try {
    // An upsert skips the schema's `pre('validate')`, so every fixed value of an external row is named here.
    const { upsertedCount } = await OAuthClient.updateOne(
      { clientId },
      {
        $setOnInsert: {
          clientId,
          source: 'cimd',
          type: 'public',
          secretHash: null,
          firstParty: false,
          trusted: false,
          redirectUris: [],
          name: clientId,
          metadataHost: host,
          createdAt: new Date(),
          requestedBy,
          ...current,
        },
      },
      { upsert: true },
    );
    if (upsertedCount === 1) return;
  } catch (err) {
    // A concurrent request inserted the row first.
    if (!isDuplicateKeyError(err)) throw err;
  }

  const { matchedCount } = await OAuthClient.updateOne(
    {
      clientId,
      source: 'cimd',
      status: { $in: ['pending', 'active'] },
      $or: [{ lastMetadata: null }, { 'lastMetadata.fetchedAt': { $lt: fetchedAt } }],
    },
    { $set: current },
  );
  // The stored document is at least as new as this one; a row still pending takes its values.
  if (matchedCount === 0) await OAuthClient.activatePendingCimdClient(clientId);
};

export async function resolveCimdClientWithMetadata(crowi: Crowi, clientId: string, requestedBy: Types.ObjectId): Promise<CimdResolveOutcome> {
  if (Buffer.byteLength(clientId, 'utf8') > CIMD_CLIENT_ID_MAX_BYTES) return { kind: 'invalid-client-id' };
  const record = await readOAuthClientRecord(crowi, clientId);
  if (record?.source === 'seeded') return { kind: 'seeded' };
  const fixed = findFixedExternalClient(clientId);
  const target = fixed ? null : parseCimdClientId(clientId);
  const host = fixed?.host ?? target?.host;
  if (host === undefined) return { kind: 'invalid-client-id' };

  // Decided before fetching: nothing is requested for a closed feature, host or client.
  const policy = await readExternalOAuthPolicy(crowi);
  if (!policy.enabled) return { kind: 'disabled' };
  if (!policy.allowedHosts.includes(host)) return { kind: 'host-not-allowed' };
  if (record?.status === 'revoked') return { kind: 'revoked' };

  if (fixed) {
    await recordMetadata(crowi, fixed, new Date(), requestedBy);
  } else if (target) {
    const fetched = await getValidatedClientMetadata(target);
    if (fetched.kind === 'invalid') return { kind: 'invalid-document' };
    if (fetched.kind === 'unavailable') return { kind: 'unavailable' };
    await recordMetadata(crowi, fetched.metadata, fetched.fetchedAt, requestedBy);
  }

  // Read again: a revocation during the fetch shows here and the caller refuses it.
  const row = await crowi.model('OAuthClient').findByClientId(clientId);
  const client = row ? toOAuthClientResolution(row) : null;
  return client ? { kind: 'resolved', client } : { kind: 'unusable-record' };
}
