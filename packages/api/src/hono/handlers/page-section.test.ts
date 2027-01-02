import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { binding, collectionOf, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import * as cutover from 'src/test/cutover-fixtures';
import * as hierarchy from 'src/test/hierarchy-fixtures';
import * as helpers from 'src/test/page-write-helpers';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createPageViaApi, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import request from 'supertest';

describe('GET /pages/section', () => {
  const PREFIX = '/page-section-test/';
  type Seeded = Awaited<ReturnType<typeof createTestUser>>;
  let owner: Seeded;
  let stranger: Seeded;
  let pageId: string;
  let firstRevisionId: string;
  let secondRevisionId: string;
  const V1 = '# Top\nintro\n\n## Alpha <b>x</b>\nalpha v1\n\n## Beta\nbeta';
  const V2 = '# Top\nintro\n\n## Alpha <b>x</b>\nalpha v2\n\n## Beta\nbeta';

  const section = (query: Record<string, string>, token = owner.accessToken) => request(app).get('/api/pages/section').query(query).set(authHeaders(token));
  const full = (query: Record<string, string>, token = owner.accessToken) => request(app).get('/api/pages').query(query).set(authHeaders(token));
  const answer = (res: request.Response) => ({ status: res.status, code: res.body.error?.code });

  beforeAll(async () => {
    owner = await createTestUser({ name: 'Section Owner', username: 'sectionOwner', email: 'section-owner@example.com' });
    stranger = await createTestUser({ name: 'Section Stranger', username: 'sectionStranger', email: 'section-stranger@example.com' });

    const created = (await createPageViaApi(owner.accessToken, `${PREFIX}doc`, V1)) as { _id: string; revision: { _id: string } };
    pageId = created._id;
    firstRevisionId = String(created.revision._id);
    const updated = await request(app).put('/api/pages').set(authHeaders(owner.accessToken)).send({ page_id: pageId, body: V2, revision_id: firstRevisionId });
    expect(updated.status).toBe(200);
    secondRevisionId = String(updated.body.page.revision._id);
  });

  afterAll(async () => {
    await collectionOf('pages').deleteMany({ path: { $regex: `^${PREFIX}` } });
  });

  it('returns the section with the raw heading text and the selected revision (AC-9)', async () => {
    const res = await section({ path: `${PREFIX}doc`, anchor: 'alpha-x' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      section: {
        pageId,
        path: `${PREFIX}doc`,
        revisionId: secondRevisionId,
        anchorId: 'alpha-x',
        level: 2,
        text: 'Alpha <b>x</b>',
        body: '## Alpha <b>x</b>\nalpha v2',
      },
    });
  });

  it('reads an older revision by path or page_id + revision_id, never a foreign or malformed one (AC-10)', async () => {
    const past = await section({ path: `${PREFIX}doc`, revision_id: firstRevisionId, anchor: 'alpha-x' });
    expect(past.status).toBe(200);
    expect(past.body.section).toMatchObject({ revisionId: firstRevisionId, body: '## Alpha <b>x</b>\nalpha v1' });

    const byId = await section({ page_id: pageId, revision_id: firstRevisionId, anchor: 'alpha-x' });
    expect(byId.status).toBe(200);
    expect(byId.body.section).toMatchObject({ revisionId: firstRevisionId, body: '## Alpha <b>x</b>\nalpha v1' });

    expect(answer(await section({ page_id: 'nope', anchor: 'alpha-x' }))).toEqual({ status: 404, code: 'PAGE_NOT_FOUND' });

    const other = (await createPageViaApi(owner.accessToken, `${PREFIX}other`, V1)) as { _id: string; revision: { _id: string } };
    for (const revision_id of [String(other.revision._id), '000000000000000000000000', 'nope']) {
      for (const page of [{ page_id: pageId }, { path: `${PREFIX}doc` }]) {
        expect(answer(await section({ ...page, revision_id, anchor: 'alpha-x' }))).toEqual({ status: 404, code: 'PAGE_NOT_FOUND' });
      }
    }
  });

  it('keeps the five failure answers apart (AC-11)', async () => {
    const missingPage = await section({ path: `${PREFIX}nothing-here`, anchor: 'top' });
    expect(answer(missingPage)).toEqual({ status: 404, code: 'PAGE_NOT_FOUND' });
    expect(answer(await section({ anchor: 'top' }))).toEqual({ status: 404, code: 'PAGE_NOT_FOUND' });

    const missingSection = await section({ path: `${PREFIX}doc`, anchor: 'nope' });
    expect(answer(missingSection)).toEqual({ status: 404, code: 'PAGE_SECTION_NOT_FOUND' });
    expect(missingSection.body.error.message).toBe('Section not found');

    const noAnchor = await section({ path: `${PREFIX}doc` });
    expect(answer(noAnchor)).toEqual({ status: 400, code: 'VALIDATION_ERROR' });
    expect(answer(await section({ path: `${PREFIX}doc`, anchor: '' }))).toEqual({ status: 400, code: 'VALIDATION_ERROR' });
  });

  it('refuses an artifact page with 422 PAGE_CONTENT_TYPE_UNSUPPORTED (AC-11)', async () => {
    const Page = crowi.model('Page');
    const Revision = crowi.model('Revision');
    const page = await Page.create({ path: `${PREFIX}artifact`, creator: owner.user._id, lastUpdateUser: owner.user._id });
    const html = '<!doctype html><html><body><h2>Hi</h2></body></html>';
    const revision = await Revision.prepareRevision(page, html, owner.user, { contentType: 'artifact', artifactPreWrite: { ok: true as const, body: html } });
    await helpers.pushRevisionForTest(page, revision, owner.user);

    const res = await section({ path: `${PREFIX}artifact`, anchor: 'hi' });
    expect(answer(res)).toEqual({ status: 422, code: 'PAGE_CONTENT_TYPE_UNSUPPORTED' });
  });

  it('rejects a token without pages:read with 403 INSUFFICIENT_SCOPE (AC-12)', async () => {
    const token = createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user: owner.user, scopes: ['comments:read'], clientId: 'crowi-cli' });
    const res = await section({ path: `${PREFIX}doc`, anchor: 'top' }, token);
    expect(answer(res)).toEqual({ status: 403, code: 'INSUFFICIENT_SCOPE' });
    expect(
      (
        await request(app)
          .get('/api/pages/section')
          .query({ path: `${PREFIX}doc`, anchor: 'top' })
      ).status,
    ).toBe(401);
  });

  describe('read authorization matches GET /pages (AC-11)', () => {
    afterEach(async () => {
      setRequestAuthorityForTests(crowi, null);
      await cutover.resetCutover(crowi);
      await helpers.resetArmsForTest();
      await collectionOf('userauthorizationstates').deleteMany({});
      await resetNonRootPolicies();
    });

    const anchored = async (path: string, options: { status?: string; bindings?: Parameters<typeof publishPolicy>[1] } = {}) => {
      const page = await hierarchy.readyPage(path, owner.user, { status: options.status });
      const head = await publishPolicy(crowi, options.bindings ?? [binding('user', owner.user._id, 'manage')], { kind: 'page', anchorPageId: page._id });
      await collectionOf('pages').updateOne({ _id: page._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: page.path } });
      return { id: String(page._id) };
    };

    const asModel = async <T>(fn: () => Promise<T>) => {
      await helpers.enableArmsForTest('model-authority');
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      return cutover.withCutoverSnapshot(crowi, { mode: 'model' }, fn);
    };

    it('answers a denied live page, another user’s draft and a missing page exactly as GET /pages does', async () => {
      const denied = await anchored(`${PREFIX}denied`);
      const revision = String((await crowi.model('Page').findById(denied.id))?.revision);
      const draft = await anchored(`${PREFIX}draft`, {
        status: 'draft',
        bindings: [binding('user', stranger.user._id, 'read'), binding('user', owner.user._id, 'manage')],
      });

      await asModel(async () => {
        const queries: Array<[Record<string, string>, { status: number; code: string }]> = [
          [{ path: `${PREFIX}denied` }, { status: 403, code: 'PAGE_NOT_GRANTED' }],
          [{ page_id: denied.id }, { status: 403, code: 'PAGE_NOT_GRANTED' }],
          [
            { path: `${PREFIX}denied`, revision_id: revision },
            { status: 403, code: 'PAGE_NOT_GRANTED' },
          ],
          [{ path: `${PREFIX}draft` }, { status: 404, code: 'PAGE_NOT_FOUND' }],
          [{ page_id: draft.id }, { status: 404, code: 'PAGE_NOT_FOUND' }],
          [{ path: `${PREFIX}missing` }, { status: 404, code: 'PAGE_NOT_FOUND' }],
        ];
        for (const [query, expected] of queries) {
          expect(answer(await section({ ...query, anchor: 'x' }, stranger.accessToken))).toEqual(expected);
          expect(answer(await full(query, stranger.accessToken))).toEqual(expected);
        }
      });
    });
  });
});
