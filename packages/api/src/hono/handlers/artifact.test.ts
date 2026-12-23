import { Types } from 'mongoose';
import Debug from 'debug';
import { DEFAULT_ARTIFACT_MAX_BYTES } from 'src/artifact/constants';
import { resolveArtifactTokenKey, verifyArtifactToken } from 'src/artifact/delivery';
import { ingestHtmlArtifact } from 'src/artifact/ingest';
import * as artifactPolicy from 'src/artifact/policy';
import { STATUS_DRAFT, STATUS_RENAMING } from 'src/models/page';
import { validArtifactHtml } from 'src/test/artifact-fixtures';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { captureNativeCalls } from 'src/test/authorization-fixtures';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createPageViaApi, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import request from 'supertest';
import { pushRevisionForTest } from 'src/test/page-write-helpers';
import * as revisionReachability from 'src/service/page-access/revision-reachability';

describe('POST /api/pages/:id/artifact-url (Hono)', () => {
  const PATH_PREFIX = '/hono-artifact-url-test/';
  let Page;
  let Revision;
  let accessToken: string;
  let userId: string;
  let user;
  let otherAccessToken: string;
  let configSnapshot: ConfigRow[];

  beforeAll(async () => {
    Page = crowi.model('Page');
    Revision = crowi.model('Revision');
    configSnapshot = await snapshotCrowiConfig(crowi);

    const [owner, other] = await Promise.all([
      createTestUser({ name: 'Artifact URL Test', username: 'artifactUrlTester', email: 'artifact-url-tester@example.com' }),
      createTestUser({ name: 'Artifact URL Other', username: 'artifactUrlOther', email: 'artifact-url-other@example.com' }),
    ]);
    accessToken = owner.accessToken;
    user = owner.user;
    userId = String(owner.user._id);
    otherAccessToken = other.accessToken;
  });

  afterAll(() => restoreCrowiConfig(crowi, configSnapshot));

  afterEach(async () => {
    await Promise.all([Page.deleteMany({ path: { $regex: `^${PATH_PREFIX}` } }), Revision.deleteMany({ path: { $regex: `^${PATH_PREFIX}` } })]);
    await restoreCrowiConfig(crowi, configSnapshot);
  });

  /** Mode A (separate-origin) — the "delivery is configured" baseline most tests need. */
  const enableArtifactDelivery = () => {
    jest.spyOn(crowi, 'getArtifactDeliveryEnv').mockReturnValue({ artifactOrigin: 'https://artifacts.test', crowiOrigin: 'http://localhost:13001' });
  };

  const ingestedBody = async (html: string): Promise<string> => {
    const result = await ingestHtmlArtifact(html, { source: 'stored-revision', allowWebFonts: false, maxBytes: DEFAULT_ARTIFACT_MAX_BYTES });
    if (!result.ok) throw new Error('fixture unexpectedly rejected by ingestHtmlArtifact');
    return Buffer.from(result.bytes).toString('utf8');
  };

  const createArtifactPage = async (path: string, body: string) => {
    const page = await Page.create({ path, creator: userId, lastUpdateUser: userId });
    const artifactPreWrite = { ok: true as const, body };
    const newRevision = await Revision.prepareRevision(page, body, user, { contentType: 'artifact', artifactPreWrite });
    return pushRevisionForTest(page, newRevision, user);
  };

  /** Runs `run()` while capturing every `debug('crowi:hono:handlers:artifact', ...)` call as one joined string. */
  const captureDebugLog = async <T>(run: () => Promise<T>): Promise<{ res: T; logged: string }> => {
    const previousNamespaces = Debug.disable();
    const originalLog = Debug.log;
    const calls: unknown[][] = [];
    Debug.log = (...args: unknown[]) => {
      calls.push(args);
    };
    Debug.enable('crowi:hono:handlers:artifact');
    let res: T;
    try {
      res = await run();
    } finally {
      Debug.log = originalLog;
      Debug.enable(previousNamespaces);
    }
    const logged = calls.map((callArgs) => callArgs.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')).join('\n');
    return { res, logged };
  };

  const insufficientScopeHeaders = async () => {
    const scoped = await createTestUser({
      name: 'Artifact URL Scope',
      username: `artifactUrlScope${Date.now()}`,
      email: `artifact-url-scope-${Date.now()}@example.com`,
    });
    const oauthToken = createJwtUtil(crowi).signOauthAccessToken({
      apiCredentialVersion: 1,
      user: scoped.user,
      scopes: ['attachments:read'],
      clientId: 'crowi-cli',
    });
    return authHeaders(oauthToken);
  };

  test('401 when unauthenticated', async () => {
    const res = await request(app).post('/api/pages/000000000000000000000000/artifact-url').send({});
    expect(res.status).toBe(401);
  });

  test('200 for a pages:read PAT, resolving its credential once', async () => {
    enableArtifactDelivery();
    const page = await createArtifactPage(`${PATH_PREFIX}pat-url`, await ingestedBody(validArtifactHtml()));
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const { token, tokenHash } = PersonalAccessToken.generateToken();
    const pat = await PersonalAccessToken.create({ tokenHash, userId: user._id, name: `artifact-url-${Date.now()}`, scopes: ['pages:read'] });
    const lookup = jest.spyOn(PersonalAccessToken, 'findActiveByHash');
    const native = captureNativeCalls(['updateOne']);
    try {
      const res = await request(app).post(`/api/pages/${page._id}/artifact-url`).set(authHeaders(token)).send({});
      expect(res.status).toBe(200);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(native.calls.filter((call) => call.collection === 'personalaccesstokens' && JSON.stringify(call.args[0]).includes(String(pat._id)))).toHaveLength(
        1,
      );
    } finally {
      native.restore();
      lookup.mockRestore();
      await PersonalAccessToken.deleteOne({ _id: pat._id });
    }
  });

  test('403 INSUFFICIENT_SCOPE for a token lacking pages:read', async () => {
    // The scope guard runs BEFORE the page/revision lookup, so it rejects
    // even a nonexistent page id — no need to seed a page.
    const res = await request(app)
      .post('/api/pages/000000000000000000000000/artifact-url')
      .set(await insufficientScopeHeaders())
      .send({});
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('INSUFFICIENT_SCOPE');
  });

  describe('P-1 のtoken発行前の400 / 404 / marker拒否', () => {
    describe('400 INVALID_PAGE_ID for a malformed page id', () => {
      test('P-1 のtoken発行前の400 / 404 / marker拒否', async () => {
        const res = await request(app).post('/api/pages/not-a-valid-id/artifact-url').set(authHeaders(accessToken)).send({});
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('INVALID_PAGE_ID');
      });
    });

    describe('404 PAGE_NOT_FOUND for a nonexistent page id', () => {
      test('P-1 のtoken発行前の400 / 404 / marker拒否', async () => {
        const res = await request(app).post('/api/pages/000000000000000000000000/artifact-url').set(authHeaders(accessToken)).send({});
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
      });
    });

    describe('404 PAGE_NOT_FOUND for a page the caller is not granted', () => {
      test('P-1 のtoken発行前の400 / 404 / marker拒否', async () => {
        const page = await createPageViaApi(otherAccessToken, `${PATH_PREFIX}private`, '# secret', 4 /* GRANT_OWNER */);
        const res = await request(app).post(`/api/pages/${page._id}/artifact-url`).set(authHeaders(accessToken)).send({});
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
      });
    });

    describe('404 PAGE_NOT_FOUND for a draft page owned by someone else', () => {
      test('P-1 のtoken発行前の400 / 404 / marker拒否', async () => {
        const other = await createTestUser({
          name: 'Artifact URL Draft Owner',
          username: `artifactUrlDraft${Date.now()}`,
          email: `artifact-url-draft-${Date.now()}@example.com`,
        });
        const draft = await Page.create({ path: `${PATH_PREFIX}draft`, creator: other.user._id, lastUpdateUser: other.user._id, status: STATUS_DRAFT });
        const res = await request(app).post(`/api/pages/${draft._id}/artifact-url`).set(authHeaders(accessToken)).send({});
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
      });
    });

    describe('404 PAGE_NOT_FOUND for a page mid-authorization-transition, before any token is minted', () => {
      test('P-1 のtoken発行前の400 / 404 / marker拒否', async () => {
        enableArtifactDelivery();
        const page = await createArtifactPage(`${PATH_PREFIX}marked`, await ingestedBody(validArtifactHtml()));
        await Page.collection.updateOne(
          { _id: page._id },
          { $set: { accessPolicyTransition: { operationId: new Types.ObjectId(), kind: 'k', fence: 'f', sourceDigestInputs: {} } } },
        );
        const res = await request(app).post(`/api/pages/${page._id}/artifact-url`).set(authHeaders(accessToken)).send({});
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
        expect(res.body).not.toHaveProperty('url');
      });
    });

    describe('404 PAGE_NOT_FOUND for a transitional (renaming) page', () => {
      test('P-1 のtoken発行前の400 / 404 / marker拒否', async () => {
        const page = await createArtifactPage(`${PATH_PREFIX}renaming`, await ingestedBody(validArtifactHtml()));
        await Page.updateOne({ _id: page._id }, { $set: { status: STATUS_RENAMING } });
        const res = await request(app).post(`/api/pages/${page._id}/artifact-url`).set(authHeaders(accessToken)).send({});
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
      });
    });

    describe('404 PAGE_NOT_FOUND when revisionId names a revision belonging to a different page', () => {
      test('P-1 のtoken発行前の400 / 404 / marker拒否', async () => {
        await enableArtifactDelivery();
        const pageA = await createArtifactPage(`${PATH_PREFIX}cross-a`, await ingestedBody(validArtifactHtml()));
        const pageB = await createArtifactPage(`${PATH_PREFIX}cross-b`, await ingestedBody(validArtifactHtml({ body: '<p>b</p>' })));
        const res = await request(app)
          .post(`/api/pages/${pageA._id}/artifact-url`)
          .set(authHeaders(accessToken))
          .send({ revisionId: pageB.revision._id.toString() });
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
      });
    });

    describe('404 PAGE_NOT_FOUND when revisionId names a revision that does not exist', () => {
      test('P-1 のtoken発行前の400 / 404 / marker拒否', async () => {
        await enableArtifactDelivery();
        const page = await createArtifactPage(`${PATH_PREFIX}missing-revision`, await ingestedBody(validArtifactHtml()));
        const res = await request(app)
          .post(`/api/pages/${page._id}/artifact-url`)
          .set(authHeaders(accessToken))
          .send({ revisionId: '000000000000000000000000' });
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
      });
    });
  });

  test('400 VALIDATION_ERROR for a malformed revisionId', async () => {
    await enableArtifactDelivery();
    const page = await createArtifactPage(`${PATH_PREFIX}bad-revision-id`, await ingestedBody(validArtifactHtml()));
    const res = await request(app).post(`/api/pages/${page._id}/artifact-url`).set(authHeaders(accessToken)).send({ revisionId: 'not-a-valid-id' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  test('404 PAGE_NOT_FOUND for a pointerless (revision-less) Page', async () => {
    const page = await Page.create({ path: `${PATH_PREFIX}pointerless`, creator: userId, lastUpdateUser: userId });
    const res = await request(app).post(`/api/pages/${page._id}/artifact-url`).set(authHeaders(accessToken)).send({});
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
  });

  test('400 ARTIFACT_URL_UNAVAILABLE/NOT_AN_ARTIFACT for a Markdown page', async () => {
    await enableArtifactDelivery();
    const page = await createPageViaApi(accessToken, `${PATH_PREFIX}markdown`, '# markdown page');
    const res = await request(app).post(`/api/pages/${page._id}/artifact-url`).set(authHeaders(accessToken)).send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: 'ARTIFACT_URL_UNAVAILABLE', reason: 'NOT_AN_ARTIFACT' });
  });

  test('422 ARTIFACT_URL_UNAVAILABLE/ARTIFACT_DELIVERY_NOT_CONFIGURED when delivery is not configured (default baseline)', async () => {
    const page = await createArtifactPage(`${PATH_PREFIX}delivery-disabled`, await ingestedBody(validArtifactHtml()));
    const res = await request(app).post(`/api/pages/${page._id}/artifact-url`).set(authHeaders(accessToken)).send({});
    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({ code: 'ARTIFACT_URL_UNAVAILABLE', reason: 'ARTIFACT_DELIVERY_NOT_CONFIGURED' });
  });

  test('200: mints a URL for the current revision, expiring exactly 60s after mint, resolving the policy snapshot exactly once', async () => {
    await enableArtifactDelivery();
    const page = await createArtifactPage(`${PATH_PREFIX}success`, await ingestedBody(validArtifactHtml()));
    const snapshotSpy = jest.spyOn(artifactPolicy, 'resolveArtifactPolicySnapshot');

    const fixedNow = 1_700_000_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(fixedNow);
    let res: request.Response;
    try {
      res = await request(app).post(`/api/pages/${page._id}/artifact-url`).set(authHeaders(accessToken)).send({});
    } finally {
      nowSpy.mockRestore();
    }

    expect(res.status).toBe(200);
    expect(res.body.url).toEqual(expect.stringContaining('https://artifacts.test/api/artifact/'));
    expect(res.body.expiresAt).toBe(new Date(fixedNow + 60_000).toISOString());
    expect(snapshotSpy).toHaveBeenCalledTimes(1);

    const url = new URL(res.body.url);
    expect(url.pathname).toBe(`/api/artifact/${page._id}/${page.revision._id.toString()}`);
    const token = url.searchParams.get('t');
    expect(token).not.toBeNull();

    const payload = verifyArtifactToken(
      resolveArtifactTokenKey(),
      token as string,
      { pageId: page._id.toString(), revisionId: page.revision._id.toString() },
      fixedNow,
    );
    expect(payload).not.toBeNull();
    expect(payload?.u).toBe(userId);
  });

  test('400 INVALID_PAGE_ID for an uppercase-hex page id, consistent with isValidObjectId everywhere else', async () => {
    // The route param has no shape constraint of its own, so an
    // uppercase-hex id reaches `loadGrantedPage`, whose `isValidObjectId`
    // is lowercase-only — same outcome as a non-hex-shaped id. Rejected
    // before delivery is even consulted, so no `enableArtifactDelivery()`.
    const page = await createArtifactPage(`${PATH_PREFIX}uppercase-id`, await ingestedBody(validArtifactHtml()));
    const uppercaseId = page._id.toString().toUpperCase();

    const res = await request(app).post(`/api/pages/${uppercaseId}/artifact-url`).set(authHeaders(accessToken)).send({});
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_PAGE_ID');
  });

  test('200: mints a URL for an explicit historical revisionId belonging to the same page', async () => {
    await enableArtifactDelivery();
    const page = await createArtifactPage(`${PATH_PREFIX}revision-switch`, await ingestedBody(validArtifactHtml()));
    const v1RevisionId = page.revision._id.toString();
    const v2Body = await ingestedBody(validArtifactHtml({ body: '<p>v2</p>' }));
    const v2Revision = await Revision.prepareRevision(page, v2Body, user, { contentType: 'artifact', artifactPreWrite: { ok: true, body: v2Body } });
    await pushRevisionForTest(page, v2Revision, user);

    const res = await request(app).post(`/api/pages/${page._id}/artifact-url`).set(authHeaders(accessToken)).send({ revisionId: v1RevisionId });
    expect(res.status).toBe(200);
    const url = new URL(res.body.url);
    expect(url.pathname).toBe(`/api/artifact/${page._id}/${v1RevisionId}`);
  });

  test('AC-DL-7: a successful mint logs only pageId/revisionId/outcome — never the token or its payload segment', async () => {
    await enableArtifactDelivery();
    const page = await createArtifactPage(`${PATH_PREFIX}log-success`, await ingestedBody(validArtifactHtml()));

    const { res, logged } = await captureDebugLog(() => request(app).post(`/api/pages/${page._id}/artifact-url`).set(authHeaders(accessToken)).send({}));
    expect(res.status).toBe(200);
    const token = new URL(res.body.url).searchParams.get('t') as string;
    const [payloadPart] = token.split('.');

    expect(logged).toContain(String(page._id));
    expect(logged).toContain(page.revision._id.toString());
    expect(logged).toContain('ok');
    expect(logged).not.toContain(token);
    expect(logged).not.toContain(payloadPart);
  });

  test('AC-DL-7: a rejection (400 NOT_AN_ARTIFACT) logs only pageId/revisionId/a plain error outcome — never the specific reason', async () => {
    await enableArtifactDelivery();
    const page = await createPageViaApi(accessToken, `${PATH_PREFIX}log-reject`, '# markdown page');

    const { res, logged } = await captureDebugLog(() => request(app).post(`/api/pages/${page._id}/artifact-url`).set(authHeaders(accessToken)).send({}));
    expect(res.status).toBe(400);
    expect(logged).toContain(String(page._id));
    expect(logged).toContain('error');
    expect(logged).not.toContain('NOT_AN_ARTIFACT');
  });

  test('AC-DL-7: an internal error (500) logs only pageId/outcome — never the caught error message', async () => {
    await enableArtifactDelivery();
    const page = await createArtifactPage(`${PATH_PREFIX}log-internal-error`, await ingestedBody(validArtifactHtml()));
    const findRevisionSpy = jest
      .spyOn(revisionReachability, 'findReachableRevision')
      .mockRejectedValueOnce(new Error('simulated db failure, must not reach the log'));

    let res: request.Response;
    let logged: string;
    try {
      ({ res, logged } = await captureDebugLog(() =>
        request(app).post(`/api/pages/${page._id}/artifact-url`).set(authHeaders(accessToken)).send({ revisionId: page.revision._id.toString() }),
      ));
    } finally {
      findRevisionSpy.mockRestore();
    }

    expect(res.status).toBe(500);
    expect(logged).toContain(String(page._id));
    expect(logged).toContain('error');
    expect(logged).not.toContain('simulated db failure');
  });

  describe('R-A1/resolveTargetRevision のmint指定ID/未指定pointerで認可前body取得ゼロ、same evidenceのcanonical stage表示、missing/foreign/orphan/pointerless拒否、認可後の権限変更でも新pointer不採用', () => {
    it('mints only after the Page is authorized, from the authorized snapshot: a canonical stage is served, missing/foreign/orphan/pointerless are refused, and a pointer moved afterwards is not adopted', async () => {
      enableArtifactDelivery();
      const pageAuthorizationRead = await import('src/service/page-authorization-read');
      const body = await ingestedBody(validArtifactHtml());
      const page = await createArtifactPage(`${PATH_PREFIX}ra1-mint`, body);
      const r1 = String((await Page.findById(page._id).lean()).revision);
      const r2Doc = await Revision.prepareRevision(page, body, user, { contentType: 'artifact', artifactPreWrite: { ok: true, body } });
      await pushRevisionForTest(page._id, r2Doc, user);
      const r2 = String(r2Doc._id);
      const mint = (revisionId?: string, token = accessToken) =>
        request(app)
          .post(`/api/pages/${page._id}/artifact-url`)
          .set(authHeaders(token))
          .send(revisionId ? { revisionId } : {});

      // The order: the owner projection, then the authorization, then the one reachable body read.
      const authorize = jest.spyOn(pageAuthorizationRead, 'authorizeRevisionPage');
      const owner = jest.spyOn(revisionReachability, 'findRevisionOwnerRef');
      const reachable = jest.spyOn(revisionReachability, 'findReachableRevision');
      expect((await mint(r1)).status).toBe(200);
      expect(owner.mock.invocationCallOrder[0]).toBeLessThan(authorize.mock.invocationCallOrder[0]);
      expect(authorize.mock.invocationCallOrder[0]).toBeLessThan(reachable.mock.invocationCallOrder[0]);
      const unspecified = await mint();
      expect(unspecified.status).toBe(200);
      expect(unspecified.body.url).toContain(`/${r2}?`);
      jest.restoreAllMocks();
      enableArtifactDelivery();

      // The pointer's own staged row is canonical for this snapshot and is served.
      await Revision.collection.updateOne(
        { _id: r2Doc._id },
        { $set: { authorizationStage: { id: new Types.ObjectId(), pageId: page._id, accessVectorDigest: 'd' } } },
      );
      expect((await mint(r2)).status).toBe(200);
      await Revision.collection.updateOne({ _id: r2Doc._id }, { $unset: { authorizationStage: '' } });

      // Missing, foreign, orphan and pointerless are all refused.
      const other = await createArtifactPage(`${PATH_PREFIX}ra1-other`, body);
      const orphan = new Types.ObjectId();
      await Revision.collection.insertOne({
        _id: orphan,
        page: page._id,
        path: page.path,
        body,
        contentType: 'artifact',
        authorizationStage: { id: new Types.ObjectId(), pageId: page._id, accessVectorDigest: 'd' },
      });
      for (const [label, id] of [
        ['missing', String(new Types.ObjectId())],
        ['foreign', String((await Page.findById(other._id).lean()).revision)],
        ['orphan', String(orphan)],
      ] as const) {
        expect({ label, status: (await mint(id)).status }).toEqual({ label, status: 404 });
      }
      const pointerless = await Page.create({ path: `${PATH_PREFIX}ra1-pointerless`, creator: userId, lastUpdateUser: userId });
      expect((await request(app).post(`/api/pages/${pointerless._id}/artifact-url`).set(authHeaders(accessToken)).send({})).status).toBe(404);

      // The pointer moves to a staged R3 and the access changes right after the authorization: the snapshot's R2 is minted.
      const r3 = new Types.ObjectId();
      await Revision.collection.insertOne({
        _id: r3,
        page: page._id,
        path: page.path,
        body,
        contentType: 'artifact',
        authorizationStage: { id: new Types.ObjectId(), pageId: page._id, accessVectorDigest: 'd' },
      });
      const real = pageAuthorizationRead.authorizeRevisionPage;
      jest.spyOn(pageAuthorizationRead, 'authorizeRevisionPage').mockImplementationOnce(async (...args) => {
        const result = await real(...args);
        await Page.collection.updateOne({ _id: page._id }, { $set: { revision: r3, grant: 4, grantedUsers: [] } });
        return result;
      });
      const moved = await mint();
      expect(moved.status).toBe(200);
      expect(moved.body.url).toContain(`/${r2}?`);
      expect(moved.body.url).not.toContain(String(r3));
    });
  });

  describe('resolveTargetRevision のinvalid-id/pointerless/not-found結果、pageId/evidence不一致、両authorityの同一evidence参照を実helperで検証し、Revision.findRevision呼出しと認可後Page再読ゼロ', () => {
    it('resolves through the real helper with the very evidence it was given, in both authorities, and never reads the Page again', async () => {
      const { resolveTargetRevision } = await import('src/artifact/revision-lookup');
      const { authorizeRevisionPage } = await import('src/service/page-authorization-read');
      const evaluator = await import('src/service/page-authorization-evaluator');
      const { binding, pageUnder, publishPolicy } = await import('src/test/authorization-fixtures');
      expect((Revision as { findRevision?: unknown }).findRevision).toBeUndefined();
      const body = await ingestedBody(validArtifactHtml());

      for (const authority of ['legacy', 'model'] as const) {
        let pageId: Types.ObjectId;
        if (authority === 'legacy') {
          pageId = (await createArtifactPage(`${PATH_PREFIX}resolve-${authority}`, body))._id;
        } else {
          const head = await publishPolicy(crowi, [binding('user', user._id, 'manage')]);
          const revision = new Types.ObjectId();
          pageId = await pageUnder(head, { path: `${PATH_PREFIX}resolve-${authority}`, creator: user._id, revision });
          await Revision.collection.insertOne({ _id: revision, page: pageId, path: `${PATH_PREFIX}resolve-${authority}`, body, contentType: 'artifact' });
          evaluator.setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
        }
        const authorized = await authorizeRevisionPage(crowi, pageId, user._id, 'read', { lifecycle: 'any' });
        if (authorized.decision !== 'allow') throw new Error(`setup: ${authority} must allow`);
        const hex = pageId.toHexString();
        const loads = jest.spyOn(evaluator, 'loadRawPageVersionEvidence');
        const reachable = jest.spyOn(revisionReachability, 'findReachableRevision');

        expect(await resolveTargetRevision(crowi, 'not-an-id', authorized, hex)).toEqual({ ok: false, reason: 'invalid-id' });
        expect(await resolveTargetRevision(crowi, String(new Types.ObjectId()), authorized, hex)).toEqual({ ok: false, reason: 'not-found' });
        // The evidence of one Page never resolves for another.
        expect(await resolveTargetRevision(crowi, undefined, authorized, new Types.ObjectId().toHexString())).toEqual({ ok: false, reason: 'not-found' });
        const resolved = await resolveTargetRevision(crowi, undefined, authorized, hex);
        expect(resolved.ok).toBe(true);
        expect(reachable.mock.calls.at(-1)?.[2]).toBe(authorized.evidence);
        expect(loads).not.toHaveBeenCalled();
        jest.restoreAllMocks();
        evaluator.setRequestAuthorityForTests(crowi, null);
      }
      // A Page with no pointer resolves to `pointerless` when no id is named.
      const pointerless = await Page.create({ path: `${PATH_PREFIX}resolve-pointerless`, creator: userId, lastUpdateUser: userId, grant: 1 });
      const authorized = await authorizeRevisionPage(crowi, pointerless._id, user._id, 'read', { lifecycle: 'any' });
      if (authorized.decision !== 'allow') throw new Error('setup: pointerless must allow');
      expect(await resolveTargetRevision(crowi, undefined, authorized, pointerless._id.toHexString())).toEqual({ ok: false, reason: 'pointerless' });
    });
  });
});
