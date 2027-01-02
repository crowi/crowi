import { crowi } from 'src/test/setup';

import type { ExternalOAuthPolicy } from './external-oauth-policy';
import * as policyModule from './external-oauth-policy';
import * as resolverModule from './oauth-client-resolver';
import {
  admitOAuthClient,
  type OAuthClientPath,
  type OAuthClientResolution,
  type OAuthClientStatus,
  resolveAdmittedOAuthClient,
  resolveOAuthClient,
  resolveOAuthClientSummaries,
} from './oauth-client-resolver';

const PATHS: readonly OAuthClientPath[] = ['authorize', 'exchange', 'refresh', 'mcp', 'device'];
const CIMD = 'https://chatgpt.com/oauth/client.json';

const resolution = (over: Partial<OAuthClientResolution>): OAuthClientResolution => ({
  clientId: CIMD,
  displayName: 'ChatGPT',
  metadataHost: 'chatgpt.com',
  redirectUris: [],
  allowedScopes: [],
  grantTypes: [],
  type: 'public',
  source: 'cimd',
  trusted: false,
  firstParty: false,
  status: 'active',
  mcpOnly: true,
  ...over,
});

const open: ExternalOAuthPolicy = { enabled: true, allowedHosts: ['chatgpt.com'], scopeCap: 'read_write' };

describe('oauth client resolver', () => {
  const Client = () => crowi.model('OAuthClient');
  const row = (clientId: string, extra: Record<string, unknown> = {}) => ({
    clientId,
    name: `name of ${clientId}`,
    type: 'public',
    secretHash: null,
    redirectUris: ['https://stored.example.com/cb'],
    allowedScopes: ['pages:read', 'pages:write'],
    firstParty: false,
    trusted: false,
    source: 'cimd',
    status: 'active',
    ...extra,
  });
  const insert = (clientId: string, extra: Record<string, unknown> = {}) => Client().collection.insertOne(row(clientId, extra));

  beforeEach(async () => {
    await Client().deleteMany({});
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await Client().deleteMany({});
  });

  it('admitOAuthClient matches table A for every path, source, status and policy', () => {
    const policies: Array<[string, ExternalOAuthPolicy | null, boolean]> = [
      ['not read', null, false],
      ['open', open, true],
      ['read only', { ...open, scopeCap: 'read' }, true],
      ['switched off', { ...open, enabled: false }, false],
      ['host not listed', { ...open, allowedHosts: [] }, false],
      ['parent domain only', { ...open, allowedHosts: ['com', 'sub.chatgpt.com'] }, false],
    ];
    const externalAllowed: Record<OAuthClientStatus, readonly OAuthClientPath[]> = {
      pending: ['exchange', 'refresh', 'mcp'],
      active: ['authorize', 'exchange', 'refresh', 'mcp'],
      revoked: [],
    };
    for (const [label, policy, policyOpen] of policies) {
      for (const path of PATHS) {
        const seeded = resolution({ source: 'seeded', clientId: 'crowi-cli', metadataHost: null, mcpOnly: false });
        expect([label, path, admitOAuthClient(seeded, policy, path)]).toEqual([label, path, true]);
        const mcp = resolution({ source: 'seeded', clientId: 'crowi-mcp', metadataHost: null, firstParty: true });
        expect([label, path, 'crowi-mcp', admitOAuthClient(mcp, policy, path)]).toEqual([label, path, 'crowi-mcp', path !== 'device']);
        for (const status of ['pending', 'active', 'revoked'] as const) {
          const expected = policyOpen && externalAllowed[status].includes(path);
          expect([label, path, status, admitOAuthClient(resolution({ status }), policy, path)]).toEqual([label, path, status, expected]);
        }
      }
    }
  });

  it('resolveOAuthClient normalizes records and treats malformed rows as unknown', async () => {
    const malformed: Array<[string, Record<string, unknown>]> = [
      ['no-source', { source: undefined }],
      ['no-status', { source: 'seeded', status: undefined }],
      ['http://chatgpt.com/client.json', {}],
      ['not a url', {}],
      ['https://chatgpt.com:8443/oauth/client.json', {}],
      ['https://user@chatgpt.com/client.json', {}],
      ['https://chatgpt.com/client.json#x', {}],
      ['https://a.example.com/confidential', { type: 'confidential' }],
      ['https://a.example.com/secret', { secretHash: 'abc' }],
      ['https://a.example.com/trusted', { trusted: true }],
      ['https://a.example.com/first-party', { firstParty: true }],
    ];
    for (const [clientId, extra] of malformed) {
      const doc = row(clientId, extra);
      for (const key of Object.keys(extra)) if (extra[key] === undefined) delete (doc as Record<string, unknown>)[key];
      await Client().collection.insertOne(doc);
    }
    for (const clientId of ['missing', ...malformed.map(([id]) => id)]) {
      expect([clientId, await resolveOAuthClient(crowi, clientId)]).toEqual([clientId, { ok: false, reason: 'unknown' }]);
    }

    await insert(CIMD, {
      status: 'pending',
      allowedScopes: ['pages:read', 'write', 'comments:write'],
      approvedRedirectUris: ['https://chatgpt.com/cb'],
    });
    expect(await resolveOAuthClient(crowi, CIMD)).toEqual({
      ok: true,
      client: {
        clientId: CIMD,
        displayName: CIMD,
        metadataHost: 'chatgpt.com',
        redirectUris: ['https://chatgpt.com/cb'],
        allowedScopes: ['pages:read'],
        grantTypes: [],
        type: 'public',
        source: 'cimd',
        trusted: false,
        firstParty: false,
        status: 'pending',
        mcpOnly: true,
      },
    });
    // Recorded with page scopes only, before adding files was part of writing.
    await Client().collection.updateOne({ clientId: CIMD }, { $set: { allowedScopes: ['pages:read', 'pages:write'] } });
    expect(await resolveOAuthClient(crowi, CIMD)).toMatchObject({ client: { allowedScopes: ['pages:read', 'pages:write', 'attachments:write'] } });
    await Client().collection.updateOne({ clientId: CIMD }, { $set: { approvedName: 'ChatGPT' } });
    expect(await resolveOAuthClient(crowi, CIMD)).toMatchObject({ ok: true, client: { displayName: 'ChatGPT' } });

    jest.spyOn(Client(), 'findByClientId').mockRejectedValueOnce(new Error('db down'));
    await expect(resolveOAuthClient(crowi, CIMD)).rejects.toThrow('db down');
  });

  it('crowi-mcp resolves with fixed trust, redirects and scopes whatever its row says, and only seeded crowi-cli is general-API', async () => {
    await insert('crowi-mcp', {
      source: 'seeded',
      firstParty: false,
      trusted: true,
      redirectUris: ['https://evil.example/cb'],
      allowedScopes: ['write', 'attachments:write'],
    });
    await insert('crowi-cli', { source: 'seeded', firstParty: true });
    expect(await resolveOAuthClient(crowi, 'crowi-mcp')).toMatchObject({
      ok: true,
      client: {
        redirectUris: ['http://127.0.0.1', 'http://localhost'],
        allowedScopes: ['pages:read', 'pages:write', 'attachments:write', 'feeds:read', 'feeds:write'],
        trusted: false,
        firstParty: true,
        mcpOnly: true,
      },
    });
    expect(await resolveOAuthClient(crowi, 'crowi-cli')).toMatchObject({ ok: true, client: { mcpOnly: false } });

    // Only a new sign-in is held to the administrator's cap; external clients being off does not matter.
    await policyModule.saveExternalOAuthPolicy(crowi, { enabled: false, allowedHosts: [], scopeCap: 'read' });
    for (const path of PATHS) {
      const admission = await resolveAdmittedOAuthClient(crowi, 'crowi-mcp', path);
      const permittedScopes =
        path === 'authorize' ? ['pages:read', 'feeds:read'] : ['pages:read', 'pages:write', 'attachments:write', 'feeds:read', 'feeds:write'];
      expect([path, admission]).toEqual([path, path === 'device' ? { ok: false } : expect.objectContaining({ ok: true, permittedScopes })]);
      expect([path, await resolveAdmittedOAuthClient(crowi, 'crowi-cli', path)]).toEqual([path, expect.objectContaining({ ok: true, permittedScopes: null })]);
    }
  });

  it('resolveOAuthClientSummaries uses the shared record conversion and returns null on failure', async () => {
    const trusted = 'https://a.example.com/trusted';
    const ported = 'https://chatgpt.com:8443/oauth/client.json';
    await insert('crowi-cli', { source: 'seeded', firstParty: true });
    await insert(CIMD, { approvedName: 'ChatGPT', status: 'revoked' });
    await insert('legacy-row', { source: undefined });
    await insert(trusted, { trusted: true, approvedName: 'Impostor' });
    await insert(ported, { approvedName: 'Ported' });
    const ids = ['crowi-cli', CIMD, 'legacy-row', trusted, ported, 'missing'];

    expect(await resolveOAuthClientSummaries(crowi, ids)).toEqual(
      new Map([
        ['crowi-cli', { displayName: 'name of crowi-cli', metadataHost: null, source: 'seeded', status: 'active', blockedByPolicy: false }],
        [CIMD, { displayName: 'ChatGPT', metadataHost: 'chatgpt.com', source: 'cimd', status: 'revoked', blockedByPolicy: true }],
      ]),
    );

    jest.spyOn(Client(), 'find').mockImplementation(() => {
      throw new Error('db down');
    });
    expect(await resolveOAuthClientSummaries(crowi, ids)).toBeNull();
    expect(resolverModule).not.toHaveProperty('resolveOAuthClientNames');
  });
});
