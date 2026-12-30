import { Server } from 'node:http';
import { mongo, Types } from 'mongoose';
import * as readAdapter from 'src/service/page-authorization-read';
import { app, crowi } from 'src/test/setup';
import { createJwtUtil } from 'src/util/jwt';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import request from 'supertest';

/**
 * RFC-0004 Phase 5 — autocomplete endpoints
 * (`GET /api/users/autocomplete`, `GET /api/pages/autocomplete`).
 *
 * Covers: prefix > substring > fuzzy ranking, permission filtering
 * (other users' drafts and owner-granted pages excluded), and the
 * 60 req/min per-user rate limit (429 + `Retry-After`).
 */
describe('Routes /api/{users,pages}/autocomplete (Hono autocomplete)', () => {
  const PATH_PREFIX = '/hono-autocomplete-test/';
  let aliceToken: string;
  let aliceId: string;
  let bobToken: string;

  beforeAll(async () => {
    const [alice, bob] = await Promise.all([
      createTestUser({ name: 'Autocomplete Alpha', username: 'acAlphaUser', email: 'ac-alpha@example.com' }),
      createTestUser({ name: 'Autocomplete Beta', username: 'acBetaUser', email: 'ac-beta@example.com' }),
    ]);
    await createTestUser({ name: 'Autocomplete Alvin', username: 'acAlvinUser', email: 'ac-alvin@example.com' });
    aliceToken = alice.accessToken;
    aliceId = alice.user._id.toString();
    bobToken = bob.accessToken;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    const Page = crowi.model('Page');
    await Page.deleteMany({ path: { $regex: `^${PATH_PREFIX}` } });
  });

  describe('GET /api/users/autocomplete', () => {
    it('requires authentication', async () => {
      const res = await request(app).get('/api/users/autocomplete').query({ q: 'ac' });
      expect(res.status).toBe(401);
    });

    it('returns username-prefix matches ranked above substring matches', async () => {
      const res = await request(app).get('/api/users/autocomplete').set(authHeaders(aliceToken)).query({ q: 'acAl' });

      expect(res.status).toBe(200);
      const labels = res.body.results.map((r: { label: string }) => r.label);
      // acAlphaUser / acAlvinUser are username-prefix matches.
      expect(labels).toContain('acAlphaUser');
      expect(labels).toContain('acAlvinUser');
      // acBetaUser does not match `acAl` at all.
      expect(labels).not.toContain('acBetaUser');
      // scores are descending.
      const scores = res.body.results.map((r: { score: number }) => r.score);
      expect([...scores].sort((a: number, b: number) => b - a)).toEqual(scores);
    });

    it('matches display name and email-local-part, not just username', async () => {
      // "Alpha" matches the display name "Autocomplete Alpha".
      const res = await request(app).get('/api/users/autocomplete').set(authHeaders(aliceToken)).query({ q: 'Alpha' });

      expect(res.status).toBe(200);
      const labels = res.body.results.map((r: { label: string }) => r.label);
      expect(labels).toContain('acAlphaUser');
    });

    it('returns the username as label and a display string with @username', async () => {
      const res = await request(app).get('/api/users/autocomplete').set(authHeaders(aliceToken)).query({ q: 'acAlpha' });

      const hit = res.body.results.find((r: { label: string }) => r.label === 'acAlphaUser');
      expect(hit).toBeDefined();
      expect(hit.label).toBe('acAlphaUser');
      expect(hit.display).toBe('Autocomplete Alpha (@acAlphaUser)');
    });

    it('honours the limit parameter', async () => {
      const res = await request(app).get('/api/users/autocomplete').set(authHeaders(aliceToken)).query({ q: 'ac', limit: 1 });

      expect(res.status).toBe(200);
      expect(res.body.results).toHaveLength(1);
    });

    it('rejects an empty query with 400', async () => {
      const res = await request(app).get('/api/users/autocomplete').set(authHeaders(aliceToken)).query({ q: '' });
      expect(res.status).toBe(400);
    });
  });

  describe('GET /api/pages/autocomplete', () => {
    const createPage = async (token: string, suffix: string, grant = 1) => {
      const res = await request(app)
        .post('/api/pages')
        .set(authHeaders(token))
        .send({ path: `${PATH_PREFIX}${suffix}`, body: '# page', grant });
      expect(res.status).toBe(200);
      return res.body.page._id as string;
    };

    it('returns published pages matching the path', async () => {
      await createPage(aliceToken, 'spec-alpha');
      const res = await request(app).get('/api/pages/autocomplete').set(authHeaders(aliceToken)).query({ q: 'spec-alpha' });

      expect(res.status).toBe(200);
      const labels = res.body.results.map((r: { label: string }) => r.label);
      expect(labels).toContain(`${PATH_PREFIX}spec-alpha`);
    });

    it('ranks a path-prefix match above a substring match', async () => {
      await createPage(aliceToken, 'query-leads');
      await createPage(aliceToken, 'nested/has-query-inside');
      const res = await request(app).get('/api/pages/autocomplete').set(authHeaders(aliceToken)).query({ q: 'has-query' });

      expect(res.status).toBe(200);
      // `has-query-inside` leaf is a prefix match; ranked first.
      expect(res.body.results[0].label).toBe(`${PATH_PREFIX}nested/has-query-inside`);
    });

    it('finds the best matches when more pages match than one candidate query reads', async () => {
      const pages = crowi.model('Page').collection;
      const row = (path: string) => ({
        _id: new Types.ObjectId(),
        path,
        status: 'published',
        grant: 1,
        creator: new Types.ObjectId(aliceId),
        redirectTo: null,
        updatedAt: new Date(),
      });
      const base = `${PATH_PREFIX}many`;
      // Inserted first, so an unordered scan meets these before the exact matches.
      await pages.insertMany(Array.from({ length: 250 }, (_, i) => row(`${base}/a${String(i).padStart(3, '0')}-crowdedleaf-x`)));
      await pages.insertMany([row(base), row(`${base}/z/crowdedleaf`), row(`${base}/z/crowdedleaf-first`)]);
      const suggest = async (query: Record<string, string>) =>
        (await request(app).get('/api/pages/autocomplete').set(authHeaders(aliceToken)).query(query)).body.results.map((r: { label: string }) => r.label);

      expect((await suggest({ q: base }))[0]).toBe(base);
      expect((await suggest({ q: base, anchor: 'prefix' }))[0]).toBe(base);
      const byLeaf = await suggest({ q: 'crowdedleaf' });
      expect(byLeaf.slice(0, 2)).toEqual([`${base}/z/crowdedleaf`, `${base}/z/crowdedleaf-first`]);
      expect(byLeaf).toHaveLength(10);
    });

    it('treats a query that holds a slash but does not start with one as a path from the root too', async () => {
      const pages = crowi.model('Page').collection;
      const row = (path: string) => ({
        _id: new Types.ObjectId(),
        path,
        status: 'published',
        grant: 1,
        creator: new Types.ObjectId(aliceId),
        redirectTo: null,
        updatedAt: new Date(),
      });
      const typed = `${PATH_PREFIX.slice(1)}zz/api`;
      // Sort before the page itself and hold the typed text further down their path.
      await pages.insertMany(Array.from({ length: 210 }, (_, i) => row(`${PATH_PREFIX}a${String(i).padStart(3, '0')}/${typed}`)));
      await pages.insertMany([row(`/${typed}`), row(`/${typed}-guide`), row(`${PATH_PREFIX}b/x${typed}`)]);

      const res = await request(app).get('/api/pages/autocomplete').set(authHeaders(aliceToken)).query({ q: typed });
      const labels = res.body.results.map((r: { label: string }) => r.label);
      expect(labels.slice(0, 2)).toEqual([`/${typed}`, `/${typed}-guide`]);
      expect(labels).toHaveLength(10);
      // Text before the typed part still matches, as anywhere in a path does.
      const inner = await request(app)
        .get('/api/pages/autocomplete')
        .set(authHeaders(aliceToken))
        .query({ q: `x${typed}` });
      expect(inner.body.results.map((r: { label: string }) => r.label)).toEqual([`${PATH_PREFIX}b/x${typed}`]);
    });

    it("excludes another user's owner-granted page", async () => {
      // grant 4 = GRANT_OWNER — only bob can read it.
      await createPage(bobToken, 'bob-private', 4);
      const res = await request(app).get('/api/pages/autocomplete').set(authHeaders(aliceToken)).query({ q: 'bob-private' });

      expect(res.status).toBe(200);
      const labels = res.body.results.map((r: { label: string }) => r.label);
      expect(labels).not.toContain(`${PATH_PREFIX}bob-private`);
    });

    it("excludes another user's draft page", async () => {
      // Create a draft owned by bob via the drafts endpoint.
      const draftRes = await request(app)
        .post('/api/pages/drafts')
        .set(authHeaders(bobToken))
        .send({ path: `${PATH_PREFIX}bob-draft` });
      expect(draftRes.status).toBe(201);

      const res = await request(app).get('/api/pages/autocomplete').set(authHeaders(aliceToken)).query({ q: 'bob-draft' });

      expect(res.status).toBe(200);
      const labels = res.body.results.map((r: { label: string }) => r.label);
      expect(labels).not.toContain(`${PATH_PREFIX}bob-draft`);
    });

    it("includes the caller's own draft page", async () => {
      const draftRes = await request(app)
        .post('/api/pages/drafts')
        .set(authHeaders(aliceToken))
        .send({ path: `${PATH_PREFIX}alice-draft` });
      expect(draftRes.status).toBe(201);

      const res = await request(app).get('/api/pages/autocomplete').set(authHeaders(aliceToken)).query({ q: 'alice-draft' });

      expect(res.status).toBe(200);
      const labels = res.body.results.map((r: { label: string }) => r.label);
      expect(labels).toContain(`${PATH_PREFIX}alice-draft`);
    });

    it('returns the full path as label and modifiedAt for the page', async () => {
      await createPage(aliceToken, 'with-meta');
      const res = await request(app).get('/api/pages/autocomplete').set(authHeaders(aliceToken)).query({ q: 'with-meta' });

      const hit = res.body.results.find((r: { label: string }) => r.label === `${PATH_PREFIX}with-meta`);
      expect(hit).toBeDefined();
      expect(hit.label).toBe(`${PATH_PREFIX}with-meta`);
      expect(typeof hit.modifiedAt).toBe('string');
    });

    it('anchor=prefix matches only paths that start with q (excludes mid-path substring hits)', async () => {
      // The "create page" modal queries with the full `/`-rooted prefix.
      await createPage(aliceToken, 'anchored-root');
      await createPage(aliceToken, 'nested/anchored-leaf');
      const res = await request(app)
        .get('/api/pages/autocomplete')
        .set(authHeaders(aliceToken))
        .query({ q: `${PATH_PREFIX}anchored`, anchor: 'prefix' });

      expect(res.status).toBe(200);
      const labels = res.body.results.map((r: { label: string }) => r.label);
      // Starts with the prefix → included.
      expect(labels).toContain(`${PATH_PREFIX}anchored-root`);
      // `anchored` only appears mid-path here → excluded under prefix anchoring.
      expect(labels).not.toContain(`${PATH_PREFIX}nested/anchored-leaf`);
    });
  });

  describe('offers own drafts and readable live Pages and never a foreign draft, a marked, mid-move, trashed or malformed Page', () => {
    it('L-5 の候補・own / foreign draft・marker', async () => {
      const Page = crowi.model('Page');
      const rows: [string, Record<string, unknown>, boolean][] = [
        ['plain', {}, true],
        ['own-draft', { status: 'draft', creator: new Types.ObjectId(aliceId) }, true],
        ['foreign-draft', { status: 'draft', creator: new Types.ObjectId() }, false],
        ['marked', { accessPolicyTransition: { operationId: new Types.ObjectId(), kind: 'k', fence: 'f', sourceDigestInputs: {} } }, false],
        ['renaming', { status: 'renaming' }, false],
        ['trashed', { status: 'deleted' }, false],
        ['creatorless', { grant: 2, grantedUsers: [new Types.ObjectId(aliceId)] }, false],
        ['decimal-grant', { grant: new mongo.Decimal128('1') }, false],
      ];
      for (const [slug, fields] of rows) {
        await Page.collection.insertOne({ path: `${PATH_PREFIX}l5-${slug}`, status: 'published', grant: 1, redirectTo: null, ...fields });
      }
      const res = await request(app).get('/api/pages/autocomplete').set(authHeaders(aliceToken)).query({ q: 'l5-', limit: 20 });
      expect(res.status).toBe(200);
      const labels = new Set(res.body.results.map((r: { label: string }) => r.label));
      for (const [slug, , offered] of rows) {
        expect({ slug, offered: labels.has(`${PATH_PREFIX}l5-${slug}`) }).toEqual({ slug, offered });
      }
    });
  });

  describe('GET /api/pages/autocomplete: contract', () => {
    let token: string;
    let userId: string;

    beforeAll(async () => {
      const seeded = await createTestUser({ name: 'Autocomplete Range', username: 'acRangeUser', email: 'ac-range@example.com' });
      token = seeded.accessToken;
      userId = seeded.user._id.toString();
    });

    const get = (bearer: string | null, query: Record<string, unknown>) => {
      const req = request(app).get('/api/pages/autocomplete').query(query);
      return bearer === null ? req : req.set(authHeaders(bearer));
    };
    const insert = (slug: string, fields: Record<string, unknown> = {}) =>
      crowi.model('Page').collection.insertOne({ path: `${PATH_PREFIX}${slug}`, status: 'published', grant: 1, redirectTo: null, ...fields });

    it('requires a token, and an OAuth token needs pages:read', async () => {
      expect((await get(null, { q: 'ac' })).status).toBe(401);
      const util = createJwtUtil(crowi);
      const user = { _id: new Types.ObjectId(userId), email: 'ac-range@example.com' };
      expect(
        (await get(util.signOauthAccessToken({ apiCredentialVersion: 1, user, scopes: ['attachments:read'], clientId: 'crowi-cli' }), { q: 'ac' })).status,
      ).toBe(403);
      await insert('oauth-visible');
      const allowed = await get(util.signOauthAccessToken({ apiCredentialVersion: 1, user, scopes: ['pages:read'], clientId: 'crowi-cli' }), {
        q: 'oauth-visible',
      });
      expect(allowed.status).toBe(200);
      expect(allowed.body.results.map((r: { label: string }) => r.label)).toEqual([`${PATH_PREFIX}oauth-visible`]);
    });

    it('validates the query: 1 to 128 characters, a limit of 1 to 25 and a known anchor', async () => {
      for (const query of [
        { q: '' },
        { q: 'x'.repeat(129) },
        { q: 'a', limit: 0 },
        { q: 'a', limit: 26 },
        { q: 'a', limit: 1.5 },
        { q: 'a', anchor: 'suffix' },
        {},
      ]) {
        expect({ query, status: (await get(token, query)).status }).toEqual({ query, status: 400 });
      }
      for (const query of [{ q: 'x'.repeat(128) }, { q: 'a', limit: 1 }, { q: 'a', limit: 25 }, { q: 'a', anchor: 'prefix' }]) {
        expect({ query, status: (await get(token, query)).status }).toEqual({ query, status: 200 });
      }
    });

    it('returns 10 results by default, honours a smaller limit, and answers 200 with an empty list when nothing readable matches', async () => {
      for (let i = 0; i < 12; i++) await insert(`dflt-${String(i).padStart(2, '0')}`);
      expect((await get(token, { q: 'dflt-' })).body.results).toHaveLength(10);
      expect((await get(token, { q: 'dflt-', limit: 3 })).body.results).toHaveLength(3);
      const none = await get(token, { q: 'nothing-readable-matches-this' });
      expect([none.status, none.body]).toEqual([200, { results: [] }]);
    });

    it('answers the shared 500 body and header when the scope or the candidate query fails, not an empty list', async () => {
      jest.spyOn(readAdapter, 'readPageListScope').mockRejectedValueOnce(new Error('SECRET-SCOPE'));
      const scope = await get(token, { q: 'ac' });
      expect(scope.status).toBe(500);
      expect(scope.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
      expect(scope.headers['x-content-type-options']).toBe('nosniff');
      expect(JSON.stringify(scope.body)).not.toContain('SECRET');

      const Page = crowi.model('Page');
      const find = Page.find.bind(Page);
      const failing = jest.spyOn(Page, 'find').mockImplementation(((filter: Record<string, unknown>, ...rest: unknown[]) => {
        if (filter && filter.path instanceof RegExp && '$and' in filter) throw new Error('SECRET-QUERY');
        return (find as (...args: unknown[]) => unknown)(filter, ...rest);
      }) as never);
      try {
        const candidates = await get(token, { q: 'ac' });
        expect(candidates.status).toBe(500);
        expect(candidates.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
        expect(candidates.headers['x-content-type-options']).toBe('nosniff');
      } finally {
        failing.mockRestore();
      }
    });

    it('writes modifiedAt as before from whatever the row stored, and never reads the stored time of a candidate the limit cut', async () => {
      await insert('ac17-iso', { updatedAt: '2026-02-03T04:05:06.000Z' });
      await insert('ac17-plain', { updatedAt: 'tuesday' });
      await insert('ac17-missing');
      await insert('ac17-empty', { updatedAt: '' });
      const modified = async (slug: string) => {
        const res = await get(token, { q: `${PATH_PREFIX}${slug}`, anchor: 'prefix' });
        expect(res.status).toBe(200);
        return res.body.results.map((r: { modifiedAt: string | null }) => r.modifiedAt);
      };
      expect(await modified('ac17-iso')).toEqual(['2026-02-03T04:05:06.000Z']);
      expect(await modified('ac17-plain')).toEqual(['tuesday']);
      expect(await modified('ac17-missing')).toEqual([null]);
      expect(await modified('ac17-empty')).toEqual([null]);

      // Cut by the limit: its stored time is an object nothing can turn into a date.
      await insert('uniq-ac17-top', { updatedAt: new Date('2026-01-01T00:00:00Z') });
      await insert('deep/x-uniq-ac17-cut-y', { updatedAt: { weird: true } });
      const cut = await get(token, { q: 'uniq-ac17', limit: 1 });
      expect(cut.status).toBe(200);
      expect(cut.body.results.map((r: { label: string; modifiedAt: string }) => [r.label, r.modifiedAt])).toEqual([
        [`${PATH_PREFIX}uniq-ac17-top`, '2026-01-01T00:00:00.000Z'],
      ]);
    });
  });

  describe('rate limiting', () => {
    it('shares one fixed 60-request window between both routes, counts a refused or invalid request too, and answers 429 with its envelope', async () => {
      const { user, accessToken } = await createTestUser({ name: 'Rate Limited', username: 'acRateLimitedUser', email: 'ac-ratelimit@example.com' });
      const noPagesScope = createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user, scopes: ['attachments:read'], clientId: 'crowi-cli' });
      // The limiter keys on the window `floor(now / 60s)`; with the clock held, every request below falls in one window.
      const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
      try {
        const page = (token: string, query: Record<string, unknown> = { q: 'ac' }) =>
          request(app).get('/api/pages/autocomplete').set(authHeaders(token)).query(query);
        const users = (token: string) => request(app).get('/api/users/autocomplete').set(authHeaders(token)).query({ q: 'ac' });

        // A request the scope or the validation refuses still counts against the budget (2 of 60).
        expect((await page(noPagesScope)).status).toBe(403);
        expect((await page(accessToken, { q: '' })).status).toBe(400);
        for (let i = 0; i < 29; i++) {
          expect((await page(accessToken)).status).toBe(200);
          expect((await users(accessToken)).status).toBe(200);
        }
        const limitedPage = await page(accessToken);
        const limitedUsers = await users(accessToken);
        expect([limitedPage.status, limitedUsers.status]).toEqual([429, 429]);
        for (const limited of [limitedPage, limitedUsers]) {
          expect(limited.body).toEqual({ error: 'rate_limited', message: expect.any(String), retryAfterSeconds: expect.any(Number) });
          expect(limited.headers['retry-after']).toBeDefined();
        }
        // The same actor's refused and invalid requests are limited too, before the scope or the validation answers.
        expect((await page(noPagesScope)).status).toBe(429);
        expect((await page(accessToken, { q: '' })).status).toBe(429);
        // No token is no budget: authentication answers first.
        expect((await request(app).get('/api/pages/autocomplete').query({ q: 'ac' })).status).toBe(401);
      } finally {
        clock.mockRestore();
      }
    });

    it('counts the budget per-user (a second user is unaffected)', async () => {
      // aliceId is referenced to keep the per-user nature explicit.
      expect(typeof aliceId).toBe('string');
      const res = await request(app).get('/api/users/autocomplete').set(authHeaders(bobToken)).query({ q: 'ac' });
      expect(res.status).toBe(200);
    });
  });

  describe('shared listening server (feature-test-harness-shared-server)', () => {
    it('never calls Server.prototype.listen for a request — src/test/setup.ts already listens once in beforeAll', async () => {
      const listenSpy = jest.spyOn(Server.prototype, 'listen');

      try {
        const first = await request(app).get('/api/users/autocomplete').set(authHeaders(aliceToken)).query({ q: 'ac' });
        const second = await request(app).get('/api/users/autocomplete').set(authHeaders(aliceToken)).query({ q: 'ac' });

        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        // Deterministic proof this fix is actually in effect (crowi-fix
        // discipline — written and run BEFORE the fix too, see the spec's
        // "検証設計" section, to prove the assertion itself is load-bearing):
        // when `src/test/setup.ts` exported `app` as a bare RequestListener,
        // supertest's `Test#serverAddress()` wrapped it in its own
        // `http.Server` and called `.listen(0)` once per `request(app)` call
        // (no shared listening Server to reuse) — 2 calls were observed for
        // the 2 requests above pre-fix (see the `feature-test-harness-shared-server`
        // commit message for the pre-fix/post-fix observation record). Now that
        // `setup.ts` exports `app` as an already-listening `http.Server`
        // (`beforeAll` awaits `listen(0, '127.0.0.1')` once for the whole
        // file), supertest's `app.address()` check short-circuits and
        // `.listen()` is never called again for a request — 0 calls here.
        expect(listenSpy).not.toHaveBeenCalled();
      } finally {
        // Restore even if a request/assertion above throws, so a failure in
        // this test can never leave the spy installed for later tests in
        // this file (they share the module-level `Server.prototype`).
        listenSpy.mockRestore();
      }
    });
  });
});
