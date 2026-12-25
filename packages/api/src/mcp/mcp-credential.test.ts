/**
 * feature-mcp-oauth-audience-acceptance — the credential boundary of `/api/mcp`.
 * Covers the PAT path through the private dispatch context (AC-14) and the
 * acceptance of MCP-audience-bound `oauth_access` tokens (AC-1..6, 11, 12).
 */
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import type { UserDocument } from 'src/models/user';
import { app, crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import { runOAuthClientSeed } from 'src/util/oauth-client-seed';
import * as oauthResource from 'src/util/oauth-resource';
import { resolveSignedTokenSecret } from 'src/util/signed-token-factory';
import request from 'supertest';

import * as dispatchModule from './dispatch';

const callMcp = (token: string, payload: object) =>
  request(app)
    .post('/api/mcp')
    .set('Content-Type', 'application/json')
    .set('Accept', 'application/json, text/event-stream')
    .set('Authorization', `Bearer ${token}`)
    .send(payload);

const parseRpc = (res: request.Response): { result?: Record<string, unknown>; error?: unknown } => {
  if (String(res.headers['content-type'] ?? '').includes('text/event-stream')) {
    const line = res.text.split('\n').find((l) => l.startsWith('data:'));
    if (!line) throw new Error(`No SSE data frame in response: ${res.text}`);
    return JSON.parse(line.slice('data:'.length).trim());
  }
  return res.body;
};

describe('MCP credential boundary', () => {
  const PATH_PREFIX = '/mcp-credential-test/';
  let user: UserDocument;

  beforeAll(async () => {
    user = (await createTestUser({ name: 'MCP Cred', username: 'mcp-cred', email: 'mcp-cred@example.com' })).user;
    await runOAuthClientSeed(crowi);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    const filter = { path: { $regex: `^${PATH_PREFIX}` } };
    await Promise.all([crowi.model('Page').deleteMany(filter), crowi.model('Revision').deleteMany(filter)]);
    await crowi.model('PersonalAccessToken').deleteMany({ userId: user._id });
    await crowi.model('User').deleteMany({ email: 'mcp-cred@example.com' });
  });

  const mintPat = async (scopes: string[]) => {
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const { token, tokenHash } = PersonalAccessToken.generateToken();
    const row = await PersonalAccessToken.create({ tokenHash, userId: user._id, name: `mcp-cred-${Math.random().toString(36).slice(2)}`, scopes });
    return { token, id: row._id };
  };

  it('AC-14: a PAT write tool succeeds, crowi_whoami reports pat + its scopes, and lastUsedAt is bumped by the MCP request', async () => {
    const { token, id } = await mintPat(['write']);
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    expect((await PersonalAccessToken.findById(id))?.lastUsedAt ?? null).toBeNull();

    const created = parseRpc(
      await callMcp(token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'crowi_create_page', arguments: { path: `${PATH_PREFIX}created`, body: '# created over MCP' } },
      }),
    ).result as { isError?: boolean };
    expect(created.isError).toBeFalsy();
    const Page = crowi.model('Page');
    expect(await Page.findOne({ path: `${PATH_PREFIX}created` })).not.toBeNull();

    const who = parseRpc(await callMcp(token, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'crowi_whoami', arguments: {} } })).result as {
      structuredContent?: unknown;
    };
    expect(who.structuredContent).toMatchObject({ credential: { kind: 'pat', scopes: ['write'] } });

    expect((await PersonalAccessToken.findById(id))?.lastUsedAt).toBeInstanceOf(Date);
  });

  it('refuses PAT and OAuth bearers issued before the API credential version was raised', async () => {
    const { token: pat } = await mintPat(['pages:read']);
    const oauth = createJwtUtil(crowi).signOauthAccessToken({
      apiCredentialVersion: 1,
      user,
      scopes: ['pages:read'],
      clientId: 'crowi-cli',
      binding: {
        issuer: oauthResource.buildIssuer(crowi) as string,
        audience: oauthResource.buildMcpResource(crowi) as string,
        familyId: 'fam-credential-version',
      },
    });
    const list = (token: string) => callMcp(token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    for (const token of [pat, oauth]) expect((await list(token)).status).toBe(200);

    await crowi.model('User').updateOne({ _id: user._id }, { $set: { apiCredentialVersion: 2 } });
    try {
      for (const token of [pat, oauth]) expect((await list(token)).status).toBe(401);
    } finally {
      await crowi.model('User').updateOne({ _id: user._id }, { $set: { apiCredentialVersion: 1 } });
    }
  });

  it('a narrower PAT still gets the dispatched route 403 as an isError tool result', async () => {
    const { token } = await mintPat(['pages:read']);
    const res = parseRpc(
      await callMcp(token, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'crowi_create_page', arguments: { path: `${PATH_PREFIX}denied`, body: '# nope' } },
      }),
    ).result as { isError?: boolean };
    expect(res.isError).toBe(true);
    expect(await crowi.model('Page').findOne({ path: `${PATH_PREFIX}denied` })).toBeNull();
  });

  describe('audience-bound oauth_access', () => {
    const jwtUtil = createJwtUtil(crowi);
    const issuer = () => oauthResource.buildIssuer(crowi) as string;
    const audience = () => oauthResource.buildMcpResource(crowi) as string;
    const newFamily = () => `fam-${new Types.ObjectId().toHexString()}`;
    const bound = (scopes: string[], over: { u?: UserDocument; familyId?: string; clientId?: string } = {}) =>
      jwtUtil.signOauthAccessToken({
        apiCredentialVersion: 1,
        user: over.u ?? user,
        scopes,
        clientId: over.clientId ?? 'crowi-cli',
        binding: { issuer: issuer(), audience: audience(), familyId: over.familyId ?? newFamily() },
      });
    const raw = (claims: Record<string, unknown>, opts: jwt.SignOptions = {}) =>
      jwt.sign(
        { userId: user._id.toString(), type: 'oauth_access', scope: 'pages:read', client_id: 'crowi-cli', family_id: newFamily(), ...claims },
        resolveSignedTokenSecret(),
        {
          issuer: issuer(),
          audience: audience(),
          expiresIn: 60,
          ...opts,
        },
      );
    const listTools = (token: string) => callMcp(token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const call = (token: string, name: string, args: object) =>
      callMcp(token, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } });
    const spyDispatch = () => jest.spyOn(dispatchModule, 'makeDispatch');

    const metadataUrl = () => `${new URL(audience()).origin}/.well-known/oauth-protected-resource`;
    const challenge = () => `Bearer resource_metadata="${metadataUrl()}", scope="pages:read pages:write attachments:write feeds:read feeds:write"`;
    const invalidTokenChallenge = () => `${challenge()}, error="invalid_token", error_description="The access token is invalid"`;
    const sendMcp = (headers: Record<string, string> = {}) =>
      request(app)
        .post('/api/mcp')
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json, text/event-stream')
        .set(headers)
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

    it('a request without credentials gets a Bearer challenge naming the resource metadata', async () => {
      const res = await sendMcp();
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toBe(challenge());
      expect(res.headers['www-authenticate']).not.toContain('error');
      expect(res.body).toEqual({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'MCP requires a valid Personal Access Token or OAuth access token.' },
        id: null,
      });
    });

    it('every rejected credential gets the same invalid_token challenge', async () => {
      const revokedFamily = newFamily();
      await crowi.model('OAuthTokenFamilyRevocation').markRevoked(revokedFamily, user._id, new Date());
      const PersonalAccessToken = crowi.model('PersonalAccessToken');
      const { token: revokedPat, tokenHash } = PersonalAccessToken.generateToken();
      await PersonalAccessToken.create({ tokenHash, userId: user._id, name: 'mcp-cred-revoked', scopes: ['write'], revokedAt: new Date() });
      const headers = [
        'Bearer',
        'Basic dXNlcjpwYXNz',
        `Bearer ${raw({}, { expiresIn: -10 })}`,
        `Bearer ${raw({}, { audience: 'https://evil.example.com/api/mcp' })}`,
        `Bearer ${raw({ family_id: revokedFamily })}`,
        `Bearer ${jwtUtil.generateTokens(user).accessToken}`,
        `Bearer ${revokedPat}`,
      ];
      for (const authorization of headers) {
        const res = await sendMcp({ Authorization: authorization });
        expect([authorization, res.status]).toEqual([authorization, 401]);
        expect(res.headers['www-authenticate']).toBe(invalidTokenChallenge());
      }
    });

    it('accepted credentials and a suspended user get no challenge', async () => {
      const { token: pat } = await mintPat(['pages:read']);
      for (const credential of [pat, bound(['pages:read'])]) {
        const res = await listTools(credential);
        expect(res.status).toBe(200);
        expect(res.headers['www-authenticate']).toBeUndefined();
      }
      const suspended = await createTestUser({ name: 'MCP Susp Chal', username: 'mcp-susp-chal', email: 'mcp-susp-chal@example.com' });
      suspended.user.status = crowi.model('User').STATUS_SUSPENDED;
      await suspended.user.save();
      const PersonalAccessToken = crowi.model('PersonalAccessToken');
      try {
        const { token, tokenHash } = PersonalAccessToken.generateToken();
        await PersonalAccessToken.create({ tokenHash, userId: suspended.user._id, name: 'mcp-cred-susp-chal', scopes: ['write'] });
        const res = await listTools(token);
        expect(res.status).toBe(403);
        expect(res.headers['www-authenticate']).toBeUndefined();
      } finally {
        await PersonalAccessToken.deleteMany({ userId: suspended.user._id });
        await crowi.model('User').deleteMany({ email: 'mcp-susp-chal@example.com' });
      }
    });

    it('AC-1/AC-12: accepts a bound token for tools/list, reads and writes as the owner, and REST still refuses it', async () => {
      const token = bound(['pages:read', 'pages:write']);
      const tools = await listTools(token);
      expect(tools.status).toBe(200);
      expect(parseRpc(tools).result).toBeDefined();

      const created = parseRpc(await call(token, 'crowi_create_page', { path: `${PATH_PREFIX}oauth-created`, body: '# via oauth' })).result as {
        isError?: boolean;
      };
      expect(created.isError).toBeFalsy();
      const read = parseRpc(await call(token, 'crowi_get_page', { path: `${PATH_PREFIX}oauth-created` })).result as { isError?: boolean };
      expect(read.isError).toBeFalsy();

      const rest = await request(app)
        .get('/api/pages')
        .query({ path: `${PATH_PREFIX}oauth-created` })
        .set('Authorization', `Bearer ${token}`);
      expect(rest.status).toBe(401);
    });

    it('AC-2: each broken rule is a JSON-RPC 401 and never builds a dispatch', async () => {
      const revokedFamily = newFamily();
      await crowi.model('OAuthTokenFamilyRevocation').markRevoked(revokedFamily, user._id, new Date());
      const expired = raw({}, { expiresIn: -10 });
      const tokens: Record<string, string> = {
        'bad signature': jwt.sign(
          { userId: user._id.toString(), type: 'oauth_access', scope: 'pages:read', client_id: 'crowi-cli', family_id: 'f' },
          'x'.repeat(40),
          { issuer: issuer(), audience: audience() },
        ),
        expired,
        'rest issuer without audience': jwtUtil.signOauthAccessToken({ apiCredentialVersion: 1, user, scopes: ['pages:read'], clientId: 'crowi-cli' }),
        'wrong issuer': raw({}, { issuer: 'https://evil.example.com' }),
        'wrong audience': raw({}, { audience: 'https://evil.example.com/api/mcp' }),
        'audience array containing the resource': raw({}, { audience: [audience(), 'https://other.example.com'] }),
        'type refresh': raw({ type: 'refresh' }),
        'missing family_id': raw({ family_id: undefined }),
        'unknown client': raw({ client_id: 'no-such-client' }),
        'revoked family': raw({ family_id: revokedFamily }),
        'web session': jwtUtil.generateTokens(user).accessToken,
      };
      const spy = spyDispatch();
      for (const [name, token] of Object.entries(tokens)) {
        const res = await listTools(token);
        expect([name, res.status]).toEqual([name, 401]);
        expect(res.body.error.code).toBe(-32001);
        expect(res.headers['www-authenticate']).toBe(invalidTokenChallenge());
      }
      const cookieOnly = await request(app)
        .post('/api/mcp')
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json, text/event-stream')
        .set('Cookie', `crowi.accessToken=${jwtUtil.generateTokens(user).accessToken}`)
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      expect(cookieOnly.status).toBe(401);
      expect(cookieOnly.headers['www-authenticate']).toBe(challenge());
      expect(spy).not.toHaveBeenCalled();
    });

    it('AC-3: missing user is 401, inactive user is a raw 403, a revoked family wins over the status', async () => {
      const ghost = await createTestUser({ name: 'MCP Ghost', username: 'mcp-ghost', email: 'mcp-ghost@example.com' });
      const ghostToken = bound(['pages:read'], { u: ghost.user });
      const suspended = await createTestUser({ name: 'MCP Susp', username: 'mcp-susp', email: 'mcp-susp@example.com' });
      const User = crowi.model('User');
      suspended.user.status = User.STATUS_SUSPENDED;
      await suspended.user.save();
      const revokedFamily = newFamily();
      await crowi.model('OAuthTokenFamilyRevocation').markRevoked(revokedFamily, suspended.user._id, new Date());
      try {
        const suspendedRes = await listTools(bound(['pages:read'], { u: suspended.user }));
        expect(suspendedRes.status).toBe(403);
        expect(suspendedRes.body.jsonrpc).toBeUndefined();
        expect(suspendedRes.body.error.code).toBe('USER_SUSPENDED');

        const revokedRes = await listTools(bound(['pages:read'], { u: suspended.user, familyId: revokedFamily }));
        expect(revokedRes.status).toBe(401);

        await User.deleteMany({ email: 'mcp-ghost@example.com' });
        expect((await listTools(ghostToken)).status).toBe(401);
      } finally {
        await User.deleteMany({ email: { $in: ['mcp-ghost@example.com', 'mcp-susp@example.com'] } });
        await crowi.model('OAuthTokenFamilyRevocation').deleteMany({ userId: suspended.user._id });
      }
    });

    it('AC-4: an infra failure reading the client or the family revocation is a 500 with no dispatch and no write', async () => {
      const spy = spyDispatch();
      const OAuthClient = crowi.model('OAuthClient');
      const Revocation = crowi.model('OAuthTokenFamilyRevocation');
      const payload = { path: `${PATH_PREFIX}infra`, body: '# nope' };

      jest.spyOn(OAuthClient, 'findByClientId').mockRejectedValueOnce(new Error('db down'));
      expect((await call(bound(['write']), 'crowi_create_page', payload)).status).toBe(500);

      jest.spyOn(Revocation, 'isRevoked').mockRejectedValueOnce(new Error('db down'));
      expect((await call(bound(['write']), 'crowi_create_page', payload)).status).toBe(500);

      expect(spy).not.toHaveBeenCalled();
      expect(await crowi.model('Page').findOne({ path: `${PATH_PREFIX}infra` })).toBeNull();
    });

    it('AC-5: when the MCP resource cannot be built, oauth is 401 and a PAT still works', async () => {
      const token = bound(['pages:read']);
      const { token: pat } = await mintPat(['pages:read']);
      jest.spyOn(oauthResource, 'buildMcpResource').mockReturnValue(null);
      const rejected = await listTools(token);
      expect(rejected.status).toBe(401);
      expect(rejected.headers['www-authenticate']).toContain('error="invalid_token"');
      expect((await listTools(pat)).status).toBe(200);
    });

    it('AC-6: PAT conventions are unchanged (expired and revoked PAT 401, suspended PAT 403)', async () => {
      const PersonalAccessToken = crowi.model('PersonalAccessToken');
      const mk = async (extra: object) => {
        const { token, tokenHash } = PersonalAccessToken.generateToken();
        await PersonalAccessToken.create({ tokenHash, userId: user._id, name: `mcp-cred-${Math.random().toString(36).slice(2)}`, scopes: ['write'], ...extra });
        return token;
      };
      for (const extra of [{ expiresAt: new Date(Date.now() - 1000) }, { revokedAt: new Date() }]) {
        const res = await listTools(await mk(extra));
        expect(res.status).toBe(401);
        expect(res.headers['www-authenticate']).toBe(invalidTokenChallenge());
      }
      const suspended = await createTestUser({ name: 'MCP Susp PAT', username: 'mcp-susp-pat', email: 'mcp-susp-pat@example.com' });
      suspended.user.status = crowi.model('User').STATUS_SUSPENDED;
      await suspended.user.save();
      try {
        const { token, tokenHash } = PersonalAccessToken.generateToken();
        await PersonalAccessToken.create({ tokenHash, userId: suspended.user._id, name: 'mcp-cred-susp', scopes: ['write'] });
        expect((await listTools(token)).status).toBe(403);
      } finally {
        await PersonalAccessToken.deleteMany({ userId: suspended.user._id });
        await crowi.model('User').deleteMany({ email: 'mcp-susp-pat@example.com' });
      }
    });

    it('AC-11: scope and RBAC authorise OAuth tool calls like a PAT, and whoami reports oauth', async () => {
      const readOnly = bound(['pages:read']);
      const denied = parseRpc(await call(readOnly, 'crowi_create_page', { path: `${PATH_PREFIX}ro`, body: '# no' }));
      expect((denied.result as { isError?: boolean }).isError).toBe(true);
      expect(JSON.stringify(denied)).toContain('INSUFFICIENT_SCOPE');
      expect(JSON.stringify(denied)).not.toMatch(/WWW-Authenticate|mcp\/www_authenticate/i);
      expect(await crowi.model('Page').findOne({ path: `${PATH_PREFIX}ro` })).toBeNull();

      const other = await createTestUser({ name: 'MCP Other', username: 'mcp-other', email: 'mcp-other@example.com' });
      try {
        const { token: ownerPat } = await mintPat(['write']);
        const secretPath = `${PATH_PREFIX}private`;
        const made = parseRpc(await call(ownerPat, 'crowi_create_page', { path: secretPath, body: '# secret', grant: 4 })).result as { isError?: boolean };
        expect(made.isError).toBeFalsy();
        const otherToken = bound(['pages:read'], { u: other.user });
        const viaOauth = parseRpc(await call(otherToken, 'crowi_get_page', { path: secretPath })).result as { isError?: boolean };
        const PersonalAccessToken = crowi.model('PersonalAccessToken');
        const { token: otherPat, tokenHash } = PersonalAccessToken.generateToken();
        await PersonalAccessToken.create({ tokenHash, userId: other.user._id, name: 'mcp-cred-other', scopes: ['pages:read'] });
        const viaPat = parseRpc(await call(otherPat, 'crowi_get_page', { path: secretPath })).result as { isError?: boolean };
        expect(viaOauth).toEqual(viaPat);
        expect(viaOauth.isError).toBe(true);
        await PersonalAccessToken.deleteMany({ userId: other.user._id });
      } finally {
        await crowi.model('User').deleteMany({ email: 'mcp-other@example.com' });
      }

      const who = parseRpc(await call(readOnly, 'crowi_whoami', {})).result as { structuredContent?: unknown };
      expect(who.structuredContent).toMatchObject({ credential: { kind: 'oauth', scopes: ['pages:read'] } });
    });
  });
});
