import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { Types } from 'mongoose';
import { ARTIFACT_MIN_MAX_BYTES, EMBEDDED_ARTIFACT_MAX_BYTES } from 'src/artifact/constants';
import * as embeddedIngest from 'src/artifact/embedded-ingest';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { enableArtifactDelivery, uploadAttachment } from 'src/test/embedded-artifact-helpers';
import { app, crowi } from 'src/test/setup';
import { bearerAuthHeaders, createPageViaApi, createTestUser } from 'src/test/test-helpers';
import { createAttachmentUploadTokenUtil } from 'src/util/attachment-upload-token';
import request from 'supertest';

const PATH_PREFIX = '/hono-attachment-embedded-upload-test/';
const FRAGMENT = '<button type="button">press</button>';
const EXTERNAL_SCRIPT = '<script src="https://evil.example/x.js"></script>';

const asBuffer = (res: NodeJS.ReadableStream, done: (err: Error | null, body: Buffer) => void) => {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer) => chunks.push(chunk));
  res.on('end', () => done(null, Buffer.concat(chunks)));
};

/** A complete document of exactly `bytes` bytes. */
const documentOfSize = (bytes: number): string => {
  const head = '<!doctype html><html><head><meta charset="utf-8"></head><body>';
  const tail = '</body></html>';
  return `${head}${'a'.repeat(bytes - head.length - tail.length)}${tail}`;
};

describe('artifact attachment upload (Hono)', () => {
  let token: string;
  let otherToken: string;
  let configSnapshot: ConfigRow[];
  let originalTmpDir: string;
  let tmpDir: string;
  let pageCounter = 0;

  const newPage = (owner = token, grant?: number) => createPageViaApi(owner, `${PATH_PREFIX}page-${++pageCounter}`, '# host', grant);
  const rows = (pageId: string) =>
    crowi
      .model('Attachment')
      .find({ page: new Types.ObjectId(pageId) })
      .lean();

  const begin = (pageId: string, content: string | Buffer, extra: Record<string, unknown> = { artifact: true }, auth = token) =>
    request(app)
      .post(`/api/pages/${pageId}/attachment-uploads`)
      .set(bearerAuthHeaders(auth))
      .send({ filename: 'widget.html', size_bytes: Buffer.byteLength(content), ...extra });
  const put = (uploadUrl: string, content: string | Buffer) =>
    request(app).put(new URL(uploadUrl).pathname).set('Content-Type', 'application/octet-stream').send(Buffer.from(content));

  const storagePut = () => {
    const driver = crowi.getPlugins().active.storage;
    if (!driver) throw new Error('no storage driver');
    return jest.spyOn(driver, 'put');
  };

  /** The rejected tmp file is unlinked without being awaited by the response. */
  const expectNoTmpFiles = async () => {
    const deadline = Date.now() + 2_000;
    for (;;) {
      const left = await fs.readdir(tmpDir);
      if (left.length === 0) return;
      if (Date.now() > deadline) expect(left).toEqual([]);
      await new Promise((resolve) => setImmediate(resolve));
    }
  };

  beforeAll(async () => {
    configSnapshot = await snapshotCrowiConfig(crowi);
    token = (await createTestUser({ name: 'Embed Upload Owner', username: 'embedUploadOwner', email: 'embed-upload-owner@example.com' })).accessToken;
    otherToken = (await createTestUser({ name: 'Embed Upload Other', username: 'embedUploadOther', email: 'embed-upload-other@example.com' })).accessToken;
  });

  beforeEach(async () => {
    originalTmpDir = crowi.tmpDir;
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crowi-embedded-upload-'));
    crowi.tmpDir = tmpDir;
    await enableArtifactDelivery();
  });

  afterEach(async () => {
    crowi.tmpDir = originalTmpDir;
    await fs.rm(tmpDir, { recursive: true, force: true });
    await restoreCrowiConfig(crowi, configSnapshot);
  });

  afterAll(async () => {
    const pages = await crowi
      .model('Page')
      .find({ path: { $regex: `^${PATH_PREFIX}` } })
      .select('_id')
      .lean();
    const ids = pages.map((p: { _id: Types.ObjectId }) => p._id);
    await Promise.all([
      crowi.model('Attachment').deleteMany({ page: { $in: ids } }),
      crowi.model('Page').deleteMany({ _id: { $in: ids } }),
      crowi.model('Revision').deleteMany({ path: { $regex: `^${PATH_PREFIX}` } }),
    ]);
  });

  it('AC-1: a multipart artifact upload stores the wrapped, normalized bytes and answers with the embed line', async () => {
    const page = await newPage();
    const res = await uploadAttachment(token, page._id, FRAGMENT, { filename: 'my [widget].html' });
    expect(res.status).toBe(200);
    const id = res.body.attachment._id;
    expect(res.body.markdown).toBe(`[my \\[widget\\].html](/api/attachments/${id}#crowi-artifact)`);

    const [row] = await rows(page._id);
    expect(row.artifact.ingestedAt).toBeInstanceOf(Date);
    expect(row.fileFormat).toBe('text/html');

    const download = await request(app).get(`/api/attachments/${id}/download`).set(bearerAuthHeaders(token)).buffer(true);
    const stored = Buffer.isBuffer(download.body) ? download.body.toString('utf8') : download.text;
    expect(stored).toContain(`<body>${FRAGMENT}</body>`);
    expect(stored).toContain('crowi-artifact-style-digests-v1');
    expect(row.fileSize).toBe(Buffer.byteLength(stored));
  });

  it('AC-4: an ingest violation is 422 on both upload paths, and leaves no row, storage object or tmp file', async () => {
    const page = await newPage();
    const putSpy = storagePut();

    const multipart = await uploadAttachment(token, page._id, EXTERNAL_SCRIPT);
    const issued = await begin(page._id, EXTERNAL_SCRIPT);
    expect(issued.status).toBe(200);
    const signed = await put(issued.body.upload_url, EXTERNAL_SCRIPT);

    for (const res of [multipart, signed]) {
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('ARTIFACT_WRITE_REJECTED');
      expect(res.body.error.ruleId).toMatch(/^AI-R/);
      expect(typeof res.body.error.reason).toBe('string');
      expect(typeof res.body.error.target).toBe('string');
    }
    expect(await rows(page._id)).toEqual([]);
    expect(putSpy).not.toHaveBeenCalled();
    await expectNoTmpFiles();
  });

  it('AC-4: bytes that are not UTF-8 are 422 HTML_PARSE_ERROR', async () => {
    const page = await newPage();
    const res = await uploadAttachment(token, page._id, Buffer.from([0x3c, 0x70, 0x3e, 0xff]));
    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({ ruleId: 'AI-R03', reason: 'HTML_PARSE_ERROR' });
  });

  it('AC-5: every size limit answers 422 BODY_TOO_LARGE without storing anything', async () => {
    const page = await newPage();
    const putSpy = storagePut();
    const tooLarge = documentOfSize(EMBEDDED_ARTIFACT_MAX_BYTES + 1);

    const declared = await begin(page._id, tooLarge);
    const multipart = await uploadAttachment(token, page._id, tooLarge);
    // Within the limit as sent, over it once the digest markers are added.
    const normalized = await uploadAttachment(token, page._id, documentOfSize(EMBEDDED_ARTIFACT_MAX_BYTES));

    const content = documentOfSize(ARTIFACT_MIN_MAX_BYTES + 100);
    const issued = await begin(page._id, content);
    expect(issued.status).toBe(200);
    await enableArtifactDelivery(ARTIFACT_MIN_MAX_BYTES);
    const ingestSpy = jest.spyOn(embeddedIngest, 'ingestEmbeddedArtifactFile');
    const lowered = await put(issued.body.upload_url, content);

    for (const res of [declared, multipart, normalized, lowered]) {
      expect(res.status).toBe(422);
      expect(res.body.error.reason).toBe('BODY_TOO_LARGE');
    }
    expect(ingestSpy).not.toHaveBeenCalled();
    expect(await rows(page._id)).toEqual([]);
    expect(putSpy).not.toHaveBeenCalled();
    await expectNoTmpFiles();
  });

  it('AC-6: without delivery configured an artifact upload is 422 AI-D03, and a plain HTML upload is stored as before', async () => {
    const page = await newPage();
    jest.spyOn(crowi, 'getArtifactDeliveryEnv').mockReturnValue({ artifactOrigin: null, crowiOrigin: null });

    for (const res of [await uploadAttachment(token, page._id, FRAGMENT), await begin(page._id, FRAGMENT)]) {
      expect(res.status).toBe(422);
      expect(res.body.error).toMatchObject({ ruleId: 'AI-D03', reason: 'ARTIFACT_DELIVERY_NOT_CONFIGURED' });
    }

    const plain = await uploadAttachment(token, page._id, EXTERNAL_SCRIPT, { artifact: false });
    expect(plain.status).toBe(200);
    expect(plain.body.markdown).toBeUndefined();
    const [row, ...rest] = await rows(page._id);
    expect(rest).toEqual([]);
    expect(row.artifact).toBeUndefined();
    expect(row.fileSize).toBe(Buffer.byteLength(EXTERNAL_SCRIPT));
  });

  it('AC-7: declaring artifact for a non-HTML file is 400 ARTIFACT_MIME_INVALID and stores nothing', async () => {
    const page = await newPage();
    const multipart = await uploadAttachment(token, page._id, 'png', { filename: 'a.png', contentType: 'image/png' });
    const issued = await begin(page._id, 'png', { artifact: true, filename: 'a.png' });
    for (const res of [multipart, issued]) {
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('ARTIFACT_MIME_INVALID');
    }
    expect(await rows(page._id)).toEqual([]);
  });

  it('AC-8: the begin declaration travels in the token, and the PUT ingests and answers with the embed line', async () => {
    const page = await newPage();
    const issued = await begin(page._id, FRAGMENT);
    expect(issued.status).toBe(200);
    expect(issued.body.instructions).toContain('ARTIFACT_WRITE_REJECTED');
    expect(issued.body.instructions).toContain(`Maximum artifact size: ${EMBEDDED_ARTIFACT_MAX_BYTES} bytes.`);
    const claims = createAttachmentUploadTokenUtil().verifyUploadToken(new URL(issued.body.upload_url).pathname.split('/').pop() ?? '');
    expect(claims?.artifact).toBe(true);

    const res = await put(issued.body.upload_url, FRAGMENT);
    expect(res.status).toBe(201);
    expect(res.body.markdown).toBe(`[widget.html](/api/attachments/${res.body.attachment.id}#crowi-artifact)`);
    const [row] = await rows(page._id);
    expect(row.artifact.ingestedAt).toBeInstanceOf(Date);
    expect(row.fileSize).toBe(res.body.attachment.fileSize);
    expect(row.fileSize).toBeGreaterThan(Buffer.byteLength(FRAGMENT));
  });

  it('AC-8: a token without the claim is not ingested, and the PUT re-checks the delivery gate', async () => {
    const page = await newPage();
    const plain = await begin(page._id, EXTERNAL_SCRIPT, {});
    expect(plain.body.instructions).not.toContain('ARTIFACT_WRITE_REJECTED');
    const stored = await put(plain.body.upload_url, EXTERNAL_SCRIPT);
    expect(stored.status).toBe(201);
    expect(stored.body.markdown).toBe(`[widget.html](/api/attachments/${stored.body.attachment.id})`);
    expect((await rows(page._id))[0].artifact).toBeUndefined();

    const issued = await begin(page._id, FRAGMENT);
    jest.spyOn(crowi, 'getArtifactDeliveryEnv').mockReturnValue({ artifactOrigin: null, crowiOrigin: null });
    const refused = await put(issued.body.upload_url, FRAGMENT);
    expect(refused.status).toBe(422);
    expect(refused.body.error.ruleId).toBe('AI-D03');
    expect(await rows(page._id)).toHaveLength(1);
  });

  it('AC-9: without edit on the page the upload is the usual 404, before any ingest', async () => {
    const page = await newPage(otherToken, 4 /* GRANT_OWNER */);
    const ingestSpy = jest.spyOn(embeddedIngest, 'ingestEmbeddedArtifactFile');
    for (const res of [await uploadAttachment(token, page._id, FRAGMENT), await begin(page._id, FRAGMENT)]) {
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    }
    expect(ingestSpy).not.toHaveBeenCalled();
  });

  it('answers 500 UPLOAD_FAILED and removes the tmp file when ingest throws', async () => {
    const page = await newPage();
    jest.spyOn(embeddedIngest, 'ingestEmbeddedArtifactFile').mockRejectedValue(new Error('boom'));
    const multipart = await uploadAttachment(token, page._id, FRAGMENT);
    const issued = await begin(page._id, FRAGMENT);
    const signed = await put(issued.body.upload_url, FRAGMENT);
    for (const res of [multipart, signed]) {
      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('UPLOAD_FAILED');
    }
    expect(await rows(page._id)).toEqual([]);
    await expectNoTmpFiles();
  });

  describe('POST /pages/:pageId/embedded-artifacts', () => {
    const embed = (pageId: string, html: string, title = 'Widget', auth = token) =>
      request(app).post(`/api/pages/${pageId}/embedded-artifacts`).set(bearerAuthHeaders(auth)).send({ title, html });

    it('stores the same bytes as an artifact upload, with the title as the frame title', async () => {
      const page = await newPage();
      const res = await embed(page._id, FRAGMENT, 'Sales 2026/12 [draft]');
      expect(res.status).toBe(201);
      const { id, originalName } = res.body.attachment;
      expect(originalName).toBe('Sales 2026-12 [draft].html');
      expect(res.body.markdown).toBe(`[Sales 2026/12 \\[draft\\]](/api/attachments/${id}#crowi-artifact)`);

      const uploaded = await uploadAttachment(token, page._id, FRAGMENT);
      const stored = await rows(page._id);
      const row = stored.find((r) => String(r._id) === id);
      expect(row?.artifact.ingestedAt).toBeInstanceOf(Date);
      expect(row?.fileFormat).toBe('text/html');
      expect(row?.fileSize).toBe(uploaded.body.attachment.fileSize);
      const bytes = async (attachmentId: string) =>
        (await request(app).get(`/api/attachments/${attachmentId}/download`).set(bearerAuthHeaders(token)).buffer(true).parse(asBuffer)).body.toString('utf8');
      expect(await bytes(id)).toContain(FRAGMENT);
      expect(await bytes(id)).toBe(await bytes(uploaded.body.attachment._id));
      await expectNoTmpFiles();
    });

    it('refuses a rule violation and an oversized component, leaving nothing behind', async () => {
      const page = await newPage();
      const putSpy = storagePut();
      for (const html of [EXTERNAL_SCRIPT, documentOfSize(EMBEDDED_ARTIFACT_MAX_BYTES + 1)]) {
        const res = await embed(page._id, html);
        expect([res.status, res.body.error.code]).toEqual([422, 'ARTIFACT_WRITE_REJECTED']);
      }
      expect((await embed(page._id, FRAGMENT, 'two\nlines')).status).toBe(400);
      expect(await rows(page._id)).toEqual([]);
      expect(putSpy).not.toHaveBeenCalled();
      await expectNoTmpFiles();
    });

    it('refuses a request body far over the limit before reading it as JSON', async () => {
      const page = await newPage();
      const parse = jest.spyOn(JSON, 'parse');
      const res = await embed(page._id, 'x'.repeat(2 * 1024 * 1024));
      expect([res.status, res.body.error.code]).toEqual([413, 'FILE_TOO_LARGE']);
      expect(parse.mock.calls.some(([text]) => typeof text === 'string' && text.length > 2 * 1024 * 1024)).toBe(false);
      parse.mockRestore();
    });

    it('needs edit permission on the page and the attachments:write scope', async () => {
      const page = await newPage(token, 4);
      const hidden = await embed(page._id, FRAGMENT, 'Widget', otherToken);
      expect([hidden.status, hidden.body.error.code]).toEqual([404, 'PAGE_NOT_FOUND']);

      const owner = await crowi.model('User').findOne({ username: 'embedUploadOwner' });
      const PersonalAccessToken = crowi.model('PersonalAccessToken');
      const pat = PersonalAccessToken.generateToken();
      await PersonalAccessToken.create({ tokenHash: pat.tokenHash, userId: owner?._id, name: 'embed-pages-only', scopes: ['pages:write'] });
      expect((await embed(page._id, FRAGMENT, 'Widget', pat.token)).status).toBe(403);
      expect(await rows(page._id)).toEqual([]);
    });

    it('a storage failure is 500 and leaves no tmp file', async () => {
      const page = await newPage();
      storagePut().mockRejectedValueOnce(new Error('storage down'));
      const res = await embed(page._id, FRAGMENT);
      expect([res.status, res.body.error.code]).toEqual([500, 'UPLOAD_FAILED']);
      expect(await rows(page._id)).toEqual([]);
      await expectNoTmpFiles();
    });
  });
});
