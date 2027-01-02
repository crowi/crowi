import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import type { UserDocument } from 'src/models/user';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { binding, collectionOf, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import * as cutover from 'src/test/cutover-fixtures';
import * as hierarchy from 'src/test/hierarchy-fixtures';
import * as writeHelpers from 'src/test/page-write-helpers';
import { app, crowi } from 'src/test/setup';
import { bearerAuthHeaders as authHeaders, createPageViaApi, createTestUser } from 'src/test/test-helpers';
import { createAttachmentUploadTokenUtil } from 'src/util/attachment-upload-token';
import { createMailTokenUtil } from 'src/util/mail-token';
import { UPLOAD_MAX_BYTES_DEFAULT } from 'src/util/upload-limit';
import request from 'supertest';

import { UPLOAD_RATE_LIMIT } from './attachment';
import * as attachmentSave from './attachment-save';

/**
 * Signed-URL attachment upload: `POST /api/pages/:pageId/attachment-uploads`
 * (begin) and `PUT /api/attachment-uploads/:token` (raw bytes).
 */

const PATH_PREFIX = '/hono-attachment-upload-url-test/';
const CLIENT_URL = 'http://localhost:13001';

// A 1x1 transparent PNG.
const pngBuffer = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=', 'base64');

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: () => Record<string, unknown> & { error?: { code?: string; message?: string } | string };
}

const serverPort = (): number => {
  const address = app.address();
  if (address === null || typeof address === 'string') throw new Error('test server is not listening on a TCP port');
  return address.port;
};

/**
 * A request through a real socket, so the exact `Content-Length` (or its
 * absence) reaches the server as written. `body: undefined` with no
 * `Content-Length` header sends nothing; `chunks` are written without a
 * `Content-Length`, which makes Node use chunked transfer.
 */
const rawRequest = (opts: {
  method: string;
  path: string;
  headers?: Record<string, string | number>;
  body?: Buffer;
  chunks?: Buffer[];
  end?: boolean;
}): Promise<RawResponse> =>
  new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = { ...(opts.headers ?? {}) };
    if (opts.body !== undefined && headers['Content-Length'] === undefined) headers['Content-Length'] = opts.body.length;
    const req = http.request({ host: '127.0.0.1', port: serverPort(), path: opts.path, method: opts.method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json: () => JSON.parse(text) });
      });
      res.on('error', reject);
    });
    req.on('error', (err) => {
      // An early rejection that closes the connection while this end is
      // still writing surfaces as a reset / broken pipe; the response (if
      // any) has already resolved the promise.
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ECONNRESET' && code !== 'EPIPE') reject(err);
    });
    if (opts.body !== undefined) req.write(opts.body);
    for (const chunk of opts.chunks ?? []) req.write(chunk);
    if (opts.end !== false) req.end();
  });

const putPathOf = (uploadUrl: string): string => new URL(uploadUrl).pathname;

const attachmentCount = (pageId: string): Promise<number> => crowi.model('Attachment').countDocuments({ page: new Types.ObjectId(pageId) });

const cleanup = async () => {
  const Page = crowi.model('Page');
  const Revision = crowi.model('Revision');
  const Attachment = crowi.model('Attachment');
  const filter = { path: { $regex: `^${PATH_PREFIX}` } };
  const pages = await Page.find(filter).select('_id').lean();
  const pageIds = pages.map((p: { _id: Types.ObjectId }) => p._id);
  await Promise.all([Page.deleteMany(filter), Revision.deleteMany(filter), Attachment.deleteMany({ page: { $in: pageIds } })]);
};

describe('signed-URL attachment upload (Hono)', () => {
  let owner: UserDocument;
  let ownerToken: string;
  let other: UserDocument;
  let otherToken: string;
  let originalTmpDir: string;
  let isolatedTmpDir: string;
  let pageCounter = 0;

  const newPage = async (token = ownerToken, grant?: number) => createPageViaApi(token, `${PATH_PREFIX}page-${++pageCounter}`, '# upload target', grant);

  const begin = (token: string, pageId: string, body: Record<string, unknown>) =>
    request(app).post(`/api/pages/${pageId}/attachment-uploads`).set(authHeaders(token)).send(body);

  /** Begin for `pngBuffer` on `pageId` and return the PUT path. */
  const beginPng = async (pageId: string, token = ownerToken, filename = 'pixel.png'): Promise<string> => {
    const res = await begin(token, pageId, { filename, size_bytes: pngBuffer.length });
    expect(res.status).toBe(200);
    return putPathOf(res.body.upload_url);
  };

  const patToken = async (forUser: UserDocument, scopes: string[]): Promise<string> => {
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const { token, tokenHash } = PersonalAccessToken.generateToken();
    await PersonalAccessToken.create({ tokenHash, userId: forUser._id, name: `upload-url-test-${Date.now()}-${Math.random().toString(36).slice(2)}`, scopes });
    return token;
  };

  beforeAll(async () => {
    const o = await createTestUser({ name: 'Upload URL Owner', username: 'uploadUrlOwner', email: 'upload-url-owner@example.com' });
    owner = o.user;
    ownerToken = o.accessToken;
    const t = await createTestUser({ name: 'Upload URL Other', username: 'uploadUrlOther', email: 'upload-url-other@example.com' });
    other = t.user;
    otherToken = t.accessToken;
  });

  beforeEach(async () => {
    // `crowi.tmpDir` is one fixed directory shared by every jest worker;
    // tmp-leftover assertions below must only see this test's own files.
    originalTmpDir = crowi.tmpDir;
    isolatedTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crowi-upload-url-tmpdir-'));
    crowi.tmpDir = isolatedTmpDir;
  });

  afterEach(async () => {
    crowi.tmpDir = originalTmpDir;
    await fs.rm(isolatedTmpDir, { recursive: true, force: true });
    await cleanup();
  });

  describe('API credential version', () => {
    const put = (putPath: string) => rawRequest({ method: 'PUT', path: putPath, body: pngBuffer });
    const setVersion = (version: number) => crowi.model('User').updateOne({ _id: owner._id }, { $set: { apiCredentialVersion: version } });

    afterEach(async () => {
      await setVersion(1);
    });

    it('refuses a URL issued before the version was raised, and accepts it while the versions match', async () => {
      const page = await newPage();
      const putPath = await beginPng(page._id);
      expect((await put(putPath)).status).toBe(201);

      await setVersion(2);

      const refused = await put(putPath);
      expect(refused.status).toBe(401);
      expect((refused.json().error as { code: string }).code).toBe('UPLOAD_URL_INVALID');
      expect(await attachmentCount(page._id)).toBe(1);
    });

    it('treats a URL without the claim as version 1', async () => {
      const page = await newPage();
      // Signed as before the claim existed.
      const { token } = createAttachmentUploadTokenUtil().signUploadToken({
        sub: owner._id.toString(),
        pageId: page._id,
        filename: 'pixel.png',
        mime: 'image/png',
        size: pngBuffer.length,
      } as never);
      expect((await put(`/api/attachment-uploads/${token}`)).status).toBe(201);

      await setVersion(2);
      expect((await put(`/api/attachment-uploads/${token}`)).status).toBe(401);
    });
  });

  describe('POST /api/pages/:pageId/attachment-uploads (begin)', () => {
    it('AC-1: issues an upload URL on CLIENT_URL, ignoring Host / X-Forwarded-Host, and writes nothing', async () => {
      const page = await newPage();
      const issuedAt = Date.now();
      const res = await request(app)
        .post(`/api/pages/${page._id}/attachment-uploads`)
        .set(authHeaders(ownerToken))
        .set('Host', 'attacker.example')
        .set('X-Forwarded-Host', 'attacker.example')
        .send({ filename: 'pixel.png', size_bytes: pngBuffer.length });

      expect(res.status).toBe(200);
      expect(res.body.upload_url).toMatch(new RegExp(`^${CLIENT_URL}/api/attachment-uploads/[A-Za-z0-9_.-]+$`));
      expect(res.body.method).toBe('PUT');
      expect(res.body.headers).toEqual({});
      expect(res.body.max_bytes).toBe(UPLOAD_MAX_BYTES_DEFAULT);
      const expiresAt = Date.parse(res.body.expires_at);
      expect(expiresAt - issuedAt).toBeGreaterThan(590 * 1000);
      expect(expiresAt - issuedAt).toBeLessThanOrEqual(601 * 1000);
      expect(typeof res.body.instructions).toBe('string');
      expect(res.body.instructions).not.toContain('pixel.png');
      expect(await attachmentCount(page._id)).toBe(0);
    });

    it("AC-2: 404 for a page the caller cannot view (another user's owner-only page)", async () => {
      const page = await newPage(otherToken, 4 /* GRANT_OWNER */);
      const res = await begin(ownerToken, page._id, { filename: 'pixel.png', size_bytes: 10 });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('AC-2: 400 INVALID_PAGE_ID for a malformed page id', async () => {
      const res = await begin(ownerToken, 'not-an-objectid', { filename: 'pixel.png', size_bytes: 10 });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_PAGE_ID');
    });

    it('AC-2: 401 AUTHENTICATION_REQUIRED without credentials, and writes nothing', async () => {
      const page = await newPage();
      const res = await request(app).post(`/api/pages/${page._id}/attachment-uploads`).send({ filename: 'pixel.png', size_bytes: 10 });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
      expect(await attachmentCount(page._id)).toBe(0);
    });

    it('AC-2: 403 INSUFFICIENT_SCOPE for a PAT without attachments:write', async () => {
      const page = await newPage();
      const pat = await patToken(owner, ['pages:write']);
      const res = await begin(pat, page._id, { filename: 'pixel.png', size_bytes: 10 });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('INSUFFICIENT_SCOPE');
    });

    it('AC-2: a PAT with attachments:write is accepted', async () => {
      const page = await newPage();
      const pat = await patToken(owner, ['attachments:write']);
      const res = await begin(pat, page._id, { filename: 'pixel.png', size_bytes: 10 });
      expect(res.status).toBe(200);
    });

    it('AC-2: 413 FILE_TOO_LARGE when size_bytes exceeds the upload limit', async () => {
      const page = await newPage();
      const res = await begin(ownerToken, page._id, { filename: 'huge.bin', size_bytes: UPLOAD_MAX_BYTES_DEFAULT + 1 });
      expect(res.status).toBe(413);
      expect(res.body.error.code).toBe('FILE_TOO_LARGE');
    });

    it('AC-2: a disallowed type that is also over the limit is answered 413: size is judged first', async () => {
      const page = await newPage();
      const res = await begin(ownerToken, page._id, { filename: 'tool.exe', mime_type: 'application/x-msdownload', size_bytes: UPLOAD_MAX_BYTES_DEFAULT + 1 });
      expect(res.status).toBe(413);
      expect(res.body.error.code).toBe('FILE_TOO_LARGE');
    });

    it('AC-2: 415 DISALLOWED_MIME for a type outside the allow-list', async () => {
      const page = await newPage();
      const res = await begin(ownerToken, page._id, { filename: 'tool.exe', mime_type: 'application/x-msdownload', size_bytes: 10 });
      expect(res.status).toBe(415);
      expect(res.body.error.code).toBe('DISALLOWED_MIME');
    });

    it.each([
      ['a slash', 'dir/pixel.png'],
      ['a backslash', 'dir\\pixel.png'],
      ['a newline', 'pixel\n.png'],
      ['a NUL', 'pixel\u0000.png'],
      ['DEL', 'pixel\u007f.png'],
      ['an empty name', ''],
      ['a 256-character name', `${'a'.repeat(252)}.png`],
    ])('AC-2: 400 VALIDATION_ERROR for a filename with %s', async (_label, filename) => {
      const page = await newPage();
      const res = await begin(ownerToken, page._id, { filename, size_bytes: 10 });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it.each([
      ['missing', {}],
      ['zero', { size_bytes: 0 }],
      ['fractional', { size_bytes: 1.5 }],
    ])('AC-2: 400 VALIDATION_ERROR when size_bytes is %s', async (_label, size) => {
      const page = await newPage();
      const res = await begin(ownerToken, page._id, { filename: 'pixel.png', ...size });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('AC-2: infers the MIME type from the extension when mime_type is omitted', async () => {
      const page = await newPage();
      const res = await begin(ownerToken, page._id, { filename: 'pixel.png', size_bytes: 10 });
      expect(res.status).toBe(200);
      const token = putPathOf(res.body.upload_url).split('/').pop() ?? '';
      expect((jwt.decode(token) as { mime: string }).mime).toBe('image/png');
    });

    describe('AC-3: public origin when CLIENT_URL is unset', () => {
      let savedClientUrl: string | undefined;
      let savedNodeEnv: string;

      beforeEach(() => {
        savedClientUrl = crowi.env.CLIENT_URL;
        savedNodeEnv = crowi.node_env;
        delete crowi.env.CLIENT_URL;
      });

      afterEach(() => {
        crowi.env.CLIENT_URL = savedClientUrl;
        crowi.node_env = savedNodeEnv;
      });

      it('fails with 503 PUBLIC_ORIGIN_UNSET in production', async () => {
        const page = await newPage();
        crowi.node_env = 'production';
        const res = await begin(ownerToken, page._id, { filename: 'pixel.png', size_bytes: 10 });
        expect(res.status).toBe(503);
        expect(res.body.error.code).toBe('PUBLIC_ORIGIN_UNSET');
      });

      it('falls back to the dev web origin outside production', async () => {
        const page = await newPage();
        crowi.node_env = 'test';
        const res = await begin(ownerToken, page._id, { filename: 'pixel.png', size_bytes: 10 });
        expect(res.status).toBe(200);
        expect(res.body.upload_url).toMatch(/^http:\/\/localhost:4302\/api\/attachment-uploads\//);
      });
    });
  });

  describe('PUT /api/attachment-uploads/:token', () => {
    it('AC-4: stores the raw bytes under the signed MIME, ignores Content-Type and Authorization, and leaks nothing about the issuer', async () => {
      const page = await newPage();
      const putPath = await beginPng(page._id);

      const res = await rawRequest({
        method: 'PUT',
        path: putPath,
        // Another user's credential and a misleading Content-Type: both ignored.
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${otherToken}` },
        body: pngBuffer,
      });

      expect(res.status).toBe(201);
      const body = res.json() as { attachment: { id: string; fileFormat: string; fileSize: number; url: string }; url: string; markdown: string };
      expect(body.attachment.fileFormat).toBe('image/png');
      expect(body.attachment.fileSize).toBe(pngBuffer.length);
      expect(body.url).toBe(`/api/attachments/${body.attachment.id}`);
      expect(body.markdown).toBe(`![pixel.png](/api/attachments/${body.attachment.id})`);
      expect(res.text).not.toContain('upload-url-owner@example.com');
      expect(res.text).not.toContain('"creator"');
      expect(res.text).not.toContain('"admin"');
      expect(res.text).not.toContain('"status"');

      const stored = await crowi.model('Attachment').findById(body.attachment.id);
      expect(stored?.creator.toString()).toBe(owner._id.toString());
      expect(stored?.fileFormat).toBe('image/png');

      const download = await request(app)
        .get(`/api/attachments/${body.attachment.id}/original`)
        .set(authHeaders(ownerToken))
        .buffer(true)
        .parse((response, callback) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () => callback(null, Buffer.concat(chunks)));
        });
      expect(download.status).toBe(200);
      expect(Buffer.compare(download.body as Buffer, pngBuffer)).toBe(0);

      // Placing the returned markdown in the body marks the attachment in use.
      const Page = crowi.model('Page');
      const Revision = crowi.model('Revision');
      const pageDoc = await Page.findById(page._id);
      await Revision.updateOne({ _id: pageDoc?.revision }, { $set: { body: `# upload target\n\n${body.markdown}\n` } });
      const list = await request(app).get(`/api/pages/${page._id}/attachments`).set(authHeaders(ownerToken));
      expect(list.status).toBe(200);
      const listed = (list.body.attachments as Array<{ _id: string; inUse: boolean }>).find((a) => a._id === body.attachment.id);
      expect(listed?.inUse).toBe(true);
    });

    it('returns the @[audio] embed as the markdown of an MP3', async () => {
      const page = await newPage();
      const bytes = Buffer.from('ID3 stub audio');
      const begun = await begin(ownerToken, page._id, { filename: 'tone.mp3', size_bytes: bytes.length });

      const res = await rawRequest({ method: 'PUT', path: putPathOf(begun.body.upload_url), headers: {}, body: bytes });

      expect(res.status).toBe(201);
      const body = res.json() as { attachment: { id: string }; markdown: string };
      expect(body.markdown).toBe(`@[audio](/api/attachments/${body.attachment.id})`);
    });

    it('AC-5: 401 UPLOAD_URL_INVALID for an expired URL, without storing anything', async () => {
      const page = await newPage();
      const putPath = await beginPng(page._id);

      // Only the clock is faked; timers stay real so the HTTP round trip runs.
      jest.useFakeTimers({
        doNotFake: [
          'hrtime',
          'nextTick',
          'performance',
          'queueMicrotask',
          'requestAnimationFrame',
          'cancelAnimationFrame',
          'requestIdleCallback',
          'cancelIdleCallback',
          'setImmediate',
          'clearImmediate',
          'setInterval',
          'clearInterval',
          'setTimeout',
          'clearTimeout',
        ],
        now: Date.now() + 11 * 60 * 1000,
      });
      let res: RawResponse;
      try {
        res = await rawRequest({ method: 'PUT', path: putPath, body: pngBuffer });
      } finally {
        jest.useRealTimers();
      }

      expect(res.status).toBe(401);
      expect(res.json().error).toEqual({ code: 'UPLOAD_URL_INVALID', message: expect.any(String) });
      expect(await attachmentCount(page._id)).toBe(0);
    });

    it('AC-5: 401 UPLOAD_URL_INVALID for a tampered URL and for a token of another issuer', async () => {
      const page = await newPage();
      const putPath = await beginPng(page._id);
      const i = putPath.length - 10;
      const tampered = `${putPath.slice(0, i)}${putPath[i] === 'A' ? 'B' : 'A'}${putPath.slice(i + 1)}`;
      const { token: mailToken } = createMailTokenUtil().signMailToken({
        purpose: 'invite',
        userId: owner._id.toString(),
        email: 'upload-url-owner@example.com',
      });

      for (const p of [tampered, `/api/attachment-uploads/${mailToken}`]) {
        const res = await rawRequest({ method: 'PUT', path: p, body: pngBuffer });
        expect(res.status).toBe(401);
        expect((res.json().error as { code: string }).code).toBe('UPLOAD_URL_INVALID');
      }
      expect(await attachmentCount(page._id)).toBe(0);
    });

    it('AC-6: rejects a chunked body (411), Content-Length 0 (400 EMPTY_BODY) and a length differing from the declared size (400 SIZE_MISMATCH) without storing anything', async () => {
      const page = await newPage();
      const putPath = await beginPng(page._id);

      const chunked = await rawRequest({ method: 'PUT', path: putPath, chunks: [pngBuffer.subarray(0, 10), pngBuffer.subarray(10)] });
      expect(chunked.status).toBe(411);
      expect((chunked.json().error as { code: string }).code).toBe('CONTENT_LENGTH_REQUIRED');

      const empty = await rawRequest({ method: 'PUT', path: putPath, body: Buffer.alloc(0) });
      expect(empty.status).toBe(400);
      expect((empty.json().error as { code: string }).code).toBe('EMPTY_BODY');

      const longer = await rawRequest({ method: 'PUT', path: putPath, body: Buffer.concat([pngBuffer, Buffer.from([0])]) });
      expect(longer.status).toBe(400);
      expect((longer.json().error as { code: string }).code).toBe('SIZE_MISMATCH');

      // The common client mistake: the same file wrapped in multipart.
      const form = new FormData();
      form.append('file', new Blob([pngBuffer], { type: 'image/png' }), 'pixel.png');
      const multipart = await fetch(`http://127.0.0.1:${serverPort()}${putPath}`, { method: 'PUT', body: form });
      expect(multipart.status).toBe(400);
      expect(((await multipart.json()) as { error: { code: string } }).error.code).toBe('SIZE_MISMATCH');

      expect(await attachmentCount(page._id)).toBe(0);
    });

    it('AC-6: 413 FILE_TOO_LARGE, before reading the body, when the signed size exceeds this process limit', async () => {
      const page = await newPage();
      const oversize = UPLOAD_MAX_BYTES_DEFAULT + 1;
      const { token } = createAttachmentUploadTokenUtil().signUploadToken({
        apiCredentialVersion: 1,
        sub: owner._id.toString(),
        pageId: page._id,
        filename: 'huge.bin',
        mime: 'application/octet-stream',
        size: oversize,
      });

      // Only a few bytes of the declared length are ever sent: a 413 that
      // arrives anyway proves the body was not read first.
      const res = await rawRequest({
        method: 'PUT',
        path: `/api/attachment-uploads/${token}`,
        headers: { 'Content-Length': oversize },
        chunks: [Buffer.alloc(16)],
        end: false,
      });

      expect(res.status).toBe(413);
      expect((res.json().error as { code: string }).code).toBe('FILE_TOO_LARGE');
      expect(await attachmentCount(page._id)).toBe(0);
    });

    it('AC-7: a connection dropped part-way creates no attachment and leaves no tmp file', async () => {
      const page = await newPage();
      const declared = 100;
      const res = await begin(ownerToken, page._id, { filename: 'partial.bin', size_bytes: declared });
      expect(res.status).toBe(200);
      const putPath = putPathOf(res.body.upload_url);

      const streamSpy = jest.spyOn(attachmentSave, 'streamBodyToTmp');
      try {
        const socket = net.connect(serverPort(), '127.0.0.1');
        await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
        socket.write(`PUT ${putPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${declared}\r\n\r\n`);
        socket.write(Buffer.alloc(10, 1));

        // Disconnect only once the handler is streaming the body.
        const deadline = Date.now() + 5000;
        while (streamSpy.mock.results.length === 0) {
          if (Date.now() > deadline) throw new Error('the PUT handler never started streaming the body');
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        socket.destroy();

        const result = await streamSpy.mock.results[0].value;
        expect(result.ok).toBe(false);
      } finally {
        streamSpy.mockRestore();
      }

      expect(await fs.readdir(isolatedTmpDir)).toEqual([]);
      expect(await attachmentCount(page._id)).toBe(0);
    });

    it('AC-8: 403 UPLOAD_FORBIDDEN once the issuing user is no longer active, 401 once deleted', async () => {
      const issuer = await createTestUser({ name: 'Upload URL Issuer', username: 'uploadUrlIssuer', email: 'upload-url-issuer@example.com' });
      const User = crowi.model('User');
      try {
        const page = await newPage();
        const putPath = await beginPng(page._id, issuer.accessToken);

        await User.updateOne({ _id: issuer.user._id }, { $set: { status: User.STATUS_SUSPENDED } });
        const suspended = await rawRequest({ method: 'PUT', path: putPath, body: pngBuffer });
        expect(suspended.status).toBe(403);
        expect((suspended.json().error as { code: string }).code).toBe('UPLOAD_FORBIDDEN');

        await User.deleteOne({ _id: issuer.user._id });
        const deleted = await rawRequest({ method: 'PUT', path: putPath, body: pngBuffer });
        expect(deleted.status).toBe(401);
        expect((deleted.json().error as { code: string }).code).toBe('UPLOAD_URL_INVALID');

        expect(await attachmentCount(page._id)).toBe(0);
      } finally {
        await User.deleteOne({ _id: issuer.user._id });
      }
    });

    it('AC-8: 404 PAGE_NOT_FOUND once the page is no longer viewable by the issuer', async () => {
      // Created by `other`, so `owner` loses sight of it when it becomes owner-only.
      const page = await newPage(otherToken);
      const putPath = await beginPng(page._id);

      const Page = crowi.model('Page');
      await Page.updateOne({ _id: page._id }, { $set: { grant: Page.GRANT_OWNER, grantedUsers: [other._id] } });

      const res = await rawRequest({ method: 'PUT', path: putPath, body: pngBuffer });
      expect(res.status).toBe(404);
      expect((res.json().error as { code: string }).code).toBe('PAGE_NOT_FOUND');
      expect(await attachmentCount(page._id)).toBe(0);
    });

    it('AC-8: 415 DISALLOWED_MIME when the signed MIME is not in the allow-list', async () => {
      const page = await newPage();
      const { token } = createAttachmentUploadTokenUtil().signUploadToken({
        apiCredentialVersion: 1,
        sub: owner._id.toString(),
        pageId: page._id,
        filename: 'tool.exe',
        mime: 'application/x-msdownload',
        size: pngBuffer.length,
      });

      const res = await rawRequest({ method: 'PUT', path: `/api/attachment-uploads/${token}`, body: pngBuffer });
      expect(res.status).toBe(415);
      expect((res.json().error as { code: string }).code).toBe('DISALLOWED_MIME');
      expect(await attachmentCount(page._id)).toBe(0);
    });

    it('judges the signed MIME before the body length: a disallowed type with a mismatched Content-Length is 415', async () => {
      const page = await newPage();
      const { token } = createAttachmentUploadTokenUtil().signUploadToken({
        apiCredentialVersion: 1,
        sub: owner._id.toString(),
        pageId: page._id,
        filename: 'pixel.png',
        mime: 'application/x-msdownload',
        size: pngBuffer.length + 1,
      });

      const res = await rawRequest({ method: 'PUT', path: `/api/attachment-uploads/${token}`, body: pngBuffer });
      expect(res.status).toBe(415);
      expect((res.json().error as { code: string }).code).toBe('DISALLOWED_MIME');
      expect(await attachmentCount(page._id)).toBe(0);
    });

    describe('AC-9: rate limit', () => {
      // The limiter buckets by `floor(now / windowMs)`; freeze `Date.now` at
      // the current instant so a burst cannot straddle a window boundary
      // (see `attachment-upload.test.ts` for why the current instant, not a
      // computed one).
      // While `Date.now` is pinned, Mongoose measures heartbeat age against
      // the frozen value, so once the clock is restored the connection can
      // read as stale until a heartbeat lands on the real clock. Wait for one
      // before handing the connection back to the cleanup that follows.
      const waitForLiveMongoConnection = async (pinnedAt: number, timeoutMs = 15_000): Promise<void> => {
        const conn = crowi.getMongo().connection;
        const deadline = Date.now() + timeoutMs;
        while (!(conn._lastHeartbeatAt != null && conn._lastHeartbeatAt > pinnedAt && conn.readyState === 1)) {
          if (Date.now() > deadline) {
            throw new Error(`Mongo connection did not record a real-clock heartbeat within ${timeoutMs}ms of restoring the clock`);
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      };

      const withFrozenClock = async (fn: () => Promise<void>) => {
        const pinnedNow = Date.now();
        const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(pinnedNow);
        let recoveryError: unknown;
        try {
          await fn();
        } finally {
          nowSpy.mockRestore();
          // Captured, not thrown here: a throw from `finally` would replace
          // the body's own failure.
          recoveryError = await waitForLiveMongoConnection(pinnedNow).then(
            () => undefined,
            (error: unknown) => error,
          );
        }
        if (recoveryError !== undefined) throw recoveryError;
      };

      it('allows 20 PUTs per minute per user, then answers 429 with Retry-After', async () => {
        const limited = await createTestUser({ name: 'Upload URL Rate', username: 'uploadUrlRate', email: 'upload-url-rate@example.com' });
        const page = await newPage();
        const putPath = await beginPng(page._id, limited.accessToken);

        await withFrozenClock(async () => {
          for (let i = 0; i < UPLOAD_RATE_LIMIT; i += 1) {
            const res = await rawRequest({ method: 'PUT', path: putPath, body: pngBuffer });
            expect(res.status).toBe(201);
          }
          const over = await rawRequest({ method: 'PUT', path: putPath, body: pngBuffer });
          expect(over.status).toBe(429);
          expect(over.json().error).toBe('rate_limited');
          expect(over.headers['retry-after']).toBeDefined();

          // HTML sent as text counts towards the same limit.
          const embedded = await request(app)
            .post(`/api/pages/${page._id}/embedded-artifacts`)
            .set(authHeaders(limited.accessToken))
            .send({ title: 'Widget', html: '<p>x</p>' });
          expect(embedded.status).toBe(429);
        });
        await crowi.model('User').deleteOne({ _id: limited.user._id });
      });

      it('does not count PUTs with an invalid URL against anyone', async () => {
        const limited = await createTestUser({ name: 'Upload URL Rate Two', username: 'uploadUrlRateTwo', email: 'upload-url-rate-two@example.com' });
        const page = await newPage();
        const putPath = await beginPng(page._id, limited.accessToken);
        const i = putPath.length - 10;
        const tampered = `${putPath.slice(0, i)}${putPath[i] === 'A' ? 'B' : 'A'}${putPath.slice(i + 1)}`;

        await withFrozenClock(async () => {
          for (let n = 0; n < 25; n += 1) {
            const res = await rawRequest({ method: 'PUT', path: tampered, body: pngBuffer });
            expect(res.status).toBe(401);
          }
          const valid = await rawRequest({ method: 'PUT', path: putPath, body: pngBuffer });
          expect(valid.status).toBe(201);
        });
        await crowi.model('User').deleteOne({ _id: limited.user._id });
      });
    });
  });

  describe('page permissions: both routes need edit on the page', () => {
    afterEach(async () => {
      setRequestAuthorityForTests(crowi, null);
      await cutover.resetCutover(crowi);
      await writeHelpers.resetArmsForTest();
      await collectionOf('userauthorizationstates').deleteMany({});
      await resetNonRootPolicies();
    });

    /** A page under its own policy: `owner` manages it and `other` holds `level`. */
    const anchored = async (name: string, level: 'read' | 'comment' | 'edit') => {
      const page = await hierarchy.readyPage(`${PATH_PREFIX}${name}`, owner);
      const head = await publishPolicy(crowi, [binding('user', owner._id, 'manage'), binding('user', other._id, level)], {
        kind: 'page',
        anchorPageId: page._id,
      });
      await collectionOf('pages').updateOne({ _id: page._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: page.path } });
      return String(page._id);
    };

    const asModel = async <T>(fn: () => Promise<T>) => {
      await writeHelpers.enableArmsForTest('model-authority');
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      return cutover.withCutoverSnapshot(crowi, { mode: 'model' }, fn);
    };

    it.each(['read', 'comment'] as const)('refuses a %s holder with 404 at begin and at PUT, storing nothing', async (level) => {
      const pageId = await anchored(`level-${level}`, level);
      const { token } = createAttachmentUploadTokenUtil().signUploadToken({
        apiCredentialVersion: 1,
        sub: other._id.toString(),
        pageId,
        filename: 'pixel.png',
        mime: 'image/png',
        size: pngBuffer.length,
      });
      await asModel(async () => {
        const begun = await begin(otherToken, pageId, { filename: 'pixel.png', size_bytes: pngBuffer.length });
        expect(begun.status).toBe(404);
        expect(begun.body.error.code).toBe('PAGE_NOT_FOUND');
        const put = await rawRequest({ method: 'PUT', path: `/api/attachment-uploads/${token}`, body: pngBuffer });
        expect(put.status).toBe(404);
        expect((put.json().error as { code: string }).code).toBe('PAGE_NOT_FOUND');
      });
      expect(await attachmentCount(pageId)).toBe(0);
    });

    it('lets an edit holder begin and upload, so the refusal is about level only', async () => {
      const pageId = await anchored('level-edit', 'edit');
      await asModel(async () => {
        const putPath = await beginPng(pageId, otherToken);
        const put = await rawRequest({ method: 'PUT', path: putPath, body: pngBuffer });
        expect(put.status).toBe(201);
      });
      expect(await attachmentCount(pageId)).toBe(1);
    });
  });
});
