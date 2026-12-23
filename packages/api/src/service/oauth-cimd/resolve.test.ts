import { Types } from 'mongoose';
import { saveExternalOAuthPolicy } from 'src/service/external-oauth-policy';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { crowi } from 'src/test/setup';
import { runOAuthClientSeed } from 'src/util/oauth-client-seed';

import * as cimdFetch from './fetch';
import * as metadataCache from './metadata-cache';
import { addOAuthClientByUrl, resolveCimdClientWithMetadata } from './resolve';

const CLIENT_ID = 'https://claude.ai/oauth/client.json';
const REDIRECT = 'https://claude.ai/cb';
const OTHER_REDIRECT = 'https://claude.ai/other';

describe('external client records', () => {
  const Client = () => crowi.model('OAuthClient');
  const admin = new Types.ObjectId();
  const user = { kind: 'user' as const, userId: new Types.ObjectId() };
  let config: ConfigRow[];
  let redirects: string[];
  let fetch: jest.SpyInstance;

  const row = async () => (await Client().findByClientId(CLIENT_ID))?.toObject();
  const document = () => ({ client_id: CLIENT_ID, client_name: 'Claude', redirect_uris: redirects, token_endpoint_auth_method: 'none' });
  const policy = (patch: { enabled?: boolean; allowedHosts?: string[] } = {}) =>
    saveExternalOAuthPolicy(crowi, { enabled: true, allowedHosts: ['claude.ai'], scopeCap: 'read_write', ...patch });
  const add = (clientId = CLIENT_ID) => addOAuthClientByUrl(crowi, clientId, admin);

  beforeAll(async () => {
    config = await snapshotCrowiConfig(crowi);
    await runOAuthClientSeed(crowi);
    await Client().init();
  });
  beforeEach(async () => {
    metadataCache.clearClientMetadataCache();
    redirects = [REDIRECT];
    fetch = jest.spyOn(cimdFetch, 'fetchClientMetadataDocument').mockImplementation(async () => ({ kind: 'ok', document: document(), headers: {} }));
    await Client().deleteMany({ source: 'cimd' });
    await policy();
  });
  afterAll(async () => {
    await Client().deleteMany({ source: 'cimd' });
    await restoreCrowiConfig(crowi, config);
  });

  it('concurrent discovery creates one pending row and never overwrites approval state', async () => {
    const outcomes = await Promise.all([1, 2].map(() => resolveCimdClientWithMetadata(crowi, CLIENT_ID, user)));
    expect(outcomes.map((outcome) => outcome.kind)).toEqual(['resolved', 'resolved']);
    expect(outcomes.filter((outcome) => outcome.kind === 'resolved' && outcome.created)).toHaveLength(1);
    expect(await Client().countDocuments({ clientId: CLIENT_ID })).toBe(1);
    expect(await row()).toMatchObject({ status: 'pending', requestedBy: user.userId, addedBy: null, grantTypes: ['authorization_code'] });

    await Client().approveCimdClient(CLIENT_ID, admin);
    const approved = await row();
    await resolveCimdClientWithMetadata(crowi, CLIENT_ID, user);
    expect(await row()).toMatchObject({ status: 'active', approvedAt: approved?.approvedAt, approvedRedirectUris: [REDIRECT] });

    // An older document changes nothing, so it cannot send the client back to pending either.
    const stored = (await row())?.lastMetadata;
    jest.spyOn(metadataCache, 'getValidatedClientMetadata').mockResolvedValueOnce({
      kind: 'ok',
      fetchedAt: new Date((stored?.fetchedAt.getTime() ?? 0) - 1000),
      metadata: {
        clientId: CLIENT_ID,
        host: 'claude.ai',
        name: 'Stale',
        redirectUris: [OTHER_REDIRECT],
        grantTypes: ['authorization_code'],
        allowedScopes: ['pages:read'],
      },
    });
    expect(await resolveCimdClientWithMetadata(crowi, CLIENT_ID, user)).toMatchObject({ kind: 'resolved', returnedToPending: false });
    expect(await row()).toMatchObject({ status: 'active', lastMetadata: stored, allowedScopes: ['pages:read', 'pages:write', 'feeds:read', 'feeds:write'] });

    // Revoked while the fetch was in flight: the metadata write leaves the status alone.
    redirects = [OTHER_REDIRECT];
    fetch.mockImplementationOnce(async () => {
      await Client().revokeCimdClient(CLIENT_ID, admin);
      return { kind: 'ok', document: document(), headers: {} };
    });
    expect(await resolveCimdClientWithMetadata(crowi, CLIENT_ID, user)).toMatchObject({ kind: 'resolved', client: { status: 'revoked' } });
    expect(await row()).toMatchObject({ status: 'revoked', approvedRedirectUris: [REDIRECT], lastMetadata: { redirectUris: [OTHER_REDIRECT] } });
  });

  it('adds, approves, updates or refuses a client by URL according to its record', async () => {
    expect(await add()).toEqual({ kind: 'added' });
    expect(await row()).toMatchObject({ status: 'active', addedBy: admin, approvedBy: admin, requestedBy: null, approvedRedirectUris: [REDIRECT] });

    expect(await add()).toEqual({ kind: 'updated' });

    redirects = [OTHER_REDIRECT];
    expect(await add()).toEqual({ kind: 'approved' });
    expect(await row()).toMatchObject({ status: 'active', approvedRedirectUris: [OTHER_REDIRECT] });

    await Client().returnCimdClientToPending(CLIENT_ID);
    expect(await add()).toEqual({ kind: 'approved' });

    await Client().revokeCimdClient(CLIENT_ID, admin);
    fetch.mockClear();
    expect(await add()).toEqual({ kind: 'revoked' });
    expect(await add('crowi-cli')).toEqual({ kind: 'seeded' });
    expect(await add('not a url')).toEqual({ kind: 'invalid-client-id' });
    expect(await add(`https://claude.ai/${'a'.repeat(600)}`)).toEqual({ kind: 'invalid-client-id' });
    await policy({ enabled: false });
    expect(await add()).toEqual({ kind: 'disabled' });
    await policy({ allowedHosts: ['example.com'] });
    expect(await add()).toEqual({ kind: 'host-not-allowed' });
    expect(fetch).not.toHaveBeenCalled();

    await policy();
    await Client().deleteMany({ source: 'cimd' });
    fetch.mockResolvedValueOnce({ kind: 'error', code: 'timeout' });
    expect(await add()).toEqual({ kind: 'unavailable' });
    fetch.mockResolvedValueOnce({ kind: 'error', code: 'blocked' });
    expect(await add()).toEqual({ kind: 'invalid-document' });
    expect(await Client().countDocuments({ clientId: CLIENT_ID })).toBe(0);
  });
});
