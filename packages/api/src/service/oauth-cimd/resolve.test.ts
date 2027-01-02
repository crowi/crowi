import { Types } from 'mongoose';
import { saveExternalOAuthPolicy } from 'src/service/external-oauth-policy';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { crowi } from 'src/test/setup';
import { runOAuthClientSeed } from 'src/util/oauth-client-seed';

import * as cimdFetch from './fetch';
import * as metadataCache from './metadata-cache';
import { resolveCimdClientWithMetadata } from './resolve';

const CLIENT_ID = 'https://claude.ai/oauth/client.json';
const REDIRECT = 'https://claude.ai/cb';
const OTHER_REDIRECT = 'https://claude.ai/other';

describe('external client records', () => {
  const Client = () => crowi.model('OAuthClient');
  const admin = new Types.ObjectId();
  const user = new Types.ObjectId();
  let config: ConfigRow[];
  let redirects: string[];
  let fetch: jest.SpyInstance;

  const row = async () => (await Client().findByClientId(CLIENT_ID))?.toObject();
  const resolve = (clientId = CLIENT_ID) => resolveCimdClientWithMetadata(crowi, clientId, user);
  const document = () => ({ client_id: CLIENT_ID, client_name: 'Claude', redirect_uris: redirects, token_endpoint_auth_method: 'none' });
  const policy = (patch: { enabled?: boolean; allowedHosts?: string[] } = {}) =>
    saveExternalOAuthPolicy(crowi, { enabled: true, allowedHosts: ['claude.ai'], scopeCap: 'read_write', ...patch });
  /** The next metadata lookup answers this document, fetched at `fetchedAt`. */
  const nextFetch = (fetchedAt: Date, name: string, redirectUris: string[]) =>
    jest.spyOn(metadataCache, 'getValidatedClientMetadata').mockResolvedValueOnce({
      kind: 'ok',
      fetchedAt,
      metadata: { clientId: CLIENT_ID, host: 'claude.ai', name, redirectUris, grantTypes: ['authorization_code'], allowedScopes: ['pages:read'] },
    });
  /** A row written as an earlier build left it. */
  const insertRow = (fields: Record<string, unknown>) =>
    Client().collection.insertOne({
      clientId: CLIENT_ID,
      source: 'cimd',
      type: 'public',
      secretHash: null,
      firstParty: false,
      trusted: false,
      redirectUris: [],
      name: CLIENT_ID,
      metadataHost: 'claude.ai',
      allowedScopes: ['pages:read'],
      grantTypes: ['authorization_code'],
      approvedName: null,
      approvedRedirectUris: [],
      createdAt: new Date(),
      ...fields,
    });

  beforeAll(async () => {
    config = await snapshotCrowiConfig(crowi);
    await runOAuthClientSeed(crowi);
    await Client().init();
  });
  beforeEach(async () => {
    jest.restoreAllMocks();
    metadataCache.clearClientMetadataCache();
    redirects = [REDIRECT];
    fetch = jest.spyOn(cimdFetch, 'fetchClientMetadataDocument').mockImplementation(async () => ({ kind: 'ok', document: document(), headers: {} }));
    await Client().deleteMany({ source: 'cimd' });
    await policy();
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await Client().deleteMany({ source: 'cimd' });
    await restoreCrowiConfig(crowi, config);
  });

  it('concurrent first connects both resolve to one active row', async () => {
    const outcomes = await Promise.all([1, 2].map(() => resolve()));
    expect(outcomes).toEqual([
      { kind: 'resolved', client: expect.objectContaining({ status: 'active', displayName: 'Claude', redirectUris: [REDIRECT] }) },
      { kind: 'resolved', client: expect.objectContaining({ status: 'active', displayName: 'Claude', redirectUris: [REDIRECT] }) },
    ]);
    expect(await Client().countDocuments({ clientId: CLIENT_ID })).toBe(1);
    expect(await row()).toMatchObject({
      status: 'active',
      requestedBy: user,
      approvedName: 'Claude',
      approvedRedirectUris: [REDIRECT],
      lastMetadata: { clientName: 'Claude', redirectUris: [REDIRECT] },
      grantTypes: ['authorization_code'],
    });
  });

  it('a newer document replaces the name and redirect set; an older one changes nothing', async () => {
    await resolve();
    const stored = (await row())?.lastMetadata;
    const base = stored?.fetchedAt.getTime() ?? 0;

    nextFetch(new Date(base + 1000), 'Claude 2', [REDIRECT, OTHER_REDIRECT]);
    expect(await resolve()).toMatchObject({
      kind: 'resolved',
      client: { status: 'active', displayName: 'Claude 2', redirectUris: [REDIRECT, OTHER_REDIRECT] },
    });

    nextFetch(new Date(base + 3000), 'Claude 3', [OTHER_REDIRECT]);
    await resolve();
    const newest = await row();
    expect(newest).toMatchObject({ approvedName: 'Claude 3', approvedRedirectUris: [OTHER_REDIRECT], allowedScopes: ['pages:read'] });

    nextFetch(new Date(base + 2000), 'Stale', [REDIRECT]);
    expect(await resolve()).toMatchObject({ kind: 'resolved', client: { status: 'active', displayName: 'Claude 3', redirectUris: [OTHER_REDIRECT] } });
    expect(await row()).toEqual(newest);
  });

  it('never brings a revoked client back, including one revoked while its document was fetched', async () => {
    await resolve();
    const before = await row();

    redirects = [OTHER_REDIRECT];
    fetch.mockImplementationOnce(async () => {
      await Client().revokeCimdClient(CLIENT_ID, admin);
      return { kind: 'ok', document: document(), headers: {} };
    });
    metadataCache.clearClientMetadataCache();
    expect(await resolve()).toMatchObject({ kind: 'resolved', client: { status: 'revoked' } });
    expect(await row()).toMatchObject({
      status: 'revoked',
      revokedBy: admin,
      approvedRedirectUris: [REDIRECT],
      lastMetadata: before?.lastMetadata,
    });

    // Once revoked, nothing is fetched and nothing is written, whatever the document says now.
    fetch.mockClear();
    metadataCache.clearClientMetadataCache();
    expect(await resolve()).toEqual({ kind: 'revoked' });
    expect(fetch).not.toHaveBeenCalled();
    expect((await row())?.status).toBe('revoked');
  });

  it('activates a pending row, keeping stored metadata that is at least as new', async () => {
    const at = new Date('2026-06-01T00:00:00Z');
    const later = new Date('2026-06-02T00:00:00Z');
    const cases: { name: string; stored: Date; fetched: Date; expected: { approvedName: string; approvedRedirectUris: string[] } }[] = [
      { name: 'same fetch time', stored: at, fetched: at, expected: { approvedName: 'Stored', approvedRedirectUris: [OTHER_REDIRECT] } },
      { name: 'stored is newer', stored: later, fetched: at, expected: { approvedName: 'Stored', approvedRedirectUris: [OTHER_REDIRECT] } },
      { name: 'fetched is newer', stored: at, fetched: later, expected: { approvedName: 'Fetched', approvedRedirectUris: [REDIRECT] } },
    ];
    for (const { name, stored, fetched, expected } of cases) {
      await Client().deleteMany({ source: 'cimd' });
      await insertRow({ status: 'pending', lastMetadata: { clientName: 'Stored', redirectUris: [OTHER_REDIRECT], fetchedAt: stored } });
      nextFetch(fetched, 'Fetched', [REDIRECT]);
      const outcome = await resolve();
      expect({ name, outcome }).toMatchObject({ name, outcome: { kind: 'resolved', client: { status: 'active' } } });
      expect({ name, row: await row() }).toMatchObject({ name, row: { status: 'active', ...expected } });
    }

    // A pending row that never stored metadata takes the fetched document.
    await Client().deleteMany({ source: 'cimd' });
    await insertRow({ status: 'pending', lastMetadata: null });
    nextFetch(at, 'Fetched', [REDIRECT]);
    await resolve();
    expect(await row()).toMatchObject({ status: 'active', approvedName: 'Fetched', approvedRedirectUris: [REDIRECT] });
  });

  it('leaves a row without a status untouched and refuses it', async () => {
    await insertRow({ lastMetadata: { clientName: 'Stored', redirectUris: [OTHER_REDIRECT], fetchedAt: new Date('2026-06-01T00:00:00Z') } });
    const before = await Client().collection.findOne({ clientId: CLIENT_ID });
    expect(await resolve()).toEqual({ kind: 'unusable-record' });
    expect(await Client().collection.findOne({ clientId: CLIENT_ID })).toEqual(before);
  });

  it('refuses without fetching while the feature, the host or the id rules it out', async () => {
    expect(await resolve('crowi-cli')).toEqual({ kind: 'seeded' });
    expect(await resolve('not a url')).toEqual({ kind: 'invalid-client-id' });
    expect(await resolve(`https://claude.ai/${'a'.repeat(600)}`)).toEqual({ kind: 'invalid-client-id' });
    await policy({ enabled: false });
    expect(await resolve()).toEqual({ kind: 'disabled' });
    await policy({ allowedHosts: ['example.com'] });
    expect(await resolve()).toEqual({ kind: 'host-not-allowed' });
    expect(fetch).not.toHaveBeenCalled();

    await policy();
    fetch.mockResolvedValueOnce({ kind: 'error', code: 'timeout' });
    expect(await resolve()).toEqual({ kind: 'unavailable' });
    fetch.mockResolvedValueOnce({ kind: 'error', code: 'blocked' });
    expect(await resolve()).toEqual({ kind: 'invalid-document' });
    expect(await Client().countDocuments({ clientId: CLIENT_ID })).toBe(0);
  });
});
