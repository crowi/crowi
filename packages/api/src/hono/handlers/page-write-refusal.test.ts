import { Types } from 'mongoose';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { binding, collectionOf, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import * as cutover from 'src/test/cutover-fixtures';
import * as hierarchy from 'src/test/hierarchy-fixtures';
import * as helpers from 'src/test/page-write-helpers';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import request from 'supertest';

describe('PUT /pages and POST /pages/revert-to-revision explain a refused write to a caller who can read the Page', () => {
  const PREFIX = '/write-refusal/';
  type Seeded = Awaited<ReturnType<typeof createTestUser>>;
  let owner: Seeded;
  let stranger: Seeded;

  beforeAll(async () => {
    owner = await createTestUser({ name: 'Refusal Owner', username: 'refusalOwner', email: 'refusal-owner@example.com' });
    stranger = await createTestUser({ name: 'Refusal Stranger', username: 'refusalStranger', email: 'refusal-stranger@example.com' });
  });

  afterEach(async () => {
    setRequestAuthorityForTests(crowi, null);
    await cutover.resetCutover(crowi);
    await helpers.resetArmsForTest();
    await collectionOf('pages').deleteMany({ path: { $regex: `^(/trash)?${PREFIX}` } });
    await collectionOf('userauthorizationstates').deleteMany({});
    await resetNonRootPolicies();
  });

  const LEVEL_REFUSAL = { error: { code: 'PAGE_NOT_GRANTED', message: 'Page is not granted for the user', details: { requiredLevel: 'edit' } } };
  const NOT_FOUND = { error: { code: 'PAGE_NOT_FOUND', message: 'Page not found' } };

  /** A Page under a policy of its own: the owner manages it and the stranger holds `level` (or nothing). */
  const anchored = async (path: string, level: 'none' | 'read' | 'comment' | 'edit' | 'manage', options: { status?: string } = {}) => {
    const page = await hierarchy.readyPage(path, owner.user, { status: options.status });
    const bindings = [binding('user', owner.user._id, 'manage'), ...(level === 'none' ? [] : [binding('user', stranger.user._id, level)])];
    const head = await publishPolicy(crowi, bindings, { kind: 'page', anchorPageId: page._id });
    await collectionOf('pages').updateOne({ _id: page._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: page.path } });
    return { id: String(page._id), revision: String(page.revision) };
  };

  const asModel = async <T>(fn: () => Promise<T>) => {
    await helpers.enableArmsForTest('model-authority');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    return cutover.withCutoverSnapshot(crowi, { mode: 'model' }, fn);
  };

  const update = (page: { id: string }, token: string, body = 'edited') =>
    request(app).put('/api/pages').set(authHeaders(token)).send({ page_id: page.id, body });
  const revert = (page: { id: string }, revisionId: string, token: string) =>
    request(app).post('/api/pages/revert-to-revision').set(authHeaders(token)).send({ page_id: page.id, revision_id: revisionId });
  const pointerOf = async (id: string) => String((await collectionOf('pages').findOne({ _id: new Types.ObjectId(id) }))?.revision);

  it.each(['read', 'comment'] as const)('answers 403 with the required level for a %s holder, and writes nothing', async (level) => {
    const page = await anchored(`${PREFIX}${level}`, level);
    const revisions = await collectionOf('revisions').countDocuments({});
    await asModel(async () => {
      const updated = await update(page, stranger.accessToken);
      expect({ status: updated.status, body: updated.body }).toEqual({ status: 403, body: LEVEL_REFUSAL });
      const reverted = await revert(page, page.revision, stranger.accessToken);
      expect({ status: reverted.status, body: reverted.body }).toEqual({ status: 403, body: LEVEL_REFUSAL });
    });
    expect(await pointerOf(page.id)).toBe(page.revision);
    expect(await collectionOf('revisions').countDocuments({})).toBe(revisions);
  });

  it('lets an editor and a manager through, so the 403 is about level only', async () => {
    const edit = await anchored(`${PREFIX}edit`, 'edit');
    const manage = await anchored(`${PREFIX}manage`, 'manage');
    await asModel(async () => {
      expect((await update(edit, stranger.accessToken)).status).toBe(200);
      expect((await update(manage, stranger.accessToken)).status).toBe(200);
    });
  });

  it('keeps an unreadable, missing, trashed or other-user draft Page at the same 404 with no details', async () => {
    const hidden = await anchored(`${PREFIX}hidden`, 'none');
    const trashed = await anchored(`/trash${PREFIX}gone`, 'read', { status: 'deleted' });
    const draft = await anchored(`${PREFIX}draft`, 'edit', { status: 'draft' });
    const missing = { id: String(new Types.ObjectId()), revision: String(new Types.ObjectId()) };
    await asModel(async () => {
      for (const page of [hidden, trashed, draft, missing]) {
        const updated = await update(page, stranger.accessToken);
        expect({ status: updated.status, body: updated.body }).toEqual({ status: 404, body: NOT_FOUND });
        const reverted = await revert(page, page.revision, stranger.accessToken);
        expect({ status: reverted.status, body: reverted.body }).toEqual({ status: 404, body: NOT_FOUND });
      }
    });
  });

  it('answers the same refusal whether or not the revision to restore exists', async () => {
    const page = await anchored(`${PREFIX}revision`, 'read');
    const other = await anchored(`${PREFIX}other-page`, 'read');
    await asModel(async () => {
      for (const revisionId of [page.revision, other.revision, String(new Types.ObjectId())]) {
        const res = await revert(page, revisionId, stranger.accessToken);
        expect({ status: res.status, body: res.body }).toEqual({ status: 403, body: LEVEL_REFUSAL });
      }
    });
  });

  it('keeps an edit holder’s missing revision a 404 and a stale lock a 409', async () => {
    const page = await anchored(`${PREFIX}edit-holder`, 'edit');
    await asModel(async () => {
      const missing = await revert(page, String(new Types.ObjectId()), stranger.accessToken);
      expect({ status: missing.status, body: missing.body }).toEqual({ status: 404, body: NOT_FOUND });
      const stale = await request(app)
        .put('/api/pages')
        .set(authHeaders(stranger.accessToken))
        .send({ page_id: page.id, body: 'x', revision_id: String(new Types.ObjectId()) });
      expect(stale.status).toBe(409);
    });
  });

  it('answers a missing pages:write scope with INSUFFICIENT_SCOPE before looking at the Page', async () => {
    const page = await anchored(`${PREFIX}scope`, 'read');
    const token = createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user: stranger.user, scopes: ['pages:read'], clientId: 'crowi-cli' });
    await asModel(async () => {
      for (const res of [await update(page, token), await revert(page, page.revision, token)]) {
        expect(res.status).toBe(403);
        expect(res.body.error).toMatchObject({ code: 'INSUFFICIENT_SCOPE', details: { requiredScope: 'pages:write' } });
      }
      const missing = await update({ id: String(new Types.ObjectId()) }, token);
      expect(missing.status).toBe(403);
      expect(missing.body.error.code).toBe('INSUFFICIENT_SCOPE');
    });
  });

  it('adds no explanation under legacy authority', async () => {
    const page = await hierarchy.readyPage(`${PREFIX}legacy`, owner.user, { grant: 2 });
    const res = await update({ id: String(page._id) }, stranger.accessToken);
    expect({ status: res.status, body: res.body }).toEqual({ status: 404, body: NOT_FOUND });
  });

  it('leaves creation refusals aligned with R-1', async () => {
    await anchored(`${PREFIX}occupied/`, 'read');
    await asModel(async () => {
      const created = await request(app)
        .post('/api/pages')
        .set(authHeaders(stranger.accessToken))
        .send({ path: `${PREFIX}occupied/`, body: 'x' });
      expect(created.status).toBe(400);
      expect(created.body.error.code).toBe('PAGE_EXISTS');
      const draft = await request(app)
        .post('/api/pages/drafts')
        .set(authHeaders(stranger.accessToken))
        .send({ path: `${PREFIX}occupied/` });
      expect(draft.status).toBe(400);
      expect(draft.body).toEqual({ error: 'invalid_path', message: 'Page is not granted for the user' });
      expect(JSON.stringify(draft.body)).not.toContain('requiredLevel');
      expect(JSON.stringify(draft.body)).not.toContain('PAGE_NOT_GRANTED');
    });
  });

  it('keeps redirect stubs, malformed evidence and other lifecycle targets at the same 404', async () => {
    const head = await publishPolicy(crowi, [binding('user', stranger.user._id, 'read')]);
    const stub = await hierarchy.rawStub(`${PREFIX}stub`, `${PREFIX}elsewhere`, { head });
    const malformed = await anchored(`${PREFIX}malformed`, 'read');
    await collectionOf('pages').updateOne({ _id: new Types.ObjectId(malformed.id) }, { $set: { effectiveAccessPolicyId: new Types.ObjectId() } });
    const transitioning = await anchored(`${PREFIX}transition`, 'read');
    await collectionOf('pages').updateOne({ _id: new Types.ObjectId(transitioning.id) }, { $set: { redirectTo: `${PREFIX}moved` } });
    await asModel(async () => {
      for (const page of [{ id: String(stub), revision: String(new Types.ObjectId()) }, malformed, transitioning]) {
        const updated = await update(page, stranger.accessToken);
        expect({ status: updated.status, body: updated.body }).toEqual({ status: 404, body: NOT_FOUND });
        const reverted = await revert(page, page.revision, stranger.accessToken);
        expect({ status: reverted.status, body: reverted.body }).toEqual({ status: 404, body: NOT_FOUND });
      }
    });
  });

  it('explains a refusal on the caller’s own draft only while the read entry allows it', async () => {
    const draft = await hierarchy.readyPage(`${PREFIX}own-draft`, stranger.user, { status: 'draft' });
    const head = await publishPolicy(crowi, [binding('user', owner.user._id, 'manage'), binding('user', stranger.user._id, 'read')], {
      kind: 'page',
      anchorPageId: draft._id,
    });
    await collectionOf('pages').updateOne({ _id: draft._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: draft.path } });
    const page = { id: String(draft._id) };
    await asModel(async () => {
      const readable = await update(page, stranger.accessToken);
      expect([403, 404]).toContain(readable.status);
      if (readable.status === 403) expect(readable.body).toEqual(LEVEL_REFUSAL);
    });
    const hidden = await anchored(`${PREFIX}other-draft`, 'none', { status: 'draft' });
    await asModel(async () => {
      const res = await update(hidden, stranger.accessToken);
      expect({ status: res.status, body: res.body }).toEqual({ status: 404, body: NOT_FOUND });
    });
  });

  describe('scope guard and credentials', () => {
    const tokenWith = (scopes: string[]) =>
      createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user: stranger.user, scopes: scopes as never, clientId: 'crowi-cli' });

    it('answers INSUFFICIENT_SCOPE for a read-only or empty scope before any target lookup', async () => {
      const page = await anchored(`${PREFIX}scope-lookup`, 'read');
      const Page = crowi.model('Page');
      const Revision = crowi.model('Revision');
      await asModel(async () => {
        for (const scopes of [['pages:read'], []]) {
          const pageSpy = jest.spyOn(Page, 'findById');
          const revisionSpy = jest.spyOn(Revision, 'findById');
          const token = tokenWith(scopes);
          for (const res of [await update(page, token), await revert(page, page.revision, token)]) {
            expect(res.status).toBe(403);
            expect(res.body.error.code).toBe('INSUFFICIENT_SCOPE');
            expect(res.headers['www-authenticate']).toBeDefined();
          }
          expect(pageSpy).not.toHaveBeenCalled();
          expect(revisionSpy).not.toHaveBeenCalled();
          jest.restoreAllMocks();
        }
      });
    });

    it('treats pages:write, the umbrella write scope and a Web session as past the scope guard, so the level refusal shows', async () => {
      const page = await anchored(`${PREFIX}scope-ok`, 'read');
      await asModel(async () => {
        for (const token of [tokenWith(['pages:write']), tokenWith(['write']), stranger.accessToken]) {
          const updated = await update(page, token);
          expect({ status: updated.status, body: updated.body }).toEqual({ status: 403, body: LEVEL_REFUSAL });
          const reverted = await revert(page, page.revision, token);
          expect({ status: reverted.status, body: reverted.body }).toEqual({ status: 403, body: LEVEL_REFUSAL });
        }
      });
    });

    it('applies the same scope guard and level refusal to a personal access token', async () => {
      const page = await anchored(`${PREFIX}pat`, 'read');
      const PersonalAccessToken = crowi.model('PersonalAccessToken');
      const patWith = async (scopes: string[]) => {
        const { token, tokenHash } = PersonalAccessToken.generateToken();
        await PersonalAccessToken.create({ tokenHash, userId: stranger.user._id, name: `refusal-${scopes.join('-') || 'none'}`, scopes });
        return token;
      };
      try {
        await asModel(async () => {
          const readOnly = await patWith(['pages:read']);
          for (const res of [await update(page, readOnly), await revert(page, page.revision, readOnly)]) {
            expect(res.status).toBe(403);
            expect(res.body.error.code).toBe('INSUFFICIENT_SCOPE');
          }
          const writer = await patWith(['pages:write']);
          const updated = await update(page, writer);
          expect({ status: updated.status, body: updated.body }).toEqual({ status: 403, body: LEVEL_REFUSAL });
          const reverted = await revert(page, page.revision, writer);
          expect({ status: reverted.status, body: reverted.body }).toEqual({ status: 403, body: LEVEL_REFUSAL });
        });
      } finally {
        await PersonalAccessToken.deleteMany({ userId: stranger.user._id });
      }
    });
  });

  describe('compare and frozen keep the legacy binary outcome', () => {
    const underCutover = async <T>(mode: 'compare' | 'frozen', fn: () => Promise<T>) => cutover.withCutoverSnapshot(crowi, { mode }, fn);

    it.each(['legacy', 'compare', 'frozen'] as const)('answers the plain 404 when legacy denies and the shadow model allows (%s)', async (mode) => {
      const page = await hierarchy.readyPage(`${PREFIX}shadow-allows-${mode}`, owner.user, { grant: 2 });
      const head = await publishPolicy(crowi, [binding('user', stranger.user._id, 'edit')], { kind: 'page', anchorPageId: page._id });
      await collectionOf('pages').updateOne({ _id: page._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: page.path } });
      const target = { id: String(page._id), revision: String(page.revision) };
      const run = async () => {
        const updated = await update(target, stranger.accessToken);
        expect({ status: updated.status, body: updated.body }).toEqual({ status: 404, body: NOT_FOUND });
        const reverted = await revert(target, target.revision, stranger.accessToken);
        expect({ status: reverted.status, body: reverted.body }).toEqual({ status: 404, body: NOT_FOUND });
      };
      if (mode === 'legacy') await run();
      else await underCutover(mode, run);
    });

    it.each(['legacy', 'compare', 'frozen'] as const)('still succeeds when legacy allows and the shadow model would refuse edit (%s)', async (mode) => {
      const page = await hierarchy.readyPage(`${PREFIX}shadow-denies-${mode}`, owner.user);
      const head = await publishPolicy(crowi, [binding('user', stranger.user._id, 'read')], { kind: 'page', anchorPageId: page._id });
      await collectionOf('pages').updateOne({ _id: page._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: page.path } });
      const target = { id: String(page._id), revision: String(page.revision) };
      const run = async () => {
        expect((await update(target, stranger.accessToken)).status).toBe(200);
        expect((await revert(target, target.revision, stranger.accessToken)).status).toBe(200);
      };
      if (mode === 'legacy') await run();
      else await underCutover(mode, run);
    });
  });

  describe('edit holders keep their existing refusals', () => {
    it('keeps validation, artifact and conflict outcomes and an invalid ID unchanged', async () => {
      const page = await anchored(`${PREFIX}edit-validation`, 'edit');
      await asModel(async () => {
        const badType = await request(app)
          .put('/api/pages')
          .set(authHeaders(stranger.accessToken))
          .send({ page_id: page.id, body: 'x', content_type: 'bogus' });
        expect(badType.status).toBe(400);
        const badId = await update({ id: 'not-an-id' }, stranger.accessToken);
        expect(badId.status).toBe(400);
        for (const res of [badType, badId]) {
          expect(res.body.error.code).not.toBe('PAGE_NOT_GRANTED');
          expect(JSON.stringify(res.body)).not.toContain('requiredLevel');
        }
        const badRevert = await request(app).post('/api/pages/revert-to-revision').set(authHeaders(stranger.accessToken)).send({ page_id: 'not-an-id' });
        expect([400, 404]).toContain(badRevert.status);
      });
    });
  });

  it('writes no durable state and never looks up the restore target when a write is refused', async () => {
    const page = await anchored(`${PREFIX}no-state`, 'read');
    const names = ['pages', 'revisions', 'pagehistoryevents', 'operations', 'authorizationoperations', 'auditevents'] as const;
    const counts = async () => Promise.all(names.map((n) => collectionOf(n).countDocuments({})));
    const before = await counts();
    const Revision = crowi.model('Revision');
    await asModel(async () => {
      const spies = [jest.spyOn(Revision, 'findById'), jest.spyOn(Revision, 'findOne'), jest.spyOn(Revision.collection, 'findOne')];
      const res = await revert(page, String(new Types.ObjectId()), stranger.accessToken);
      expect({ status: res.status, body: res.body }).toEqual({ status: 403, body: LEVEL_REFUSAL });
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      jest.restoreAllMocks();
      expect((await update(page, stranger.accessToken)).status).toBe(403);
    });
    expect(await counts()).toEqual(before);
  });

  it('answers a draft under a read-only parent range with the existing invalid_path 400', async () => {
    await anchored(`${PREFIX}readonly-parent`, 'read');
    await asModel(async () => {
      const draft = await request(app)
        .post('/api/pages/drafts')
        .set(authHeaders(stranger.accessToken))
        .send({ path: `${PREFIX}readonly-parent/child` });
      expect(draft.status).toBe(400);
      expect(draft.body.error).toBe('invalid_path');
      expect(draft.body.message).toBe('Page is not granted for the user');
      expect(JSON.stringify(draft.body)).not.toContain('requiredLevel');
    });
  });
});
