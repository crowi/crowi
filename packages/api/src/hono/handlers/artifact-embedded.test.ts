import { Types } from 'mongoose';
import { EMBEDDED_ARTIFACT_MAX_BYTES } from 'src/artifact/constants';
import { mintArtifactToken, resolveArtifactTokenKey } from 'src/artifact/delivery';
import { mintArtifactEmbeddedToken, resolveArtifactEmbeddedTokenKey } from 'src/artifact/embedded-token';
import { ARTIFACT_FRAME_BRIDGE_SCRIPT, ARTIFACT_NAVIGATION_GUARD_SCRIPT } from 'src/artifact/frame-bridge';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { ARTIFACT_ORIGIN, enableArtifactDelivery, uploadAttachment } from 'src/test/embedded-artifact-helpers';
import { app, crowi } from 'src/test/setup';
import { bearerAuthHeaders, createPageViaApi, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import request from 'supertest';

const PATH_PREFIX = '/hono-artifact-embedded-test/';
const MISSING_ID = '000000000000000000000001';

describe('embedded artifact mint and delivery routes (Hono)', () => {
  let ownerToken: string;
  let ownerId: string;
  let otherToken: string;
  let otherId: string;
  let scopedUser: Awaited<ReturnType<typeof createTestUser>>['user'];
  let configSnapshot: ConfigRow[];
  let pageId: string;
  let otherPageId: string;
  let attachmentId: string;
  /** The stored (normalized) bytes of `attachmentId`. */
  let storedHtml: string;
  let counter = 0;

  const newPage = async () => (await createPageViaApi(ownerToken, `${PATH_PREFIX}page-${++counter}`, '# host'))._id;
  const upload = async (page: string, artifact = true, content = '<p>embedded</p>'): Promise<string> => {
    const res = await uploadAttachment(ownerToken, page, content, { artifact });
    expect(res.status).toBe(200);
    return res.body.attachment._id;
  };
  const mint = (page: string, body: Record<string, unknown>, token = ownerToken) =>
    request(app).post(`/api/pages/${page}/embedded-artifact-url`).set(bearerAuthHeaders(token)).send(body);
  const serveToken = (page: string, attachment: string, user = ownerId, e = Date.now() + 60_000) =>
    mintArtifactEmbeddedToken(resolveArtifactEmbeddedTokenKey(), { p: page, a: attachment, u: user, e });
  const serve = (page: string, attachment: string, token = serveToken(page, attachment)) =>
    request(app).get(`/api/artifact/${page}/attachments/${attachment}?t=${token}`);
  const setRow = (id: string, update: Record<string, unknown>) => crowi.model('Attachment').collection.updateOne({ _id: new Types.ObjectId(id) }, update);

  const expectFixedNotFound = (res: request.Response) => {
    expect(res.status).toBe(404);
    expect(res.text).toBe('Not found.');
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
  };

  beforeAll(async () => {
    configSnapshot = await snapshotCrowiConfig(crowi);
    const owner = await createTestUser({ name: 'Embed Owner', username: 'embedOwner', email: 'embed-owner@example.com' });
    const other = await createTestUser({ name: 'Embed Other', username: 'embedOther', email: 'embed-other@example.com' });
    ownerToken = owner.accessToken;
    ownerId = String(owner.user._id);
    otherToken = other.accessToken;
    otherId = String(other.user._id);
    scopedUser = other.user;

    await enableArtifactDelivery();
    pageId = await newPage();
    otherPageId = await newPage();
    attachmentId = await upload(pageId);
    const download = await request(app).get(`/api/attachments/${attachmentId}/download`).set(bearerAuthHeaders(ownerToken)).buffer(true);
    storedHtml = Buffer.isBuffer(download.body) ? download.body.toString('utf8') : download.text;
  });

  beforeEach(() => enableArtifactDelivery());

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
    await restoreCrowiConfig(crowi, configSnapshot);
  });

  describe('POST /api/pages/:id/embedded-artifact-url', () => {
    it('AC-14: mints a URL on the artifact origin that the delivery route serves', async () => {
      const before = Date.now();
      const res = await mint(pageId, { attachmentId });
      expect(res.status).toBe(200);
      const url = new URL(res.body.url);
      expect(url.origin).toBe(ARTIFACT_ORIGIN);
      expect(url.pathname).toBe(`/api/artifact/${pageId}/attachments/${attachmentId}`);
      expect(Date.parse(res.body.expiresAt) - before).toBeGreaterThanOrEqual(59_000);
      expect((await request(app).get(`${url.pathname}${url.search}`)).status).toBe(200);
    });

    it('AC-15: 404 PAGE_NOT_FOUND for a user who cannot read the host page', async () => {
      const hidden = (await createPageViaApi(ownerToken, `${PATH_PREFIX}owner-only`, '# x', 4 /* GRANT_OWNER */))._id;
      const id = await upload(hidden);
      const res = await mint(hidden, { attachmentId: id }, otherToken);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('AC-16: every attachment-side reason is the same 404 ATTACHMENT_NOT_FOUND', async () => {
      const foreign = await upload(otherPageId);
      const notIngested = await upload(pageId, false);
      const wrongType = await upload(pageId);
      await setRow(wrongType, { $set: { fileFormat: 'text/plain' } });
      const empty = await upload(pageId);
      await setRow(empty, { $set: { fileSize: 0 } });
      const oversized = await upload(pageId);
      await setRow(oversized, { $set: { fileSize: EMBEDDED_ARTIFACT_MAX_BYTES + 1 } });

      const responses = [];
      for (const id of [foreign, notIngested, MISSING_ID, wrongType, empty, oversized]) responses.push(await mint(pageId, { attachmentId: id }));
      for (const res of responses) {
        expect(res.status).toBe(404);
        expect(res.body).toEqual(responses[0].body);
      }
      expect(responses[0].body.error.code).toBe('ATTACHMENT_NOT_FOUND');
    });

    it.each([
      ['uppercase', { attachmentId: 'ABCDEFABCDEFABCDEFABCDEF' }],
      ['23 characters', { attachmentId: 'a'.repeat(23) }],
      ['not hex', { attachmentId: 'z'.repeat(24) }],
      ['missing', {}],
      ['an extra key', { attachmentId: MISSING_ID, revisionId: MISSING_ID }],
    ])('AC-16: 400 VALIDATION_ERROR for an attachmentId that is %s', async (_name, body) => {
      const res = await mint(pageId, body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('AC-17: 422 when delivery is not configured', async () => {
      jest.spyOn(crowi, 'getArtifactDeliveryEnv').mockReturnValue({ artifactOrigin: null, crowiOrigin: null });
      const res = await mint(pageId, { attachmentId });
      expect(res.status).toBe(422);
      expect(res.body.error).toMatchObject({ code: 'ARTIFACT_URL_UNAVAILABLE', reason: 'ARTIFACT_DELIVERY_NOT_CONFIGURED' });
    });

    it('AC-18: 401 without credentials, 403 without attachments:read', async () => {
      const anonymous = await request(app).post(`/api/pages/${pageId}/embedded-artifact-url`).send({ attachmentId });
      expect(anonymous.status).toBe(401);
      const scoped = createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user: scopedUser, scopes: ['pages:read'], clientId: 'crowi-cli' });
      const res = await mint(pageId, { attachmentId }, scoped);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('INSUFFICIENT_SCOPE');
    });
  });

  describe('GET /api/artifact/:pageId/attachments/:attachmentId', () => {
    it('AC-19: serves the document with the artifact headers, navigation guard and frame bridge', async () => {
      const res = await serve(pageId, attachmentId);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['x-dns-prefetch-control']).toBe('off');
      expect(res.headers['cache-control']).toBe('no-store');
      for (const directive of ["default-src 'none'", "connect-src 'none'", 'sandbox allow-scripts', 'frame-ancestors']) {
        expect(res.headers['content-security-policy']).toContain(directive);
      }
      expect(res.text).toContain('<p>embedded</p>');
      expect(res.text).toContain(ARTIFACT_NAVIGATION_GUARD_SCRIPT);
      expect(res.text).toContain(ARTIFACT_FRAME_BRIDGE_SCRIPT);
    });

    it('AC-20: a missing, expired or mismatched token gets the fixed 404', async () => {
      expectFixedNotFound(await request(app).get(`/api/artifact/${pageId}/attachments/${attachmentId}`));
      expectFixedNotFound(await serve(pageId, attachmentId, 'not-a-token'));
      expectFixedNotFound(await serve(pageId, attachmentId, serveToken(pageId, attachmentId, ownerId, Date.now() - 1)));
      expectFixedNotFound(await serve(pageId, attachmentId, serveToken(pageId, MISSING_ID)));
      expectFixedNotFound(await serve(pageId, attachmentId, serveToken(otherPageId, attachmentId)));
    });

    it('AC-20: a token holder who lost read on the host page gets the fixed 404', async () => {
      const page = await newPage();
      const id = await upload(page);
      const token = serveToken(page, id, otherId);
      expect((await serve(page, id, token)).status).toBe(200);
      await crowi.model('Page').updateOne({ _id: page }, { $set: { grant: 4, grantedUsers: [new Types.ObjectId(ownerId)] } });
      expectFixedNotFound(await serve(page, id, token));
    });

    it('AC-20: another page, a not-ingested, unknown or vanished file, and disabled delivery all get the fixed 404', async () => {
      expectFixedNotFound(await serve(otherPageId, attachmentId));
      expectFixedNotFound(await serve(pageId, await upload(pageId, false)));
      expectFixedNotFound(await serve(pageId, MISSING_ID));

      const vanished = await upload(pageId, true, '<p>vanished</p>');
      const row = await crowi.model('Attachment').findById(vanished);
      await crowi.getPlugins().active.storage?.delete(row?.filePath ?? '');
      expectFixedNotFound(await serve(pageId, vanished));

      jest.spyOn(crowi, 'getArtifactDeliveryEnv').mockReturnValue({ artifactOrigin: null, crowiOrigin: null });
      expectFixedNotFound(await serve(pageId, attachmentId));
    });

    it('AC-21: valid digest markers in the file do not make a row without `artifact` deliverable', async () => {
      const id = await upload(pageId, false, storedHtml);
      expect((await mint(pageId, { attachmentId: id })).status).toBe(404);
      expectFixedNotFound(await serve(pageId, id));
    });

    it('AC-22: neither artifact delivery route accepts the other route’s token or path', async () => {
      const claims = { u: ownerId, e: Date.now() + 60_000 };
      const pageToken = mintArtifactToken(resolveArtifactTokenKey(), { p: pageId, r: attachmentId, ...claims });
      expectFixedNotFound(await serve(pageId, attachmentId, pageToken));
      expectFixedNotFound(await request(app).get(`/api/artifact/${pageId}/${attachmentId}?t=${serveToken(pageId, attachmentId)}`));
    });
  });
});
