import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { binding, collectionOf, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import * as cutover from 'src/test/cutover-fixtures';
import * as hierarchy from 'src/test/hierarchy-fixtures';
import * as helpers from 'src/test/page-write-helpers';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import request from 'supertest';

describe('GET /pages answers a live Page the caller may not read with 403, and keeps every other hidden case at 404', () => {
  const PREFIX = '/direct-read/';
  type Seeded = Awaited<ReturnType<typeof createTestUser>>;
  let owner: Seeded;
  let stranger: Seeded;

  beforeAll(async () => {
    owner = await createTestUser({ name: 'Direct Owner', username: 'directReadOwner', email: 'direct-read-owner@example.com' });
    stranger = await createTestUser({ name: 'Direct Stranger', username: 'directReadStranger', email: 'direct-read-stranger@example.com' });
  });

  afterEach(async () => {
    setRequestAuthorityForTests(crowi, null);
    await cutover.resetCutover(crowi);
    await helpers.resetArmsForTest();
    await collectionOf('pages').deleteMany({ path: { $regex: `^(/trash)?${PREFIX}` } });
    await collectionOf('userauthorizationstates').deleteMany({});
    await resetNonRootPolicies();
  });

  /** A Page under a policy of its own that names only the owner, unless `bindings` says otherwise. */
  const anchored = async (path: string, options: { status?: string; bindings?: Parameters<typeof publishPolicy>[1] } = {}) => {
    const page = await hierarchy.readyPage(path, owner.user, { status: options.status });
    const head = await publishPolicy(crowi, options.bindings ?? [binding('user', owner.user._id, 'manage')], { kind: 'page', anchorPageId: page._id });
    await collectionOf('pages').updateOne({ _id: page._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: page.path } });
    return { id: String(page._id), head };
  };

  const asModel = async <T>(fn: () => Promise<T>) => {
    await helpers.enableArmsForTest('model-authority');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    return cutover.withCutoverSnapshot(crowi, { mode: 'model' }, fn);
  };

  const readByPath = (path: string, token: string) => request(app).get('/api/pages').query({ path }).set(authHeaders(token));
  const readById = (id: string, token: string) => request(app).get('/api/pages').query({ page_id: id }).set(authHeaders(token));
  const answer = (res: request.Response) => ({ status: res.status, code: res.body.error?.code });

  it('answers a malformed page id as not found, and lists nothing for a malformed user id', async () => {
    for (const id of ['not-an-id', '123']) {
      expect(answer(await readById(id, owner.accessToken))).toEqual({ status: 404, code: 'PAGE_NOT_FOUND' });
      const listed = await request(app).get('/api/pages/list').query({ user: id }).set(authHeaders(owner.accessToken));
      expect(listed.status).toBe(200);
      expect(listed.body).toMatchObject({ pages: [], total: 0 });
    }
  });

  it('answers 403 PAGE_NOT_GRANTED by path, by id and at a revision, and still lets a reader through', async () => {
    const portal = await anchored(`${PREFIX}salary/`);
    const revision = String((await crowi.model('Page').findById(portal.id))?.revision);
    await asModel(async () => {
      expect(answer(await readByPath(`${PREFIX}salary/`, stranger.accessToken))).toEqual({ status: 403, code: 'PAGE_NOT_GRANTED' });
      expect(answer(await readById(portal.id, stranger.accessToken))).toEqual({ status: 403, code: 'PAGE_NOT_GRANTED' });
      const atRevision = await request(app)
        .get('/api/pages')
        .query({ path: `${PREFIX}salary/`, revision_id: revision })
        .set(authHeaders(stranger.accessToken));
      expect(answer(atRevision)).toEqual({ status: 403, code: 'PAGE_NOT_GRANTED' });
      expect((await readByPath(`${PREFIX}salary/`, owner.accessToken)).status).toBe(200);
    });
  });

  it('answers 404 for no Page, for its trailing-slash twin, for another user’s draft, for a trashed Page and for a stub whose target is denied', async () => {
    await anchored(`${PREFIX}salary/`);
    const draft = await anchored(`${PREFIX}draft`, {
      status: 'draft',
      bindings: [binding('user', stranger.user._id, 'read'), binding('user', owner.user._id, 'manage')],
    });
    const trashed = await anchored(`/trash${PREFIX}gone`, { status: 'deleted' });
    const target = await anchored(`${PREFIX}target`);
    const stubPolicy = await publishPolicy(crowi, [binding('user', stranger.user._id, 'read')]);
    await hierarchy.rawStub(`${PREFIX}moved`, `${PREFIX}target`, { head: stubPolicy, creator: owner.user._id });

    await asModel(async () => {
      expect(answer(await readByPath(`${PREFIX}nothing-here`, stranger.accessToken))).toEqual({ status: 404, code: 'PAGE_NOT_FOUND' });
      expect(answer(await readByPath(`${PREFIX}salary`, stranger.accessToken))).toEqual({ status: 404, code: 'PAGE_NOT_FOUND' });
      expect(answer(await readByPath(`${PREFIX}draft`, stranger.accessToken))).toEqual({ status: 404, code: 'PAGE_NOT_FOUND' });
      expect(answer(await readById(draft.id, stranger.accessToken))).toEqual({ status: 404, code: 'PAGE_NOT_FOUND' });
      expect(answer(await readById(trashed.id, stranger.accessToken))).toEqual({ status: 404, code: 'PAGE_NOT_FOUND' });
      expect(answer(await readByPath(`${PREFIX}moved`, stranger.accessToken))).toEqual({ status: 404, code: 'PAGE_NOT_FOUND' });
      expect(answer(await readById(target.id, stranger.accessToken))).toEqual({ status: 403, code: 'PAGE_NOT_GRANTED' });
    });
  });

  it('keeps the denied Page out of the listing and the sidebar tree, folder included, while a readable sibling stays', async () => {
    const portal = await anchored(`${PREFIX}salary/`);
    const child = await hierarchy.readyPage(`${PREFIX}salary/2026`, owner.user);
    await collectionOf('pages').updateOne({ _id: child._id }, { $set: { effectiveAccessPolicyId: portal.head._id, authorizationPath: `${PREFIX}salary/` } });
    await anchored(`${PREFIX}open`, { bindings: [binding('user', stranger.user._id, 'read'), binding('user', owner.user._id, 'manage')] });

    await asModel(async () => {
      const list = await request(app).get('/api/pages/list').query({ path: PREFIX }).set(authHeaders(stranger.accessToken));
      expect(list.status).toBe(200);
      expect(list.body.pages.map((page: { path: string }) => page.path)).toEqual([`${PREFIX}open`]);

      const tree = await request(app).get('/api/pages/children').query({ path: PREFIX }).set(authHeaders(stranger.accessToken));
      expect(tree.status).toBe(200);
      const paths = tree.body.children.map((segment: { path: string }) => segment.path);
      expect(paths).toContain(`${PREFIX}open/`);
      expect(paths.filter((path: string) => path.includes('salary'))).toEqual([]);
    });
  });

  it('refuses a create at the occupied path with the R-1 draft answer, telling no more than the 403 does', async () => {
    await anchored(`${PREFIX}salary/`);
    await asModel(async () => {
      const created = await request(app)
        .post('/api/pages')
        .set(authHeaders(stranger.accessToken))
        .send({ path: `${PREFIX}salary/`, body: 'x' });
      expect(answer(created)).toEqual({ status: 400, code: 'PAGE_EXISTS' });
      const draft = await request(app)
        .post('/api/pages/drafts')
        .set(authHeaders(stranger.accessToken))
        .send({ path: `${PREFIX}salary/` });
      expect({ status: draft.status, body: draft.body }).toEqual({
        status: 400,
        body: { error: 'invalid_path', message: 'Page is not granted for the user' },
      });
    });
  });
});
