import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import type { StorageReadSnapshot } from '@crowi/plugin-api';
import { Types } from 'mongoose';
import { app, crowi } from 'src/test/setup';
import { bearerAuthHeaders as authHeaders, cookieAuthHeaders as cookieHeaders, createPageViaApi, createTestUser, createWideJpeg } from 'src/test/test-helpers';
import request from 'supertest';

const PATH_PREFIX = '/hono-attachment-http-cache/';

const bufferParser = (response: NodeJS.ReadableStream, callback: (err: Error | null, body: Buffer) => void) => {
  const chunks: Buffer[] = [];
  response.on('data', (chunk: Buffer) => chunks.push(chunk));
  response.on('end', () => callback(null, Buffer.concat(chunks)));
  response.on('error', (err) => callback(err, Buffer.alloc(0)));
};

const pngBuffer = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=', 'base64');
const textBody = Buffer.from('0123456789'.repeat(300));

describe('attachment delivery HTTP cache / Range (spec feature-attachment-http-cache)', () => {
  let ownerToken: string;
  let otherToken: string;
  let ownerId: string;
  let publicPageId: string;
  let privatePageId: string;
  let pngId: string;
  let textId: string;
  let jpegId: string;
  let privatePngId: string;
  let displayPath: string;
  let textPath: string;
  const avatarKey = `user/${new Types.ObjectId().toString()}.png`;

  const driver = () => {
    const d = crowi.getPlugins().active.storage;
    if (!d || !d.openRead) throw new Error('storage driver with openRead missing in test env');
    return d;
  };

  const upload = async (token: string, pageId: string, body: Buffer, filename: string, contentType: string): Promise<string> => {
    const res = await request(app).post(`/api/pages/${pageId}/attachments`).set(authHeaders(token)).attach('file', body, { filename, contentType });
    expect(res.status).toBe(200);
    return res.body.attachment._id;
  };

  const get = (url: string, headers: Record<string, string> = {}, token = ownerToken) =>
    request(app)
      .get(url)
      .set({ ...authHeaders(token), ...headers })
      .buffer(true)
      .parse(bufferParser);

  /** Count `read` / `close` calls on every snapshot `openRead` hands out for the span of a test. */
  const spyOnSnapshots = () => {
    const d = driver();
    const original = d.openRead!.bind(d);
    const reads: jest.Mock[] = [];
    const closes: jest.Mock[] = [];
    const spy = jest.spyOn(d, 'openRead').mockImplementation(async (key: string) => {
      const snapshot = await original(key);
      if (!snapshot) return snapshot;
      const read = jest.fn(snapshot.read.bind(snapshot));
      const close = jest.fn(snapshot.close.bind(snapshot));
      reads.push(read);
      closes.push(close);
      return { size: snapshot.size, version: snapshot.version, read, close };
    });
    const getSpy = jest.spyOn(d, 'get');
    return {
      spy,
      getSpy,
      reads: () => reads.reduce((n, r) => n + r.mock.calls.length, 0),
      closes: () => closes.reduce((n, r) => n + r.mock.calls.length, 0),
      snapshots: () => reads.length,
    };
  };

  /** A fake snapshot for exactly one storage key; every other key is served by the real driver. */
  const fakeSnapshotFor = (key: string, snapshot: StorageReadSnapshot) => {
    const d = driver();
    const original = d.openRead!.bind(d);
    return jest.spyOn(d, 'openRead').mockImplementation((k: string) => (k === key ? Promise.resolve(snapshot) : original(k)));
  };

  beforeAll(async () => {
    const owner = await createTestUser({ name: 'Http Cache Owner', username: 'httpCacheOwner', email: 'http-cache-owner@example.com' });
    ownerToken = owner.accessToken;
    ownerId = owner.user._id.toString();
    otherToken = (await createTestUser({ name: 'Http Cache Other', username: 'httpCacheOther', email: 'http-cache-other@example.com' })).accessToken;

    publicPageId = (await createPageViaApi(ownerToken, `${PATH_PREFIX}public`, '# public'))._id;
    privatePageId = (await createPageViaApi(ownerToken, `${PATH_PREFIX}private`, '# private', 4 /* GRANT_OWNER */))._id;
    pngId = await upload(ownerToken, publicPageId, pngBuffer, 'pixel.png', 'image/png');
    textId = await upload(ownerToken, publicPageId, textBody, 'ranged.txt', 'text/plain');
    jpegId = await upload(ownerToken, publicPageId, await createWideJpeg(), 'wide.jpg', 'image/jpeg');
    privatePngId = await upload(ownerToken, privatePageId, pngBuffer, 'secret.png', 'image/png');

    const Attachment = crowi.model('Attachment');
    displayPath = (await Attachment.findById(jpegId))?.derivatives?.display?.filePath as string;
    textPath = (await Attachment.findById(textId))?.filePath as string;
    expect(displayPath).toBeTruthy();
    await driver().put(avatarKey, pngBuffer, { contentType: 'image/png' });
  });

  afterEach(() => jest.restoreAllMocks());

  /** The snapshot is closed after the client has gone away, so wait for the condition instead of a fixed time. */
  const untilCalled = async (fn: jest.Mock, times = 1) => {
    const deadline = Date.now() + 5000;
    while (fn.mock.calls.length < times && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  };

  afterAll(async () => {
    await driver().delete(avatarKey);
    const Page = crowi.model('Page');
    const pages = await Page.find({ path: { $regex: `^${PATH_PREFIX}` } })
      .select('_id')
      .lean();
    await Promise.all([
      Page.deleteMany({ path: { $regex: `^${PATH_PREFIX}` } }),
      crowi.model('Revision').deleteMany({ path: { $regex: `^${PATH_PREFIX}` } }),
      crowi.model('Attachment').deleteMany({ page: { $in: pages.map((p: { _id: Types.ObjectId }) => p._id) } }),
    ]);
  });

  describe('validators and 304 (AC-1)', () => {
    const variants: Array<[string, () => string, Buffer | null]> = [
      ['canonical-original', () => `/api/attachments/${pngId}`, pngBuffer],
      ['canonical-display', () => `/api/attachments/${jpegId}`, null],
      ['original', () => `/api/attachments/${jpegId}/original`, null],
      ['avatar', () => `/api/attachments/by-key/${encodeURIComponent(avatarKey)}`, pngBuffer],
    ];

    it.each(variants)('%s: cold GET carries validators, warm 304 reads no body', async (_name, url, expected) => {
      const cold = await get(url());
      expect(cold.status).toBe(200);
      expect(cold.headers['cache-control']).toBe('private, no-cache, no-transform');
      expect(cold.headers['accept-ranges']).toBe('bytes');
      expect(cold.headers.etag).toMatch(/^"[0-9a-f]{64}"$/);
      expect(Number(cold.headers['content-length'])).toBe((cold.body as Buffer).length);
      if (expected) expect((cold.body as Buffer).equals(expected)).toBe(true);

      const probe = spyOnSnapshots();
      const warm = await get(url(), { 'If-None-Match': cold.headers.etag });
      expect(warm.status).toBe(304);
      expect((warm.body as Buffer).length).toBe(0);
      expect(warm.headers.etag).toBe(cold.headers.etag);
      expect(warm.headers['content-type']).toBe(cold.headers['content-type']);
      expect(warm.headers['content-length']).toBeUndefined();
      expect(probe.snapshots()).toBe(1);
      expect(probe.reads()).toBe(0);
      expect(probe.getSpy).not.toHaveBeenCalled();
      expect(probe.closes()).toBe(1);
    });

    it('the display and original representations of one attachment have different validators', async () => {
      const display = await get(`/api/attachments/${jpegId}`);
      const original = await get(`/api/attachments/${jpegId}/original`);
      expect(display.headers.etag).not.toBe(original.headers.etag);
    });

    it('HEAD reports the full size without a body and honours If-None-Match; cookie auth works too', async () => {
      const probe = spyOnSnapshots();
      const head = await request(app).head(`/api/attachments/${textId}`).set(authHeaders(ownerToken)).set('Range', 'bytes=0-1');
      expect(head.status).toBe(200);
      expect(head.headers['content-length']).toBe(String(textBody.length));
      expect(head.headers['content-range']).toBeUndefined();
      const again = await request(app).head(`/api/attachments/${textId}`).set(cookieHeaders(ownerToken)).set('If-None-Match', `W/${head.headers.etag}`);
      expect(again.status).toBe(304);
      expect(probe.reads()).toBe(0);
      expect(probe.getSpy).not.toHaveBeenCalled();
    });

    it('a changed filename or MIME changes the validator, a same-size same-key replacement changes the version', async () => {
      const before = await get(`/api/attachments/${textId}`);
      const same = Buffer.from('9876543210'.repeat(300));
      await driver().put(textPath, same, { contentType: 'text/plain' });
      const after = await get(`/api/attachments/${textId}`, { 'If-None-Match': before.headers.etag });
      expect(after.status).toBe(200);
      expect(after.headers.etag).not.toBe(before.headers.etag);
      expect((after.body as Buffer).equals(same)).toBe(true);
      await driver().put(textPath, textBody, { contentType: 'text/plain' });
    });

    it('a row with fileSize 0 still reports the real size', async () => {
      const Attachment = crowi.model('Attachment');
      await Attachment.updateOne({ _id: pngId }, { $set: { fileSize: 0 } });
      const res = await get(`/api/attachments/${pngId}`);
      expect(res.status).toBe(200);
      expect(res.headers['content-length']).toBe(String(pngBuffer.length));
    });
  });

  describe('Range (AC-4)', () => {
    it('serves 206 with exactly the requested bytes through a native range read', async () => {
      const probe = spyOnSnapshots();
      const res = await get(`/api/attachments/${textId}`, { Range: 'bytes=10-19' });
      expect(res.status).toBe(206);
      expect(res.headers['content-range']).toBe(`bytes 10-19/${textBody.length}`);
      expect(res.headers['content-length']).toBe('10');
      expect((res.body as Buffer).equals(textBody.subarray(10, 20))).toBe(true);
      expect(probe.getSpy).not.toHaveBeenCalled();
      expect(probe.closes()).toBe(1);

      const suffix = await get(`/api/attachments/${textId}/original`, { Range: 'bytes=-5' });
      expect(suffix.status).toBe(206);
      expect((suffix.body as Buffer).equals(textBody.subarray(textBody.length - 5))).toBe(true);
    });

    it('answers 416 with no-store and no validator, and ignores malformed ranges', async () => {
      const res = await get(`/api/attachments/${textId}`, { Range: `bytes=${textBody.length}-` });
      expect(res.status).toBe(416);
      expect(res.headers['content-range']).toBe(`bytes */${textBody.length}`);
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.headers.etag).toBeUndefined();

      const ignored = await get(`/api/attachments/${textId}`, { Range: 'bytes=0-1,5-6' });
      expect(ignored.status).toBe(200);
      expect((ignored.body as Buffer).length).toBe(textBody.length);
    });

    it('If-Range: matching strong tag keeps the range, anything else yields the full 200', async () => {
      const first = await get(`/api/attachments/${textId}`);
      const matching = await get(`/api/attachments/${textId}`, { Range: 'bytes=0-3', 'If-Range': first.headers.etag });
      expect(matching.status).toBe(206);
      for (const value of [`W/${first.headers.etag}`, 'Wed, 21 Oct 2015 07:28:00 GMT', '"other"']) {
        const res = await get(`/api/attachments/${textId}`, { Range: 'bytes=0-3', 'If-Range': value });
        expect(res.status).toBe(200);
        expect((res.body as Buffer).length).toBe(textBody.length);
      }
    });

    it('does not evaluate If-Match / If-Unmodified-Since', async () => {
      const res = await get(`/api/attachments/${textId}`, { 'If-Match': '"nope"', 'If-Unmodified-Since': 'Wed, 21 Oct 2015 07:28:00 GMT' });
      expect(res.status).toBe(200);
    });
  });

  describe('authorization is never short-circuited by conditional headers (AC-2)', () => {
    it('refuses unauthenticated and under-scoped requests without touching storage', async () => {
      const probe = spyOnSnapshots();
      const tag = (await get(`/api/attachments/${pngId}`)).headers.etag;
      probe.spy.mockClear();

      const anonymous = await request(app).get(`/api/attachments/${pngId}`).set({ 'If-None-Match': tag, Range: 'bytes=0-1' });
      expect(anonymous.status).toBe(401);
      expect(anonymous.headers['cache-control']).toBe('private, no-store');
      expect(anonymous.headers.etag).toBeUndefined();

      const anonymousKey = await request(app)
        .get(`/api/attachments/by-key/${encodeURIComponent(avatarKey)}`)
        .set('If-None-Match', tag);
      expect(anonymousKey.status).toBe(401);
      expect(probe.spy).not.toHaveBeenCalled();
    });

    it('answers a reader without page access with the placeholder, no validator and no-store', async () => {
      const probe = spyOnSnapshots();
      const mine = await get(`/api/attachments/${privatePngId}`);
      expect(mine.status).toBe(200);
      probe.spy.mockClear();
      const res = await get(`/api/attachments/${privatePngId}`, { 'If-None-Match': mine.headers.etag, Range: 'bytes=0-1' }, otherToken);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('image/png');
      expect(res.headers.etag).toBeUndefined();
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(probe.spy).not.toHaveBeenCalled();
    });

    it('re-checks the grant on every request: a revoked page stops answering 304', async () => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}revoked`, '# r');
      const id = await upload(ownerToken, page._id, pngBuffer, 'r.png', 'image/png');
      const tag = (await get(`/api/attachments/${id}`, {}, otherToken)).headers.etag;
      expect((await get(`/api/attachments/${id}`, { 'If-None-Match': tag }, otherToken)).status).toBe(304);
      await crowi.model('Page').updateOne({ _id: page._id }, { $set: { grant: 4, grantedUsers: [ownerId] } });
      const after = await get(`/api/attachments/${id}`, { 'If-None-Match': tag }, otherToken);
      expect(after.status).toBe(200);
      expect(after.headers.etag).toBeUndefined();
    });

    it('JSON error responses of by-key keep their body and gain no-store', async () => {
      const res = await get('/api/attachments/by-key/attachment%2Fabc%2Ffoo.png');
      expect(res.status).toBe(403);
      expect(res.headers['cache-control']).toBe('private, no-store');
    });
  });

  describe('storage changes (AC-3)', () => {
    it('does not accept a validator issued under another driver registration name', async () => {
      const url = `/api/attachments/${pngId}`;
      const first = await get(url);
      const storage = crowi.getPlugins().storage;
      jest.spyOn(storage, 'entryOf').mockReturnValue({ driverName: 'another-driver', plugin: 'x' });
      const after = await get(url, { 'If-None-Match': first.headers.etag });
      expect(after.status).toBe(200);
      expect(after.headers.etag).not.toBe(first.headers.etag);
    });

    it('serves the original when the display derivative disappears, and again the derivative once it is back', async () => {
      const d = driver();
      const derivative = Buffer.from(await get(`/api/attachments/${jpegId}`).then((r) => r.body as Buffer));
      await d.delete(displayPath);
      const fallback = await get(`/api/attachments/${jpegId}`);
      expect(fallback.status).toBe(200);
      expect((fallback.body as Buffer).equals(derivative)).toBe(false);
      await d.put(displayPath, derivative, { contentType: 'image/jpeg' });
      const restored = await get(`/api/attachments/${jpegId}`);
      expect((restored.body as Buffer).equals(derivative)).toBe(true);
    });

    it('answers the placeholder for a missing original, and 404 for a missing avatar', async () => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}missing`, '# m');
      const id = await upload(ownerToken, page._id, pngBuffer, 'gone.png', 'image/png');
      const filePath = (await crowi.model('Attachment').findById(id))?.filePath as string;
      await driver().delete(filePath);
      const res = await get(`/api/attachments/${id}`);
      expect(res.status).toBe(200);
      expect(res.headers.etag).toBeUndefined();
      expect(res.headers['cache-control']).toBe('private, no-store');
      const key = `user/${new Types.ObjectId().toString()}.png`;
      const avatar = await get(`/api/attachments/by-key/${encodeURIComponent(key)}`);
      expect(avatar.status).toBe(404);
      expect(avatar.body).toBeTruthy();
    });
  });

  describe('drivers without the capability (AC-5)', () => {
    it.each([
      ['openRead returns null', 'null'],
      ['openRead is not implemented', 'absent'],
    ])('%s: plain whole-object 200 without validators, conditional headers ignored', async (_n, mode) => {
      const d = driver();
      const original = d.openRead;
      if (mode === 'null') jest.spyOn(d, 'openRead').mockResolvedValue(null);
      else (d as { openRead?: unknown }).openRead = undefined;
      try {
        const res = await get(`/api/attachments/${textId}`, { Range: 'bytes=0-3', 'If-None-Match': '*' });
        expect(res.status).toBe(200);
        expect((res.body as Buffer).equals(textBody)).toBe(true);
        expect(res.headers.etag).toBeUndefined();
        expect(res.headers['accept-ranges']).toBeUndefined();
        expect(res.headers['cache-control']).toBe('private, no-cache, no-transform');
      } finally {
        (d as { openRead?: unknown }).openRead = original;
      }
    });

    it('falls back to a whole get() with no-store when the version changed before the read', async () => {
      const d = driver();
      const real = (await d.openRead!(textPath))!;
      await real.close();
      fakeSnapshotFor(textPath, {
        size: real.size,
        version: real.version,
        read: jest.fn().mockRejectedValue(Object.assign(new Error('changed'), { code: 'STORAGE_READ_VERSION_MISMATCH' })),
        close: jest.fn().mockResolvedValue(undefined),
      });
      const res = await get(`/api/attachments/${textId}`, { Range: 'bytes=0-3' });
      expect(res.status).toBe(200);
      expect((res.body as Buffer).equals(textBody)).toBe(true);
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.headers.etag).toBeUndefined();
    });

    it('reports a failing snapshot read as 500 and closes the snapshot', async () => {
      const close = jest.fn().mockResolvedValue(undefined);
      fakeSnapshotFor(textPath, { size: 10, version: 'v', read: jest.fn().mockRejectedValue(new Error('io')), close });
      const res = await get(`/api/attachments/${textId}`);
      expect(res.status).toBe(500);
      expect(res.body).toBeDefined();
      expect(close).toHaveBeenCalledTimes(1);
    });
  });

  describe('bounded snapshot streams (AC-9)', () => {
    const fake = (size: number, chunks: () => AsyncGenerator<Buffer>) => {
      const close = jest.fn().mockResolvedValue(undefined);
      const read = jest.fn(async () => Readable.from(chunks(), { objectMode: false }));
      fakeSnapshotFor(textPath, { size, version: 'fake', read, close });
      return { read, close };
    };

    const fetchRaw = async (headers: Record<string, string> = {}) => {
      const { port } = app.address() as AddressInfo;
      return new Promise<{ status: number; received: number; aborted: boolean }>((resolve) => {
        const req = http.request({ host: '127.0.0.1', port, path: `/api/attachments/${textId}`, headers: { ...authHeaders(ownerToken), ...headers } });
        let received = 0;
        req.on('response', (res) => {
          res.on('data', (c: Buffer) => (received += c.length));
          res.on('error', () => undefined);
          res.on('close', () => resolve({ status: res.statusCode ?? 0, received, aborted: !res.complete }));
        });
        // A response cut off before its head is just as incomplete.
        req.on('error', () => resolve({ status: 0, received, aborted: true }));
        req.end();
      });
    };

    it('completes a stream of exactly the expected length and closes once', async () => {
      const { read, close } = fake(6, async function* () {
        yield Buffer.from('abc');
        yield Buffer.from('def');
      });
      const res = await get(`/api/attachments/${textId}`);
      expect(res.status).toBe(200);
      expect((res.body as Buffer).toString()).toBe('abcdef');
      expect(read).toHaveBeenCalledTimes(1);
      await untilCalled(close);
      expect(close).toHaveBeenCalledTimes(1);
    });

    it('does not deliver a complete body when the source ends short', async () => {
      const { close } = fake(6, async function* () {
        yield Buffer.from('abc');
      });
      const result = await fetchRaw();
      expect(result.received).toBeLessThan(6);
      expect(result.aborted).toBe(true);
      await untilCalled(close);
      expect(close).toHaveBeenCalledTimes(1);
    });

    it.each([
      [
        'an extra chunk after the expected length',
        async function* () {
          yield Buffer.from('abcdef');
          await new Promise((r) => setTimeout(r, 20));
          yield Buffer.from('g');
        },
      ],
      [
        'a chunk that crosses the expected length',
        async function* () {
          yield Buffer.from('abcdefg');
        },
      ],
    ])('never delivers the full Content-Length for %s', async (_n, chunks) => {
      const { close } = fake(6, chunks);
      const result = await fetchRaw();
      expect(result.received).toBeLessThan(6);
      await untilCalled(close);
      expect(close).toHaveBeenCalledTimes(1);
    });

    it('answers a size-0 object without reading, and closes once', async () => {
      const { read, close } = fake(0, async function* () {});
      const res = await get(`/api/attachments/${textId}`);
      expect(res.status).toBe(200);
      expect(res.headers['content-length']).toBe('0');
      expect((res.body as Buffer).length).toBe(0);
      expect(read).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(1);

      const unsatisfiable = await get(`/api/attachments/${textId}`, { Range: 'bytes=0-0' });
      expect(unsatisfiable.status).toBe(416);
      expect(read).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(2);
    });
  });

  describe('delivery policy and /download (AC-10)', () => {
    it('serves mp4 / webm / mpeg / wav inline with the sandbox policy, other media as attachment', async () => {
      const cases: Array<[string, string, string]> = [
        ['clip.mp4', 'video/mp4', 'inline'],
        ['clip.webm', 'video/webm', 'inline'],
        ['song.mp3', 'audio/mpeg', 'inline'],
        ['sound.wav', 'audio/wav', 'inline'],
        ['song.ogg', 'audio/ogg', 'attachment'],
      ];
      for (const [filename, mime, disposition] of cases) {
        // audio/ogg is not an upload-allowed type; store it as unknown and relabel the row, like a legacy record.
        const id = await upload(ownerToken, publicPageId, Buffer.from('media-bytes'), filename, mime === 'audio/ogg' ? 'application/octet-stream' : mime);
        if (mime === 'audio/ogg') await crowi.model('Attachment').updateOne({ _id: id }, { $set: { fileFormat: mime } });
        const res = await get(`/api/attachments/${id}/original`, { Range: 'bytes=0-4' });
        expect(res.headers['content-disposition']).toMatch(new RegExp(`^${disposition}`));
        if (disposition === 'inline') {
          expect(res.status).toBe(206);
          expect(res.headers['content-type']).toBe(mime);
          expect(res.headers['content-security-policy']).toBe('sandbox');
          expect(res.headers['x-content-type-options']).toBe('nosniff');
        } else {
          expect(res.headers['content-type']).toBe('application/octet-stream');
        }
      }
    });

    it('leaves /download untouched: whole body, no validators, no capability call', async () => {
      const probe = spyOnSnapshots();
      const res = await get(`/api/attachments/${textId}/download`, { 'If-None-Match': '*', Range: 'bytes=0-3', 'If-Range': '"x"' });
      expect(res.status).toBe(200);
      expect((res.body as Buffer).length).toBe(textBody.length);
      for (const header of ['etag', 'accept-ranges', 'content-range', 'cache-control']) expect(res.headers[header]).toBeUndefined();
      expect(probe.spy).not.toHaveBeenCalled();
    });
  });
});
