import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import request from 'supertest';

import { REQUEST_BODY_LIMIT_BYTES, SIGN_IN_BODY_LIMIT_BYTES } from './body-limit';

/**
 * Sends headers and, optionally, chunks. With a declared length no body follows, and an `unfinished` body never ends, so an
 * answer to either proves the server did not wait for the rest.
 */
const send = (method: string, path: string, options: { contentLength?: number; chunks?: string[]; unfinished?: boolean; headers?: Record<string, string> }) =>
  new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: (app.address() as AddressInfo).port,
        method,
        path,
        agent: false,
        headers: {
          'content-type': 'application/json',
          ...(options.contentLength === undefined ? {} : { 'content-length': options.contentLength }),
          ...options.headers,
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          text += chunk;
        });
        res.on('end', () => {
          req.destroy();
          resolve({ status: res.statusCode ?? 0, body: res.headers['content-type']?.includes('json') ? JSON.parse(text) : text });
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error('no answer: the server is waiting for the body')));
    if (options.chunks) {
      for (const chunk of options.chunks) req.write(chunk);
      if (!options.unfinished) req.end();
    } else {
      req.flushHeaders();
    }
  });

const tooLarge = (maxSize: number) => ({
  status: 413,
  body: { error: { code: 'REQUEST_TOO_LARGE', message: `Request body exceeds the ${maxSize}-byte limit` } },
});

describe('request body limits', () => {
  it.each([
    '/api/auth/login',
    '/api/auth/refresh',
    '/api/oauth/token',
    '/api/oauth/device/authorize',
    '/api/installer/createAdmin',
    '/api/invite/accept',
  ])('refuses a declared oversized body on %s without reading it', async (path) => {
    expect(await send('POST', path, { contentLength: SIGN_IN_BODY_LIMIT_BYTES + 1 })).toEqual(tooLarge(SIGN_IN_BODY_LIMIT_BYTES));
  });

  it.each([
    ['POST', '/api/pages'],
    ['PUT', '/api/pages'],
    ['POST', '/api/pages/preview'],
    ['POST', '/api/mcp'],
    ['POST', '/api/me/picture'],
  ])('refuses a declared oversized body on %s %s without reading it', async (method, path) => {
    expect(await send(method, path, { contentLength: REQUEST_BODY_LIMIT_BYTES + 1 })).toEqual(tooLarge(REQUEST_BODY_LIMIT_BYTES));
  });

  it('counts a body sent without a length', async () => {
    const chunk = 'x'.repeat(SIGN_IN_BODY_LIMIT_BYTES / 2);
    expect(await send('POST', '/api/oauth/token', { chunks: [chunk, chunk, 'x'] })).toEqual(tooLarge(SIGN_IN_BODY_LIMIT_BYTES));
  });

  it('still delivers a small body sent without a length', async () => {
    const res = await send('POST', '/api/oauth/device/authorize', { chunks: ['{"client_id":"no-such",', '"scope":"pages:read"}'] });
    expect(res).toMatchObject({ status: 400, body: { error: 'invalid_client' } });
  });

  it('lets a body over the sign-in limit through to other routes', async () => {
    const res = await request(app)
      .post('/api/pages')
      .send({ path: '/body-limit', body: 'x'.repeat(SIGN_IN_BODY_LIMIT_BYTES * 2) });
    expect(res.status).toBe(401);
  });

  it.each([
    ['POST', '/api/pages/0123456789abcdef01234567/attachments'],
    ['POST', '/api/attachments/upload'],
    ['PUT', '/api/attachment-uploads/some-token'],
  ])('leaves the size check of the upload route %s %s to the route', async (method, path) => {
    const res = await send(method, path, { contentLength: REQUEST_BODY_LIMIT_BYTES + 1 });
    expect(res.status).not.toBe(413);
  });

  describe('a body sent without a length to a route behind sign-in', () => {
    let bearer: Record<string, string>;

    beforeAll(async () => {
      bearer = authHeaders((await createTestUser({ username: 'body-limit-user', email: 'body-limit-user@example.com' })).accessToken);
    });

    it.each([
      ['POST', '/api/pages'],
      ['POST', '/api/mcp'],
      ['POST', '/api/me/picture'],
    ])('is not read when %s %s refuses the caller', async (method, path) => {
      expect((await send(method, path, { chunks: ['{"path":'], unfinished: true })).status).toBe(401);
    });

    it('reaches the handler whole', async () => {
      const markdown = 'あ'.repeat(100_000);
      const json = JSON.stringify({ path: '/body-limit', body: `# Title\n\n${markdown}` });
      const half = Math.floor(json.length / 2);
      const res = await send('POST', '/api/pages/preview', { chunks: [json.slice(0, half), json.slice(half)], headers: bearer });
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).toContain(markdown);
    });

    it('is refused once it passes the limit', async () => {
      const chunk = 'x'.repeat(REQUEST_BODY_LIMIT_BYTES / 32);
      const chunks = ['{"body":"', ...Array.from({ length: 32 }, () => chunk)];
      expect(await send('POST', '/api/pages/preview', { chunks, unfinished: true, headers: bearer })).toEqual(tooLarge(REQUEST_BODY_LIMIT_BYTES));
    });

    it('reaches the MCP transport', async () => {
      const PersonalAccessToken = crowi.model('PersonalAccessToken');
      const user = await crowi.model('User').findOne({ username: 'body-limit-user' });
      const { token, tokenHash } = PersonalAccessToken.generateToken();
      await PersonalAccessToken.create({ tokenHash, userId: user?._id, name: 'body-limit', scopes: ['read'] });
      const res = await send('POST', '/api/mcp', {
        chunks: ['{"jsonrpc":"2.0","id":1,', '"method":"tools/list","params":{}}'],
        headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' },
      });
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).toContain('crowi_get_page');
    });
  });
});
