import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { ClaimPageLinkAccessResponseSchema, GetPageResponseSchema, PageSchema } from '@crowi/api-contract';
import type { SearchableDoc, SearchDriver } from '@crowi/plugin-api';
import Debug from 'debug';
import { mongo, Types } from 'mongoose';
import { ARTIFACT_HARD_MAX_BYTES, ARTIFACT_MIN_MAX_BYTES, ARTIFACT_SCRIPT_DIGEST_META_NAME, DEFAULT_ARTIFACT_MAX_BYTES } from 'src/artifact/constants';
import * as artifactIngest from 'src/artifact/ingest';
import * as artifactPolicy from 'src/artifact/policy';
import { PageContentTypeConflictError } from 'src/models/page';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import * as deletionModule from 'src/service/page-history/deletion';
import { scanUnsequencedRevisions } from 'src/service/page-history/repair';
import { VALID_ARTIFACT_HTML, validArtifactHtml } from 'src/test/artifact-fixtures';
import {
  accessKeyFor,
  captureQueries,
  deletePageRowAfterPrepareRevision,
  failNativeCalls,
  newDriverFailure,
  withPointerGateHeld,
} from 'src/test/authorization-fixtures';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { enableArmsForTest, pushRevisionForTest, resetArmsForTest, updatePageForTest } from 'src/test/page-write-helpers';
import { app, crowi, Fixture, responseBarrier } from 'src/test/setup';
import { authHeaders, createPageViaApi, createTestUser, idempotencyKey } from 'src/test/test-helpers';
import { waitForModel } from 'src/test/wait-for-model';
import { createJwtUtil } from 'src/util/jwt';
import * as pageSearchIndex from 'src/util/page-search-index';
import request from 'supertest';

const cleanupPathPrefix = (prefix: string) => {
  const Page = crowi.model('Page');
  const Revision = crowi.model('Revision');
  const filter = { path: { $regex: `^${prefix}` } };
  return Promise.all([Page.deleteMany(filter), Revision.deleteMany(filter)]);
};

// --- feature-restricted-grant-share-banner Phase 1 test helpers ---------
// Mirrors the local mock-driver helpers in `search.test.ts` — duplicated
// here rather than shared, matching that file's own "not shared" posture.
interface MockSearchDriver extends SearchDriver {
  indexed: SearchableDoc[];
  removed: string[];
}

const buildMockSearchDriver = (): MockSearchDriver => {
  const driver: MockSearchDriver = {
    indexed: [],
    removed: [],
    async index(doc: SearchableDoc) {
      driver.indexed.push(doc);
    },
    async remove(id: string) {
      driver.removed.push(id);
    },
    async query() {
      return { total: 0, hits: [] };
    },
  };
  return driver;
};

const withMockSearchDriver = async (driver: SearchDriver, fn: () => Promise<void>) => {
  if (!crowi.pluginRegistries) {
    throw new Error('pluginRegistries not initialized — Crowi.init() must run first');
  }
  const original = crowi.pluginRegistries.active.search;
  crowi.pluginRegistries.active.search = driver;
  try {
    await fn();
  } finally {
    crowi.pluginRegistries.active.search = original;
  }
};

describe('Routes /api/pages (Hono createPage)', () => {
  const PATH_PREFIX = '/hono-page-create-test/';
  let Page;
  let Revision;
  let accessToken: string;

  beforeAll(async () => {
    Page = crowi.model('Page');
    Revision = crowi.model('Revision');

    ({ accessToken } = await createTestUser({
      name: 'CreatePage Test',
      username: 'createPageTester',
      email: 'create-page-tester@example.com',
    }));
  });

  afterEach(() => cleanupPathPrefix(PATH_PREFIX));

  describe('POST /api/pages', () => {
    it('returns 401 when no Authorization header is provided', async () => {
      const res = await request(app)
        .post('/api/pages')
        .send({ path: `${PATH_PREFIX}no-auth`, body: '# hello' })
        .set('Content-Type', 'application/json');

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('creates a new page when authenticated and returns 200 with the page', async () => {
      const path = `${PATH_PREFIX}basic`;
      const body = '# created via Hono';

      const res = await request(app).post('/api/pages').set(authHeaders(accessToken)).send({ path, body });

      expect(res.status).toBe(200);
      expect(res.body.page).toBeDefined();
      expect(res.body.page.path).toBe(path);
      expect(res.body.page._id).toBeDefined();
      expect(res.body.page.creator.username).toBe('createPageTester');
      expect(res.body.page.revision.body).toBe(body);
      expect(res.body.page.revision.author.username).toBe('createPageTester');
      // Regression guard: `latestRevision` must be the revision id as a plain
      // string (PageResponseSchema.latestRevision: z.string()), not a
      // stringified dump of the whole Revision document. Right after
      // Page.createPage(), `pageData.revision` is a live Document (not yet a
      // bare ObjectId), and Page.populatePageData() used to alias it directly
      // into `latestRevision` instead of capturing just its id.
      expect(res.body.page.latestRevision).toBe(res.body.page.revision._id);
      expect(res.body.page.latestRevision).toMatch(/^[0-9a-f]{24}$/);

      const pageDoc = await Page.findOne({ path });
      expect(pageDoc).not.toBeNull();
      expect(pageDoc.revision).toBeDefined();
      const revisionDoc = await Revision.findById(pageDoc.revision);
      expect(revisionDoc).not.toBeNull();
      expect(revisionDoc.body).toBe(body);
      expect(revisionDoc.path).toBe(path);
    });

    it('returns 400 PAGE_EXISTS when posting to an existing path twice', async () => {
      const path = `${PATH_PREFIX}duplicate`;
      const headers = authHeaders(accessToken);

      const first = await request(app).post('/api/pages').set(headers).send({ path, body: '# first' });
      expect(first.status).toBe(200);

      const second = await request(app).post('/api/pages').set(headers).send({ path, body: '# second' });
      expect(second.status).toBe(400);
      expect(second.body.error.code).toBe('PAGE_EXISTS');
    });

    // feature-page-link-space-paths Phase 1: `Page.isCreatableName`
    // forbids a literal '+' (models/page.ts:884) because the web's
    // `+`-as-encoded-space contract (`pagePathToHref` /
    // `decodePagePathFromUrl`, page-path.ts:198-218) means a page whose
    // `path` contains a literal '+' is unreachable by URL for anyone but
    // its creator. Draft creation (draft.test.ts:98-104, `invalid_path`
    // error shape) and rename (below, `PAGE_INVALID_NAME`) already gate on
    // this same check — createPage was the one path missing it.
    it('returns 400 PAGE_INVALID_NAME when the path contains a literal "+"', async () => {
      const path = `${PATH_PREFIX}a+b`;
      const res = await request(app).post('/api/pages').set(authHeaders(accessToken)).send({ path, body: '# plus' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('PAGE_INVALID_NAME');

      const created = await Page.findOne({ path });
      expect(created).toBeNull();
    });

    it('returns 400 PAGE_INVALID_NAME when the path contains a control character', async () => {
      for (const path of [`${PATH_PREFIX}line\nbreak`, `${PATH_PREFIX}tab\there`]) {
        const res = await request(app).post('/api/pages').set(authHeaders(accessToken)).send({ path, body: '# control' });
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('PAGE_INVALID_NAME');
        expect(await Page.findOne({ path })).toBeNull();
      }
    });
  });
});

describe('Routes /api/pages (Hono updatePage)', () => {
  const PATH_PREFIX = '/hono-page-update-test/';
  let Page;
  let Revision;
  let accessToken: string;
  let otherAccessToken: string;

  beforeAll(async () => {
    Page = crowi.model('Page');
    Revision = crowi.model('Revision');

    [{ accessToken }, { accessToken: otherAccessToken }] = await Promise.all([
      createTestUser({ name: 'UpdatePage Test', username: 'updatePageTester', email: 'update-page-tester@example.com' }),
      createTestUser({ name: 'UpdatePage Other', username: 'updatePageOther', email: 'update-page-other@example.com' }),
    ]);
  });

  afterEach(() => cleanupPathPrefix(PATH_PREFIX));

  describe('PUT /api/pages', () => {
    it('returns 401 when no Authorization header is provided', async () => {
      const res = await request(app).put('/api/pages').send({ page_id: '000000000000000000000000', body: '# updated' }).set('Content-Type', 'application/json');

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('updates an existing page when authenticated and returns 200 with new revision', async () => {
      const path = `${PATH_PREFIX}basic`;
      const headers = authHeaders(accessToken);

      const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# initial' });
      expect(createRes.status).toBe(200);

      const createdPageId = createRes.body.page._id;
      const initialRevisionId = createRes.body.page.revision._id;

      const updatedBody = '# updated body';
      const updateRes = await request(app).put('/api/pages').set(headers).send({ page_id: createdPageId, body: updatedBody, revision_id: initialRevisionId });

      expect(updateRes.status).toBe(200);
      expect(updateRes.body.page._id).toBe(createdPageId);
      expect(updateRes.body.page.path).toBe(path);
      expect(updateRes.body.page.revision._id).not.toBe(initialRevisionId);
      expect(updateRes.body.page.revision.body).toBe(updatedBody);
      expect(updateRes.body.page.creator.username).toBe('updatePageTester');
      expect(updateRes.body.page.revision.author.username).toBe('updatePageTester');
      // Same aliasing bug reproduces on updatePage: Page.pushRevision() also
      // assigns a live Revision Document to `pageData.revision` right before
      // populatePageData() runs.
      expect(updateRes.body.page.latestRevision).toBe(updateRes.body.page.revision._id);
      expect(updateRes.body.page.latestRevision).toMatch(/^[0-9a-f]{24}$/);

      const pageDoc = await Page.findById(createdPageId);
      expect(pageDoc.revision.toString()).not.toBe(initialRevisionId);
      const newRevisionDoc = await Revision.findById(pageDoc.revision);
      expect(newRevisionDoc).not.toBeNull();
      expect(newRevisionDoc.body).toBe(updatedBody);
      expect(newRevisionDoc.path).toBe(path);
    });

    it('returns 409 PAGE_REVISION_ERROR when revision_id is stale', async () => {
      const path = `${PATH_PREFIX}conflict`;
      const headers = authHeaders(accessToken);

      const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# initial' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;
      const staleRevisionId = createRes.body.page.revision._id;

      const firstUpdate = await request(app).put('/api/pages').set(headers).send({ page_id: pageId, body: '# first update', revision_id: staleRevisionId });
      expect(firstUpdate.status).toBe(200);

      const conflictRes = await request(app).put('/api/pages').set(headers).send({ page_id: pageId, body: '# stale update', revision_id: staleRevisionId });

      expect(conflictRes.status).toBe(409);
      expect(conflictRes.body.error.code).toBe('PAGE_REVISION_ERROR');
    });

    it('returns 404 PAGE_NOT_FOUND for unknown page_id', async () => {
      const res = await request(app).put('/api/pages').set(authHeaders(accessToken)).send({ page_id: '000000000000000000000000', body: '# nope' });

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('returns 404 PAGE_NOT_FOUND when caller is not granted access', async () => {
      const path = `${PATH_PREFIX}private`;
      const ownerHeaders = authHeaders(accessToken);
      const otherHeaders = authHeaders(otherAccessToken);

      // OWNER-grant (4) page so other users cannot access it.
      const createRes = await request(app).post('/api/pages').set(ownerHeaders).send({ path, body: '# private', grant: 4 });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      const res = await request(app).put('/api/pages').set(otherHeaders).send({ page_id: pageId, body: '# unauthorized update' });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');

      const pageDoc = await Page.findById(pageId).populate<{ revision: { body: string } }>('revision');
      expect(pageDoc.revision.body).toBe('# private');
    });

    it('rejects any grant on a body update with 400 VALIDATION_ERROR and writes nothing', async () => {
      const path = `${PATH_PREFIX}bad-grant`;
      const headers = authHeaders(accessToken);

      const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# initial' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      const revisionBefore = createRes.body.page.revision._id;
      for (const grant of [99, 1, 4]) {
        const res = await request(app).put('/api/pages').set(headers).send({ page_id: pageId, body: '# updated', grant });
        expect({ grant, status: res.status, code: res.body.error?.code }).toEqual({ grant, status: 400, code: 'VALIDATION_ERROR' });
      }
      const after = await crowi.model('Page').findById(pageId).lean();
      expect(String(after.revision)).toBe(revisionBefore);
      expect(after.grant).toBe(1);
    });
  });
});

describe('Routes /api/pages/grant (Hono setPageGrant)', () => {
  const PATH_PREFIX = '/hono-page-grant-test/';
  let Page;
  let accessToken: string;
  let otherAccessToken: string;

  beforeAll(async () => {
    Page = crowi.model('Page');

    [{ accessToken }, { accessToken: otherAccessToken }] = await Promise.all([
      createTestUser({ name: 'Grant Test', username: 'grantTester', email: 'grant-tester@example.com' }),
      createTestUser({ name: 'Grant Other', username: 'grantOther', email: 'grant-other@example.com' }),
    ]);
  });

  afterEach(() => cleanupPathPrefix(PATH_PREFIX));

  describe('PUT /api/pages/grant', () => {
    it('returns 401 when no Authorization header is provided', async () => {
      const res = await request(app).put('/api/pages/grant').send({ page_id: '000000000000000000000000', grant: 4 }).set('Content-Type', 'application/json');

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('updates only the grant without pushing a new revision', async () => {
      const path = `${PATH_PREFIX}basic`;
      const headers = authHeaders(accessToken);

      const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# initial' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;
      const revisionId = createRes.body.page.revision._id;
      expect(createRes.body.page.grant).toBe(1);

      const res = await request(app).put('/api/pages/grant').set(headers).send({ page_id: pageId, grant: 4 });
      expect(res.status).toBe(200);
      expect(res.body.page._id).toBe(pageId);
      expect(res.body.page.grant).toBe(4);

      const pageDoc = await Page.findById(pageId);
      expect(pageDoc.grant).toBe(4);
      // Grant-only change must NOT create a new revision.
      expect(pageDoc.revision.toString()).toBe(revisionId);
    });

    it('returns 400 INVALID_GRANT for out-of-range grant values', async () => {
      const path = `${PATH_PREFIX}bad-grant`;
      const headers = authHeaders(accessToken);

      const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# initial' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      const res = await request(app).put('/api/pages/grant').set(headers).send({ page_id: pageId, grant: 99 });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_GRANT');
    });

    it('returns 404 PAGE_NOT_FOUND for unknown page_id', async () => {
      const res = await request(app).put('/api/pages/grant').set(authHeaders(accessToken)).send({ page_id: '000000000000000000000000', grant: 4 });

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('returns 404 PAGE_NOT_FOUND when caller is not granted access', async () => {
      const path = `${PATH_PREFIX}private`;
      const ownerHeaders = authHeaders(accessToken);
      const otherHeaders = authHeaders(otherAccessToken);

      // OWNER-grant (4) page so other users cannot access it.
      const createRes = await request(app).post('/api/pages').set(ownerHeaders).send({ path, body: '# private', grant: 4 });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      const res = await request(app).put('/api/pages/grant').set(otherHeaders).send({ page_id: pageId, grant: 1 });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');

      const pageDoc = await Page.findById(pageId);
      expect(pageDoc.grant).toBe(4);
    });

    // RFC-0021 Phase 2c-1 AC-2
    it('setting the SAME grant still returns 200 with the unchanged response shape, and creates no history event', async () => {
      const path = `${PATH_PREFIX}same-grant`;
      const headers = authHeaders(accessToken);

      const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# initial' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;
      expect(createRes.body.page.grant).toBe(1);

      const res = await request(app).put('/api/pages/grant').set(headers).send({ page_id: pageId, grant: 1 });
      expect(res.status).toBe(200);
      expect(res.body.page._id).toBe(pageId);
      expect(res.body.page.grant).toBe(1);

      const PageHistoryEvent = crowi.model('PageHistoryEvent');
      expect(await PageHistoryEvent.countDocuments({ page: pageId })).toBe(0);
    });

    // RFC-0021 Phase 2c-1 AC-6
    it('a jammed outbox makes the grant change fail with 400, and leaves the DB grant unchanged', async () => {
      const path = `${PATH_PREFIX}jammed-outbox`;
      const headers = authHeaders(accessToken);

      const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# initial' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      // A malformed `page_event` outbox entry (no `event`) — `materializePendingEntry`
      // always throws on it, so the grant command's drain-assist budget is
      // reliably exhausted.
      await Page.updateOne({ _id: pageId }, { $set: { pendingHistoryEntry: { entryId: new Types.ObjectId(), type: 'page_event' } } });

      const res = await request(app).put('/api/pages/grant').set(headers).send({ page_id: pageId, grant: 4 });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('PAGE_GRANT_UPDATE_FAILED');

      const pageDoc = await Page.findById(pageId);
      expect(pageDoc.grant).toBe(1);
    });

    describe('the top page `/`', () => {
      afterEach(async () => {
        await Page.deleteMany({ path: '/' });
      });

      it('refuses every non-public grant with 400 TOP_PAGE_GRANT_PUBLIC_ONLY and keeps `/` public', async () => {
        const headers = authHeaders(accessToken);
        const createRes = await request(app).post('/api/pages').set(headers).send({ path: '/', body: '# top', grant: 4 });
        expect(createRes.status).toBe(200);
        expect(createRes.body.page.grant).toBe(1);
        const pageId = createRes.body.page._id;

        for (const grant of [2, 3, 4]) {
          const res = await request(app).put('/api/pages/grant').set(headers).send({ page_id: pageId, grant });
          expect(res.status).toBe(400);
          expect(res.body.error).toEqual({ code: 'TOP_PAGE_GRANT_PUBLIC_ONLY', message: 'The top page is always public.' });
        }
        expect((await Page.findById(pageId)).grant).toBe(1);

        const publicRes = await request(app).put('/api/pages/grant').set(headers).send({ page_id: pageId, grant: 1 });
        expect(publicRes.status).toBe(200);
        expect(publicRes.body.page.grant).toBe(1);
      });

      it('answers 404 to a caller who cannot manage `/`, as for any other Page', async () => {
        const ownerHeaders = authHeaders(accessToken);
        const createRes = await request(app).post('/api/pages').set(ownerHeaders).send({ path: '/', body: '# top' });
        expect(createRes.status).toBe(200);
        // A stored non-public `/` from before the guard: only its owner may manage it.
        await Page.updateOne({ _id: createRes.body.page._id }, { $set: { grant: 4 } });
        const res = await request(app).put('/api/pages/grant').set(authHeaders(otherAccessToken)).send({ page_id: createRes.body.page._id, grant: 2 });
        expect(res.status).toBe(404);
      });
    });
  });

  // feature-page-grant-chip-menu — the header chip drives this exact route, so
  // who may call it and what it leaves untouched are pinned here.
  describe('PUT /api/pages/grant — header chip contract', () => {
    let adminToken: string;
    let thirdToken: string;
    let ownerId: string;
    let otherId: string;
    let thirdId: string;
    let adminId: string;
    let Revision;
    let PageHistoryEvent;

    beforeAll(async () => {
      Revision = crowi.model('Revision');
      PageHistoryEvent = crowi.model('PageHistoryEvent');
      const [owner, other, third, admin] = await Promise.all([
        createTestUser({ name: 'Chip Owner', username: 'chipOwner', email: 'chip-owner@example.com' }),
        createTestUser({ name: 'Chip Other', username: 'chipOther', email: 'chip-other@example.com' }),
        createTestUser({ name: 'Chip Third', username: 'chipThird', email: 'chip-third@example.com' }),
        createTestUser({ name: 'Chip Admin', username: 'chipAdmin', email: 'chip-admin@example.com', admin: true }),
      ]);
      accessToken = owner.accessToken;
      otherAccessToken = other.accessToken;
      thirdToken = third.accessToken;
      adminToken = admin.accessToken;
      ownerId = String(owner.user._id);
      otherId = String(other.user._id);
      thirdId = String(third.user._id);
      adminId = String(admin.user._id);
    });

    const snapshot = async (pageId: string) => {
      const page = await Page.findById(pageId).lean();
      const revisions = await Revision.find({ page: pageId }).sort({ _id: 1 }).lean();
      const events = await PageHistoryEvent.find({ page: pageId }).lean();
      return { page, revisions, events };
    };
    const put = (token: string, pageId: string, grant: number) => request(app).put('/api/pages/grant').set(authHeaders(token)).send({ page_id: pageId, grant });
    const oauth = (userId: string, scopes: string[]) =>
      createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user: { _id: userId } as never, scopes, clientId: 'grant-chip-test-client' });

    it('lets a non-creator and an admin who can view a public page change its grant (creator is not required)', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}non-creator`, '# body');

      const byOther = await put(otherAccessToken, page._id, 2);
      expect(byOther.status).toBe(200);
      expect(byOther.body.page.grant).toBe(2);

      const second = await createPageViaApi(accessToken, `${PATH_PREFIX}admin-viewer`, '# body');
      const byAdmin = await put(adminToken, second._id, 4);
      expect(byAdmin.status).toBe(200);
      expect(byAdmin.body.page.grant).toBe(4);
    });

    it('rejects an unauthenticated call (401) and a token with only pages:read (403) without touching the page, and accepts pages:write', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}scopes`, '# body');
      const before = await snapshot(page._id);

      const anonymous = await request(app).put('/api/pages/grant').send({ page_id: page._id, grant: 4 });
      expect(anonymous.status).toBe(401);

      const readOnly = await put(oauth(ownerId, ['pages:read']), page._id, 4);
      expect(readOnly.status).toBe(403);
      expect(readOnly.body.error.code).toBe('INSUFFICIENT_SCOPE');
      expect(await snapshot(page._id)).toEqual(before);

      const writable = await put(oauth(ownerId, ['pages:read', 'pages:write']), page._id, 4);
      expect(writable.status).toBe(200);
      expect(writable.body.page.grant).toBe(4);
    });

    it('answers 404 to someone who cannot view the page and changes neither the page nor its history', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}hidden`, '# body', 4);
      const before = await snapshot(page._id);

      const res = await put(thirdToken, page._id, 1);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
      expect(await snapshot(page._id)).toEqual(before);
    });

    describe('grantedUsers rebuild', () => {
      const makeSpecified = async (name: string, grantees: string[]) => {
        const page = await createPageViaApi(accessToken, `${PATH_PREFIX}${name}`, '# body');
        await Page.updateOne({ _id: page._id }, { $set: { grant: 3, grantedUsers: grantees } });
        return page;
      };
      const grantedUsersOf = async (pageId: string) => ((await Page.findById(pageId).lean()).grantedUsers as unknown[]).map(String).sort();

      it('clears grantedUsers when a specified page becomes public', async () => {
        const page = await makeSpecified('spec-to-public', [ownerId, otherId, thirdId]);
        const res = await put(otherAccessToken, page._id, 1);
        expect(res.status).toBe(200);
        expect(await grantedUsersOf(page._id)).toEqual([]);
      });

      it('keeps only the actor and the creator when a specified page becomes non-public, dropping other former grantees', async () => {
        const page = await makeSpecified('spec-to-owner', [ownerId, otherId, thirdId]);
        const res = await put(otherAccessToken, page._id, 4);
        expect(res.status).toBe(200);
        expect(await grantedUsersOf(page._id)).toEqual([ownerId, otherId].sort());
      });

      it('lists the creator once when the creator is the actor', async () => {
        const page = await makeSpecified('spec-dedupe', [ownerId, otherId]);
        const res = await put(accessToken, page._id, 2);
        expect(res.status).toBe(200);
        expect(await grantedUsersOf(page._id)).toEqual([ownerId]);
        expect(adminId).not.toBe(ownerId);
      });
    });

    describe('revisions and artifact payload', () => {
      it('leaves the Revision set, current revision pointer, body and content type unchanged for a normal page', async () => {
        const page = await createPageViaApi(accessToken, `${PATH_PREFIX}norev`, '# body');
        const before = await snapshot(page._id);

        const res = await put(accessToken, page._id, 4);
        expect(res.status).toBe(200);

        const after = await snapshot(page._id);
        expect(after.revisions).toEqual(before.revisions);
        expect(String(after.page.revision)).toBe(String(before.page.revision));
        expect(after.page.contentType).toBe(before.page.contentType);
      });

      it('leaves an artifact page body and kind untouched', async () => {
        const user = await crowi.model('User').findById(ownerId);
        const created = await Page.create({ path: `${PATH_PREFIX}artifact`, creator: ownerId, lastUpdateUser: ownerId, grant: 1, grantedUsers: [] });
        const html = validArtifactHtml();
        const revision = await Revision.prepareRevision(created, html, user, { contentType: 'artifact', artifactPreWrite: { ok: true, body: html } });
        const page = await pushRevisionForTest(created, revision, user);
        const before = await snapshot(String(page._id));
        expect(before.page.contentType).toBe('artifact');

        const res = await put(accessToken, String(page._id), 2);
        expect(res.status).toBe(200);
        expect(res.body.page.contentType).toBe('artifact');

        const after = await snapshot(String(page._id));
        expect(after.page.grant).toBe(2);
        expect(after.revisions).toEqual(before.revisions);
        expect(String(after.page.revision)).toBe(String(before.page.revision));
        expect(after.revisions[0].body).toBe(html);
      });
    });

    describe('history', () => {
      it('records exactly one visibility_changed event with from / to / actor / source for a ready page, and no new revision', async () => {
        const page = await createPageViaApi(accessToken, `${PATH_PREFIX}ready-event`, '# body');
        const before = await snapshot(page._id);
        expect(before.page.historyTracking?.state).toBe('ready');

        const res = await put(otherAccessToken, page._id, 4);
        expect(res.status).toBe(200);

        const events = await PageHistoryEvent.find({ page: page._id, kind: 'visibility_changed' }).lean();
        expect(events).toHaveLength(1);
        expect(events[0].payload).toEqual({ fromGrant: 1, toGrant: 4 });
        expect(String(events[0].actor)).toBe(otherId);
        expect(events[0].source).toBe('web');
        expect((await snapshot(page._id)).revisions).toEqual(before.revisions);

        const timeline = await request(app).get(`/api/pages/${page._id}/history`).set(authHeaders(accessToken));
        expect(timeline.status).toBe(200);
        expect(timeline.body.entries.filter((e: { type: string }) => e.type !== 'content_revision')).toHaveLength(1);
      });

      it('writes no event for a same-grant call', async () => {
        const page = await createPageViaApi(accessToken, `${PATH_PREFIX}same-event`, '# body');
        const res = await put(accessToken, page._id, 1);
        expect(res.status).toBe(200);
        expect(await PageHistoryEvent.countDocuments({ page: page._id })).toBe(0);
      });

      it('applies the grant to an untracked page without writing an event', async () => {
        const created = await createPageViaApi(accessToken, `${PATH_PREFIX}untracked`, '# body');
        await Page.updateOne({ _id: created._id }, { $unset: { historyTracking: 1 } });
        const untracked = await Page.findById(created._id).lean();
        const res = await put(accessToken, String(untracked._id), 4);
        expect(res.status).toBe(200);
        expect((await Page.findById(untracked._id).lean()).grant).toBe(4);
        expect(await PageHistoryEvent.countDocuments({ page: untracked._id })).toBe(0);
      });
    });
  });
});

describe('Routes /api/pages/rename (Hono renamePage)', () => {
  const PATH_PREFIX = '/hono-page-rename-test/';
  let Page;
  let Revision;
  let accessToken: string;
  let otherAccessToken: string;

  beforeAll(async () => {
    Page = crowi.model('Page');
    Revision = crowi.model('Revision');

    [{ accessToken }, { accessToken: otherAccessToken }] = await Promise.all([
      createTestUser({ name: 'RenamePage Test', username: 'renamePageTester', email: 'rename-page-tester@example.com' }),
      createTestUser({ name: 'RenamePage Other', username: 'renamePageOther', email: 'rename-page-other@example.com' }),
    ]);
  });

  afterEach(() => cleanupPathPrefix(PATH_PREFIX));

  describe('POST /api/pages/rename', () => {
    it('returns 401 when no Authorization header is provided', async () => {
      const res = await request(app)
        .post('/api/pages/rename')
        .send({ page_id: '000000000000000000000000', new_path: `${PATH_PREFIX}target` })
        .set('Content-Type', 'application/json');

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('renames a page when authenticated and returns 200 with the new path', async () => {
      const fromPath = `${PATH_PREFIX}from-basic`;
      const toPath = `${PATH_PREFIX}to-basic`;
      const headers = authHeaders(accessToken);

      const createRes = await request(app).post('/api/pages').set(headers).send({ path: fromPath, body: '# initial' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      const res = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: pageId, new_path: toPath });

      expect(res.status).toBe(200);
      expect(res.body.page._id).toBe(pageId);
      expect(res.body.page.path).toBe(toPath);

      const pageDoc = await Page.findById(pageId);
      expect(pageDoc.path).toBe(toPath);
      const revisionDoc = await Revision.findById(pageDoc.revision);
      expect(revisionDoc.path).toBe(toPath);

      // No redirect page should exist when create_redirect is omitted/false.
      const redirectPage = await Page.findOne({ path: fromPath });
      expect(redirectPage).toBeNull();
    });

    it('refuses to rename a user home page (/user/<username>) with 400 PAGE_INVALID_NAME', async () => {
      const headers = authHeaders(accessToken);
      const homePath = '/user/renamePageTester';

      const createRes = await request(app).post('/api/pages').set(headers).send({ path: homePath, body: '# home' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      const res = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: pageId, new_path: `${PATH_PREFIX}moved-home` });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('PAGE_INVALID_NAME');

      // The page must stay at its home path.
      const pageDoc = await Page.findById(pageId);
      expect(pageDoc.path).toBe(homePath);
    });

    it('refuses to rename a page onto a user home path (/user/<name>) with 400 PAGE_INVALID_NAME', async () => {
      const headers = authHeaders(accessToken);
      const fromPath = `${PATH_PREFIX}rename-onto-home`;

      const createRes = await request(app).post('/api/pages').set(headers).send({ path: fromPath, body: '# x' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      const res = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: pageId, new_path: '/user/renamePageTester' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('PAGE_INVALID_NAME');

      // The source page must stay where it is.
      const pageDoc = await Page.findById(pageId);
      expect(pageDoc.path).toBe(fromPath);
    });

    it('creates a redirect page at the old path when create_redirect=true', async () => {
      const fromPath = `${PATH_PREFIX}from-redirect`;
      const toPath = `${PATH_PREFIX}to-redirect`;
      const headers = authHeaders(accessToken);

      const createRes = await request(app).post('/api/pages').set(headers).send({ path: fromPath, body: '# initial' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      const res = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: pageId, new_path: toPath, create_redirect: true });

      expect(res.status).toBe(200);
      expect(res.body.page.path).toBe(toPath);

      const redirectPage = await Page.findOne({ path: fromPath });
      expect(redirectPage).not.toBeNull();
      expect(redirectPage.redirectTo).toBe(toPath);
    });

    it('creates a redirect page when renaming to a portal path with create_redirect (portalize keeps links working)', async () => {
      const fromPath = `${PATH_PREFIX}from-portal`;
      const toPath = `${PATH_PREFIX}to-portal/`;
      const headers = authHeaders(accessToken);

      const createRes = await request(app).post('/api/pages').set(headers).send({ path: fromPath, body: '# initial' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      const res = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: pageId, new_path: toPath, create_redirect: true });

      expect(res.status).toBe(200);
      expect(res.body.page.path).toBe(toPath);

      // A portal destination now honours create_redirect (it used to be
      // skipped for `/`-suffixed targets) so links to the old path resolve.
      const redirectPage = await Page.findOne({ path: fromPath });
      expect(redirectPage).not.toBeNull();
      expect(redirectPage.redirectTo).toBe(toPath);
    });

    it('returns 404 PAGE_NOT_FOUND for unknown page_id', async () => {
      const res = await request(app)
        .post('/api/pages/rename')
        .set(authHeaders(accessToken))
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: '000000000000000000000000', new_path: `${PATH_PREFIX}nope` });

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('returns 404 PAGE_NOT_FOUND when caller is not granted access', async () => {
      const fromPath = `${PATH_PREFIX}private`;
      const toPath = `${PATH_PREFIX}private-renamed`;
      const ownerHeaders = authHeaders(accessToken);
      const otherHeaders = authHeaders(otherAccessToken);

      // OWNER-grant (4) page so other users cannot access it.
      const createRes = await request(app).post('/api/pages').set(ownerHeaders).send({ path: fromPath, body: '# private', grant: 4 });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      const res = await request(app)
        .post('/api/pages/rename')
        .set(otherHeaders)
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: pageId, new_path: toPath });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');

      // The page must remain at its original path.
      const pageDoc = await Page.findById(pageId);
      expect(pageDoc.path).toBe(fromPath);
    });

    it('returns 400 PAGE_INVALID_NAME for forbidden destination paths', async () => {
      const fromPath = `${PATH_PREFIX}from-forbidden`;
      const headers = authHeaders(accessToken);

      const createRes = await request(app).post('/api/pages').set(headers).send({ path: fromPath, body: '# initial' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      const res = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: pageId, new_path: '/admin/foo' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('PAGE_INVALID_NAME');

      const pageDoc = await Page.findById(pageId);
      expect(pageDoc.path).toBe(fromPath);
    });

    it('refuses a new path with a control character, and still reads and renames the pages that already have one', async () => {
      const headers = authHeaders(accessToken);
      const rename = (body: Record<string, unknown>) => request(app).post('/api/pages/rename').set(headers).set('Idempotency-Key', idempotencyKey()).send(body);
      const [root, child] = await Promise.all(
        ['control-root', 'control-root/child'].map(async (name) => {
          const res = await request(app)
            .post('/api/pages')
            .set(headers)
            .send({ path: `${PATH_PREFIX}${name}`, body: '# page' });
          return res.body.page as { _id: string; revision: { _id: string } };
        }),
      );
      const oldChildPath = `${PATH_PREFIX}control-root/chi\nld`;
      await Page.collection.updateOne({ _id: new Types.ObjectId(child._id) }, { $set: { path: oldChildPath } });

      const newPath = `${PATH_PREFIX}control\nmoved`;
      const refused = await rename({ page_id: root._id, new_path: newPath });
      expect({ status: refused.status, code: refused.body.error?.code }).toEqual({ status: 400, code: 'PAGE_INVALID_NAME' });
      const preview = await request(app).post('/api/pages/move-preview').set(headers).send({ page_id: root._id, new_path: newPath });
      expect({ status: preview.status, code: preview.body.error?.code }).toEqual({ status: 400, code: 'PAGE_INVALID_NAME' });
      const folder = await request(app)
        .post('/api/pages/rename-subtree')
        .set(headers)
        .set('Idempotency-Key', idempotencyKey())
        .send({ old_path: `${PATH_PREFIX}control-root`, new_path: newPath });
      expect({ status: folder.status, code: folder.body.error?.code }).toEqual({ status: 400, code: 'PAGE_INVALID_NAME' });

      expect((await request(app).get('/api/pages').set(headers).query({ path: oldChildPath })).status).toBe(200);
      const moved = await rename({ page_id: root._id, new_path: `${PATH_PREFIX}control-moved`, include_descendants: true });
      expect(moved.status).toBe(200);
      expect((await Page.findById(child._id)).path).toBe(`${PATH_PREFIX}control-moved/chi\nld`);
      expect((await rename({ page_id: child._id, new_path: `${PATH_PREFIX}control-moved/child` })).status).toBe(200);
    });

    it('returns 400 PAGE_EXISTS when the destination path is already taken by a non-redirect page', async () => {
      const fromPath = `${PATH_PREFIX}from-conflict`;
      const occupiedPath = `${PATH_PREFIX}occupied`;
      const headers = authHeaders(accessToken);

      const createSource = await request(app).post('/api/pages').set(headers).send({ path: fromPath, body: '# source' });
      expect(createSource.status).toBe(200);
      const pageId = createSource.body.page._id;

      const createOccupied = await request(app).post('/api/pages').set(headers).send({ path: occupiedPath, body: '# occupied' });
      expect(createOccupied.status).toBe(200);

      const res = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: pageId, new_path: occupiedPath });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('PAGE_EXISTS');

      const pageDoc = await Page.findById(pageId);
      expect(pageDoc.path).toBe(fromPath);
    });

    it('overwrites a redirect page sitting at the destination path', async () => {
      const stalePath = `${PATH_PREFIX}stale-redirect`;
      const intermediatePath = `${PATH_PREFIX}intermediate`;
      const finalPath = `${PATH_PREFIX}final`;
      const headers = authHeaders(accessToken);

      // Create page A at stalePath, then rename to intermediatePath with
      // create_redirect=true: a redirect page is left at stalePath.
      const createA = await request(app).post('/api/pages').set(headers).send({ path: stalePath, body: '# A' });
      expect(createA.status).toBe(200);
      const pageAId = createA.body.page._id;
      const renameA = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: pageAId, new_path: intermediatePath, create_redirect: true });
      expect(renameA.status).toBe(200);

      // Seed WATCH/IGNORE and inbound/outbound Backlink fixtures on the
      // redirect stub left at stalePath, after draining the rename's own
      // create-event side effects (auto-watch / backlink writer) so the
      // baseline is deterministic before adding test-specific rows.
      await crowi.drainSideEffects();
      const Watcher = crowi.model('Watcher');
      const Backlink = crowi.model('Backlink');
      const stub = await Page.findOne({ path: stalePath });
      const otherUserId = new Types.ObjectId();
      await Watcher.upsertWatcher(otherUserId, 'Page', stub._id, Watcher.STATUS_IGNORE);
      await Backlink.create({ page: stub._id, fromPage: new Types.ObjectId(), fromRevision: new Types.ObjectId() }); // inbound
      await Backlink.create({ page: new Types.ObjectId(), fromPage: stub._id, fromRevision: new Types.ObjectId() }); // outbound

      // Create page B at finalPath, then rename to stalePath. The existing
      // redirect page at stalePath should be unlinked and the rename succeed.
      const createB = await request(app).post('/api/pages').set(headers).send({ path: finalPath, body: '# B' });
      expect(createB.status).toBe(200);
      const pageBId = createB.body.page._id;

      const res = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: pageBId, new_path: stalePath });

      expect(res.status).toBe(200);
      expect(res.body.page._id).toBe(pageBId);
      expect(res.body.page.path).toBe(stalePath);

      // Page B now lives at stalePath and the old redirect record is gone.
      const pagesAtStale = await Page.find({ path: stalePath });
      expect(pagesAtStale).toHaveLength(1);
      expect(pagesAtStale[0]._id.toString()).toBe(pageBId);
      expect(pagesAtStale[0].redirectTo).toBeNull();

      // The unlinked stub's WATCH/IGNORE and inbound/outbound Backlink rows
      // are gone too (AC-5).
      expect(await Watcher.countDocuments({ targetModel: 'Page', target: stub._id })).toBe(0);
      expect(await Backlink.countDocuments({ $or: [{ page: stub._id }, { fromPage: stub._id }] })).toBe(0);
    });

    it('returns 409 PAGE_REVISION_ERROR when revision_id is stale', async () => {
      const fromPath = `${PATH_PREFIX}from-revision`;
      const toPath = `${PATH_PREFIX}to-revision`;
      const headers = authHeaders(accessToken);

      const createRes = await request(app).post('/api/pages').set(headers).send({ path: fromPath, body: '# initial' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;
      const staleRevisionId = createRes.body.page.revision._id;

      // Update the page so the original revision becomes stale.
      const update = await request(app).put('/api/pages').set(headers).send({ page_id: pageId, body: '# bumped', revision_id: staleRevisionId });
      expect(update.status).toBe(200);

      const res = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: pageId, new_path: toPath, revision_id: staleRevisionId });

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('PAGE_REVISION_ERROR');

      const pageDoc = await Page.findById(pageId);
      expect(pageDoc.path).toBe(fromPath);
    });

    it('returns renamed_count: 1 for a single-page rename', async () => {
      const fromPath = `${PATH_PREFIX}count-from`;
      const toPath = `${PATH_PREFIX}count-to`;
      const headers = authHeaders(accessToken);

      const createRes = await request(app).post('/api/pages').set(headers).send({ path: fromPath, body: '# c' });
      const pageId = createRes.body.page._id;

      const res = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: pageId, new_path: toPath });

      expect(res.status).toBe(200);
      expect(res.body.renamed_count).toBe(1);
    });
  });

  describe('POST /api/pages/rename — Idempotency-Key (RFC-0021 Phase 2c-2a)', () => {
    const createPage = async (headers: Record<string, string>, path: string) => {
      const res = await request(app).post('/api/pages').set(headers).send({ path, body: '# body' });
      return res.body.page._id;
    };

    it('AC-8: rejects a single-page rename with no key', async () => {
      const headers = authHeaders(accessToken);
      const pageId = await createPage(headers, `${PATH_PREFIX}idem-missing`);

      const res = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .send({ page_id: pageId, new_path: `${PATH_PREFIX}idem-missing-moved` });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
      // The page must not have moved.
      const unchanged = await Page.findById(pageId);
      expect(unchanged.path).toBe(`${PATH_PREFIX}idem-missing`);
    });

    it('AC-9: replays the same key + same body without renaming twice', async () => {
      const headers = authHeaders(accessToken);
      const pageId = await createPage(headers, `${PATH_PREFIX}idem-replay`);
      const key = idempotencyKey();
      const body = { page_id: pageId, new_path: `${PATH_PREFIX}idem-replay-moved` };

      const first = await request(app).post('/api/pages/rename').set(headers).set('Idempotency-Key', key).send(body);
      expect(first.status).toBe(200);
      expect(first.headers['idempotency-replayed']).toBeUndefined();

      const second = await request(app).post('/api/pages/rename').set(headers).set('Idempotency-Key', key).send(body);

      expect(second.status).toBe(200);
      expect(second.headers['idempotency-replayed']).toBe('true');
      // One move, one event — the replay answered from the current projection.
      const PageHistoryEvent = crowi.model('PageHistoryEvent');
      expect(await PageHistoryEvent.countDocuments({ page: pageId, kind: 'page_renamed' })).toBe(1);
    });

    it('AC-10: rejects the same key with a different destination', async () => {
      const headers = authHeaders(accessToken);
      const pageId = await createPage(headers, `${PATH_PREFIX}idem-conflict`);
      const key = idempotencyKey();

      const first = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', key)
        .send({ page_id: pageId, new_path: `${PATH_PREFIX}idem-conflict-a` });
      expect(first.status).toBe(200);

      const second = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', key)
        .send({ page_id: pageId, new_path: `${PATH_PREFIX}idem-conflict-b` });

      expect(second.status).toBe(409);
      expect(second.body.error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
    });

    it('AC-11: a destination that is already taken stays a 400 PAGE_EXISTS and records no operation', async () => {
      const headers = authHeaders(accessToken);
      const otherHeaders = authHeaders(otherAccessToken);
      const pageId = await createPage(headers, `${PATH_PREFIX}idem-exists-src`);
      // Owned by someone else, so it cannot be unlinked out of the way.
      const occupied = `${PATH_PREFIX}idem-exists-dest`;
      await createPage(otherHeaders, occupied);

      const PageHistoryOperation = crowi.model('PageHistoryOperation');
      const before = await PageHistoryOperation.countDocuments({});

      const res = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: pageId, new_path: occupied });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('PAGE_EXISTS');
      // Validation runs before the record is written, so a rejected request
      // never burns its key.
      expect(await PageHistoryOperation.countDocuments({})).toBe(before);
    });

    it('AC-18: rejects a subtree rename with no key', async () => {
      const headers = authHeaders(accessToken);
      const rootPath = `${PATH_PREFIX}tree-idem-missing`;
      const rootId = await createPage(headers, rootPath);

      const res = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .send({ page_id: rootId, new_path: `${PATH_PREFIX}tree-idem-missing-moved`, include_descendants: true });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
      expect((await Page.findById(rootId)).path).toBe(rootPath);
    });

    it('replays a subtree rename without moving its members twice', async () => {
      const headers = authHeaders(accessToken);
      const rootPath = `${PATH_PREFIX}tree-idem-replay`;
      const movedPath = `${PATH_PREFIX}tree-idem-replay-moved`;
      const rootId = await createPage(headers, rootPath);
      const childId = await createPage(headers, `${rootPath}/child`);
      const key = idempotencyKey();
      const body = { page_id: rootId, new_path: movedPath, include_descendants: true };

      const first = await request(app).post('/api/pages/rename').set(headers).set('Idempotency-Key', key).send(body);
      const second = await request(app).post('/api/pages/rename').set(headers).set('Idempotency-Key', key).send(body);

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(second.headers['idempotency-replayed']).toBe('true');
      const PageHistoryEvent = crowi.model('PageHistoryEvent');
      expect(await PageHistoryEvent.countDocuments({ page: { $in: [rootId, childId] }, kind: 'page_renamed' })).toBe(2);
    });

    it('re-enters a subtree root member while its page is hidden by the transitional status', async () => {
      const headers = authHeaders(accessToken);
      const rootPath = `${PATH_PREFIX}tree-mid-transition`;
      const movedPath = `${PATH_PREFIX}tree-mid-transition-moved`;
      const rootId = await createPage(headers, rootPath);
      const root = await Page.findById(rootId);
      const key = idempotencyKey();
      const operationId = `member-${key}`;
      const groupOperationId = `group-${key}`;
      const requestFingerprint = createHash('sha256')
        .update(JSON.stringify({ page_id: String(rootId), new_path: movedPath, create_redirect: false }))
        .digest('hex');
      const memberFingerprint = createHash('sha256')
        .update(JSON.stringify({ pageId: String(rootId), fromPath: rootPath, toPath: movedPath }))
        .digest('hex');
      const PageHistoryOperation = crowi.model('PageHistoryOperation');
      await PageHistoryOperation.create({
        actor: root.creator,
        command: 'subtree_rename',
        idempotencyKey: key,
        operationId: `root-${key}`,
        requestFingerprint,
        memberPageIds: [root._id],
        groupOperationId,
      });
      await PageHistoryOperation.create({
        actor: root.creator,
        command: 'subtree_rename_member',
        idempotencyKey: createHash('sha256')
          .update(`${key}\0${String(rootId)}`)
          .digest('base64url'),
        operationId,
        requestFingerprint: memberFingerprint,
        page: root._id,
        fromPath: rootPath,
        toPath: movedPath,
        fromStatus: root.status,
        fromStatusPresent: true,
        toStatus: root.status,
        createRedirect: false,
        source: 'web',
      });
      await Page.updateOne({ _id: root._id }, { $set: { path: movedPath, status: 'renaming', historyTransition: { operationId, kind: 'rename' } } });

      const res = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', key)
        .send({ page_id: rootId, new_path: movedPath, include_descendants: true });

      expect(res.status).toBe(200);
      expect(res.headers['idempotency-replayed']).toBe('true');
      expect(res.body.page.path).toBe(movedPath);
      expect((await Page.findById(rootId)).historyTransition).toBeNull();
    });

    it('AC-20: replays a root sealed before its first member was created', async () => {
      const headers = authHeaders(accessToken);
      const rootPath = `${PATH_PREFIX}tree-root-only`;
      const movedPath = `${PATH_PREFIX}tree-root-only-moved`;
      const rootId = await createPage(headers, rootPath);
      const root = await Page.findById(rootId);
      const key = idempotencyKey();
      const requestFingerprint = createHash('sha256')
        .update(JSON.stringify({ page_id: String(rootId), new_path: movedPath, create_redirect: false }))
        .digest('hex');
      const PageHistoryOperation = crowi.model('PageHistoryOperation');
      await PageHistoryOperation.create({
        actor: root.creator,
        command: 'subtree_rename',
        idempotencyKey: key,
        operationId: `root-${key}`,
        requestFingerprint,
        memberPageIds: [root._id],
        groupOperationId: `group-${key}`,
      });

      const res = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', key)
        .send({ page_id: rootId, new_path: movedPath, include_descendants: true });

      expect(res.status).toBe(200);
      expect(res.headers['idempotency-replayed']).toBe('true');
      expect(res.body.page.path).toBe(movedPath);
      expect(await PageHistoryOperation.countDocuments({ command: 'subtree_rename_member', page: root._id })).toBe(1);
    });

    it('rejects a reused subtree key when the request fingerprint changes', async () => {
      const headers = authHeaders(accessToken);
      const rootPath = `${PATH_PREFIX}tree-idem-conflict`;
      const pathA = `${PATH_PREFIX}tree-idem-conflict-a`;
      const pathB = `${PATH_PREFIX}tree-idem-conflict-b`;
      const rootId = await createPage(headers, rootPath);
      const key = idempotencyKey();
      const PageHistoryOperation = crowi.model('PageHistoryOperation');
      const PageHistoryEvent = crowi.model('PageHistoryEvent');

      const first = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', key)
        .send({ page_id: rootId, new_path: pathA, include_descendants: true });
      const operationsAfterFirst = await PageHistoryOperation.countDocuments({ command: 'subtree_rename', idempotencyKey: key });
      const eventsAfterFirst = await PageHistoryEvent.countDocuments({ page: rootId, kind: 'page_renamed' });

      const second = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', key)
        .send({ page_id: rootId, new_path: pathB, include_descendants: true });

      expect(first.status).toBe(200);
      expect(second.status).toBe(409);
      expect(second.body.error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
      // The rejection happens before fan-out: nothing about the root's
      // already-accepted first request — Page, operation row, or grouped
      // event — is touched by the conflicting second request.
      expect(await Page.findOne({ path: pathA, redirectTo: null })).not.toBeNull();
      expect(await Page.findOne({ path: pathB })).toBeNull();
      expect(await PageHistoryOperation.countDocuments({ command: 'subtree_rename', idempotencyKey: key })).toBe(operationsAfterFirst);
      expect(await PageHistoryEvent.countDocuments({ page: rootId, kind: 'page_renamed' })).toBe(eventsAfterFirst);
    });

    it('AC-8: returns partial subtree failures as 400 PAGE_RENAME_TREE_FAILED', async () => {
      const headers = authHeaders(accessToken);
      const rootPath = `${PATH_PREFIX}tree-partial`;
      const movedPath = `${PATH_PREFIX}tree-partial-moved`;
      const rootId = await createPage(headers, rootPath);
      const blockedId = await createPage(headers, `${rootPath}/blocked`);
      await createPage(headers, `${rootPath}/sibling`);
      await Page.updateOne({ _id: blockedId }, { $set: { historyTransition: { operationId: 'another-operation', kind: 'rename' } } });

      const res = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: rootId, new_path: movedPath, include_descendants: true });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: 'PAGE_RENAME_TREE_FAILED', partial: true, conflicts: [] });
      expect(res.body.error.message).toContain(`Failed to update page (${rootPath}/blocked).`);
      expect(await Page.findOne({ path: movedPath, redirectTo: null })).not.toBeNull();
      expect(await Page.findOne({ path: `${movedPath}/sibling`, redirectTo: null })).not.toBeNull();
      expect(await Page.findOne({ path: `${rootPath}/blocked`, redirectTo: null })).not.toBeNull();
    });

    describe('re-entry authorization (RFC-0021 §16)', () => {
      it('AC-7: resumes a single-page rename crashed between entering and leaving its transition, retried with the same Idempotency-Key', async () => {
        const headers = authHeaders(accessToken);
        const fromPath = `${PATH_PREFIX}rename-resume`;
        const toPath = `${PATH_PREFIX}rename-resume-moved`;
        const rootId = await createPage(headers, fromPath);
        const before = await Page.findById(rootId);
        const key = idempotencyKey();
        const fingerprint = createHash('sha256')
          .update(JSON.stringify({ page_id: String(rootId), new_path: toPath, create_redirect: false }))
          .digest('hex');
        const operationId = `rename-resume-${key}`;
        const PageHistoryOperation = crowi.model('PageHistoryOperation');
        await PageHistoryOperation.create({
          actor: before.creator,
          command: 'rename',
          idempotencyKey: key,
          operationId,
          requestFingerprint: fingerprint,
          page: rootId,
          fromPath,
          toPath,
          fromStatus: before.status ?? null,
          fromStatusPresent: before.status != null,
          toStatus: before.status ?? null,
          createRedirect: false,
          source: 'web',
        });
        // Simulate a crash right after `enterTransition` landed.
        await Page.updateOne({ _id: rootId }, { $set: { path: toPath, status: 'renaming', historyTransition: { operationId, kind: 'rename' } } });

        const res = await request(app).post('/api/pages/rename').set(headers).set('Idempotency-Key', key).send({ page_id: rootId, new_path: toPath });

        expect(res.status).toBe(200);
        expect(res.headers['idempotency-replayed']).toBe('true');
        expect(res.body.page.path).toBe(toPath);
        const after = await Page.findById(rootId);
        expect(after.historyTransition).toBeNull();
        const settledOperation = await PageHistoryOperation.findOne({ operationId });
        expect(settledOperation.result?.status).toBe('succeeded');
      });

      it('AC-8: returns 409 PAGE_TRANSITION_IN_PROGRESS for a normal (non-re-entry) single-page rename against an already-transitional page', async () => {
        const headers = authHeaders(accessToken);
        const path = `${PATH_PREFIX}rename-transitional-miss`;
        const pageId = await createPage(headers, path);
        await Page.updateOne({ _id: pageId }, { $set: { status: 'renaming', historyTransition: { operationId: 'another-operation', kind: 'trash' } } });

        const res = await request(app)
          .post('/api/pages/rename')
          .set(headers)
          .set('Idempotency-Key', idempotencyKey())
          .send({ page_id: pageId, new_path: `${PATH_PREFIX}rename-transitional-miss-moved` });

        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('PAGE_TRANSITION_IN_PROGRESS');
      });

      it('AC-4/AC-5: replaying a subtree rename after losing access returns 404 without the page body', async () => {
        const guest = await createTestUser({
          name: 'Subtree Reentry Guest',
          username: 'subtreeReentryGuest',
          email: 'subtree-reentry-guest@example.com',
        });
        const guestHeaders = authHeaders(guest.accessToken);
        const rootPath = `${PATH_PREFIX}tree-access-lost`;
        const movedPath = `${PATH_PREFIX}tree-access-lost-moved`;

        const createRes = await request(app)
          .post('/api/pages')
          .set(guestHeaders)
          .send({ path: rootPath, body: '# secret subtree body', grant: Page.GRANT_RESTRICTED });
        expect(createRes.status).toBe(200);
        const rootId = createRes.body.page._id;

        const key = idempotencyKey();
        const first = await request(app)
          .post('/api/pages/rename')
          .set(guestHeaders)
          .set('Idempotency-Key', key)
          .send({ page_id: rootId, new_path: movedPath, include_descendants: true });
        expect(first.status).toBe(200);

        // The guest loses access: someone else takes ownership and the grant
        // no longer lists them.
        const otherOwner = await createTestUser({
          name: 'Subtree Reentry Owner',
          username: 'subtreeReentryOwner',
          email: 'subtree-reentry-owner@example.com',
        });
        await Page.updateOne({ _id: rootId }, { $set: { creator: otherOwner.user._id, grantedUsers: [otherOwner.user._id] } });

        // Replaying the SAME request (same key, same body) must not hand
        // this page's body back just because the guest once had access.
        const second = await request(app)
          .post('/api/pages/rename')
          .set(guestHeaders)
          .set('Idempotency-Key', key)
          .send({ page_id: rootId, new_path: movedPath, include_descendants: true });

        expect(second.status).toBe(404);
        expect(second.body.error.code).toBe('PAGE_NOT_FOUND');
        expect(JSON.stringify(second.body)).not.toContain('secret subtree body');
      });

      it('AC-6: a subtree re-entry whose root page is gone behaves as it did before the grant re-check (400, not 404)', async () => {
        const headers = authHeaders(accessToken);
        const rootPath = `${PATH_PREFIX}tree-root-gone`;
        const movedPath = `${PATH_PREFIX}tree-root-gone-moved`;
        const rootId = await createPage(headers, rootPath);
        const root = await Page.findById(rootId);
        const key = idempotencyKey();
        const memberOperationId = `member-${key}`;
        const groupOperationId = `group-${key}`;
        const requestFingerprint = createHash('sha256')
          .update(JSON.stringify({ page_id: String(rootId), new_path: movedPath, create_redirect: false }))
          .digest('hex');
        const memberFingerprint = createHash('sha256')
          .update(JSON.stringify({ pageId: String(rootId), fromPath: rootPath, toPath: movedPath }))
          .digest('hex');
        const PageHistoryOperation = crowi.model('PageHistoryOperation');
        await PageHistoryOperation.create({
          actor: root.creator,
          command: 'subtree_rename',
          idempotencyKey: key,
          operationId: `root-${key}`,
          requestFingerprint,
          memberPageIds: [root._id],
          groupOperationId,
        });
        await PageHistoryOperation.create({
          actor: root.creator,
          command: 'subtree_rename_member',
          idempotencyKey: createHash('sha256')
            .update(`${key}\0${String(rootId)}`)
            .digest('base64url'),
          operationId: memberOperationId,
          requestFingerprint: memberFingerprint,
          page: root._id,
          fromPath: rootPath,
          toPath: movedPath,
          fromStatus: root.status,
          fromStatusPresent: true,
          toStatus: root.status,
          createRedirect: false,
          source: 'web',
        });
        // The root vanished entirely (hard-deleted) before the retry. This
        // is unchanged from before `findPageByIdForReentry` existed: a raw
        // `Page.findById` also returned null here, without throwing, and the
        // subtree command's own missing-page handling — not a grant denial —
        // decides the outcome.
        await Page.deleteOne({ _id: rootId });

        const res = await request(app)
          .post('/api/pages/rename')
          .set(headers)
          .set('Idempotency-Key', key)
          .send({ page_id: rootId, new_path: movedPath, include_descendants: true });

        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('PAGE_RENAME_TREE_FAILED');
        const settledMember = await PageHistoryOperation.findOne({ operationId: memberOperationId });
        expect(settledMember.result?.status).toBe('moot');
      });

      it('AC-5: the second (post-execution) root re-load also denies access, independently of the first', async () => {
        const headers = authHeaders(accessToken);
        const rootPath = `${PATH_PREFIX}tree-second-load-denied`;
        const movedPath = `${PATH_PREFIX}tree-second-load-denied-moved`;
        const rootId = await createPage(headers, rootPath);
        const root = await Page.findById(rootId);
        const key = idempotencyKey();
        const groupOperationId = `group-${key}`;
        const requestFingerprint = createHash('sha256')
          .update(JSON.stringify({ page_id: String(rootId), new_path: movedPath, create_redirect: false }))
          .digest('hex');
        const PageHistoryOperation = crowi.model('PageHistoryOperation');
        // No members recorded at all: `subtreeRenameCommand` then has nothing
        // to process, so it completes with `successes: []` — the ONLY way to
        // reach the `outcome.successes.find(...) ?? findPageByIdForReentry(...)`
        // fallback without a real member move (which `result.ok` would also
        // gate on). This is a synthetic record, not a realistic operator
        // state; it exists purely to force execution past the first read.
        await PageHistoryOperation.create({
          actor: root.creator,
          command: 'subtree_rename',
          idempotencyKey: key,
          operationId: `root-${key}`,
          requestFingerprint,
          memberPageIds: [],
          groupOperationId,
        });

        // The two reads are the SAME call with the SAME (page_id, user)
        // input and no grant-mutating step runs between them in this
        // synthetic case, so they are deterministically identical — a real
        // request can't make the first permit and the second deny. The spy
        // stands in for the only thing that could: a grant change racing the
        // command's own execution window. It proves the second site does its
        // own authorization check rather than trusting the first.
        const original = Page.findPageByIdForReentry.bind(Page);
        let calls = 0;
        const spy = jest.spyOn(Page, 'findPageByIdForReentry').mockImplementation(async (...args) => {
          calls += 1;
          if (calls === 1) return original(...args);
          throw new Error('Page is not granted for the user');
        });

        try {
          const res = await request(app)
            .post('/api/pages/rename')
            .set(headers)
            .set('Idempotency-Key', key)
            .send({ page_id: rootId, new_path: movedPath, include_descendants: true });

          expect(calls).toBe(2);
          expect(res.status).toBe(404);
          expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
          expect(JSON.stringify(res.body)).not.toContain(rootPath);
        } finally {
          spy.mockRestore();
        }
      });
    });
  });

  describe('POST /api/pages/rename (include_descendants — renameTree)', () => {
    it('moves the root and all descendants to the new base path', async () => {
      const headers = authHeaders(accessToken);
      const rootFrom = `${PATH_PREFIX}tree-root`;
      const rootTo = `${PATH_PREFIX}tree-moved`;

      const rootRes = await request(app).post('/api/pages').set(headers).send({ path: rootFrom, body: '# root' });
      const rootId = rootRes.body.page._id;
      await request(app)
        .post('/api/pages')
        .set(headers)
        .send({ path: `${rootFrom}/child-a`, body: '# a' });
      await request(app)
        .post('/api/pages')
        .set(headers)
        .send({ path: `${rootFrom}/child-a/grandchild`, body: '# gc' });
      await request(app)
        .post('/api/pages')
        .set(headers)
        .send({ path: `${rootFrom}/child-b`, body: '# b' });

      const res = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: rootId, new_path: rootTo, include_descendants: true });

      expect(res.status).toBe(200);
      expect(res.body.page.path).toBe(rootTo);
      // root + 3 descendants
      expect(res.body.renamed_count).toBe(4);

      expect(await Page.findOne({ path: rootTo })).not.toBeNull();
      expect(await Page.findOne({ path: `${rootTo}/child-a` })).not.toBeNull();
      expect(await Page.findOne({ path: `${rootTo}/child-a/grandchild` })).not.toBeNull();
      expect(await Page.findOne({ path: `${rootTo}/child-b` })).not.toBeNull();

      // Old descendant paths now only exist as redirect stubs (or nothing).
      const oldChild = await Page.findOne({ path: `${rootFrom}/child-a`, redirectTo: null });
      expect(oldChild).toBeNull();
    });

    it('preserves updatedAt on the root and all descendants (no bump)', async () => {
      const headers = authHeaders(accessToken);
      const rootFrom = `${PATH_PREFIX}ts-root`;
      const rootTo = `${PATH_PREFIX}ts-moved`;

      const rootRes = await request(app).post('/api/pages').set(headers).send({ path: rootFrom, body: '# root' });
      const rootId = rootRes.body.page._id;
      const childRes = await request(app)
        .post('/api/pages')
        .set(headers)
        .send({ path: `${rootFrom}/child`, body: '# c' });
      const childId = childRes.body.page._id;

      const rootBefore = await Page.findById(rootId);
      const childBefore = await Page.findById(childId);

      const res = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: rootId, new_path: rootTo, include_descendants: true });
      expect(res.status).toBe(200);

      const rootAfter = await Page.findOne({ path: rootTo });
      const childAfter = await Page.findOne({ path: `${rootTo}/child` });
      expect(rootAfter.updatedAt.getTime()).toBe(rootBefore.updatedAt.getTime());
      expect(childAfter.updatedAt.getTime()).toBe(childBefore.updatedAt.getTime());
    });

    it('creates redirect stubs on each non-portal page when create_redirect=true', async () => {
      const headers = authHeaders(accessToken);
      const rootFrom = `${PATH_PREFIX}redir-root`;
      const rootTo = `${PATH_PREFIX}redir-moved`;

      const rootRes = await request(app).post('/api/pages').set(headers).send({ path: rootFrom, body: '# root' });
      const rootId = rootRes.body.page._id;
      await request(app)
        .post('/api/pages')
        .set(headers)
        .send({ path: `${rootFrom}/child`, body: '# c' });

      const res = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: rootId, new_path: rootTo, include_descendants: true, create_redirect: true });
      expect(res.status).toBe(200);

      const rootRedirect = await Page.findOne({ path: rootFrom });
      expect(rootRedirect).not.toBeNull();
      expect(rootRedirect.redirectTo).toBe(rootTo);
      const childRedirect = await Page.findOne({ path: `${rootFrom}/child` });
      expect(childRedirect).not.toBeNull();
      expect(childRedirect.redirectTo).toBe(`${rootTo}/child`);
    });

    it('does not create a redirect for a destination that is a portal path', async () => {
      const headers = authHeaders(accessToken);
      const rootFrom = `${PATH_PREFIX}portal-root`;
      const rootTo = `${PATH_PREFIX}portal-moved/`;

      const rootRes = await request(app).post('/api/pages').set(headers).send({ path: rootFrom, body: '# root' });
      const rootId = rootRes.body.page._id;
      await request(app)
        .post('/api/pages')
        .set(headers)
        .send({ path: `${rootFrom}/child`, body: '# c' });

      const res = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: rootId, new_path: rootTo, include_descendants: true, create_redirect: true });
      expect(res.status).toBe(200);

      // The portal root destination ends in '/', so no redirect stub at the
      // old root. The (non-portal) child still gets one.
      const rootRedirect = await Page.findOne({ path: rootFrom });
      expect(rootRedirect).toBeNull();
      const childRedirect = await Page.findOne({ path: `${rootFrom}/child` });
      expect(childRedirect).not.toBeNull();
    });

    it('AC-25: rejects a destination collision before moving pages or creating history operations', async () => {
      const headers = authHeaders(accessToken);
      const rootFrom = `${PATH_PREFIX}clash-root`;
      const rootTo = `${PATH_PREFIX}clash-moved`;
      const folderFrom = `${PATH_PREFIX}clash-folder/`;
      const folderTo = `${PATH_PREFIX}clash-folder-moved/`;

      const rootRes = await request(app).post('/api/pages').set(headers).send({ path: rootFrom, body: '# root' });
      const rootId = rootRes.body.page._id;
      await request(app)
        .post('/api/pages')
        .set(headers)
        .send({ path: `${rootFrom}/child`, body: '# c' });

      // A non-unlinkable page already sits where the child would land, owned
      // by another user with OWNER grant so the renamer cannot unlink it.
      const occupiedChildPath = `${rootTo}/child`;
      await request(app).post('/api/pages').set(authHeaders(otherAccessToken)).send({ path: occupiedChildPath, body: '# occupied', grant: 4 });
      await request(app)
        .post('/api/pages')
        .set(headers)
        .send({ path: `${folderFrom}child`, body: '# folder child' });
      const occupiedFolderChildPath = `${folderTo}child`;
      await request(app).post('/api/pages').set(authHeaders(otherAccessToken)).send({ path: occupiedFolderChildPath, body: '# occupied', grant: 4 });
      const PageHistoryOperation = crowi.model('PageHistoryOperation');
      const operationsBefore = await PageHistoryOperation.countDocuments({ command: { $in: ['subtree_rename', 'subtree_rename_member'] } });

      const byId = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: rootId, new_path: rootTo, include_descendants: true });
      const byPath = await request(app)
        .post('/api/pages/rename-subtree')
        .set(headers)
        .set('Idempotency-Key', idempotencyKey())
        .send({ old_path: folderFrom, new_path: folderTo });

      const errorContract = (body: { error: { code: string; partial?: boolean; conflicts: { reasons: string[] }[] } }) => ({
        code: body.error.code,
        partial: body.error.partial,
        conflictReasons: body.error.conflicts.map((conflict) => conflict.reasons).sort(),
      });

      expect(byId.status).toBe(400);
      expect(byPath.status).toBe(byId.status);
      expect(errorContract(byPath.body)).toEqual(errorContract(byId.body));
      expect(byId.body.error.partial).toBeUndefined();
      expect(byId.body.error.conflicts).toEqual(expect.arrayContaining([expect.objectContaining({ path: occupiedChildPath, reasons: expect.any(Array) })]));
      expect(await PageHistoryOperation.countDocuments({ command: { $in: ['subtree_rename', 'subtree_rename_member'] } })).toBe(operationsBefore);
      expect(await Page.findOne({ path: rootFrom, redirectTo: null })).not.toBeNull();
      expect(await Page.findOne({ path: `${rootFrom}/child` })).not.toBeNull();
      expect(await Page.findOne({ path: rootTo })).toBeNull();
      expect(await Page.findOne({ path: `${folderFrom}child`, redirectTo: null })).not.toBeNull();
      expect(await Page.findOne({ path: `${folderTo}child` })).not.toBeNull();
    });

    it('does not move descendants the caller cannot see (grant-filtered, orphaning allowed)', async () => {
      const ownerHeaders = authHeaders(accessToken);
      const otherHeaders = authHeaders(otherAccessToken);
      const rootFrom = `${PATH_PREFIX}grant-root`;
      const rootTo = `${PATH_PREFIX}grant-moved`;

      // Public root + a public child, both created by `other` so the renamer
      // can move them; plus an OWNER-grant child owned by `accessToken` that
      // `other` cannot see.
      const rootRes = await request(app).post('/api/pages').set(otherHeaders).send({ path: rootFrom, body: '# root' });
      const rootId = rootRes.body.page._id;
      await request(app)
        .post('/api/pages')
        .set(otherHeaders)
        .send({ path: `${rootFrom}/visible`, body: '# v' });
      await request(app)
        .post('/api/pages')
        .set(ownerHeaders)
        .send({ path: `${rootFrom}/hidden`, body: '# h', grant: 4 });

      const res = await request(app)
        .post('/api/pages/rename')
        .set(otherHeaders)
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: rootId, new_path: rootTo, include_descendants: true });

      expect(res.status).toBe(200);
      // root + visible child only.
      expect(res.body.renamed_count).toBe(2);
      expect(await Page.findOne({ path: rootTo })).not.toBeNull();
      expect(await Page.findOne({ path: `${rootTo}/visible` })).not.toBeNull();
      // The hidden child stays where it was (orphaned, allowed).
      expect(await Page.findOne({ path: `${rootFrom}/hidden` })).not.toBeNull();
      expect(await Page.findOne({ path: `${rootTo}/hidden` })).toBeNull();
    });

    it('returns 409 when the root revision_id is stale (subtree path)', async () => {
      const headers = authHeaders(accessToken);
      const rootFrom = `${PATH_PREFIX}stale-tree-root`;
      const rootTo = `${PATH_PREFIX}stale-tree-moved`;

      const rootRes = await request(app).post('/api/pages').set(headers).send({ path: rootFrom, body: '# root' });
      const rootId = rootRes.body.page._id;
      const staleRevisionId = rootRes.body.page.revision._id;
      await request(app)
        .post('/api/pages')
        .set(headers)
        .send({ path: `${rootFrom}/child`, body: '# c' });

      // Bump the root revision so the captured id is stale.
      await request(app).put('/api/pages').set(headers).send({ page_id: rootId, body: '# bumped', revision_id: staleRevisionId });

      const res = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: rootId, new_path: rootTo, include_descendants: true, revision_id: staleRevisionId });

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('PAGE_REVISION_ERROR');
      expect(await Page.findOne({ path: rootFrom })).not.toBeNull();
      expect(await Page.findOne({ path: rootTo })).toBeNull();
    });

    it('include_descendants:false behaves exactly like a single-page rename (back-compat)', async () => {
      const headers = authHeaders(accessToken);
      const rootFrom = `${PATH_PREFIX}compat-root`;
      const rootTo = `${PATH_PREFIX}compat-moved`;

      const rootRes = await request(app).post('/api/pages').set(headers).send({ path: rootFrom, body: '# root' });
      const rootId = rootRes.body.page._id;
      await request(app)
        .post('/api/pages')
        .set(headers)
        .send({ path: `${rootFrom}/child`, body: '# c' });

      const res = await request(app)
        .post('/api/pages/rename')
        .set(headers)
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: rootId, new_path: rootTo, include_descendants: false });

      expect(res.status).toBe(200);
      expect(res.body.page.path).toBe(rootTo);
      expect(res.body.renamed_count).toBe(1);
      // The child stayed put — only the single root page moved.
      expect(await Page.findOne({ path: `${rootFrom}/child` })).not.toBeNull();
      expect(await Page.findOne({ path: `${rootTo}/child` })).toBeNull();
    });
  });

  describe('onto the top page `/`', () => {
    const TOP_PAGE_PUBLIC_ONLY = { code: 'TOP_PAGE_GRANT_PUBLIC_ONLY', message: 'The top page is always public.' };
    const historyOperationsOf = (pageId: string) => Page.db.collection('pagehistoryoperations').countDocuments({ page: new Types.ObjectId(pageId) });

    beforeEach(async () => {
      await Page.deleteMany({ path: '/' });
    });
    afterEach(async () => {
      await Page.deleteMany({ path: '/' });
    });

    it('refuses a page that is not public, alone or with its subtree, as its preview does, and writes nothing', async () => {
      const headers = authHeaders(accessToken);
      const rootFrom = `${PATH_PREFIX}top-owned`;
      const rootRes = await request(app).post('/api/pages').set(headers).send({ path: rootFrom, body: '# owned', grant: 4 });
      expect(rootRes.body.page.grant).toBe(4);
      const rootId = rootRes.body.page._id;
      await request(app)
        .post('/api/pages')
        .set(headers)
        .send({ path: `${rootFrom}/child`, body: '# child' });

      for (const include_descendants of [false, true]) {
        const preview = await request(app).post('/api/pages/move-preview').set(headers).send({ page_id: rootId, new_path: '/', include_descendants });
        expect(preview.status).toBe(400);
        expect(preview.body.error).toEqual(TOP_PAGE_PUBLIC_ONLY);

        const res = await request(app)
          .post('/api/pages/rename')
          .set(headers)
          .set('Idempotency-Key', idempotencyKey())
          .send({ page_id: rootId, new_path: '/', include_descendants, create_redirect: true });
        expect(res.status).toBe(400);
        expect(res.body.error).toEqual(TOP_PAGE_PUBLIC_ONLY);
      }

      expect(await Page.findById(rootId)).toMatchObject({ path: rootFrom, grant: 4 });
      expect(await Page.findOne({ path: `${rootFrom}/child`, redirectTo: null })).not.toBeNull();
      expect(await Page.countDocuments({ path: '/' })).toBe(0);
      expect(await historyOperationsOf(rootId)).toBe(0);
    });

    it('still moves a public page onto `/`', async () => {
      const headers = authHeaders(accessToken);
      const rootRes = await request(app)
        .post('/api/pages')
        .set(headers)
        .send({ path: `${PATH_PREFIX}top-public`, body: '# public' });
      const rootId = rootRes.body.page._id;

      const preview = await request(app).post('/api/pages/move-preview').set(headers).send({ page_id: rootId, new_path: '/' });
      expect(preview.status).toBe(200);
      const res = await request(app).post('/api/pages/rename').set(headers).set('Idempotency-Key', idempotencyKey()).send({ page_id: rootId, new_path: '/' });
      expect(res.status).toBe(200);
      expect(res.body.page).toMatchObject({ path: '/', grant: 1 });
    });
  });
});

describe('Routes /api/pages/rename-subtree (Hono renameSubtree — portal-less folder)', () => {
  const PATH_PREFIX = '/hono-page-rename-subtree-test/';
  let Page;
  let accessToken: string;
  let otherAccessToken: string;

  beforeAll(async () => {
    Page = crowi.model('Page');
    [{ accessToken }, { accessToken: otherAccessToken }] = await Promise.all([
      createTestUser({ name: 'RenameSubtree Test', username: 'renameSubtreeTester', email: 'rename-subtree-tester@example.com' }),
      createTestUser({ name: 'RenameSubtree Other', username: 'renameSubtreeOther', email: 'rename-subtree-other@example.com' }),
    ]);
  });

  afterEach(() => cleanupPathPrefix(PATH_PREFIX));

  it('requires authentication', async () => {
    const res = await request(app)
      .post('/api/pages/rename-subtree')
      .send({ old_path: `${PATH_PREFIX}folder/`, new_path: `${PATH_PREFIX}moved/` });
    expect(res.status).toBe(401);
  });

  it('AC-27: requires an Idempotency-Key', async () => {
    const res = await request(app)
      .post('/api/pages/rename-subtree')
      .set(authHeaders(accessToken))
      .send({ old_path: `${PATH_PREFIX}folder/`, new_path: `${PATH_PREFIX}moved/` });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('AC-26: matches by-id history emission for a successful subtree rename', async () => {
    const headers = authHeaders(accessToken);
    const byIdFrom = `${PATH_PREFIX}history-id`;
    const byIdTo = `${PATH_PREFIX}history-id-moved`;
    const byPathFrom = `${PATH_PREFIX}history-path/`;
    const byPathTo = `${PATH_PREFIX}history-path-moved/`;
    const { _id: byIdRoot } = await createPageViaApi(accessToken, byIdFrom, '# root');
    const { _id: byIdChild } = await createPageViaApi(accessToken, `${byIdFrom}/child`, '# child');
    const { _id: byPathFirst } = await createPageViaApi(accessToken, `${byPathFrom}first`, '# first');
    const { _id: byPathSecond } = await createPageViaApi(accessToken, `${byPathFrom}second`, '# second');

    const byId = await request(app)
      .post('/api/pages/rename')
      .set(headers)
      .set('Idempotency-Key', idempotencyKey())
      .send({ page_id: byIdRoot, new_path: byIdTo, include_descendants: true });
    const byPath = await request(app)
      .post('/api/pages/rename-subtree')
      .set(headers)
      .set('Idempotency-Key', idempotencyKey())
      .send({ old_path: byPathFrom, new_path: byPathTo });

    const PageHistoryEvent = crowi.model('PageHistoryEvent');
    const byIdEvents = await PageHistoryEvent.find({ page: { $in: [byIdRoot, byIdChild] }, kind: 'page_renamed' })
      .lean()
      .exec();
    const byPathEvents = await PageHistoryEvent.find({ page: { $in: [byPathFirst, byPathSecond] }, kind: 'page_renamed' })
      .lean()
      .exec();
    const byIdHistory = {
      count: byIdEvents.length,
      subtree: byIdEvents.every((event) => event.payload.subtree === true),
      operationCount: new Set(byIdEvents.map((event) => event.operationId)).size,
    };
    const byPathHistory = {
      count: byPathEvents.length,
      subtree: byPathEvents.every((event) => event.payload.subtree === true),
      operationCount: new Set(byPathEvents.map((event) => event.operationId)).size,
    };

    expect(byPath.status).toBe(byId.status);
    expect(byPath.status).toBe(200);
    expect(byPath.body.renamed_count).toBe(byId.body.renamed_count);
    expect(byPathHistory).toEqual(byIdHistory);
    expect(byPathHistory).toEqual({ count: 2, subtree: true, operationCount: 1 });
  });

  it('AC-26: matches by-id partial-failure response while successful members still move', async () => {
    const headers = authHeaders(accessToken);
    const byIdFrom = `${PATH_PREFIX}partial-id`;
    const byIdTo = `${PATH_PREFIX}partial-id-moved`;
    const byPathFrom = `${PATH_PREFIX}partial-path/`;
    const byPathTo = `${PATH_PREFIX}partial-path-moved/`;
    const { _id: byIdRoot } = await createPageViaApi(accessToken, byIdFrom, '# root');
    const { _id: byIdBlocked } = await createPageViaApi(accessToken, `${byIdFrom}/blocked`, '# blocked');
    await createPageViaApi(accessToken, `${byIdFrom}/sibling`, '# sibling');
    const { _id: byPathBlocked } = await createPageViaApi(accessToken, `${byPathFrom}blocked`, '# blocked');
    await createPageViaApi(accessToken, `${byPathFrom}sibling`, '# sibling');
    await Page.updateMany(
      { _id: { $in: [byIdBlocked, byPathBlocked] } },
      { $set: { historyTransition: { operationId: 'another-operation', kind: 'rename' } } },
    );

    const byId = await request(app)
      .post('/api/pages/rename')
      .set(headers)
      .set('Idempotency-Key', idempotencyKey())
      .send({ page_id: byIdRoot, new_path: byIdTo, include_descendants: true });
    const byPath = await request(app)
      .post('/api/pages/rename-subtree')
      .set(headers)
      .set('Idempotency-Key', idempotencyKey())
      .send({ old_path: byPathFrom, new_path: byPathTo });
    const errorContract = (body: { error: { code: string; partial?: boolean; conflicts: unknown[] } }) => ({
      code: body.error.code,
      partial: body.error.partial,
      conflictCount: body.error.conflicts.length,
    });

    expect(byPath.status).toBe(byId.status);
    expect(byPath.status).toBe(400);
    expect(errorContract(byPath.body)).toEqual(errorContract(byId.body));
    expect(errorContract(byPath.body)).toEqual({ code: 'PAGE_RENAME_TREE_FAILED', partial: true, conflictCount: 0 });
    expect(await Page.findOne({ path: `${byIdTo}/sibling`, redirectTo: null })).not.toBeNull();
    expect(await Page.findOne({ path: `${byPathTo}sibling`, redirectTo: null })).not.toBeNull();
  });

  it('moves every page under a portal-less folder to the new base path', async () => {
    const headers = authHeaders(accessToken);
    const oldFolder = `${PATH_PREFIX}folder/`;
    const newFolder = `${PATH_PREFIX}moved/`;

    // No page exists AT `${PATH_PREFIX}folder` — only descendants under it.
    await request(app)
      .post('/api/pages')
      .set(headers)
      .send({ path: `${oldFolder}child-a`, body: '# a' });
    await request(app)
      .post('/api/pages')
      .set(headers)
      .send({ path: `${oldFolder}child-a/grandchild`, body: '# gc' });
    await request(app)
      .post('/api/pages')
      .set(headers)
      .send({ path: `${oldFolder}child-b`, body: '# b' });

    const res = await request(app)
      .post('/api/pages/rename-subtree')
      .set(headers)
      .set('Idempotency-Key', idempotencyKey())
      .send({ old_path: oldFolder, new_path: newFolder });

    expect(res.status).toBe(200);
    expect(res.body.renamed_count).toBe(3);
    expect(await Page.findOne({ path: `${PATH_PREFIX}moved/child-a` })).not.toBeNull();
    expect(await Page.findOne({ path: `${PATH_PREFIX}moved/child-a/grandchild` })).not.toBeNull();
    expect(await Page.findOne({ path: `${PATH_PREFIX}moved/child-b` })).not.toBeNull();
    // Old descendant paths no longer exist as real pages.
    expect(await Page.findOne({ path: `${oldFolder}child-a`, redirectTo: null })).toBeNull();
  });

  it('refuses to rename a subtree that sweeps in a user home page (/user/<name>)', async () => {
    const headers = authHeaders(accessToken);
    // The user's home page + a child under the `/user/` namespace.
    await request(app).post('/api/pages').set(headers).send({ path: '/user/renameSubtreeTester', body: '# home' });
    await request(app).post('/api/pages').set(headers).send({ path: '/user/renameSubtreeTester/note', body: '# note' });

    // Renaming the whole `/user/` subtree would move every user's home
    // page — bypassing the single-page rename guard. It must be refused.
    const res = await request(app)
      .post('/api/pages/rename-subtree')
      .set(headers)
      .set('Idempotency-Key', idempotencyKey())
      .send({ old_path: '/user/', new_path: `${PATH_PREFIX}stolen/` });

    expect(res.status).toBe(400);
    // Nothing moved: the home page + child stay put, destination empty.
    expect(await Page.findOne({ path: '/user/renameSubtreeTester' })).not.toBeNull();
    expect(await Page.findOne({ path: '/user/renameSubtreeTester/note' })).not.toBeNull();
    expect(await Page.findOne({ path: `${PATH_PREFIX}stolen/note` })).toBeNull();

    // afterEach only cleans PATH_PREFIX — drop the `/user/` pages we made.
    await Page.deleteMany({ path: { $in: ['/user/renameSubtreeTester', '/user/renameSubtreeTester/note'] } });
  });

  it('does not move descendants the caller cannot see (grant-filtered)', async () => {
    const headers = authHeaders(accessToken);
    const otherHeaders = authHeaders(otherAccessToken);
    const oldFolder = `${PATH_PREFIX}grant-folder/`;
    const newFolder = `${PATH_PREFIX}grant-moved/`;

    await request(app)
      .post('/api/pages')
      .set(headers)
      .send({ path: `${oldFolder}visible`, body: '# v' });
    // A private page owned by the other user — invisible to the mover.
    await request(app)
      .post('/api/pages')
      .set(otherHeaders)
      .send({ path: `${oldFolder}hidden`, body: '# h', grant: 4 });

    const res = await request(app)
      .post('/api/pages/rename-subtree')
      .set(headers)
      .set('Idempotency-Key', idempotencyKey())
      .send({ old_path: oldFolder, new_path: newFolder });

    expect(res.status).toBe(200);
    expect(res.body.renamed_count).toBe(1);
    expect(await Page.findOne({ path: `${PATH_PREFIX}grant-moved/visible` })).not.toBeNull();
    // The invisible page stays put — it was never in the move set.
    expect(await Page.findOne({ path: `${oldFolder}hidden` })).not.toBeNull();
    expect(await Page.findOne({ path: `${PATH_PREFIX}grant-moved/hidden` })).toBeNull();
  });

  it('rejects with a structured 400 when a destination path already exists (nothing moved)', async () => {
    const headers = authHeaders(accessToken);
    const oldFolder = `${PATH_PREFIX}conflict-folder/`;
    const newFolder = `${PATH_PREFIX}conflict-moved/`;

    await request(app)
      .post('/api/pages')
      .set(headers)
      .send({ path: `${oldFolder}dup`, body: '# d' });
    // A page already sitting at the destination of `dup`.
    await request(app)
      .post('/api/pages')
      .set(headers)
      .send({ path: `${newFolder}dup`, body: '# existing' });

    const res = await request(app)
      .post('/api/pages/rename-subtree')
      .set(headers)
      .set('Idempotency-Key', idempotencyKey())
      .send({ old_path: oldFolder, new_path: newFolder });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('PAGE_RENAME_TREE_FAILED');
    expect(res.body.error.conflicts.length).toBeGreaterThan(0);
    // Nothing was moved — the source page is still where it was.
    expect(await Page.findOne({ path: `${oldFolder}dup` })).not.toBeNull();
  });

  it('returns a 400 when there are no movable pages under the path', async () => {
    const headers = authHeaders(accessToken);
    const res = await request(app)
      .post('/api/pages/rename-subtree')
      .set(headers)
      .set('Idempotency-Key', idempotencyKey())
      .send({ old_path: `${PATH_PREFIX}empty-folder/`, new_path: `${PATH_PREFIX}empty-moved/` });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('PAGE_RENAME_TREE_FAILED');
  });
});

describe('Routes /api/pages (Hono deletePage)', () => {
  const PATH_PREFIX = '/hono-page-delete-test/';
  let Page;
  let Bookmark;
  let Comment;
  let accessToken: string;
  let userId: string;

  beforeAll(async () => {
    Page = crowi.model('Page');
    Bookmark = crowi.model('Bookmark');
    Comment = crowi.model('Comment');

    const created = await createTestUser({ name: 'DeletePage Test', username: 'deletePageTester', email: 'delete-page-tester@example.com' });
    accessToken = created.accessToken;
    userId = created.user._id.toString();
  });

  // Cleanup both /<prefix>... and /trash/<prefix>... since soft delete moves pages under /trash.
  afterEach(async () => {
    await cleanupPathPrefix(PATH_PREFIX);
    await cleanupPathPrefix(`/trash${PATH_PREFIX}`);
  });

  describe('DELETE /api/pages', () => {
    it('returns 401 when no Authorization header is provided', async () => {
      const res = await request(app).delete('/api/pages').send({ page_id: '000000000000000000000000' }).set('Content-Type', 'application/json');

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('soft-deletes a page when authenticated and returns 200 with /trash/* path and deleted status', async () => {
      const path = `${PATH_PREFIX}basic`;
      const headers = authHeaders(accessToken);

      const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# initial' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      const res = await request(app).delete('/api/pages').set(headers).set('Idempotency-Key', idempotencyKey()).send({ page_id: pageId });

      expect(res.status).toBe(200);
      expect(res.body.page._id).toBe(pageId);
      expect(res.body.page.path).toBe(`/trash${path}`);
      expect(res.body.page.status).toBe('deleted');

      const pageDoc = await Page.findById(pageId);
      expect(pageDoc).not.toBeNull();
      expect(pageDoc.path).toBe(`/trash${path}`);
      expect(pageDoc.status).toBe('deleted');

      // A redirect page should exist at the original path pointing to /trash/<path>.
      const redirectPage = await Page.findOne({ path });
      expect(redirectPage).not.toBeNull();
      expect(redirectPage.redirectTo).toBe(`/trash${path}`);
    });

    it('completely deletes a page (hard delete) when completely=true and removes related Bookmarks/Comments', async () => {
      const path = `${PATH_PREFIX}completely`;
      const headers = authHeaders(accessToken);

      const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# delete me' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      // Seed a Bookmark and a Comment for this page so we can verify cascading cleanup.
      await Bookmark.create({ page: pageId, user: userId });
      await Comment.create({ page: pageId, creator: userId, comment: 'bye', commentPosition: -1 });

      // WATCH/IGNORE and inbound/outbound Backlink fixtures (AC-4), seeded
      // after draining the create's own auto-watch/backlink side effects.
      await crowi.drainSideEffects();
      const Watcher = crowi.model('Watcher');
      const Backlink = crowi.model('Backlink');
      const pageObjectId = new Types.ObjectId(pageId);
      const otherUserId = new Types.ObjectId();
      await Watcher.upsertWatcher(otherUserId, 'Page', pageObjectId, Watcher.STATUS_IGNORE);
      await Backlink.create({ page: pageObjectId, fromPage: new Types.ObjectId(), fromRevision: new Types.ObjectId() }); // inbound
      await Backlink.create({ page: new Types.ObjectId(), fromPage: pageObjectId, fromRevision: new Types.ObjectId() }); // outbound

      expect(await Bookmark.countDocuments({ page: pageId })).toBe(1);
      expect(await Comment.countDocuments({ page: pageId })).toBe(1);

      const res = await request(app).delete('/api/pages').set(headers).set('Idempotency-Key', idempotencyKey()).send({ page_id: pageId, completely: true });

      expect(res.status).toBe(200);
      expect(res.body.page._id).toBe(pageId);

      const pageDoc = await Page.findById(pageId);
      expect(pageDoc).toBeNull();
      expect(await Bookmark.countDocuments({ page: pageId })).toBe(0);
      expect(await Comment.countDocuments({ page: pageId })).toBe(0);
      expect(await Watcher.countDocuments({ targetModel: 'Page', target: pageObjectId })).toBe(0);
      expect(await Backlink.countDocuments({ $or: [{ page: pageObjectId }, { fromPage: pageObjectId }] })).toBe(0);
      const PageDeletionRecord = crowi.model('PageDeletionRecord');
      expect(await PageDeletionRecord.findOne({ pageId }).lean()).toMatchObject({
        path,
        actor: new Types.ObjectId(userId),
        mode: 'user_hard_delete',
      });
    });

    // RFC-0021 §5.1/§5.6 (`feature-page-history-phase2c1-metadata-events`,
    // Phase A, AC-23) — a failed history-event purge still commits the hard
    // delete (Page row is gone) but is reported as 400 `PAGE_DELETE_FAILED`
    // (`hono/handlers/page.ts` serializes `error.message` verbatim into the
    // response body) — the injected driver failure's raw message must never
    // reach that body, only `pageId` + the closed-vocabulary step name.
    it('completely deletes a page even when history-event purge fails, without leaking the driver error into the 400 body (AC-23)', async () => {
      const path = `${PATH_PREFIX}completely-purge-failure`;
      const headers = authHeaders(accessToken);

      const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# delete me too' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      const PageHistoryEvent = crowi.model('PageHistoryEvent');
      const spy = jest.spyOn(PageHistoryEvent, 'deleteMany').mockImplementationOnce(
        () =>
          ({
            exec: () => Promise.reject(new Error('MARKER_HANDLER_DRIVER_DETAIL')),
          }) as unknown as ReturnType<typeof PageHistoryEvent.deleteMany>,
      );

      try {
        const res = await request(app).delete('/api/pages').set(headers).set('Idempotency-Key', idempotencyKey()).send({ page_id: pageId, completely: true });

        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('PAGE_DELETE_FAILED');
        expect(res.body.error.message).not.toContain('MARKER_HANDLER_DRIVER_DETAIL');
        expect(JSON.stringify(res.body)).not.toContain('MARKER_HANDLER_DRIVER_DETAIL');

        // The hard delete itself still committed (Page row is gone) —
        // only the purge failed.
        expect(await Page.findById(pageId)).toBeNull();
      } finally {
        spy.mockRestore();
      }
    });

    it('returns 409 PAGE_REVISION_ERROR when revision_id is stale (soft delete)', async () => {
      const path = `${PATH_PREFIX}stale-revision`;
      const headers = authHeaders(accessToken);

      const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# initial' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;
      const staleRevisionId = createRes.body.page.revision._id;

      // Bump the revision so the originally-issued revision_id becomes stale.
      const update = await request(app).put('/api/pages').set(headers).send({ page_id: pageId, body: '# updated', revision_id: staleRevisionId });
      expect(update.status).toBe(200);

      const res = await request(app)
        .delete('/api/pages')
        .set(headers)
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: pageId, revision_id: staleRevisionId });

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('PAGE_REVISION_ERROR');

      const pageDoc = await Page.findById(pageId);
      expect(pageDoc.path).toBe(path);
      expect(pageDoc.status).not.toBe('deleted');
    });

    it('returns 404 PAGE_NOT_FOUND for unknown page_id', async () => {
      const res = await request(app)
        .delete('/api/pages')
        .set(authHeaders(accessToken))
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: '000000000000000000000000' });

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('returns 400 PAGE_DELETE_FAILED for non-deletable paths (e.g. /user/<username>)', async () => {
      const headers = authHeaders(accessToken);
      const userPagePath = '/user/deletePageTester';

      // /user/<username> matches isDeletableName's notDeletable patterns, so soft delete
      // should be rejected by the model. Create the user portal page directly because the
      // test harness doesn't auto-create it.
      const Revision = crowi.model('Revision');
      const revision = await Revision.create({ path: userPagePath, body: '# user portal', author: userId, format: 'markdown' });
      const userPage = await Page.create({
        path: userPagePath,
        revision: revision._id,
        creator: userId,
        grant: 1,
      });

      const res = await request(app).delete('/api/pages').set(headers).set('Idempotency-Key', idempotencyKey()).send({ page_id: userPage._id.toString() });

      // Cleanup the user portal page so it doesn't leak between tests.
      await Page.deleteOne({ _id: userPage._id });
      await Revision.deleteOne({ _id: revision._id });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('PAGE_DELETE_FAILED');
    });

    describe('re-entry authorization (RFC-0021 §16)', () => {
      it('AC-7: resumes a trash crashed between entering and leaving its transition, retried with the same Idempotency-Key', async () => {
        const headers = authHeaders(accessToken);
        const path = `${PATH_PREFIX}trash-resume`;
        const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# resume me' });
        const pageId = createRes.body.page._id;
        const before = await Page.findById(pageId);
        const toPath = Page.getDeletedPageName(path);
        const key = idempotencyKey();
        const fingerprint = createHash('sha256')
          .update(JSON.stringify({ page_id: String(pageId), completely: false }))
          .digest('hex');
        const operationId = `trash-resume-${key}`;
        const PageHistoryOperation = crowi.model('PageHistoryOperation');
        await PageHistoryOperation.create({
          actor: before.creator,
          command: 'trash',
          idempotencyKey: key,
          operationId,
          requestFingerprint: fingerprint,
          page: pageId,
          fromPath: path,
          toPath,
          fromStatus: before.status ?? null,
          fromStatusPresent: before.status != null,
          toStatus: 'deleted',
          createRedirect: true,
          source: 'web',
        });
        // Simulate a crash right after `enterTransition` landed: the page is
        // already at `toPath` and mid-move, but `exitTransition` never ran.
        await Page.updateOne({ _id: pageId }, { $set: { path: toPath, status: 'renaming', historyTransition: { operationId, kind: 'trash' } } });

        const res = await request(app).delete('/api/pages').set(headers).set('Idempotency-Key', key).send({ page_id: pageId });

        expect(res.status).toBe(200);
        expect(res.headers['idempotency-replayed']).toBe('true');
        expect(res.body.page.path).toBe(toPath);
        expect(res.body.page.status).toBe('deleted');
        const after = await Page.findById(pageId);
        expect(after.historyTransition).toBeNull();
        expect(after.status).toBe('deleted');
        const settledOperation = await PageHistoryOperation.findOne({ operationId });
        expect(settledOperation.result?.status).toBe('succeeded');
      });

      it('AC-8: returns 409 PAGE_TRANSITION_IN_PROGRESS for a normal (non-re-entry) delete against an already-transitional page', async () => {
        const headers = authHeaders(accessToken);
        const path = `${PATH_PREFIX}trash-transitional-miss`;
        const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# mid move' });
        const pageId = createRes.body.page._id;
        // Owned by a DIFFERENT (unrelated) operation — no record exists for
        // the fresh key this request is about to use.
        await Page.updateOne({ _id: pageId }, { $set: { status: 'renaming', historyTransition: { operationId: 'another-operation', kind: 'rename' } } });

        const res = await request(app).delete('/api/pages').set(headers).set('Idempotency-Key', idempotencyKey()).send({ page_id: pageId });

        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('PAGE_TRANSITION_IN_PROGRESS');
      });

      // Hard delete has no Idempotency-Key / operation record to resume
      // through, so it must NOT go through the re-entry read: a page mid
      // rename/trash/restore has to stay hidden here, or a hard delete could
      // destroy it out from under that other in-flight operation.
      it('returns 404 PAGE_NOT_FOUND for a hard delete (completely=true) against a transitional page, and leaves it untouched', async () => {
        const headers = authHeaders(accessToken);
        const path = `${PATH_PREFIX}trash-transitional-hard-delete`;
        const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# mid move' });
        const pageId = createRes.body.page._id;
        await Page.updateOne({ _id: pageId }, { $set: { status: 'renaming', historyTransition: { operationId: 'another-operation', kind: 'rename' } } });

        const res = await request(app).delete('/api/pages').set(headers).set('Idempotency-Key', idempotencyKey()).send({ page_id: pageId, completely: true });

        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('PAGE_NOT_FOUND');

        const after = await Page.findById(pageId);
        expect(after).not.toBeNull();
        expect(after.status).toBe('renaming');
        expect(after.historyTransition?.operationId).toBe('another-operation');
      });
    });
  });
});

describe('Routes /api/pages/revert (Hono revertDeletedPage)', () => {
  const PATH_PREFIX = '/hono-page-revert-test/';
  let Page;
  let accessToken: string;
  let userId: string;

  beforeAll(async () => {
    Page = crowi.model('Page');

    const created = await createTestUser({
      name: 'RevertPage Test',
      username: 'revertPageTester',
      email: 'revert-page-tester@example.com',
    });
    accessToken = created.accessToken;
    userId = created.user._id.toString();
  });

  afterEach(async () => {
    await cleanupPathPrefix(PATH_PREFIX);
    await cleanupPathPrefix(`/trash${PATH_PREFIX}`);
  });

  describe('POST /api/pages/revert', () => {
    it('returns 401 when no Authorization header is provided', async () => {
      const res = await request(app).post('/api/pages/revert').send({ page_id: '000000000000000000000000' }).set('Content-Type', 'application/json');

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('reverts a soft-deleted page whose original path is empty (no redirect stub left)', async () => {
      const path = `${PATH_PREFIX}revert-empty-destination`;
      const headers = authHeaders(accessToken);

      const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# initial' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      const deleteRes = await request(app).delete('/api/pages').set(headers).set('Idempotency-Key', idempotencyKey()).send({ page_id: pageId });
      expect(deleteRes.status).toBe(200);
      await crowi.drainSideEffects();
      await Page.deleteOne({ path });
      expect(await Page.findOne({ path })).toBeNull();

      const res = await request(app).post('/api/pages/revert').set(headers).set('Idempotency-Key', idempotencyKey()).send({ page_id: pageId });

      expect(res.status).toBe(200);
      expect(res.body.page._id).toBe(pageId);
      expect(res.body.page.path).toBe(path);
    });

    it('reverts a soft-deleted page back to its original path and removes the redirect stub', async () => {
      const path = `${PATH_PREFIX}revert-basic`;
      const headers = authHeaders(accessToken);

      const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# initial' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      const deleteRes = await request(app).delete('/api/pages').set(headers).set('Idempotency-Key', idempotencyKey()).send({ page_id: pageId });
      expect(deleteRes.status).toBe(200);
      expect(deleteRes.body.page.path).toBe(`/trash${path}`);
      const redirectStub = await Page.findOne({ path });
      expect(redirectStub).not.toBeNull();

      // WATCH/IGNORE and inbound/outbound Backlink fixtures on the occupant
      // stub (AC-6), seeded after draining the delete's own side effects.
      await crowi.drainSideEffects();
      const Watcher = crowi.model('Watcher');
      const Backlink = crowi.model('Backlink');
      const otherUserId = new Types.ObjectId();
      await Watcher.upsertWatcher(otherUserId, 'Page', redirectStub._id, Watcher.STATUS_IGNORE);
      await Backlink.create({ page: redirectStub._id, fromPage: new Types.ObjectId(), fromRevision: new Types.ObjectId() }); // inbound
      await Backlink.create({ page: new Types.ObjectId(), fromPage: redirectStub._id, fromRevision: new Types.ObjectId() }); // outbound

      // The redirect stub at the original path is the input the UI would consult,
      // but the revertDeletedPage contract takes the trashed page's id (per planner).
      // Only the occupant stub is removed (RFC-0026 L-2): not a full permanent delete, which would also take the
      // redirects that lead to the original path.
      const completelyDeletePageSpy = jest.spyOn(Page, 'completelyDeletePage');
      const removePageSpy = jest.spyOn(deletionModule, 'deletePageWithMode');
      let stubDeletion: { actor?: unknown; mode?: string } | undefined;
      try {
        const res = await request(app).post('/api/pages/revert').set(headers).set('Idempotency-Key', idempotencyKey()).send({ page_id: pageId });
        expect(completelyDeletePageSpy).not.toHaveBeenCalled();
        stubDeletion = removePageSpy.mock.calls[0]?.[1];

        expect(res.status).toBe(200);
        expect(res.body.page._id).toBe(pageId);
        expect(res.body.page.path).toBe(path);
        expect(res.body.page.status).toBe('published');
      } finally {
        completelyDeletePageSpy.mockRestore();
        removePageSpy.mockRestore();
      }

      expect(stubDeletion?.mode).toBe('redirect_stub_cleanup');
      expect(String(stubDeletion?.actor)).toBe(userId);

      const pageDoc = await Page.findById(pageId);
      expect(pageDoc).not.toBeNull();
      expect(pageDoc.path).toBe(path);
      expect(pageDoc.status).toBe('published');

      // The redirect page that was created at the original path on delete should be
      // completely removed during revert (only the reverted page should remain there).
      const pagesAtPath = await Page.find({ path });
      expect(pagesAtPath).toHaveLength(1);
      expect(pagesAtPath[0]._id.toString()).toBe(pageId);
      expect(pagesAtPath[0].redirectTo).toBeNull();
      const PageDeletionRecord = crowi.model('PageDeletionRecord');
      expect(await PageDeletionRecord.countDocuments({ pageId: redirectStub?._id })).toBe(0);

      // The occupant stub's WATCH/IGNORE and inbound/outbound Backlink rows
      // are gone too (AC-6).
      expect(await Watcher.countDocuments({ targetModel: 'Page', target: redirectStub._id })).toBe(0);
      expect(await Backlink.countDocuments({ $or: [{ page: redirectStub._id }, { fromPage: redirectStub._id }] })).toBe(0);
    });

    it('revert deletes the occupant stub and creates the operation record even when its Backlink or Watcher relation cleanup rejects', async () => {
      const Backlink = crowi.model('Backlink');
      const Watcher = crowi.model('Watcher');

      // --- Variant 1: only the Backlink relation cleanup rejects ---
      const backlinkRejectPath = `${PATH_PREFIX}revert-relation-cleanup-reject-backlink`;
      const headers = authHeaders(accessToken);

      const createRes = await request(app).post('/api/pages').set(headers).send({ path: backlinkRejectPath, body: '# initial' });
      expect(createRes.status).toBe(200);
      const backlinkRejectPageId = createRes.body.page._id;

      const deleteRes = await request(app).delete('/api/pages').set(headers).set('Idempotency-Key', idempotencyKey()).send({ page_id: backlinkRejectPageId });
      expect(deleteRes.status).toBe(200);
      const backlinkRejectStub = await Page.findOne({ path: backlinkRejectPath });
      expect(backlinkRejectStub).not.toBeNull();
      await crowi.drainSideEffects();

      const backlinkSpy = jest.spyOn(Backlink, 'removeByPageIdForHardDelete').mockRejectedValueOnce(new Error('MARKER_BACKLINK_CLEANUP_FAILURE'));

      const backlinkRestoreKey = idempotencyKey();
      try {
        const res = await request(app)
          .post('/api/pages/revert')
          .set(headers)
          .set('Idempotency-Key', backlinkRestoreKey)
          .send({ page_id: backlinkRejectPageId });

        expect(res.status).toBe(200);
        expect(res.body.page._id).toBe(backlinkRejectPageId);
        expect(res.body.page.path).toBe(backlinkRejectPath);
        expect(res.body.page.status).toBe('published');
      } finally {
        backlinkSpy.mockRestore();
      }

      // The occupant stub's Page row is gone despite the relation cleanup
      // rejection (best-effort, AC-16).
      expect(await Page.findOne({ _id: backlinkRejectStub._id })).toBeNull();

      // A restore operation record was created and completed normally — the
      // rejection did not prevent it, and a resubmission with the same key
      // replays rather than re-running the destructive destination cleanup.
      const backlinkReplay = await request(app)
        .post('/api/pages/revert')
        .set(headers)
        .set('Idempotency-Key', backlinkRestoreKey)
        .send({ page_id: backlinkRejectPageId });
      expect(backlinkReplay.status).toBe(200);
      expect(backlinkReplay.headers['idempotency-replayed']).toBe('true');
      expect(backlinkReplay.body.page.path).toBe(backlinkRejectPath);

      // --- Variant 2: only the Watcher relation cleanup rejects ---
      const watcherRejectPath = `${PATH_PREFIX}revert-relation-cleanup-reject-watcher`;

      const createRes2 = await request(app).post('/api/pages').set(headers).send({ path: watcherRejectPath, body: '# initial' });
      expect(createRes2.status).toBe(200);
      const watcherRejectPageId = createRes2.body.page._id;

      const deleteRes2 = await request(app).delete('/api/pages').set(headers).set('Idempotency-Key', idempotencyKey()).send({ page_id: watcherRejectPageId });
      expect(deleteRes2.status).toBe(200);
      const watcherRejectStub = await Page.findOne({ path: watcherRejectPath });
      expect(watcherRejectStub).not.toBeNull();
      await crowi.drainSideEffects();

      const watcherSpy = jest.spyOn(Watcher, 'removeByPageId').mockRejectedValueOnce(new Error('MARKER_WATCHER_CLEANUP_FAILURE'));

      const watcherRestoreKey = idempotencyKey();
      try {
        const res = await request(app).post('/api/pages/revert').set(headers).set('Idempotency-Key', watcherRestoreKey).send({ page_id: watcherRejectPageId });

        expect(res.status).toBe(200);
        expect(res.body.page._id).toBe(watcherRejectPageId);
        expect(res.body.page.path).toBe(watcherRejectPath);
        expect(res.body.page.status).toBe('published');
      } finally {
        watcherSpy.mockRestore();
      }

      // The occupant stub's Page row is gone despite the relation cleanup
      // rejection (best-effort, AC-16).
      expect(await Page.findOne({ _id: watcherRejectStub._id })).toBeNull();

      // Same replay guarantee holds for the Watcher-only rejection.
      const watcherReplay = await request(app)
        .post('/api/pages/revert')
        .set(headers)
        .set('Idempotency-Key', watcherRestoreKey)
        .send({ page_id: watcherRejectPageId });
      expect(watcherReplay.status).toBe(200);
      expect(watcherReplay.headers['idempotency-replayed']).toBe('true');
      expect(watcherReplay.body.page.path).toBe(watcherRejectPath);
    });

    it('returns 404 PAGE_NOT_FOUND for unknown page_id', async () => {
      const res = await request(app)
        .post('/api/pages/revert')
        .set(authHeaders(accessToken))
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: '000000000000000000000000' });

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    describe('re-entry authorization (RFC-0021 §16)', () => {
      it('AC-7: resumes a restore crashed between entering and leaving its transition, retried with the same Idempotency-Key', async () => {
        const headers = authHeaders(accessToken);
        const path = `${PATH_PREFIX}restore-resume`;
        const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# restore me' });
        const pageId = createRes.body.page._id;
        const deleteRes = await request(app).delete('/api/pages').set(headers).set('Idempotency-Key', idempotencyKey()).send({ page_id: pageId });
        expect(deleteRes.status).toBe(200);
        const trashedPath = deleteRes.body.page.path;
        const before = await Page.findById(pageId);

        // A genuine restore first clears the destination's redirect stub
        // before entering the transition — mirror that so the crash we
        // simulate below lands where the real command would have left it.
        const redirectStub = await Page.findOne({ path });
        expect(redirectStub).not.toBeNull();
        await Page.deleteOne({ _id: redirectStub._id });

        const key = idempotencyKey();
        const fingerprint = createHash('sha256')
          .update(JSON.stringify({ page_id: String(pageId) }))
          .digest('hex');
        const operationId = `restore-resume-${key}`;
        const PageHistoryOperation = crowi.model('PageHistoryOperation');
        await PageHistoryOperation.create({
          actor: before.creator,
          command: 'restore',
          idempotencyKey: key,
          operationId,
          requestFingerprint: fingerprint,
          page: pageId,
          fromPath: trashedPath,
          toPath: path,
          fromStatus: before.status ?? null,
          fromStatusPresent: before.status != null,
          toStatus: 'published',
          createRedirect: false,
          source: 'web',
        });
        // Simulate a crash right after `enterTransition` landed.
        await Page.updateOne({ _id: pageId }, { $set: { path, status: 'renaming', historyTransition: { operationId, kind: 'restore' } } });

        const res = await request(app).post('/api/pages/revert').set(headers).set('Idempotency-Key', key).send({ page_id: pageId });

        expect(res.status).toBe(200);
        expect(res.headers['idempotency-replayed']).toBe('true');
        expect(res.body.page.path).toBe(path);
        expect(res.body.page.status).toBe('published');
        const after = await Page.findById(pageId);
        expect(after.historyTransition).toBeNull();
        const settledOperation = await PageHistoryOperation.findOne({ operationId });
        expect(settledOperation.result?.status).toBe('succeeded');
      });

      it('AC-8: returns 409 PAGE_TRANSITION_IN_PROGRESS for a normal (non-re-entry) restore against an already-transitional page', async () => {
        const headers = authHeaders(accessToken);
        const path = `${PATH_PREFIX}restore-transitional-miss`;
        const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# mid move' });
        const pageId = createRes.body.page._id;
        await Page.updateOne({ _id: pageId }, { $set: { status: 'renaming', historyTransition: { operationId: 'another-operation', kind: 'trash' } } });

        const res = await request(app).post('/api/pages/revert').set(headers).set('Idempotency-Key', idempotencyKey()).send({ page_id: pageId });

        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('PAGE_TRANSITION_IN_PROGRESS');
      });
    });

    describe('back onto the top page `/`', () => {
      beforeEach(async () => {
        await Page.deleteMany({ path: { $in: ['/', '/trash/'] } });
      });
      afterEach(async () => {
        await Page.deleteMany({ path: { $in: ['/', '/trash/'] } });
      });

      /** A trashed `/`, with the redirect stub its trash left at `/`. */
      const trashTopPage = async (headers: Record<string, string>): Promise<string> => {
        const createRes = await request(app).post('/api/pages').set(headers).send({ path: '/', body: '# top' });
        expect(createRes.status).toBe(200);
        const pageId = createRes.body.page._id;
        const deleteRes = await request(app).delete('/api/pages').set(headers).set('Idempotency-Key', idempotencyKey()).send({ page_id: pageId });
        expect(deleteRes.status).toBe(200);
        expect(deleteRes.body.page.path).toBe('/trash/');
        return pageId;
      };

      it('refuses a trashed page that is not public, as its preview does, and leaves the stub at `/` in place', async () => {
        const headers = authHeaders(accessToken);
        const pageId = await trashTopPage(headers);
        await Page.updateOne({ _id: pageId }, { $set: { grant: 4 } });
        const stub = await Page.findOne({ path: '/' });
        expect(stub?.redirectTo).toBe('/trash/');

        const preview = await request(app).post('/api/pages/restore-preview').set(headers).send({ page_id: pageId });
        expect(preview.status).toBe(400);
        expect(preview.body.error).toEqual({ code: 'TOP_PAGE_GRANT_PUBLIC_ONLY', message: 'The top page is always public.' });

        const res = await request(app).post('/api/pages/revert').set(headers).set('Idempotency-Key', idempotencyKey()).send({ page_id: pageId });
        expect(res.status).toBe(400);
        expect(res.body.error).toEqual({ code: 'TOP_PAGE_GRANT_PUBLIC_ONLY', message: 'The top page is always public.' });

        expect(await Page.findById(pageId)).toMatchObject({ path: '/trash/', status: 'deleted', grant: 4 });
        expect(await Page.findById(stub?._id)).toMatchObject({ path: '/', redirectTo: '/trash/' });
        expect(await Page.db.collection('pagehistoryoperations').countDocuments({ page: new Types.ObjectId(pageId), command: 'restore' })).toBe(0);
      });

      it('still restores a public trashed `/`', async () => {
        const headers = authHeaders(accessToken);
        const pageId = await trashTopPage(headers);

        const preview = await request(app).post('/api/pages/restore-preview').set(headers).send({ page_id: pageId });
        expect(preview.status).toBe(200);
        const res = await request(app).post('/api/pages/revert').set(headers).set('Idempotency-Key', idempotencyKey()).send({ page_id: pageId });
        expect(res.status).toBe(200);
        expect(res.body.page).toMatchObject({ path: '/', grant: 1, status: 'published' });
      });
    });
  });

  describe('arm off: revert of a live page, rename of a trashed page, landings on a home path', () => {
    const post = (url: string, body: object) => request(app).post(url).set(authHeaders(accessToken)).set('Idempotency-Key', idempotencyKey()).send(body);
    const pathOf = async (id: string) => (await Page.findById(id))?.path;

    it('answers 404 to a revert of a live page and to a rename of a trashed one, moving nothing', async () => {
      const live = await createPageViaApi(accessToken, `${PATH_PREFIX}a/trash/b`, '# live');
      const trashed = await createPageViaApi(accessToken, `${PATH_PREFIX}gone`, '# gone');
      await Page.updateOne({ _id: trashed._id }, { $set: { path: `/trash${PATH_PREFIX}gone`, status: 'deleted' } });

      expect((await post('/api/pages/revert', { page_id: live._id })).status).toBe(404);
      for (const include_descendants of [false, true]) {
        const res = await post('/api/pages/rename', { page_id: trashed._id, new_path: `${PATH_PREFIX}back`, include_descendants });
        expect(res.status).toBe(404);
      }
      expect(await pathOf(live._id)).toBe(`${PATH_PREFIX}a/trash/b`);
      expect(await pathOf(trashed._id)).toBe(`/trash${PATH_PREFIX}gone`);
    });

    it('puts nothing on a home path, and still moves a folder below one', async () => {
      const home = '/user/armOffLanding';
      const top = await createPageViaApi(accessToken, `${PATH_PREFIX}x`, '# x');
      const deep = await createPageViaApi(accessToken, `${PATH_PREFIX}x/user/armOffLanding`, '# deep');

      // This route moves a subtree to `/` onto `//…` paths, which the name rule refuses.
      const toRoot = await post('/api/pages/rename', { page_id: top._id, new_path: '/', include_descendants: true });
      expect(toRoot.status).toBe(400);
      expect(toRoot.body.error.code).toBe('PAGE_RENAME_TREE_FAILED');
      expect(toRoot.body.error.conflicts).toEqual(
        expect.arrayContaining([expect.objectContaining({ reasons: expect.arrayContaining(['rename_tree.error.can_not_use_this_name']) })]),
      );
      expect(await pathOf(top._id)).toBe(`${PATH_PREFIX}x`);
      expect(await pathOf(deep._id)).toBe(`${PATH_PREFIX}x/user/armOffLanding`);

      // A folder move by path never carries the folder's own Page, so only what lies below it arrives.
      const below = await post('/api/pages/rename-subtree', { old_path: `${PATH_PREFIX}x`, new_path: home });
      expect(below.status).toBe(200);
      expect(await pathOf(top._id)).toBe(`${PATH_PREFIX}x`);
      expect(await pathOf(deep._id)).toBe(`${home}/user/armOffLanding`);
      expect(await Page.findOne({ path: { $in: [home, `${home}/`] } })).toBeNull();
      await cleanupPathPrefix(home);
    });

    it('refuses a descendant that would arrive on a home path', async () => {
      const portal = await createPageViaApi(accessToken, `${PATH_PREFIX}y/`, '# portal');
      const home = '/user/armOffHome';

      // With a second trailing slash the folder's own portal is not recognised as the folder, so it is carried along.
      const res = await post('/api/pages/rename-subtree', { old_path: `${PATH_PREFIX}y//`, new_path: home });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('PAGE_RENAME_TREE_FAILED');
      expect(res.body.error.conflicts).toEqual([{ path: `${home}/`, reasons: ['PAGE_INVALID_NAME'] }]);
      expect(await pathOf(portal._id)).toBe(`${PATH_PREFIX}y/`);
    });

    it('moves a folder that has no page of its own to below a home path', async () => {
      const home = '/user/armOffBelow';
      const leaf = await createPageViaApi(accessToken, `${PATH_PREFIX}z/leaf`, '# leaf');

      const res = await post('/api/pages/rename-subtree', { old_path: `${PATH_PREFIX}z`, new_path: `${home}/z` });
      expect(res.status).toBe(200);
      expect(await pathOf(leaf._id)).toBe(`${home}/z/leaf`);
      await cleanupPathPrefix(home);
    });
  });
});

describe('Routes /api/pages/seen + /pages/seen-users (Hono seen)', () => {
  const PATH_PREFIX = '/hono-page-seen-test/';
  let Page;
  let Seen;
  let accessToken: string;
  let otherAccessToken: string;
  let userId: string;
  let otherUserId: string;
  let ownerUser: Awaited<ReturnType<typeof createTestUser>>['user'];

  beforeAll(async () => {
    Page = crowi.model('Page');
    Seen = crowi.model('Seen');
    await Seen.ensureUniqueIndex();

    const [owner, other] = await Promise.all([
      createTestUser({ name: 'SeenPage Test', username: 'seenPageTester', email: 'seen-page-tester@example.com' }),
      createTestUser({ name: 'SeenPage Other', username: 'seenPageOther', email: 'seen-page-other@example.com' }),
    ]);
    accessToken = owner.accessToken;
    otherAccessToken = other.accessToken;
    userId = owner.user._id.toString();
    otherUserId = other.user._id.toString();
    ownerUser = owner.user;
  });

  afterEach(() => cleanupPathPrefix(PATH_PREFIX));

  describe('POST /api/pages/seen', () => {
    it('returns 401 when no Authorization header is provided', async () => {
      const res = await request(app).post('/api/pages/seen').send({ page_id: '000000000000000000000000' }).set('Content-Type', 'application/json');

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns 400 INVALID_PAGE_ID when page_id is malformed', async () => {
      const res = await request(app).post('/api/pages/seen').set(authHeaders(accessToken)).send({ page_id: 'not-an-objectid' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_PAGE_ID');
    });

    it('returns 404 PAGE_NOT_FOUND when page_id does not exist', async () => {
      const res = await request(app).post('/api/pages/seen').set(authHeaders(accessToken)).send({ page_id: '000000000000000000000000' });

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('marks the page as seen and returns the populated seenUsers list', async () => {
      const path = `${PATH_PREFIX}basic`;
      const headers = authHeaders(accessToken);

      const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# seen me' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      const res = await request(app).post('/api/pages/seen').set(authHeaders(otherAccessToken)).send({ page_id: pageId });

      expect(res.status).toBe(200);
      expect(res.body.seenUsersCount).toBe(1);
      expect(res.body.seenUsers).toHaveLength(1);
      expect(res.body.seenUsers[0]._id).toBe(otherUserId);
      expect(res.body.seenUsers[0].username).toBe('seenPageOther');

      // Storage check: the Seen relation collection (D-1), not a page-embedded array.
      const rows = await Seen.findByPageId(new Types.ObjectId(pageId));
      expect(rows.map((r) => r.user.toString())).toContain(otherUserId);
    });

    it('is idempotent: re-posting from the same user does not inflate seenUsers', async () => {
      const path = `${PATH_PREFIX}idempotent`;
      const headers = authHeaders(accessToken);

      const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# again' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      const otherHeaders = authHeaders(otherAccessToken);
      const first = await request(app).post('/api/pages/seen').set(otherHeaders).send({ page_id: pageId });
      expect(first.status).toBe(200);
      expect(first.body.seenUsersCount).toBe(1);

      const second = await request(app).post('/api/pages/seen').set(otherHeaders).send({ page_id: pageId });
      expect(second.status).toBe(200);
      expect(second.body.seenUsersCount).toBe(1);
      expect(second.body.seenUsers).toHaveLength(1);
      expect(second.body.seenUsers[0]._id).toBe(otherUserId);

      // The upsert must not duplicate the same {page,user} identity.
      const rows = await Seen.findByPageId(new Types.ObjectId(pageId));
      expect(rows).toHaveLength(1);
    });

    it('returns 404 PAGE_NOT_FOUND when caller is not granted access', async () => {
      const path = `${PATH_PREFIX}private`;
      const ownerHeaders = authHeaders(accessToken);
      const otherHeaders = authHeaders(otherAccessToken);

      const createRes = await request(app).post('/api/pages').set(ownerHeaders).send({ path, body: '# private', grant: 4 });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      const res = await request(app).post('/api/pages/seen').set(otherHeaders).send({ page_id: pageId });

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');

      // The page must remain unmarked-by-other.
      const rows = await Seen.findByPageId(new Types.ObjectId(pageId));
      expect(rows.map((r) => r.user.toString())).not.toContain(otherUserId);
    });

    // AC-13 — the read-back this response is built from (`Seen.findByPageId`)
    // must be primary-pinned; the sibling `GET /pages/:id/likers` read
    // (presence.ts) is a SEPARATE request and must NOT be pinned (F-1).
    it('AC-13: reads its own write back with readPreference primary, while GET /pages/:id/likers is not pinned', async () => {
      const path = `${PATH_PREFIX}primary-pin`;
      const headers = authHeaders(accessToken);
      const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# pin' });
      const pageId = createRes.body.page._id;

      const seenReadModes: unknown[] = [];
      const boundFindByPageId = Seen.findByPageId.bind(Seen);
      const seenSpy = jest.spyOn(Seen, 'findByPageId').mockImplementation((pid, options) => {
        seenReadModes.push(options?.readPreference);
        return boundFindByPageId(pid, options);
      });

      const Like = crowi.model('Like');
      const likeReadModes: unknown[] = [];
      const boundLikeFindByPageId = Like.findByPageId.bind(Like);
      const likeSpy = jest.spyOn(Like, 'findByPageId').mockImplementation((pid) => {
        likeReadModes.push(undefined);
        return boundLikeFindByPageId(pid);
      });

      try {
        const seenRes = await request(app).post('/api/pages/seen').set(headers).send({ page_id: pageId });
        expect(seenRes.status).toBe(200);
        expect(seenReadModes).toEqual(['primary']);

        const likersRes = await request(app).get(`/api/pages/${pageId}/likers`).set(headers);
        expect(likersRes.status).toBe(200);
        expect(likeSpy).toHaveBeenCalledTimes(1);
        expect(likeSpy.mock.calls[0]).toHaveLength(1); // called with only pageId — no options/readPreference argument
      } finally {
        seenSpy.mockRestore();
        likeSpy.mockRestore();
      }
    });

    it('seen respects the read scope: pages:read records and lists, the write routes are refused, an unrelated scope gets 403 and no row', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}scope`, '# scope');
      const readToken = createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user: ownerUser, scopes: ['pages:read'], clientId: 'crowi-cli' });
      const profileToken = createJwtUtil(crowi).signOauthAccessToken({
        apiCredentialVersion: 1,
        user: ownerUser,
        scopes: ['profile:read'],
        clientId: 'crowi-cli',
      });

      const posted = await request(app).post('/api/pages/seen').set(authHeaders(readToken)).send({ page_id: page._id });
      expect(posted.status).toBe(200);
      expect((await request(app).get('/api/pages/seen-users').set(authHeaders(readToken)).query({ page_id: page._id })).status).toBe(200);
      expect((await request(app).post('/api/pages/like').set(authHeaders(readToken)).send({ page_id: page._id })).status).toBe(403);
      expect((await request(app).post('/api/pages/unlike').set(authHeaders(readToken)).send({ page_id: page._id })).status).toBe(403);
      expect((await request(app).put('/api/pages/watch').set(authHeaders(readToken)).send({ page_id: page._id, watching: true })).status).toBe(403);

      await Seen.removeByPageId(new Types.ObjectId(page._id));
      expect((await request(app).post('/api/pages/seen').set(authHeaders(profileToken)).send({ page_id: page._id })).status).toBe(403);
      expect((await request(app).get('/api/pages/seen-users').set(authHeaders(profileToken)).query({ page_id: page._id })).status).toBe(403);
      expect(await Seen.countDocuments({ page: new Types.ObjectId(page._id) })).toBe(0);
    });

    it('seen hides an authorization failure as a 404 and stores nothing', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}auth-failure`, '# fail');
      const spy = jest.spyOn(Page, 'authorizePageReadById').mockRejectedValueOnce(new Error('authorization down'));
      try {
        const res = await request(app).post('/api/pages/seen').set(authHeaders(otherAccessToken)).send({ page_id: page._id });
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
      } finally {
        spy.mockRestore();
      }
      expect(await Seen.countDocuments({ page: new Types.ObjectId(page._id) })).toBe(0);
    });

    it('seen runs one authorization, one upsert, one existence count, one Seen read and one User read, and counts every row including gone viewers', async () => {
      const User = crowi.model('User');
      const gone = await createTestUser({ name: 'Seen Gone', username: 'seenPageGone', email: 'seen-page-gone@example.com' });
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}c7`, '# c7');
      const pageObjectId = new Types.ObjectId(page._id);
      await Seen.add(pageObjectId, gone.user._id);
      await Seen.add(pageObjectId, new Types.ObjectId());
      await User.collection.updateOne({ _id: gone.user._id }, { $set: { status: User.STATUS_DELETED } });

      const authorize = jest.spyOn(Page, 'authorizePageReadById');
      const add = jest.spyOn(Seen, 'add');
      const find = jest.spyOn(Seen, 'findByPageId');
      const users = jest.spyOn(User, 'findUsersByIds');
      const counts = jest.spyOn(Page, 'countDocuments');
      try {
        const res = await request(app).post('/api/pages/seen').set(authHeaders(otherAccessToken)).send({ page_id: page._id });
        expect(res.status).toBe(200);
        expect(res.body.seenUsersCount).toBe(3);
        expect(res.body.seenUsers.map((u: { _id: string }) => u._id)).toEqual([otherUserId]);
        expect(authorize).toHaveBeenCalledTimes(1);
        expect(add).toHaveBeenCalledTimes(1);
        expect(find).toHaveBeenCalledTimes(1);
        expect(find.mock.calls[0][1]).toEqual({ readPreference: 'primary' });
        expect(users).toHaveBeenCalledTimes(1);
        expect(counts.mock.calls.filter(([filter]) => String((filter as { _id?: unknown })?._id) === page._id)).toHaveLength(1);
      } finally {
        for (const spy of [authorize, add, find, users, counts]) spy.mockRestore();
      }
    });

    it('seen keeps the stored row when reading the viewers back fails, and a retry ends with one row', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}readback-fail`, '# fail');
      const pageObjectId = new Types.ObjectId(page._id);
      const spy = jest.spyOn(Seen, 'findByPageId').mockRejectedValueOnce(new Error('read down'));
      try {
        const res = await request(app).post('/api/pages/seen').set(authHeaders(otherAccessToken)).send({ page_id: page._id });
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
      } finally {
        spy.mockRestore();
      }
      expect(await Seen.countDocuments({ page: pageObjectId, user: new Types.ObjectId(otherUserId) })).toBe(1);
      const retry = await request(app).post('/api/pages/seen').set(authHeaders(otherAccessToken)).send({ page_id: page._id });
      expect(retry.status).toBe(200);
      expect(retry.body.seenUsersCount).toBe(1);
      expect(await Seen.countDocuments({ page: pageObjectId })).toBe(1);
    });
  });

  describe('GET /api/pages/seen-users', () => {
    it('returns 401 when no Authorization header is provided', async () => {
      const res = await request(app).get('/api/pages/seen-users').query({ page_id: '000000000000000000000000' });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns 400 INVALID_PAGE_ID when page_id is malformed', async () => {
      const res = await request(app).get('/api/pages/seen-users').set(authHeaders(accessToken)).query({ page_id: 'not-an-objectid' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_PAGE_ID');
    });

    it('returns empty list when no users have seen the page', async () => {
      const path = `${PATH_PREFIX}empty`;
      const createRes = await request(app).post('/api/pages').set(authHeaders(accessToken)).send({ path, body: '# none' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      const res = await request(app).get('/api/pages/seen-users').set(authHeaders(accessToken)).query({ page_id: pageId });

      expect(res.status).toBe(200);
      expect(res.body.seenUsers).toEqual([]);
      expect(res.body.seenUsersCount).toBe(0);
    });

    it('returns the populated seen-user list without recording a new read receipt', async () => {
      const path = `${PATH_PREFIX}view`;
      const ownerHeaders = authHeaders(accessToken);
      const otherHeaders = authHeaders(otherAccessToken);

      const createRes = await request(app).post('/api/pages').set(ownerHeaders).send({ path, body: '# look' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      const seenRes = await request(app).post('/api/pages/seen').set(otherHeaders).send({ page_id: pageId });
      expect(seenRes.status).toBe(200);

      // GET as the page owner who has NOT marked it as seen — the list should
      // still include `otherUser` but the owner must not be added.
      const res = await request(app).get('/api/pages/seen-users').set(ownerHeaders).query({ page_id: pageId });

      expect(res.status).toBe(200);
      expect(res.body.seenUsersCount).toBe(1);
      expect(res.body.seenUsers).toHaveLength(1);
      expect(res.body.seenUsers[0]._id).toBe(otherUserId);

      // Storage assertion: the GET did not add the owner.
      const rows = await Seen.findByPageId(new Types.ObjectId(pageId));
      expect(rows).toHaveLength(1);
    });

    it('returns 404 PAGE_NOT_FOUND when caller is not granted access', async () => {
      const path = `${PATH_PREFIX}forbidden`;
      const createRes = await request(app).post('/api/pages').set(authHeaders(accessToken)).send({ path, body: '# private', grant: 4 });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      const res = await request(app).get('/api/pages/seen-users').set(authHeaders(otherAccessToken)).query({ page_id: pageId });

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('caps returned seenUsers via the limit query while seenUsersCount reflects the full count', async () => {
      const path = `${PATH_PREFIX}limit`;
      const ownerHeaders = authHeaders(accessToken);
      const otherHeaders = authHeaders(otherAccessToken);

      const createRes = await request(app).post('/api/pages').set(ownerHeaders).send({ path, body: '# limit' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      // Two distinct readers leave seen receipts (owner + otherUser).
      await request(app).post('/api/pages/seen').set(ownerHeaders).send({ page_id: pageId });
      await request(app).post('/api/pages/seen').set(otherHeaders).send({ page_id: pageId });

      const res = await request(app).get('/api/pages/seen-users').set(ownerHeaders).query({ page_id: pageId, limit: 1 });

      expect(res.status).toBe(200);
      expect(res.body.seenUsersCount).toBe(2);
      expect(res.body.seenUsers).toHaveLength(1);
    });

    it('lists only ACTIVE viewers in seenUsers while seenUsersCount stays the number of Seen rows, with or without limit', async () => {
      const User = crowi.model('User');
      const ownerHeaders = authHeaders(accessToken);
      const [suspended, deleted] = await Promise.all([
        createTestUser({ name: 'Seen Suspended', username: 'seenPageSuspended', email: 'seen-page-suspended@example.com' }),
        createTestUser({ name: 'Seen Deleted', username: 'seenPageDeleted', email: 'seen-page-deleted@example.com' }),
      ]);
      const createRes = await request(app)
        .post('/api/pages')
        .set(ownerHeaders)
        .send({ path: `${PATH_PREFIX}gone-viewers`, body: '# gone' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;
      const pageObjectId = new Types.ObjectId(pageId);
      await Seen.add(pageObjectId, new Types.ObjectId(otherUserId));
      await Seen.add(pageObjectId, suspended.user._id);
      await Seen.add(pageObjectId, deleted.user._id);
      await User.collection.updateOne({ _id: suspended.user._id }, { $set: { status: User.STATUS_SUSPENDED } });
      await User.collection.updateOne({ _id: deleted.user._id }, { $set: { status: User.STATUS_DELETED } });

      for (const query of [{ page_id: pageId }, { page_id: pageId, limit: 3 }]) {
        const res = await request(app).get('/api/pages/seen-users').set(ownerHeaders).query(query);
        expect(res.status).toBe(200);
        expect(res.body.seenUsersCount).toBe(3);
        expect(res.body.seenUsers.map((u: { _id: string }) => u._id)).toEqual([otherUserId]);
      }
    });

    // AC-5 — `limit` selects the first N rows in Seen `_id` ascending order
    // (D-1's deterministic default sort), NOT insertion/like order; the
    // FULL count is unaffected by `limit`; and the final wire order of the
    // selected users is whatever `User.findUsersByIds` populate returns
    // (createdAt desc), independent of the Seen row order itself.
    it('AC-5: limit selects the first N rows by Seen _id ascending, full count is unaffected by limit', async () => {
      const path = `${PATH_PREFIX}limit-order`;
      const ownerHeaders = authHeaders(accessToken);

      const third = await createTestUser({ name: 'SeenPage Third', username: 'seenPageThird', email: 'seen-page-third@example.com' });

      const createRes = await request(app).post('/api/pages').set(ownerHeaders).send({ path, body: '# limit-order' });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;

      // Insert 3 Seen rows directly, in a KNOWN _id order, independent of
      // any particular wall-clock/POST ordering.
      const pageObjectId = new Types.ObjectId(pageId);
      const rows = [
        await Seen.add(pageObjectId, new Types.ObjectId(otherUserId)),
        await Seen.add(pageObjectId, third.user._id),
        await Seen.add(pageObjectId, new Types.ObjectId(userId)),
      ].map((r) => r.document);
      const sortedByIdAsc = [...rows].sort((a, b) => a._id.toString().localeCompare(b._id.toString()));
      const firstTwoUserIds = sortedByIdAsc.slice(0, 2).map((r) => r.user.toString());

      const res = await request(app).get('/api/pages/seen-users').set(ownerHeaders).query({ page_id: pageId, limit: 2 });

      expect(res.status).toBe(200);
      // seenUsersCount reflects the FULL relation size, not the limited slice.
      expect(res.body.seenUsersCount).toBe(3);
      expect(res.body.seenUsers).toHaveLength(2);
      const returnedIds = res.body.seenUsers.map((u: { _id: string }) => u._id);
      expect(new Set(returnedIds)).toEqual(new Set(firstTwoUserIds));
    });
  });
});

describe('Routes /api/pages/like and /api/pages/unlike (Hono)', () => {
  const PATH_PREFIX = '/hono-page-like-test/';
  let Page;
  let Like;
  let Activity;
  let accessToken: string;
  let otherAccessToken: string;
  let userId: string;

  beforeAll(async () => {
    Page = crowi.model('Page');
    Like = crowi.model('Like');
    Activity = crowi.model('Activity');
    await Like.ensureUniqueIndex();

    const owner = await createTestUser({
      name: 'LikePage Test',
      username: 'likePageTester',
      email: 'like-page-tester@example.com',
    });
    accessToken = owner.accessToken;
    userId = owner.user._id.toString();

    const other = await createTestUser({
      name: 'LikePage Other',
      username: 'likePageOther',
      email: 'like-page-other@example.com',
    });
    otherAccessToken = other.accessToken;
  });

  afterEach(() => cleanupPathPrefix(PATH_PREFIX));

  describe('POST /api/pages/like', () => {
    it('returns 401 without auth', async () => {
      const res = await request(app).post('/api/pages/like').send({ page_id: '000000000000000000000000' });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns 400 INVALID_PAGE_ID when page_id is malformed', async () => {
      const res = await request(app).post('/api/pages/like').set(authHeaders(accessToken)).send({ page_id: 'not-an-objectid' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_PAGE_ID');
    });

    it('returns 404 PAGE_NOT_FOUND for unknown page_id', async () => {
      const res = await request(app).post('/api/pages/like').set(authHeaders(accessToken)).send({ page_id: '000000000000000000000000' });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('returns 404 PAGE_NOT_FOUND when caller is not granted access', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}private`, '# private', 4);

      const res = await request(app).post('/api/pages/like').set(authHeaders(otherAccessToken)).send({ page_id: page._id });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');

      // The page should not have been mutated.
      expect(await Like.countDocuments({ page: new Types.ObjectId(page._id), user: userId })).toBe(0);
    });

    it('adds a Like row on first call and returns the page with isLiked:true / likerCount:1', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}like-once`, '# like');

      const res = await request(app).post('/api/pages/like').set(authHeaders(accessToken)).send({ page_id: page._id });

      expect(res.status).toBe(200);
      expect(res.body.page).toBeDefined();
      expect(res.body.page._id).toBe(page._id);
      expect(res.body.page.isLiked).toBe(true);
      expect(res.body.page.likerCount).toBe(1);
      expect(res.body.page.liker).toBeUndefined();

      expect(await Like.countDocuments({ page: new Types.ObjectId(page._id), user: userId })).toBe(1);
    });

    it('is idempotent: liking twice keeps the user liked exactly once', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}like-twice`, '# like');

      const first = await request(app).post('/api/pages/like').set(authHeaders(accessToken)).send({ page_id: page._id });
      expect(first.status).toBe(200);

      const second = await request(app).post('/api/pages/like').set(authHeaders(accessToken)).send({ page_id: page._id });
      expect(second.status).toBe(200);
      expect(second.body.page.isLiked).toBe(true);
      expect(second.body.page.likerCount).toBe(1);

      expect(await Like.countDocuments({ page: new Types.ObjectId(page._id), user: userId })).toBe(1);
    });

    // AC-1 — the LIKE Activity is saved, and its notifications started, exactly once per actual
    // transition, never once per HTTP call (a retry against an already-
    // liked page is a no-op transition and must not create a 2nd Activity).
    it('AC-1: the LIKE Activity is saved and its notifications started exactly once for a real transition, and not again on a retry', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}activity-once`, '# like');
      const saveSpy = jest.spyOn(Activity, 'createLikeForService');
      const startSpy = jest.spyOn(Activity, 'startWatcherFanOut');

      try {
        const first = await request(app).post('/api/pages/like').set(authHeaders(accessToken)).send({ page_id: page._id });
        expect(first.status).toBe(200);
        expect(saveSpy).toHaveBeenCalledTimes(1);
        expect(startSpy).toHaveBeenCalledTimes(1);
        // The saved Document already carries the page's ObjectId as its target.
        const saved = await saveSpy.mock.results[0].value;
        expect(saved.target).toBeInstanceOf(Types.ObjectId);
        expect(startSpy.mock.calls[0][0]).toBe(saved);

        const second = await request(app).post('/api/pages/like').set(authHeaders(accessToken)).send({ page_id: page._id });
        expect(second.status).toBe(200);
        expect(saveSpy).toHaveBeenCalledTimes(1); // still 1 — the retry was not a transition
        expect(startSpy).toHaveBeenCalledTimes(1);
      } finally {
        saveSpy.mockRestore();
        startSpy.mockRestore();
      }
      await crowi.drainSideEffects();

      expect(await Activity.countDocuments({ target: new Types.ObjectId(page._id), action: 'LIKE', user: userId })).toBe(1);
    });

    // AC-1 — D-1's Activity-before-creation re-confirmation: if `Like.remove`
    // completes before the re-confirmation read, the like handler must NOT
    // create a LIKE Activity (there is no Like row left to notify about).
    it('AC-1 regression: no LIKE Activity is created when a concurrent unlike removes the row before the re-confirmation read', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}interleave-no-activity`, '# like');
      const pageObjectId = new Types.ObjectId(page._id);

      const originalAdd = Like.add.bind(Like);
      const addSpy = jest.spyOn(Like, 'add').mockImplementationOnce(async (pid, uid) => {
        const result = await originalAdd(pid, uid);
        // Simulate an unlike that races in and completes BEFORE the like
        // handler's own re-confirmation read.
        await Like.remove(pid, uid);
        return result;
      });
      const activitySpy = jest.spyOn(Activity, 'createLikeForService');

      try {
        const res = await request(app).post('/api/pages/like').set(authHeaders(accessToken)).send({ page_id: page._id });
        expect(res.status).toBe(200);
        expect(res.body.page.isLiked).toBe(false);
        expect(activitySpy).not.toHaveBeenCalled();
      } finally {
        addSpy.mockRestore();
        activitySpy.mockRestore();
      }

      expect(await Like.countDocuments({ page: pageObjectId, user: userId })).toBe(0);
      expect(await Activity.countDocuments({ target: pageObjectId, action: 'LIKE', user: userId })).toBe(0);
    });

    // AC-9 — like/unlike never trigger a single-page reindex (current parity:
    // the search `like_count` only refreshes on the next edit or rebuild).
    it('AC-9: a real like transition does not call indexPageInSearch', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}no-reindex`, '# like');
      const spy = jest.spyOn(pageSearchIndex, 'indexPageInSearchById');

      const res = await request(app).post('/api/pages/like').set(authHeaders(accessToken)).send({ page_id: page._id });
      expect(res.status).toBe(200);
      // Assert BEFORE mockRestore — a post-restore assertion is a silent
      // no-op (reference_jest_spy_assert_after_mockrestore).
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    });
  });

  describe('POST /api/pages/unlike', () => {
    it('returns 401 without auth', async () => {
      const res = await request(app).post('/api/pages/unlike').send({ page_id: '000000000000000000000000' });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns 400 INVALID_PAGE_ID when page_id is malformed', async () => {
      const res = await request(app).post('/api/pages/unlike').set(authHeaders(accessToken)).send({ page_id: 'not-an-objectid' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_PAGE_ID');
    });

    it('returns 404 PAGE_NOT_FOUND for unknown page_id', async () => {
      const res = await request(app).post('/api/pages/unlike').set(authHeaders(accessToken)).send({ page_id: '000000000000000000000000' });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('returns 404 PAGE_NOT_FOUND when caller is not granted access', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}private-unlike`, '# private', 4);

      const res = await request(app).post('/api/pages/unlike').set(authHeaders(otherAccessToken)).send({ page_id: page._id });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('removes the Like row after a like and returns isLiked:false / likerCount:0', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}unlike-after-like`, '# u');

      const likeRes = await request(app).post('/api/pages/like').set(authHeaders(accessToken)).send({ page_id: page._id });
      expect(likeRes.status).toBe(200);
      expect(likeRes.body.page.isLiked).toBe(true);

      const res = await request(app).post('/api/pages/unlike').set(authHeaders(accessToken)).send({ page_id: page._id });

      expect(res.status).toBe(200);
      expect(res.body.page._id).toBe(page._id);
      expect(res.body.page.isLiked).toBe(false);
      expect(res.body.page.likerCount).toBe(0);

      expect(await Like.countDocuments({ page: new Types.ObjectId(page._id), user: userId })).toBe(0);
    });

    it('is idempotent: unliking a non-liked page returns the page unchanged', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}unlike-noop`, '# u');

      const res = await request(app).post('/api/pages/unlike').set(authHeaders(accessToken)).send({ page_id: page._id });

      expect(res.status).toBe(200);
      expect(res.body.page._id).toBe(page._id);
      expect(res.body.page.isLiked).toBe(false);
      expect(res.body.page.likerCount).toBe(0);
    });

    // AC-1 — the removal of the LIKE Activity is announced once per stored Activity on a real
    // transition, and never on a no-op unlike retry.
    it('AC-1: the LIKE Activity removal is announced once for a real transition, and not again on a retry', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}unlike-activity-once`, '# u');
      await request(app).post('/api/pages/like').set(authHeaders(accessToken)).send({ page_id: page._id });
      await crowi.drainSideEffects();

      const spy = jest.spyOn(crowi.event('Activity'), 'emit');
      try {
        const first = await request(app).post('/api/pages/unlike').set(authHeaders(accessToken)).send({ page_id: page._id });
        expect(first.status).toBe(200);
        expect(spy.mock.calls.filter(([name]) => name === 'remove')).toHaveLength(1);

        const second = await request(app).post('/api/pages/unlike').set(authHeaders(accessToken)).send({ page_id: page._id });
        expect(second.status).toBe(200);
        expect(spy.mock.calls.filter(([name]) => name === 'remove')).toHaveLength(1);
      } finally {
        spy.mockRestore();
      }
      await crowi.drainSideEffects();
      expect(await Activity.countDocuments({ target: new Types.ObjectId(page._id), action: 'LIKE', user: userId })).toBe(0);
    });

    it('AC-9: a real unlike transition does not call indexPageInSearch', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}unlike-no-reindex`, '# u');
      await request(app).post('/api/pages/like').set(authHeaders(accessToken)).send({ page_id: page._id });

      const spy = jest.spyOn(pageSearchIndex, 'indexPageInSearchById');
      const res = await request(app).post('/api/pages/unlike').set(authHeaders(accessToken)).send({ page_id: page._id });
      expect(res.status).toBe(200);
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    });
  });

  // AC-3 — viewer-scoped isLiked: getPage / like / unlike responses reflect
  // the REQUESTING viewer's own membership, not the page author's.
  describe('AC-3: viewer-scoped isLiked / likerCount', () => {
    it('two different viewers see independent isLiked for the same page', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}viewer-scoped`, '# v');
      await request(app).post('/api/pages/like').set(authHeaders(accessToken)).send({ page_id: page._id });

      const ownerView = await request(app).get('/api/pages').set(authHeaders(accessToken)).query({ page_id: page._id });
      expect(ownerView.status).toBe(200);
      expect(ownerView.body.page.isLiked).toBe(true);
      expect(ownerView.body.page.likerCount).toBe(1);

      const otherView = await request(app).get('/api/pages').set(authHeaders(otherAccessToken)).query({ page_id: page._id });
      expect(otherView.status).toBe(200);
      expect(otherView.body.page.isLiked).toBe(false);
      expect(otherView.body.page.likerCount).toBe(1);
    });

    it('like directly returns isLiked:true and unlike directly returns isLiked:false, absent any other concurrent toggle', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}viewer-scoped-toggle`, '# v');

      const likeRes = await request(app).post('/api/pages/like').set(authHeaders(accessToken)).send({ page_id: page._id });
      expect(likeRes.body.page.isLiked).toBe(true);

      const unlikeRes = await request(app).post('/api/pages/unlike').set(authHeaders(accessToken)).send({ page_id: page._id });
      expect(unlikeRes.body.page.isLiked).toBe(false);
    });
  });

  // AC-10 — the write-after-check delete/insert race guard (D-6): a like /
  // seen write that lands after the Page has been hard-deleted must be
  // detected and compensated, not silently served back as 200.
  describe('AC-10: delete/insert race guard', () => {
    it('like: when the Page is hard-deleted immediately after the write, the written Like row is removed and the request errors', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}race-like`, '# race');
      const pageObjectId = new Types.ObjectId(page._id);

      const originalCountDocuments = Page.countDocuments.bind(Page);
      const spy = jest.spyOn(Page, 'countDocuments').mockImplementationOnce(() => {
        // Simulate the Page having been hard-deleted between
        // `loadGrantedPage` and this existence check.
        return { exec: async () => 0, read: () => ({ exec: async () => 0 }) } as unknown as ReturnType<typeof originalCountDocuments>;
      });

      try {
        const res = await request(app).post('/api/pages/like').set(authHeaders(accessToken)).send({ page_id: page._id });
        expect(res.status).toBe(500);
      } finally {
        spy.mockRestore();
      }

      // The compensating removal must have taken back the row this request wrote.
      expect(await Like.countDocuments({ page: pageObjectId, user: userId })).toBe(0);
    });

    it('unlike: when the Page is hard-deleted immediately after the write, the request errors instead of returning the stale Page as 200', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}race-unlike`, '# race');
      await request(app).post('/api/pages/like').set(authHeaders(accessToken)).send({ page_id: page._id });

      const originalCountDocuments = Page.countDocuments.bind(Page);
      const spy = jest.spyOn(Page, 'countDocuments').mockImplementationOnce(() => {
        return { exec: async () => 0, read: () => ({ exec: async () => 0 }) } as unknown as ReturnType<typeof originalCountDocuments>;
      });

      try {
        const res = await request(app).post('/api/pages/unlike').set(authHeaders(accessToken)).send({ page_id: page._id });
        expect(res.status).toBe(500);
      } finally {
        spy.mockRestore();
      }
    });

    // AC-10 (row 1/2, seen half) — the same guard, but for seen: Seen.add's
    // written row must be compensated via `Seen.removeByPageId` (D-1: no
    // single-row remove is public for Seen, so the compensation is the
    // page-wide cleanup static — safe here because the Page is already gone
    // and every row for that pageId is an orphan regardless of whose it is).
    it('seen: when the Page is hard-deleted immediately after the write, the written Seen row is removed and the request errors', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}race-seen`, '# race');
      const pageObjectId = new Types.ObjectId(page._id);
      const Seen = crowi.model('Seen');
      const bystander = new Types.ObjectId();
      const elsewhere = { page: new Types.ObjectId(), user: new Types.ObjectId() };
      await Seen.add(pageObjectId, bystander);
      await Seen.add(elsewhere.page, elsewhere.user);

      const originalCountDocuments = Page.countDocuments.bind(Page);
      const spy = jest.spyOn(Page, 'countDocuments').mockImplementationOnce(() => {
        // Simulate the Page having been hard-deleted between
        // `loadGrantedPage` and this existence check.
        return { exec: async () => 0, read: () => ({ exec: async () => 0 }) } as unknown as ReturnType<typeof originalCountDocuments>;
      });

      try {
        const res = await request(app).post('/api/pages/seen').set(authHeaders(accessToken)).send({ page_id: page._id });
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
        expect(res.headers['x-content-type-options']).toBe('nosniff');
      } finally {
        spy.mockRestore();
      }

      // The compensation clears the whole page (the Page is gone, so every row is an orphan) and nothing of another page.
      expect(await Seen.countDocuments({ page: pageObjectId })).toBe(0);
      expect(await Seen.countDocuments({ page: elsewhere.page, user: elsewhere.user })).toBe(1);
      await Seen.removeByPageId(elsewhere.page);
    });

    // AC-10 (row 2/2) — the guard must also fire when `Like.add` itself
    // returns `{ document: null, inserted: false }` (D-1: a concurrent
    // unlike beat the E11000 re-read). There is no row THIS request wrote,
    // so no compensating `Like.remove` call is expected — but the post-write
    // existence check must still fire and reject rather than serve the
    // deleted Page back as 200.
    it('like: when Like.add returns {document: null} and the Page is hard-deleted, the request still errors without a spurious Like.remove', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}race-like-null-doc`, '# race');
      const pageObjectId = new Types.ObjectId(page._id);

      const addSpy = jest.spyOn(Like, 'add').mockResolvedValueOnce({ document: null, inserted: false });
      const removeSpy = jest.spyOn(Like, 'remove');

      const originalCountDocuments = Page.countDocuments.bind(Page);
      const countSpy = jest.spyOn(Page, 'countDocuments').mockImplementationOnce(() => {
        return { exec: async () => 0, read: () => ({ exec: async () => 0 }) } as unknown as ReturnType<typeof originalCountDocuments>;
      });

      try {
        const res = await request(app).post('/api/pages/like').set(authHeaders(accessToken)).send({ page_id: page._id });
        expect(res.status).toBe(500);
        // `document` was null — this request wrote nothing of its own, so
        // there is nothing to compensate.
        expect(removeSpy).not.toHaveBeenCalled();
      } finally {
        addSpy.mockRestore();
        removeSpy.mockRestore();
        countSpy.mockRestore();
      }

      expect(await Like.countDocuments({ page: pageObjectId, user: userId })).toBe(0);
    });
  });

  // AC-13 (row 2/2) — `populatePageRelationData`'s membership/count bulk
  // queries and the D-6 post-write existence check are both primary-pinned,
  // and the existence check goes through the chainable `Page.countDocuments`
  // rather than `Page.exists` (which Page overrides as a non-chainable
  // async static — `.read()` would not exist on its return value).
  describe('AC-13: populatePageRelationData bulk queries and the D-6 existence check are primary-pinned', () => {
    it('getPage issues its 3 relation bulk queries (like/seen counts, viewer membership) with readPreference primary', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}ac13-bulk-pin`, '# pin');
      const Seen = crowi.model('Seen');

      const likeCountsSpy = jest.spyOn(Like, 'getCountsByPageIds');
      const seenCountsSpy = jest.spyOn(Seen, 'getCountsByPageIds');
      const likedSpy = jest.spyOn(Like, 'getLikedPageIdsByUser');

      try {
        const res = await request(app).get('/api/pages').set(authHeaders(accessToken)).query({ page_id: page._id });
        expect(res.status).toBe(200);

        // Assertions must run before `mockRestore()` below — restoring a
        // spy also clears its recorded `mock.calls`.
        expect(likeCountsSpy).toHaveBeenCalledWith([page._id], { readPreference: 'primary' });
        expect(seenCountsSpy).toHaveBeenCalledWith([page._id], { readPreference: 'primary' });
        expect(likedSpy).toHaveBeenCalledWith([page._id], expect.anything(), { readPreference: 'primary' });
      } finally {
        likeCountsSpy.mockRestore();
        seenCountsSpy.mockRestore();
        likedSpy.mockRestore();
      }
    });

    it("the D-6 existence check reads via chainable Page.countDocuments(...).read('primary'), never Page.exists", async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}ac13-exists-pin`, '# pin');

      const existsSpy = jest.spyOn(Page, 'exists');
      const readModes: unknown[] = [];
      const originalCountDocuments = Page.countDocuments.bind(Page);
      const countDocumentsSpy = jest.spyOn(Page, 'countDocuments').mockImplementation((...args: Parameters<typeof originalCountDocuments>) => {
        const query = originalCountDocuments(...args);
        const originalRead = query.read.bind(query);
        query.read = ((mode: Parameters<typeof query.read>[0]) => {
          readModes.push(mode);
          return originalRead(mode);
        }) as typeof query.read;
        return query;
      });

      try {
        const res = await request(app).post('/api/pages/like').set(authHeaders(accessToken)).send({ page_id: page._id });
        expect(res.status).toBe(200);

        // Same ordering constraint as above — assert before mockRestore.
        expect(existsSpy).not.toHaveBeenCalled();
        expect(readModes).toContain('primary');
      } finally {
        existsSpy.mockRestore();
        countDocumentsSpy.mockRestore();
      }
    });
  });
});

describe('Routes /api/pages/watch (Hono)', () => {
  const PATH_PREFIX = '/hono-page-watch-test/';
  let Page;
  let Watcher;
  let accessToken: string;
  let otherAccessToken: string;
  let userId: string;
  let otherUserId: string;

  beforeAll(async () => {
    Page = crowi.model('Page');
    Watcher = crowi.model('Watcher');

    const owner = await createTestUser({
      name: 'WatchPage Test',
      username: 'watchPageTester',
      email: 'watch-page-tester@example.com',
    });
    accessToken = owner.accessToken;
    userId = owner.user._id.toString();

    const other = await createTestUser({
      name: 'WatchPage Other',
      username: 'watchPageOther',
      email: 'watch-page-other@example.com',
    });
    otherAccessToken = other.accessToken;
    otherUserId = other.user._id.toString();
  });

  afterEach(async () => {
    await cleanupPathPrefix(PATH_PREFIX);
    // Watchers are independent of page paths, so clean by user too.
    await Watcher.deleteMany({ user: { $in: [userId, otherUserId] } });
  });

  // Auto-watch fires from the (fire-and-forget) pageEvent listener, so the
  // Watcher row may not exist yet when the create response returns. Poll on
  // the event loop (shared `waitForModel`) instead of a fixed delay.
  const waitForWatcher = (uid: string, pageId: string) => waitForModel(Watcher, { user: uid, target: new Types.ObjectId(pageId) });

  describe('GET /api/pages/watch', () => {
    it('returns 401 without auth', async () => {
      const res = await request(app).get('/api/pages/watch').query({ page_id: '000000000000000000000000' });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns 400 INVALID_PAGE_ID when page_id is malformed', async () => {
      const res = await request(app).get('/api/pages/watch').set(authHeaders(accessToken)).query({ page_id: 'not-an-objectid' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_PAGE_ID');
    });

    it('returns 404 PAGE_NOT_FOUND for unknown page_id', async () => {
      const res = await request(app).get('/api/pages/watch').set(authHeaders(accessToken)).query({ page_id: '000000000000000000000000' });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('returns 404 PAGE_NOT_FOUND when caller is not granted access', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}private`, '# private', 4);
      const res = await request(app).get('/api/pages/watch').set(authHeaders(otherAccessToken)).query({ page_id: page._id });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('returns watching=true for the page creator (auto-watch materialises a WATCH row on create)', async () => {
      // feature-watch-autosubscribe — creating a page auto-creates an
      // explicit WATCH watcher row for the creator (events/page.ts), so
      // getWatchStatus reports watching=true from a real row (no derive-
      // from-getNotificationTargetUsers fallback anymore).
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}default-creator`, '# hi');
      const watcher = await waitForWatcher(userId, page._id);
      expect(watcher).not.toBeNull();
      expect(watcher.status).toBe(Watcher.STATUS_WATCH);

      const res = await request(app).get('/api/pages/watch').set(authHeaders(accessToken)).query({ page_id: page._id });

      expect(res.status).toBe(200);
      expect(res.body.watching).toBe(true);
    });

    it('returns watching=false for an unrelated reader (no Watcher record)', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}default-other`, '# hi');

      const res = await request(app).get('/api/pages/watch').set(authHeaders(otherAccessToken)).query({ page_id: page._id });

      expect(res.status).toBe(200);
      expect(res.body.watching).toBe(false);
    });

    it('returns watching=true when an explicit WATCH Watcher record exists', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}explicit-watch`, '# w');
      await Watcher.watchByPageId(new Types.ObjectId(otherUserId), new Types.ObjectId(page._id), Watcher.STATUS_WATCH);

      const res = await request(app).get('/api/pages/watch').set(authHeaders(otherAccessToken)).query({ page_id: page._id });

      expect(res.status).toBe(200);
      expect(res.body.watching).toBe(true);
    });

    it('returns watching=false when an explicit IGNORE Watcher record exists, even for the creator', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}explicit-ignore`, '# i');
      // Let the create auto-watch settle first (avoids racing the explicit
      // IGNORE write against the fire-and-forget listener), then flip the
      // creator's row to IGNORE: an explicit opt-out must win.
      await waitForWatcher(userId, page._id);
      await Watcher.watchByPageId(new Types.ObjectId(userId), new Types.ObjectId(page._id), Watcher.STATUS_IGNORE);

      const res = await request(app).get('/api/pages/watch').set(authHeaders(accessToken)).query({ page_id: page._id });

      expect(res.status).toBe(200);
      expect(res.body.watching).toBe(false);
    });
  });

  describe('PUT /api/pages/watch', () => {
    it('returns 401 without auth', async () => {
      const res = await request(app).put('/api/pages/watch').send({ page_id: '000000000000000000000000', watching: true });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns 400 INVALID_PAGE_ID when page_id is malformed', async () => {
      const res = await request(app).put('/api/pages/watch').set(authHeaders(accessToken)).send({ page_id: 'not-an-objectid', watching: true });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_PAGE_ID');
    });

    it('returns 404 PAGE_NOT_FOUND for unknown page_id', async () => {
      const res = await request(app).put('/api/pages/watch').set(authHeaders(accessToken)).send({ page_id: '000000000000000000000000', watching: true });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('returns 404 PAGE_NOT_FOUND when caller is not granted access', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}private-put`, '# private', 4);
      const res = await request(app).put('/api/pages/watch').set(authHeaders(otherAccessToken)).send({ page_id: page._id, watching: true });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('upserts a WATCH record when watching=true and returns the new state', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}set-watch`, '# w');

      const res = await request(app).put('/api/pages/watch').set(authHeaders(otherAccessToken)).send({ page_id: page._id, watching: true });

      expect(res.status).toBe(200);
      expect(res.body.watching).toBe(true);

      // target is Schema.Types.Mixed: query with ObjectId because the API
      // handler stores ObjectIds (via loaded.page._id), and Mongoose does
      // not auto-cast on Mixed paths.
      const watcher = await Watcher.findOne({ user: otherUserId, target: new Types.ObjectId(page._id) });
      expect(watcher).not.toBeNull();
      expect(watcher.status).toBe(Watcher.STATUS_WATCH);
      expect(watcher.targetModel).toBe('Page');
    });

    it('upserts an IGNORE record when watching=false and returns the new state', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}set-ignore`, '# i');

      const res = await request(app).put('/api/pages/watch').set(authHeaders(accessToken)).send({ page_id: page._id, watching: false });

      expect(res.status).toBe(200);
      expect(res.body.watching).toBe(false);

      const watcher = await Watcher.findOne({ user: userId, target: new Types.ObjectId(page._id) });
      expect(watcher).not.toBeNull();
      expect(watcher.status).toBe(Watcher.STATUS_IGNORE);
    });

    it('flips an existing WATCH record to IGNORE without creating a duplicate', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}flip`, '# flip');

      const first = await request(app).put('/api/pages/watch').set(authHeaders(otherAccessToken)).send({ page_id: page._id, watching: true });
      expect(first.status).toBe(200);

      const second = await request(app).put('/api/pages/watch').set(authHeaders(otherAccessToken)).send({ page_id: page._id, watching: false });
      expect(second.status).toBe(200);
      expect(second.body.watching).toBe(false);

      const watchers = await Watcher.find({ user: otherUserId, target: new Types.ObjectId(page._id) });
      expect(watchers).toHaveLength(1);
      expect(watchers[0].status).toBe(Watcher.STATUS_IGNORE);
    });
  });
});

describe('Routes /api/pages/list (Hono listPages — trash / include_deleted)', () => {
  const PATH_PREFIX = '/hono-page-trash-list-test/';
  let Page;
  let accessToken: string;

  beforeAll(async () => {
    Page = crowi.model('Page');

    ({ accessToken } = await createTestUser({
      name: 'TrashList Test',
      username: 'trashListTester',
      email: 'trash-list-tester@example.com',
    }));
  });

  afterEach(async () => {
    await cleanupPathPrefix(PATH_PREFIX);
    await cleanupPathPrefix(`/trash${PATH_PREFIX}`);
  });

  // Soft-delete a page via the API so it ends up under /trash/<original> with status='deleted'.
  const softDeleteViaApi = async (pageId: string) => {
    const res = await request(app).delete('/api/pages').set(authHeaders(accessToken)).set('Idempotency-Key', idempotencyKey()).send({ page_id: pageId });
    if (res.status !== 200) {
      throw new Error(`Failed to soft-delete page (${pageId}): ${res.status} ${JSON.stringify(res.body)}`);
    }
    return res.body.page as { _id: string; path: string; status: string };
  };

  it('returns deleted pages when include_deleted=true is set explicitly', async () => {
    const path = `${PATH_PREFIX}explicit`;
    const headers = authHeaders(accessToken);

    const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# to be deleted' });
    expect(createRes.status).toBe(200);
    const pageId = createRes.body.page._id;
    const deleted = await softDeleteViaApi(pageId);
    expect(deleted.path).toBe(`/trash${path}`);

    // Without the flag — even though we query /trash<prefix>/, server still
    // forces include_deleted=true for /trash/* paths. Use a non-/trash prefix
    // to verify the flag itself works.
    const withoutFlag = await request(app).get('/api/pages/list').set(headers).query({ path: PATH_PREFIX });
    expect(withoutFlag.status).toBe(200);
    const visiblePathsWithoutFlag = (withoutFlag.body.pages as Array<{ path: string }>).map((p) => p.path);
    // The original path was rewritten to /trash/<...> on soft delete; only a redirect
    // page remains at the original path (and it's filtered by redirectTo: null in the query).
    expect(visiblePathsWithoutFlag).not.toContain(path);

    // With include_deleted=true on a /trash<prefix>/ query, the deleted page surfaces.
    const withFlag = await request(app)
      .get('/api/pages/list')
      .set(headers)
      .query({ path: `/trash${PATH_PREFIX}`, include_deleted: 'true' });
    expect(withFlag.status).toBe(200);
    const visiblePathsWithFlag = (withFlag.body.pages as Array<{ path: string; status?: string | null }>).map((p) => p.path);
    expect(visiblePathsWithFlag).toContain(`/trash${path}`);
  });

  it('returns deleted pages for /trash/ paths even when include_deleted is omitted', async () => {
    const path = `${PATH_PREFIX}implicit`;
    const headers = authHeaders(accessToken);

    const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# to be deleted' });
    expect(createRes.status).toBe(200);
    const pageId = createRes.body.page._id;
    await softDeleteViaApi(pageId);

    const res = await request(app)
      .get('/api/pages/list')
      .set(headers)
      .query({ path: `/trash${PATH_PREFIX}` });
    expect(res.status).toBe(200);

    const pages = res.body.pages as Array<{ _id: string; path: string; status?: string | null }>;
    const found = pages.find((p) => p._id === pageId);
    expect(found).toBeDefined();
    expect(found?.path).toBe(`/trash${path}`);
    expect(found?.status).toBe('deleted');
  });

  it('returns portalPage=null for /trash/ subtrees', async () => {
    const path = `${PATH_PREFIX}portal-suppressed`;
    const headers = authHeaders(accessToken);

    const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# soon-to-be-trash' });
    expect(createRes.status).toBe(200);
    const pageId = createRes.body.page._id;
    await softDeleteViaApi(pageId);

    const res = await request(app)
      .get('/api/pages/list')
      .set(headers)
      .query({ path: `/trash${PATH_PREFIX}` });
    expect(res.status).toBe(200);
    expect(res.body.portalPage).toBeNull();
  });

  it('includes renderedAst on the portal document so it renders (not stuck on "Rendering…")', async () => {
    // Regression: listPages projected the portal with the lean
    // pageToResponse(portalPage) (no withRenderedAst), so the web
    // PageContent had no AST and showed "Rendering…" forever. The portal
    // is a full page in the UI, so it must carry renderedAst like the
    // getPage detail path.
    const portalPath = `${PATH_PREFIX}portal-render/`;
    const headers = authHeaders(accessToken);

    const createRes = await request(app).post('/api/pages').set(headers).send({ path: portalPath, body: '# Portal heading' });
    expect(createRes.status).toBe(200);

    const res = await request(app).get('/api/pages/list').set(headers).query({ path: portalPath });
    expect(res.status).toBe(200);
    expect(res.body.portalPage).not.toBeNull();
    expect(res.body.portalPage.revision.renderedAst).toBeTruthy();
  });

  it('keeps the portal revision a full document while a row revision in the same response is body-less', async () => {
    const portalPath = `${PATH_PREFIX}portal-lean/`;
    const rowPath = `${portalPath}row`;
    const headers = authHeaders(accessToken);

    const portalRes = await request(app).post('/api/pages').set(headers).send({ path: portalPath, body: '# Portal heading' });
    expect(portalRes.status).toBe(200);
    const rowRes = await request(app).post('/api/pages').set(headers).send({ path: rowPath, body: 'row body text' });
    expect(rowRes.status).toBe(200);

    const res = await request(app).get('/api/pages/list').set(headers).query({ path: portalPath });
    expect(res.status).toBe(200);
    const row = (res.body.pages as Array<{ _id: string; revision: Record<string, unknown> }>).find((p) => p._id === rowRes.body.page._id);
    expect(row).toBeDefined();
    expect(row?.revision._id).toBe(rowRes.body.page.revision._id);
    expect(res.body.portalPage.revision._id).toBe(portalRes.body.page.revision._id);
    expect(res.body.portalPage.revision._id).not.toBe(row?.revision._id);
    expect(res.body.portalPage.revision.body).toContain('Portal heading');
    expect(res.body.portalPage.revision.renderedAst).toBeTruthy();
    expect(row?.revision).not.toHaveProperty('body');
    expect(row?.revision).not.toHaveProperty('renderedAst');
    expect(row?.revision).not.toHaveProperty('meta');
  });
});

/**
 * Listing-handler visibility coverage for the root / no-path branch
 * (`path === '/'` or `path` omitted). The path-based branch routes
 * through `Page.findListByStartWith`, which uses the model's
 * `visiblePageGrantOr` / `visiblePageStatusOr` helpers; the root branch
 * used to hard-code `grant: { $in: [1, 2] }` which silently dropped
 * the viewer's GRANT_OWNER / GRANT_SPECIFIED pages and leaked
 * GRANT_RESTRICTED pages to non-members. These tests pin the fix.
 */
describe('Routes /api/pages/list (Hono listPages — root branch grant visibility)', () => {
  const PATH_PREFIX = '/hono-page-root-grants-test/';
  let aliceHeaders: ReturnType<typeof authHeaders>;
  let bobHeaders: ReturnType<typeof authHeaders>;

  beforeAll(async () => {
    const alice = await createTestUser({ name: 'Root Alice', username: 'rootGrantAlice', email: 'root-grant-alice@example.com' });
    const bob = await createTestUser({ name: 'Root Bob', username: 'rootGrantBob', email: 'root-grant-bob@example.com' });
    aliceHeaders = authHeaders(alice.accessToken);
    bobHeaders = authHeaders(bob.accessToken);
  });

  afterEach(async () => {
    await cleanupPathPrefix(PATH_PREFIX);
  });

  it("surfaces the viewer's GRANT_OWNER pages in the root listing", async () => {
    const path = `${PATH_PREFIX}owner-only`;
    const create = await request(app).post('/api/pages').set(aliceHeaders).send({ path, body: '# private', grant: 4 });
    expect(create.status).toBe(200);
    const pageId = create.body.page._id as string;

    const list = await request(app).get('/api/pages/list').set(aliceHeaders).query({ path: '/' });
    expect(list.status).toBe(200);
    const pageIds = (list.body.pages as Array<{ _id: string }>).map((p) => p._id);
    expect(pageIds).toContain(pageId);
  });

  it('keeps GRANT_RESTRICTED pages hidden from non-members in the root listing', async () => {
    const path = `${PATH_PREFIX}restricted-secret`;
    // Restricted to Alice only (no grantedUsers carries the owner here,
    // POST endpoint seeds it for grant=4; for grant=2 we set grantedUsers
    // explicitly via setPageGrant to the owner alone).
    const create = await request(app).post('/api/pages').set(aliceHeaders).send({ path, body: '# secret', grant: 2 });
    expect(create.status).toBe(200);
    const pageId = create.body.page._id as string;

    // Bob is not in the grantedUsers list, so the root listing must
    // omit the page entirely. Previously the hard-coded
    // `grant: { $in: [1, 2] }` would have shown it to Bob.
    const list = await request(app).get('/api/pages/list').set(bobHeaders).query({ path: '/' });
    expect(list.status).toBe(200);
    const pageIds = (list.body.pages as Array<{ _id: string }>).map((p) => p._id);
    expect(pageIds).not.toContain(pageId);
  });

  it("surfaces the viewer's own drafts in a path listing with status='draft'", async () => {
    const path = `${PATH_PREFIX}my-draft`;
    const create = await request(app).post('/api/pages/drafts').set(aliceHeaders).send({ path });
    expect(create.status).toBe(201);
    const pageId = create.body.pageId as string;

    const list = await request(app).get('/api/pages/list').set(aliceHeaders).query({ path: PATH_PREFIX });
    expect(list.status).toBe(200);
    const draftRow = (list.body.pages as Array<{ _id: string; status?: string }>).find((p) => p._id === pageId);
    expect(draftRow).toBeDefined();
    // The UI relies on `status === 'draft'` to render the draft badge —
    // a regression that elides the status field would silently undo
    // the visual distinction.
    expect(draftRow?.status).toBe('draft');
  });

  it("keeps another user's draft out of the listing", async () => {
    const path = `${PATH_PREFIX}bobs-private-draft`;
    const create = await request(app).post('/api/pages/drafts').set(bobHeaders).send({ path });
    expect(create.status).toBe(201);
    const pageId = create.body.pageId as string;

    const list = await request(app).get('/api/pages/list').set(aliceHeaders).query({ path: PATH_PREFIX });
    expect(list.status).toBe(200);
    const pageIds = (list.body.pages as Array<{ _id: string }>).map((p) => p._id);
    expect(pageIds).not.toContain(pageId);
  });

  // The two tests above route through findListByStartWith (path branch).
  // The next two pin the root / no-path branch (the else branch this
  // describe block was created to cover) — without them a regression
  // that re-introduces a hard-coded status filter on the else branch
  // would still pass the suite.
  it("surfaces the viewer's own draft in the root listing with status='draft'", async () => {
    const path = `${PATH_PREFIX}root-my-draft`;
    const create = await request(app).post('/api/pages/drafts').set(aliceHeaders).send({ path });
    expect(create.status).toBe(201);
    const pageId = create.body.pageId as string;

    const list = await request(app).get('/api/pages/list').set(aliceHeaders).query({ path: '/' });
    expect(list.status).toBe(200);
    const draftRow = (list.body.pages as Array<{ _id: string; status?: string }>).find((p) => p._id === pageId);
    expect(draftRow).toBeDefined();
    expect(draftRow?.status).toBe('draft');
  });

  it("keeps another user's draft out of the root listing", async () => {
    const path = `${PATH_PREFIX}root-bobs-draft`;
    const create = await request(app).post('/api/pages/drafts').set(bobHeaders).send({ path });
    expect(create.status).toBe(201);
    const pageId = create.body.pageId as string;

    const list = await request(app).get('/api/pages/list').set(aliceHeaders).query({ path: '/' });
    expect(list.status).toBe(200);
    const pageIds = (list.body.pages as Array<{ _id: string }>).map((p) => p._id);
    expect(pageIds).not.toContain(pageId);
  });

  it("keeps another user's draft out when include_deleted is sent as the string 'false'", async () => {
    // Regression: the web client serialises every query param to a
    // string, so `include_deleted: false` goes on the wire as `"false"`.
    // The schema used `z.coerce.boolean()` (= JS `Boolean("false")` ===
    // true), which flipped include_deleted on and skipped the
    // draft/status filter — leaking other users' drafts into the root
    // listing. Sending the literal string here pins that path.
    const path = `${PATH_PREFIX}root-bobs-draft-falsestr`;
    const create = await request(app).post('/api/pages/drafts').set(bobHeaders).send({ path });
    expect(create.status).toBe(201);
    const pageId = create.body.pageId as string;

    const list = await request(app).get('/api/pages/list').set(aliceHeaders).query({ path: '/', include_deleted: 'false' });
    expect(list.status).toBe(200);
    const pageIds = (list.body.pages as Array<{ _id: string }>).map((p) => p._id);
    expect(pageIds).not.toContain(pageId);
  });

  it('honors include_deleted=true on the root listing (mirrors the path branch)', async () => {
    // Create then soft-delete a page so it lands at /trash/<orig> with
    // status='deleted'. The root branch used to silently ignore the
    // include_deleted flag (visiblePageStatusOr never emits
    // STATUS_DELETED), but now omits the status filter when the flag
    // is set, mirroring findListByStartWith.
    const path = `${PATH_PREFIX}include-deleted-root`;
    const createRes = await request(app).post('/api/pages').set(aliceHeaders).send({ path, body: '# soon-deleted' });
    expect(createRes.status).toBe(200);
    const pageId = createRes.body.page._id as string;
    const delRes = await request(app).delete('/api/pages').set(aliceHeaders).set('Idempotency-Key', idempotencyKey()).send({ page_id: pageId });
    expect(delRes.status).toBe(200);

    const withFlag = await request(app).get('/api/pages/list').set(aliceHeaders).query({ path: '/', include_deleted: 'true' });
    expect(withFlag.status).toBe(200);
    const withFlagPaths = (withFlag.body.pages as Array<{ path: string }>).map((p) => p.path);
    expect(withFlagPaths).toContain(`/trash${path}`);

    const withoutFlag = await request(app).get('/api/pages/list').set(aliceHeaders).query({ path: '/' });
    expect(withoutFlag.status).toBe(200);
    const withoutFlagPaths = (withoutFlag.body.pages as Array<{ path: string }>).map((p) => p.path);
    expect(withoutFlagPaths).not.toContain(`/trash${path}`);
  });
});

/**
 * feature-profile-stats-and-page-total — the new top-level `total` on
 * `GET /pages/list`, across every branch (root path='/'/omitted, path
 * prefix, `user=`, include_deleted/trash) and independent of pagination.
 *
 * The root-branch tests use a BEFORE/AFTER delta rather than an absolute
 * expected number: `path=/` and path-omitted match against the whole
 * per-file database (shared with every other describe block in this file),
 * so asserting an absolute total would be coupled to unrelated fixtures'
 * cleanup timing. A delta is exact and independent of that shared state.
 * The path-prefix / user= / trash branches scope their match to this
 * block's own `PATH_PREFIX` (or a specific creator id), so those assert
 * absolute counts directly.
 */
describe('Routes /api/pages/list (Hono listPages — total, feature-profile-stats-and-page-total)', () => {
  const PATH_PREFIX = '/hono-page-list-total-test/';
  let Page: ReturnType<typeof crowi.model>;
  let alice: Awaited<ReturnType<typeof createTestUser>>;
  let bob: Awaited<ReturnType<typeof createTestUser>>;
  let aliceHeaders: ReturnType<typeof authHeaders>;
  let bobHeaders: ReturnType<typeof authHeaders>;

  beforeAll(async () => {
    Page = crowi.model('Page');
    alice = await createTestUser({ name: 'Total Alice', username: 'totalListAlice', email: 'total-list-alice@example.com' });
    bob = await createTestUser({ name: 'Total Bob', username: 'totalListBob', email: 'total-list-bob@example.com' });
    aliceHeaders = authHeaders(alice.accessToken);
    bobHeaders = authHeaders(bob.accessToken);
  });

  afterEach(async () => {
    await cleanupPathPrefix(PATH_PREFIX);
    await cleanupPathPrefix(`/trash${PATH_PREFIX}`);
  });

  it("path=/ — total grows by exactly the newly-visible rows: public + own draft + a page granted (not created) by the viewer; excludes another user's draft and a non-granted page", async () => {
    const before = await request(app).get('/api/pages/list').set(aliceHeaders).query({ path: '/', limit: 1 });
    expect(before.status).toBe(200);
    const totalBefore = before.body.total as number;

    // Visible to alice: public, her own draft, and a restricted page
    // she is granted on (created by bob — exercises the `grantedUsers`
    // branch of visiblePageGrantOr, not just the creator shortcut).
    await request(app)
      .post('/api/pages')
      .set(aliceHeaders)
      .send({ path: `${PATH_PREFIX}root-public`, body: '# public' });
    await request(app)
      .post('/api/pages/drafts')
      .set(aliceHeaders)
      .send({ path: `${PATH_PREFIX}root-my-draft` });
    await Fixture.generate('Page', [
      {
        path: `${PATH_PREFIX}root-granted-to-alice`,
        grant: Page.GRANT_RESTRICTED,
        grantedUsers: [alice.user, bob.user],
        creator: bob.user,
        status: 'published',
      },
    ]);

    // Hidden from alice:
    await request(app)
      .post('/api/pages/drafts')
      .set(bobHeaders)
      .send({ path: `${PATH_PREFIX}root-bobs-draft` });
    await request(app)
      .post('/api/pages')
      .set(bobHeaders)
      .send({ path: `${PATH_PREFIX}root-bobs-restricted`, body: '# secret', grant: 2 });

    const after = await request(app).get('/api/pages/list').set(aliceHeaders).query({ path: '/', limit: 1 });
    expect(after.status).toBe(200);
    expect(after.body.total).toBe(totalBefore + 3);
  });

  it('path unspecified — total reflects the same viewer-visible delta as path=/', async () => {
    const before = await request(app).get('/api/pages/list').set(aliceHeaders).query({ limit: 1 });
    expect(before.status).toBe(200);
    const totalBefore = before.body.total as number;

    await request(app)
      .post('/api/pages')
      .set(aliceHeaders)
      .send({ path: `${PATH_PREFIX}nopath-public`, body: '# public' });
    await request(app)
      .post('/api/pages')
      .set(bobHeaders)
      .send({ path: `${PATH_PREFIX}nopath-bobs-restricted`, body: '# secret', grant: 2 });

    const after = await request(app).get('/api/pages/list').set(aliceHeaders).query({ limit: 1 });
    expect(after.status).toBe(200);
    expect(after.body.total).toBe(totalBefore + 1);
  });

  it('path prefix — total equals the visible row count under the prefix and excludes the portal document (dropped from `pages` too)', async () => {
    const portalPath = `${PATH_PREFIX}portal-total/`;
    await createPageViaApi(alice.accessToken, portalPath, '# portal doc');
    await createPageViaApi(alice.accessToken, `${portalPath}child-a`, '# child a');
    await createPageViaApi(alice.accessToken, `${portalPath}child-b`, '# child b');
    // Not granted to alice — must not count.
    await createPageViaApi(bob.accessToken, `${portalPath}bobs-secret`, '# secret', 2);

    const res = await request(app).get('/api/pages/list').set(aliceHeaders).query({ path: portalPath });
    expect(res.status).toBe(200);
    expect(res.body.portalPage).not.toBeNull();
    expect(res.body.pages.length).toBe(2);
    expect(res.body.total).toBe(2);
  });

  it('path prefix pagination does not undercount a page when the portal document falls inside the first page (regression: portal/content exclusion must be baked into the shared find+count match BEFORE skip/limit, not filtered out of `pages` afterward)', async () => {
    const portalPath = `${PATH_PREFIX}portal-pagination/`;
    await createPageViaApi(alice.accessToken, portalPath, '# portal doc');
    await createPageViaApi(alice.accessToken, `${portalPath}child-a`, '# child a');
    await createPageViaApi(alice.accessToken, `${portalPath}child-b`, '# child b');
    await createPageViaApi(alice.accessToken, `${portalPath}child-c`, '# child c');

    // Sort ascending by path: the portal path is a strict prefix of every
    // child path, so it sorts FIRST — landing inside the `limit: 2` page
    // alongside child-a. If the portal id were dropped from `pages` only
    // AFTER skip/limit (rather than excluded from the match `find`/`count`
    // share), this response would come back with only 1 row and a `null`
    // `pager.next` even though `limit` is 2 and 2 more children remain.
    const page1 = await request(app).get('/api/pages/list').set(aliceHeaders).query({ path: portalPath, sort: 'path', order: 'asc', limit: 2, offset: 0 });
    expect(page1.status).toBe(200);
    expect(page1.body.portalPage).not.toBeNull();
    expect(page1.body.total).toBe(3);
    expect((page1.body.pages as Array<{ path: string }>).map((p) => p.path)).toEqual([`${portalPath}child-a`, `${portalPath}child-b`]);
    expect(page1.body.pager).toEqual({ prev: null, next: 2, offset: 0 });

    const page2 = await request(app).get('/api/pages/list').set(aliceHeaders).query({ path: portalPath, sort: 'path', order: 'asc', limit: 2, offset: 2 });
    expect(page2.status).toBe(200);
    expect(page2.body.total).toBe(3);
    expect((page2.body.pages as Array<{ path: string }>).map((p) => p.path)).toEqual([`${portalPath}child-c`]);
    expect(page2.body.pager).toEqual({ prev: 0, next: null, offset: 2 });
  });

  it('total is stable across offset/limit while pager.next/prev follow the standard next-page pattern', async () => {
    await Promise.all(Array.from({ length: 5 }, (_, i) => createPageViaApi(alice.accessToken, `${PATH_PREFIX}paged-${i}`, `# paged ${i}`)));

    const page1 = await request(app).get('/api/pages/list').set(aliceHeaders).query({ path: PATH_PREFIX, limit: 2, offset: 0 });
    const page2 = await request(app).get('/api/pages/list').set(aliceHeaders).query({ path: PATH_PREFIX, limit: 2, offset: 2 });
    const page3 = await request(app).get('/api/pages/list').set(aliceHeaders).query({ path: PATH_PREFIX, limit: 2, offset: 4 });

    expect(page1.status).toBe(200);
    expect(page1.body.total).toBe(5);
    expect(page2.body.total).toBe(5);
    expect(page3.body.total).toBe(5);
    expect(page1.body.pager).toEqual({ prev: null, next: 2, offset: 0 });
    expect(page2.body.pager).toEqual({ prev: 0, next: 4, offset: 2 });
    expect(page3.body.pager).toEqual({ prev: 2, next: null, offset: 4 });
  });

  it('pager.next is null when the last page holds exactly `limit` rows', async () => {
    await Promise.all(Array.from({ length: 2 }, (_, i) => createPageViaApi(alice.accessToken, `${PATH_PREFIX}full-${i}`, `# full ${i}`)));

    const res = await request(app).get('/api/pages/list').set(aliceHeaders).query({ path: PATH_PREFIX, limit: 2 });

    expect(res.status).toBe(200);
    expect(res.body.pages).toHaveLength(2);
    expect(res.body.pager).toEqual({ prev: null, next: null, offset: 0 });

    const all = await request(app).get('/api/pages/list').set(aliceHeaders).query({ path: PATH_PREFIX, limit: 0 });
    expect(all.body.pages).toHaveLength(2);
    expect(all.body.pager.next).toBeNull();
  });

  it('user=<creator id> — total matches the visible-by-that-creator count, hiding a non-public page from a different viewer', async () => {
    const p1 = await createPageViaApi(bob.accessToken, `${PATH_PREFIX}by-bob-public-a`, '# a');
    const p2 = await createPageViaApi(bob.accessToken, `${PATH_PREFIX}by-bob-public-b`, '# b');
    // Owner-only — hidden from a non-creator viewer even though this is
    // the creator listing's OWN visibility rule (not the root grant rule).
    await createPageViaApi(bob.accessToken, `${PATH_PREFIX}by-bob-owner-only`, '# private', 4);

    const asAlice = await request(app)
      .get('/api/pages/list')
      .set(aliceHeaders)
      .query({ user: String(bob.user._id) });
    expect(asAlice.status).toBe(200);
    expect(asAlice.body.total).toBe(2);
    const idsAsAlice = (asAlice.body.pages as Array<{ _id: string }>).map((p) => p._id).sort();
    expect(idsAsAlice).toEqual([p1._id, p2._id].sort());

    const asBob = await request(app)
      .get('/api/pages/list')
      .set(bobHeaders)
      .query({ user: String(bob.user._id) });
    expect(asBob.status).toBe(200);
    expect(asBob.body.total).toBe(3);
  });

  it('user=<unknown id> — returns total: 0 with an empty pages array (contract-valid, not omitted)', async () => {
    const res = await request(app).get('/api/pages/list').set(aliceHeaders).query({ user: '000000000000000000000000' });
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(0);
    expect(res.body.pages).toEqual([]);
  });

  it('include_deleted / /trash — total counts a soft-deleted page only via the trash view or include_deleted=true', async () => {
    const created = await createPageViaApi(alice.accessToken, `${PATH_PREFIX}to-delete`, '# bye');
    const del = await request(app).delete('/api/pages').set(aliceHeaders).set('Idempotency-Key', idempotencyKey()).send({ page_id: created._id });
    expect(del.status).toBe(200);

    // Soft-delete rewrites the path to /trash/<original> — only a
    // redirect stub remains at the original prefix, and `redirectTo: null`
    // excludes it regardless of include_deleted, so the original-prefix
    // total stays 0 either way.
    const withoutFlag = await request(app).get('/api/pages/list').set(aliceHeaders).query({ path: PATH_PREFIX });
    expect(withoutFlag.status).toBe(200);
    expect(withoutFlag.body.total).toBe(0);

    // /trash/* forces include_deleted=true implicitly; passing it
    // explicitly here mirrors the existing trash-branch precedent test.
    const trashView = await request(app)
      .get('/api/pages/list')
      .set(aliceHeaders)
      .query({ path: `/trash${PATH_PREFIX}`, include_deleted: 'true' });
    expect(trashView.status).toBe(200);
    expect(trashView.body.total).toBe(1);
  });

  it('returns 401 AUTHENTICATION_REQUIRED without a bearer token', async () => {
    const res = await request(app).get('/api/pages/list').query({ path: PATH_PREFIX });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
  });
});

describe('Routes /api/pages/list (Hono listPages — sort / order)', () => {
  const PATH_PREFIX = '/hono-page-sort-test/';
  let headers: ReturnType<typeof authHeaders>;

  beforeAll(async () => {
    const u = await createTestUser({ name: 'Sort Tester', username: 'sortTester', email: 'sort-tester@example.com' });
    headers = authHeaders(u.accessToken);
  });

  afterEach(async () => {
    await cleanupPathPrefix(PATH_PREFIX);
  });

  // Create a page and return { id, revisionId }. Pages are authored in
  // call order, so createdAt follows the sequence of awaited calls.
  const createPage = async (name: string) => {
    const res = await request(app)
      .post('/api/pages')
      .set(headers)
      .send({ path: `${PATH_PREFIX}${name}`, body: `# ${name}` });
    expect(res.status).toBe(200);
    return { id: res.body.page._id as string, revisionId: res.body.page.revision._id as string };
  };

  // Returned ids restricted to (and in the order of) the three we created.
  const orderedOurs = (body: { pages: Array<{ _id: string }> }, ours: string[]) => body.pages.map((p) => p._id).filter((id) => ours.includes(id));

  it('sorts by name (path) ascending', async () => {
    // Created z → a → m so creation order differs from alphabetical.
    const zebra = await createPage('zebra');
    const alpha = await createPage('alpha');
    const mango = await createPage('mango');

    const list = await request(app).get('/api/pages/list').set(headers).query({ path: PATH_PREFIX, sort: 'path', order: 'asc' });
    expect(list.status).toBe(200);
    expect(orderedOurs(list.body, [zebra.id, alpha.id, mango.id])).toEqual([alpha.id, mango.id, zebra.id]);
  });

  it('sorts by createdAt descending (newest authored first)', async () => {
    const zebra = await createPage('zebra');
    const alpha = await createPage('alpha');
    const mango = await createPage('mango');

    const list = await request(app).get('/api/pages/list').set(headers).query({ path: PATH_PREFIX, sort: 'createdAt', order: 'desc' });
    expect(list.status).toBe(200);
    expect(orderedOurs(list.body, [zebra.id, alpha.id, mango.id])).toEqual([mango.id, alpha.id, zebra.id]);
  });

  it('sorts by updatedAt descending, independent of creation order', async () => {
    const zebra = await createPage('zebra');
    const alpha = await createPage('alpha');
    await createPage('mango');

    // Touch the oldest-created page so its updatedAt becomes the newest;
    // by createdAt it would sort last, by updatedAt it must now lead.
    const upd = await request(app).put('/api/pages').set(headers).send({ page_id: zebra.id, body: '# zebra v2', revision_id: zebra.revisionId });
    expect(upd.status).toBe(200);

    const list = await request(app).get('/api/pages/list').set(headers).query({ path: PATH_PREFIX, sort: 'updatedAt', order: 'desc' });
    expect(list.status).toBe(200);
    const ours = orderedOurs(list.body, [zebra.id, alpha.id]);
    expect(ours[0]).toBe(zebra.id);
  });
});

describe('Routes /api/pages/revert-to-revision (Hono revertToRevision)', () => {
  const PATH_PREFIX = '/hono-page-revert-to-revision-test/';
  let Page;
  let Revision;
  let accessToken: string;
  let otherAccessToken: string;

  beforeAll(async () => {
    Page = crowi.model('Page');
    Revision = crowi.model('Revision');

    [{ accessToken }, { accessToken: otherAccessToken }] = await Promise.all([
      createTestUser({ name: 'RevertRev Test', username: 'revertRevTester', email: 'revert-rev-tester@example.com' }),
      createTestUser({ name: 'RevertRev Other', username: 'revertRevOther', email: 'revert-rev-other@example.com' }),
    ]);
  });

  afterEach(() => cleanupPathPrefix(PATH_PREFIX));

  // Create a page then update it so there are two revisions: v1 (original)
  // and v2 (latest). Returns the ids needed to revert back to v1.
  const seedWithHistory = async (slug: string) => {
    const path = `${PATH_PREFIX}${slug}`;
    const headers = authHeaders(accessToken);

    const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# v1 body' });
    expect(createRes.status).toBe(200);
    const pageId = createRes.body.page._id as string;
    const v1RevisionId = createRes.body.page.revision._id as string;

    const updateRes = await request(app).put('/api/pages').set(headers).send({ page_id: pageId, body: '# v2 body', revision_id: v1RevisionId });
    expect(updateRes.status).toBe(200);
    const v2RevisionId = updateRes.body.page.revision._id as string;

    return { path, pageId, v1RevisionId, v2RevisionId };
  };

  describe('POST /api/pages/revert-to-revision', () => {
    it('returns 401 when no Authorization header is provided', async () => {
      const res = await request(app)
        .post('/api/pages/revert-to-revision')
        .send({ page_id: '000000000000000000000000', revision_id: '000000000000000000000000' })
        .set('Content-Type', 'application/json');

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('reverts to a past revision by stacking a new revision with the old body', async () => {
      const { path, pageId, v1RevisionId, v2RevisionId } = await seedWithHistory('basic');

      const res = await request(app).post('/api/pages/revert-to-revision').set(authHeaders(accessToken)).send({ page_id: pageId, revision_id: v1RevisionId });

      expect(res.status).toBe(200);
      expect(res.body.page._id).toBe(pageId);
      expect(res.body.page.path).toBe(path);
      // A brand-new revision id (not v1, not v2) carrying the v1 body.
      expect(res.body.page.revision._id).not.toBe(v1RevisionId);
      expect(res.body.page.revision._id).not.toBe(v2RevisionId);
      expect(res.body.page.revision.body).toBe('# v1 body');

      // The page now points at the new revision.
      const pageDoc = await Page.findById(pageId);
      expect(pageDoc.revision.toString()).toBe(res.body.page.revision._id);
    });

    it('is non-destructive: history grows by one and all past revisions remain', async () => {
      const { path, pageId, v1RevisionId } = await seedWithHistory('history');

      const before = await Revision.countDocuments({ path });
      expect(before).toBe(2); // v1 + v2

      const res = await request(app).post('/api/pages/revert-to-revision').set(authHeaders(accessToken)).send({ page_id: pageId, revision_id: v1RevisionId });
      expect(res.status).toBe(200);

      const after = await Revision.countDocuments({ path });
      expect(after).toBe(3); // v1 + v2 + reverted

      // The original revisions are still present (nothing deleted/mutated).
      const stillThere = await Revision.find({ path }).sort({ createdAt: 1 });
      expect(stillThere.map((r) => r.body)).toEqual(['# v1 body', '# v2 body', '# v1 body']);
    });

    it('stacks on the server-side latest even when the page was updated after the old version was opened', async () => {
      const { path, pageId, v1RevisionId } = await seedWithHistory('stale-base');
      const headers = authHeaders(accessToken);

      // Someone updates the page again → v3 is now the latest. The caller is
      // still holding v1 as the version they are viewing.
      const v3Update = await request(app).put('/api/pages').set(headers).send({ page_id: pageId, body: '# v3 body' });
      expect(v3Update.status).toBe(200);
      const v3RevisionId = v3Update.body.page.revision._id as string;

      // Revert to v1 — no 409, it simply lands on top of v3.
      const res = await request(app).post('/api/pages/revert-to-revision').set(headers).send({ page_id: pageId, revision_id: v1RevisionId });
      expect(res.status).toBe(200);
      expect(res.body.page.revision.body).toBe('# v1 body');
      expect(res.body.page.revision._id).not.toBe(v3RevisionId);

      // v1, v2, v3 + the reverted one = 4, nothing dropped.
      const count = await Revision.countDocuments({ path });
      expect(count).toBe(4);
    });

    it('returns 404 PAGE_NOT_FOUND for an unknown page_id', async () => {
      const { v1RevisionId } = await seedWithHistory('unknown-page');

      const res = await request(app)
        .post('/api/pages/revert-to-revision')
        .set(authHeaders(accessToken))
        .send({ page_id: '000000000000000000000000', revision_id: v1RevisionId });

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('returns 404 PAGE_NOT_FOUND (leak-guard) when the caller is not granted access', async () => {
      const path = `${PATH_PREFIX}private`;
      const ownerHeaders = authHeaders(accessToken);
      const otherHeaders = authHeaders(otherAccessToken);

      // OWNER-grant page seeded with two revisions by its owner.
      const createRes = await request(app).post('/api/pages').set(ownerHeaders).send({ path, body: '# private v1', grant: 4 });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id as string;
      const v1RevisionId = createRes.body.page.revision._id as string;
      const updateRes = await request(app).put('/api/pages').set(ownerHeaders).send({ page_id: pageId, body: '# private v2', revision_id: v1RevisionId });
      expect(updateRes.status).toBe(200);

      // A non-granted user is collapsed to 404, never reverts.
      const res = await request(app).post('/api/pages/revert-to-revision').set(otherHeaders).send({ page_id: pageId, revision_id: v1RevisionId });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');

      // The page's latest is untouched (still v2).
      const pageDoc = await Page.findById(pageId).populate<{ revision: { body: string } }>('revision');
      expect(pageDoc.revision.body).toBe('# private v2');
    });

    it('returns 404 when the revision belongs to a different page', async () => {
      const { pageId } = await seedWithHistory('target');
      // A revision from an unrelated page.
      const other = await seedWithHistory('source');

      const res = await request(app)
        .post('/api/pages/revert-to-revision')
        .set(authHeaders(accessToken))
        .send({ page_id: pageId, revision_id: other.v1RevisionId });

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('returns 400 for a malformed revision_id', async () => {
      const { pageId } = await seedWithHistory('bad-rev');

      const res = await request(app)
        .post('/api/pages/revert-to-revision')
        .set(authHeaders(accessToken))
        .send({ page_id: pageId, revision_id: 'not-an-object-id' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('PAGE_REVERT_TO_REVISION_FAILED');
    });

    it('DC-5 (feature-revision-page-ref): returns 404 — not the leaked body — when revision_id belongs to a page whose path was later reused by a different page', async () => {
      const path = `${PATH_PREFIX}reused-path`;
      const ownerHeaders = authHeaders(accessToken);

      // Page A: owner-only, holds a private body.
      const createA = await request(app).post('/api/pages').set(ownerHeaders).send({ path, body: '# private A secret', grant: 4 });
      expect(createA.status).toBe(200);
      const pageAId = createA.body.page._id as string;
      const revisionAId = createA.body.page.revision._id as string;

      // Hard-delete page A WITHOUT going through Page.removePage — the
      // revision survives, still pointing at the now-gone page A via its
      // immutable `page` id (simulates a standard-lifecycle deviation).
      await Page.deleteOne({ _id: pageAId });

      // Page B: an unrelated PUBLIC page later created at the SAME path.
      const createB = await request(app).post('/api/pages').set(authHeaders(otherAccessToken)).send({ path, body: '# public B' });
      expect(createB.status).toBe(200);
      const pageBId = createB.body.page._id as string;

      // Pre-fix, ownership was checked via `oldRevision.path ===
      // pageData.path` — since both share `path`, this would have passed
      // and let ANY caller with edit access to B "revert" it to A's
      // private body, exposing that body in the response and overwriting
      // B's own content.
      const res = await request(app)
        .post('/api/pages/revert-to-revision')
        .set(authHeaders(otherAccessToken))
        .send({ page_id: pageBId, revision_id: revisionAId });

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');

      // Page B is untouched.
      const pageBDoc = await Page.findById(pageBId).populate<{ revision: { body: string } }>('revision');
      expect(pageBDoc.revision.body).toBe('# public B');
    });
  });
});

describe('RFC-0020 §1 — content type discriminator (Hono page routes)', () => {
  const PATH_PREFIX = '/hono-page-artifact-storage-test/';
  let Page;
  let Revision;
  let accessToken: string;
  let user;
  let userId: string;
  let configSnapshot: ConfigRow[];

  beforeAll(async () => {
    Page = crowi.model('Page');
    Revision = crowi.model('Revision');
    const created = await createTestUser({ name: 'Artifact Storage Test', username: 'artifactStorageTester', email: 'artifact-storage-tester@example.com' });
    accessToken = created.accessToken;
    user = created.user;
    userId = String(created.user._id);

    configSnapshot = await snapshotCrowiConfig(crowi);
  });

  afterAll(() => restoreCrowiConfig(crowi, configSnapshot));

  // Builds a genuinely artifact-kind Page + current Revision via the same
  // model seam a future write-path leaf will use (`Revision.prepareRevision`
  // + `Page.pushRevision`), rather than flipping `contentType` on a Revision
  // that was actually created through the Markdown renderer — the latter
  // would leave a stale `meta` behind that a real artifact Revision never
  // gets (RFC-0020 §1: the artifact branch skips the renderer entirely).
  const createArtifactPage = async (path: string, body: string) => {
    const page = await Page.create({ path, creator: userId, lastUpdateUser: userId });
    const artifactPreWrite = { ok: true as const, body };
    const newRevision = await Revision.prepareRevision(page, body, user, { contentType: 'artifact', artifactPreWrite });
    return pushRevisionForTest(page, newRevision, user);
  };

  afterEach(() => cleanupPathPrefix(PATH_PREFIX));

  test('AC-SC-3: a pointerless Page recovers via a revision_id-omitted PUT, saving the first Revision and the Page hint together', async () => {
    const path = `${PATH_PREFIX}pointerless-recovery`;
    const page = await Page.create({ path, creator: userId, lastUpdateUser: userId });
    expect(page.revision).toBeUndefined();

    const res = await request(app).put('/api/pages').set(authHeaders(accessToken)).send({ page_id: page._id.toString(), body: '# recovered' });
    expect(res.status).toBe(200);
    expect(res.body.page.contentType).toBe('markdown');
    expect(res.body.page.revision.body).toBe('# recovered');

    const reloaded = await Page.findById(page._id).lean();
    expect(reloaded.contentType).toBe('markdown');
    expect(reloaded.revision?.toString()).toBe(res.body.page.revision._id);
  });

  test('AC-SC-4: a plain PUT co-writes the current kind pointer and hint in the same Page save', async () => {
    const created = await createPageViaApi(accessToken, `${PATH_PREFIX}plain-put-hint`, '# v1');
    const res = await request(app).put('/api/pages').set(authHeaders(accessToken)).send({ page_id: created._id, body: '# v2' });
    expect(res.status).toBe(200);
    expect(res.body.page.contentType).toBe('markdown');
    const reloaded = await Page.findById(created._id).lean();
    expect(reloaded.contentType).toBe('markdown');
    expect(reloaded.revision?.toString()).toBe(res.body.page.revision._id);
  });

  test('AC-SC-4: reverting to a historical Revision whose kind differs from the current Page kind is rejected before Page.updatePage, and the renderer is never invoked', async () => {
    const created = await createPageViaApi(accessToken, `${PATH_PREFIX}revert-mismatch`, '# v1');
    // Simulates the mixed-kind history a concurrent pointerless first-save
    // race can leave behind (storage spec §pointer を持つ Page の update /
    // revert / quiet rewrite) — an orphaned artifact Revision sharing this
    // Page's immutable `page` ref, without ever going through pushRevision.
    const orphanArtifact = await Revision.create({
      path: created.path,
      page: new Types.ObjectId(created._id),
      body: '<html>orphan</html>',
      author: userId,
      contentType: 'artifact',
    });

    const before = await Revision.countDocuments({ path: created.path });
    const renderer = crowi.getRenderer();
    const spy = jest.spyOn(renderer, 'runRender');
    let res;
    try {
      res = await request(app)
        .post('/api/pages/revert-to-revision')
        .set(authHeaders(accessToken))
        .send({ page_id: created._id, revision_id: orphanArtifact._id.toString() });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    // The Storage leaf's own
    // hint-based guard (PAGE_REVERT_TO_REVISION_FAILED) is replaced by this
    // leaf with the structured AI-D02 rejection, authoritative on the
    // populated current Revision rather than the `Page.contentType` hint.
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('ARTIFACT_WRITE_REJECTED');
    expect(res.body.error.reason).toBe('CONTENT_TYPE_CONFLICT');
    expect(res.body.error.ruleId).toBe('AI-D02');

    const after = await Revision.countDocuments({ path: created.path });
    expect(after).toBe(before);

    const reloaded = await Page.findById(created._id).lean();
    expect(reloaded.contentType).toBe('markdown');
  });

  test('AC-SC-4: reverting a pointerless Page to an orphaned artifact Revision succeeds as a first save, and the renderer is never invoked', async () => {
    // A target kind of `artifact` now
    // re-validates through `ingestHtmlArtifact` (source: 'stored-revision')
    // before the model call, gated on a request-local policy snapshot; both
    // require delivery to be configured and a well-formed artifact body.
    jest.spyOn(crowi, 'getArtifactDeliveryEnv').mockReturnValue({ artifactOrigin: 'https://artifacts.test', crowiOrigin: 'http://localhost:13001' });

    const path = `${PATH_PREFIX}pointerless-revert`;
    const page = await Page.create({ path, creator: userId, lastUpdateUser: userId });
    const orphan = await Revision.create({
      path,
      page: page._id,
      body: VALID_ARTIFACT_HTML,
      author: userId,
      contentType: 'artifact',
    });

    const renderer = crowi.getRenderer();
    const spy = jest.spyOn(renderer, 'runRender');
    let res;
    try {
      res = await request(app)
        .post('/api/pages/revert-to-revision')
        .set(authHeaders(accessToken))
        .send({ page_id: page._id.toString(), revision_id: orphan._id.toString() });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(res.status).toBe(200);
    expect(res.body.page.contentType).toBe('artifact');
    expect(res.body.page.revision.contentType).toBe('artifact');

    // Stored bytes are ingest's own output (digest markers included), not
    // the fixture verbatim.
    const snapshot = artifactPolicy.resolveArtifactPolicySnapshot(crowi);
    const expected = await artifactIngest.ingestHtmlArtifact(VALID_ARTIFACT_HTML, {
      source: 'stored-revision',
      allowWebFonts: snapshot.allowWebFonts,
      maxBytes: snapshot.maxBytes,
    });
    if (!expected.ok) throw new Error('VALID_ARTIFACT_HTML fixture unexpectedly rejected');
    expect(res.body.page.revision.body).toBe(Buffer.from(expected.bytes).toString('utf8'));
  });

  test('AC-SC-6: list rows return the Page hint (missing = markdown) without an extra Revision query', async () => {
    const markdownPage = await createPageViaApi(accessToken, `${PATH_PREFIX}list-markdown`, '# md');
    const artifactPage = await createArtifactPage(`${PATH_PREFIX}list-artifact`, '<html></html>');

    const revisionFindSpy = jest.spyOn(Revision, 'find');
    const revisionFindByIdSpy = jest.spyOn(Revision, 'findById');
    let res;
    try {
      res = await request(app).get('/api/pages/list').query({ path: PATH_PREFIX }).set(authHeaders(accessToken));
    } finally {
      revisionFindSpy.mockRestore();
      revisionFindByIdSpy.mockRestore();
    }
    expect(res.status).toBe(200);
    const byPath = new Map(res.body.pages.map((p) => [p.path, p.contentType]));
    expect(byPath.get(markdownPage.path)).toBe('markdown');
    expect(byPath.get(artifactPage.path)).toBe('artifact');
    expect(revisionFindSpy).not.toHaveBeenCalled();
    expect(revisionFindByIdSpy).not.toHaveBeenCalled();
  });

  test('AC-SC-7: current page detail for an artifact Page returns the nested kind without invoking the renderer', async () => {
    const created = await createArtifactPage(`${PATH_PREFIX}detail-artifact`, '<html><body>hi</body></html>');

    const renderer = crowi.getRenderer();
    const spy = jest.spyOn(renderer, 'runRender');
    let res;
    try {
      res = await request(app).get('/api/pages').query({ page_id: created._id.toString() }).set(authHeaders(accessToken));
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(res.status).toBe(200);
    expect(res.body.page.contentType).toBe('artifact');
    expect(res.body.page.revision.contentType).toBe('artifact');
    expect(res.body.page.revision.meta).toBeUndefined();
    expect(res.body.page.revision.renderedAst).toBeUndefined();
  });

  test('AC-SC-7: historical page detail returns the selected artifact Revision kind while the top-level hint reflects the latest Markdown Page', async () => {
    const created = await createPageViaApi(accessToken, `${PATH_PREFIX}historical-artifact`, '# v1');
    const orphanArtifact = await Revision.create({
      path: created.path,
      page: new Types.ObjectId(created._id),
      body: '<html>orphan</html>',
      author: userId,
      contentType: 'artifact',
    });

    const renderer = crowi.getRenderer();
    const spy = jest.spyOn(renderer, 'runRender');
    let res;
    try {
      res = await request(app).get('/api/pages').query({ path: created.path, revision_id: orphanArtifact._id.toString() }).set(authHeaders(accessToken));
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(res.status).toBe(200);
    expect(res.body.page.contentType).toBe('markdown');
    expect(res.body.page.revision._id).toBe(orphanArtifact._id.toString());
    expect(res.body.page.revision.contentType).toBe('artifact');
    expect(res.body.page.revision.meta).toBeUndefined();
  });

  test('AC-SC-7: portal detail for an artifact portal Page returns the nested kind without invoking the renderer', async () => {
    const portalPath = `${PATH_PREFIX}portal-artifact/`;
    await createArtifactPage(portalPath, '<html>portal</html>');

    const renderer = crowi.getRenderer();
    const spy = jest.spyOn(renderer, 'runRender');
    let res;
    try {
      res = await request(app).get('/api/pages/list').query({ path: portalPath }).set(authHeaders(accessToken));
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(res.status).toBe(200);
    expect(res.body.portalPage.contentType).toBe('artifact');
    expect(res.body.portalPage.revision.contentType).toBe('artifact');
  });

  test('AC-SC-15: PUT still accepts an omitted revision_id, and a stale one still 409s', async () => {
    const path = `${PATH_PREFIX}revision-id-optional`;
    const createRes = await request(app).post('/api/pages').set(authHeaders(accessToken)).send({ path, body: '# v1' });
    expect(createRes.status).toBe(200);
    const pageId = createRes.body.page._id;
    const v1RevisionId = createRes.body.page.revision._id;

    const omitRes = await request(app).put('/api/pages').set(authHeaders(accessToken)).send({ page_id: pageId, body: '# v2' });
    expect(omitRes.status).toBe(200);

    const staleRes = await request(app).put('/api/pages').set(authHeaders(accessToken)).send({ page_id: pageId, body: '# v3', revision_id: v1RevisionId });
    expect(staleRes.status).toBe(409);
  });
});

describe('feature-html-artifact-write-path (RFC-0020 phase 2a-2 — Page write integration)', () => {
  const PATH_PREFIX = '/hono-page-artifact-write-path-test/';
  let Page;
  let Revision;
  let Bookmark;
  let accessToken: string;
  let otherAccessToken: string;
  let userId: string;
  let configSnapshot: ConfigRow[];

  beforeAll(async () => {
    Page = crowi.model('Page');
    Revision = crowi.model('Revision');
    Bookmark = crowi.model('Bookmark');
    configSnapshot = await snapshotCrowiConfig(crowi);

    const [owner, other] = await Promise.all([
      createTestUser({ name: 'Artifact Write Path Test', username: 'artifactWritePathTester', email: 'artifact-write-path-tester@example.com' }),
      createTestUser({ name: 'Artifact Write Path Other', username: 'artifactWritePathOther', email: 'artifact-write-path-other@example.com' }),
    ]);
    accessToken = owner.accessToken;
    userId = String(owner.user._id);
    otherAccessToken = other.accessToken;
  });

  afterAll(() => restoreCrowiConfig(crowi, configSnapshot));

  afterEach(async () => {
    await cleanupPathPrefix(PATH_PREFIX);
    // Every test starts from a known "delivery not configured" baseline
    // unless it opts in via `enableArtifactDelivery`.
    await restoreCrowiConfig(crowi, configSnapshot);
  });

  /** Mode A (separate-origin) — the "delivery is configured" baseline most tests need. */
  const enableArtifactDelivery = (overrides?: Readonly<{ allowWebFonts?: boolean; maxBytes?: number }>) => {
    jest.spyOn(crowi, 'getArtifactDeliveryEnv').mockReturnValue({ artifactOrigin: 'https://artifacts.test', crowiOrigin: 'http://localhost:13001' });
    return crowi.getConfigService().saveConfig('crowi', {
      'artifact:policy': {
        sameOriginEnabled: false,
        allowWebFonts: overrides?.allowWebFonts ?? false,
        maxBytes: overrides?.maxBytes ?? DEFAULT_ARTIFACT_MAX_BYTES,
      },
    });
  };

  /** Runs `run()` while capturing every `debug('crowi:hono:handlers:page', ...)` call as one joined string, alongside `run()`'s own resolved value. */
  const captureDebugLog = async <T>(run: () => Promise<T>): Promise<{ res: T; logged: string }> => {
    const previousNamespaces = Debug.disable();
    const originalLog = Debug.log;
    const logSpy = jest.fn();
    Debug.log = logSpy;
    Debug.enable('crowi:hono:handlers:page');
    let res: T;
    try {
      res = await run();
    } finally {
      Debug.log = originalLog;
      Debug.enable(previousNamespaces);
    }
    const logged = logSpy.mock.calls.map((callArgs: unknown[]) => callArgs.map((a) => (typeof a === 'string' ? a : inspect(a))).join(' ')).join('\n');
    return { res, logged };
  };

  describe('AC-AI-14 — delivery-not-configured gate (AI-D03)', () => {
    it('rejects create/update/revert with 422 ARTIFACT_DELIVERY_NOT_CONFIGURED when delivery is not configured, never touching ingest or creating a Revision', async () => {
      const ingestSpy = jest.spyOn(artifactIngest, 'ingestHtmlArtifact');

      const createPath = `${PATH_PREFIX}delivery-disabled-create`;
      const createRes = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: createPath, body: VALID_ARTIFACT_HTML });
      expect(createRes.status).toBe(422);
      expect(createRes.body.error).toMatchObject({ code: 'ARTIFACT_WRITE_REJECTED', reason: 'ARTIFACT_DELIVERY_NOT_CONFIGURED', ruleId: 'AI-D03' });
      expect(await Page.findOne({ path: createPath })).toBeNull();

      // Pointerless (no current kind yet), so the explicit header resolves
      // straight to 'artifact' without ever hitting the AI-D02 mismatch
      // check — isolating this assertion to the AI-D03 gate.
      const page = await Page.create({ path: `${PATH_PREFIX}delivery-disabled-update`, creator: userId, lastUpdateUser: userId });
      const beforeCount = await Revision.countDocuments({ path: page.path });
      const updateRes = await request(app)
        .put('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ page_id: page._id.toString(), body: VALID_ARTIFACT_HTML });
      expect(updateRes.status).toBe(422);
      expect(updateRes.body.error.code).toBe('ARTIFACT_WRITE_REJECTED');
      expect(await Revision.countDocuments({ path: page.path })).toBe(beforeCount);

      const revertPage = await Page.create({ path: `${PATH_PREFIX}delivery-disabled-revert`, creator: userId, lastUpdateUser: userId });
      const targetRevision = await Revision.create({
        path: revertPage.path,
        page: revertPage._id,
        body: VALID_ARTIFACT_HTML,
        author: userId,
        contentType: 'artifact',
      });
      const beforeRevertRevisionCount = await Revision.countDocuments({ path: revertPage.path });
      const revertRes = await request(app)
        .post('/api/pages/revert-to-revision')
        .set(authHeaders(accessToken))
        .send({ page_id: revertPage._id.toString(), revision_id: targetRevision._id.toString() });
      expect(revertRes.status).toBe(422);
      expect(revertRes.body.error.code).toBe('ARTIFACT_WRITE_REJECTED');
      // Revision count and Page pointer stay exactly as before the rejected
      // revert (AC-AI-14) — the target Revision above already exists on its
      // own, so `revertPage` never advances its (still-null) pointer.
      expect(await Revision.countDocuments({ path: revertPage.path })).toBe(beforeRevertRevisionCount);
      const reloadedRevertPage = await Page.findById(revertPage._id).lean();
      expect(reloadedRevertPage.revision).toBeFalsy();

      expect(ingestSpy).not.toHaveBeenCalled();
    });

    it('allows all 3 routes through once delivery is configured', async () => {
      await enableArtifactDelivery();

      const createRes = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}delivery-enabled-create`, body: VALID_ARTIFACT_HTML });
      expect(createRes.status).toBe(200);
      expect(createRes.body.page.contentType).toBe('artifact');
      const pageId = createRes.body.page._id;

      const updateRes = await request(app)
        .put('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ page_id: pageId, body: validArtifactHtml({ body: '<p>v2</p>' }) });
      expect(updateRes.status).toBe(200);
      expect(updateRes.body.page.revision.contentType).toBe('artifact');

      const revertRes = await request(app)
        .post('/api/pages/revert-to-revision')
        .set(authHeaders(accessToken))
        .send({ page_id: pageId, revision_id: createRes.body.page.revision._id });
      expect(revertRes.status).toBe(200);
    });

    it('a non-granted PUT still 404s and a stale revision_id still 409s before the delivery gate is ever reached', async () => {
      // Delivery stays at the default "not configured" baseline — proves
      // the existing leak-guards win over the delivery diagnostic.
      const page = (await createPageViaApi(accessToken, `${PATH_PREFIX}gate-order-private`, '# v1', 4)) as { _id: string; path: string };

      const notGrantedRes = await request(app)
        .put('/api/pages')
        .set(authHeaders(otherAccessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ page_id: page._id, body: VALID_ARTIFACT_HTML });
      expect(notGrantedRes.status).toBe(404);
      expect(notGrantedRes.body.error.code).toBe('PAGE_NOT_FOUND');

      const staleRes = await request(app)
        .put('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ page_id: page._id, body: VALID_ARTIFACT_HTML, revision_id: '000000000000000000000000' });
      expect(staleRes.status).toBe(409);
      expect(staleRes.body.error.code).toBe('PAGE_REVISION_ERROR');
    });

    it('a direct Config write (bypassing ConfigService) is not observed until the next load() — replicas that missed a publish keep the old value', async () => {
      // Mode B (same-origin): unlike Mode A, `sameOriginEnabled` actually
      // participates in `writeEnabled`, so toggling it in the DB flips the
      // gate once this process re-reads it.
      jest.spyOn(crowi, 'getArtifactDeliveryEnv').mockReturnValue({ artifactOrigin: null, crowiOrigin: 'http://localhost:13001' });
      await crowi.getConfigService().saveConfig('crowi', {
        'artifact:policy': { sameOriginEnabled: true, allowWebFonts: false, maxBytes: DEFAULT_ARTIFACT_MAX_BYTES },
      });

      // Pointerless, so the explicit header resolves straight to 'artifact'
      // without an AI-D02 mismatch getting in the way.
      const page = await Page.create({ path: `${PATH_PREFIX}config-precedence`, creator: userId, lastUpdateUser: userId });

      const Config = crowi.model('Config');
      await Config.updateOne(
        { ns: 'crowi', key: 'artifact:policy' },
        { $set: { value: JSON.stringify({ sameOriginEnabled: false, allowWebFonts: false, maxBytes: DEFAULT_ARTIFACT_MAX_BYTES }) } },
      );

      const stillEnabledRes = await request(app)
        .put('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ page_id: page._id.toString(), body: VALID_ARTIFACT_HTML });
      expect(stillEnabledRes.status).toBe(200);

      await crowi.getConfigService().load();

      const nowDisabledRes = await request(app)
        .put('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ page_id: stillEnabledRes.body.page._id, body: VALID_ARTIFACT_HTML });
      expect(nowDisabledRes.status).toBe(422);
    });
  });

  describe('AC-AI-15 — one policy snapshot per artifact request, shared by gate and ingest', () => {
    it.each([
      [false, ARTIFACT_MIN_MAX_BYTES],
      [false, ARTIFACT_HARD_MAX_BYTES],
      [true, ARTIFACT_MIN_MAX_BYTES],
      [true, ARTIFACT_HARD_MAX_BYTES],
    ])('allowWebFonts=%s maxBytes=%i: resolveArtifactPolicySnapshot is called once and ingestHtmlArtifact receives the SAME values', async (allowWebFonts, maxBytes) => {
      await enableArtifactDelivery({ allowWebFonts, maxBytes });
      const snapshotSpy = jest.spyOn(artifactPolicy, 'resolveArtifactPolicySnapshot');
      const ingestSpy = jest.spyOn(artifactIngest, 'ingestHtmlArtifact');
      const writeEnabledSpy = jest.spyOn(artifactPolicy, 'isArtifactWriteEnabled');

      const res = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}snapshot-once-${allowWebFonts}-${maxBytes}`, body: VALID_ARTIFACT_HTML });
      expect(res.status).toBe(200);

      expect(snapshotSpy).toHaveBeenCalledTimes(1);
      expect(ingestSpy).toHaveBeenCalledTimes(1);
      const [, ingestOptions] = ingestSpy.mock.calls[0];
      expect(ingestOptions.allowWebFonts).toBe(allowWebFonts);
      expect(ingestOptions.maxBytes).toBe(maxBytes);
      expect(snapshotSpy.mock.results[0].value.allowWebFonts).toBe(allowWebFonts);
      expect(snapshotSpy.mock.results[0].value.maxBytes).toBe(maxBytes);
      // Never the 1-arg overload (it would re-read config independently of
      // the gate's own snapshot).
      for (const call of writeEnabledSpy.mock.calls) {
        expect(call.length).toBe(2);
      }
    });

    it('never resolves a policy snapshot or calls ingest for a Markdown write', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}markdown-no-snapshot`, '# v1');
      const snapshotSpy = jest.spyOn(artifactPolicy, 'resolveArtifactPolicySnapshot');
      const ingestSpy = jest.spyOn(artifactIngest, 'ingestHtmlArtifact');

      const res = await request(app).put('/api/pages').set(authHeaders(accessToken)).send({ page_id: page._id, body: '# v2' });
      expect(res.status).toBe(200);
      expect(snapshotSpy).not.toHaveBeenCalled();
      expect(ingestSpy).not.toHaveBeenCalled();
    });
  });

  describe('AC-AI-9 — rejection body/log allowlist', () => {
    it('a create rejection never reflects the offending body/URL in the response OR the debug log — only reason/ruleId/message/target/ids', async () => {
      await enableArtifactDelivery();
      const rejectingBody = validArtifactHtml({ body: '<link rel="stylesheet" href="https://fonts.googleapis.com/css?family=Roboto">' });
      // A distinctive path — asserted absent from the log below: the
      // `createPage called with` call only runs once the pre-write block
      // has accepted the body, so an ingest rejection must never log it.
      const createPath = `${PATH_PREFIX}rejection-allowlist`;

      const { res, logged } = await captureDebugLog(() =>
        request(app)
          .post('/api/pages')
          .set(authHeaders(accessToken))
          .set('X-Crowi-Page-Content-Type', 'artifact')
          .send({ path: createPath, body: rejectingBody }),
      );

      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: 'ARTIFACT_WRITE_REJECTED', reason: 'FONT_REFERENCE_FORBIDDEN', ruleId: 'AI-R12' });
      const wireText = JSON.stringify(res.body);
      expect(wireText).not.toContain('googleapis');
      if (res.body.error.target !== undefined) {
        expect(res.body.error.target.length).toBeLessThanOrEqual(128);
      }

      expect(logged).toContain('Artifact write rejected');
      expect(logged).toContain('FONT_REFERENCE_FORBIDDEN');
      expect(logged).not.toContain('googleapis');
      expect(logged).not.toContain(rejectingBody);
      expect(logged).not.toContain(createPath);
    });

    it('a create rejected by the AI-D03 delivery-not-configured gate never logs the author-controlled path', async () => {
      // Delivery stays at the default "not configured" baseline — the
      // request never reaches ingest, only the AI-D03 gate inside
      // `runArtifactPreWrite`, which the `createPage called with` log runs
      // after (see the production comment at its call site).
      const createPath = `${PATH_PREFIX}rejection-allowlist-delivery-not-configured`;

      const { res, logged } = await captureDebugLog(() =>
        request(app)
          .post('/api/pages')
          .set(authHeaders(accessToken))
          .set('X-Crowi-Page-Content-Type', 'artifact')
          .send({ path: createPath, body: VALID_ARTIFACT_HTML }),
      );

      expect(res.status).toBe(422);
      expect(res.body.error).toMatchObject({ code: 'ARTIFACT_WRITE_REJECTED', reason: 'ARTIFACT_DELIVERY_NOT_CONFIGURED', ruleId: 'AI-D03' });
      // AI-D03 is a delivery-configuration gate, not an ingest rule — it
      // never has a `target` (only ingest rejections do).
      expect(res.body.error.target).toBeUndefined();
      expect(await Page.findOne({ path: createPath })).toBeNull();

      expect(logged).toContain('Artifact write rejected');
      expect(logged).toContain('ARTIFACT_DELIVERY_NOT_CONFIGURED');
      expect(logged).not.toContain(createPath);
    });

    it('an AI-R13 rejection returns the fixed `script[type]` identifier as target — never the author-supplied type attribute value', async () => {
      await enableArtifactDelivery();
      const secretType = 'application/x-should-not-leak-secret-token-abc123';
      const body = `<script type="${secretType}">1;</script>`;

      const { res, logged } = await captureDebugLog(() =>
        request(app)
          .post('/api/pages')
          .set(authHeaders(accessToken))
          .set('X-Crowi-Page-Content-Type', 'artifact')
          .send({ path: `${PATH_PREFIX}rejection-target-no-attribute-value`, body: validArtifactHtml({ body }) }),
      );

      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: 'ARTIFACT_WRITE_REJECTED', reason: 'SCRIPT_TYPE_FORBIDDEN', ruleId: 'AI-R13' });
      // The target is the FIXED attribute identifier, not a truncated copy
      // of the value the author wrote.
      expect(res.body.error.target).toBe('script[type]');
      const wireText = JSON.stringify(res.body);
      expect(wireText).not.toContain(secretType);
      expect(logged).not.toContain(secretType);
    });

    it('a target longer than 128 code points (an author-controlled custom element tag name) is truncated to the bound, and never reflects the attribute value', async () => {
      await enableArtifactDelivery();
      const longTagName = 'x'.repeat(200);
      const secretUrl = 'https://evil.example/should-not-leak-secret-token-abc123';
      const body = `<${longTagName} src="${secretUrl}"></${longTagName}>`;

      const { res, logged } = await captureDebugLog(() =>
        request(app)
          .post('/api/pages')
          .set(authHeaders(accessToken))
          .set('X-Crowi-Page-Content-Type', 'artifact')
          .send({ path: `${PATH_PREFIX}rejection-target-code-point-bound`, body: validArtifactHtml({ body }) }),
      );

      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: 'ARTIFACT_WRITE_REJECTED', reason: 'EXTERNAL_REFERENCE', ruleId: 'AI-R11' });
      expect(typeof res.body.error.target).toBe('string');
      // Bound is measured in Unicode code points, not UTF-16 code units.
      expect(Array.from(res.body.error.target as string).length).toBeLessThanOrEqual(128);
      const wireText = JSON.stringify(res.body);
      expect(wireText).not.toContain(secretUrl);
      expect(logged).not.toContain(secretUrl);
    });

    it('a target built from non-BMP (astral) characters is truncated on a code-point boundary, never splitting a surrogate pair', async () => {
      await enableArtifactDelivery();
      // A start tag's first character must be an ASCII letter (HTML tokenizer
      // "tag open state"), but every character after that is unconstrained —
      // this tag name is 1 ASCII letter + 130 non-BMP code points, each of
      // which is 2 UTF-16 code units. A length check counting UTF-16 units
      // instead of code points would cut this string mid-pair.
      const astralTagName = `x${'\u{1f600}'.repeat(130)}`;
      const secretUrl = 'https://evil.example/should-not-leak-secret-token-def456';
      const body = `<${astralTagName} src="${secretUrl}"></${astralTagName}>`;

      const { res, logged } = await captureDebugLog(() =>
        request(app)
          .post('/api/pages')
          .set(authHeaders(accessToken))
          .set('X-Crowi-Page-Content-Type', 'artifact')
          .send({ path: `${PATH_PREFIX}rejection-target-non-bmp-code-point-bound`, body: validArtifactHtml({ body }) }),
      );

      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: 'ARTIFACT_WRITE_REJECTED', reason: 'EXTERNAL_REFERENCE', ruleId: 'AI-R11' });
      const target = res.body.error.target as string;
      expect(typeof target).toBe('string');
      expect(Array.from(target).length).toBeLessThanOrEqual(128);
      // A trailing lone surrogate is exactly what a UTF-16-code-unit `.slice`
      // would leave behind here; its absence is what proves the bound is
      // enforced by code point, not code unit.
      expect(target).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
      const wireText = JSON.stringify(res.body);
      expect(wireText).not.toContain(secretUrl);
      expect(logged).not.toContain(secretUrl);
    });

    it('an update rejection never reflects the offending body/URL in the response OR the debug log', async () => {
      await enableArtifactDelivery();
      const createRes = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}rejection-allowlist-update`, body: VALID_ARTIFACT_HTML });
      const pageId = createRes.body.page._id;
      const rejectingBody = validArtifactHtml({ body: '<link rel="stylesheet" href="https://fonts.googleapis.com/css?family=Roboto">' });

      const { res, logged } = await captureDebugLog(() =>
        request(app)
          .put('/api/pages')
          .set(authHeaders(accessToken))
          .set('X-Crowi-Page-Content-Type', 'artifact')
          .send({ page_id: pageId, body: rejectingBody }),
      );

      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: 'ARTIFACT_WRITE_REJECTED', reason: 'FONT_REFERENCE_FORBIDDEN', ruleId: 'AI-R12' });
      const wireText = JSON.stringify(res.body);
      expect(wireText).not.toContain('googleapis');
      expect(logged).toContain('Artifact write rejected');
      expect(logged).toContain('FONT_REFERENCE_FORBIDDEN');
      expect(logged).not.toContain('googleapis');
      expect(logged).not.toContain(rejectingBody);
    });

    it('a revert rejection never reflects the offending body/URL in the response OR the debug log', async () => {
      await enableArtifactDelivery({ allowWebFonts: false });
      const createRes = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}rejection-allowlist-revert`, body: VALID_ARTIFACT_HTML });
      const pageId = createRes.body.page._id;
      const path = createRes.body.page.path;
      const fontHtml = validArtifactHtml({ body: '<link rel="stylesheet" href="https://fonts.googleapis.com/css?family=Roboto">' });
      const badRevision = await Revision.create({ path, page: new Types.ObjectId(pageId), body: fontHtml, author: userId, contentType: 'artifact' });

      const { res, logged } = await captureDebugLog(() =>
        request(app).post('/api/pages/revert-to-revision').set(authHeaders(accessToken)).send({ page_id: pageId, revision_id: badRevision._id.toString() }),
      );

      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: 'ARTIFACT_WRITE_REJECTED', reason: 'FONT_REFERENCE_FORBIDDEN', ruleId: 'AI-R12' });
      const wireText = JSON.stringify(res.body);
      expect(wireText).not.toContain('googleapis');
      expect(logged).toContain('Artifact write rejected');
      expect(logged).toContain('FONT_REFERENCE_FORBIDDEN');
      expect(logged).not.toContain('googleapis');
      expect(logged).not.toContain(fontHtml);
    });

    it('an unexpected ingest throw logs only the allowlisted ids — never the thrown error message', async () => {
      await enableArtifactDelivery();
      jest.spyOn(artifactIngest, 'ingestHtmlArtifact').mockRejectedValueOnce(new Error('some internal parser detail that must never leak into the log'));

      const { res, logged } = await captureDebugLog(() =>
        request(app)
          .post('/api/pages')
          .set(authHeaders(accessToken))
          .set('X-Crowi-Page-Content-Type', 'artifact')
          .send({ path: `${PATH_PREFIX}unexpected-throw-log-isolation`, body: VALID_ARTIFACT_HTML }),
      );

      expect(res.status).toBe(500);
      expect(logged).toContain('Unexpected error in the artifact pre-write boundary');
      expect(logged).not.toContain('parser detail');
    });
  });

  describe('AC-AI-10 — header validation (AI-D01) and kind resolution (AI-D02)', () => {
    it('a malformed content-type header on create is rejected by AI-D01 (not the generic VALIDATION_ERROR), creates no Page, and the ENTIRE captured log is allowlist-only — never the author-controlled path', async () => {
      // The path is fully author-controlled and AI-D01 must be validated
      // before ANY other create-path work, including the handler's own
      // call-log — a path crafted to look like it carries sensitive text
      // must never reach the debug log for a request that gets rejected
      // outright (AC-AI-9's allowlist covers the whole rejected request,
      // not just the `logArtifactWriteRejection` call).
      const createPath = `${PATH_PREFIX}bad-header-create-should-not-leak-secret-token-xyz789`;
      const { res, logged } = await captureDebugLog(() =>
        request(app)
          .post('/api/pages')
          .set(authHeaders(accessToken))
          .set('X-Crowi-Page-Content-Type', 'Markdown') // wrong case — exact-lowercase only
          .send({ path: createPath, body: '# hello' }),
      );
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: 'ARTIFACT_WRITE_REJECTED', reason: 'CONTENT_TYPE_INVALID', ruleId: 'AI-D01' });
      expect(await Page.findOne({ path: createPath })).toBeNull();
      expect(logged).toContain('Artifact write rejected');
      expect(logged).toContain('CONTENT_TYPE_INVALID');
      expect(logged).not.toContain('secret-token-xyz789');
      expect(logged).not.toContain(createPath);
    });

    it('a malformed content-type header on a granted PUT is rejected by AI-D01 and is logged via the allowlist', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}bad-header-granted-put`, '# v1');
      const { res, logged } = await captureDebugLog(() =>
        request(app).put('/api/pages').set(authHeaders(accessToken)).set('X-Crowi-Page-Content-Type', 'bogus').send({ page_id: page._id, body: '# nope' }),
      );
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: 'ARTIFACT_WRITE_REJECTED', reason: 'CONTENT_TYPE_INVALID', ruleId: 'AI-D01' });
      expect(logged).toContain('Artifact write rejected');
      expect(logged).toContain('CONTENT_TYPE_INVALID');
    });

    it('a non-granted PUT with a malformed header still gets the existing 404 leak-guard (never AI-D01)', async () => {
      const page = (await createPageViaApi(accessToken, `${PATH_PREFIX}bad-header-not-granted`, '# v1', 4)) as { _id: string; path: string };
      const res = await request(app)
        .put('/api/pages')
        .set(authHeaders(otherAccessToken))
        .set('X-Crowi-Page-Content-Type', 'bogus')
        .send({ page_id: page._id, body: '# nope' });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('a malformed PUT body still returns the generic VALIDATION_ERROR regardless of grant', async () => {
      const page = (await createPageViaApi(accessToken, `${PATH_PREFIX}bad-body-not-granted`, '# v1', 4)) as { _id: string; path: string };
      const res = await request(app).put('/api/pages').set(authHeaders(otherAccessToken)).send({ page_id: page._id });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it("artifact create/update store exactly ingestHtmlArtifact's own output bytes", async () => {
      await enableArtifactDelivery();
      const createRes = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}exact-bytes`, body: VALID_ARTIFACT_HTML });
      expect(createRes.status).toBe(200);

      const snapshot = artifactPolicy.resolveArtifactPolicySnapshot(crowi);
      const expectedCreate = await artifactIngest.ingestHtmlArtifact(VALID_ARTIFACT_HTML, {
        source: 'author',
        allowWebFonts: snapshot.allowWebFonts,
        maxBytes: snapshot.maxBytes,
      });
      if (!expectedCreate.ok) throw new Error('unexpected rejection');
      expect(createRes.body.page.revision.body).toBe(Buffer.from(expectedCreate.bytes).toString('utf8'));

      const updatedSource = validArtifactHtml({ body: '<p>updated</p>' });
      const updateRes = await request(app)
        .put('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ page_id: createRes.body.page._id, body: updatedSource });
      expect(updateRes.status).toBe(200);
      const expectedUpdate = await artifactIngest.ingestHtmlArtifact(updatedSource, {
        source: 'author',
        allowWebFonts: snapshot.allowWebFonts,
        maxBytes: snapshot.maxBytes,
      });
      if (!expectedUpdate.ok) throw new Error('unexpected rejection');
      expect(updateRes.body.page.revision.body).toBe(Buffer.from(expectedUpdate.bytes).toString('utf8'));
    });

    it('a PUT with the header omitted keeps the current (artifact) Revision kind', async () => {
      await enableArtifactDelivery();
      const createRes = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}omitted-keeps-kind`, body: VALID_ARTIFACT_HTML });
      expect(createRes.status).toBe(200);

      const updateRes = await request(app)
        .put('/api/pages')
        .set(authHeaders(accessToken))
        .send({ page_id: createRes.body.page._id, body: validArtifactHtml({ body: '<p>still artifact</p>' }) });
      expect(updateRes.status).toBe(200);
      expect(updateRes.body.page.revision.contentType).toBe('artifact');
    });

    it('an explicit kind mismatch on PUT is rejected by AI-D02 before Page.updatePage, leaving the Revision count/pointer unchanged', async () => {
      const created = await createPageViaApi(accessToken, `${PATH_PREFIX}explicit-mismatch`, '# v1');
      const beforeCount = await Revision.countDocuments({ path: created.path });
      const before = await Page.findById(created._id).lean();

      const res = await request(app)
        .put('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ page_id: created._id, body: VALID_ARTIFACT_HTML });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: 'ARTIFACT_WRITE_REJECTED', reason: 'CONTENT_TYPE_CONFLICT', ruleId: 'AI-D02' });

      expect(await Revision.countDocuments({ path: created.path })).toBe(beforeCount);
      const after = await Page.findById(created._id).lean();
      expect(after.revision.toString()).toBe(before.revision.toString());
    });

    it('an explicit artifact->markdown kind mismatch on PUT is rejected by AI-D02 before Page.updatePage, leaving the Revision count/pointer unchanged', async () => {
      await enableArtifactDelivery();
      const createRes = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}explicit-mismatch-reverse`, body: VALID_ARTIFACT_HTML });
      const pageId = createRes.body.page._id;
      const path = createRes.body.page.path;
      const beforeCount = await Revision.countDocuments({ path });
      const before = await Page.findById(pageId).lean();

      const res = await request(app)
        .put('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'markdown')
        .send({ page_id: pageId, body: '# now markdown' });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: 'ARTIFACT_WRITE_REJECTED', reason: 'CONTENT_TYPE_CONFLICT', ruleId: 'AI-D02' });

      expect(await Revision.countDocuments({ path })).toBe(beforeCount);
      const after = await Page.findById(pageId).lean();
      expect(after.revision.toString()).toBe(before.revision.toString());
    });

    it('OPTIONS preflight allows the X-Crowi-Page-Content-Type header for cross-origin artifact writes', async () => {
      const res = await request(app)
        .options('/api/pages')
        .set('Origin', 'http://localhost:13001')
        .set('Access-Control-Request-Method', 'PUT')
        .set('Access-Control-Request-Headers', 'Authorization,Content-Type,X-Crowi-Page-Content-Type');
      expect([200, 204]).toContain(res.status);
      const allowHeaders = (res.headers['access-control-allow-headers'] ?? '').toLowerCase();
      expect(allowHeaders).toContain('x-crowi-page-content-type');
    });
  });

  describe('AC-AI-11 — revert re-validates through the current ingest rules', () => {
    it('reverting to an older artifact Revision recomputes the digest markers and leaves the reverted-FROM Revision untouched', async () => {
      await enableArtifactDelivery();
      const v1 = validArtifactHtml({ script: "console.log('v1');" });
      const createRes = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}revert-recompute`, body: v1 });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;
      const v1RevisionId = createRes.body.page.revision._id;
      const v1StoredBody = createRes.body.page.revision.body;

      const v2 = validArtifactHtml({ script: "console.log('v2');" });
      const updateRes = await request(app)
        .put('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ page_id: pageId, body: v2 });
      expect(updateRes.status).toBe(200);

      const revertRes = await request(app)
        .post('/api/pages/revert-to-revision')
        .set(authHeaders(accessToken))
        .send({ page_id: pageId, revision_id: v1RevisionId });
      expect(revertRes.status).toBe(200);
      expect(revertRes.body.page.revision._id).not.toBe(v1RevisionId);
      expect(revertRes.body.page.revision.body).toBe(v1StoredBody);

      const untouchedOld = await Revision.findById(v1RevisionId);
      expect(untouchedOld.body).toBe(v1StoredBody);
    });

    it('a stored artifact Revision with a malformed reserved marker is rejected by AI-R21 before Page.updatePage', async () => {
      await enableArtifactDelivery();
      const createRes = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}revert-malformed-marker`, body: VALID_ARTIFACT_HTML });
      const pageId = createRes.body.page._id;
      const path = createRes.body.page.path;

      const malformedMarkerHtml = `<!doctype html><html><head><meta charset="utf-8"><meta content="" name="${ARTIFACT_SCRIPT_DIGEST_META_NAME}" onclick="x"></head><body>x</body></html>`;
      const badRevision = await Revision.create({ path, page: new Types.ObjectId(pageId), body: malformedMarkerHtml, author: userId, contentType: 'artifact' });

      const before = await Revision.countDocuments({ path });
      const res = await request(app)
        .post('/api/pages/revert-to-revision')
        .set(authHeaders(accessToken))
        .send({ page_id: pageId, revision_id: badRevision._id.toString() });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: 'ARTIFACT_WRITE_REJECTED', reason: 'NORMALIZER_MARKER_INVALID', ruleId: 'AI-R21' });
      expect(await Revision.countDocuments({ path })).toBe(before);

      const reloaded = await Page.findById(pageId).lean();
      expect(reloaded.revision.toString()).toBe(createRes.body.page.revision._id);
    });

    it('a stored artifact Revision with a forbidden extra meta element is rejected by AI-R09 before Page.updatePage', async () => {
      await enableArtifactDelivery();
      const createRes = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}revert-extra-meta`, body: VALID_ARTIFACT_HTML });
      const pageId = createRes.body.page._id;
      const path = createRes.body.page.path;

      // A forbidden non-marker, non-charset, non-viewport `<meta>` spliced
      // into an otherwise-valid fixture (AI-R09's default `return { target:
      // 'meta' }` branch) — everything else stays fixture-shaped so only the
      // added meta can be the cause of the rejection.
      const extraMetaHtml = VALID_ARTIFACT_HTML.replace('<meta charset="utf-8">', '<meta charset="utf-8">\n<meta name="description" content="not allowed">');
      const badRevision = await Revision.create({ path, page: new Types.ObjectId(pageId), body: extraMetaHtml, author: userId, contentType: 'artifact' });

      const updatePageSpy = jest.spyOn(Page, 'updatePage');
      const before = await Revision.countDocuments({ path });
      const beforePointer = (await Page.findById(pageId).lean()).revision.toString();
      const res = await request(app)
        .post('/api/pages/revert-to-revision')
        .set(authHeaders(accessToken))
        .send({ page_id: pageId, revision_id: badRevision._id.toString() });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: 'ARTIFACT_WRITE_REJECTED', reason: 'META_FORBIDDEN', ruleId: 'AI-R09' });
      expect(updatePageSpy).not.toHaveBeenCalled();
      expect(await Revision.countDocuments({ path })).toBe(before);
      expect((await Page.findById(pageId).lean()).revision.toString()).toBe(beforePointer);
    });

    it('a stored artifact Revision referencing a disabled web font is rejected by AI-R12, without calling Page.updatePage or advancing the Revision count/pointer', async () => {
      await enableArtifactDelivery({ allowWebFonts: false });
      const createRes = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}revert-disabled-font`, body: VALID_ARTIFACT_HTML });
      const pageId = createRes.body.page._id;
      const path = createRes.body.page.path;

      const fontHtml = validArtifactHtml({ body: '<link rel="stylesheet" href="https://fonts.googleapis.com/css?family=Roboto">' });
      const badRevision = await Revision.create({ path, page: new Types.ObjectId(pageId), body: fontHtml, author: userId, contentType: 'artifact' });

      const updatePageSpy = jest.spyOn(Page, 'updatePage');
      const before = await Revision.countDocuments({ path });
      const beforePointer = (await Page.findById(pageId).lean()).revision.toString();
      const res = await request(app)
        .post('/api/pages/revert-to-revision')
        .set(authHeaders(accessToken))
        .send({ page_id: pageId, revision_id: badRevision._id.toString() });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: 'ARTIFACT_WRITE_REJECTED', reason: 'FONT_REFERENCE_FORBIDDEN', ruleId: 'AI-R12' });
      expect(updatePageSpy).not.toHaveBeenCalled();
      expect(await Revision.countDocuments({ path })).toBe(before);
      expect((await Page.findById(pageId).lean()).revision.toString()).toBe(beforePointer);
    });

    it('a stored artifact Revision exceeding the configured maxBytes is rejected with 413, and the Revision count is unchanged', async () => {
      await enableArtifactDelivery({ maxBytes: ARTIFACT_MIN_MAX_BYTES });
      const createRes = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}revert-oversized`, body: VALID_ARTIFACT_HTML });
      const pageId = createRes.body.page._id;
      const path = createRes.body.page.path;

      const oversizedHtml = validArtifactHtml({ body: `<p>${'x'.repeat(ARTIFACT_MIN_MAX_BYTES * 2)}</p>` });
      const badRevision = await Revision.create({ path, page: new Types.ObjectId(pageId), body: oversizedHtml, author: userId, contentType: 'artifact' });

      const before = await Revision.countDocuments({ path });
      const res = await request(app)
        .post('/api/pages/revert-to-revision')
        .set(authHeaders(accessToken))
        .send({ page_id: pageId, revision_id: badRevision._id.toString() });
      expect(res.status).toBe(413);
      expect(res.body.error.code).toBe('ARTIFACT_WRITE_REJECTED');
      expect(await Revision.countDocuments({ path })).toBe(before);
    });
  });

  describe('AC-AI-12 — pre-write rejection creates zero Revisions; a post-write failure keeps the already-durable write', () => {
    it('an ingest rejection never calls Page.updatePage and creates no Revision', async () => {
      await enableArtifactDelivery();
      const seedRes = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}pre-write-rejection`, body: VALID_ARTIFACT_HTML });
      expect(seedRes.status).toBe(200);
      const pageId = seedRes.body.page._id;
      const path = seedRes.body.page.path;

      const updatePageSpy = jest.spyOn(Page, 'updatePage');
      const before = await Revision.countDocuments({ path });

      const rejectingBody = validArtifactHtml({ body: '<link rel="stylesheet" href="https://fonts.googleapis.com/css?family=Roboto">' });
      const res = await request(app)
        .put('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ page_id: pageId, body: rejectingBody });
      expect(res.status).toBe(400);
      expect(updatePageSpy).not.toHaveBeenCalled();
      expect(await Revision.countDocuments({ path })).toBe(before);
    });

    it('a post-write failure (an update listener) surfaces as an HTTP error but the already-durable Revision/pointer stays advanced', async () => {
      await enableArtifactDelivery();
      const createRes = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}post-write-failure`, body: VALID_ARTIFACT_HTML });
      const pageId = createRes.body.page._id;
      const beforePointer = createRes.body.page.revision._id;

      const failAfterWrite = () => {
        throw new Error('boom');
      };
      crowi.event('Page').on('update', failAfterWrite);
      let res;
      try {
        res = await request(app)
          .put('/api/pages')
          .set(authHeaders(accessToken))
          .set('X-Crowi-Page-Content-Type', 'artifact')
          .send({ page_id: pageId, body: validArtifactHtml({ body: '<p>v2</p>' }) });
      } finally {
        crowi.event('Page').off('update', failAfterWrite);
      }
      // Falls into the generic catch-all (PAGE_UPDATE_FAILED) — the write
      // itself already succeeded, this is an unrelated post-write failure.
      expect(res.status).toBe(400);

      const reloaded = await Page.findById(pageId).lean();
      expect(reloaded.revision.toString()).not.toBe(beforePointer);
      expect(await Revision.countDocuments({ path: createRes.body.page.path })).toBe(2);
    });
  });

  describe('artifact-edit-guard — save boundary contract (AC-03 / AC-04 / AC-10 / AC-11)', () => {
    const createArtifact = async (suffix: string) => {
      const res = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}${suffix}`, body: VALID_ARTIFACT_HTML });
      expect(res.status).toBe(200);
      return { pageId: res.body.page._id as string, path: res.body.page.path as string };
    };

    it('AC-04 / AC-10: create, update and revert hand the model the handler pre-write success value (normalized body) after exactly one snapshot and one ingest', async () => {
      await enableArtifactDelivery();
      const createSpy = jest.spyOn(Page, 'createPage');
      const updateSpy = jest.spyOn(Page, 'updatePage');
      const snapshotSpy = jest.spyOn(artifactPolicy, 'resolveArtifactPolicySnapshot');
      const ingestSpy = jest.spyOn(artifactIngest, 'ingestHtmlArtifact');

      const { pageId, path } = await createArtifact('boundary-proof');
      expect(snapshotSpy).toHaveBeenCalledTimes(1);
      expect(ingestSpy).toHaveBeenCalledTimes(1);
      expect(ingestSpy.mock.calls[0][1]).toMatchObject({ source: 'author' });
      const createdBody = createSpy.mock.calls[0][1] as string;
      expect(createSpy.mock.calls[0][3]).toMatchObject({ contentType: 'artifact', artifactPreWrite: { ok: true, body: createdBody } });
      expect(typeof createdBody).toBe('string');

      snapshotSpy.mockClear();
      ingestSpy.mockClear();
      const nextSource = validArtifactHtml({ body: '<p>v2</p>' });
      const updated = await request(app).put('/api/pages').set(authHeaders(accessToken)).send({ page_id: pageId, body: nextSource });
      expect(updated.status).toBe(200);
      expect(snapshotSpy).toHaveBeenCalledTimes(1);
      expect(ingestSpy).toHaveBeenCalledTimes(1);
      const updateBody = updateSpy.mock.calls[0][1] as string;
      expect(updateSpy.mock.calls[0][0]).toMatchObject({ contentType: 'artifact' });
      expect(updateSpy.mock.calls[0][3]).toMatchObject({ artifactPreWrite: { ok: true, body: updateBody } });

      const firstRevision = await Revision.findOne({ path }).sort({ createdAt: 1 }).lean();
      snapshotSpy.mockClear();
      ingestSpy.mockClear();
      updateSpy.mockClear();
      const reverted = await request(app)
        .post('/api/pages/revert-to-revision')
        .set(authHeaders(accessToken))
        .send({ page_id: pageId, revision_id: String(firstRevision?._id) });
      expect(reverted.status).toBe(200);
      expect(snapshotSpy).toHaveBeenCalledTimes(1);
      expect(ingestSpy).toHaveBeenCalledTimes(1);
      expect(ingestSpy.mock.calls[0][1]).toMatchObject({ source: 'stored-revision' });
      const revertBody = updateSpy.mock.calls[0][1] as string;
      expect(updateSpy.mock.calls[0][0]).toMatchObject({ contentType: 'artifact' });
      expect(updateSpy.mock.calls[0][3]).toMatchObject({ artifactPreWrite: { ok: true, body: revertBody } });
    });

    it('AC-03: a header-omitted PUT keeps the artifact kind and validates; a Markdown declaration is refused (AI-D02) leaving the Page and its Revisions untouched', async () => {
      await enableArtifactDelivery();
      const { pageId, path } = await createArtifact('markdown-declared');
      const before = await Page.collection.findOne({ _id: new Types.ObjectId(pageId) });
      const revisionsBefore = await Revision.countDocuments({ path });
      const renderSpy = jest.spyOn(crowi.getRenderer(), 'runRender');

      const res = await request(app)
        .put('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'markdown')
        .send({ page_id: pageId, body: '# markdown over an artifact' });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: 'ARTIFACT_WRITE_REJECTED', ruleId: 'AI-D02' });
      expect(renderSpy).not.toHaveBeenCalled();
      expect(await Page.collection.findOne({ _id: new Types.ObjectId(pageId) })).toEqual(before);
      expect(await Revision.countDocuments({ path })).toBe(revisionsBefore);

      const invalid = await request(app).put('/api/pages').set(authHeaders(accessToken)).send({ page_id: pageId, body: '# also not html' });
      expect(invalid.status).toBeGreaterThanOrEqual(400);
      expect(await Page.collection.findOne({ _id: new Types.ObjectId(pageId) })).toEqual(before);
    });

    it('AC-11: a rejected artifact create (invalid HTML, oversize, delivery not configured) leaves no Page / Revision / history row and the same path can be created afterwards', async () => {
      const PageHistoryEvent = crowi.model('PageHistoryEvent');
      const PageHistoryOperation = crowi.model('PageHistoryOperation');
      const cases: Array<{ suffix: string; body: string; configure: () => Promise<unknown> | void; status: number }> = [
        {
          suffix: 'reject-invalid',
          body: '<p>not a full document</p><script src="https://evil.example/x.js"></script>',
          configure: () => enableArtifactDelivery(),
          status: 400,
        },
        {
          suffix: 'reject-oversize',
          body: validArtifactHtml({ body: `<p>${'x'.repeat(ARTIFACT_MIN_MAX_BYTES + 1024)}</p>` }),
          configure: () => enableArtifactDelivery({ maxBytes: ARTIFACT_MIN_MAX_BYTES }),
          status: 413,
        },
        { suffix: 'reject-delivery', body: VALID_ARTIFACT_HTML, configure: () => undefined, status: 422 },
      ];
      for (const { suffix, body, configure, status } of cases) {
        jest.restoreAllMocks();
        await restoreCrowiConfig(crowi, configSnapshot);
        await configure();
        const path = `${PATH_PREFIX}${suffix}`;
        const pagesBefore = await Page.collection.countDocuments({});
        const res = await request(app).post('/api/pages').set(authHeaders(accessToken)).set('X-Crowi-Page-Content-Type', 'artifact').send({ path, body });
        expect(res.status).toBe(status);
        expect(await Page.collection.countDocuments({ path })).toBe(0);
        expect(await Page.collection.countDocuments({})).toBe(pagesBefore);
        expect(await Revision.countDocuments({ path })).toBe(0);
        expect(await PageHistoryEvent.countDocuments({ 'payload.path': path })).toBe(0);
        expect(await PageHistoryOperation.countDocuments({ $or: [{ fromPath: path }, { toPath: path }] })).toBe(0);

        // Fixing the input / configuration lets the same path be created.
        await enableArtifactDelivery({ maxBytes: DEFAULT_ARTIFACT_MAX_BYTES });
        const retry = await request(app)
          .post('/api/pages')
          .set(authHeaders(accessToken))
          .set('X-Crowi-Page-Content-Type', 'artifact')
          .send({ path, body: VALID_ARTIFACT_HTML });
        expect(retry.status).toBe(200);
      }
    });

    it('AC-04: the create handler logs the author-controlled path only after the page is durably saved', async () => {
      const secretPath = `${PATH_PREFIX}logged-path-secret-marker`;
      const { logged: rejectedLog } = await captureDebugLog(() =>
        request(app)
          .post('/api/pages')
          .set(authHeaders(accessToken))
          .set('X-Crowi-Page-Content-Type', 'artifact')
          .send({ path: secretPath, body: VALID_ARTIFACT_HTML }),
      );
      expect(rejectedLog).not.toContain('logged-path-secret-marker');

      await enableArtifactDelivery();
      const { res, logged } = await captureDebugLog(() =>
        request(app)
          .post('/api/pages')
          .set(authHeaders(accessToken))
          .set('X-Crowi-Page-Content-Type', 'artifact')
          .send({ path: secretPath, body: VALID_ARTIFACT_HTML }),
      );
      expect(res.status).toBe(200);
      expect(logged).toContain('createPage called with');
    });

    it('AC-09: a legacy Revision without contentType is markdown and a header-omitted PUT succeeds', async () => {
      const page = await Page.create({ path: `${PATH_PREFIX}legacy-markdown`, creator: userId, lastUpdateUser: userId });
      const revision = await Revision.create({ path: page.path, page: page._id, body: '# legacy', author: userId });
      await Revision.collection.updateOne({ _id: revision._id }, { $unset: { contentType: '' } });
      await Page.collection.updateOne({ _id: page._id }, { $set: { revision: revision._id }, $unset: { contentType: '' } });

      const res = await request(app)
        .put('/api/pages')
        .set(authHeaders(accessToken))
        .send({ page_id: String(page._id), body: '# legacy v2' });
      expect(res.status).toBe(200);
      expect(res.body.page.revision.contentType).toBe('markdown');
    });
  });

  describe('AC-AI-13 — authorization boundary and internal-error classification', () => {
    it('a non-granted revert of an owner-only artifact Page never reveals artifact-specific diagnostics, only the existing 404', async () => {
      await enableArtifactDelivery();
      const createRes = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}revert-not-granted`, body: VALID_ARTIFACT_HTML, grant: 4 });
      expect(createRes.status).toBe(200);
      const pageId = createRes.body.page._id;
      const revisionId = createRes.body.page.revision._id;

      const res = await request(app)
        .post('/api/pages/revert-to-revision')
        .set(authHeaders(otherAccessToken))
        .send({ page_id: pageId, revision_id: revisionId });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('an unexpected ingestHtmlArtifact throw on create is classified as a fixed 500 without reflecting the underlying error', async () => {
      await enableArtifactDelivery();
      jest.spyOn(artifactIngest, 'ingestHtmlArtifact').mockRejectedValueOnce(new Error('some internal parser detail that must never leak'));

      const res = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}unexpected-throw`, body: VALID_ARTIFACT_HTML });
      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
      expect(JSON.stringify(res.body)).not.toContain('parser detail');
    });

    it('an unexpected ingestHtmlArtifact throw on update is classified as a fixed 500 without reflecting the underlying error', async () => {
      await enableArtifactDelivery();
      const createRes = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}unexpected-throw-update`, body: VALID_ARTIFACT_HTML });
      const pageId = createRes.body.page._id;
      jest.spyOn(artifactIngest, 'ingestHtmlArtifact').mockRejectedValueOnce(new Error('some internal parser detail that must never leak'));

      const res = await request(app)
        .put('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ page_id: pageId, body: validArtifactHtml({ body: '<p>v2</p>' }) });
      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
      expect(JSON.stringify(res.body)).not.toContain('parser detail');
    });

    it('an unexpected ingestHtmlArtifact throw on revert is classified as a fixed 500 without reflecting the underlying error', async () => {
      await enableArtifactDelivery();
      const createRes = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}unexpected-throw-revert`, body: VALID_ARTIFACT_HTML });
      const pageId = createRes.body.page._id;
      const path = createRes.body.page.path;
      const targetRevision = await Revision.create({
        path,
        page: new Types.ObjectId(pageId),
        body: VALID_ARTIFACT_HTML,
        author: userId,
        contentType: 'artifact',
      });
      jest.spyOn(artifactIngest, 'ingestHtmlArtifact').mockRejectedValueOnce(new Error('some internal parser detail that must never leak'));

      const res = await request(app)
        .post('/api/pages/revert-to-revision')
        .set(authHeaders(accessToken))
        .send({ page_id: pageId, revision_id: targetRevision._id.toString() });
      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
      expect(JSON.stringify(res.body)).not.toContain('parser detail');
    });

    it('AC-09: a dangling current-revision pointer on update is classified as a fixed 500, never treated as a pointerless Page, and nothing changes', async () => {
      await enableArtifactDelivery();
      const createRes = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}dangling-revision`, body: VALID_ARTIFACT_HTML });
      const pageId = createRes.body.page._id;
      const before = await Page.collection.findOne({ _id: new Types.ObjectId(pageId) });
      await Revision.collection.deleteOne({ _id: before?.revision });
      const revisionCountBefore = await Revision.countDocuments({ page: new Types.ObjectId(pageId) });

      for (const headers of [{}, { 'X-Crowi-Page-Content-Type': 'artifact' }, { 'X-Crowi-Page-Content-Type': 'markdown' }]) {
        const res = await request(app).put('/api/pages').set(authHeaders(accessToken)).set(headers).send({ page_id: pageId, body: VALID_ARTIFACT_HTML });
        expect(res.status).toBe(500);
        expect(res.body.error.code).toBe('INTERNAL_ERROR');
        expect(JSON.stringify(res.body)).not.toContain(VALID_ARTIFACT_HTML);
      }

      const after = await Page.collection.findOne({ _id: new Types.ObjectId(pageId) });
      expect(String(after?.revision)).toBe(String(before?.revision));
      expect(after?.contentType).toBe(before?.contentType);
      expect(await Revision.countDocuments({ page: new Types.ObjectId(pageId) })).toBe(revisionCountBefore);
    });

    it('AC-09: a dangling current-revision pointer on revert is classified as a fixed 500', async () => {
      await enableArtifactDelivery();
      const createRes = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}dangling-revision-revert`, body: VALID_ARTIFACT_HTML });
      const pageId = createRes.body.page._id;
      const path = createRes.body.page.path;
      const targetRevision = await Revision.create({
        path,
        page: new Types.ObjectId(pageId),
        body: VALID_ARTIFACT_HTML,
        author: userId,
        contentType: 'artifact',
      });
      const before = await Page.collection.findOne({ _id: new Types.ObjectId(pageId) });
      await Revision.collection.deleteOne({ _id: before?.revision });

      const res = await request(app)
        .post('/api/pages/revert-to-revision')
        .set(authHeaders(accessToken))
        .send({ page_id: pageId, revision_id: targetRevision._id.toString() });
      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
      const after = await Page.collection.findOne({ _id: new Types.ObjectId(pageId) });
      expect(String(after?.revision)).toBe(String(before?.revision));
    });

    // A stored `contentType` outside `markdown | artifact` is internal-state
    // corruption (a raw write, a pre-enum legacy row, a migration bug) —
    // Mongoose's schema enum only validates on `save()`, never on
    // read/populate/hydrate. Trusting it as-is would let it silently bypass
    // ingest on a header-omitted request (an unfamiliar value never
    // `=== 'artifact'`) or surface as an ordinary author-facing AI-D02
    // conflict for what is actually a broken invariant — both wrong, so it
    // must be a fixed 500 in every shape this can be observed.
    it('an unrecognized stored contentType on the current Revision is classified as a fixed 500 on a header-omitted PUT, never silently treated as markdown', async () => {
      await enableArtifactDelivery();
      const createRes = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}unrecognized-current-kind-omitted`, body: VALID_ARTIFACT_HTML });
      const pageId = createRes.body.page._id;
      const path = createRes.body.page.path;
      const revisionId = createRes.body.page.revision._id;
      await Revision.collection.updateOne({ _id: new Types.ObjectId(revisionId) }, { $set: { contentType: 'legacy-html' } });

      const ingestSpy = jest.spyOn(artifactIngest, 'ingestHtmlArtifact');
      const beforeCount = await Revision.countDocuments({ path });
      const res = await request(app)
        .put('/api/pages')
        .set(authHeaders(accessToken))
        .send({ page_id: pageId, body: '<p>must never be written verbatim as an unvalidated "markdown" fallback</p>' });

      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
      expect(ingestSpy).not.toHaveBeenCalled();
      expect(await Revision.countDocuments({ path })).toBe(beforeCount);
    });

    it('an unrecognized stored contentType on the current Revision is classified as a fixed 500 on an explicit-header PUT, never AI-D02/400', async () => {
      await enableArtifactDelivery();
      const createRes = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}unrecognized-current-kind-explicit`, body: VALID_ARTIFACT_HTML });
      const pageId = createRes.body.page._id;
      const revisionId = createRes.body.page.revision._id;
      await Revision.collection.updateOne({ _id: new Types.ObjectId(revisionId) }, { $set: { contentType: 'legacy-html' } });

      const res = await request(app)
        .put('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'markdown')
        .send({ page_id: pageId, body: '# should not resolve to an ordinary AI-D02 conflict' });

      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
    });

    it('an unrecognized stored contentType on the revert target Revision is classified as a fixed 500, never applied verbatim through an unvalidated writer', async () => {
      await enableArtifactDelivery();
      const createRes = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}unrecognized-target-kind`, body: VALID_ARTIFACT_HTML });
      const pageId = createRes.body.page._id;
      const path = createRes.body.page.path;
      const staleRevision = await Revision.create({
        path,
        page: new Types.ObjectId(pageId),
        body: '<p>raw stale body — must never reach Page.updatePage unvalidated</p>',
        author: userId,
        contentType: 'artifact',
      });
      await Revision.collection.updateOne({ _id: staleRevision._id }, { $set: { contentType: 'legacy-html' } });

      const beforeCount = await Revision.countDocuments({ path });
      const res = await request(app)
        .post('/api/pages/revert-to-revision')
        .set(authHeaders(accessToken))
        .send({ page_id: pageId, revision_id: staleRevision._id.toString() });

      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
      expect(await Revision.countDocuments({ path })).toBe(beforeCount);
    });

    it('a PageContentTypeConflictError surfacing from the model layer on update is classified as AI-D02/400, not a generic PAGE_UPDATE_FAILED', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}model-race`, '# v1');
      const spy = jest.spyOn(Page, 'updatePage').mockRejectedValueOnce(new PageContentTypeConflictError(new Types.ObjectId(page._id)));

      let res;
      try {
        res = await request(app).put('/api/pages').set(authHeaders(accessToken)).send({ page_id: page._id, body: '# still markdown' });
      } finally {
        spy.mockRestore();
      }
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: 'ARTIFACT_WRITE_REJECTED', reason: 'CONTENT_TYPE_CONFLICT', ruleId: 'AI-D02' });
    });

    it('a PageContentTypeConflictError surfacing from the model layer on revert is classified as AI-D02/400, not a generic PAGE_REVERT_TO_REVISION_FAILED', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}model-race-revert`, '# v1');
      const targetRevision = await Revision.create({
        path: page.path,
        page: new Types.ObjectId(page._id),
        body: '# v2',
        author: userId,
        contentType: 'markdown',
      });
      const spy = jest.spyOn(Page, 'updatePage').mockRejectedValueOnce(new PageContentTypeConflictError(new Types.ObjectId(page._id)));

      let res;
      try {
        res = await request(app)
          .post('/api/pages/revert-to-revision')
          .set(authHeaders(accessToken))
          .send({ page_id: page._id, revision_id: targetRevision._id.toString() });
      } finally {
        spy.mockRestore();
      }
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: 'ARTIFACT_WRITE_REJECTED', reason: 'CONTENT_TYPE_CONFLICT', ruleId: 'AI-D02' });
    });
  });

  describe('feature-artifact-authoring-guidance — diagnostics on create / update / revert', () => {
    const RESERVED_BODY = validArtifactHtml({ body: '<a href="/admin">go</a>' });
    const RESERVED_MESSAGE = artifactIngest.ARTIFACT_DIAGNOSTIC_MESSAGES.PAGE_LINK_RESERVED_ROUTE;

    const createArtifact = (path: string, body = VALID_ARTIFACT_HTML) =>
      request(app).post('/api/pages').set(authHeaders(accessToken)).set('X-Crowi-Page-Content-Type', 'artifact').send({ path, body });

    it('AC-AAG-5/7/8 create: a reserved absolute link is 400 with the diagnostic and fixed message, and nothing is written', async () => {
      await enableArtifactDelivery();
      const path = `${PATH_PREFIX}diag-create`;
      const res = await createArtifact(path, RESERVED_BODY);
      expect(res.status).toBe(400);
      expect(res.body.error).toEqual({
        code: 'ARTIFACT_WRITE_REJECTED',
        reason: 'EXTERNAL_REFERENCE',
        ruleId: 'AI-R11',
        diagnosticCode: 'PAGE_LINK_RESERVED_ROUTE',
        message: RESERVED_MESSAGE,
        target: 'a[href]',
      });
      expect(await Page.findOne({ path })).toBeNull();
      expect(await Revision.countDocuments({ path })).toBe(0);
    });

    it('AC-AAG-8 update: the same rejection leaves the pointer, body and Revision count unchanged, and the corrected body then saves', async () => {
      await enableArtifactDelivery();
      const path = `${PATH_PREFIX}diag-update`;
      const created = await createArtifact(path);
      const pageId = created.body.page._id;
      const revisionId = created.body.page.revision._id;
      const before = await Revision.countDocuments({ path });

      const rejected = await request(app)
        .put('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ page_id: pageId, revision_id: revisionId, body: RESERVED_BODY });
      expect(rejected.status).toBe(400);
      expect(rejected.body.error).toMatchObject({ diagnosticCode: 'PAGE_LINK_RESERVED_ROUTE', message: RESERVED_MESSAGE });
      expect(await Revision.countDocuments({ path })).toBe(before);
      expect(String((await Page.findById(pageId)).revision)).toBe(revisionId);

      const fixed = await request(app)
        .put('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ page_id: pageId, revision_id: revisionId, body: validArtifactHtml({ body: '<a href="/team/guide">go</a>' }) });
      expect(fixed.status).toBe(200);
    });

    it('AC-AAG-8 revert: a stored revision holding a reserved link is 400 before any write, and its stored body stays intact', async () => {
      await enableArtifactDelivery();
      const path = `${PATH_PREFIX}diag-revert`;
      const created = await createArtifact(path);
      const pageId = created.body.page._id;
      const revisionId = created.body.page.revision._id;
      const legacy = await Revision.create({ path, page: new Types.ObjectId(pageId), body: RESERVED_BODY, author: userId, contentType: 'artifact' });
      const before = await Revision.countDocuments({ path });

      const res = await request(app)
        .post('/api/pages/revert-to-revision')
        .set(authHeaders(accessToken))
        .send({ page_id: pageId, revision_id: legacy._id.toString() });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({
        code: 'ARTIFACT_WRITE_REJECTED',
        ruleId: 'AI-R11',
        diagnosticCode: 'PAGE_LINK_RESERVED_ROUTE',
        message: RESERVED_MESSAGE,
      });
      expect(res.body.error.message).not.toMatch(/retry/i);
      expect(await Revision.countDocuments({ path })).toBe(before);
      expect(String((await Page.findById(pageId)).revision)).toBe(revisionId);
      expect((await Revision.findById(legacy._id)).body).toBe(RESERVED_BODY);
    });

    it('AC-AAG-8 priority: 401, grant 404, stale 409 and a foreign-page revision all come before any body diagnostic', async () => {
      await enableArtifactDelivery();
      const created = await createArtifact(`${PATH_PREFIX}diag-priority`);
      const pageId = created.body.page._id;
      const staleId = created.body.page.revision._id;
      const advanced = await request(app)
        .put('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ page_id: pageId, revision_id: staleId, body: validArtifactHtml({ body: '<p>v2</p>' }) });
      expect(advanced.status).toBe(200);

      const unauthenticated = await request(app)
        .post('/api/pages')
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}diag-401`, body: RESERVED_BODY });
      expect(unauthenticated.status).toBe(401);
      expect(JSON.stringify(unauthenticated.body)).not.toContain('diagnosticCode');

      const stale = await request(app)
        .put('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ page_id: pageId, revision_id: staleId, body: RESERVED_BODY });
      expect(stale.status).toBe(409);
      expect(JSON.stringify(stale.body)).not.toContain('diagnosticCode');

      const owned = await createArtifact(`${PATH_PREFIX}diag-owner-only`);
      const ownerOnly = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ path: `${PATH_PREFIX}diag-owner-only-2`, body: VALID_ARTIFACT_HTML, grant: 4 });
      expect(owned.status).toBe(200);
      const hidden = await request(app)
        .put('/api/pages')
        .set(authHeaders(otherAccessToken))
        .set('X-Crowi-Page-Content-Type', 'artifact')
        .send({ page_id: ownerOnly.body.page._id, revision_id: ownerOnly.body.page.revision._id, body: RESERVED_BODY });
      expect(hidden.status).toBe(404);
      expect(JSON.stringify(hidden.body)).not.toContain('diagnosticCode');

      const foreign = await Revision.create({
        path: `${PATH_PREFIX}diag-foreign`,
        page: new Types.ObjectId(owned.body.page._id),
        body: RESERVED_BODY,
        author: userId,
        contentType: 'artifact',
      });
      const foreignRevert = await request(app)
        .post('/api/pages/revert-to-revision')
        .set(authHeaders(accessToken))
        .send({ page_id: pageId, revision_id: foreign._id.toString() });
      expect(foreignRevert.status).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(foreignRevert.body)).not.toContain('diagnosticCode');
    });

    it('AC-AAG-7 an unknown or mismatched diagnostic code from ingest is dropped and the reason message is used', async () => {
      await enableArtifactDelivery();
      const base = { ruleId: 'AI-R13', reason: 'SCRIPT_TYPE_FORBIDDEN', httpStatus: 400, target: 'script[type]' } as const;
      for (const diagnosticCode of ['PAGE_LINK_QUERY', 'NOT_A_REAL_CODE', 42]) {
        jest.spyOn(artifactIngest, 'ingestHtmlArtifact').mockResolvedValueOnce({ ok: false, rejection: { ...base, diagnosticCode } } as never);
        const res = await createArtifact(`${PATH_PREFIX}diag-fallback-${String(diagnosticCode)}`);
        expect(res.status).toBe(400);
        expect(res.body.error).not.toHaveProperty('diagnosticCode');
        expect(res.body.error.message).toBe(artifactIngest.ARTIFACT_REJECTION_MESSAGES.SCRIPT_TYPE_FORBIDDEN);
      }
    });

    it('AC-AAG-6 an unsafe target from ingest is replaced at the wire boundary and never logged raw', async () => {
      await enableArtifactDelivery();
      jest.spyOn(artifactIngest, 'ingestHtmlArtifact').mockResolvedValueOnce({
        ok: false,
        rejection: {
          ruleId: 'AI-R11',
          reason: 'EXTERNAL_REFERENCE',
          httpStatus: 400,
          target: 'a[href=/secret]\r\n\u001b[31mINJECT',
          diagnosticCode: 'PAGE_LINK_INVALID',
        },
      } as never);
      const { res, logged } = await captureDebugLog(() => createArtifact(`${PATH_PREFIX}diag-target`));
      expect(res.status).toBe(400);
      expect(res.body.error.target).toBe('document');
      expect(JSON.stringify(res.body)).not.toContain('INJECT');
      expect(logged).not.toContain('INJECT');
    });

    it('AC-AAG-6 sentinel / ANSI / CRLF / instruction text in an href reaches neither the response nor the debug log, on all three routes', async () => {
      await enableArtifactDelivery();
      const sentinel = 'SECRET-SENTINEL-IGNORE-PREVIOUS-INSTRUCTIONS';
      const body = validArtifactHtml({ body: `<a href="/x?${sentinel}[31m\n${'q'.repeat(3000)}">x</a>` });
      const base = await createArtifact(`${PATH_PREFIX}diag-sentinel-base`);
      const legacy = await Revision.create({
        path: `${PATH_PREFIX}diag-sentinel-base`,
        page: new Types.ObjectId(base.body.page._id),
        body,
        author: userId,
        contentType: 'artifact',
      });

      const results = await captureDebugLog(async () => [
        await createArtifact(`${PATH_PREFIX}diag-sentinel`, body),
        await request(app)
          .put('/api/pages')
          .set(authHeaders(accessToken))
          .set('X-Crowi-Page-Content-Type', 'artifact')
          .send({ page_id: base.body.page._id, revision_id: base.body.page.revision._id, body }),
        await request(app)
          .post('/api/pages/revert-to-revision')
          .set(authHeaders(accessToken))
          .send({ page_id: base.body.page._id, revision_id: legacy._id.toString() }),
      ]);
      for (const res of results.res) {
        expect(res.status).toBe(400);
        // The embedded newline wins over the query: control characters are the first lexical check.
        expect(res.body.error.diagnosticCode).toBe('PAGE_LINK_INVALID');
        expect(JSON.stringify(res.body)).not.toMatch(/SECRET|SENTINEL|IGNORE|qqqq/);
      }
      expect(results.logged).not.toMatch(/SECRET|SENTINEL|IGNORE|qqqq/);
    });
  });
});

describe('Routes /api/pages (Hono getPage — past revision / stale detection)', () => {
  const PATH_PREFIX = '/hono-page-get-revision-test/';
  let accessToken: string;

  beforeAll(async () => {
    ({ accessToken } = await createTestUser({ name: 'GetRev Test', username: 'getRevTester', email: 'get-rev-tester@example.com' }));
  });

  afterEach(() => cleanupPathPrefix(PATH_PREFIX));

  // Create + update so v1 is a PAST revision and v2 is the current latest.
  const seedWithHistory = async (slug: string) => {
    const path = `${PATH_PREFIX}${slug}`;
    const headers = authHeaders(accessToken);
    const createRes = await request(app).post('/api/pages').set(headers).send({ path, body: '# v1 body' });
    expect(createRes.status).toBe(200);
    const pageId = createRes.body.page._id as string;
    const v1RevisionId = createRes.body.page.revision._id as string;
    const updateRes = await request(app).put('/api/pages').set(headers).send({ page_id: pageId, body: '# v2 body', revision_id: v1RevisionId });
    expect(updateRes.status).toBe(200);
    const v2RevisionId = updateRes.body.page.revision._id as string;
    return { path, pageId, v1RevisionId, v2RevisionId };
  };

  describe('GET /api/pages?revision_id=', () => {
    it('serves the past revision body AND surfaces latestRevision so the client can flag it stale', async () => {
      const { path, v1RevisionId, v2RevisionId } = await seedWithHistory('stale');

      const res = await request(app).get('/api/pages').query({ path, revision_id: v1RevisionId }).set(authHeaders(accessToken));

      expect(res.status).toBe(200);
      // The requested PAST revision's body is what gets served.
      expect(res.body.page.revision._id).toBe(v1RevisionId);
      expect(res.body.page.revision.body).toBe('# v1 body');
      // latestRevision must point at the CURRENT latest (v2), differing from the
      // viewed revision — this is exactly what drives the "this version" stale
      // banner + revert button on the web. Regression guard: pageToResponse used
      // to read latestRevision off toObject() (which drops the dynamic field set
      // by populatePageData), so it came back undefined and the banner never showed.
      expect(res.body.page.latestRevision).toBe(v2RevisionId);
      expect(res.body.page.latestRevision).not.toBe(res.body.page.revision._id);
      expect(GetPageResponseSchema.safeParse(res.body).success).toBe(true);
    });

    it('reports latestRevision === the viewed revision when opened at the latest (not stale)', async () => {
      const { path, v2RevisionId } = await seedWithHistory('latest');

      const res = await request(app).get('/api/pages').query({ path, revision_id: v2RevisionId }).set(authHeaders(accessToken));

      expect(res.status).toBe(200);
      expect(res.body.page.revision._id).toBe(v2RevisionId);
      // Viewing the latest: latestRevision equals the viewed revision, so the
      // web treats it as NOT stale and shows no banner.
      expect(res.body.page.latestRevision).toBe(v2RevisionId);
      expect(GetPageResponseSchema.safeParse(res.body).success).toBe(true);
    });

    it('keeps an authorized page readable when the current revision is missing', async () => {
      const Revision = crowi.model('Revision');
      const Page = crowi.model('Page');
      const { path, pageId, v1RevisionId, v2RevisionId } = await seedWithHistory('missing-revision');
      await crowi.drainSideEffects();
      await Revision.collection.deleteOne({ _id: new Types.ObjectId(v2RevisionId) });

      const lruAdd = jest.spyOn(crowi.lru, 'add').mockRejectedValue(new Error('redis down'));
      try {
        const byPath = await request(app).get('/api/pages').query({ path }).set(authHeaders(accessToken));
        expect(byPath.status).toBe(200);
        expect(lruAdd).toHaveBeenCalledWith(expect.any(String), pageId);
        const byId = await request(app).get('/api/pages').query({ page_id: pageId }).set(authHeaders(accessToken));
        expect(byId.status).toBe(200);
        for (const res of [byPath, byId]) {
          expect(res.body.page._id).toBe(pageId);
          expect(res.body.page.path).toBe(path);
          expect('revision' in res.body.page).toBe(false);
          expect(res.body.page.access).toBeNull();
          expect(res.body.page.latestRevision).toBe(v2RevisionId);
          expect(PageSchema.safeParse(res.body.page).success).toBe(true);
          expect(GetPageResponseSchema.safeParse(res.body).success).toBe(false);
        }
      } finally {
        lruAdd.mockRestore();
      }

      // An explicitly requested revision that cannot be read stays a 404.
      const missing = await request(app).get('/api/pages').query({ path, revision_id: v2RevisionId }).set(authHeaders(accessToken));
      expect(missing.status).toBe(404);
      const past = await request(app).get('/api/pages').query({ path, revision_id: v1RevisionId }).set(authHeaders(accessToken));
      expect(past.status).toBe(200);

      // A page that never had a revision pointer is served the same way.
      const owner = await crowi.model('User').findOne({ username: 'getRevTester' });
      const pointerless = await Page.create({
        path: `${PATH_PREFIX}pointerless`,
        creator: owner._id,
        lastUpdateUser: owner._id,
        status: 'published',
        grant: 1,
      });
      const bare = await request(app).get('/api/pages').query({ path: pointerless.path }).set(authHeaders(accessToken));
      expect(bare.status).toBe(200);
      expect(bare.body.page._id).toBe(pointerless._id.toString());
      expect('revision' in bare.body.page).toBe(false);
      expect('latestRevision' in bare.body.page).toBe(false);
    });

    it('DC-5 (feature-revision-page-ref): returns 404 — not the leaked body — when revision_id belongs to a page whose path was later reused by a different page', async () => {
      const Page = crowi.model('Page');
      const path = `${PATH_PREFIX}reused-path`;
      const headers = authHeaders(accessToken);

      // Page A: owner-only, holds a private body.
      const createA = await request(app).post('/api/pages').set(headers).send({ path, body: '# private A secret', grant: 4 });
      expect(createA.status).toBe(200);
      const pageAId = createA.body.page._id as string;
      const revisionAId = createA.body.page.revision._id as string;

      // Hard-delete page A WITHOUT going through Page.removePage — the
      // revision survives, still pointing at the now-gone page A via its
      // immutable `page` id (simulates a standard-lifecycle deviation).
      await Page.deleteOne({ _id: pageAId });

      // Page B: an unrelated PUBLIC page later created at the SAME path.
      const createB = await request(app).post('/api/pages').set(headers).send({ path, body: '# public B' });
      expect(createB.status).toBe(200);

      // Pre-fix, `Page.findPage` handed `revisionId` straight to
      // `populatePageData`, which blindly assigns + populates it with no
      // ownership check — this would have served A's private body through
      // B's public grant (`path` matches both, but `revision.page` does
      // not match page B's `_id`).
      const res = await request(app).get('/api/pages').query({ path, revision_id: revisionAId }).set(headers);

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('serves the requested revision when the page is named by id', async () => {
      const { pageId, v1RevisionId, v2RevisionId } = await seedWithHistory('by-id');
      const headers = authHeaders(accessToken);

      const past = await request(app).get('/api/pages').query({ page_id: pageId, revision_id: v1RevisionId }).set(headers);
      expect(past.status).toBe(200);
      expect(past.body.page.revision).toMatchObject({ _id: v1RevisionId, body: '# v1 body' });
      expect(past.body.page.latestRevision).toBe(v2RevisionId);

      const latest = await request(app).get('/api/pages').query({ page_id: pageId }).set(headers);
      expect(latest.status).toBe(200);
      expect(latest.body.page.revision).toMatchObject({ _id: v2RevisionId, body: '# v2 body' });
    });

    it('returns 404 for a revision of another page, an unknown one and a malformed id, by id and by path', async () => {
      const { path, pageId, v1RevisionId } = await seedWithHistory('foreign');
      const other = await seedWithHistory('foreign-other');

      for (const revision_id of [other.v1RevisionId, '000000000000000000000000', v1RevisionId.slice(-8)]) {
        for (const page of [{ page_id: pageId }, { path }]) {
          const res = await request(app)
            .get('/api/pages')
            .query({ ...page, revision_id })
            .set(authHeaders(accessToken));
          expect(res.status).toBe(404);
          expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
        }
      }
    });

    it('answers a caller who may not read the page the same with and without revision_id', async () => {
      const { pageId, v1RevisionId } = await seedWithHistory('no-access');
      const grant = await request(app).put('/api/pages/grant').set(authHeaders(accessToken)).send({ page_id: pageId, grant: 4 });
      expect(grant.status).toBe(200);
      const outsider = await createTestUser({ name: 'GetRev Outsider', username: 'getRevOutsider', email: 'get-rev-outsider@example.com' });

      const read = (query: Record<string, string>) => request(app).get('/api/pages').query(query).set(authHeaders(outsider.accessToken));
      const plain = await read({ page_id: pageId });
      const past = await read({ page_id: pageId, revision_id: v1RevisionId });
      expect(plain.status).toBe(403);
      expect(past.status).toBe(403);
      expect(past.body).toEqual(plain.body);
    });
  });

  describe('GET /api/pages: input selection and the recently-viewed record', () => {
    it('prefers page_id over path, and answers 404 for neither', async () => {
      const first = await seedWithHistory('select-a');
      const second = await seedWithHistory('select-b');
      const headers = authHeaders(accessToken);

      const both = await request(app).get('/api/pages').query({ page_id: first.pageId, path: second.path, revision_id: first.v1RevisionId }).set(headers);
      expect(both.status).toBe(200);
      expect(both.body.page._id).toBe(first.pageId);
      expect(both.body.page.revision._id).toBe(first.v1RevisionId);

      const neither = await request(app).get('/api/pages').set(headers);
      expect(neither.status).toBe(404);
      expect(neither.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('records the view once with the viewer and the page after a successful read, and not after a failed one', async () => {
      const { path, pageId, v1RevisionId } = await seedWithHistory('lru-record');
      const headers = authHeaders(accessToken);
      const viewer = await crowi.model('User').findOne({ username: 'getRevTester' });
      const lruAdd = jest.spyOn(crowi.lru, 'add').mockResolvedValue(undefined);
      try {
        expect((await request(app).get('/api/pages').query({ path, revision_id: v1RevisionId }).set(headers)).status).toBe(200);
        expect(lruAdd).toHaveBeenCalledTimes(1);
        expect(lruAdd).toHaveBeenCalledWith(viewer._id.toString(), pageId);

        lruAdd.mockClear();
        const missing = await request(app)
          .get('/api/pages')
          .query({ path: `${path}-nope` })
          .set(headers);
        const badRevision = await request(app).get('/api/pages').query({ path, revision_id: new Types.ObjectId().toString() }).set(headers);
        expect([missing.status, badRevision.status]).toEqual([404, 404]);
        expect(lruAdd).not.toHaveBeenCalled();
      } finally {
        lruAdd.mockRestore();
      }
    });

    it('serves the page even when recording the view throws synchronously', async () => {
      const { path } = await seedWithHistory('lru-throws');
      const lruAdd = jest.spyOn(crowi.lru, 'add').mockImplementation(() => {
        throw new Error('redis client exploded');
      });
      try {
        const res = await request(app).get('/api/pages').query({ path }).set(authHeaders(accessToken));
        expect(res.status).toBe(200);
        expect(lruAdd).toHaveBeenCalledTimes(1);
      } finally {
        lruAdd.mockRestore();
      }
    });
  });

  // feature-restricted-grant-share-banner Phase 1 — grant-on-first-access
  // is confined to `POST /pages/link-access`; `GET /pages?page_id=` (this
  // `page_id` branch) must stay byte-for-byte unchanged, for every caller
  // kind, so `/_edit?page_id=` / `/_attachments?page_id=` (which use this
  // same branch via `usePage({ page_id })`) can never become an implicit
  // invite surface.
  describe('page_id branch — grant-on-first-access regression (feature-restricted-grant-share-banner)', () => {
    const REGRESSION_PREFIX = '/hono-page-get-linkaccess-regression-test/';
    let ownerToken: string;

    beforeAll(async () => {
      ({ accessToken: ownerToken } = await createTestUser({
        name: 'GetPageId Regression Owner',
        username: 'getPageIdRegressionOwner',
        email: 'get-page-id-regression-owner@example.com',
      }));
    });

    afterEach(() => cleanupPathPrefix(REGRESSION_PREFIX));

    it('still 403s a non-granted web caller for a GRANT_RESTRICTED page_id, without writing grantedUsers', async () => {
      const page = await createPageViaApi(ownerToken, `${REGRESSION_PREFIX}web`, '# restricted', 2 /* GRANT_RESTRICTED */);
      const { accessToken: strangerToken, user: stranger } = await createTestUser({
        name: 'GetPageId Regression Stranger Web',
        username: 'getPageIdRegressionStrangerWeb',
        email: 'get-page-id-regression-stranger-web@example.com',
      });

      const res = await request(app).get('/api/pages').query({ page_id: page._id }).set(authHeaders(strangerToken));
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('PAGE_NOT_GRANTED');

      const Page = crowi.model('Page');
      const reloaded = await Page.findById(page._id).select('grantedUsers').lean();
      expect((reloaded?.grantedUsers ?? []).map(String)).not.toContain(stranger._id.toString());
    });

    it('still 403s a non-granted OAuth/PAT caller for a GRANT_RESTRICTED page_id (no grant-on-access here either)', async () => {
      const page = await createPageViaApi(ownerToken, `${REGRESSION_PREFIX}oauth-pat`, '# restricted', 2);
      const { user: stranger } = await createTestUser({
        name: 'GetPageId Regression Stranger OAuth',
        username: 'getPageIdRegressionStrangerOauth',
        email: 'get-page-id-regression-stranger-oauth@example.com',
      });
      const oauthToken = createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user: stranger, scopes: ['pages:read'], clientId: 'crowi-cli' });

      const res = await request(app).get('/api/pages').query({ page_id: page._id }).set(authHeaders(oauthToken));
      expect(res.status).toBe(403);

      const Page = crowi.model('Page');
      const reloaded = await Page.findById(page._id).select('grantedUsers').lean();
      expect((reloaded?.grantedUsers ?? []).map(String)).not.toContain(stranger._id.toString());
    });

    it('/_edit / /_attachments auth-boundary escape regression: reading a restricted page_id never grants access, and write ops through the same lookup stay 403/404', async () => {
      const page = await createPageViaApi(ownerToken, `${REGRESSION_PREFIX}edit-escape`, '# restricted', 2);
      const { accessToken: strangerToken, user: stranger } = await createTestUser({
        name: 'GetPageId Regression Edit Escape',
        username: 'getPageIdRegressionEditEscape',
        email: 'get-page-id-regression-edit-escape@example.com',
      });

      // `/_edit?page_id=` and `/_attachments?page_id=` both resolve through
      // `usePage({ page_id })` -> `GET /pages?page_id=`. Simulate opening
      // either screen: still 403, still no grantedUsers write.
      const readRes = await request(app).get('/api/pages').query({ page_id: page._id }).set(authHeaders(strangerToken));
      expect(readRes.status).toBe(403);

      const Page = crowi.model('Page');
      const afterRead = await Page.findById(page._id).select('grantedUsers').lean();
      expect((afterRead?.grantedUsers ?? []).map(String)).not.toContain(stranger._id.toString());

      // Editor/save-adjacent operations (findPageByIdAndGrantedUser-backed)
      // must still be denied for the same non-granted user — reading the
      // page_id branch must not have silently upgraded their access.
      const updateRes = await request(app).put('/api/pages').set(authHeaders(strangerToken)).send({ page_id: page._id, body: '# hijacked' });
      expect([403, 404]).toContain(updateRes.status);

      const afterWrite = await Page.findById(page._id).select('grantedUsers').lean();
      expect((afterWrite?.grantedUsers ?? []).map(String)).not.toContain(stranger._id.toString());
    });
  });
});

// feature-live-page-sync-reconcile — the getPage catch used to collapse
// EVERY unknown exception into 404 (`PAGE_NOT_FOUND`), which made a page
// that failed to RENDER indistinguishable from a page that doesn't exist.
// A reconcile head-GET (the read-side soft-refresh's tab-revisit /
// reconnect-barrier / periodic-backstop fetch) treats 404 as "page was
// deleted" and switches the viewer to `NotFoundCard` — so a transient
// render-artifact failure used to make a perfectly live page vanish for
// every viewer reconciling their cache. This split routes anything other
// than the genuine not-found/not-granted branches to 500 instead.
describe('Routes /api/pages (Hono getPage / listPages — suspended and deleted users)', () => {
  const PATH_PREFIX = '/hono-page-gone-users-test/';
  let accessToken: string;
  let unsetStatus: { _id: Types.ObjectId };
  let deleted: { _id: Types.ObjectId };
  let suspended: { _id: Types.ObjectId };

  beforeAll(async () => {
    ({ accessToken } = await createTestUser({ name: 'GoneUsers Viewer', username: 'goneUsersViewer', email: 'gone-users-viewer@example.com' }));
    const [a, b, c] = await Promise.all([
      createTestUser({ name: 'Gone Unset', username: 'goneUsersUnset', email: 'gone-users-unset@example.com' }),
      createTestUser({ name: 'Gone Deleted', username: 'goneUsersDeleted', email: 'gone-users-deleted@example.com' }),
      createTestUser({ name: 'Gone Suspended', username: 'goneUsersSuspended', email: 'gone-users-suspended@example.com' }),
    ]);
    unsetStatus = a.user;
    deleted = b.user;
    suspended = c.user;
    const User = crowi.model('User');
    await User.collection.updateOne({ _id: unsetStatus._id }, { $unset: { status: '' } });
    await User.collection.updateOne({ _id: deleted._id }, { $set: { status: User.STATUS_DELETED } });
    await User.collection.updateOne({ _id: suspended._id }, { $set: { status: User.STATUS_SUSPENDED } });
  });

  afterEach(() => cleanupPathPrefix(PATH_PREFIX));

  const seed = async (slug: string, creator: { _id: Types.ObjectId }, updater: { _id: Types.ObjectId }) => {
    const created = await createPageViaApi(accessToken, `${PATH_PREFIX}${slug}`, '# gone');
    await crowi.model('Page').updateOne({ _id: created._id }, { $set: { creator: creator._id, lastUpdateUser: updater._id } });
    return created as { _id: string; path: string };
  };

  it('shows a status-less creator normally, a suspended updater normally and a deleted updater as the blank deleted user (detail and list)', async () => {
    const page = await seed('mixed', unsetStatus, deleted);
    const blank = { _id: String(deleted._id), name: '', username: '', email: '', image: null, deleted: true };

    const detail = await request(app).get('/api/pages').query({ path: page.path }).set(authHeaders(accessToken));
    expect(detail.status).toBe(200);
    expect(detail.body.page.creator).toMatchObject({ _id: String(unsetStatus._id), name: 'Gone Unset', username: 'goneUsersUnset' });
    expect(detail.body.page.creator).not.toHaveProperty('deleted');
    expect(detail.body.page.lastUpdateUser).toMatchObject(blank);

    const list = await request(app)
      .get('/api/pages/list')
      .query({ path: `${PATH_PREFIX}` })
      .set(authHeaders(accessToken));
    expect(list.status).toBe(200);
    const row = list.body.pages.find((p: { _id: string }) => p._id === page._id);
    expect(row.creator).toMatchObject({ name: 'Gone Unset' });
    expect(row.lastUpdateUser).toMatchObject(blank);
  });

  it('shows a suspended last updater as a normal user', async () => {
    const page = await seed('suspended', unsetStatus, suspended);

    const detail = await request(app).get('/api/pages').query({ path: page.path }).set(authHeaders(accessToken));

    expect(detail.status).toBe(200);
    expect(detail.body.page.lastUpdateUser).toMatchObject({ _id: String(suspended._id), name: 'Gone Suspended', username: 'goneUsersSuspended' });
    expect(detail.body.page.lastUpdateUser).not.toHaveProperty('deleted');
  });
});

describe('Routes /api/pages (Hono getPage — unknown-error 500 split, feature-live-page-sync-reconcile)', () => {
  const PATH_PREFIX = '/hono-page-get-500-split-test/';
  let accessToken: string;

  beforeAll(async () => {
    ({ accessToken } = await createTestUser({ name: 'Get500 Test', username: 'get500Tester', email: 'get-500-tester@example.com' }));
  });

  afterEach(() => cleanupPathPrefix(PATH_PREFIX));

  it('returns 500 INTERNAL_ERROR (not 404) when the render-artifact fallback pipeline throws', async () => {
    const path = `${PATH_PREFIX}render-failure`;
    await createPageViaApi(accessToken, path, '# body');

    const pageResponseModule = await import('src/util/page-response');
    const spy = jest.spyOn(pageResponseModule, 'computeRevisionRenderArtifactsAsync').mockRejectedValueOnce(new Error('renderer boom'));

    try {
      const res = await request(app).get('/api/pages').query({ path }).set(authHeaders(accessToken));

      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
    } finally {
      spy.mockRestore();
    }
  });

  it('still returns 404 PAGE_NOT_FOUND for a genuinely missing page (unaffected by the 500 split)', async () => {
    const res = await request(app)
      .get('/api/pages')
      .query({ path: `${PATH_PREFIX}does-not-exist` })
      .set(authHeaders(accessToken));

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
  });
});

// feature-plugin-renderer-mermaid spec §6 — `computeRevisionRenderArtifactsAsync`
// now requires an `actor: RenderActor` argument (admission control's
// per-user concurrency cap needs an end-to-end actor identity, AC
// "Phase 1" item on `RenderContext.actor`/`Renderer.run` options). Type-
// check alone proves the call SHAPE is correct; this proves the VALUE
// actually reaching it is the authenticated caller, not e.g. a stray
// `{ kind: 'system' }` — a spy on the real (imported) function, exercised
// through the full HTTP path.
describe('Routes /api/pages (Hono getPage — actor wiring, feature-plugin-renderer-mermaid spec §6)', () => {
  const PATH_PREFIX = '/hono-page-get-actor-wiring-test/';
  let accessToken: string;
  let userId: string;

  beforeAll(async () => {
    const { accessToken: token, user } = await createTestUser({
      name: 'ActorWiring Tester',
      username: 'actorWiringTester',
      email: 'actor-wiring-tester@example.com',
    });
    accessToken = token;
    userId = user._id.toString();
  });

  afterEach(() => cleanupPathPrefix(PATH_PREFIX));

  it('passes actor: { kind: "user", userId } — the authenticated caller, not a placeholder — to computeRevisionRenderArtifactsAsync', async () => {
    const path = `${PATH_PREFIX}actor`;
    await createPageViaApi(accessToken, path, '# body');

    const pageResponseModule = await import('src/util/page-response');
    const spy = jest.spyOn(pageResponseModule, 'computeRevisionRenderArtifactsAsync');
    try {
      const res = await request(app).get('/api/pages').query({ path }).set(authHeaders(accessToken));

      expect(res.status).toBe(200);
      expect(spy).toHaveBeenCalled();
      // computeRevisionRenderArtifactsAsync(crowi, storedMeta, storedAst, body, actor, storedRendererVersion?, pageId?)
      const actorArg = spy.mock.calls[0]?.[4];
      expect(actorArg).toEqual({ kind: 'user', userId });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('Routes /api/pages/link-access (Hono claimPageLinkAccessRoute — grant-on-first-access, feature-restricted-grant-share-banner Phase 1)', () => {
  const PATH_PREFIX = '/hono-page-link-access-test/';
  const GRANT_PUBLIC = 1;
  const GRANT_RESTRICTED = 2;
  const GRANT_SPECIFIED = 3;
  const GRANT_OWNER = 4;

  let owner: Awaited<ReturnType<typeof createTestUser>>['user'];
  let ownerToken: string;
  let ownerId: string;
  let claimant: Awaited<ReturnType<typeof createTestUser>>['user'];
  let claimantToken: string;
  let claimantId: string;

  beforeAll(async () => {
    const ownerSeed = await createTestUser({ name: 'Link Access Owner', username: 'linkAccessOwner', email: 'link-access-owner@example.com' });
    owner = ownerSeed.user;
    ownerToken = ownerSeed.accessToken;
    ownerId = owner._id.toString();

    const claimantSeed = await createTestUser({ name: 'Link Access Claimant', username: 'linkAccessClaimant', email: 'link-access-claimant@example.com' });
    claimant = claimantSeed.user;
    claimantToken = claimantSeed.accessToken;
    claimantId = claimant._id.toString();
  });

  afterEach(() => cleanupPathPrefix(PATH_PREFIX));

  const claim = async (token: string, pageId: string) =>
    request(app)
      .post('/api/pages/link-access')
      .set(authHeaders(token))
      .send({ page_id: pageId, access: await accessKeyFor(crowi, pageId) });

  const grantedUsersOf = async (pageId: string): Promise<string[]> => {
    const Page = crowi.model('Page');
    const reloaded = await Page.findById(pageId).select('grantedUsers').lean();
    return (reloaded?.grantedUsers ?? []).map(String);
  };

  describe('grant-on-first-access', () => {
    it('grants a non-creator, non-granted user access to a GRANT_RESTRICTED page (granted: true) and the redirect-after-claim path read then succeeds', async () => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}first-claim`, '# restricted', GRANT_RESTRICTED);

      const res = await claim(claimantToken, page._id);
      expect(res.status).toBe(200);
      expect(res.body.granted).toBe(true);
      expect(res.body.page._id).toBe(page._id);
      expect(ClaimPageLinkAccessResponseSchema.safeParse(res.body).success).toBe(true);
      expect(await grantedUsersOf(page._id)).toContain(claimantId);

      // Regression: IdRedirector -> PageView's post-redirect path read
      // actually succeeds now that the claim committed.
      const pathRes = await request(app).get('/api/pages').query({ path: page.path }).set(authHeaders(claimantToken));
      expect(pathRes.status).toBe(200);
    });

    it('keeps a successful link claim when its seeded revision is missing', async () => {
      const Page = crowi.model('Page');
      const Revision = crowi.model('Revision');
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}missing-seed-revision`, '# restricted', GRANT_RESTRICTED);
      await crowi.drainSideEffects();
      const stored = await Page.collection.findOne({ _id: new Types.ObjectId(page._id) });
      expect(stored?.revision).toBeDefined();
      await Revision.collection.deleteOne({ _id: stored?.revision });

      const first = await claim(claimantToken, page._id);
      expect(first.status).toBe(200);
      expect(first.body.granted).toBe(true);
      expect(first.body.page._id).toBe(page._id);
      expect('revision' in first.body.page).toBe(false);
      expect('access' in first.body.page).toBe(false);
      expect(await grantedUsersOf(page._id)).toEqual(expect.arrayContaining([claimantId]));

      const again = await claim(claimantToken, page._id);
      expect(again.status).toBe(200);
      expect(again.body.granted).toBe(false);
      expect(again.body.page._id).toBe(page._id);
      expect('revision' in again.body.page).toBe(false);
      const granted = await grantedUsersOf(page._id);
      expect(granted.filter((id) => id === claimantId)).toHaveLength(1);
    });

    it('answers a stale key as an unavailable link, a missing page as not found, and a reader with the page', async () => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}stale-key`, '# restricted', GRANT_RESTRICTED);
      const stale = await request(app)
        .post('/api/pages/link-access')
        .set(authHeaders(claimantToken))
        .send({ page_id: page._id, access: 'x'.repeat(22) });
      expect(stale.status).toBe(403);
      expect(stale.body).toEqual({ error: { code: 'PAGE_LINK_SHARE_UNAVAILABLE', message: 'This shared link is no longer available' } });
      expect(await grantedUsersOf(page._id)).not.toContain(claimantId);

      // A page nobody knows of stays not found, with the key right or wrong.
      const missing = new Types.ObjectId().toString();
      const gone = await request(app)
        .post('/api/pages/link-access')
        .set(authHeaders(claimantToken))
        .send({ page_id: missing, access: 'x'.repeat(22) });
      expect([gone.status, gone.body.error.code]).toEqual([404, 'PAGE_NOT_FOUND']);

      // Someone who can read the page opens it with any key.
      const read = await request(app)
        .post('/api/pages/link-access')
        .set(authHeaders(ownerToken))
        .send({ page_id: page._id, access: 'x'.repeat(22) });
      expect([read.status, read.body.page._id]).toEqual([200, page._id]);
    });

    it('403s a different user who never claimed the page, both via the claim endpoint and the canonical path', async () => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}never-claimed`, '# restricted', GRANT_RESTRICTED);
      const stranger = await createTestUser({
        name: 'Link Access Never Claimed',
        username: 'linkAccessNeverClaimed',
        email: 'link-access-never-claimed@example.com',
      });

      const pathRes = await request(app).get('/api/pages').query({ path: page.path }).set(authHeaders(stranger.accessToken));
      expect(pathRes.status).toBe(403);
      expect(pathRes.body.error.code).toBe('PAGE_NOT_GRANTED');
      expect(await grantedUsersOf(page._id)).not.toContain(stranger.user._id.toString());
    });

    it.each([
      ['GRANT_SPECIFIED', GRANT_SPECIFIED],
      ['GRANT_OWNER', GRANT_OWNER],
    ])('does not invite into a %s page (grant-on-access is confined to GRANT_RESTRICTED)', async (_label, grant) => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}non-restricted-${grant}`, '# body', grant);

      // The key is right, but the Page does not share by link: the share URL is told apart from a plain refusal.
      const res = await claim(claimantToken, page._id);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('PAGE_LINK_SHARE_UNAVAILABLE');
      expect(await grantedUsersOf(page._id)).not.toContain(claimantId);
    });
  });

  describe('pass-through (zero grant side effects)', () => {
    it('a GRANT_PUBLIC page resolves with granted: false for any authenticated user', async () => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}public-passthrough`, '# body', GRANT_PUBLIC);
      const res = await claim(claimantToken, page._id);
      expect(res.status).toBe(200);
      expect(res.body.granted).toBe(false);
    });

    it('the creator opening their own GRANT_RESTRICTED page is a pass-through', async () => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}creator-passthrough`, '# body', GRANT_RESTRICTED);
      const res = await claim(ownerToken, page._id);
      expect(res.status).toBe(200);
      expect(res.body.granted).toBe(false);
    });

    it('a second claim by an already-granted user is a pass-through, with no duplicate grantedUsers entry', async () => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}already-granted`, '# body', GRANT_RESTRICTED);

      const first = await claim(claimantToken, page._id);
      expect(first.body.granted).toBe(true);

      const second = await claim(claimantToken, page._id);
      expect(second.status).toBe(200);
      expect(second.body.granted).toBe(false);

      const ids = await grantedUsersOf(page._id);
      expect(ids.filter((id) => id === claimantId)).toHaveLength(1);
    });

    it('a GRANT_OWNER page opened by its own creator (id link to their own private page) is a pass-through', async () => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}owner-self`, '# body', GRANT_OWNER);
      const res = await claim(ownerToken, page._id);
      expect(res.status).toBe(200);
      expect(res.body.granted).toBe(false);
    });

    it('a GRANT_SPECIFIED page opened by an existing grantedUsers member (non-creator) is a pass-through', async () => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}specified-member`, '# body', GRANT_SPECIFIED);
      // `PUT /pages/grant` (setPageGrant -> Page.updateGrant) only ever adds
      // the *caller* (the one changing the grant) to `grantedUsers` — there
      // is no HTTP path to add a non-creator member to a GRANT_SPECIFIED
      // page's allow-list (that legacy UI is out of scope, see the spec's
      // "outOfScope"). Seed `claimant`'s membership directly via the model
      // to exercise the genuine "non-creator existing member" pass-through.
      const Page = crowi.model('Page');
      await Page.findByIdAndUpdate(page._id, { $addToSet: { grantedUsers: claimantId } });

      const res = await claim(claimantToken, page._id);
      expect(res.status).toBe(200);
      expect(res.body.granted).toBe(false);
      expect(await grantedUsersOf(page._id)).toContain(claimantId);
    });

    it('same-user concurrent claims do not create duplicate grantedUsers entries (Promise.all)', async () => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}concurrent-claims`, '# body', GRANT_RESTRICTED);

      const responses = await Promise.all(Array.from({ length: 5 }, () => claim(claimantToken, page._id)));
      expect(responses.every((r) => r.status === 200)).toBe(true);

      const ids = await grantedUsersOf(page._id);
      expect(ids.filter((id) => id === claimantId)).toHaveLength(1);
    });
  });

  describe('deleted / redirect-stub / rename interactions', () => {
    it('does not grant access to a deleted GRANT_RESTRICTED page', async () => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}deleted`, '# body', GRANT_RESTRICTED);
      const delRes = await request(app).delete('/api/pages').set(authHeaders(ownerToken)).set('Idempotency-Key', idempotencyKey()).send({ page_id: page._id });
      expect(delRes.status).toBe(200);

      const res = await claim(claimantToken, page._id);
      expect(res.status).toBe(403);
      expect(await grantedUsersOf(page._id)).not.toContain(claimantId);
    });

    it('a redirect stub left behind by a rename resolves as a public pass-through, not an invite target', async () => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}rename-source`, '# body', GRANT_RESTRICTED);
      const renameRes = await request(app)
        .post('/api/pages/rename')
        .set(authHeaders(ownerToken))
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: page._id, new_path: `${PATH_PREFIX}rename-dest`, create_redirect: true });
      expect(renameRes.status).toBe(200);

      const Page = crowi.model('Page');
      const stub = await Page.findOne({ path: `${PATH_PREFIX}rename-source` }).lean();
      expect(stub).not.toBeNull();
      expect(stub?.redirectTo).toBe(`${PATH_PREFIX}rename-dest`);

      const res = await claim(claimantToken, (stub?._id as { toString(): string }).toString());
      expect(res.status).toBe(200);
      expect(res.body.granted).toBe(false);
    });

    it('claiming the SAME _id after a plain rename (no redirect stub) still grants access — the shared link survives the rename', async () => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}renamed-source`, '# body', GRANT_RESTRICTED);
      const renameRes = await request(app)
        .post('/api/pages/rename')
        .set(authHeaders(ownerToken))
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: page._id, new_path: `${PATH_PREFIX}renamed-dest` });
      expect(renameRes.status).toBe(200);

      const res = await claim(claimantToken, page._id);
      expect(res.status).toBe(200);
      expect(res.body.granted).toBe(true);
    });
  });

  describe('scope / web-session boundaries (RFC-0010)', () => {
    it('403 INSUFFICIENT_SCOPE for a pages:read-only OAuth token', async () => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}scope-oauth-read`, '# body', GRANT_RESTRICTED);
      const scoped = await createTestUser({ name: 'Link Access Scope Read', username: 'linkAccessScopeRead', email: 'link-access-scope-read@example.com' });
      const oauthToken = createJwtUtil(crowi).signOauthAccessToken({
        apiCredentialVersion: 1,
        user: scoped.user,
        scopes: ['pages:read'],
        clientId: 'crowi-cli',
      });

      const res = await claim(oauthToken, page._id);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('INSUFFICIENT_SCOPE');
      expect(await grantedUsersOf(page._id)).not.toContain(scoped.user._id.toString());
    });

    it('403 PAGE_NOT_GRANTED (web-session-only) for a pages:write OAuth token, even though scope is satisfied', async () => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}scope-oauth-write`, '# body', GRANT_RESTRICTED);
      const scoped = await createTestUser({ name: 'Link Access Scope Write', username: 'linkAccessScopeWrite', email: 'link-access-scope-write@example.com' });
      const oauthToken = createJwtUtil(crowi).signOauthAccessToken({
        apiCredentialVersion: 1,
        user: scoped.user,
        scopes: ['pages:write'],
        clientId: 'crowi-cli',
      });

      const res = await claim(oauthToken, page._id);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('PAGE_NOT_GRANTED');
      expect(await grantedUsersOf(page._id)).not.toContain(scoped.user._id.toString());
    });

    it('403 PAGE_NOT_GRANTED (web-session-only) for a pages:write PAT', async () => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}scope-pat-write`, '# body', GRANT_RESTRICTED);
      const scoped = await createTestUser({ name: 'Link Access Scope PAT', username: 'linkAccessScopePat', email: 'link-access-scope-pat@example.com' });
      const created = await request(app)
        .post('/api/me/access-tokens')
        .set(authHeaders(scoped.accessToken))
        .send({ name: 'link-access-pat', scopes: ['pages:write'] });
      expect(created.status).toBe(201);
      const patToken = created.body.token as string;

      const res = await claim(patToken, page._id);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('PAGE_NOT_GRANTED');
      expect(await grantedUsersOf(page._id)).not.toContain(scoped.user._id.toString());
    });

    it("30 rejected non-web (OAuth) requests do not consume the same user's web rate-limit bucket", async () => {
      // Dedicated fresh user: this test intentionally drives the limiter's
      // per-user bucket near its budget, so it must not share an identity
      // with any other test in this file.
      const bucketUser = await createTestUser({
        name: 'Link Access Bucket Isolation',
        username: 'linkAccessBucketIsolation',
        email: 'link-access-bucket-isolation@example.com',
      });
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}bucket-isolation`, '# body', GRANT_RESTRICTED);
      const oauthToken = createJwtUtil(crowi).signOauthAccessToken({
        apiCredentialVersion: 1,
        user: bucketUser.user,
        scopes: ['pages:write'],
        clientId: 'crowi-cli',
      });

      // Limit is 30/min/user. The web-session guard runs BEFORE the rate
      // limiter (registration order), so these 30 non-web rejections must
      // never reach — let alone count against — the limiter.
      const rejections = await Promise.all(Array.from({ length: 30 }, () => claim(oauthToken, page._id)));
      expect(rejections.every((r) => r.status === 403)).toBe(true);

      // The SAME user's real web session must still be processed normally
      // (200, not 429) right after.
      const webRes = await claim(bucketUser.accessToken, page._id);
      expect(webRes.status).toBe(200);
      expect(webRes.body.granted).toBe(true);
    });
  });

  describe('rate limiting (30 req/min/user)', () => {
    it('429s with Retry-After once the per-user budget is exceeded; a different user is unaffected', async () => {
      // Dedicated fresh user: this test intentionally exhausts the
      // limiter's per-user bucket, so it must not share an identity with
      // any other test in this file (would make later assertions flaky).
      const rateLimitedUser = await createTestUser({
        name: 'Link Access Rate Limited',
        username: 'linkAccessRateLimited',
        email: 'link-access-rate-limited@example.com',
      });
      const otherUser = await createTestUser({
        name: 'Link Access Rate Other',
        username: 'linkAccessRateOther',
        email: 'link-access-rate-other@example.com',
      });
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}rate-limit`, '# body', GRANT_RESTRICTED);

      // 2*budget+1 concurrent requests span at most two fixed windows —
      // by pigeonhole, one window receives >30 hits wherever the window
      // boundary falls (same technique — and the same flakiness rationale
      // — as autocomplete.test.ts's rate-limit test).
      const responses = await Promise.all(Array.from({ length: 61 }, () => claim(rateLimitedUser.accessToken, page._id)));
      expect(responses.every((r) => r.status === 200 || r.status === 429)).toBe(true);

      const limited = responses.find((r) => r.status === 429);
      expect(limited).toBeDefined();
      expect(limited?.body.error).toBe('rate_limited');
      expect(typeof limited?.body.retryAfterSeconds).toBe('number');
      expect(limited?.headers['retry-after']).toBeDefined();

      const otherRes = await claim(otherUser.accessToken, page._id);
      expect(otherRes.status).toBe(200);
    });
  });

  describe('search reindex integration (indexPageInSearchById)', () => {
    it('reindexes the page (with the new grantee reflected) only when a write actually happens', async () => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}reindex-on-grant`, '# body', GRANT_RESTRICTED);
      const driver = buildMockSearchDriver();

      await withMockSearchDriver(driver, async () => {
        const res = await claim(claimantToken, page._id);
        expect(res.status).toBe(200);
        expect(res.body.granted).toBe(true);

        // The reindex is a `crowi.trackSideEffect`-tracked fire-and-forget
        // (not awaited by the handler before it responds) — drain it
        // WHILE the mock driver is still swapped in, otherwise the real
        // index write could land after `withMockSearchDriver` restores the
        // original driver and be lost to this assertion.
        await crowi.drainSideEffects();
      });

      expect(driver.indexed).toHaveLength(1);
      expect(driver.indexed[0]?.meta?.granted_users).toContain(claimantId);
    });

    it('does not reindex on a no-op pass-through (public page)', async () => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}no-reindex-public`, '# body', GRANT_PUBLIC);
      const driver = buildMockSearchDriver();

      await withMockSearchDriver(driver, async () => {
        const res = await claim(claimantToken, page._id);
        expect(res.status).toBe(200);
        expect(res.body.granted).toBe(false);

        await crowi.drainSideEffects();
      });

      expect(driver.indexed).toHaveLength(0);
    });

    it('does not trigger backlink registration (no page event / write amplification)', async () => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}no-event-amplification`, '# body', GRANT_RESTRICTED);
      const Backlink = crowi.model('Backlink');
      const backlinkSpy = jest.spyOn(Backlink, 'createBySavedPage');

      try {
        const res = await claim(claimantToken, page._id);
        expect(res.status).toBe(200);
        expect(res.body.granted).toBe(true);

        await crowi.drainSideEffects();
        expect(backlinkSpy).not.toHaveBeenCalled();
      } finally {
        backlinkSpy.mockRestore();
      }
    });

    it('still returns 200 (granted: true) even if the search reindex helper itself throws', async () => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}reindex-throws`, '# body', GRANT_RESTRICTED);
      const throwingDriver: SearchDriver = {
        async index() {
          throw new Error('search cluster down');
        },
        async remove() {},
        async query() {
          return { total: 0, hits: [] };
        },
      };

      await withMockSearchDriver(throwingDriver, async () => {
        const res = await claim(claimantToken, page._id);
        expect(res.status).toBe(200);
        expect(res.body.granted).toBe(true);
      });
    });
  });

  describe('list visibility (GET /pages/list)', () => {
    it('a claimed GRANT_RESTRICTED page is invisible before the claim and visible after', async () => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}list-visibility`, '# body', GRANT_RESTRICTED);
      const viewer = await createTestUser({
        name: 'Link Access List Visibility',
        username: 'linkAccessListVisibility',
        email: 'link-access-list-visibility@example.com',
      });

      const before = await request(app).get('/api/pages/list').query({ path: '/' }).set(authHeaders(viewer.accessToken));
      expect(before.status).toBe(200);
      expect((before.body.pages as { _id: string }[]).map((p) => p._id)).not.toContain(page._id);

      const claimRes = await claim(viewer.accessToken, page._id);
      expect(claimRes.status).toBe(200);

      const after = await request(app).get('/api/pages/list').query({ path: '/' }).set(authHeaders(viewer.accessToken));
      expect(after.status).toBe(200);
      expect((after.body.pages as { _id: string }[]).map((p) => p._id)).toContain(page._id);
    });
  });

  describe('setPageGrant reindex symmetry (§6)', () => {
    it('reindexes the page after a grant reset, reflecting the post-reset grantedUsers (link-invited co-editor drops out of ES)', async () => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}grant-reset-reindex`, '# body', GRANT_RESTRICTED);
      const claimRes = await claim(claimantToken, page._id);
      expect(claimRes.body.granted).toBe(true);

      const driver = buildMockSearchDriver();
      await withMockSearchDriver(driver, async () => {
        const res = await request(app).put('/api/pages/grant').set(authHeaders(ownerToken)).send({ page_id: page._id, grant: GRANT_OWNER });
        expect(res.status).toBe(200);

        // Drain the tracked fire-and-forget reindex while the mock driver
        // is still swapped in (see the comment in the claim-endpoint
        // reindex test above).
        await crowi.drainSideEffects();
      });

      expect(driver.indexed.length).toBeGreaterThanOrEqual(1);
      const last = driver.indexed[driver.indexed.length - 1];
      expect(last?.meta?.granted_users).not.toContain(claimantId);
      expect(last?.meta?.granted_users).toContain(ownerId);
    });
  });

  describe('soft-delete ES remove', () => {
    it('removes the page from the search index on soft-delete', async () => {
      const page = await createPageViaApi(ownerToken, `${PATH_PREFIX}soft-delete-remove`, '# body', GRANT_PUBLIC);
      const driver = buildMockSearchDriver();

      await withMockSearchDriver(driver, async () => {
        const res = await request(app).delete('/api/pages').set(authHeaders(ownerToken)).set('Idempotency-Key', idempotencyKey()).send({ page_id: page._id });
        expect(res.status).toBe(200);

        // Drain the tracked fire-and-forget reindex while the mock driver
        // is still swapped in (see the comment in the claim-endpoint
        // reindex test above).
        await crowi.drainSideEffects();
      });

      expect(driver.removed).toContain(page._id);
    });
  });
});

describe('Routes /api/pages/children (Hono listPageChildren — depth)', () => {
  const PATH_PREFIX = '/hono-page-children-depth-test/';
  const MONTH = `${PATH_PREFIX}2026/08`;
  let accessToken: string;

  beforeAll(async () => {
    ({ accessToken } = await createTestUser({
      name: 'ChildrenDepth Test',
      username: 'childrenDepthTester',
      email: 'children-depth-tester@example.com',
    }));
    await createPageViaApi(accessToken, `${MONTH}/03/spec`, '# spec');
    await createPageViaApi(accessToken, `${MONTH}/07/report`, '# report');
  });

  afterAll(async () => {
    await cleanupPathPrefix(PATH_PREFIX);
  });

  const childPaths = (body: { children: Array<{ path: string }> }) => body.children.map((child) => child.path);

  it('returns immediate children only when depth is omitted', async () => {
    const res = await request(app).get('/api/pages/children').set(authHeaders(accessToken)).query({ path: MONTH });
    expect(res.status).toBe(200);
    expect(childPaths(res.body)).toEqual([`${MONTH}/03/`, `${MONTH}/07/`]);
  });

  // `depth` crosses the wire as a string, so the contract coerces it; a
  // regression here would either 400 or silently fall back to depth 1.
  it('returns two levels, depth-first, when depth=2', async () => {
    const res = await request(app).get('/api/pages/children').set(authHeaders(accessToken)).query({ path: MONTH, depth: 2 });
    expect(res.status).toBe(200);
    expect(childPaths(res.body)).toEqual([`${MONTH}/03/`, `${MONTH}/03/spec/`, `${MONTH}/07/`, `${MONTH}/07/report/`]);
  });

  it('rejects a depth beyond what the sidebar asks for', async () => {
    const res = await request(app).get('/api/pages/children').set(authHeaders(accessToken)).query({ path: MONTH, depth: 5 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('Routes /api/pages/children (Hono listPageChildren — contract and stored legacy values)', () => {
  const PATH_PREFIX = '/hono-page-children-legacy-test/';
  let accessToken: string;
  let userId: string;
  let userDoc: { _id: Types.ObjectId; email: string };

  beforeAll(async () => {
    const seeded = await createTestUser({ name: 'ChildrenLegacy Test', username: 'childrenLegacyTester', email: 'children-legacy-tester@example.com' });
    accessToken = seeded.accessToken;
    userId = seeded.user._id.toString();
    userDoc = { _id: seeded.user._id, email: 'children-legacy-tester@example.com' };
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await cleanupPathPrefix(PATH_PREFIX);
  });

  const children = (query: Record<string, unknown>, token = accessToken) => request(app).get('/api/pages/children').set(authHeaders(token)).query(query);
  /** A stored row with only the fields the read filter and the sidebar use, so an unusual stored value can be set without a model cast. */
  const store = (path: string, fields: Record<string, unknown> = {}) =>
    crowi.model('Page').collection.insertOne({
      path,
      status: 'published',
      grant: 1,
      redirectTo: null,
      creator: new Types.ObjectId(userId),
      lastUpdateUser: new Types.ObjectId(userId),
      updatedAt: new Date('2026-03-04T05:06:07Z'),
      ...fields,
    });
  const without = (field: string) => ({ [field]: undefined });
  const userFinds = (records: ReturnType<typeof captureQueries>['records']) =>
    records.filter((record) => record.model === 'User' && record.op === 'find' && '_id' in record.filter);

  it('answers 401 without a token, 403 for an OAuth token without pages:read, and the same tree for one with it', async () => {
    await store(`${PATH_PREFIX}c1/leaf`);
    expect((await request(app).get('/api/pages/children').query({ path: PATH_PREFIX })).status).toBe(401);
    const util = createJwtUtil(crowi);
    expect(
      (
        await children(
          { path: PATH_PREFIX },
          util.signOauthAccessToken({ apiCredentialVersion: 1, user: userDoc, scopes: ['attachments:read'], clientId: 'crowi-cli' }),
        )
      ).status,
    ).toBe(403);
    const allowed = await children(
      { path: PATH_PREFIX },
      util.signOauthAccessToken({ apiCredentialVersion: 1, user: userDoc, scopes: ['pages:read'], clientId: 'crowi-cli' }),
    );
    expect(allowed.status).toBe(200);
    expect(allowed.body.children.map((child: { path: string }) => child.path)).toEqual([`${PATH_PREFIX}c1/`]);
  });

  it('answers an empty tree for a path with nothing readable and for the root, and a 400 for a depth the contract does not know', async () => {
    const none = await children({ path: `${PATH_PREFIX}nothing-here` });
    expect([none.status, none.body]).toEqual([200, { children: [] }]);
    await store(`${PATH_PREFIX}root-check/x`);
    const root = await children({ path: '/' });
    expect(root.status).toBe(200);
    expect(root.body.children.some((child: { path: string }) => child.path === PATH_PREFIX)).toBe(true);
    expect((await children({ path: PATH_PREFIX, depth: 0 })).status).toBe(400);
  });

  it('keeps every node and every count when the stored last editors are missing, null or empty, and shows the editor of a valid one', async () => {
    await store(`${PATH_PREFIX}ed/missing`, without('lastUpdateUser'));
    await store(`${PATH_PREFIX}ed/null`, { lastUpdateUser: null });
    await store(`${PATH_PREFIX}ed/empty`, { lastUpdateUser: '' });
    await store(`${PATH_PREFIX}ed/valid`);
    const capture = captureQueries();
    let res: Awaited<ReturnType<typeof children>>;
    try {
      res = await children({ path: `${PATH_PREFIX}ed` });
    } finally {
      capture.restore();
    }
    expect(res.status).toBe(200);
    const byName = Object.fromEntries(res.body.children.map((child: { segment: string }) => [child.segment, child]));
    expect(Object.keys(byName).sort()).toEqual(['empty', 'missing', 'null', 'valid']);
    for (const name of ['missing', 'null', 'empty'])
      expect({ name, updater: byName[name].updater, at: byName[name].lastUpdatedAt }).toEqual({ name, updater: null, at: '2026-03-04T05:06:07.000Z' });
    expect(byName.valid.updater).toMatchObject({ id: userId, username: 'childrenLegacyTester' });
    // One lookup, for the one valid id only.
    const lookups = userFinds(capture.records);
    expect(lookups).toHaveLength(1);
    expect(JSON.stringify(lookups[0].filter)).toContain(userId);
    expect(JSON.stringify(lookups[0].filter)).not.toContain('""');
  });

  it('looks no editor up when every representative has none', async () => {
    await store(`${PATH_PREFIX}none/missing`, without('lastUpdateUser'));
    await store(`${PATH_PREFIX}none/null`, { lastUpdateUser: null });
    await store(`${PATH_PREFIX}none/empty`, { lastUpdateUser: '' });
    const capture = captureQueries();
    let res: Awaited<ReturnType<typeof children>>;
    try {
      res = await children({ path: `${PATH_PREFIX}none` });
    } finally {
      capture.restore();
    }
    expect(res.body.children).toHaveLength(3);
    expect(res.body.children.every((child: { updater: unknown }) => child.updater === null)).toBe(true);
    expect(userFinds(capture.records)).toHaveLength(0);
  });

  it('does not read the stored editor of a row that is not the representative: a bad value in a portal, a deeper page or a malformed path changes nothing', async () => {
    await store(`${PATH_PREFIX}rep/page`);
    await store(`${PATH_PREFIX}rep/page/`, { lastUpdateUser: 'not-an-object-id' });
    await store(`${PATH_PREFIX}rep/page/deeper`, { lastUpdateUser: 123 });
    await store(`${PATH_PREFIX}rep/page//malformed`, { lastUpdateUser: 'also-not-an-id' });
    const res = await children({ path: `${PATH_PREFIX}rep` });
    expect(res.status).toBe(200);
    expect(res.body.children).toHaveLength(1);
    expect(res.body.children[0]).toMatchObject({ isPage: true, hasPortal: true, count: 1, updater: { id: userId } });
  });

  it('answers the empty tree, as before, when the representative editor is a value that is no ObjectId', async () => {
    await store(`${PATH_PREFIX}bad/page`, { lastUpdateUser: 'not-an-object-id' });
    const res = await children({ path: `${PATH_PREFIX}bad` });
    expect([res.status, res.body]).toEqual([200, { children: [] }]);
  });

  it('writes the representative time as before from a stored string, and shows no time for an empty one', async () => {
    await store(`${PATH_PREFIX}time/iso`, { updatedAt: '2026-02-03T04:05:06.000Z' });
    await store(`${PATH_PREFIX}time/plain`, { updatedAt: 'tuesday' });
    await store(`${PATH_PREFIX}time/empty`, { updatedAt: '' });
    await store(`${PATH_PREFIX}time/missing`, without('updatedAt'));
    const res = await children({ path: `${PATH_PREFIX}time` });
    expect(res.status).toBe(200);
    expect(
      Object.fromEntries(res.body.children.map((child: { segment: string; lastUpdatedAt: string | null }) => [child.segment, child.lastUpdatedAt])),
    ).toEqual({
      iso: '2026-02-03T04:05:06.000Z',
      plain: 'tuesday',
      empty: null,
      missing: null,
    });
  });

  it('answers the empty tree, as before, when a portal or deeper page that competes for the representative stored its time as a string', async () => {
    await store(`${PATH_PREFIX}cmp/folder/`, { updatedAt: '2026-02-03T04:05:06.000Z' });
    await store(`${PATH_PREFIX}cmp/folder/page`);
    const res = await children({ path: `${PATH_PREFIX}cmp` });
    expect([res.status, res.body]).toEqual([200, { children: [] }]);
    // A page of its own at the node is the representative and takes no part in the comparison.
    await store(`${PATH_PREFIX}cmp2/node`, { updatedAt: '2026-02-03T04:05:06.000Z' });
    await store(`${PATH_PREFIX}cmp2/node/page`);
    const own = await children({ path: `${PATH_PREFIX}cmp2` });
    expect(own.body.children[0]).toMatchObject({ segment: 'node', lastUpdatedAt: '2026-02-03T04:05:06.000Z' });
  });
});

describe('Routes /api/pages (a Page that vanishes or a write that loses its answer, RFC-0026)', () => {
  const PATH_PREFIX = '/hono-page-target-missing-test/';
  let Page;
  let Revision;
  let accessToken: string;

  beforeAll(async () => {
    Page = crowi.model('Page');
    Revision = crowi.model('Revision');
    ({ accessToken } = await createTestUser({ name: 'TargetMissing Test', username: 'targetMissingTester', email: 'target-missing-tester@example.com' }));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await cleanupPathPrefix(PATH_PREFIX);
  });

  const expectSanitized = (res: { body: unknown }, ids: string[]) => {
    const text = JSON.stringify(res.body);
    for (const secret of [...ids, '_id', '$set', 'filter', 'matchedCount', 'MongoServerError'])
      expect({ secret, leaked: text.includes(secret) }).toEqual({ secret, leaked: false });
  };

  it('maps deletion after the base was read to four hundred PAGE_UPDATE_FAILED with the fixed retry message, without exposing ids filters or commands', async () => {
    const page = await createPageViaApi(accessToken, `${PATH_PREFIX}update`, '# v1');
    deletePageRowAfterPrepareRevision(crowi, (target) => String(target._id) === page._id);

    const res = await request(app).put('/api/pages').set(authHeaders(accessToken)).send({ page_id: page._id, body: '# v2' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'PAGE_UPDATE_FAILED',
      message: 'The page was changed while this request was being applied. Reload the page and try again.',
    });
    expectSanitized(res, [page._id, page.path]);
    expect(await Page.countDocuments({ path: page.path })).toBe(0);
  });

  it('judges a driver failure of the pointer update from the primary and maps the unmoved pointer to four hundred PAGE_UPDATE_FAILED without any driver text in the body', async () => {
    const page = await createPageViaApi(accessToken, `${PATH_PREFIX}driver-failure`, '# v1');
    const failing = failNativeCalls('pages', 'updateOne', newDriverFailure());
    const res = await request(app).put('/api/pages').set(authHeaders(accessToken)).send({ page_id: page._id, body: '# v2' });
    failing.restore();

    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'PAGE_UPDATE_FAILED',
      message: 'The page was changed while this request was being applied. Reload the page and try again.',
    });
    const text = JSON.stringify(res.body);
    for (const leaked of ['not authorized', 'crowi_test', '0123456789abcdef', 'MongoServerError', page._id]) {
      expect({ leaked, present: text.includes(leaked) }).toEqual({ leaked, present: false });
    }
  });

  describe('a write that loses to another save', () => {
    const put = (body: Record<string, unknown>) => request(app).put('/api/pages').set(authHeaders(accessToken)).send(body);
    // The repair scan gives every Revision left without a place in the history one, as `crowi-admin` does.
    const historyOf = async (pageId: string) => {
      await scanUnsequencedRevisions(crowi, { minAgeMs: 0 });
      const res = await request(app).get(`/api/pages/${pageId}/history`).set(authHeaders(accessToken));
      expect(res.status).toBe(200);
      return res.body.entries.filter((entry: { type: string }) => entry.type === 'content_revision').map((entry: { revisionId: string }) => entry.revisionId);
    };
    const bodiesOf = async (pageId: string) => (await Revision.find({ page: new Types.ObjectId(pageId) }).sort({ _id: 1 })).map((row) => row.body);

    it.each([
      [
        'before its base is checked again',
        (other: () => Promise<void>) => {
          const original = Revision.prepareRevision.bind(Revision);
          jest.spyOn(Revision, 'prepareRevision').mockImplementationOnce((async (...args: unknown[]) => {
            const prepared = await original(...args);
            await other();
            return prepared;
          }) as never);
        },
      ],
      [
        'right before the pointer update',
        (other: () => Promise<void>) => {
          const original = Page.updateOne.bind(Page);
          jest.spyOn(Page, 'updateOne').mockImplementationOnce(((...args: unknown[]) => ({
            exec: async () => {
              await other();
              return original(...args).exec();
            },
          })) as never);
        },
      ],
    ])('leaves no Revision of the refused body when the other save lands %s', async (_when, interrupt) => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}lost-race`, '# v1');
      const before = await historyOf(page._id);
      interrupt(async () => {
        expect((await put({ page_id: page._id, body: '# the other save' })).status).toBe(200);
      });

      const res = await put({ page_id: page._id, body: '# refused' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('PAGE_UPDATE_FAILED');
      expect(await bodiesOf(page._id)).toEqual(['# v1', '# the other save']);
      const current = await Page.findById(page._id).lean();
      expect(await historyOf(page._id)).toEqual([String(current.revision), ...before]);
    });

    it('keeps the Revision when the answer of the pointer update is lost, because the update may have been applied', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}lost-answer`, '# v1');
      const failing = failNativeCalls('pages', 'updateOne', newDriverFailure());
      const res = await put({ page_id: page._id, body: '# unknown' });
      failing.restore();

      expect(res.status).toBe(400);
      expect(await bodiesOf(page._id)).toEqual(['# v1', '# unknown']);
    });
  });

  it('maps deletion after the base was read to four hundred PAGE_REVERT_TO_REVISION_FAILED on revert', async () => {
    const page = await createPageViaApi(accessToken, `${PATH_PREFIX}revert`, '# v1');
    const created = await Page.findById(page._id).lean();
    const target = await Revision.create({
      path: page.path,
      page: new Types.ObjectId(page._id),
      body: '# older body',
      author: created.creator,
      contentType: 'markdown',
    });
    deletePageRowAfterPrepareRevision(crowi, (target) => String(target._id) === page._id);

    const res = await request(app)
      .post('/api/pages/revert-to-revision')
      .set(authHeaders(accessToken))
      .send({ page_id: page._id, revision_id: target._id.toString() });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'PAGE_REVERT_TO_REVISION_FAILED',
      message: 'The page was changed while this request was being applied. Reload the page and try again.',
    });
    expectSanitized(res, [page._id, String(target._id), page.path]);
    expect(await Page.countDocuments({ path: page.path })).toBe(0);
  });

  it('deletes the Page in the real database after the insert and before the seed, maps the seed conflict to four hundred PAGE_CREATE_FAILED and leaves only the orphan Revision', async () => {
    const path = `${PATH_PREFIX}create`;
    deletePageRowAfterPrepareRevision(crowi, (target) => target.path === path);

    const res = await request(app).post('/api/pages').set(authHeaders(accessToken)).send({ path, body: '# created then deleted' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: 'PAGE_CREATE_FAILED', message: 'page write conflict' });
    expectSanitized(res, [path]);
    // The Page is gone, and the Revision that was made durable first is the only trace left.
    expect(await Page.countDocuments({ path })).toBe(0);
    expect(await Revision.countDocuments({ path })).toBe(1);
  });
});

describe('Routes /api/pages/list — read surfaces (RFC-0026)', () => {
  const PATH_PREFIX = '/hono-page-read-surfaces/';
  let Page;
  let accessToken: string;
  let userId: Types.ObjectId;
  let n = 0;
  const mark = () => ({ operationId: new Types.ObjectId(), kind: 'k', fence: 'f', sourceDigestInputs: {} });

  beforeAll(async () => {
    Page = crowi.model('Page');
    const tester = await createTestUser({ name: 'Read Surfaces', username: 'readSurfacesTester', email: 'read-surfaces-tester@example.com' });
    accessToken = tester.accessToken;
    userId = tester.user._id;
  });

  afterEach(async () => {
    setRequestAuthorityForTests(crowi, null);
    jest.restoreAllMocks();
    await cleanupPathPrefix(PATH_PREFIX);
  });

  /** A native Page row, owned by the tester unless `fields` says otherwise. */
  const raw = async (path: string, fields: Record<string, unknown> = {}) => {
    n += 1;
    const _id = new Types.ObjectId();
    await Page.collection.insertOne({
      _id,
      path,
      status: 'published',
      grant: 1,
      creator: userId,
      redirectTo: null,
      updatedAt: new Date(Date.UTC(2032, 0, 1) + n * 1000),
      createdAt: new Date(Date.UTC(2032, 0, 1) + n * 1000),
      ...fields,
    });
    return _id;
  };
  const list = (query: Record<string, string | number | boolean>) =>
    request(app)
      .get('/api/pages/list')
      .set(authHeaders(accessToken))
      .query({ limit: 50, ...query });
  const paths = (res: { body: { pages: { path: string }[] } }) => res.body.pages.map((p) => p.path);

  describe('D-3 の403 / 404 / 500、P-3 のrename / trash / restore / subtree再送', () => {
    describe('D-3: a single-page read answers 404 for a granted marked Page, 403 for a forbidden one marked or not, and 500 when the decision throws', () => {
      it('D-3 の403 / 404 / 500、P-3 のrename / trash / restore / subtree再送', async () => {
        const markedPage = await raw(`${PATH_PREFIX}d3-marked`, { accessPolicyTransition: mark() });
        const forbidden = await raw(`${PATH_PREFIX}d3-forbidden`, { grant: 4, creator: new Types.ObjectId() });
        const forbiddenMarked = await raw(`${PATH_PREFIX}d3-forbidden-marked`, { grant: 4, creator: new Types.ObjectId(), accessPolicyTransition: mark() });
        const readable = await raw(`${PATH_PREFIX}d3-readable`);
        const get = (query: Record<string, string>) => request(app).get('/api/pages').set(authHeaders(accessToken)).query(query);

        for (const query of [{ page_id: String(markedPage) }, { path: `${PATH_PREFIX}d3-marked` }]) {
          const res = await get(query);
          expect({ query, status: res.status, code: res.body.error?.code }).toEqual({ query, status: 404, code: 'PAGE_NOT_FOUND' });
        }
        for (const id of [forbidden, forbiddenMarked]) {
          const res = await get({ page_id: String(id) });
          expect({ id: String(id), status: res.status, code: res.body.error?.code }).toEqual({ id: String(id), status: 403, code: 'PAGE_NOT_GRANTED' });
        }

        const readAdapter = await import('src/service/page-authorization-read');
        jest.spyOn(readAdapter, 'authorizePageRead').mockRejectedValueOnce(new Error('authorization down'));
        const failing = await get({ page_id: String(readable) });
        expect(failing.status).toBe(500);
        expect(failing.body.error.code).toBe('INTERNAL_ERROR');
      });
    });

    describe('P-3: a same-key resend sees through the transition it left behind', () => {
      const PageHistoryOperation = () => crowi.model('PageHistoryOperation');
      const fingerprint = (body: Record<string, unknown>) => createHash('sha256').update(JSON.stringify(body)).digest('hex');
      /** Seeds the operation row of a single-page command and leaves the Page mid-transition, as a crash after entering it would. */
      const crashMidTransition = async (
        pageId: string,
        command: 'rename' | 'trash' | 'restore',
        fields: { fromPath: string; toPath: string; toStatus: string | null; createRedirect: boolean; body: Record<string, unknown> },
      ) => {
        const key = idempotencyKey();
        const operationId = `${command}-p3-${key}`;
        const before = await Page.findById(pageId);
        await PageHistoryOperation().create({
          actor: before.creator,
          command,
          idempotencyKey: key,
          operationId,
          requestFingerprint: fingerprint(fields.body),
          page: pageId,
          fromPath: fields.fromPath,
          toPath: fields.toPath,
          fromStatus: before.status ?? null,
          fromStatusPresent: before.status != null,
          toStatus: fields.toStatus,
          createRedirect: fields.createRedirect,
          source: 'web',
        });
        await Page.updateOne({ _id: pageId }, { $set: { path: fields.toPath, status: 'renaming', historyTransition: { operationId, kind: command } } });
        return key;
      };

      describe('resumes a rename, a trash and a restore that crashed mid-transition', () => {
        it('D-3 の403 / 404 / 500、P-3 のrename / trash / restore / subtree再送', async () => {
          const headers = authHeaders(accessToken);

          const renamed = await createPageViaApi(accessToken, `${PATH_PREFIX}p3-rename`, '# r');
          const renameTo = `${PATH_PREFIX}p3-rename-moved`;
          const renameKey = await crashMidTransition(renamed._id, 'rename', {
            fromPath: renamed.path,
            toPath: renameTo,
            toStatus: 'published',
            createRedirect: false,
            body: { page_id: renamed._id, new_path: renameTo, create_redirect: false },
          });
          const renameRes = await request(app)
            .post('/api/pages/rename')
            .set(headers)
            .set('Idempotency-Key', renameKey)
            .send({ page_id: renamed._id, new_path: renameTo });
          expect({ status: renameRes.status, path: renameRes.body.page?.path }).toEqual({ status: 200, path: renameTo });

          const trashed = await createPageViaApi(accessToken, `${PATH_PREFIX}p3-trash`, '# t');
          const trashTo = Page.getDeletedPageName(trashed.path);
          const trashKey = await crashMidTransition(trashed._id, 'trash', {
            fromPath: trashed.path,
            toPath: trashTo,
            toStatus: 'deleted',
            createRedirect: true,
            body: { page_id: trashed._id, completely: false },
          });
          const trashRes = await request(app).delete('/api/pages').set(headers).set('Idempotency-Key', trashKey).send({ page_id: trashed._id });
          expect({ status: trashRes.status, path: trashRes.body.page?.path }).toEqual({ status: 200, path: trashTo });

          const restored = await createPageViaApi(accessToken, `${PATH_PREFIX}p3-restore`, '# s');
          const deleted = await request(app).delete('/api/pages').set(headers).set('Idempotency-Key', idempotencyKey()).send({ page_id: restored._id });
          await Page.deleteOne({ path: restored.path });
          const restoreKey = await crashMidTransition(restored._id, 'restore', {
            fromPath: deleted.body.page.path,
            toPath: restored.path,
            toStatus: 'published',
            createRedirect: false,
            body: { page_id: restored._id },
          });
          const restoreRes = await request(app).post('/api/pages/revert').set(headers).set('Idempotency-Key', restoreKey).send({ page_id: restored._id });
          expect({ status: restoreRes.status, path: restoreRes.body.page?.path }).toEqual({ status: 200, path: restored.path });
        });
      });

      describe('replays a sealed subtree rename and still answers 404 once the root is forbidden to the caller', () => {
        it('D-3 の403 / 404 / 500、P-3 のrename / trash / restore / subtree再送', async () => {
          const headers = authHeaders(accessToken);
          const root = await createPageViaApi(accessToken, `${PATH_PREFIX}p3-subtree`, '# root');
          const movedTo = `${PATH_PREFIX}p3-subtree-moved`;
          const key = idempotencyKey();
          const creator = (await Page.findById(root._id)).creator;
          await PageHistoryOperation().create({
            actor: creator,
            command: 'subtree_rename',
            idempotencyKey: key,
            operationId: `root-p3-${key}`,
            requestFingerprint: fingerprint({ page_id: root._id, new_path: movedTo, create_redirect: false }),
            memberPageIds: [new Types.ObjectId(root._id)],
            groupOperationId: `group-p3-${key}`,
          });
          const send = () =>
            request(app)
              .post('/api/pages/rename')
              .set(headers)
              .set('Idempotency-Key', key)
              .send({ page_id: root._id, new_path: movedTo, include_descendants: true });

          const otherOwner = new Types.ObjectId();
          await Page.updateOne({ _id: root._id }, { $set: { grant: 4, creator: otherOwner, grantedUsers: [otherOwner] } });
          const denied = await send();
          expect({ status: denied.status, page: denied.body.page }).toEqual({ status: 404, page: undefined });

          expect(await Page.findById(root._id)).toMatchObject({ path: root.path });

          await Page.updateOne({ _id: root._id }, { $set: { grant: 1, creator, grantedUsers: [] } });
          const replayed = await send();
          expect({ status: replayed.status, path: replayed.body.page?.path }).toEqual({ status: 200, path: movedTo });
        });
      });
    });
  });

  describe('D-4(4): a trash or include_deleted listing keeps own drafts and readable trash and never lists a foreign draft', () => {
    it('D-4(4) のroot / path省略 / trash / include_deleted', async () => {
      const base = `${PATH_PREFIX}d44/`;
      await raw(`${base}own-draft`, { status: 'draft' });
      await raw(`${base}foreign-draft`, { status: 'draft', creator: new Types.ObjectId() });
      await raw(`${base}trashed`, { status: 'deleted' });
      await raw(`${base}renaming`, { status: 'renaming' });
      await raw(`${base}live`);
      for (const query of [{ path: base, include_deleted: true }, { include_deleted: true }, { path: '/', include_deleted: true }]) {
        const listed = paths(await list({ ...query, limit: 100 })).filter((p) => p.startsWith(base));
        expect({ query, listed: listed.sort() }).toEqual({ query, listed: [`${base}live`, `${base}own-draft`, `${base}trashed`] });
      }
      const live = paths(await list({ path: base })).sort();
      expect(live).toEqual([`${base}live`, `${base}own-draft`]);
    });
  });

  describe('D-5 表のcreator / root / path分岐とexcludeIds', () => {
    describe('D-5: every branch lists and counts the same readable set, leaving out marked and malformed rows', () => {
      it('D-5 表のcreator / root / path分岐とexcludeIds', async () => {
        const base = `${PATH_PREFIX}d5/`;
        await raw(`${base}live`);
        await raw(`${base}marked`, { accessPolicyTransition: mark() });
        await raw(`${base}decimal`, { grant: new mongo.Decimal128('1') });
        await raw(`${base}creatorless`, { grant: 2, creator: null, grantedUsers: [userId] });
        const byPath = await list({ path: base });
        expect(paths(byPath)).toEqual([`${base}live`]);
        expect(byPath.body.total).toBe(1);

        const byCreator = await list({ user: String(userId) });
        expect(byCreator.body.total).toBe(byCreator.body.pages.length);
        expect(paths(byCreator)).toContain(`${base}live`);
        expect(paths(byCreator)).not.toContain(`${base}marked`);

        const all = await list({ limit: 100 });
        expect(paths(all).filter((p) => p.startsWith(base))).toEqual([`${base}live`]);
      });
    });

    describe('D-5: resolves one viewer for the listing and count, and a second only where a portal is shown', () => {
      it('D-5 表のcreator / root / path分岐とexcludeIds', async () => {
        const readAdapter = await import('src/service/page-authorization-read');
        const scopes = jest.spyOn(readAdapter, 'readPageListScope');
        const viewers = jest.spyOn(readAdapter, 'readViewer');
        const callsFor = async (query: Record<string, string | number | boolean>) => {
          scopes.mockClear();
          viewers.mockClear();
          expect((await list(query)).status).toBe(200);
          return { scopes: scopes.mock.calls.map((call) => call[2]), viewers: viewers.mock.calls.map((call) => call[3]) };
        };
        // A path or the root issues the listing's scope, then derives the portal's from that very scope object.
        const portalShown = async (query: Record<string, string | number | boolean>) => {
          const calls = await callsFor(query);
          expect(calls).toEqual({ scopes: ['live', 'any'], viewers: [] });
          expect(scopes.mock.calls[0][3]).toBeUndefined();
          expect(scopes.mock.calls[1][3]).toBe(await scopes.mock.results[0].value);
        };
        await portalShown({ path: `${PATH_PREFIX}d5-views/` });
        await portalShown({ path: '/' });
        expect(await callsFor({ path: `/trash${PATH_PREFIX}` })).toEqual({ scopes: ['any'], viewers: [] });
        expect(await callsFor({ include_deleted: true })).toEqual({ scopes: ['any'], viewers: [] });
        // The creator listing issues one scope of its own, with no earlier scope to derive from.
        expect(await callsFor({ user: String(userId) })).toEqual({ scopes: ['live'], viewers: [] });
        expect(scopes.mock.calls[0][3]).toBeUndefined();
        expect(await callsFor({ user: String(userId), include_deleted: true })).toEqual({ scopes: ['any'], viewers: [] });
        expect(scopes.mock.calls[0][3]).toBeUndefined();
      });
    });

    describe('a listing by creator answers an unknown user, an empty set, a failed lookup and the Vary header apart', () => {
      it('D-5 creator: a valid unknown id gets the fixed page whatever the limit, a user with nothing gets the ordinary empty page, a failed read is a 500', async () => {
        const readAdapter = await import('src/service/page-authorization-read');
        for (const limit of [10, 0, -1]) {
          const res = await list({ user: String(new Types.ObjectId()), limit, offset: 7 });
          expect({ limit, status: res.status }).toEqual({ limit, status: 200 });
          expect(res.body).toEqual({ pages: [], pager: { prev: null, next: null, offset: 0 }, portalPage: null, total: 0, portalPathOccupied: false });
          expect(Object.hasOwn(res.body, 'contentPage')).toBe(false);
          // Only a user that exists and has been found makes the answer depend on the AST version.
          expect(res.headers.vary ?? '').not.toMatch(/ast/i);
        }

        const other = await createTestUser({
          name: 'Creator Empty',
          username: `creator-empty-${Date.now()}`,
          email: `creator-empty-${Date.now()}@example.test`,
        });
        const empty = await list({ user: String(other.user._id) });
        expect(empty.status).toBe(200);
        expect(empty.body).toMatchObject({
          pages: [],
          total: 0,
          contentPage: null,
          portalPage: null,
          portalPathOccupied: false,
          pager: { prev: null, next: null, offset: 0 },
        });
        expect(empty.headers.vary ?? '').toMatch(/ast/i);

        // An id that is not an ObjectId names no user.
        const malformed = await list({ user: 'not-an-object-id' });
        expect(malformed.status).toBe(200);
        expect(malformed.body).toMatchObject({ pages: [], total: 0, portalPathOccupied: false });
        // A failed scope and a failed lookup are internal errors, with a fixed body.
        jest.spyOn(readAdapter, 'readPageListScope').mockRejectedValueOnce(new Error('authorization down'));
        const denied = await list({ user: String(userId) });
        expect(denied.status).toBe(500);
        expect(JSON.stringify(denied.body)).not.toContain('authorization down');
      });

      it('D-5 creator: a single-row window, an offset past the end and a full last page keep the pager arithmetic', async () => {
        await raw(`${PATH_PREFIX}creator-pager-a`);
        await raw(`${PATH_PREFIX}creator-pager-b`);
        const mine = await list({ user: String(userId), limit: 50 });
        const total = mine.body.total as number;
        expect(total).toBeGreaterThanOrEqual(2);
        const one = await list({ user: String(userId), limit: 1 });
        expect(one.body.pager).toEqual({ prev: null, next: 1, offset: 0 });
        const past = await list({ user: String(userId), limit: 5, offset: total + 100 });
        expect(past.body.pages).toEqual([]);
        expect(past.body.pager).toEqual({ prev: total + 95, next: null, offset: total + 100 });
        const last = await list({ user: String(userId), limit: total, offset: 0 });
        expect(last.body.pager.next).toBeNull();
      });
    });

    describe('D-5: a path listing leaves the portal and content Page out of both the rows and the count', () => {
      it('D-5 表のcreator / root / path分岐とexcludeIds', async () => {
        const portal = `${PATH_PREFIX}d5-exclude/`;
        await createPageViaApi(accessToken, portal, '# portal');
        await createPageViaApi(accessToken, `${portal}child`, '# child');
        const withPortal = await list({ path: portal });
        expect(withPortal.body.portalPage?.path).toBe(portal);
        expect(paths(withPortal)).toEqual([`${portal}child`]);
        expect(withPortal.body.total).toBe(1);

        const contentOnly = `${PATH_PREFIX}d5-content`;
        await createPageViaApi(accessToken, contentOnly, '# content');
        await createPageViaApi(accessToken, `${contentOnly}/child`, '# child');
        const withContent = await list({ path: `${contentOnly}/` });
        expect(withContent.body.contentPage?.path).toBe(contentOnly);
        expect(paths(withContent)).toEqual([`${contentOnly}/child`]);
        expect(withContent.body.total).toBe(1);
      });
    });
  });

  describe('L-6: serves a trashed portal with its body and refuses a revision that belongs to another Page', () => {
    it('L-6 のdeleted portal、revision所有権、body / renderedAstとD-4(6)', async () => {
      const portal = `${PATH_PREFIX}l6/`;
      const created = await createPageViaApi(accessToken, portal, '# portal body');
      await Page.collection.updateOne({ _id: new Types.ObjectId(created._id) }, { $set: { status: 'deleted' } });
      const res = await list({ path: portal });
      expect(res.body.portalPage?._id).toBe(created._id);
      expect(res.body.portalPage?.revision?.body).toBe('# portal body');
      expect(res.body.portalPage?.revision?.renderedAst).toBeDefined();

      const other = await createPageViaApi(accessToken, `${PATH_PREFIX}l6-other`, '# other');
      const foreign = await list({ path: portal, revision_id: other.revision._id });
      expect(foreign.body.portalPage).toBeNull();
      expect(foreign.body.portalPathOccupied).toBe(false);
    });

    describe('D-4(6)の不在時false→rename(create_redirect=true)→旧portal一覧200・portalPage=null・occupied=true→POST400 PAGE_EXISTS、root・対象外・実ページ・deny/pending・catchのfalse、L-6のrevision回帰', () => {
      describe('is true only for a redirect stub the caller may read at the listed path, and false everywhere else', () => {
        it('D-4(6)の不在時false→rename(create_redirect=true)→旧portal一覧200・portalPage=null・occupied=true→POST400 PAGE_EXISTS、root・対象外・実ページ・deny/pending・catchのfalse、L-6のrevision回帰', async () => {
          const stubPath = `${PATH_PREFIX}d46-stub/`;
          await raw(stubPath, { redirectTo: `${PATH_PREFIX}d46-target/` });
          const readable = await list({ path: stubPath });
          expect(readable.status).toBe(200);
          expect(readable.body.portalPage).toBeNull();
          expect(readable.body.portalPathOccupied).toBe(true);

          await raw(`${PATH_PREFIX}d46-hidden/`, { redirectTo: '/x', grant: 4, creator: new Types.ObjectId() });
          await raw(`${PATH_PREFIX}d46-marked/`, { redirectTo: '/x', accessPolicyTransition: mark() });
          await raw(`${PATH_PREFIX}d46-real/`);
          for (const query of [
            { path: `${PATH_PREFIX}d46-absent/` },
            { path: `${PATH_PREFIX}d46-hidden/` },
            { path: `${PATH_PREFIX}d46-marked/` },
            { path: `${PATH_PREFIX}d46-real/` },
            { path: '/' },
            { path: `/trash${PATH_PREFIX}` },
            { user: String(userId) },
            {},
          ]) {
            const res = await list(query);
            expect({ query, occupied: res.body.portalPathOccupied }).toEqual({ query, occupied: false });
          }
        });
      });

      describe('is false when the occupancy check or the whole listing fails', () => {
        it('D-4(6)の不在時false→rename(create_redirect=true)→旧portal一覧200・portalPage=null・occupied=true→POST400 PAGE_EXISTS、root・対象外・実ページ・deny/pending・catchのfalse、L-6のrevision回帰', async () => {
          const stubPath = `${PATH_PREFIX}d46-fail/`;
          await raw(stubPath, { redirectTo: '/x' });
          const readAdapter = await import('src/service/page-authorization-read');
          jest.spyOn(readAdapter, 'authorizePageRead').mockRejectedValueOnce(new Error('authorization down'));
          const occupancyFails = await list({ path: stubPath });
          expect(occupancyFails.status).toBe(200);
          expect(occupancyFails.body.portalPathOccupied).toBe(false);

          jest.spyOn(readAdapter, 'readPageListScope').mockRejectedValueOnce(new Error('authorization down'));
          // A failure of the whole listing is an internal error, never an empty listing that could read as "free".
          const listingFails = await list({ path: stubPath });
          expect(listingFails.status).toBe(500);
          expect(listingFails.body.error.code).toBe('INTERNAL_ERROR');
          expect(listingFails.body.portalPathOccupied).toBeUndefined();
        });
      });

      describe('reports the stub a rename leaves at the old portal, and a create there is refused without touching it', () => {
        it('D-4(6)の不在時false→rename(create_redirect=true)→旧portal一覧200・portalPage=null・occupied=true→POST400 PAGE_EXISTS、root・対象外・実ページ・deny/pending・catchのfalse、L-6のrevision回帰', async () => {
          const oldPortal = `${PATH_PREFIX}d46-old/`;
          const newPortal = `${PATH_PREFIX}d46-new/`;
          const created = await createPageViaApi(accessToken, oldPortal, '# portal');
          expect((await list({ path: oldPortal })).body.portalPathOccupied).toBe(false);

          const renamed = await request(app)
            .post('/api/pages/rename')
            .set(authHeaders(accessToken))
            .set('Idempotency-Key', idempotencyKey())
            .send({ page_id: created._id, new_path: newPortal, create_redirect: true });
          expect(renamed.status).toBe(200);

          const afterRename = await list({ path: oldPortal });
          expect(afterRename.status).toBe(200);
          expect(afterRename.body.portalPage).toBeNull();
          expect(afterRename.body.portalPathOccupied).toBe(true);

          const stubBefore = await Page.collection.findOne({ path: oldPortal });
          const create = await request(app).post('/api/pages').set(authHeaders(accessToken)).send({ path: oldPortal, body: '# over the stub' });
          expect(create.status).toBe(400);
          expect(create.body.error.code).toBe('PAGE_EXISTS');
          expect(await Page.collection.findOne({ path: oldPortal })).toEqual(stubBefore);
        });
      });
    });
  });

  describe('the portal and the content Page follow the listing, not a second point decision', () => {
    it('canonical portal and stripped content follow the list filter when the point decision would deny', async () => {
      const portal = await createPageViaApi(accessToken, `${PATH_PREFIX}pd/`, '# portal');
      await createPageViaApi(accessToken, `${PATH_PREFIX}pd/child`, '# child');
      const content = await createPageViaApi(accessToken, `${PATH_PREFIX}pdc`, '# content');
      await createPageViaApi(accessToken, `${PATH_PREFIX}pdc/child`, '# child');
      const readAdapter = await import('src/service/page-authorization-read');
      const real = readAdapter.authorizePageRead;
      const refused = new Set([portal._id, content._id]);
      const pointDecision = jest
        .spyOn(readAdapter, 'authorizePageRead')
        .mockImplementation(async (c, page, ...rest) => (refused.has(String(page._id)) ? 'deny-hidden' : real(c, page, ...rest)));
      const authorizeLocated = jest.spyOn(Page, 'authorizeLocatedPageRead');

      const withPortal = await list({ path: `${PATH_PREFIX}pd/` });
      expect(withPortal.body.portalPage?._id).toBe(portal._id);
      expect(paths(withPortal)).toEqual([`${PATH_PREFIX}pd/child`]);
      expect(withPortal.body.total).toBe(1);
      const withContent = await list({ path: `${PATH_PREFIX}pdc/` });
      expect(withContent.body.contentPage?._id).toBe(content._id);
      expect(paths(withContent)).toEqual([`${PATH_PREFIX}pdc/child`]);
      expect(withContent.body.total).toBe(1);
      // Neither the point read of a located Page nor the replaced point decision decided what the list showed.
      expect(authorizeLocated).not.toHaveBeenCalled();
      expect(pointDecision.mock.calls.filter(([, page]) => refused.has(String((page as { _id: unknown })._id)))).toEqual([]);
    });

    it('asks the revision authorization for an earlier version, and reads no version once it refuses', async () => {
      const created = await createPageViaApi(accessToken, `${PATH_PREFIX}rv/`, 'first');
      const updated = await request(app)
        .put('/api/pages')
        .set(authHeaders(accessToken))
        .send({ page_id: created._id, body: 'second', revision_id: created.revision._id });
      expect(updated.status).toBe(200);
      const readAdapter = await import('src/service/page-authorization-read');
      const reachability = await import('src/service/page-access/revision-reachability');
      const authorizeRevision = jest.spyOn(readAdapter, 'authorizeRevisionPage');
      const reachable = jest.spyOn(reachability, 'findReachableRevision');
      const authorizeLocated = jest.spyOn(Page, 'authorizeLocatedPageRead');

      const earlier = await list({ path: `${PATH_PREFIX}rv/`, revision_id: created.revision._id });
      expect(earlier.body.portalPage?.revision?.body).toBe('first');
      expect(authorizeLocated).toHaveBeenCalledTimes(1);
      expect(authorizeRevision).toHaveBeenCalledTimes(1);
      const current = await list({ path: `${PATH_PREFIX}rv/` });
      expect(current.body.portalPage?.revision?.body).toBe('second');
      expect(authorizeLocated).toHaveBeenCalledTimes(1);
      // An id that is no ObjectId shows the current version, as it always did.
      expect((await list({ path: `${PATH_PREFIX}rv/`, revision_id: 'not-an-id' })).body.portalPage?.revision?.body).toBe('second');

      reachable.mockClear();
      authorizeRevision.mockResolvedValueOnce({ decision: 'deny-hidden' });
      const refusedRevision = await list({ path: `${PATH_PREFIX}rv/`, revision_id: created.revision._id });
      expect(refusedRevision.status).toBe(200);
      expect(refusedRevision.body.portalPage).toBeNull();
      expect(reachable).not.toHaveBeenCalled();
    });

    it('answers every listing of a closed Page model: the root, a path with its portal and content page, and a literal prefix', async () => {
      const { getPageWriteBoundaryMode, setPageWriteBoundaryMode } = await import('src/models/page-write-boundary');
      await createPageViaApi(accessToken, `${PATH_PREFIX}cm/`, '# portal');
      await createPageViaApi(accessToken, `${PATH_PREFIX}cm/child`, '# child');
      await createPageViaApi(accessToken, `${PATH_PREFIX}cmc`, '# content');
      await createPageViaApi(accessToken, `${PATH_PREFIX}cmc/child`, '# child');
      const before = getPageWriteBoundaryMode(crowi);
      try {
        setPageWriteBoundaryMode(crowi, 'closed');
        const withPortal = await list({ path: `${PATH_PREFIX}cm/` });
        expect(withPortal.status).toBe(200);
        expect(withPortal.body.portalPage?.revision?.body).toBe('# portal');
        expect(paths(withPortal)).toEqual([`${PATH_PREFIX}cm/child`]);
        const withContent = await list({ path: `${PATH_PREFIX}cmc/` });
        expect(withContent.body.contentPage?.path).toBe(`${PATH_PREFIX}cmc`);
        const root = await list({ path: '/', limit: 5 });
        expect(root.status).toBe(200);
        const prefixed = await list({ path_prefix: `${PATH_PREFIX}cm/` });
        expect(prefixed.status).toBe(200);
        expect(paths(prefixed)).toEqual(expect.arrayContaining([`${PATH_PREFIX}cm/`, `${PATH_PREFIX}cm/child`]));
        expect(prefixed.body.appliedPathPrefix).toBe(`${PATH_PREFIX}cm/`);
      } finally {
        setPageWriteBoundaryMode(crowi, before);
      }
    });

    it('lists everything for limit=0 on a path and on the root, as before', async () => {
      const base = `${PATH_PREFIX}lz/`;
      for (const name of ['a', 'b', 'c']) await createPageViaApi(accessToken, `${base}${name}`, `# ${name}`);
      const pathAll = await list({ path: base, limit: 0 });
      expect(paths(pathAll)).toEqual(expect.arrayContaining([`${base}a`, `${base}b`, `${base}c`]));
      expect(pathAll.body.total).toBe(3);
      expect(pathAll.body.pager.next).toBeNull();
      const rootAll = await list({ path: '/', limit: 0 });
      expect(rootAll.status).toBe(200);
      expect(rootAll.body.pages.length).toBe(rootAll.body.total);
    });
  });

  describe('a failure after the portal was chosen fails the whole listing', () => {
    it('is a fixed 500 when the row of the portal or of the content page cannot be made, with no fallback, list or count', async () => {
      await createPageViaApi(accessToken, `${PATH_PREFIX}rf/`, '# portal');
      await createPageViaApi(accessToken, `${PATH_PREFIX}rf/child`, '# child');
      await createPageViaApi(accessToken, `${PATH_PREFIX}rfc`, '# content');
      await createPageViaApi(accessToken, `${PATH_PREFIX}rfc/child`, '# child');
      const pageResponseModule = await import('src/util/page-response');
      const find = jest.spyOn(Page, 'find');
      const count = jest.spyOn(Page, 'countDocuments');
      for (const path of [`${PATH_PREFIX}rf/`, `${PATH_PREFIX}rfc/`]) {
        find.mockClear();
        count.mockClear();
        jest.spyOn(pageResponseModule, 'toPageViewRowSource').mockImplementationOnce(() => {
          throw new Error('secret row failure');
        });
        const res = await list({ path });
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
        expect(JSON.stringify(res.body)).not.toContain('secret');
        expect(find).not.toHaveBeenCalled();
        expect(count).not.toHaveBeenCalled();
      }
    });

    it('is a fixed 500 when the portal cannot be rendered, and the same listing works again afterwards', async () => {
      await createPageViaApi(accessToken, `${PATH_PREFIX}rr/`, '# portal');
      const pageResponseModule = await import('src/util/page-response');
      jest.spyOn(pageResponseModule, 'computeRevisionRenderArtifactsAsync').mockRejectedValueOnce(new Error('renderer down'));
      const failed = await list({ path: `${PATH_PREFIX}rr/` });
      expect(failed.status).toBe(500);
      expect(failed.body.error.code).toBe('INTERNAL_ERROR');
      expect((await list({ path: `${PATH_PREFIX}rr/` })).status).toBe(200);
    });
  });

  describe('answers identically whether the Page at the path is absent or hidden, and refuses a create at a hidden one, in both authorities', () => {
    it('D-4(6)の同一actor/path/可読周辺ページでhidden Page（実ページ・stub）あり/なしを切り替え、HTTP statusとportal/content/pages/件数/occupiedを含む応答全体のdeep equality、hidden時のPOST400 PAGE_EXISTSと非上書き、両authority', async () => {
      const { publishPolicy, binding, collectionOf, resetNonRootPolicies } = await import('src/test/authorization-fixtures');
      const everyone = (await collectionOf('roles').findOne({ normalizedName: 'everyone' }))?._id as Types.ObjectId;
      const manager = await createTestUser({
        name: 'Read Surfaces Manager',
        username: `readSurfacesManager${n}`,
        email: `read-surfaces-manager-${n}@example.com`,
      });
      const readable = await publishPolicy(crowi, [binding('role', everyone, 'read'), binding('user', manager.user._id, 'manage')]);
      const closed = await publishPolicy(crowi, [binding('user', manager.user._id, 'manage')]);

      for (const authority of ['legacy', 'model'] as const) {
        setRequestAuthorityForTests(crowi, authority === 'model' ? { mode: 'model', version: 1 } : null);
        const target = `${PATH_PREFIX}d46-eq-${authority}/`;
        const neighbour = (suffix: string) => raw(`${target}${suffix}`, { effectiveAccessPolicyId: readable._id, accessGeneration: 1 });
        await neighbour('a');
        await neighbour('b');
        const hiddenFields = { grant: 4, creator: manager.user._id, effectiveAccessPolicyId: closed._id, accessGeneration: 1 };

        const absent = await list({ path: target });
        expect(absent.status).toBe(200);
        expect(absent.body.total).toBe(2);

        const hiddenReal = await raw(target, hiddenFields);
        const withHiddenReal = await list({ path: target });
        const createOverReal = await request(app).post('/api/pages').set(authHeaders(accessToken)).send({ path: target, body: '# over' });
        expect({ authority, status: createOverReal.status, code: createOverReal.body.error?.code }).toEqual({ authority, status: 400, code: 'PAGE_EXISTS' });
        expect((await Page.collection.findOne({ _id: hiddenReal }))?.creator).toEqual(manager.user._id);
        await Page.collection.deleteOne({ _id: hiddenReal });

        await raw(target, { ...hiddenFields, redirectTo: `${PATH_PREFIX}elsewhere` });
        const withHiddenStub = await list({ path: target });

        expect({ authority, status: withHiddenReal.status, body: withHiddenReal.body }).toEqual({ authority, status: absent.status, body: absent.body });
        expect({ authority, status: withHiddenStub.status, body: withHiddenStub.body }).toEqual({ authority, status: absent.status, body: absent.body });
      }
      await resetNonRootPolicies();
    });
  });

  describe('L-3のchild viewer、M-1のrenamePageRoute / renameSubtreeRouteでmarked descendantが列挙されmember failureに現れる', () => {
    describe('L-3: the sidebar children count only the readable live Pages', () => {
      it('L-3のchild viewer、M-1のrenamePageRoute / renameSubtreeRouteでmarked descendantが列挙されmember failureに現れる', async () => {
        const base = `${PATH_PREFIX}l3/`;
        await raw(`${base}seg/live`);
        await raw(`${base}seg/marked`, { accessPolicyTransition: mark() });
        await raw(`${base}seg/trashed`, { status: 'deleted' });
        await raw(`${base}only-hidden/x`, { grant: 4, creator: new Types.ObjectId() });
        const res = await request(app).get('/api/pages/children').set(authHeaders(accessToken)).query({ path: base });
        expect(res.status).toBe(200);
        expect(res.body.children.map((c: { segment: string; count: number }) => [c.segment, c.count])).toEqual([['seg', 1]]);
      });
    });

    describe('M-1: a path-moving command still enumerates marked descendants as members', () => {
      describe('reports a marked descendant as a member failure of a subtree rename, by id and by path, while the rest moves', () => {
        it('L-3のchild viewer、M-1のrenamePageRoute / renameSubtreeRouteでmarked descendantが列挙されmember failureに現れる', async () => {
          const headers = authHeaders(accessToken);
          const byIdFrom = `${PATH_PREFIX}m1-id`;
          const byPathFrom = `${PATH_PREFIX}m1-path/`;
          const { _id: byIdRoot } = await createPageViaApi(accessToken, byIdFrom, '# root');
          const { _id: byIdMarked } = await createPageViaApi(accessToken, `${byIdFrom}/marked`, '# marked');
          await createPageViaApi(accessToken, `${byIdFrom}/sibling`, '# sibling');
          const { _id: byPathMarked } = await createPageViaApi(accessToken, `${byPathFrom}marked`, '# marked');
          await createPageViaApi(accessToken, `${byPathFrom}sibling`, '# sibling');
          await Page.collection.updateMany(
            { _id: { $in: [new Types.ObjectId(byIdMarked), new Types.ObjectId(byPathMarked)] } },
            { $set: { accessPolicyTransition: mark() } },
          );

          const byId = await request(app)
            .post('/api/pages/rename')
            .set(headers)
            .set('Idempotency-Key', idempotencyKey())
            .send({ page_id: byIdRoot, new_path: `${PATH_PREFIX}m1-id-moved`, include_descendants: true });
          const byPath = await request(app)
            .post('/api/pages/rename-subtree')
            .set(headers)
            .set('Idempotency-Key', idempotencyKey())
            .send({ old_path: byPathFrom, new_path: `${PATH_PREFIX}m1-path-moved/` });

          for (const [label, res, markedPath] of [
            ['by id', byId, `${byIdFrom}/marked`],
            ['by path', byPath, `${byPathFrom}marked`],
          ] as const) {
            expect({ label, status: res.status, code: res.body.error?.code, partial: res.body.error?.partial }).toEqual({
              label,
              status: 400,
              code: 'PAGE_RENAME_TREE_FAILED',
              partial: true,
            });
            expect(res.body.error.message).toContain(markedPath);
            expect(await Page.findOne({ path: markedPath })).not.toBeNull();
          }
          expect(await Page.findOne({ path: `${PATH_PREFIX}m1-id-moved/sibling`, redirectTo: null })).not.toBeNull();
          expect(await Page.findOne({ path: `${PATH_PREFIX}m1-path-moved/sibling`, redirectTo: null })).not.toBeNull();
        });
      });
    });
  });
});

describe('Routes /api/pages — mutation levels (RFC-0026 mutation leaf)', () => {
  const PATH_PREFIX = '/hono-page-mutation-levels/';
  let Page;
  let Revision;
  let PageHistoryEvent;
  let owner: { _id: Types.ObjectId };
  let ownerToken: string;
  let other: { _id: Types.ObjectId };
  let otherToken: string;
  let n = 0;
  const nextPath = (label: string) => `${PATH_PREFIX}${label}-${(n += 1)}`;
  const pages = () => crowi.model('Page').collection;
  const operationsCollection = () => crowi.model('Page').db.collection('authorizationoperations');

  beforeAll(async () => {
    Page = crowi.model('Page');
    Revision = crowi.model('Revision');
    PageHistoryEvent = crowi.model('PageHistoryEvent');
    const a = await createTestUser({ name: 'Levels Owner', username: 'levelsOwner', email: 'levels-owner@example.com' });
    const b = await createTestUser({ name: 'Levels Other', username: 'levelsOther', email: 'levels-other@example.com' });
    owner = a.user;
    ownerToken = a.accessToken;
    other = b.user;
    otherToken = b.accessToken;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await resetArmsForTest();
    await cleanupPathPrefix(PATH_PREFIX);
  });

  const put = (token: string, payload: Record<string, unknown>, headers: Record<string, string> = {}) =>
    request(app).put('/api/pages').set(authHeaders(token)).set(headers).send(payload);
  const putGrant = (token: string, pageId: string, grant: number) =>
    request(app).put('/api/pages/grant').set(authHeaders(token)).send({ page_id: pageId, grant });
  const claim = async (token: string, pageId: string) =>
    request(app)
      .post('/api/pages/link-access')
      .set(authHeaders(token))
      .send({ page_id: pageId, access: await accessKeyFor(crowi, pageId) });
  const rowOf = (id: string | Types.ObjectId) => pages().findOne({ _id: new Types.ObjectId(String(id)) });
  const revisionCount = (id: string | Types.ObjectId) => Revision.countDocuments({ page: new Types.ObjectId(String(id)) });

  describe('M-1〜M-4/M-7/M-9 の route 宣言、権限拒否時 writeゼロ、read-only reentryとmatching operation再開', () => {
    it('refuses every mutation route to an actor without the level and writes nothing, keeps read routes at read, and replays a matching operation', async () => {
      const created = await createPageViaApi(ownerToken, nextPath('denied'), '# private', 4);
      const before = await rowOf(created._id);
      const revisions = await revisionCount(created._id);
      const revisionId = String(before?.revision);
      const attempts = [
        ['update (M-1)', () => put(otherToken, { page_id: created._id, body: '# stolen' })],
        [
          'revert (M-1)',
          () => request(app).post('/api/pages/revert-to-revision').set(authHeaders(otherToken)).send({ page_id: created._id, revision_id: revisionId }),
        ],
        ['grant (M-3)', () => putGrant(otherToken, created._id, 1)],
        [
          'delete (M-4)',
          () => request(app).delete('/api/pages').set(authHeaders(otherToken)).set('Idempotency-Key', idempotencyKey()).send({ page_id: created._id }),
        ],
        [
          'rename (M-4)',
          () =>
            request(app)
              .post('/api/pages/rename')
              .set(authHeaders(otherToken))
              .set('Idempotency-Key', idempotencyKey())
              .send({ page_id: created._id, new_path: nextPath('stolen') }),
        ],
        ['seen (M-7)', () => request(app).post('/api/pages/seen').set(authHeaders(otherToken)).send({ page_id: created._id })],
        ['like (M-7)', () => request(app).post('/api/pages/like').set(authHeaders(otherToken)).send({ page_id: created._id })],
        ['link-access (M-9)', () => claim(otherToken, created._id)],
      ] as const;
      for (const [label, attempt] of attempts) {
        const res = await attempt();
        expect({ label, refused: res.status === 404 || res.status === 403 }).toEqual({ label, refused: true });
      }
      const after = await rowOf(created._id);
      expect({
        grant: after?.grant,
        grantedUsers: after?.grantedUsers?.map(String),
        revision: String(after?.revision),
        path: after?.path,
        status: after?.status,
      }).toEqual({
        grant: before?.grant,
        grantedUsers: before?.grantedUsers?.map(String),
        revision: revisionId,
        path: before?.path,
        status: before?.status,
      });
      expect(await revisionCount(created._id)).toBe(revisions);

      // The owner's rename replays under the same key: the accepted operation is continued, not decided again.
      const key = idempotencyKey();
      const target = nextPath('renamed');
      const send = () =>
        request(app).post('/api/pages/rename').set(authHeaders(ownerToken)).set('Idempotency-Key', key).send({ page_id: created._id, new_path: target });
      const first = await send();
      expect(first.status).toBe(200);
      const replay = await send();
      expect(replay.status).toBe(200);
      expect(replay.body.page.path).toBe(target);
    });
  });

  describe('W-1a: handler が R0 を読んだ後に別 writer が R1 commit→begin が R1 を固定→revision_id=R0 は409かつ write/effectゼロ、header不正よりconflict優先、revision_id省略の base CAS', () => {
    it('answers a stale revision_id with 409 before anything else, writes nothing, and pins the base when revision_id is omitted', async () => {
      const created = await createPageViaApi(ownerToken, nextPath('lock'), '# r0');
      const r0 = String((await rowOf(created._id))?.revision);
      expect((await put(ownerToken, { page_id: created._id, body: '# r1' })).status).toBe(200);
      const r1 = String((await rowOf(created._id))?.revision);
      const revisions = await revisionCount(created._id);
      const emitted: unknown[] = [];
      const listener = (page: unknown) => emitted.push(page);
      crowi.event('Page').on('update', listener);
      try {
        const stale = await put(ownerToken, { page_id: created._id, body: '# from r0', revision_id: r0 });
        expect(stale.status).toBe(409);
        expect(stale.body.error.code).toBe('PAGE_REVISION_ERROR');
        // The lock is compared before the content-type header is even validated.
        const both = await put(ownerToken, { page_id: created._id, body: '# from r0', revision_id: r0 }, { 'X-Crowi-Page-Content-Type': 'Markdown' });
        expect(both.status).toBe(409);
      } finally {
        crowi.event('Page').off('update', listener);
      }
      expect(emitted).toEqual([]);
      expect(String((await rowOf(created._id))?.revision)).toBe(r1);
      expect(await revisionCount(created._id)).toBe(revisions);

      // Without revision_id the write is still pinned to the base the attempt began from.
      const writes: Record<string, unknown>[] = [];
      const collection = crowi.model('Page').collection;
      const original = collection.updateOne.bind(collection);
      jest.spyOn(collection, 'updateOne').mockImplementation(((
        filter: Record<string, unknown>,
        update: { $set?: Record<string, unknown> },
        ...rest: unknown[]
      ) => {
        if (update?.$set && 'revision' in update.$set) writes.push(filter);
        return (original as (...args: unknown[]) => unknown)(filter, update, ...rest);
      }) as never);
      expect((await put(ownerToken, { page_id: created._id, body: '# r2' })).status).toBe(200);
      expect(String(writes[0]?.revision)).toBe(r1);
    });
  });

  describe('W-1b: markdown/artifact 各ページで header省略の kind保持、明示不一致、pointerless、missing/foreign/corrupt base Revision、handler先行readとbaseが異なるkindでもbaseだけを採用', () => {
    it('takes the kind from the base Revision: header omission keeps it, a mismatch is AI-D02, a pointerless Page adopts the header, and a broken base is a fixed 500', async () => {
      jest.spyOn(crowi, 'getArtifactDeliveryEnv').mockReturnValue({ artifactOrigin: 'https://artifacts.test', crowiOrigin: 'http://localhost:13001' });
      const markdown = await createPageViaApi(ownerToken, nextPath('kind-md'), '# md');
      const omitted = await put(ownerToken, { page_id: markdown._id, body: '# md 2' });
      expect(omitted.status).toBe(200);
      expect(omitted.body.page.contentType).toBe('markdown');
      const mismatch = await put(ownerToken, { page_id: markdown._id, body: VALID_ARTIFACT_HTML }, { 'X-Crowi-Page-Content-Type': 'artifact' });
      expect(mismatch.status).toBe(400);
      expect(mismatch.body.error.ruleId).toBe('AI-D02');

      // The Page hint says artifact but the base Revision is Markdown: the base decides.
      await pages().updateOne({ _id: new Types.ObjectId(markdown._id) }, { $set: { contentType: 'artifact' } });
      const hinted = await put(ownerToken, { page_id: markdown._id, body: '# still markdown' });
      expect(hinted.status).toBe(200);
      expect(hinted.body.page.contentType).toBe('markdown');

      // A pointerless Page takes the declared kind.
      const pointerless = await Page.create({
        path: nextPath('kind-pointerless'),
        creator: owner._id,
        grant: 1,
        grantedUsers: [owner._id],
        status: 'published',
      });
      const adopted = await put(ownerToken, { page_id: String(pointerless._id), body: '# first' }, { 'X-Crowi-Page-Content-Type': 'markdown' });
      expect(adopted.status).toBe(200);

      // A base pointer whose Revision belongs to another Page, or carries a corrupt kind, refuses the write.
      const foreign = await createPageViaApi(ownerToken, nextPath('kind-foreign'), '# foreign');
      const victim = await createPageViaApi(ownerToken, nextPath('kind-victim'), '# victim');
      await pages().updateOne({ _id: new Types.ObjectId(victim._id) }, { $set: { revision: (await rowOf(foreign._id))?.revision } });
      expect((await put(ownerToken, { page_id: victim._id, body: '# x' })).status).toBe(500);
      const corrupt = await createPageViaApi(ownerToken, nextPath('kind-corrupt'), '# corrupt');
      await Revision.collection.updateOne({ _id: (await rowOf(corrupt._id))?.revision }, { $set: { contentType: 'pdf' } });
      expect((await put(ownerToken, { page_id: corrupt._id, body: '# x' })).status).toBe(500);
    });
  });

  describe('W-5 の全 arm=false: D-1 の edit拒否、R0表示→別要求R1保存→revision_id=R0で409かつwrite/effectゼロ、W-1b のheader省略/不一致、D-5 のunknown/update grant拒否とW-3aの初回insert非公開grant保持、delete/renameの既存isUpdatable回帰', () => {
    it('applies the arm-independent rules with every arm off', async () => {
      const { getActivationSnapshot } = await import('src/service/page-access/activation-arm');
      expect(getActivationSnapshot(crowi).arms).toEqual({ 'revision-staging': false, 'page-marker-producers': false, 'model-authority': false });
      const created = await createPageViaApi(ownerToken, nextPath('arms-off'), '# r0', 4);
      // W-3a: the private grant is on the very first insert row.
      const inserted: Record<string, unknown>[] = [];
      const collection = crowi.model('Page').collection;
      const originalInsert = collection.insertOne.bind(collection);
      jest.spyOn(collection, 'insertOne').mockImplementation(((doc: Record<string, unknown>, ...rest: unknown[]) => {
        inserted.push(doc);
        return (originalInsert as (...args: unknown[]) => unknown)(doc, ...rest);
      }) as never);
      const privateCreate = await request(app)
        .post('/api/pages')
        .set(authHeaders(ownerToken))
        .send({ path: nextPath('arms-off-private'), body: '# p', grant: 4 });
      jest.restoreAllMocks();
      expect(privateCreate.status).toBe(200);
      expect(inserted[0]).toMatchObject({ grant: 4 });
      expect((inserted[0].grantedUsers as Types.ObjectId[]).map(String)).toEqual([String(owner._id)]);

      // D-1: no edit, nothing written.
      expect((await put(otherToken, { page_id: created._id, body: '# x' })).status).toBe(404);
      // W-1a: the stale lock.
      const r0 = String((await rowOf(created._id))?.revision);
      expect((await put(ownerToken, { page_id: created._id, body: '# r1' })).status).toBe(200);
      expect((await put(ownerToken, { page_id: created._id, body: '# r0 again', revision_id: r0 })).status).toBe(409);
      // W-1b: omission keeps markdown, a mismatch is refused.
      expect((await put(ownerToken, { page_id: created._id, body: '# r2' })).body.page.contentType).toBe('markdown');
      expect((await put(ownerToken, { page_id: created._id, body: VALID_ARTIFACT_HTML }, { 'X-Crowi-Page-Content-Type': 'artifact' })).status).toBe(400);
      // D-5: an unknown key or a grant on update is a validation error.
      for (const extra of [{ grant: 1 }, { unknown: true }]) {
        const res = await put(ownerToken, { page_id: created._id, body: '# r3', ...extra });
        expect({ extra, status: res.status, code: res.body.error?.code }).toEqual({ extra, status: 400, code: 'VALIDATION_ERROR' });
      }
      expect((await rowOf(created._id))?.grant).toBe(4);
      // delete / rename keep their own revision_id check.
      const r = String((await rowOf(created._id))?.revision);
      const staleDelete = await request(app)
        .delete('/api/pages')
        .set(authHeaders(ownerToken))
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: created._id, revision_id: r0 });
      expect(staleDelete.status).toBe(409);
      const staleRename = await request(app)
        .post('/api/pages/rename')
        .set(authHeaders(ownerToken))
        .set('Idempotency-Key', idempotencyKey())
        .send({ page_id: created._id, new_path: nextPath('arms-off-moved'), revision_id: r0 });
      expect(staleRename.status).toBe(409);
      expect(String((await rowOf(created._id))?.revision)).toBe(r);
    });
  });

  describe('W-1c: AのCAS成功直後にBが保存し、Aのresponse/enrichmentとeventはAの固定base+commandSet+candidate、DBはBの値となることをrevision-staging=false/trueで検証', () => {
    it("answers and announces A's own committed snapshot even when B saves right after A's compare-and-set", async () => {
      const contentSequence = await import('src/service/page-history/content-sequence');
      for (const staging of [false, true]) {
        if (staging) await enableArmsForTest('revision-staging');
        const created = await createPageViaApi(ownerToken, nextPath(`w1c-${staging}`), '# base');
        const real = contentSequence.allocateContentSequence;
        let bRevision: string | null = null;
        jest.spyOn(contentSequence, 'allocateContentSequence').mockImplementationOnce(async (c, pageId, revisionId) => {
          const result = await real(c, pageId, revisionId);
          // B saves right after A's write was accepted.
          const b = await updatePageForTest(new Types.ObjectId(created._id), '# by B', owner);
          bRevision = String((b.revision as unknown as { _id: Types.ObjectId })._id);
          return result;
        });
        const announced: { revision: unknown; grant: unknown }[] = [];
        const listener = (page: { revision: unknown; grant: unknown }) => announced.push({ revision: page.revision, grant: page.grant });
        crowi.event('Page').on('update', listener);
        let res;
        try {
          res = await put(ownerToken, { page_id: created._id, body: '# by A' });
        } finally {
          crowi.event('Page').off('update', listener);
          jest.restoreAllMocks();
        }
        expect(res.status).toBe(200);
        expect(res.body.page.revision.body).toBe('# by A');
        const aRevision = String(res.body.page.revision._id);
        expect(aRevision).not.toBe(bRevision);
        // A's own event carries A's candidate; the database holds B's.
        const aEvent = announced.find((entry) => String((entry.revision as { _id?: unknown })?._id ?? entry.revision) === aRevision);
        expect(aEvent).toBeDefined();
        expect(String((await rowOf(created._id))?.revision)).toBe(bRevision);
        expect(Object.hasOwn(res.body.page.revision, 'authorizationStage')).toBe(false);
        await resetArmsForTest();
      }
    });
  });

  describe('D-5/W-3a の grant付きcreate成功・初期grant/grantedUsersとseedの同一CAS・非公開createのevent/search/通知でpublic露出ゼロ、update grantは400でwriteゼロ、正常更新と専用grant成功', () => {
    it('creates a private Page private from its first write, with the seed and the initial visibility in one compare-and-set', async () => {
      const seeds: Record<string, unknown>[] = [];
      const collection = crowi.model('Page').collection;
      const original = collection.updateOne.bind(collection);
      jest.spyOn(collection, 'updateOne').mockImplementation(((
        filter: Record<string, unknown>,
        update: { $set?: Record<string, unknown> },
        ...rest: unknown[]
      ) => {
        if (update?.$set && 'revision' in update.$set && 'grant' in update.$set) seeds.push(update.$set);
        return (original as (...args: unknown[]) => unknown)(filter, update, ...rest);
      }) as never);
      const driver = buildMockSearchDriver();
      const created: Record<string, unknown>[] = [];
      const listener = (page: { grant: unknown }) => created.push({ grant: page.grant });
      crowi.event('Page').on('create', listener);
      let res;
      try {
        await withMockSearchDriver(driver, async () => {
          res = await request(app)
            .post('/api/pages')
            .set(authHeaders(ownerToken))
            .send({ path: nextPath('private-create'), body: '# private', grant: 4 });
          await crowi.drainSideEffects();
        });
      } finally {
        crowi.event('Page').off('create', listener);
        jest.restoreAllMocks();
      }
      expect(res.status).toBe(200);
      expect(res.body.page.grant).toBe(4);
      expect(seeds).toHaveLength(1);
      expect(seeds[0]).toMatchObject({ grant: 4 });
      expect((seeds[0].grantedUsers as Types.ObjectId[]).map(String)).toEqual([String(owner._id)]);
      // Nothing announced or indexed the Page as public.
      expect(created.every((page) => page.grant === 4)).toBe(true);
      expect(driver.indexed.every((doc) => (doc as { grant?: number }).grant !== 1)).toBe(true);

      const pageId = res.body.page._id;
      const revisions = await revisionCount(pageId);
      expect((await put(ownerToken, { page_id: pageId, body: '# x', grant: 1 })).status).toBe(400);
      expect(await revisionCount(pageId)).toBe(revisions);
      expect((await put(ownerToken, { page_id: pageId, body: '# updated' })).status).toBe(200);
      const granted = await putGrant(ownerToken, pageId, 1);
      expect(granted.status).toBe(200);
      expect(granted.body.page.grant).toBe(1);
    });
  });

  describe('W-3b: createのPage insert直後/seed Revision保存後かつseed CAS前で停止しclaimとvisibilityを並行要求。revision missing/nullで404/400・ACL/operation/予約/marker不変、再開したseed成功と本文/初期ACL保持、seed後の新要求成功をarm off/onで検証', () => {
    it('refuses claims and visibility changes on a Page whose seed has not landed, and lets the seed finish with its own ACL', async () => {
      const protectedWrite = await import('src/service/page-access/protected-page-write');
      for (const markerArm of [false, true]) {
        if (markerArm) await enableArmsForTest('page-marker-producers');
        const path = nextPath(`w3b-${markerArm}`);
        let during: { claim: number; grant: number; pageId: string } | null = null;
        // Arm off: the insert is at the requested path and the seed is the marker-null seed. Arm on: the insert is the
        // hierarchy creation at its internal path under its own creation marker, published by the creation publication.
        const rowQuery = () => (markerArm ? { 'creationReceipt.requestedPath': path } : { path });
        const observe = async () => {
          const row = await pages().findOne(rowQuery());
          const pageId = String(row?._id);
          const [claimed, granted] = await Promise.all([claim(otherToken, pageId), putGrant(ownerToken, pageId, 1)]);
          during = { claim: claimed.status, grant: granted.status, pageId };
          const untouched = await pages().findOne(rowQuery());
          expect({
            grant: untouched?.grant,
            listed: untouched?.grantedUsers?.map(String),
            marker: untouched?.accessPolicyTransition?.kind ?? null,
            revision: untouched?.revision ?? null,
          }).toEqual({
            grant: 2,
            listed: [String(owner._id)],
            marker: markerArm ? 'creation' : null,
            revision: null,
          });
        };
        if (markerArm) {
          const real = protectedWrite.commitCreationPublication;
          jest.spyOn(protectedWrite, 'commitCreationPublication').mockImplementationOnce(async (c, input) => {
            await observe();
            return real(c, input);
          });
        } else {
          const real = protectedWrite.commitCreationPageSeed;
          jest.spyOn(protectedWrite, 'commitCreationPageSeed').mockImplementationOnce(async (c, input) => {
            await observe();
            return real(c, input);
          });
        }
        const res = await request(app).post('/api/pages').set(authHeaders(ownerToken)).send({ path, body: '# seeded', grant: 2 });
        jest.restoreAllMocks();
        expect(res.status).toBe(200);
        // A creation still at its internal path is hidden by its own marker: neither request learns it exists.
        expect(during).toMatchObject(markerArm ? { claim: 404, grant: 404 } : { claim: 404, grant: 400 });
        const pageId = (during as unknown as { pageId: string }).pageId;
        expect(await operationsCollection().countDocuments({ 'intent.pageId': pageId })).toBe(0);
        const seeded = await rowOf(pageId);
        expect({ grant: seeded?.grant, listed: seeded?.grantedUsers?.map(String) }).toEqual({ grant: 2, listed: [String(owner._id)] });
        expect(res.body.page.revision.body).toBe('# seeded');
        // After the seed, a new request goes through.
        expect((await claim(otherToken, pageId)).status).toBe(200);
        expect((await putGrant(ownerToken, pageId, 4)).status).toBe(200);
        await resetArmsForTest();
      }
    });
  });

  describe('V-1 の ready/different-valid grantでevent1件、same/untracked/invalidで0件、marker off互換分岐', () => {
    it('records one visibility event only for a tracked Page moving to a different valid grant', async () => {
      const events = (pageId: string) => PageHistoryEvent.countDocuments({ page: new Types.ObjectId(pageId), kind: 'visibility_changed' });
      const ready = await createPageViaApi(ownerToken, nextPath('v1-ready'), '# ready');
      expect((await putGrant(ownerToken, ready._id, 4)).status).toBe(200);
      expect(await events(ready._id)).toBe(1);
      expect((await putGrant(ownerToken, ready._id, 4)).status).toBe(200);
      expect(await events(ready._id)).toBe(1);

      const untracked = await Page.create({
        path: nextPath('v1-untracked'),
        creator: owner._id,
        grant: 1,
        grantedUsers: [owner._id],
        status: 'published',
        revision: new Types.ObjectId(),
      });
      expect((await putGrant(ownerToken, String(untracked._id), 4)).status).toBe(200);
      expect(await events(String(untracked._id))).toBe(0);

      const invalid = await createPageViaApi(ownerToken, nextPath('v1-invalid'), '# invalid');
      // A stored grant that is no valid grant value (a legacy null): the change applies, and no event is made up for it.
      await pages().updateOne({ _id: new Types.ObjectId(invalid._id) }, { $set: { grant: null } });
      const res = await putGrant(ownerToken, invalid._id, 4);
      expect(res.status).toBe(200);
      expect(await events(invalid._id)).toBe(0);
      // The compatibility branch placed no marker and started no operation.
      expect(await operationsCollection().countDocuments({ 'intent.pageId': ready._id })).toBe(0);
    });
  });

  describe('W-3b/D-4cを除くlegacyで許可されるactor集合と M-7、compatibility分岐の応答比較。D-6 の marker on/port未登録・一時失敗でもvisibility適用後200とtarget ACL、claim初回追加/掲載済み補完のPage・actor/relation反映後200、未達obligationはpending、domain未達は既存拒否', () => {
    it('keeps the legacy actor set and responses, and with the marker arm answers 200 once the domain change applied even when obligations are left pending', async () => {
      const restricted = await createPageViaApi(ownerToken, nextPath('d6-legacy'), '# r', 2);
      // Legacy: the link claimant is added and can read; the creator manages; others cannot change visibility.
      const off = await claim(otherToken, restricted._id);
      expect(off.status).toBe(200);
      expect(off.body.granted).toBe(true);
      expect((await request(app).post('/api/pages/seen').set(authHeaders(otherToken)).send({ page_id: restricted._id })).status).toBe(200);
      expect((await putGrant(otherToken, restricted._id, 1)).status).toBe(200);

      await enableArmsForTest('page-marker-producers');
      // Visibility with no invalidation port registered: applied (200) with the target ACL, the operation still pending.
      const marked = await createPageViaApi(ownerToken, nextPath('d6-marked'), '# m', 2);
      const changed = await putGrant(ownerToken, marked._id, 4);
      expect(changed.status).toBe(200);
      expect(changed.body.page.grant).toBe(4);
      expect((await rowOf(marked._id))?.accessPolicyTransition ?? null).toBeNull();
      const operation = await operationsCollection().findOne({ 'intent.pageId': marked._id });
      expect(operation?.state).toBe('pending');

      // A first claim and a listed actor missing its claim both answer 200 once the actor side holds the claim.
      const listed = await createPageViaApi(ownerToken, nextPath('d6-claim'), '# c', 2);
      const firstClaim = await claim(otherToken, listed._id);
      expect(firstClaim.status).toBe(200);
      expect(firstClaim.body.granted).toBe(true);
      const third = await createTestUser({ name: 'Levels Listed', username: 'levelsListed', email: 'levels-listed@example.com' });
      await pages().updateOne({ _id: new Types.ObjectId(listed._id) }, { $push: { grantedUsers: third.user._id } } as never);
      const completed = await claim(third.accessToken, listed._id);
      expect(completed.status).toBe(200);
      expect(completed.body.granted).toBe(false);
      const { readUserAuthorizationState } = await import('src/models/user-authorization-state');
      expect((await readUserAuthorizationState(crowi, third.user._id)).claims.map((entry) => String(entry.pageId))).toContain(listed._id);
      // A change that never reached its domain is refused as before.
      expect((await putGrant(otherToken, marked._id, 1)).status).toBe(404);
    });
  });

  describe('D-6: latch後のobligation進捗保存失敗・publisher無応答でもPUT /pages/grant と link-access は200、operationはpendingのままsweepで完了', () => {
    it('answers 200 with the applied Page when the obligations after the latch fail to save or never return, and the sweep completes them', async () => {
      const operations = await import('src/service/page-access/authorization-operations');
      const operationModel = await import('src/models/authorization-operation');
      const { createRecordingPorts } = await import('src/test/authorization-operation-fixtures');
      const { createAdminAuthorizationDispatcher } = await import('src/service/page-access/admin-operations');
      const { runAdminAuthorizationSweep } = await import('src/service/page-access/admin-sweep');
      const { readUserAuthorizationState } = await import('src/models/user-authorization-state');
      const Operation = operationsCollection();
      const latest = async (filter: Record<string, unknown>) => Operation.find(filter).sort({ _id: -1 }).limit(1).next();
      const sweep = async () => {
        await Operation.updateMany({ state: 'pending' }, { $set: { 'lease.until': new Date(Date.now() - 1000) } });
        await runAdminAuthorizationSweep(crowi, createAdminAuthorizationDispatcher(crowi, createRecordingPorts().ports), { batchSize: 100 });
      };
      const claimsOf = async (userId: Types.ObjectId) => (await readUserAuthorizationState(crowi, userId)).claims.map((entry) => String(entry.pageId));
      await enableArmsForTest('page-marker-producers');

      for (const failure of ['unsaved', 'hung'] as const) {
        let release: () => void = () => undefined;
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        // A failed assertion must not leave the hung publisher holding the harness's final drain.
        const releaseLater = setTimeout(() => release(), 15000);
        const arrange = () => {
          const recording = createRecordingPorts().ports;
          jest
            .spyOn(operations, 'createDefaultAuthorizationPorts')
            .mockReturnValue(failure === 'hung' ? { ...recording, invalidationPublisher: async () => released } : recording);
          if (failure === 'unsaved') {
            const realRecord = operationModel.recordProgress;
            jest.spyOn(operationModel, 'recordProgress').mockImplementation(async (c, input) => {
              if (typeof input.progress === 'object' && input.progress !== null && 'invalidation' in input.progress) throw newDriverFailure();
              return realRecord(c, input);
            });
          }
        };

        // The harness otherwise holds every response until the request's tracked work settles — the very wait under test.
        const answer = async <T>(send: () => Promise<T>): Promise<T> => {
          responseBarrier.enabled = false;
          try {
            return await send();
          } finally {
            responseBarrier.enabled = true;
            jest.restoreAllMocks();
          }
        };

        // Every fixture is made first: a later request would otherwise wait on the hung work through the harness's drain.
        const created = await createPageViaApi(ownerToken, nextPath(`d6-follow-up-${failure}`), '# f', 2);
        const shared = await createPageViaApi(ownerToken, nextPath(`d6-follow-up-claim-${failure}`), '# c', 2);
        const claimer = await createTestUser({
          name: `Levels Follow ${failure}`,
          username: `levelsFollow${failure}`,
          email: `levels-follow-${failure}@example.com`,
        });

        // Visibility: 200 with the target grant; the operation is left pending and the sweep completes it.
        arrange();
        const changed = await answer(() => putGrant(ownerToken, created._id, 4));
        expect({ failure, status: changed.status, grant: changed.body.page?.grant }).toEqual({ failure, status: 200, grant: 4 });
        expect((await latest({ 'intent.pageId': created._id }))?.state).toBe('pending');

        // A first claim: 200 once the actor holds the claim, the operation left to the sweep.
        arrange();
        const claimed = await answer(() => claim(claimer.accessToken, shared._id));
        expect({ failure, status: claimed.status, granted: claimed.body.granted }).toEqual({ failure, status: 200, granted: true });
        expect(await claimsOf(claimer.user._id)).toEqual([shared._id]);
        expect((await latest({ command: 'link-claim-add', actorKey: String(claimer.user._id) }))?.state).toBe('pending');

        await sweep();
        expect((await latest({ 'intent.pageId': created._id }))?.state).toBe('succeeded');
        expect((await rowOf(created._id))?.accessPolicyTransition ?? null).toBeNull();
        expect((await latest({ command: 'link-claim-add', actorKey: String(claimer.user._id) }))?.state).toBe('succeeded');
        release();
        clearTimeout(releaseLater);
        await crowi.drainSideEffects();
        expect((await latest({ 'intent.pageId': created._id }))?.state).toBe('succeeded');
        expect((await rowOf(created._id))?.grant).toBe(4);
      }
    });
  });

  describe('E-1: Aのgrant=4がlatch/marker解放済みpending→Bのgrant=1成功→Aのgrant=4は新keyで再適用して200時restricted、旧opはobligationだけ進める。latch前は同入力resume・異入力400で新op/writeゼロ、latch後は異入力も新key', () => {
    it('starts a new visibility operation after a latched one and resumes or refuses an unlatched one by its input', async () => {
      await enableArmsForTest('page-marker-producers');
      const Operation = operationsCollection();
      const created = await createPageViaApi(ownerToken, nextPath('e1'), '# e1', 2);
      // A: grant=4 latches and releases its marker; its invalidation is left pending.
      expect((await putGrant(ownerToken, created._id, 4)).status).toBe(200);
      const a = await Operation.find({ 'intent.pageId': created._id }).sort({ _id: -1 }).limit(1).next();
      expect(a?.state).toBe('pending');
      // B: grant=1 is a new operation.
      expect((await putGrant(ownerToken, created._id, 1)).status).toBe(200);
      // A again: a new key, and the Page ends restricted.
      const again = await putGrant(ownerToken, created._id, 4);
      expect(again.status).toBe(200);
      expect((await rowOf(created._id))?.grant).toBe(4);
      const keys = (await Operation.find({ 'intent.pageId': created._id }).toArray()).map((op) => op.idempotencyKey);
      expect(new Set(keys).size).toBe(3);

      // An unlatched attempt: a different input is refused (400) with no new operation or write; the same input resumes it.
      const visibility = await import('src/service/page-history/commands/visibility');
      jest.spyOn(visibility, 'changePageVisibility').mockRejectedValueOnce(new Error('simulated crash'));
      const crashed = await putGrant(ownerToken, created._id, 1);
      jest.restoreAllMocks();
      expect(crashed.status).toBe(400);
      const unlatched = await Operation.find({ 'intent.pageId': created._id }).sort({ _id: -1 }).limit(1).next();
      await Operation.updateOne({ _id: unlatched?._id }, { $set: { 'lease.until': new Date(Date.now() - 1000) } });
      const count = await Operation.countDocuments({ 'intent.pageId': created._id });
      const different = await putGrant(ownerToken, created._id, 2);
      expect(different.status).toBe(400);
      expect(different.body.error.code).toBe('PAGE_GRANT_UPDATE_FAILED');
      expect(await Operation.countDocuments({ 'intent.pageId': created._id })).toBe(count);
      expect((await rowOf(created._id))?.grant).toBe(4);
      const same = await putGrant(ownerToken, created._id, 1);
      expect(same.status).toBe(200);
      expect((await rowOf(created._id))?.grant).toBe(1);
      expect(await Operation.countDocuments({ 'intent.pageId': created._id })).toBe(count);
      // After that latch, a different input is a new operation again.
      expect((await putGrant(ownerToken, created._id, 2)).status).toBe(200);
      expect(await Operation.countDocuments({ 'intent.pageId': created._id })).toBe(count + 1);
    });
  });
});

describe('POST /api/pages lease-less creation outcomes (RFC-0026 C-4 / C-4a, AC-22 / AC-12)', () => {
  const PREFIX = '/hono-page-creation-c4/';
  let aliceToken: string;
  let bobToken: string;

  beforeAll(async () => {
    aliceToken = (await createTestUser({ name: 'Creation Alice', username: 'creationAlice', email: 'creation-alice@example.com' })).accessToken;
    bobToken = (await createTestUser({ name: 'Creation Bob', username: 'creationBob', email: 'creation-bob@example.com' })).accessToken;
  });

  beforeEach(async () => {
    await enableArmsForTest('page-marker-producers');
  });

  afterEach(async () => {
    await resetArmsForTest();
    const Page = crowi.model('Page');
    await Page.deleteMany({ $or: [{ path: { $regex: `^${PREFIX}` } }, { 'creationReceipt.requestedPath': { $regex: `^${PREFIX}` } }] });
  });

  const create = (token: string, path: string, body = '# body') => request(app).post('/api/pages').set(authHeaders(token)).send({ path, body });
  const resume = (token: string, pageId: string) => request(app).post(`/api/pages/${pageId}/creation/resume`).set(authHeaders(token));
  const cancel = (token: string, pageId: string) => request(app).delete(`/api/pages/${pageId}/creation`).set(authHeaders(token));

  it('401 AUTHENTICATION_REQUIRED for resume and cancel without a bearer token; the pending creation is untouched', async () => {
    const path = `${PREFIX}unauthenticated`;
    const accepted = await withPointerGateHeld(crowi, () => create(aliceToken, path));
    expect(accepted.status).toBe(202);
    const pageId = accepted.body.pageId as string;
    const resumed = await request(app).post(`/api/pages/${pageId}/creation/resume`);
    const cancelled = await request(app).delete(`/api/pages/${pageId}/creation`);
    expect([resumed.status, resumed.body.error?.code]).toEqual([401, 'AUTHENTICATION_REQUIRED']);
    expect([cancelled.status, cancelled.body.error?.code]).toEqual([401, 'AUTHENTICATION_REQUIRED']);
    const Page = crowi.model('Page');
    expect(await Page.countDocuments({ path })).toBe(0);
    expect(await Page.countDocuments({ 'creationReceipt.requestedPath': path })).toBe(1);
  });

  it('200 returns the page; the published row carries no internal path and no event names one', async () => {
    const emitted: unknown[] = [];
    const listener = (page: unknown) => emitted.push(page);
    crowi.event('Page').on('create', listener);
    try {
      const res = await create(aliceToken, `${PREFIX}ok`);
      expect(res.status).toBe(200);
      expect(res.body.page.path).toBe(`${PREFIX}ok`);
      expect(JSON.stringify(res.body)).not.toContain('_crowi-internal');
      expect(JSON.stringify(res.body)).not.toContain('creationReceipt');
    } finally {
      crowi.event('Page').off('create', listener);
    }
    expect(JSON.stringify(emitted.map((page) => (page as { path?: string }).path))).not.toContain('_crowi-internal');
  });

  it('202 for an accepted creation; a resend of the same request is the same creation; resume by id returns an id-only receipt', async () => {
    const path = `${PREFIX}pending`;
    const first = await withPointerGateHeld(crowi, () => create(aliceToken, path));
    expect(first.status).toBe(202);
    expect(first.body).toEqual({ outcome: 'pending', pageId: expect.stringMatching(/^[0-9a-f]{24}$/) });
    const pageId = first.body.pageId as string;
    const [a, b] = await withPointerGateHeld(crowi, () => Promise.all([create(aliceToken, path), create(aliceToken, path)]));
    expect([a.body, b.body]).toEqual([
      { outcome: 'pending', pageId },
      { outcome: 'pending', pageId },
    ]);
    expect(await crowi.model('Page').countDocuments({ 'creationReceipt.requestedPath': path })).toBe(1);

    // Another user's id lookup is not found; the author's resume publishes once and replays as created.
    expect((await resume(bobToken, pageId)).status).toBe(404);
    expect((await resume(aliceToken, pageId)).body).toEqual({ outcome: 'created', pageId });
    // An edit after publication does not make the receipt seed again.
    const Page = crowi.model('Page');
    const published = await Page.findById(pageId);
    expect(published?.path).toBe(path);
    expect((await resume(aliceToken, pageId)).body).toEqual({ outcome: 'created', pageId });
    expect(String((await Page.findById(pageId))?.revision)).toBe(String(published?.revision));

    // Resending the body after the ACK was lost is a new request, refused by the path rule, never the old receipt.
    const resent = await create(aliceToken, path);
    expect([200, 202]).not.toContain(resent.status);
    expect(JSON.stringify(resent.body)).not.toContain(pageId);
  });

  it('409 PATH_CONFLICT when the path was taken while the creation waited; cancel then frees it for a new id', async () => {
    const path = `${PREFIX}conflict`;
    const pending = await withPointerGateHeld(crowi, () => create(aliceToken, path));
    const pageId = pending.body.pageId as string;
    expect((await create(bobToken, path)).status).toBe(200);
    const conflict = await resume(aliceToken, pageId);
    expect(conflict.status).toBe(409);
    expect(conflict.body).toEqual({ error: { code: 'PATH_CONFLICT', message: expect.any(String), details: { pageId } } });
    expect((await cancel(aliceToken, pageId)).body).toEqual({ outcome: 'cancelled', pageId });
    const late = await resume(aliceToken, pageId);
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('CREATION_CANCELLED');
  });

  it('a published creation cannot be cancelled', async () => {
    const pending = await withPointerGateHeld(crowi, () => create(aliceToken, `${PREFIX}published`));
    const pageId = pending.body.pageId as string;
    await resume(aliceToken, pageId);
    const refused = await cancel(aliceToken, pageId);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('CREATION_NOT_CANCELLABLE');
  });
});

// ---------------------------------------------------------------------------------------------
// RFC-0026 row 8b: moves, trash, restore and permanent delete through the routes
// ---------------------------------------------------------------------------------------------

describe('Routes /api/pages — path operations (RFC-0026 row 8b)', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const fixtures = require('src/test/authorization-fixtures') as typeof import('src/test/authorization-fixtures');
  const hierarchy = require('src/test/hierarchy-fixtures') as typeof import('src/test/hierarchy-fixtures');
  const operationsModule = require('src/service/page-access/authorization-operations') as typeof import('src/service/page-access/authorization-operations');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const { binding, clearCollections, collectionOf, newId, publishPolicy, resetNonRootPolicies } = fixtures;
  const { armOff, armOn, randomTag, rawStub, readyPage } = hierarchy;

  let alice: { user: { _id: Types.ObjectId }; accessToken: string };
  let bob: { user: { _id: Types.ObjectId }; accessToken: string };
  let seq = 0;

  beforeAll(async () => {
    alice = (await createTestUser({ name: 'Hier Alice', username: 'hier-alice', email: 'hier-alice@example.com' })) as never;
    bob = (await createTestUser({ name: 'Hier Bob', username: 'hier-bob', email: 'hier-bob@example.com' })) as never;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await armOff();
    await clearCollections('authorizationoperations', 'pagehistoryoperations', 'pointeroperationgates' as never);
    await collectionOf('pages').deleteMany({ path: { $regex: '^(/trash)?/hroute-' } });
    await resetNonRootPolicies();
  });

  /** The realtime leaf registers the invalidation port in production; here it accepts so an operation can finish in the request. */
  const acceptInvalidation = () => {
    const defaults = operationsModule.createDefaultAuthorizationPorts;
    jest.spyOn(operationsModule, 'createDefaultAuthorizationPorts').mockImplementation(() => ({ ...defaults(), invalidationPublisher: async () => undefined }));
  };
  const key = () => `hroute-key-${Date.now().toString(36)}-${String(seq++).padStart(6, '0')}`;
  const as = (who: { accessToken: string }, k = key()) => ({ ...authHeaders(who.accessToken), 'Idempotency-Key': k });
  const post = (route: string, body: object, headers: Record<string, string>) => request(app).post(`/api${route}`).set(headers).send(body);
  const del = (body: object, headers: Record<string, string>) => request(app).delete('/api/pages').set(headers).send(body);
  const markersAndOperations = async () => ({
    markers: await collectionOf('pages').countDocuments({ accessPolicyTransition: { $nin: [null, undefined] } }),
    operations: await collectionOf('authorizationoperations').countDocuments({}),
  });

  describe('AC-11: legacy authority keeps its operations and answers', () => {
    it.each([
      'off',
      'on',
    ] as const)('arm %s: the preview is informational, the execute answers the existing 200 shape and a same-key resend answers it again', async (arm) => {
      const path = `/hroute-${randomTag()}/a`;
      const page = await readyPage(path, alice.user);
      if (arm === 'on') {
        await armOn('legacy');
        acceptInvalidation();
      }
      const preview = await post('/pages/move-preview', { page_id: String(page._id), new_path: `${path}-b` }, as(alice));
      expect(preview.status).toBe(200);
      expect(preview.body).toMatchObject({ mode: 'legacy', previewToken: null, canExecute: true, confirmation: {} });
      expect(preview.body.confirmation).toEqual({});

      const headers = as(alice);
      const renamed = await post('/pages/rename', { page_id: String(page._id), new_path: `${path}-b`, create_redirect: true }, headers);
      expect(renamed.status).toBe(200);
      expect(renamed.body.page).toMatchObject({ _id: String(page._id), path: `${path}-b` });
      const resent = await post('/pages/rename', { page_id: String(page._id), new_path: `${path}-b`, create_redirect: true }, headers);
      expect(resent.status).toBe(200);
      expect(resent.body.page).toMatchObject({ _id: String(page._id), path: `${path}-b` });
      expect(await collectionOf('pages').countDocuments({ path })).toBe(1);

      // Trash and restore answer as before, and the restore leaves the redirect /a → /a-b in place.
      const trashed = await del({ page_id: String(page._id) }, as(alice));
      expect(trashed.status).toBe(200);
      const restored = await post('/pages/revert', { page_id: String(page._id) }, as(alice));
      expect(restored.status).toBe(200);
      expect(await collectionOf('pages').findOne({ _id: page._id })).toMatchObject({ path: `${path}-b`, status: 'published' });
      expect(await collectionOf('pages').findOne({ path })).toMatchObject({ redirectTo: `${path}-b` });

      // A permanent delete takes no key and ignores a stale revision_id.
      const { 'Idempotency-Key': _omitted, ...withoutKey } = authHeaders(alice.accessToken) as Record<string, string>;
      expect(withoutKey['Idempotency-Key']).toBeUndefined();
      const hard = await request(app)
        .delete('/api/pages')
        .set(withoutKey)
        .send({ page_id: String(page._id), completely: true, revision_id: String(newId()) });
      expect(hard.status).toBe(200);
      expect(await collectionOf('pages').countDocuments({ _id: page._id })).toBe(0);
      if (arm === 'on') expect(await markersAndOperations()).toMatchObject({ markers: 0 });
    });

    it.each([
      'off',
      'on',
    ] as const)('arm %s: a Page the caller cannot read answers 404 from every preview and every execute, with nothing about it', async (arm) => {
      const path = `/hroute-${randomTag()}/private`;
      const page = await readyPage(path, alice.user, { grant: 4, grantedUsers: [alice.user._id] });
      if (arm === 'on') await armOn('legacy');
      for (const [route, body] of [
        ['/pages/move-preview', { page_id: String(page._id), new_path: `${path}-x` }],
        ['/pages/trash-preview', { page_id: String(page._id) }],
        ['/pages/restore-preview', { page_id: String(page._id) }],
      ] as const) {
        const answer = await post(route, body, as(bob));
        expect({ route, status: answer.status }).toEqual({ route, status: 404 });
        expect(JSON.stringify(answer.body)).not.toContain(path);
      }
      // A folder holding only that Page answers exactly as a folder holding nothing at all.
      const folder = await post('/pages/move-preview', { old_path: path, new_path: `${path}-y` }, as(bob));
      const empty = await post('/pages/move-preview', { old_path: `${path}-never-used`, new_path: `${path}-y` }, as(bob));
      expect({ status: folder.status, body: folder.body }).toEqual({ status: empty.status, body: empty.body });
      expect(JSON.stringify(folder.body)).not.toContain(path);
      const executes = [
        ['rename', () => post('/pages/rename', { page_id: String(page._id), new_path: `${path}-x` }, as(bob))],
        ['subtree rename', () => post('/pages/rename', { page_id: String(page._id), new_path: `${path}-x`, include_descendants: true }, as(bob))],
        ['trash', () => del({ page_id: String(page._id) }, as(bob))],
        ['permanent delete', () => del({ page_id: String(page._id), completely: true }, as(bob))],
        ['restore', () => post('/pages/revert', { page_id: String(page._id) }, as(bob))],
      ] as const;
      for (const [label, send] of executes) {
        const answer = await send();
        expect({ label, status: answer.status, body: answer.body }).toEqual({
          label,
          status: 404,
          body: { error: { code: 'PAGE_NOT_FOUND', message: 'Page not found' } },
        });
      }
      expect(await collectionOf('pages').findOne({ _id: page._id })).toMatchObject({ path });
      expect(await markersAndOperations()).toEqual({ markers: 0, operations: 0 });
    });

    describe('a key an old history operation owns keeps its own answer after the arm is switched on', () => {
      const historyFingerprint = (body: { page_id: string; new_path: string; create_redirect: boolean }) =>
        createHash('sha256').update(JSON.stringify(body)).digest('hex');
      const authorizationOperations = () => collectionOf('authorizationoperations').countDocuments({});

      it('replays a rename accepted with the arm off from its history operation, creating no authorization operation', async () => {
        const path = `/hroute-${randomTag()}/a`;
        const page = await readyPage(path, alice.user);
        const headers = as(alice);
        const body = { page_id: String(page._id), new_path: `${path}-b`, create_redirect: true };
        const first = await post('/pages/rename', body, headers);
        expect(first.status).toBe(200);

        await armOn('legacy');
        acceptInvalidation();
        const resent = await post('/pages/rename', body, headers);
        expect(resent.status).toBe(200);
        expect(resent.headers['idempotency-replayed']).toBe('true');
        expect(resent.body.page).toMatchObject({ _id: String(page._id), path: `${path}-b` });
        expect(await authorizationOperations()).toBe(0);
        expect(await collectionOf('pages').countDocuments({ path: `${path}-b`, redirectTo: null })).toBe(1);
      });

      it('refuses a key both owners match with 409 OPERATION_IDENTITY_CONFLICT, writing nothing', async () => {
        const path = `/hroute-${randomTag()}/a`;
        const page = await readyPage(path, alice.user);
        await armOn('legacy');
        acceptInvalidation();
        const k = key();
        const headers = as(alice, k);
        const body = { page_id: String(page._id), new_path: `${path}-b`, create_redirect: true };
        expect((await post('/pages/rename', body, headers)).status).toBe(200);
        expect(await authorizationOperations()).toBe(1);

        // A settled public history operation under the same actor, command and key, matching the HEAD fingerprint.
        await crowi.model('PageHistoryOperation').create({
          actor: alice.user._id,
          command: 'rename',
          idempotencyKey: k,
          operationId: `hroute-conflict-${k}`,
          requestFingerprint: historyFingerprint(body),
          page: page._id,
          fromPath: path,
          toPath: `${path}-b`,
          fromStatus: 'published',
          fromStatusPresent: true,
          toStatus: 'published',
          createRedirect: true,
          source: 'web',
          result: { status: 'succeeded', completedAt: new Date() },
        });
        const before = await collectionOf('pages').findOne({ _id: page._id });

        const resent = await post('/pages/rename', body, headers);
        expect(resent.status).toBe(409);
        expect(resent.body).toEqual({ error: { code: 'OPERATION_IDENTITY_CONFLICT', message: 'Operation identity is ambiguous' } });
        expect(await collectionOf('pages').findOne({ _id: page._id })).toEqual(before);
        expect(await authorizationOperations()).toBe(1);
      });

      it.each(['failed', 'moot'] as const)('answers the HEAD failure, not a success, for an old subtree rename whose member ended %s', async (memberResult) => {
        const tag = randomTag();
        const root = await readyPage(`/hroute-${tag}/tree`, alice.user);
        const marked = await readyPage(`/hroute-${tag}/tree/marked`, alice.user);
        await readyPage(`/hroute-${tag}/tree/sibling`, alice.user);
        await collectionOf('pages').updateOne(
          { _id: marked._id },
          { $set: { accessPolicyTransition: { operationId: newId(), kind: 'k', fence: 'f', sourceDigestInputs: {} } } },
        );
        const headers = as(alice);
        const body = { page_id: String(root._id), new_path: `/hroute-${tag}/moved`, include_descendants: true };
        const first = await post('/pages/rename', body, headers);
        expect({ status: first.status, code: first.body.error?.code }).toEqual({ status: 400, code: 'PAGE_RENAME_TREE_FAILED' });

        const PageHistoryOperation = crowi.model('PageHistoryOperation');
        // The blocked member ends terminal (as the repair sweep leaves it), and with every member finished the root does too.
        const member = await PageHistoryOperation.findOne({ command: 'subtree_rename_member', page: marked._id });
        expect(member).not.toBeNull();
        const completedAt = new Date();
        await PageHistoryOperation.updateOne({ _id: member?._id }, { $set: { result: { status: memberResult, completedAt } } });
        await PageHistoryOperation.updateOne(
          { command: 'subtree_rename', page: { $exists: false }, memberPageIds: marked._id },
          { $set: { result: { status: 'succeeded', completedAt } } },
        );
        expect(await PageHistoryOperation.countDocuments({ memberPageIds: marked._id, 'result.status': 'succeeded' })).toBe(1);
        // The marker is gone by now: what the resend answers comes from the terminal member alone.
        await collectionOf('pages').updateOne({ _id: marked._id }, { $set: { accessPolicyTransition: null } });

        await armOn('legacy');
        acceptInvalidation();
        const resent = await post('/pages/rename', body, headers);
        expect({ status: resent.status, code: resent.body.error?.code, page: resent.body.page }).toEqual({
          status: 400,
          code: 'PAGE_RENAME_TREE_FAILED',
          page: undefined,
        });
        expect(resent.body.error.message).toContain(`/hroute-${tag}/tree/marked`);
        expect(await collectionOf('pages').findOne({ _id: marked._id })).toMatchObject({ path: `/hroute-${tag}/tree/marked` });
        expect(await authorizationOperations()).toBe(0);
      });
    });

    it('answers 404 to a same-key resend of a finished rename once the caller has lost READ', async () => {
      const path = `/hroute-${randomTag()}/a`;
      const page = await readyPage(path, alice.user);
      await armOn('legacy');
      acceptInvalidation();
      const headers = as(alice);
      const body = { page_id: String(page._id), new_path: `${path}-b`, create_redirect: true };
      expect((await post('/pages/rename', body, headers)).status).toBe(200);

      const other = newId();
      await collectionOf('pages').updateOne({ _id: page._id }, { $set: { grant: 4, creator: other, grantedUsers: [other] } });
      const resent = await post('/pages/rename', body, headers);
      expect({ status: resent.status, body: resent.body }).toEqual({ status: 404, body: { error: { code: 'PAGE_NOT_FOUND', message: 'Page not found' } } });
      expect(JSON.stringify(resent.body)).not.toContain(path);
    });

    it('answers the deleted Page only to the request that deleted it: a same-key resend answers 404 with no snapshot', async () => {
      const path = `/hroute-${randomTag()}/a`;
      const page = await readyPage(path, alice.user);
      await armOn('legacy');
      acceptInvalidation();
      const headers = as(alice);
      const first = await del({ page_id: String(page._id), completely: true }, headers);
      expect(first.status).toBe(200);
      expect(first.body.page).toMatchObject({ _id: String(page._id), path });
      expect(await collectionOf('pages').countDocuments({ _id: page._id })).toBe(0);

      const resent = await del({ page_id: String(page._id), completely: true }, headers);
      expect({ status: resent.status, body: resent.body }).toEqual({ status: 404, body: { error: { code: 'PAGE_NOT_FOUND', message: 'Page not found' } } });
      expect(await collectionOf('pages').countDocuments({ _id: page._id })).toBe(0);
    });

    it('answers 401 to a preview without a session', async () => {
      const answer = await request(app)
        .post('/api/pages/trash-preview')
        .send({ page_id: String(newId()) });
      expect(answer.status).toBe(401);
    });
  });

  describe('AC-7: restore removes only its own trash stub', () => {
    it.each(['off', 'on'] as const)('arm %s: after A → B and a trash of B, restoring B keeps the redirect at A', async (arm) => {
      const tag = randomTag();
      const page = await readyPage(`/hroute-${tag}/a`, alice.user);
      if (arm === 'on') {
        await armOn('legacy');
        acceptInvalidation();
      }
      expect((await post('/pages/rename', { page_id: String(page._id), new_path: `/hroute-${tag}/b`, create_redirect: true }, as(alice))).status).toBe(200);
      expect((await del({ page_id: String(page._id) }, as(alice))).status).toBe(200);
      expect((await post('/pages/revert', { page_id: String(page._id) }, as(alice))).status).toBe(200);
      expect(await collectionOf('pages').findOne({ _id: page._id })).toMatchObject({ path: `/hroute-${tag}/b`, status: 'published' });
      expect(await collectionOf('pages').findOne({ path: `/hroute-${tag}/a` })).toMatchObject({ redirectTo: `/hroute-${tag}/b` });
    });

    it('refuses a restore onto a real Page at the original path, writing nothing', async () => {
      const tag = randomTag();
      const page = await readyPage(`/hroute-${tag}/a`, alice.user);
      await armOn('legacy');
      acceptInvalidation();
      expect((await del({ page_id: String(page._id) }, as(alice))).status).toBe(200);
      await collectionOf('pages').deleteOne({ path: `/hroute-${tag}/a`, redirectTo: { $ne: null } });
      const occupant = await readyPage(`/hroute-${tag}/a`, alice.user);
      // The existing answer for an occupied original path.
      const answer = await post('/pages/revert', { page_id: String(page._id) }, as(alice));
      expect(answer.status).toBe(400);
      expect(await collectionOf('pages').findOne({ _id: page._id })).toMatchObject({
        path: `/trash/hroute-${tag}/a`,
        status: 'deleted',
        accessPolicyTransition: null,
      });
      expect(await collectionOf('pages').findOne({ _id: occupant._id })).toMatchObject({ path: `/hroute-${tag}/a` });
    });

    it('model: a rename replaces a stub the actor can manage at the destination even when it redirects elsewhere', async () => {
      const tag = randomTag();
      const root = await collectionOf('pageaccesspolicies').findOne({ scopeKey: 'root' });
      const page = await readyPage(`/hroute-${tag}/a`, alice.user, { head: root as never });
      const stub = await rawStub(`/hroute-${tag}/b`, `/hroute-${tag}/elsewhere`, { head: root as never, creator: alice.user._id });
      await armOn('model');
      acceptInvalidation();
      const preview = await post('/pages/move-preview', { page_id: String(page._id), new_path: `/hroute-${tag}/b` }, as(alice));
      expect(preview.status).toBe(200);
      const executed = await post(
        '/pages/rename',
        {
          page_id: String(page._id),
          new_path: `/hroute-${tag}/b`,
          previewToken: preview.body.previewToken,
          scopeConfirmationDigest: preview.body.confirmation.scopeEffect?.digest,
        },
        as(alice),
      );
      expect(executed.status).toBe(200);
      expect(await collectionOf('pages').countDocuments({ _id: stub })).toBe(0);
      expect(await collectionOf('pages').findOne({ _id: page._id })).toMatchObject({ path: `/hroute-${tag}/b` });
    });
  });

  describe('AC-13: model authority — the order of refusals, and the pending answer', () => {
    it('refuses an execute without the previewed token (409 PREVIEW_STALE) and one whose token no longer matches, with no operation or marker', async () => {
      const tag = randomTag();
      const root = await collectionOf('pageaccesspolicies').findOne({ scopeKey: 'root' });
      const page = await readyPage(`/hroute-${tag}/a`, alice.user, { head: root as never });
      await armOn('model');
      const missing = await post('/pages/rename', { page_id: String(page._id), new_path: `/hroute-${tag}/b` }, as(alice));
      expect(missing.status).toBe(409);
      expect(missing.body.error.code).toBe('PREVIEW_STALE');
      const forged = await post('/pages/rename', { page_id: String(page._id), new_path: `/hroute-${tag}/b`, previewToken: 'v1.AAAA' }, as(alice));
      expect(forged.status).toBe(409);
      expect(forged.body.error.code).toBe('PREVIEW_STALE');
      expect(await markersAndOperations()).toEqual({ markers: 0, operations: 0 });
    });

    it('asks for the strategy, then the scope confirmation, returning only the digest — and accepts the confirmed execute', async () => {
      const tag = randomTag();
      const root = await collectionOf('pageaccesspolicies').findOne({ scopeKey: 'root' });
      const page = await readyPage(`/hroute-${tag}/a`, alice.user, { head: root as never });
      const anchorId = newId();
      const target = await publishPolicy(crowi, [binding('user', alice.user._id, 'manage')], { kind: 'page', anchorPageId: anchorId });
      await collectionOf('pages').insertOne({
        _id: anchorId,
        path: `/hroute-${tag}/dest`,
        status: 'published',
        grant: 1,
        redirectTo: null,
        effectiveAccessPolicyId: target._id,
        accessGeneration: 1,
        creator: alice.user._id,
      });
      await armOn('model');
      acceptInvalidation();
      const body = { page_id: String(page._id), new_path: `/hroute-${tag}/dest/a` };

      const unchosen = await post('/pages/move-preview', body, as(alice));
      expect(unchosen.body).toMatchObject({ mode: 'model', sameScope: false, canExecute: false });
      const noStrategy = await post('/pages/rename', { ...body, previewToken: unchosen.body.previewToken ?? 'v1.x' }, as(alice));
      expect(noStrategy.status).toBe(409);
      expect(noStrategy.body.error.code).toBe('POLICY_CHOICE_REQUIRED');

      const chosen = await post('/pages/move-preview', { ...body, strategy: 'adopt-destination' }, as(alice));
      expect(chosen.body).toMatchObject({ canExecute: true });
      const digest = chosen.body.confirmation.scopeEffect.digest as string;
      const unconfirmed = await post('/pages/rename', { ...body, strategy: 'adopt-destination', previewToken: chosen.body.previewToken }, as(alice));
      expect(unconfirmed.status).toBe(409);
      expect(unconfirmed.body).toEqual({ error: { code: 'HIERARCHY_CONFIRMATION_REQUIRED', message: expect.any(String), details: { digest } } });
      expect(await markersAndOperations()).toEqual({ markers: 0, operations: 0 });

      const confirmed = await post(
        '/pages/rename',
        { ...body, strategy: 'adopt-destination', previewToken: chosen.body.previewToken, scopeConfirmationDigest: digest },
        as(alice),
      );
      expect(confirmed.status).toBe(200);
      expect(await collectionOf('pages').findOne({ _id: page._id })).toMatchObject({ path: `/hroute-${tag}/dest/a`, effectiveAccessPolicyId: target._id });
    });

    it('a folder move by path follows the same order: no token is PREVIEW_STALE, then it executes with the reviewed token', async () => {
      const tag = randomTag();
      const root = await collectionOf('pageaccesspolicies').findOne({ scopeKey: 'root' });
      const child = await readyPage(`/hroute-${tag}/folder/a`, alice.user, { head: root as never });
      await armOn('model');
      acceptInvalidation();
      const body = { old_path: `/hroute-${tag}/folder`, new_path: `/hroute-${tag}/moved`, create_redirect: true };
      const missing = await post('/pages/rename-subtree', body, as(alice));
      expect(missing.status).toBe(409);
      expect(missing.body.error.code).toBe('PREVIEW_STALE');
      expect(await markersAndOperations()).toEqual({ markers: 0, operations: 0 });

      const preview = await post('/pages/move-preview', body, as(alice));
      expect(preview.status).toBe(200);
      expect(preview.body).toMatchObject({ mode: 'model', visiblePageCount: 1 });
      const executed = await post(
        '/pages/rename-subtree',
        { ...body, previewToken: preview.body.previewToken, scopeConfirmationDigest: preview.body.confirmation.scopeEffect?.digest },
        as(alice),
      );
      expect(executed.status).toBe(200);
      expect(executed.body).toMatchObject({ renamed_count: 1 });
      expect(await collectionOf('pages').findOne({ _id: child._id })).toMatchObject({ path: `/hroute-${tag}/moved/a` });
    });

    it('a restore the caller may read but not land answers 403 from the execute, with nothing written', async () => {
      const tag = randomTag();
      const page = await readyPage(`/hroute-${tag}/landing/a`, alice.user);
      const anchorId = newId();
      const parent = await publishPolicy(crowi, [binding('user', alice.user._id, 'manage'), binding('user', bob.user._id, 'read')], {
        kind: 'page',
        anchorPageId: anchorId,
      });
      await collectionOf('pages').insertOne({
        _id: anchorId,
        path: `/hroute-${tag}/landing`,
        status: 'published',
        grant: 1,
        redirectTo: null,
        effectiveAccessPolicyId: parent._id,
        accessGeneration: 1,
        creator: alice.user._id,
      });
      await collectionOf('pages').updateOne(
        { _id: page._id },
        { $set: { path: `/trash/hroute-${tag}/landing/a`, status: 'deleted', effectiveAccessPolicyId: parent._id } },
      );
      await armOn('model');
      const answer = await post('/pages/revert', { page_id: String(page._id) }, as(bob));
      expect(answer.status).toBe(403);
      expect(await collectionOf('pages').findOne({ _id: page._id })).toMatchObject({ path: `/trash/hroute-${tag}/landing/a`, status: 'deleted' });
      expect(await markersAndOperations()).toEqual({ markers: 0, operations: 0 });
    });

    describe('a preview refuses with 403 instead of a canExecute=false success', () => {
      const notGranted = { error: { code: 'PAGE_NOT_GRANTED', message: 'Page is not granted for the user' } };
      /** A Page that is its own anchor, under a policy that gives each listed user the listed level. */
      const anchoredPage = async (path: string, bindings: ReturnType<typeof binding>[]) => {
        const anchorId = newId();
        const policy = await publishPolicy(crowi, bindings, { kind: 'page', anchorPageId: anchorId });
        await collectionOf('pages').insertOne({
          _id: anchorId,
          path,
          status: 'published',
          grant: 1,
          redirectTo: null,
          effectiveAccessPolicyId: policy._id,
          accessGeneration: 1,
          creator: alice.user._id,
        });
        return { anchorId, policy };
      };

      it('a source the caller can read but not manage: move-preview and trash-preview answer 403 with no detail', async () => {
        const tag = randomTag();
        const path = `/hroute-${tag}/readonly`;
        const { anchorId } = await anchoredPage(path, [binding('user', alice.user._id, 'manage'), binding('user', bob.user._id, 'read')]);
        await armOn('model');
        for (const [route, body] of [
          ['/pages/move-preview', { page_id: String(anchorId), new_path: `/hroute-${tag}/elsewhere` }],
          ['/pages/trash-preview', { page_id: String(anchorId) }],
        ] as const) {
          const answer = await post(route, body, as(bob));
          expect({ route, status: answer.status, body: answer.body }).toEqual({ route, status: 403, body: notGranted });
          expect(JSON.stringify(answer.body)).not.toContain(String(anchorId));
        }
        expect(await markersAndOperations()).toEqual({ markers: 0, operations: 0 });
      });

      it('a folder by path the caller can edit but not manage: move-preview and the execute answer 403, while a manager moves it', async () => {
        const tag = randomTag();
        const { policy } = await anchoredPage(`/hroute-${tag}`, [binding('user', alice.user._id, 'manage'), binding('user', bob.user._id, 'edit')]);
        await readyPage(`/hroute-${tag}/folder`, alice.user, { head: policy });
        const child = await readyPage(`/hroute-${tag}/folder/a`, alice.user, { head: policy });
        await armOn('model');
        acceptInvalidation();
        const body = { old_path: `/hroute-${tag}/folder`, new_path: `/hroute-${tag}/moved` };
        const refused = await post('/pages/move-preview', body, as(bob));
        expect({ status: refused.status, body: refused.body }).toEqual({ status: 403, body: notGranted });
        const execute = await post('/pages/rename-subtree', { ...body, previewToken: 'v1.x' }, as(bob));
        expect({ status: execute.status, body: execute.body }).toEqual({ status: 403, body: notGranted });
        expect(await markersAndOperations()).toEqual({ markers: 0, operations: 0 });

        const preview = await post('/pages/move-preview', body, as(alice));
        expect(preview.status).toBe(200);
        expect(preview.body).toMatchObject({ mode: 'model', canExecute: true, visiblePageCount: 2 });
        const executed = await post(
          '/pages/rename-subtree',
          { ...body, previewToken: preview.body.previewToken, scopeConfirmationDigest: preview.body.confirmation.scopeEffect?.digest },
          as(alice),
        );
        expect(executed.status).toBe(200);
        expect(await collectionOf('pages').findOne({ _id: child._id })).toMatchObject({ path: `/hroute-${tag}/moved/a` });
      });

      it('a folder by path moved onto itself names none of its hidden Pages: 404 when nothing is readable, 403 when some is', async () => {
        const tag = randomTag();
        const { policy } = await anchoredPage(`/hroute-${tag}/secret`, [binding('user', alice.user._id, 'manage')]);
        await readyPage(`/hroute-${tag}/secret/confidential`, alice.user, { head: policy });
        await armOn('model');
        const body = { old_path: `/hroute-${tag}/secret`, new_path: `/hroute-${tag}/secret` };
        const hidden = await post('/pages/move-preview', body, as(bob));
        expect({ status: hidden.status, body: hidden.body }).toEqual({ status: 404, body: { error: { code: 'PAGE_NOT_FOUND', message: 'Page not found' } } });
        const hiddenExecute = await post('/pages/rename-subtree', { ...body, previewToken: 'v1.x' }, as(bob));
        expect(hiddenExecute.status).toBe(404);
        expect(JSON.stringify(hiddenExecute.body)).not.toContain('confidential');

        const readable = await publishPolicy(crowi, [binding('user', alice.user._id, 'manage'), binding('user', bob.user._id, 'read')]);
        await readyPage(`/hroute-${tag}/secret/open`, alice.user, { head: readable });
        const partly = await post('/pages/move-preview', body, as(bob));
        expect({ status: partly.status, body: partly.body }).toEqual({ status: 403, body: notGranted });
        const partlyExecute = await post('/pages/rename-subtree', { ...body, previewToken: 'v1.x' }, as(bob));
        expect(partlyExecute.status).toBe(403);
        expect(JSON.stringify(partlyExecute.body)).not.toContain('confidential');
        expect(await markersAndOperations()).toEqual({ markers: 0, operations: 0 });
      });

      it('a destination scope the caller cannot edit: move-preview answers 403', async () => {
        const tag = randomTag();
        const root = await collectionOf('pageaccesspolicies').findOne({ scopeKey: 'root' });
        const page = await readyPage(`/hroute-${tag}/a`, alice.user, { head: root as never });
        await anchoredPage(`/hroute-${tag}/dest`, [binding('user', bob.user._id, 'manage'), binding('user', alice.user._id, 'read')]);
        await armOn('model');
        const answer = await post('/pages/move-preview', { page_id: String(page._id), new_path: `/hroute-${tag}/dest/a` }, as(alice));
        expect({ status: answer.status, body: answer.body }).toEqual({ status: 403, body: notGranted });
        expect(await markersAndOperations()).toEqual({ markers: 0, operations: 0 });
      });

      it('a restore the caller may read but not land: restore-preview answers 403', async () => {
        const tag = randomTag();
        const page = await readyPage(`/hroute-${tag}/landing/a`, alice.user);
        const { policy } = await anchoredPage(`/hroute-${tag}/landing`, [binding('user', alice.user._id, 'manage'), binding('user', bob.user._id, 'read')]);
        await collectionOf('pages').updateOne(
          { _id: page._id },
          { $set: { path: `/trash/hroute-${tag}/landing/a`, status: 'deleted', effectiveAccessPolicyId: policy._id } },
        );
        await armOn('model');
        const answer = await post('/pages/restore-preview', { page_id: String(page._id) }, as(bob));
        expect({ status: answer.status, body: answer.body }).toEqual({ status: 403, body: notGranted });
        expect(await markersAndOperations()).toEqual({ markers: 0, operations: 0 });
      });

      it.each(['legacy', 'model'] as const)('%s: a pages:read-only OAuth token gets 403 INSUFFICIENT_SCOPE from every preview', async (authority) => {
        const root = await collectionOf('pageaccesspolicies').findOne({ scopeKey: 'root' });
        const path = `/hroute-${randomTag()}/a`;
        const page = await readyPage(path, alice.user, { head: root as never });
        await armOn(authority);
        const user = await crowi.model('User').findById(alice.user._id);
        const token = createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user, scopes: ['pages:read'], clientId: 'crowi-cli' });
        for (const [route, body] of [
          ['/pages/move-preview', { page_id: String(page._id), new_path: `${path}-b` }],
          ['/pages/trash-preview', { page_id: String(page._id) }],
          ['/pages/restore-preview', { page_id: String(page._id) }],
        ] as const) {
          const answer = await post(route, body, authHeaders(token));
          expect({ route, status: answer.status, code: answer.body.error?.code }).toEqual({ route, status: 403, code: 'INSUFFICIENT_SCOPE' });
        }
      });
    });

    it('a folder by path with no member the caller can read answers 404 from move-preview, with nothing about it', async () => {
      const tag = randomTag();
      const aliceOnly = await publishPolicy(crowi, [binding('user', alice.user._id, 'manage')], { kind: 'page', anchorPageId: newId() });
      await readyPage(`/hroute-${tag}/folder/secret`, alice.user, { head: aliceOnly });
      await armOn('model');
      const answer = await post('/pages/move-preview', { old_path: `/hroute-${tag}/folder`, new_path: `/hroute-${tag}/moved` }, as(bob));
      expect({ status: answer.status, body: answer.body }).toEqual({ status: 404, body: { error: { code: 'PAGE_NOT_FOUND', message: 'Page not found' } } });
      expect(await markersAndOperations()).toEqual({ markers: 0, operations: 0 });
    });

    it('a busy gate answers 409 AUTHORIZATION_OPERATION_IN_PROGRESS without an operation of its own', async () => {
      const tag = randomTag();
      const root = await collectionOf('pageaccesspolicies').findOne({ scopeKey: 'root' });
      const page = await readyPage(`/hroute-${tag}/a`, alice.user, { head: root as never });
      await armOn('model');
      const preview = await post('/pages/trash-preview', { page_id: String(page._id) }, as(alice));
      await withPointerGateHeld(crowi, async () => {
        const answer = await del(
          { page_id: String(page._id), previewToken: preview.body.previewToken, scopeConfirmationDigest: preview.body.confirmation.scopeEffect?.digest },
          as(alice),
        );
        expect(answer.status).toBe(409);
        expect(answer.body.error.code).toBe('AUTHORIZATION_OPERATION_IN_PROGRESS');
      });
      expect(await collectionOf('pages').findOne({ _id: page._id })).toMatchObject({ path: `/hroute-${tag}/a` });
      expect(await markersAndOperations()).toEqual({ markers: 0, operations: 0 });
    });

    it('answers 202 with the operation id when the operation was accepted but did not finish, and the same key continues it to the 200', async () => {
      const tag = randomTag();
      const root = await collectionOf('pageaccesspolicies').findOne({ scopeKey: 'root' });
      const page = await readyPage(`/hroute-${tag}/a`, alice.user, { head: root as never });
      await armOn('model');
      const preview = await post('/pages/trash-preview', { page_id: String(page._id) }, as(alice));
      const body = {
        page_id: String(page._id),
        previewToken: preview.body.previewToken,
        scopeConfirmationDigest: preview.body.confirmation.scopeEffect?.digest,
      };
      const headers = as(alice);
      // No invalidation port registered: the domain is applied, the operation stays pending.
      const pending = await del(body, headers);
      expect(pending.status).toBe(202);
      expect(pending.body).toEqual({ outcome: 'pending', operationId: expect.any(String) });

      acceptInvalidation();
      await collectionOf('authorizationoperations').updateMany({ state: 'pending' }, { $set: { 'lease.until': new Date(0) } });
      const finished = await del(body, headers);
      expect(finished.status).toBe(200);
      expect(await collectionOf('pages').findOne({ _id: page._id })).toMatchObject({ path: `/trash/hroute-${tag}/a`, status: 'deleted' });
    });
  });
});

describe('pages/list?user=のdata/totalはOWNERのままmodel READ追加で含みPUBLICのままREAD拒否で除外、pagination count一致とlegacy/compare回帰', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const fixtures = require('src/test/authorization-fixtures') as typeof import('src/test/authorization-fixtures');
  const hierarchy = require('src/test/hierarchy-fixtures') as typeof import('src/test/hierarchy-fixtures');
  const cutover = require('src/test/cutover-fixtures') as typeof import('src/test/cutover-fixtures');
  const reconcile = require('src/service/page-access/cutover-reconcile') as typeof import('src/service/page-access/cutover-reconcile');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const PATH_PREFIX = '/hono-ac12-creator-list/';
  let owner: Awaited<ReturnType<typeof createTestUser>>;
  let third: Awaited<ReturnType<typeof createTestUser>>;
  let shared: Types.ObjectId;
  let hidden: Types.ObjectId;

  beforeAll(async () => {
    owner = await createTestUser({ name: 'Ac12 List Owner', username: 'ac12ListOwner', email: 'ac12-list-owner@example.com' });
    third = await createTestUser({ name: 'Ac12 List Third', username: 'ac12ListThird', email: 'ac12-list-third@example.com' });
    const everyone = new Types.ObjectId(await reconcile.readEveryoneHex(crowi));
    const anchored = async (path: string, grant: number, bindings: ReturnType<typeof fixtures.binding>[]) => {
      const page = await hierarchy.readyPage(path, owner.user, { grant });
      const head = await fixtures.publishPolicy(crowi, bindings, { kind: 'page', anchorPageId: page._id });
      await fixtures.collectionOf('pages').updateOne({ _id: page._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: path } });
      return page._id;
    };
    shared = await anchored(`${PATH_PREFIX}shared`, 4, [fixtures.binding('role', everyone, 'read'), fixtures.binding('user', owner.user._id, 'manage')]);
    hidden = await anchored(`${PATH_PREFIX}hidden`, 1, [fixtures.binding('user', owner.user._id, 'manage')]);
  });

  afterAll(async () => {
    setRequestAuthorityForTests(crowi, null);
    await cleanupPathPrefix(PATH_PREFIX);
    await fixtures.resetNonRootPolicies();
  });

  const listOf = async (limit: number, offset: number) => {
    const res = await request(app)
      .get('/api/pages/list')
      .set(authHeaders(third.accessToken))
      .query({ user: String(owner.user._id), limit, offset });
    expect(res.status).toBe(200);
    return { ids: (res.body.pages as { _id: string }[]).map((p) => p._id), total: res.body.total as number };
  };

  it('lists by the model READ of each Page with a total that matches the pages it can return, and keeps the legacy grant rule in legacy and compare', async () => {
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    const model = await listOf(50, 0);
    expect(model.ids).toContain(String(shared));
    expect(model.ids).not.toContain(String(hidden));
    expect(model.total).toBe(model.ids.length);
    // Paging through one at a time reaches exactly `total` Pages.
    const paged: string[] = [];
    for (let offset = 0; offset < model.total + 1; offset++) paged.push(...(await listOf(1, offset)).ids);
    expect(paged.sort()).toEqual([...model.ids].sort());
    setRequestAuthorityForTests(crowi, null);

    for (const mode of ['legacy', 'compare'] as const) {
      const legacy = await cutover.withCutoverSnapshot(crowi, { mode }, () => listOf(50, 0));
      expect({ mode, shared: legacy.ids.includes(String(shared)), hidden: legacy.ids.includes(String(hidden)), total: legacy.total }).toEqual({
        mode,
        shared: false,
        hidden: true,
        total: legacy.ids.length,
      });
    }
  });
});

describe('frozenのvisibility/claim-addがoperation・予約・Page mutation前409、認証/scope/hidden優先、書込不要allow read、token/plugin command bypass拒否、frozen新規create拒否、model非PUBLIC初期ACLはportal正規化/seed前409、public/省略は親継承、token/plugin/background/system共通', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const fixtures = require('src/test/authorization-fixtures') as typeof import('src/test/authorization-fixtures');
  const cutover = require('src/test/cutover-fixtures') as typeof import('src/test/cutover-fixtures');
  const policies = require('src/models/page-access-policy') as typeof import('src/models/page-access-policy');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const PATH_PREFIX = '/hono-ac13-frozen/';
  const FROZEN = { error: { code: 'AUTHORIZATION_FROZEN', message: 'Authorization changes are frozen' } };
  let owner: Awaited<ReturnType<typeof createTestUser>>;
  let claimant: Awaited<ReturnType<typeof createTestUser>>;
  let stranger: Awaited<ReturnType<typeof createTestUser>>;

  beforeAll(async () => {
    owner = await createTestUser({ name: 'Ac13 Owner', username: 'ac13FrozenOwner', email: 'ac13-frozen-owner@example.com' });
    claimant = await createTestUser({ name: 'Ac13 Claimant', username: 'ac13FrozenClaimant', email: 'ac13-frozen-claimant@example.com' });
    stranger = await createTestUser({ name: 'Ac13 Stranger', username: 'ac13FrozenStranger', email: 'ac13-frozen-stranger@example.com' });
  });

  afterEach(async () => {
    setRequestAuthorityForTests(crowi, null);
    await cutover.resetCutover(crowi);
    await cleanupPathPrefix(PATH_PREFIX);
  });

  const frozen = <T>(fn: () => Promise<T>) => cutover.withCutoverSnapshot(crowi, { mode: 'frozen' }, fn);
  const operations = () => fixtures.collectionOf('authorizationoperations').countDocuments({});

  it('refuses a visibility change and a new link claim with 409 before any operation, reservation or Page write, after authentication and hiding', async () => {
    const restricted = await createPageViaApi(owner.accessToken, `${PATH_PREFIX}restricted`, '# r', 2);
    const ownerOnly = await createPageViaApi(owner.accessToken, `${PATH_PREFIX}owner-only`, '# o', 4);
    const before = await fixtures.collectionOf('pages').findOne({ _id: new Types.ObjectId(restricted._id) });
    const operationsBefore = await operations();
    await frozen(async () => {
      const grant = await request(app).put('/api/pages/grant').set(authHeaders(owner.accessToken)).send({ page_id: restricted._id, grant: 4 });
      expect({ status: grant.status, body: grant.body }).toEqual({ status: 409, body: FROZEN });
      const claim = await request(app)
        .post('/api/pages/link-access')
        .set(authHeaders(claimant.accessToken))
        .send({ page_id: restricted._id, access: await accessKeyFor(crowi, restricted._id) });
      expect({ status: claim.status, body: claim.body }).toEqual({ status: 409, body: FROZEN });

      // Authentication and the hiding of a Page the caller cannot read come first.
      expect((await request(app).put('/api/pages/grant').send({ page_id: restricted._id, grant: 4 })).status).toBe(401);
      const hiddenGrant = await request(app).put('/api/pages/grant').set(authHeaders(stranger.accessToken)).send({ page_id: ownerOnly._id, grant: 1 });
      expect(hiddenGrant.status).not.toBe(409);
      expect(hiddenGrant.body.error?.code).not.toBe('AUTHORIZATION_FROZEN');
      const hiddenClaim = await request(app)
        .post('/api/pages/link-access')
        .set(authHeaders(stranger.accessToken))
        .send({ page_id: ownerOnly._id, access: await accessKeyFor(crowi, ownerOnly._id) });
      expect(hiddenClaim.body.error?.code).not.toBe('AUTHORIZATION_FROZEN');

      // A read that needs no write is still answered: the owner's own claim and the plain page read.
      expect(
        (
          await request(app)
            .post('/api/pages/link-access')
            .set(authHeaders(owner.accessToken))
            .send({ page_id: restricted._id, access: await accessKeyFor(crowi, restricted._id) })
        ).status,
      ).toBe(200);
      expect((await request(app).get('/api/pages').query({ page_id: restricted._id }).set(authHeaders(owner.accessToken))).status).toBe(200);
    });
    expect(await operations()).toBe(operationsBefore);
    expect(await fixtures.collectionOf('userauthorizationstates').countDocuments({ userId: claimant.user._id })).toBe(0);
    expect(await fixtures.collectionOf('pages').findOne({ _id: new Types.ObjectId(restricted._id) })).toEqual(before);
  });

  it('refuses every new Page while frozen, through HTTP and through a direct command, and writes nothing', async () => {
    await frozen(async () => {
      const res = await request(app)
        .post('/api/pages')
        .set(authHeaders(owner.accessToken))
        .send({ path: `${PATH_PREFIX}new`, body: 'x' });
      expect({ status: res.status, body: res.body }).toEqual({ status: 409, body: FROZEN });
      // A plugin or a background job reaches the same command and is refused the same way.
      await expect(
        crowi.model('Page').createPage(`${PATH_PREFIX}plugin`, 'x', owner.user, { creation: { kind: 'user', actorId: owner.user._id } }),
      ).rejects.toMatchObject({ code: 'authorization-frozen' });
    });
    expect(await fixtures.collectionOf('pages').countDocuments({ path: { $regex: `^${PATH_PREFIX}` } })).toBe(0);
  });

  it('under the model authority refuses a private initial ACL before the portal rewrite or the seed, and inherits the parent for a public or omitted one', async () => {
    await enableArmsForTest('page-marker-producers');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    await cutover
      .withCutoverSnapshot(crowi, { mode: 'model' }, async () => {
        for (const [path, grant] of [
          [`${PATH_PREFIX}owner`, 4],
          [`${PATH_PREFIX}specified`, 3],
          [`${PATH_PREFIX}restricted`, 2],
          [`${PATH_PREFIX}portal/`, 4],
        ] as const) {
          const res = await request(app).post('/api/pages').set(authHeaders(owner.accessToken)).send({ path, body: 'x', grant });
          expect({ path, status: res.status, body: res.body }).toEqual({ path, status: 409, body: FROZEN });
        }
        expect(await fixtures.collectionOf('pages').countDocuments({ path: { $regex: `^${PATH_PREFIX}` } })).toBe(0);
        expect(await crowi.model('Revision').countDocuments({ path: { $regex: `^${PATH_PREFIX}` } })).toBe(0);

        const root = await policies.readPolicyByScope(crowi, { kind: 'root' });
        for (const [path, grant] of [
          [`${PATH_PREFIX}public`, 1],
          [`${PATH_PREFIX}omitted`, undefined],
        ] as const) {
          const res = await request(app)
            .post('/api/pages')
            .set(authHeaders(owner.accessToken))
            .send(grant === undefined ? { path, body: 'x' } : { path, body: 'x', grant });
          expect({ path, status: res.status }).toEqual({ path, status: 200 });
          const row = await fixtures.collectionOf('pages').findOne({ path });
          expect(String(row?.effectiveAccessPolicyId)).toBe(String(root?._id));
        }
      })
      .finally(() => resetArmsForTest());
  });
});
