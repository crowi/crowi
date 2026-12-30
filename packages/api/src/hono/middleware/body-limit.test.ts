import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { app } from 'src/test/setup';
import request from 'supertest';

import { REQUEST_BODY_LIMIT_BYTES, SIGN_IN_BODY_LIMIT_BYTES } from './body-limit';

/** Sends headers and, optionally, chunks. With a declared length no body follows, so an answer proves none was awaited. */
const send = (method: string, path: string, options: { contentLength?: number; chunks?: string[] }) =>
  new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: (app.address() as AddressInfo).port,
        method,
        path,
        agent: false,
        headers: { 'content-type': 'application/json', ...(options.contentLength === undefined ? {} : { 'content-length': options.contentLength }) },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          text += chunk;
        });
        res.on('end', () => {
          req.destroy();
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null });
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error('no answer: the server is waiting for the body')));
    if (options.chunks) {
      for (const chunk of options.chunks) req.write(chunk);
      req.end();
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
    ['POST', '/api/me/picture'],
  ])('leaves the size check of the upload route %s %s to the route', async (method, path) => {
    const res = await send(method, path, { contentLength: REQUEST_BODY_LIMIT_BYTES + 1 });
    expect(res.status).not.toBe(413);
  });
});
