/**
 * Resolution of an external client that fetches its metadata document and
 * records what it says (RFC-0022 §5). Only an authorization request and an
 * administrator adding a client by URL come here; every other path reads the
 * record alone.
 */
import type { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import type { OAuthClientDocument } from 'src/models/oauth-client';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';

import { readExternalOAuthPolicy } from '../external-oauth-policy';
import { type OAuthClientResolution, readOAuthClientRecord, toOAuthClientResolution } from '../oauth-client-record';
import { CIMD_CLIENT_ID_MAX_BYTES, type CimdClientId, parseCimdClientId } from './client-id';
import { getValidatedClientMetadata } from './metadata-cache';
import type { ValidatedClientMetadata } from './validate';

export type CimdActor = { kind: 'user'; userId: Types.ObjectId } | { kind: 'admin'; userId: Types.ObjectId };

type CimdRefusal = 'invalid-client-id' | 'disabled' | 'host-not-allowed' | 'revoked' | 'invalid-document' | 'unavailable' | 'unusable-record';

export type CimdResolveOutcome =
  | { kind: 'resolved'; client: OAuthClientResolution; created: boolean; returnedToPending: boolean }
  | { kind: 'seeded' }
  | { kind: CimdRefusal };

export type AddOAuthClientByUrlResult = { kind: 'added' | 'approved' | 'updated' | 'seeded' | CimdRefusal };

/**
 * Insert a pending row, or refresh the metadata of an existing one. Neither
 * write names a status or approval field, so a concurrent approval or revocation
 * always survives. Returns whether a row was inserted.
 */
const recordMetadata = async (crowi: Crowi, target: CimdClientId, metadata: ValidatedClientMetadata, fetchedAt: Date, actor: CimdActor): Promise<boolean> => {
  const OAuthClient = crowi.model('OAuthClient');
  const { clientId, host } = target;
  const current = {
    lastMetadata: { clientName: metadata.name, redirectUris: metadata.redirectUris, fetchedAt },
    allowedScopes: metadata.allowedScopes,
    grantTypes: metadata.grantTypes,
  };

  try {
    // An upsert skips the schema's `pre('validate')`, so every fixed value of an external row is named here.
    const { upsertedCount } = await OAuthClient.updateOne(
      { clientId },
      {
        $setOnInsert: {
          clientId,
          source: 'cimd',
          status: 'pending',
          type: 'public',
          secretHash: null,
          firstParty: false,
          trusted: false,
          redirectUris: [],
          name: clientId,
          approvedName: null,
          approvedRedirectUris: [],
          metadataHost: host,
          createdAt: new Date(),
          ...(actor.kind === 'user' ? { requestedBy: actor.userId } : { addedBy: actor.userId }),
          ...current,
        },
      },
      { upsert: true },
    );
    if (upsertedCount === 1) return true;
  } catch (err) {
    // A concurrent request inserted the row first.
    if (!isDuplicateKeyError(err)) throw err;
  }

  // Only a newer document is written: another replica's stale cache cannot roll the record back.
  await OAuthClient.updateOne({ clientId, source: 'cimd', $or: [{ lastMetadata: null }, { 'lastMetadata.fetchedAt': { $lt: fetchedAt } }] }, { $set: current });
  return false;
};

/** An approval covers one redirect set; order and repetition are not a change. */
const redirectSetChanged = (row: OAuthClientDocument): boolean => {
  if (row.status !== 'active' || !row.lastMetadata) return false;
  const latest = new Set(row.lastMetadata.redirectUris);
  const approved = new Set(row.approvedRedirectUris);
  return latest.size !== approved.size || [...latest].some((uri) => !approved.has(uri));
};

export async function resolveCimdClientWithMetadata(crowi: Crowi, clientId: string, actor: CimdActor): Promise<CimdResolveOutcome> {
  if (Buffer.byteLength(clientId, 'utf8') > CIMD_CLIENT_ID_MAX_BYTES) return { kind: 'invalid-client-id' };
  const record = await readOAuthClientRecord(crowi, clientId);
  if (record?.source === 'seeded') return { kind: 'seeded' };
  const target = parseCimdClientId(clientId);
  if (!target) return { kind: 'invalid-client-id' };

  // Decided before fetching: nothing is requested for a closed feature, host or client.
  const policy = await readExternalOAuthPolicy(crowi);
  if (!policy.enabled) return { kind: 'disabled' };
  if (!policy.allowedHosts.includes(target.host)) return { kind: 'host-not-allowed' };
  if (record?.status === 'revoked') return { kind: 'revoked' };

  const fetched = await getValidatedClientMetadata(target);
  if (fetched.kind === 'invalid') return { kind: 'invalid-document' };
  if (fetched.kind === 'unavailable') return { kind: 'unavailable' };

  const created = await recordMetadata(crowi, target, fetched.metadata, fetched.fetchedAt, actor);

  const OAuthClient = crowi.model('OAuthClient');
  let row = await OAuthClient.findByClientId(clientId);
  let returnedToPending = false;
  if (row && redirectSetChanged(row)) {
    returnedToPending = (await OAuthClient.returnCimdClientToPending(clientId)).ok;
    row = await OAuthClient.findByClientId(clientId);
  }
  const client = row ? toOAuthClientResolution(row) : null;
  return client ? { kind: 'resolved', client, created, returnedToPending } : { kind: 'unusable-record' };
}

/** An administrator naming a client is the approval of it. A revoked client stays revoked. */
export async function addOAuthClientByUrl(crowi: Crowi, clientId: string, adminUserId: Types.ObjectId): Promise<AddOAuthClientByUrlResult> {
  const outcome = await resolveCimdClientWithMetadata(crowi, clientId, { kind: 'admin', userId: adminUserId });
  if (outcome.kind !== 'resolved') return { kind: outcome.kind };
  const { client, created } = outcome;
  if (!created && client.status !== 'pending') return { kind: client.status === 'active' ? 'updated' : 'revoked' };

  const approval = await crowi.model('OAuthClient').approveCimdClient(clientId, adminUserId);
  if (approval.ok) return { kind: created ? 'added' : 'approved' };
  return { kind: approval.reason === 'wrong_state' ? 'revoked' : 'unusable-record' };
}
