/**
 * External MCP clients, end to end: the official SDK client starts from the MCP URL alone and goes through discovery,
 * client-metadata authorization, approval, consent, code exchange, MCP use and refresh, then every way of stopping it.
 *
 * The cases are one scenario in order and share state: when several fail, only the first failure is meaningful.
 */

import type { AddressInfo } from 'node:net';
import { type OAuthClientProvider, type OAuthDiscoveryState, UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import jwt from 'jsonwebtoken';
import type { UserDocument } from 'src/models/user';
import chatgpt from 'src/service/oauth-cimd/__fixtures__/chatgpt-client-metadata.json';
import claudeAi from 'src/service/oauth-cimd/__fixtures__/claude-ai-client-metadata.json';
import * as cimdFetch from 'src/service/oauth-cimd/fetch';
import { clearClientMetadataCache } from 'src/service/oauth-cimd/metadata-cache';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { createAuthorizeContext, postAsBrowser } from 'src/test/oauth-authorize-helpers';
import { app, crowi } from 'src/test/setup';
import { bearerAuthHeaders, createTestUser } from 'src/test/test-helpers';
import { buildMcpBinding, type McpBinding, PROTECTED_RESOURCE_METADATA_PATH } from 'src/util/oauth-resource';
import request from 'supertest';

const PATH_PREFIX = '/mcp-oauth-interop-test/';
const BOTH_SCOPES = 'pages:read pages:write feeds:read feeds:write';
const READ_SCOPES = 'pages:read feeds:read';
const OPEN_POLICY = { enabled: true, allowedHosts: ['claude.ai', 'chatgpt.com'], scopeCap: 'read_write' };
const DOCUMENTS: Record<string, Record<string, unknown>> = { [claudeAi.client_id]: claudeAi, [chatgpt.client_id]: chatgpt };

type Metadata = typeof claudeAi | typeof chatgpt;

/** What an MCP host keeps for one connection. Values are stored exactly as the SDK hands them over. */
class MemoryProvider implements OAuthClientProvider {
  readonly authorizationUrls: URL[] = [];
  issuedState = '';
  storedTokens: OAuthTokens | undefined;
  private client: OAuthClientInformationMixed | undefined;
  private verifier = '';
  private discovery: OAuthDiscoveryState | undefined;

  constructor(private readonly document: Metadata) {}

  get clientMetadataUrl(): string {
    return this.document.client_id;
  }

  get redirectUrl(): string {
    return this.document.redirect_uris[0];
  }

  get clientMetadata(): OAuthClientMetadata {
    return { client_name: this.document.client_name, redirect_uris: [this.redirectUrl], token_endpoint_auth_method: 'none' };
  }

  state(): string {
    this.issuedState = `state-${Math.random().toString(36).slice(2)}`;
    return this.issuedState;
  }

  tokens = () => this.storedTokens;
  saveTokens = (tokens: OAuthTokens) => {
    this.storedTokens = tokens;
  };
  clientInformation = () => this.client;
  saveClientInformation = (client: OAuthClientInformationMixed) => {
    this.client = client;
  };
  codeVerifier = () => this.verifier;
  saveCodeVerifier = (verifier: string) => {
    this.verifier = verifier;
  };
  discoveryState = () => this.discovery;
  saveDiscoveryState = (discovery: OAuthDiscoveryState) => {
    this.discovery = discovery;
  };
  redirectToAuthorization = (url: URL) => {
    this.authorizationUrls.push(url);
  };

  get accessToken(): string {
    return this.storedTokens?.access_token ?? '';
  }

  get refreshToken(): string {
    return this.storedTokens?.refresh_token ?? '';
  }
}

describe('MCP OAuth interoperability (end to end)', () => {
  let env: { CLIENT_URL?: string };
  let originalClientUrl: string | undefined;
  let configSnapshot: ConfigRow[];
  let origin: string;
  let binding: McpBinding;
  let user: UserDocument;
  let webToken: string;
  let adminToken: string;
  let pat: string;
  const clients: Client[] = [];

  /** Whether the vendors' documents can be fetched right now; every request for one is recorded either way. */
  let documentsReachable = true;
  const fetched: string[] = [];

  let claude: MemoryProvider;
  let claudeClient: Client;
  let firstAuthorization: { transport: StreamableHTTPClientTransport; url: URL };

  beforeAll(async () => {
    configSnapshot = await snapshotCrowiConfig(crowi);
    env = crowi.getEnv() as { CLIENT_URL?: string };
    originalClientUrl = env.CLIENT_URL;
    origin = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    env.CLIENT_URL = origin;
    binding = buildMcpBinding(crowi) as McpBinding;

    const created = await createTestUser({ name: 'Interop User', username: 'mcp-interop', email: 'mcp-interop@example.com' });
    user = created.user;
    webToken = created.accessToken;
    ({ accessToken: adminToken } = await createTestUser({
      name: 'Interop Admin',
      username: 'mcp-interop-admin',
      email: 'mcp-interop-admin@example.com',
      admin: true,
    }));

    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const { token, tokenHash } = PersonalAccessToken.generateToken();
    await PersonalAccessToken.create({ tokenHash, userId: user._id, name: 'mcp-interop-pat', scopes: ['pages:read'] });
    pat = token;
  });

  beforeEach(() => {
    clearClientMetadataCache();
    jest.spyOn(cimdFetch, 'fetchClientMetadataDocument').mockImplementation(async (target) => {
      fetched.push(target.clientId);
      const document = DOCUMENTS[target.clientId];
      return documentsReachable && document ? { kind: 'ok', document, headers: {} } : { kind: 'error', code: 'network' };
    });
  });

  afterAll(async () => {
    try {
      await Promise.all(clients.map((client) => client.close()));
    } finally {
      env.CLIENT_URL = originalClientUrl;
      await restoreCrowiConfig(crowi, configSnapshot);
    }
  });

  const admin = {
    savePolicy: async (patch: Partial<typeof OPEN_POLICY> = {}) => {
      const res = await request(app)
        .put('/api/admin/ai-integrations')
        .set(bearerAuthHeaders(adminToken))
        .send({ ...OPEN_POLICY, ...patch });
      expect(res.status).toBe(200);
    },
    findClient: async (clientId: string) => {
      const res = await request(app).get('/api/admin/ai-integrations/clients').set(bearerAuthHeaders(adminToken));
      expect(res.status).toBe(200);
      return (res.body.clients as Array<Record<string, unknown>>).find((client) => client.clientId === clientId);
    },
    post: (path: '' | '/approve' | '/revoke', body: object) =>
      request(app).post(`/api/admin/ai-integrations/clients${path}`).set(bearerAuthHeaders(adminToken)).send(body),
  };

  const newConnection = (provider: MemoryProvider) => {
    const transport = new StreamableHTTPClientTransport(new URL(binding.resource), { authProvider: provider });
    const client = new Client({ name: 'mcp-oauth-interop', version: '1.0.0' });
    clients.push(client);
    return { client, transport };
  };

  /** A first connection without tokens: it stops at the authorization URL. */
  const startAuthorization = async (provider: MemoryProvider) => {
    const { client, transport } = newConnection(provider);
    await expect(client.connect(transport)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(provider.authorizationUrls).toHaveLength(1);
    return { transport, url: provider.authorizationUrls[0] };
  };

  /** The body the consent screen builds from the authorization URL it was opened with. */
  const contextParams = (url: URL) => {
    const names = ['client_id', 'redirect_uri', 'scope', 'code_challenge', 'code_challenge_method', 'state', 'resource'];
    return Object.fromEntries(names.flatMap((name) => (url.searchParams.has(name) ? [[name, url.searchParams.get(name)]] : [])));
  };
  const requestContext = (url: URL) => createAuthorizeContext(app, webToken, contextParams(url));

  /** The user's browser: opens the consent screen and approves with `scope`. */
  const consentAs = async (url: URL, scope: string, { thenUnreachable = false } = {}) => {
    const { res: context, cookie } = await requestContext(url);
    if (thenUnreachable) documentsReachable = false;
    expect(context.status).toBe(200);
    const approval = await postAsBrowser(app, webToken, '/api/oauth/authorize', { context: context.body.context, scope }, cookie);
    expect(approval.status).toBe(200);
    return { context: context.body, redirect: new URL(approval.body.redirectUri) };
  };

  const finishConnection = async (provider: MemoryProvider, transport: StreamableHTTPClientTransport, redirect: URL) => {
    await transport.finishAuth(redirect.searchParams.get('code') as string);
    const next = newConnection(provider);
    await next.client.connect(next.transport);
    return next;
  };

  const postMcp = (token?: string, payload: object = { jsonrpc: '2.0', id: 1, method: 'tools/list' }) => {
    const req = request(app).post('/api/mcp').set('Content-Type', 'application/json').set('Accept', 'application/json, text/event-stream');
    return (token ? req.set(bearerAuthHeaders(token)) : req).send(payload);
  };

  const refresh = (refreshToken: string, clientId: string) =>
    request(app).post('/api/oauth/token').send({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId });

  /** Refreshes outside the SDK, handing the rotated tokens back to the provider so the SDK can continue. */
  const refreshInto = async (provider: MemoryProvider) => {
    const res = await refresh(provider.refreshToken, provider.clientMetadataUrl);
    expect(res.status).toBe(200);
    provider.storedTokens = { ...(provider.storedTokens as OAuthTokens), ...(res.body as OAuthTokens) };
    return res.body.scope as string;
  };

  const expectMcpRefused = async (accessToken: string) => {
    const res = await postMcp(accessToken);
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toContain('resource_metadata=');
    expect(res.headers['www-authenticate']).toContain('error="invalid_token"');
  };

  const expectRefreshRefused = async (refreshToken: string, clientId: string) => {
    const res = await refresh(refreshToken, clientId);
    expect({ status: res.status, error: res.body.error }).toEqual({ status: 400, error: 'invalid_grant' });
  };

  const expectStopped = async (provider: MemoryProvider) => {
    await expectMcpRefused(provider.accessToken);
    await expectRefreshRefused(provider.refreshToken, provider.clientMetadataUrl);
  };

  const createPage = (client: Client, name: string) =>
    client.callTool({ name: 'crowi_create_page', arguments: { path: `${PATH_PREFIX}${name}`, body: `# ${name}` } });
  const findPage = (name: string) => crowi.model('Page').findOne({ path: `${PATH_PREFIX}${name}` });
  const toolNames = async (client: Client) => (await client.listTools()).tools.map((tool) => tool.name);

  const claudeSessions = async () => {
    const res = await request(app).get('/api/me/oauth-sessions').set(bearerAuthHeaders(webToken));
    expect(res.status).toBe(200);
    return (res.body.oauthSessions as Array<Record<string, unknown>>).filter((session) => session.clientHost === 'claude.ai');
  };

  const serverMetadata = async () => (await request(app).get('/.well-known/oauth-authorization-server')).body as Record<string, unknown>;

  it('an unauthenticated MCP call points the client at the protected resource metadata', async () => {
    const res = await postMcp(undefined, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'a', version: '1' } },
    });
    expect(res.status).toBe(401);
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(res.headers['www-authenticate'])?.[1];
    expect(metadataUrl).toBe(`${origin}${PROTECTED_RESOURCE_METADATA_PATH}`);

    const metadata = await fetch(metadataUrl as string);
    expect(metadata.status).toBe(200);
    expect(((await metadata.json()) as { resource: string }).resource).toBe(`${origin}/api/mcp`);
  });

  it('the SDK discovers the server and asks for authorization with the client metadata URL; the first attempt waits for approval', async () => {
    await admin.savePolicy();
    claude = new MemoryProvider(claudeAi);
    firstAuthorization = await startAuthorization(claude);
    const { url } = firstAuthorization;

    expect(`${url.origin}${url.pathname}`).toBe(`${binding.issuer}/oauth/authorize`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: claudeAi.client_id,
      redirect_uri: claudeAi.redirect_uris[0],
      response_type: 'code',
      code_challenge_method: 'S256',
      code_challenge: expect.stringMatching(/.+/),
      state: claude.issuedState,
      resource: binding.resource,
      scope: BOTH_SCOPES,
    });

    const { res } = await requestContext(url);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'unauthorized_client', error_description: 'Client approval is pending' });
    expect(fetched).toEqual([claudeAi.client_id]);

    const listed = await admin.findClient(claudeAi.client_id);
    expect(listed).toMatchObject({ status: 'pending', requestedBy: { id: user._id.toString() } });
    const approval = await admin.post('/approve', {
      clientId: claudeAi.client_id,
      publishedRedirectUris: listed?.publishedRedirectUris,
      metadataName: listed?.currentMetadataName ?? listed?.displayName,
    });
    expect(approval.status).toBe(200);
    expect((await admin.findClient(claudeAi.client_id))?.status).toBe('active');
  });

  it('consent through the authorization context yields an audience-bound token for the chosen scope', async () => {
    const { transport, url } = firstAuthorization;
    const { context, redirect } = await consentAs(url, BOTH_SCOPES);

    expect(context).toMatchObject({
      client: { external: true, name: claudeAi.client_name, metadataHost: 'claude.ai' },
      resource: binding.resource,
      account: { username: user.username },
      scopeChoice: { options: ['read', 'read_write'], preselect: 'read_write' },
    });
    const { issuer } = await serverMetadata();
    expect(redirect.href.startsWith(`${claudeAi.redirect_uris[0]}?`)).toBe(true);
    expect(redirect.searchParams.has('code')).toBe(true);
    expect(redirect.searchParams.get('state')).toBe(claude.issuedState);
    expect(redirect.searchParams.get('iss')).toBe(issuer);

    await transport.finishAuth(redirect.searchParams.get('code') as string);
    expect(claude.storedTokens?.scope).toBe(BOTH_SCOPES);
    expect(claude.refreshToken !== '').toBe(true);
    const claims = jwt.decode(claude.accessToken) as Record<string, unknown>;
    expect({ aud: claims.aud, iss: claims.iss, client_id: claims.client_id, hasEmail: 'email' in claims }).toEqual({
      aud: binding.resource,
      iss: issuer,
      client_id: claudeAi.client_id,
      hasEmail: false,
    });
  });

  it('the connected client initializes, lists tools, writes and reads as the user without refetching metadata', async () => {
    documentsReachable = false;
    const connection = newConnection(claude);
    claudeClient = connection.client;
    await claudeClient.connect(connection.transport);

    expect(connection.transport.protocolVersion).toBe('2025-11-25');
    expect(await toolNames(claudeClient)).toEqual(expect.arrayContaining(['crowi_get_page', 'crowi_create_page']));
    expect((await createPage(claudeClient, 'written')).isError).toBeFalsy();
    expect((await findPage('written'))?.creator?.toString()).toBe(user._id.toString());
    const read = await claudeClient.callTool({ name: 'crowi_get_page', arguments: { path: `${PATH_PREFIX}written` } });
    expect(read.structuredContent).toMatchObject({ body: '# written' });
    // One for each authorization context so far; consent, code exchange and MCP use fetch nothing.
    expect(fetched).toEqual([claudeAi.client_id, claudeAi.client_id]);
  });

  it('an invalid access token makes the SDK refresh and continue', async () => {
    const fetchedBefore = fetched.length;
    const previous = { access: claude.accessToken, refresh: claude.refreshToken };
    // Access tokens carry second precision, so one reissued within the same second is byte-identical.
    const { iat } = jwt.decode(previous.access) as { iat: number };
    while (Math.floor(Date.now() / 1000) <= iat) await new Promise((resolve) => setTimeout(resolve, 20));
    claude.storedTokens = { ...(claude.storedTokens as OAuthTokens), access_token: 'not-a-token' };

    expect((await toolNames(claudeClient)).length).toBeGreaterThan(0);
    expect(claude.accessToken !== 'not-a-token' && claude.accessToken !== previous.access).toBe(true);
    expect(claude.refreshToken !== previous.refresh).toBe(true);
    expect(fetched.length).toBe(fetchedBefore);
  });

  it('a read-only cap blocks writes on the existing connection and narrows the refresh', async () => {
    await admin.savePolicy({ scopeCap: 'read' });
    expect((await postMcp()).headers['www-authenticate']).toContain(`scope="${READ_SCOPES}"`);
    const resourceMetadata = await request(app).get(PROTECTED_RESOURCE_METADATA_PATH);
    expect(resourceMetadata.body.scopes_supported).toEqual(READ_SCOPES.split(' '));

    const read = await claudeClient.callTool({ name: 'crowi_get_page', arguments: { path: `${PATH_PREFIX}written` } });
    expect(read.isError).toBeFalsy();
    const denied = await createPage(claudeClient, 'capped');
    expect(denied.isError).toBe(true);
    expect(denied._meta?.['mcp/www_authenticate']).toBeUndefined();
    expect(await findPage('capped')).toBeNull();

    expect(await refreshInto(claude)).toBe(READ_SCOPES);
    await admin.savePolicy();
    expect((await createPage(claudeClient, 'after-cap')).isError).toBe(true);
    expect(await findPage('after-cap')).toBeNull();
  });

  it('turning the integration off blocks the connection and hides client metadata support; turning it on resumes it', async () => {
    await admin.savePolicy({ enabled: false });
    await expectStopped(claude);
    expect(await serverMetadata()).not.toHaveProperty('client_id_metadata_document_supported');

    const fetchedBefore = fetched.length;
    const stranger = new MemoryProvider(claudeAi);
    const { client, transport } = newConnection(stranger);
    await expect(client.connect(transport)).rejects.toThrow();
    expect(stranger.authorizationUrls).toHaveLength(0);
    expect(fetched.length).toBe(fetchedBefore);
    expect((await postMcp(pat)).status).toBe(200);

    await admin.savePolicy();
    expect((await postMcp(claude.accessToken)).status).toBe(200);
    await refreshInto(claude);
  });

  it("revoking the connection from the user's sessions blocks it and a reconnect starts a new one", async () => {
    const sessions = await claudeSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ external: true, clientHost: 'claude.ai', resource: binding.resource });
    const revoked = await request(app).delete(`/api/me/oauth-sessions/${sessions[0].id}`).set(bearerAuthHeaders(webToken));
    expect(revoked.status).toBe(200);
    await expectStopped(claude);

    documentsReachable = true;
    claude = new MemoryProvider(claudeAi);
    const { transport, url } = await startAuthorization(claude);
    const { redirect } = await consentAs(url, BOTH_SCOPES, { thenUnreachable: true });
    const reconnected = await finishConnection(claude, transport, redirect);
    expect((await toolNames(reconnected.client)).length).toBeGreaterThan(0);
    // The narrowed connection above never widened; only this new consent carries the feed scopes again.
    expect(claude.storedTokens?.scope).toBe(BOTH_SCOPES);
    expect((await reconnected.client.callTool({ name: 'crowi_list_feeds', arguments: {} })).isError).toBeFalsy();

    const after = await claudeSessions();
    expect(after).toHaveLength(1);
    expect(after[0].id).not.toBe(sessions[0].id);
  });

  it('revoking the client blocks every connection and new authorization', async () => {
    expect((await admin.post('/revoke', { clientId: claudeAi.client_id })).status).toBe(200);
    await expectStopped(claude);

    const fetchedBefore = fetched.length;
    const { res } = await requestContext(claude.authorizationUrls[0]);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_client');
    expect(fetched.length).toBe(fetchedBefore);
  });

  it('a client added by URL connects read-only without approval and without fetching keys or logos', async () => {
    documentsReachable = true;
    const fetchedBefore = fetched.length;
    const added = await admin.post('', { clientId: chatgpt.client_id });
    expect(added.status).toBe(200);
    expect(added.body.outcome).toBe('added');
    expect(fetched.slice(fetchedBefore)).toEqual([chatgpt.client_id]);

    const provider = new MemoryProvider(chatgpt);
    const { transport, url } = await startAuthorization(provider);
    const { context, redirect } = await consentAs(url, READ_SCOPES, { thenUnreachable: true });
    expect(context.client.metadataHost).toBe('chatgpt.com');

    const { client } = await finishConnection(provider, transport, redirect);
    expect(provider.storedTokens?.scope).toBe(READ_SCOPES);
    expect(provider.refreshToken !== '').toBe(true);
    expect((await toolNames(client)).length).toBeGreaterThan(0);
    expect((await createPage(client, 'read-only')).isError).toBe(true);
    expect(await findPage('read-only')).toBeNull();
    expect(fetched.filter((clientId) => !(clientId in DOCUMENTS))).toEqual([]);
  });

  it('a client whose document declares only page scopes gets no feed scope', async () => {
    documentsReachable = true;
    DOCUMENTS[chatgpt.client_id] = { ...chatgpt, scope: 'pages:read pages:write' };
    try {
      const provider = new MemoryProvider(chatgpt);
      const { transport, url } = await startAuthorization(provider);
      const { redirect } = await consentAs(url, BOTH_SCOPES);
      const { client } = await finishConnection(provider, transport, redirect);
      expect(provider.storedTokens?.scope).toBe('pages:read pages:write');

      const listFeeds = () => client.callTool({ name: 'crowi_list_feeds', arguments: {} });
      const refused = await listFeeds();
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent).toMatchObject({ status: 403, error: { code: 'INSUFFICIENT_SCOPE' } });

      // The client now declares the feed scopes and the server has re-read the document, so only the grant of this
      // connection still keeps them out.
      DOCUMENTS[chatgpt.client_id] = chatgpt;
      clearClientMetadataCache();
      await requestContext((await startAuthorization(new MemoryProvider(chatgpt))).url);
      expect(await refreshInto(provider)).toBe('pages:read pages:write');
      expect((await listFeeds()).isError).toBe(true);
    } finally {
      DOCUMENTS[chatgpt.client_id] = chatgpt;
    }
  });
});
