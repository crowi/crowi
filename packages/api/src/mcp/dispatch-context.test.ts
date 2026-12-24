/**
 * Phase 1 of feature-mcp-oauth-audience-acceptance — the private dispatch
 * context that replaces forwarding the caller's `Authorization` header.
 */
import type { Scope } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import type { UserDocument } from 'src/models/user';
import { crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';

import { type CrowiHonoBindings, createHonoApp } from '../hono/app';
import { createJwtAdminRequired } from '../hono/middleware/admin';
import { createAttachmentAuth, createJwtAuth, type DispatchAuth } from '../hono/middleware/auth';
import { requireScope } from '../hono/middleware/require-scope';
import { createMcpAuth } from './auth';
import { createDispatchAuthMiddleware, makeDispatch } from './dispatch';

describe('dispatch private context', () => {
  let user: UserDocument;
  let admin: UserDocument;
  let app: OpenAPIHono<CrowiHonoBindings>;
  let handler: jest.Mock;

  const oauthAuth = (u: UserDocument, scopes: Scope[]): DispatchAuth => ({
    user: u,
    authScopes: new Set(scopes),
    authContext: { kind: 'oauth', clientId: 'client-1' },
    userAgent: null,
  });
  const patAuth = (u: UserDocument, scopes: Scope[]): DispatchAuth => ({
    user: u,
    authScopes: new Set(scopes),
    authContext: { kind: 'pat', tokenId: 'tok-1' },
    userAgent: null,
  });

  beforeAll(async () => {
    user = (await createTestUser({ name: 'Dispatch Ctx', username: 'dispatch-ctx', email: 'dispatch-ctx@example.com' })).user;
    admin = (await createTestUser({ name: 'Dispatch Ctx Admin', username: 'dispatch-ctx-admin', email: 'dispatch-ctx-admin@example.com', admin: true })).user;

    handler = jest.fn();
    app = createHonoApp();
    app.use('*', createDispatchAuthMiddleware());
    const report = (c: Parameters<Parameters<typeof app.get>[1]>[0]) => {
      const u = c.get('user');
      handler(c.req.header('authorization'));
      return c.json({ userId: u._id.toString(), scopes: [...c.get('authScopes')].sort(), kind: c.get('authContext').kind });
    };
    app.use('/single/*', createJwtAuth(crowi));
    app.get('/single/read', requireScope('pages:read'), report);
    app.get('/single/write', requireScope('pages:write'), report);
    // Same prefix installed twice (overlapping applies).
    app.use('/double/*', createJwtAuth(crowi));
    app.use('/double/*', createJwtAuth(crowi));
    app.get('/double/read', report);
    app.use('/admin/*', createJwtAdminRequired(crowi));
    app.get('/admin/read', report);
    app.use('/attach/*', createAttachmentAuth(crowi));
    app.get('/attach/read', report);
    app.use('/mcp/*', createMcpAuth(crowi));
    app.get('/mcp/read', report);
    app.post('/echo', (c) => c.json({ ok: true }));
  });

  beforeEach(() => handler.mockClear());

  /** A `honoApp` stand-in that records the Request it receives, then hands it to the real app. */
  const recordingApp = (onRequest?: (req: Request) => void): { fake: OpenAPIHono<CrowiHonoBindings>; seen: Request[] } => {
    const seen: Request[] = [];
    const fake = {
      request: async (req: Request) => {
        seen.push(req);
        onRequest?.(req);
        return app.request(req);
      },
    } as unknown as OpenAPIHono<CrowiHonoBindings>;
    return { fake, seen };
  };

  it('AC-7: sends no Authorization, strips forged authorization/content-type, keeps X-Request-Id and other headers', async () => {
    const { fake, seen } = recordingApp();
    const dispatch = makeDispatch(fake, patAuth(user, ['pages:read']), 'req-id-1');
    await dispatch('POST', '/echo', {
      json: { a: 1 },
      headers: {
        Authorization: 'Bearer evil',
        authorization: 'Bearer evil-2',
        'Content-Type': 'text/evil',
        'CONTENT-TYPE': 'text/evil-2',
        'X-Crowi-Page-Content-Type': 'artifact',
      },
    });
    expect(seen).toHaveLength(1);
    const headers = seen[0].headers;
    expect(headers.has('authorization')).toBe(false);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('x-request-id')).toBe('req-id-1');
    expect(headers.get('x-crowi-page-content-type')).toBe('artifact');
  });

  it('authenticates a dispatch from the private context, for both oauth and pat kinds, with no Authorization header', async () => {
    const viaOauth = await makeDispatch(app, oauthAuth(user, ['pages:read']), 'r1')('GET', '/single/read');
    expect(viaOauth).toEqual({ userId: user._id.toString(), scopes: ['pages:read'], kind: 'oauth' });
    const viaPat = await makeDispatch(app, patAuth(user, ['pages:read']), 'r2')('GET', '/single/read');
    expect(viaPat).toMatchObject({ kind: 'pat' });
    expect(handler).toHaveBeenCalledWith(undefined);
  });

  it('still enforces requireScope against the context scopes', async () => {
    await expect(makeDispatch(app, oauthAuth(user, ['pages:read']), 'r3')('GET', '/single/write')).rejects.toMatchObject({
      status: 403,
      body: { error: { code: 'INSUFFICIENT_SCOPE' } },
    });
  });

  it('AC-8: the context is consumed once — replaying the same Request, or rebuilding an identical one, is unauthenticated', async () => {
    const { fake, seen } = recordingApp();
    await makeDispatch(fake, oauthAuth(user, ['pages:read']), 'r4')('GET', '/single/read');
    expect(handler).toHaveBeenCalledTimes(1);

    const replay = await app.request(seen[0]);
    expect(replay.status).toBe(401);

    const rebuilt = await app.request(new Request(seen[0].url, { headers: { 'x-request-id': 'r4' } }));
    expect(rebuilt.status).toBe(401);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('AC-8: an entry never outlives a dispatch that throws before the app consumes it', async () => {
    const { fake, seen } = recordingApp(() => {
      throw new Error('boom before consumption');
    });
    await expect(makeDispatch(fake, oauthAuth(user, ['pages:read']), 'r5')('GET', '/single/read')).rejects.toThrow('boom before consumption');
    const res = await app.request(seen[0]);
    expect(res.status).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });

  it('AC-9: authentication that runs twice on one dispatch (overlapping applies) yields the same context', async () => {
    const body = await makeDispatch(app, oauthAuth(user, ['pages:read']), 'r6')('GET', '/double/read');
    expect(body).toEqual({ userId: user._id.toString(), scopes: ['pages:read'], kind: 'oauth' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('AC-9: createJwtAdminRequired rejects a dispatch context even for an admin user, without reaching the handler', async () => {
    for (const auth of [oauthAuth(admin, ['pages:read']), patAuth(admin, ['pages:read'])]) {
      await expect(makeDispatch(app, auth, 'r7')('GET', '/admin/read')).rejects.toMatchObject({ status: 403, body: { error: { code: 'ADMIN_REQUIRED' } } });
    }
    expect(handler).not.toHaveBeenCalled();
  });

  it('AC-10: forged headers, query and body on a public request never create a context', async () => {
    const res = await app.request('/single/read?dispatchAuth=1&user=x', {
      method: 'GET',
      headers: { 'x-dispatch-auth': '1', 'x-crowi-dispatch-auth': '{"user":{}}' },
    });
    expect(res.status).toBe(401);
    const post = await app.request('/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dispatchAuth: { user: 'x' } }),
    });
    expect(post.status).toBe(200);
    expect(handler).not.toHaveBeenCalled();
  });

  it('AC-10: createAttachmentAuth and createMcpAuth ignore a dispatch context', async () => {
    await expect(makeDispatch(app, oauthAuth(user, ['pages:read']), 'r8')('GET', '/attach/read')).rejects.toMatchObject({ status: 401 });
    await expect(makeDispatch(app, oauthAuth(user, ['pages:read']), 'r9')('GET', '/mcp/read')).rejects.toMatchObject({ status: 401 });
    expect(handler).not.toHaveBeenCalled();
  });
});
