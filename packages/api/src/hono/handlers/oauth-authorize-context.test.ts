import crypto from 'node:crypto';

import { EXTERNAL_SCOPE_CHOICES } from '@crowi/api-contract';
import Debug from 'debug';
import { Types } from 'mongoose';
import type { UserDocument } from 'src/models/user';
import { type ExternalOAuthPolicy, saveExternalOAuthPolicy } from 'src/service/external-oauth-policy';
import claudeAi from 'src/service/oauth-cimd/__fixtures__/claude-ai-client-metadata.json';
import * as cimdFetch from 'src/service/oauth-cimd/fetch';
import { clearClientMetadataCache } from 'src/service/oauth-cimd/metadata-cache';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { BINDING_COOKIE, bindingCookieOf, createAuthorizeContext, postAsBrowser } from 'src/test/oauth-authorize-helpers';
import { app, crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import { runOAuthClientSeed } from 'src/util/oauth-client-seed';
import request, { type Response } from 'supertest';

const ISSUER = 'https://wiki.example.com';
const MCP = `${ISSUER}/api/mcp`;
const EMAILS = ['oauth-context@example.com', 'oauth-context-other@example.com'];
const PAGE_PREFIX = '/oauth-authorize-context-test/';
const CLI_REDIRECT = 'http://127.0.0.1:51234/callback';
const CLAUDE = claudeAi.client_id;
const CLAUDE_REDIRECT = claudeAi.redirect_uris[0];
const BOTH = ['pages:read', 'pages:write', 'attachments:write'];
const READ_CHOICE = [...EXTERNAL_SCOPE_CHOICES.read];
const READ_WRITE_CHOICE = [...EXTERNAL_SCOPE_CHOICES.read_write];
const OPEN: ExternalOAuthPolicy = { enabled: true, allowedHosts: ['claude.ai'], scopeCap: 'read_write' };
const STALE = { error: 'invalid_request', error_description: 'The authorization request is no longer valid' };
const UNKNOWN = { error: 'invalid_client', error_description: 'Unknown client' };
const CONTEXT = '/api/oauth/authorize/context';
const APPROVE = '/api/oauth/authorize';
const DENY = '/api/oauth/authorize/deny';

const pkce = () => {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
};
const randomCookie = () => `${BINDING_COOKIE}=${crypto.randomBytes(32).toString('base64url')}`;

describe('OAuth authorization context (/api/oauth/authorize)', () => {
  const Context = () => crowi.model('OAuthAuthorizationContext');
  const Code = () => crowi.model('OAuthAuthorizationCode');
  const Client = () => crowi.model('OAuthClient');
  const admin = new Types.ObjectId();
  const jwtUtil = createJwtUtil(crowi);

  let env: { CLIENT_URL?: string };
  let originalClientUrl: string | undefined;
  let config: ConfigRow[];
  let user: UserDocument;
  let webToken: string;
  let otherToken: string;
  let fetch: jest.SpyInstance;

  const savePolicy = (patch: Partial<ExternalOAuthPolicy> = {}) => saveExternalOAuthPolicy(crowi, { ...OPEN, ...patch });
  const serve = (document: Record<string, unknown> = claudeAi) => {
    clearClientMetadataCache();
    fetch.mockResolvedValue({ kind: 'ok', document, headers: {} });
  };

  beforeAll(async () => {
    env = crowi.getEnv() as { CLIENT_URL?: string };
    originalClientUrl = env.CLIENT_URL;
    env.CLIENT_URL = ISSUER;
    config = await snapshotCrowiConfig(crowi);
    await runOAuthClientSeed(crowi);
    const created = await createTestUser({ name: 'OAuth Context', username: 'oauth-context', email: EMAILS[0] });
    user = created.user;
    webToken = created.accessToken;
    otherToken = (await createTestUser({ name: 'OAuth Context Other', username: 'oauth-context-other', email: EMAILS[1] })).accessToken;
  });

  beforeEach(async () => {
    fetch = jest.spyOn(cimdFetch, 'fetchClientMetadataDocument');
    serve();
    await Promise.all([Context().deleteMany({}), Code().deleteMany({ userId: user._id }), Client().deleteMany({ source: 'cimd' })]);
    await savePolicy();
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    env.CLIENT_URL = originalClientUrl;
    const pages = { path: { $regex: `^${PAGE_PREFIX}` } };
    await Promise.all([
      Context().deleteMany({}),
      Code().deleteMany({ userId: user._id }),
      Client().deleteMany({ source: 'cimd' }),
      crowi.model('OAuthRefreshToken').deleteMany({ userId: user._id }),
      crowi.model('PersonalAccessToken').deleteMany({ userId: user._id }),
      crowi.model('Page').deleteMany(pages),
      crowi.model('Revision').deleteMany(pages),
    ]);
    await restoreCrowiConfig(crowi, config);
    await crowi.model('User').deleteMany({ email: { $in: EMAILS } });
  });

  const cliRequest = (extra: Record<string, unknown> = {}) => ({
    client_id: 'crowi-cli',
    redirect_uri: CLI_REDIRECT,
    scope: 'pages:read pages:write',
    code_challenge: pkce().challenge,
    code_challenge_method: 'S256',
    state: 'xyz',
    ...extra,
  });
  const claudeRequest = (extra: Record<string, unknown> = {}) => ({
    client_id: CLAUDE,
    redirect_uri: CLAUDE_REDIRECT,
    code_challenge: pkce().challenge,
    code_challenge_method: 'S256',
    ...extra,
  });

  const open = async (params: Record<string, unknown>, cookie?: string) => {
    const created = await createAuthorizeContext(app, webToken, params, { cookie });
    expect([created.res.status, created.res.body.error]).toEqual([200, undefined]);
    return { ...created, handle: created.res.body.context as string };
  };
  const approve = (context: string, cookie?: string, scope?: string, token = webToken) =>
    postAsBrowser(app, token, APPROVE, { context, ...(scope === undefined ? {} : { scope }) }, cookie);
  const deny = (context: string, cookie?: string, token = webToken) => postAsBrowser(app, token, DENY, { context }, cookie);

  const codeOf = (res: Response) => new URL(res.body.redirectUri).searchParams.get('code') as string;
  const codeRow = (res: Response) => Code().findOne({ codeHash: Code().hashCode(codeOf(res)) });
  const exchange = (res: Response, verifier: string, clientId = 'crowi-cli', redirectUri = CLI_REDIRECT) =>
    request(app)
      .post('/api/oauth/token')
      .send({ grant_type: 'authorization_code', code: codeOf(res), code_verifier: verifier, redirect_uri: redirectUri, client_id: clientId });

  /** First sight records the client; the host allow-list is the only admission. */
  const connectClaude = async () => {
    expect((await createAuthorizeContext(app, webToken, claudeRequest())).res.status).toBe(200);
  };

  it('a raw authorize request no longer mints a code and client-info is gone', async () => {
    const res = await postAsBrowser(app, webToken, APPROVE, cliRequest());
    expect(res.status).toBe(400);
    expect(await Code().countDocuments({ userId: user._id })).toBe(0);
    expect((await request(app).get('/api/oauth/client-info').query({ client_id: 'crowi-cli' })).status).toBe(404);
  });

  it('a seeded client authorizes through a server-built context bound by cookie', async () => {
    const { verifier, challenge } = pkce();
    const { res, cookie, handle } = await open(cliRequest({ code_challenge: challenge }));

    expect(res.body).toEqual({
      context: handle,
      expiresAt: expect.any(String),
      client: { clientId: 'crowi-cli', name: 'Crowi CLI', metadataHost: null, external: false, trusted: false },
      redirectTarget: 'http://127.0.0.1:51234',
      resource: null,
      account: { name: 'OAuth Context', username: 'oauth-context' },
      scopes: ['pages:read', 'pages:write'],
      scopeChoice: null,
    });
    const setCookie = ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((header) => header.startsWith(BINDING_COOKIE)) as string;
    expect(setCookie).toMatch(new RegExp(`^${BINDING_COOKIE}=[A-Za-z0-9_-]{43};`));
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('Path=/api/oauth/authorize');
    expect(setCookie).not.toMatch(/Max-Age|Expires|Secure/);

    const rows = await Context().find({}).lean();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(handle);
    expect(JSON.stringify(rows)).not.toContain((cookie as string).split('=')[1]);

    const approved = await approve(handle, cookie);
    expect(approved.status).toBe(200);
    const redirect = new URL(approved.body.redirectUri);
    expect(`${redirect.origin}${redirect.pathname}`).toBe(CLI_REDIRECT);
    expect(redirect.searchParams.get('state')).toBe('xyz');
    expect(redirect.searchParams.get('iss')).toBe(ISSUER);

    const tokens = await exchange(approved, verifier);
    expect(tokens.status).toBe(200);
    expect([tokens.body.token_type, tokens.body.scope]).toEqual(['Bearer', 'pages:read pages:write']);
    expect(tokens.body.refresh_token).toEqual(expect.any(String));
  });

  it('a context is single-use, expires and refuses another user, browser or session generation', async () => {
    const refused = async (label: string, handle: string, cookie: string | undefined, token = webToken) => {
      for (const res of [await approve(handle, cookie, undefined, token), await deny(handle, cookie, token)]) {
        expect([label, res.status, res.body]).toEqual([label, 400, STALE]);
      }
    };

    const used = await open(cliRequest());
    expect((await approve(used.handle, used.cookie)).status).toBe(200);
    await Code().deleteMany({ userId: user._id });
    await refused('used', used.handle, used.cookie);

    const expired = await open(cliRequest());
    await Context().updateOne({ handleHash: Context().hashValue(expired.handle) }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    await refused('expired', expired.handle, expired.cookie);

    const live = await open(cliRequest());
    await refused('another user', live.handle, live.cookie, otherToken);
    await refused('no cookie', live.handle, undefined);
    await refused('another browser', live.handle, randomCookie());
    await refused('unknown handle', 'no-such-handle', live.cookie);

    const User = crowi.model('User');
    await User.updateOne({ _id: user._id }, { $inc: { authVersion: 1 } });
    try {
      const renewed = jwtUtil.generateTokens((await User.findById(user._id)) as UserDocument).accessToken;
      await refused('later session generation', live.handle, live.cookie, renewed);
    } finally {
      await User.updateOne({ _id: user._id }, { $unset: { authVersion: 1 } });
    }
    expect(await Code().countDocuments({ userId: user._id })).toBe(0);

    // None of the refusals spent it; of two simultaneous approvals only one succeeds.
    const both = await Promise.all([approve(live.handle, live.cookie), approve(live.handle, live.cookie)]);
    expect(both.map((res) => res.status).sort()).toEqual([200, 400]);
    expect(both.find((res) => res.status === 400)?.body).toEqual(STALE);
    expect(await Code().countDocuments({ userId: user._id })).toBe(1);
  });

  it('context routes accept only a web session and the cookie never authenticates', async () => {
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const { token: pat, tokenHash } = PersonalAccessToken.generateToken();
    await PersonalAccessToken.create({ tokenHash, userId: user._id, name: 'oauth-context-pat', scopes: ['pages:read'] });
    const oauthToken = jwtUtil.signOauthAccessToken({ apiCredentialVersion: 1, user, scopes: ['pages:read'], clientId: 'crowi-cli' });
    const calls: Array<[string, Record<string, unknown>]> = [
      [CONTEXT, claudeRequest()],
      [APPROVE, { context: 'any' }],
      [DENY, { context: 'any' }],
    ];

    for (const [path, body] of calls) {
      for (const token of [pat, oauthToken]) {
        const res = await postAsBrowser(app, token, path, body, randomCookie());
        expect([path, res.status, res.body.error.code]).toEqual([path, 403, 'FORBIDDEN']);
      }
      const anonymous = await request(app).post(path).set('Cookie', randomCookie()).send(body);
      expect([path, anonymous.status]).toEqual([path, 401]);
    }

    expect(fetch).not.toHaveBeenCalled();
    expect(await Client().countDocuments({ source: 'cimd' })).toBe(0);
    expect(await Context().countDocuments({})).toBe(0);
  });

  it('one browser keeps its binding cookie across parallel contexts', async () => {
    const first = await open(cliRequest());
    const second = await open(cliRequest(), first.cookie);
    expect(bindingCookieOf(second.res)).toBeUndefined();

    expect((await approve(first.handle, first.cookie)).status).toBe(200);
    expect((await approve(second.handle, first.cookie)).status).toBe(200);

    const malformed = await open(cliRequest(), `${BINDING_COOKIE}=short`);
    expect(bindingCookieOf(malformed.res)).toBeDefined();
  });

  it('a connected external client shows its identity and grants exactly the chosen scope', async () => {
    await connectClaude();

    const { verifier, challenge } = pkce();
    const readOnly = await open(claudeRequest({ code_challenge: challenge }));
    expect(readOnly.res.body).toMatchObject({
      client: { clientId: CLAUDE, name: 'Claude', metadataHost: 'claude.ai', external: true, trusted: false },
      redirectTarget: 'https://claude.ai',
      resource: MCP,
      scopes: READ_WRITE_CHOICE,
      scopeChoice: { options: ['read', 'read_write'], preselect: 'read_write' },
    });
    const chosen = await approve(readOnly.handle, readOnly.cookie, READ_CHOICE.join(' '));
    expect([...((await codeRow(chosen))?.scopes ?? [])]).toEqual(READ_CHOICE);
    expect((await exchange(chosen, verifier, CLAUDE, CLAUDE_REDIRECT)).body.scope).toBe('pages:read feeds:read');

    const omitted = await open(claudeRequest());
    expect([...((await codeRow(await approve(omitted.handle, omitted.cookie)))?.scopes ?? [])]).toEqual(READ_WRITE_CHOICE);

    const retried = await open(claudeRequest());
    for (const scope of ['pages:write', 'pages:read pages:write', 'unknown']) {
      const res = await approve(retried.handle, retried.cookie, scope);
      expect([scope, res.status, res.body.error]).toEqual([scope, 400, 'invalid_scope']);
    }
    expect((await approve(retried.handle, retried.cookie, READ_WRITE_CHOICE.join(' '))).status).toBe(200);

    const writeRequest = await open(claudeRequest({ scope: 'pages:write' }));
    expect(writeRequest.res.body.scopes).toEqual(['pages:read', 'pages:write', 'attachments:write', 'feeds:read']);
    expect((await approve(writeRequest.handle, writeRequest.cookie, READ_CHOICE.join(' '))).status).toBe(200);

    await savePolicy({ scopeCap: 'read' });
    const capped = await open(claudeRequest());
    expect(capped.res.body.scopeChoice).toEqual({ options: ['read'], preselect: 'read' });
    const widened = await approve(capped.handle, capped.cookie, READ_WRITE_CHOICE.join(' '));
    expect([widened.status, widened.body.error]).toEqual([400, 'invalid_scope']);
  });

  it('approval and denial recheck the external client and the cap', async () => {
    const changes: Array<[string, () => Promise<unknown>]> = [
      ['revoked', () => Client().revokeCimdClient(CLAUDE, admin)],
      ['switched off', () => savePolicy({ enabled: false })],
      ['host removed', () => savePolicy({ allowedHosts: [] })],
      [
        'redirect removed',
        async () => {
          // The service drops the redirect the context was created for; the next fetch records that.
          serve({ ...claudeAi, redirect_uris: ['https://claude.ai/elsewhere'] });
          await createAuthorizeContext(app, webToken, claudeRequest());
          serve();
        },
      ],
    ];
    for (const [label, change] of changes) {
      await Client().deleteMany({ source: 'cimd' });
      await savePolicy();
      await connectClaude();
      const approval = await open(claudeRequest());
      const denial = await open(claudeRequest());
      await change();

      for (const [res, handle] of [
        [await approve(approval.handle, approval.cookie), approval.handle],
        [await deny(denial.handle, denial.cookie), denial.handle],
      ] as const) {
        expect([label, res.status, res.body]).toEqual([label, 400, UNKNOWN]);
        expect((await Context().findOne({ handleHash: Context().hashValue(handle) }))?.consumedAt).toBeInstanceOf(Date);
      }
    }
    expect(await Code().countDocuments({ userId: user._id })).toBe(0);

    await Client().deleteMany({ source: 'cimd' });
    await savePolicy();
    await connectClaude();
    const lowered = await open(claudeRequest());
    await savePolicy({ scopeCap: 'read' });
    const res = await approve(lowered.handle, lowered.cookie, READ_WRITE_CHOICE.join(' '));
    expect([...((await codeRow(res))?.scopes ?? [])]).toEqual(READ_CHOICE);
  });

  it('context creation admits a first-seen or pending client and answers unusable and unavailable ones', async () => {
    const answer = async (label: string, status: number, body: unknown, extra: Record<string, unknown> = {}) => {
      const { res } = await createAuthorizeContext(app, webToken, claudeRequest(extra));
      expect([label, res.status, res.body]).toEqual([label, status, body]);
      expect(bindingCookieOf(res)).toBeUndefined();
    };

    const first = await createAuthorizeContext(app, webToken, claudeRequest());
    expect([first.res.status, first.res.body.error]).toEqual([200, undefined]);
    expect((await Client().findByClientId(CLAUDE))?.status).toBe('active');
    // A row an earlier build left pending is activated by the next request.
    await Client().updateOne({ clientId: CLAUDE }, { $set: { status: 'pending' } });
    const pending = await createAuthorizeContext(app, webToken, claudeRequest());
    expect([pending.res.status, pending.res.body.error]).toEqual([200, undefined]);
    expect((await Client().findByClientId(CLAUDE))?.status).toBe('active');
    await Context().deleteMany({});

    await savePolicy({ enabled: false });
    await answer('disabled', 400, UNKNOWN);
    await savePolicy({ allowedHosts: ['example.com'] });
    await answer('host not listed', 400, UNKNOWN);
    await savePolicy();
    await Client().revokeCimdClient(CLAUDE, admin);
    await answer('revoked', 400, UNKNOWN);
    await answer('not a metadata URL', 400, UNKNOWN, { client_id: 'no-such-client' });

    await Client().deleteMany({ source: 'cimd' });
    serve({ ...claudeAi, client_name: '' });
    await answer('invalid document', 400, UNKNOWN);

    clearClientMetadataCache();
    fetch.mockResolvedValue({ kind: 'error', code: 'network' });
    await answer('unavailable', 503, { error: 'temporarily_unavailable', error_description: 'Client metadata is temporarily unavailable' });

    expect(await Context().countDocuments({})).toBe(0);
  });

  it('denial returns the server-built access_denied redirect and spends the context', async () => {
    const { cookie, handle } = await open(cliRequest());

    const denied = await deny(handle, cookie);

    expect(denied.status).toBe(200);
    const redirect = new URL(denied.body.redirectUri);
    expect(`${redirect.origin}${redirect.pathname}`).toBe(CLI_REDIRECT);
    expect(Object.fromEntries(redirect.searchParams)).toEqual({ error: 'access_denied', state: 'xyz', iss: ISSUER });
    expect((await approve(handle, cookie)).body).toEqual(STALE);
    expect(await Code().countDocuments({ userId: user._id })).toBe(0);
  });

  it('logs never carry the handle, cookie, challenge or state', async () => {
    const lines: string[] = [];
    const log = Debug.log;
    const namespaces = Debug.disable();
    Debug.log = (...args: unknown[]) => {
      lines.push(args.join(' '));
    };
    Debug.enable('crowi:*');
    const challenge = pkce().challenge;
    const state = `state-${crypto.randomUUID()}`;
    const secrets = [challenge, state];
    try {
      const approved = await open(cliRequest({ code_challenge: challenge, state }));
      expect((await approve(approved.handle, approved.cookie)).status).toBe(200);
      const denied = await open(cliRequest({ code_challenge: challenge, state }), approved.cookie);
      expect((await deny(denied.handle, approved.cookie)).status).toBe(200);

      // The failure paths are the ones that log; the error carries the secrets to prove only its class is written.
      const failing = await open(cliRequest({ code_challenge: challenge, state }), approved.cookie);
      secrets.push(approved.handle, denied.handle, failing.handle, (approved.cookie as string).split('=')[1]);
      jest.spyOn(Code(), 'create').mockRejectedValueOnce(new Error(secrets.join(' ')));
      expect((await approve(failing.handle, approved.cookie)).status).toBe(500);
    } finally {
      Debug.disable();
      Debug.enable(namespaces);
      Debug.log = log;
    }

    const output = lines.join('\n');
    expect(output).toContain('authorize failed');
    for (const secret of secrets) {
      expect(output).not.toContain(secret);
    }
  });

  it('a read-only consent turns write tools into plain isError results', async () => {
    await connectClaude();
    const { verifier, challenge } = pkce();
    const consent = await open(claudeRequest({ code_challenge: challenge }));
    const tokens = await exchange(await approve(consent.handle, consent.cookie, READ_CHOICE.join(' ')), verifier, CLAUDE, CLAUDE_REDIRECT);
    expect(tokens.status).toBe(200);

    const path = `${PAGE_PREFIX}existing`;
    expect((await postAsBrowser(app, webToken, '/api/pages', { path, body: '# body' })).status).toBeLessThan(300);
    const callTool = (name: string, args: object) =>
      request(app)
        .post('/api/mcp')
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json, text/event-stream')
        .set('Authorization', `Bearer ${tokens.body.access_token}`)
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    const resultOf = (res: Response) => {
      const text = String(res.headers['content-type'] ?? '').includes('text/event-stream')
        ? (res.text.split('\n').find((line) => line.startsWith('data:')) ?? '').slice('data:'.length).trim()
        : res.text;
      return JSON.parse(text).result as { isError?: boolean };
    };

    const write = await callTool('crowi_create_page', { path: `${PAGE_PREFIX}written`, body: '# body' });
    expect(resultOf(write).isError).toBe(true);
    expect(write.headers['www-authenticate']).toBeUndefined();
    expect(write.text).not.toMatch(/WWW-Authenticate|mcp\/www_authenticate|securitySchemes/i);
    expect(await crowi.model('Page').findOne({ path: `${PAGE_PREFIX}written` })).toBeNull();
    expect(resultOf(await callTool('crowi_get_page', { path })).isError).toBeFalsy();
  });
});
