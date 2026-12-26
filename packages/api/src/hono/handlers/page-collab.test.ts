// Pin a stable WS_TOKEN_SECRET *before* `src/test/setup` boots the app —
// the handler captures the secret at app construction time, so setting
// this inside a `beforeAll` would be too late. With a fixed secret the
// HTTP-issued tokens and any locally-built `createWsTokenUtil()` share
// the same secret, suppressing the in-memory-fallback warning that
// otherwise polluted test output on every util instance.
process.env.WS_TOKEN_SECRET = process.env.WS_TOKEN_SECRET ?? 'test-ws-token-secret-base64-32bytes-=';

import { Types } from 'mongoose';
import * as collabAuthorization from 'src/collab/authorization';
import { probeCollabAccess } from 'src/collab/authorization';
import * as evaluator from 'src/service/page-authorization-evaluator';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { binding, pageUnder, publishPolicy } from 'src/test/authorization-fixtures';
import { app, crowi } from 'src/test/setup';
import { enrollTotpForTest } from 'src/test/mfa-fixtures';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { _setEditorCapCounterForTesting } from 'src/util/collab-cap';
import type { EditorCapCounter } from 'src/util/editor-cap-counter';
import { createJwtUtil } from 'src/util/jwt';
import { createWsTokenUtil } from 'src/util/ws-token';
import request from 'supertest';

describe('Routes /api/pages/:id/yjs-token (Hono getYjsToken)', () => {
  const PATH_PREFIX = '/hono-collab-token/';
  let accessToken: string;
  let userId: string;
  let otherAccessToken: string;
  let ownerUser: Awaited<ReturnType<typeof createTestUser>>['user'];

  beforeAll(async () => {
    const [owner, other] = await Promise.all([
      createTestUser({ name: 'Collab Token Tester', username: 'collabTokenTester', email: 'collab-token-tester@example.com' }),
      createTestUser({ name: 'Collab Token Other', username: 'collabTokenOther', email: 'collab-token-other@example.com' }),
    ]);
    accessToken = owner.accessToken;
    userId = owner.user._id.toString();
    otherAccessToken = other.accessToken;
    ownerUser = owner.user;
  });

  afterEach(async () => {
    // Phase 6: any test that injected a fake cap counter via
    // `_setEditorCapCounterForTesting` must clear it so the next
    // test sees the default (lazy Redis-backed) counter — and the
    // happy-path tests in particular default to no Redis ⇒ no-op
    // counter ⇒ readonly:false.
    _setEditorCapCounterForTesting(null);
    const Page = crowi.model('Page');
    const Revision = crowi.model('Revision');
    const filter = { path: { $regex: `^${PATH_PREFIX}` } };
    await Promise.all([Page.deleteMany(filter), Revision.deleteMany(filter)]);
  });

  /**
   * Build a fake editor-cap counter that simulates a cap-reached
   * page. Injected via `_setEditorCapCounterForTesting` for the
   * cap test below; the route handler reads through the cached
   * promise so the inject lands before the request is dispatched.
   */
  const makeCappedCounter = (count: number, cap: number): EditorCapCounter => ({
    maxEditorsPerPage: cap,
    async peek() {
      return { count, cap };
    },
    async tryAcquire() {
      return { acquired: count < cap, count, cap };
    },
    async release() {
      /* nothing */
    },
    async disconnect() {
      /* nothing */
    },
  });

  /**
   * Helper: create a page owned by the primary tester and return its
   * id. We go through the public `POST /pages` endpoint instead of
   * Page.create so the grant / revision wiring stays identical to how
   * end users would mint a target page.
   */
  const createPage = async (suffix: string, opts: { grant?: number } = {}) => {
    const path = `${PATH_PREFIX}${suffix}`;
    const res = await request(app)
      .post('/api/pages')
      .set(authHeaders(accessToken))
      .send({ path, body: '# collab', ...(opts.grant ? { grant: opts.grant } : {}) });
    expect(res.status).toBe(200);
    return res.body.page._id as string;
  };

  it('returns 401 when no Authorization header is provided', async () => {
    const res = await request(app).get('/api/pages/000000000000000000000000/yjs-token').set('Content-Type', 'application/json');

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
  });

  it('returns 400 INVALID_PAGE_ID when :id is not a 24-char hex string', async () => {
    const res = await request(app).get('/api/pages/not-a-valid-id/yjs-token').set(authHeaders(accessToken));

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_PAGE_ID');
  });

  describe('returns 404 PAGE_NOT_FOUND when the caller is not granted access (does not leak existence)', () => {
    it('P-1 のtoken認可、既存draft / deleted規則維持', async () => {
      // grant: 4 = OWNER-only, so otherAccessToken cannot reach it.
      const pageId = await createPage('private', { grant: 4 });

      const res = await request(app).get(`/api/pages/${pageId}/yjs-token`).set(authHeaders(otherAccessToken));

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });
  });

  it('returns 200 with a signed wsToken, mirroring pageId / readonly=false / ISO expiresAt', async () => {
    const pageId = await createPage('basic');

    const res = await request(app).get(`/api/pages/${pageId}/yjs-token`).set(authHeaders(accessToken));

    expect(res.status).toBe(200);
    expect(res.body.pageId).toBe(pageId);
    // Phase 6 will wire the Redis-backed cap and start returning true at 21+ editors.
    // Until then the stub forces readonly=false for every caller.
    expect(res.body.readonly).toBe(false);
    expect(typeof res.body.wsToken).toBe('string');
    expect(res.body.wsToken.length).toBeGreaterThan(0);
    // expiresAt must round-trip through Date; the API contract is ISO 8601.
    const expiresAt = new Date(res.body.expiresAt);
    expect(Number.isNaN(expiresAt.getTime())).toBe(false);
    // 5-minute TTL: allow generous slack for slow CI but assert the
    // shape (~now + 300s, never in the past, never absurdly far).
    const deltaSeconds = (expiresAt.getTime() - Date.now()) / 1000;
    expect(deltaSeconds).toBeGreaterThan(60);
    expect(deltaSeconds).toBeLessThanOrEqual(305);
    // Decision 1 (round 2): the save optimistic lock moved server-side, so
    // the wsToken response no longer carries `currentRevision`.
    expect(res.body.currentRevision).toBeUndefined();
  });

  it('encodes the expected userId / pageId / readonly / issuer claims in the JWT payload', async () => {
    const pageId = await createPage('verify');

    const res = await request(app).get(`/api/pages/${pageId}/yjs-token`).set(authHeaders(accessToken));
    expect(res.status).toBe(200);

    // Structural decode: we assert the JWT *payload* shape independently
    // of any verify call. A full sign↔verify round trip lives in the
    // util-level test below; both sides now share the same
    // `WS_TOKEN_SECRET` (pinned at the top of this file) so a future
    // tightening could route HTTP-issued tokens through `verifyWsToken`.
    const [, payloadB64] = (res.body.wsToken as string).split('.');
    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    expect(decoded.userId).toBe(userId);
    expect(decoded.pageId).toBe(pageId);
    expect(decoded.readonly).toBe(false);
    expect(decoded.iss).toBe('crowi-collab');
    expect(typeof decoded.iat).toBe('number');
    expect(typeof decoded.exp).toBe('number');
    expect(decoded.exp - decoded.iat).toBe(300);
    // RFC-0017 Phase 1 §D6 — a freshly-created page starts at epoch 0.
    expect(decoded.epoch).toBe(0);
  });

  // RFC-0017 Phase 1 §D5/AC-17 — a soft-deleted page must reject a fresh
  // Yjs token the same not-found-style way a missing/ungranted page does.
  describe('returns 404 PAGE_NOT_FOUND for a soft-deleted page (does not leak existence)', () => {
    it('P-1 のtoken認可、既存draft / deleted規則維持', async () => {
      const pageId = await createPage('deleted');
      const Page = crowi.model('Page');
      await Page.updateOne({ _id: pageId }, { $set: { status: 'deleted' } });

      const res = await request(app).get(`/api/pages/${pageId}/yjs-token`).set(authHeaders(accessToken));

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });
  });

  // RFC-0017 Phase 1 §D6/AC-12 — the epoch claim mints the page's CURRENT
  // collabLifecycleVersion, not a caller-supplied or stale value.
  it('mints the epoch claim from the page CURRENT collabLifecycleVersion', async () => {
    const pageId = await createPage('epoch-claim');
    const Page = crowi.model('Page');
    await Page.updateOne({ _id: pageId }, { $set: { collabLifecycleVersion: 4 } });

    const res = await request(app).get(`/api/pages/${pageId}/yjs-token`).set(authHeaders(accessToken));
    expect(res.status).toBe(200);

    const [, payloadB64] = (res.body.wsToken as string).split('.');
    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    expect(decoded.epoch).toBe(4);
  });

  // RFC-0004 Phase 2: a draft page may only mint a wsToken for its
  // author. The collab WebSocket carries this token, so refusing to
  // sign it for a non-author is the first of the two draft gates.
  describe('draft page access (RFC-0004)', () => {
    /** Create a page, then flip it to status='draft' directly. */
    const createDraftPage = async (suffix: string) => {
      const pageId = await createPage(suffix);
      const Page = crowi.model('Page');
      await Page.updateOne({ _id: pageId }, { $set: { status: 'draft' } });
      return pageId;
    };

    describe('issues a wsToken to the draft author', () => {
      it('P-1 のtoken認可、既存draft / deleted規則維持', async () => {
        const pageId = await createDraftPage('draft-owner');

        const res = await request(app).get(`/api/pages/${pageId}/yjs-token`).set(authHeaders(accessToken));

        expect(res.status).toBe(200);
        expect(res.body.pageId).toBe(pageId);
        expect(typeof res.body.wsToken).toBe('string');
      });
    });

    describe('returns 404 PAGE_NOT_FOUND for a non-author on a draft page (does not leak existence)', () => {
      it('P-1 のtoken認可、既存draft / deleted規則維持', async () => {
        const pageId = await createDraftPage('draft-foreign');

        const res = await request(app).get(`/api/pages/${pageId}/yjs-token`).set(authHeaders(otherAccessToken));

        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
      });
    });
  });

  describe('RFC-0020 §1 — content type discriminator', () => {
    it('AC-SC-9: rejects an artifact Page with the same not-found body used for missing/ungranted/deleted pages, without minting a token', async () => {
      const pageId = await createPage('artifact');
      const Page = crowi.model('Page');
      await Page.updateOne({ _id: pageId }, { $set: { contentType: 'artifact' } });

      const res = await request(app).get(`/api/pages/${pageId}/yjs-token`).set(authHeaders(accessToken));

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('AC-05: an artifact current Revision is refused with the same 404 even when the Page hint is missing or says markdown, without checking the editor cap', async () => {
      const Page = crowi.model('Page');
      const Revision = crowi.model('Revision');
      for (const hint of [undefined, 'markdown'] as const) {
        const pageId = await createPage(`artifact-wrong-hint-${hint ?? 'missing'}`);
        const page = await Page.findById(pageId).lean();
        await Revision.collection.updateOne({ _id: page?.revision }, { $set: { contentType: 'artifact' } });
        if (hint) await Page.updateOne({ _id: pageId }, { $set: { contentType: hint } });
        else await Page.updateOne({ _id: pageId }, { $unset: { contentType: '' } });

        const res = await request(app).get(`/api/pages/${pageId}/yjs-token`).set(authHeaders(accessToken));
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
        expect(res.body.wsToken).toBeUndefined();
      }
    });

    it('AC-05: a caller who is not granted sees the same 404 as an artifact page, so the kind is never revealed', async () => {
      const pageId = await createPage('artifact-not-granted', { grant: 4 });
      const Page = crowi.model('Page');
      await Page.updateOne({ _id: pageId }, { $set: { contentType: 'artifact' } });
      const other = await createTestUser({ name: 'Collab Other', username: `collabOther${Date.now()}`, email: `collab-other-${Date.now()}@example.com` });
      const res = await request(app).get(`/api/pages/${pageId}/yjs-token`).set(authHeaders(other.accessToken));
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('AC-05: a dangling revision pointer is a fixed 500, not a token and not a 404', async () => {
      const pageId = await createPage('dangling');
      const Page = crowi.model('Page');
      const Revision = crowi.model('Revision');
      const page = await Page.findById(pageId).lean();
      await Revision.collection.deleteOne({ _id: page?.revision });

      const res = await request(app).get(`/api/pages/${pageId}/yjs-token`).set(authHeaders(accessToken));
      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
      expect(res.body.wsToken).toBeUndefined();
    });

    it('AC-SC-9: a missing contentType hint (legacy Markdown) still issues a token', async () => {
      const pageId = await createPage('missing-hint');
      const Page = crowi.model('Page');
      // Defensive: the create path already writes 'markdown' explicitly —
      // simulate a genuinely legacy row with no stored hint at all.
      await Page.updateOne({ _id: pageId }, { $unset: { contentType: '' } });

      const res = await request(app).get(`/api/pages/${pageId}/yjs-token`).set(authHeaders(accessToken));

      expect(res.status).toBe(200);
      expect(typeof res.body.wsToken).toBe('string');
    });

    it('AC-SC-9: an explicit markdown hint still issues a token', async () => {
      const pageId = await createPage('markdown-hint');

      const res = await request(app).get(`/api/pages/${pageId}/yjs-token`).set(authHeaders(accessToken));

      expect(res.status).toBe(200);
      expect(typeof res.body.wsToken).toBe('string');
    });
  });

  it('signs and verifies a wsToken whose access vector names the token own actor and Page; a token without one no longer verifies', async () => {
    const util = createWsTokenUtil();
    const userHex = '0123456789abcdef01234567';
    const pageHex = 'fedcba9876543210fedcba98';
    const av = {
      version: 1 as const,
      authorityMode: 'legacy' as const,
      pageId: pageHex,
      pageAccessGeneration: 0,
      effectivePolicyId: null,
      actorId: userHex,
      authorityVersion: 0,
      legacyPageAuthorizationDigest: 'a'.repeat(64),
    };
    const { token } = util.signWsToken({ cred: { kind: 'web', authVersion: 0 }, userId: userHex, pageId: pageHex, readonly: true, epoch: 0, av });
    const payload = util.verifyWsToken(token);
    expect(payload).toMatchObject({ userId: userHex, pageId: pageHex, readonly: true, epoch: 0, av });
    const foreign = util.signWsToken({
      cred: { kind: 'web', authVersion: 0 },
      userId: userHex,
      pageId: pageHex,
      readonly: true,
      epoch: 0,
      av: { ...av, actorId: 'b'.repeat(24) },
    });
    expect(util.verifyWsToken(foreign.token)).toBeNull();
    const legacy = (util.signWsToken as unknown as (claims: Record<string, unknown>) => { token: string })({
      userId: userHex,
      pageId: pageHex,
      readonly: true,
      epoch: 0,
      cred: { kind: 'web', authVersion: 0 },
    });
    expect(util.verifyWsToken(legacy.token)).toBeNull();
  });

  describe('D-1: 最初のPage read失敗500、missing/malformed/inactive404、pending500、read-only/cap、legacy/model', () => {
    const decode = (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));

    it('signs the probe whole vector and epoch, under the legacy and the model authority alike', async () => {
      const pageId = await createPage('vector');
      const res = await request(app).get(`/api/pages/${pageId}/yjs-token`).set(authHeaders(accessToken));
      expect(res.status).toBe(200);
      const claims = decode(res.body.wsToken);
      const probe = await probeCollabAccess(crowi, pageId, userId);
      if (probe.kind !== 'versioned') throw new Error('expected a versioned probe');
      expect(claims.av).toEqual(probe.av);
      expect(claims.av).toMatchObject({ authorityMode: 'legacy', actorId: userId, pageId });
      expect(createWsTokenUtil().verifyWsToken(res.body.wsToken)).toMatchObject({ av: probe.av, epoch: probe.facts.epoch });
    });

    it('signs a model vector under the model authority, and refuses an actor the policy does not let read', async () => {
      const head = await publishPolicy(crowi, [binding('user', new Types.ObjectId(userId), 'edit')]);
      const pageId = (await pageUnder(head, { creator: new Types.ObjectId(userId), path: `${PATH_PREFIX}model-${Date.now()}` })).toHexString();
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      try {
        const res = await request(app).get(`/api/pages/${pageId}/yjs-token`).set(authHeaders(accessToken));
        expect(res.status).toBe(200);
        expect(res.body.readonly).toBe(false);
        expect(decode(res.body.wsToken).av).toMatchObject({ authorityMode: 'model', actorId: userId, pageId });
        const other = await request(app).get(`/api/pages/${pageId}/yjs-token`).set(authHeaders(otherAccessToken));
        expect(other.status).toBe(404);
      } finally {
        setRequestAuthorityForTests(crowi, null);
      }
    });

    it('answers 500 when the first Page read fails, without minting a token', async () => {
      const pageId = await createPage('read-failure');
      const spy = jest.spyOn(evaluator, 'loadRawPageVersionEvidence').mockRejectedValueOnce(new Error('primary unavailable at 10.0.0.1'));
      const res = await request(app).get(`/api/pages/${pageId}/yjs-token`).set(authHeaders(accessToken));
      spy.mockRestore();
      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
      expect(JSON.stringify(res.body)).not.toMatch(/10\.0\.0\.1|primary unavailable/);
    });

    it('answers 404 for a malformed Page and for an inactive actor', async () => {
      const malformed = await createPage('malformed');
      await crowi.model('Page').collection.updateOne({ _id: new Types.ObjectId(malformed) }, { $set: { creator: malformed } });
      expect((await request(app).get(`/api/pages/${malformed}/yjs-token`).set(authHeaders(accessToken))).status).toBe(404);

      const inactive = await createTestUser({ name: 'Collab Inactive', username: 'collabInactive', email: 'collab-inactive@example.com' });
      const pageId = await createPage('inactive');
      const access = jest.spyOn(evaluator, 'readActiveUserPrimary').mockResolvedValue(false);
      const res = await request(app).get(`/api/pages/${pageId}/yjs-token`).set(authHeaders(inactive.accessToken));
      access.mockRestore();
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('returns 404 PAGE_NOT_FOUND for a well-formed but nonexistent page id', async () => {
      const res = await request(app).get('/api/pages/000000000000000000000000/yjs-token').set(authHeaders(accessToken));

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('answers 500 while the read is pending (a transition holds the Page)', async () => {
      const pageId = await createPage('pending');
      await crowi
        .model('Page')
        .collection.updateOne(
          { _id: new Types.ObjectId(pageId) },
          { $set: { accessPolicyTransition: { operationId: new Types.ObjectId(), kind: 'visibility', fence: 'f', previousEffectiveAccessPolicyId: null } } },
        );
      const res = await request(app).get(`/api/pages/${pageId}/yjs-token`).set(authHeaders(accessToken));
      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
    });

    it('mints a readonly token when the actor may read but not edit', async () => {
      const pageId = await createPage('read-only');
      const probe = await probeCollabAccess(crowi, pageId, userId);
      if (probe.kind !== 'versioned') throw new Error('expected a versioned probe');
      const spy = jest
        .spyOn(collabAuthorization, 'probeCollabAccess')
        .mockResolvedValueOnce({ ...probe, decisions: { read: 'allow', edit: 'deny-forbidden' } });
      const res = await request(app).get(`/api/pages/${pageId}/yjs-token`).set(authHeaders(accessToken));
      spy.mockRestore();
      expect(res.status).toBe(200);
      expect(res.body.readonly).toBe(true);
      expect(decode(res.body.wsToken).readonly).toBe(true);
    });

    it('returns 200 with readonly:true once the editor cap is reached (Phase 6 cap-driven readonly path)', async () => {
      // Inject a counter that reports 20-of-20 editors so `checkEditorCap`
      // flips to readonly:true. The wsToken still issues — readonly
      // clients live-subscribe but can't write.
      _setEditorCapCounterForTesting(makeCappedCounter(20, 20));
      const pageId = await createPage('cap-reached');

      const res = await request(app).get(`/api/pages/${pageId}/yjs-token`).set(authHeaders(accessToken));

      expect(res.status).toBe(200);
      expect(res.body.pageId).toBe(pageId);
      expect(res.body.readonly).toBe(true);
      expect(typeof res.body.wsToken).toBe('string');
      expect(res.body.wsToken.length).toBeGreaterThan(0);

      // The JWT payload must also carry readonly:true so the collab
      // process re-enforces it on `onAuthenticate` (defence-in-depth).
      const [, payloadB64] = (res.body.wsToken as string).split('.');
      const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
      expect(decoded.readonly).toBe(true);
    });
  });

  describe('caps the token by the credential scopes', () => {
    const scoped = (scopes: string[]) => createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user: ownerUser, scopes, clientId: 'crowi-cli' });

    it('gives a credential without pages:write a readonly token even when the account may edit', async () => {
      const pageId = await createPage('scope-read-only');
      const res = await request(app)
        .get(`/api/pages/${pageId}/yjs-token`)
        .set(authHeaders(scoped(['pages:read'])));
      expect(res.status).toBe(200);
      expect(res.body.readonly).toBe(true);
      const editor = await request(app)
        .get(`/api/pages/${pageId}/yjs-token`)
        .set(authHeaders(scoped(['pages:write'])));
      expect(editor.status).toBe(200);
      expect(editor.body.readonly).toBe(false);
    });

    it('refuses a credential without pages:read with INSUFFICIENT_SCOPE', async () => {
      const pageId = await createPage('scope-none');
      const res = await request(app)
        .get(`/api/pages/${pageId}/yjs-token`)
        .set(authHeaders(scoped(['profile:read'])));
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('INSUFFICIENT_SCOPE');
    });
  });

  it('issues a wsToken to the web session of a two-factor account without a second-factor prompt', async () => {
    const pageId = await createPage('two-factor');
    await enrollTotpForTest(crowi, ownerUser._id);
    try {
      const res = await request(app).get(`/api/pages/${pageId}/yjs-token`).set(authHeaders(accessToken));
      expect(res.status).toBe(200);
      expect(res.body.wsToken).toEqual(expect.any(String));
    } finally {
      await crowi.model('User').collection.updateOne({ _id: ownerUser._id }, { $unset: { mfa: '' } });
    }
  });
});
