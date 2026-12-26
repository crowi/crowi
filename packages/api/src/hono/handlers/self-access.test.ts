import type { Types } from 'mongoose';
import { ensureAccessPolicyBootstrap } from 'src/service/page-access/access-policy-bootstrap';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import {
  binding,
  clearCollections,
  collectionOf,
  failQueriesOf,
  hexOf,
  joinRole,
  makeRole,
  newId,
  pageUnder,
  publishPolicy,
} from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import { createHonoApp } from '../app';
import { registerSelfAccessRoutes } from './self-access';

type Body = Record<string, any> & { error?: { code: string; message: string; details?: Record<string, unknown> } };
type Call = { status: number; headers: Headers; body: Body; text: string };

describe('GET /access/me (Hono)', () => {
  let hono: ReturnType<typeof createHonoApp>;
  let user: { _id: Types.ObjectId; token: string; doc: { _id: Types.ObjectId } };

  const oauth = (scopes: string[], who: { _id: Types.ObjectId } = user.doc) =>
    createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user: who as never, scopes: scopes as never, clientId: 'crowi-cli' });

  const get = async (query = '', token: string | null = user.token): Promise<Call> => {
    const res = await hono.request(`/access/me${query}`, { method: 'GET', headers: token === null ? {} : authHeaders(token) });
    const text = await res.text();
    let body: Body = {};
    try {
      body = JSON.parse(text) as Body;
    } catch {
      body = {};
    }
    return { status: res.status, headers: res.headers, body, text };
  };

  beforeAll(async () => {
    const created = await createTestUser({ name: 'SA User', username: 'saUser', email: 'sa-user@example.com', admin: false });
    user = { _id: created.user._id as Types.ObjectId, token: created.accessToken, doc: created.user };
    hono = createHonoApp();
    registerSelfAccessRoutes(hono, crowi);
  });

  beforeEach(() => setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 }));

  afterEach(async () => {
    jest.restoreAllMocks();
    setRequestAuthorityForTests(crowi, null);
    await clearCollections(
      'authorizationoperations',
      'userauthorizationstates',
      'rolememberships',
      'pageaccesspolicies',
      'pageaccessgrants',
      'pageaccesssnapshotmanifests',
    );
    await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
    await ensureAccessPolicyBootstrap(crowi);
    await collectionOf('pages').deleteMany({ path: /^\/authz-/ });
  });

  describe('gates', () => {
    it('needs pages:read only: no profile, roles or admin scope', async () => {
      expect((await get('', null)).status).toBe(401);
      for (const scopes of [['pages:read'], ['pages:write'], ['read'], ['write']]) {
        expect([scopes, (await get('', oauth(scopes))).status]).toEqual([scopes, 200]);
      }
      for (const scopes of [[], ['profile:read'], ['roles:read'], ['comments:read']]) {
        const res = await get('', oauth(scopes));
        expect([scopes, res.status, res.body.error?.code, res.body.error?.details?.requiredScope]).toEqual([scopes, 403, 'INSUFFICIENT_SCOPE', 'pages:read']);
      }
      expect((await get('', user.token)).status).toBe(200);
    });

    it('refuses an unknown key, a userId, a malformed after and a limit outside 1..200', async () => {
      for (const query of ['?userId=' + hexOf(newId()), '?x=1', '?after=XYZ', '?limit=0', '?limit=201', '?limit=1.5']) {
        expect([query, (await get(query)).status]).toEqual([query, 400]);
      }
      for (const query of ['?limit=1', '?limit=200', `?after=${hexOf(newId())}`]) expect([query, (await get(query)).status]).toEqual([query, 200]);
    });

    it('answers 409 POLICY_MODEL_REQUIRED under legacy authority without reading any policy', async () => {
      setRequestAuthorityForTests(crowi, { mode: 'legacy', version: 1 });
      const res = await get();
      expect([res.status, res.body.error?.code]).toEqual([409, 'POLICY_MODEL_REQUIRED']);
    });

    it('is never cached', async () => {
      expect((await get()).headers.get('cache-control')).toBe('private, no-store');
    });
  });

  describe('levels', () => {
    it('keeps the bound level, the account level and the credential-bound level apart', async () => {
      const role = await makeRole(crowi, 'managers');
      await joinRole(crowi, role, user._id);
      const anchorId = newId();
      const head = await publishPolicy(crowi, [binding('role', role, 'manage'), binding('user', user._id, 'read')], { kind: 'page', anchorPageId: anchorId });
      await pageUnder(head, { _id: anchorId, path: `/authz-levels-${hexOf(anchorId)}` });

      const web = await get();
      expect(web.status).toBe(200);
      expect(web.body.authorityMode).toBe('model');
      expect(web.body.roles).toHaveLength(1);
      expect(web.body.implicitRoles).toHaveLength(1);
      const [row] = web.body.policies;
      // The exact user binding replaces the Role's manage at the account level, while both bindings are shown.
      expect(row.bindings.map((b: { bindingLevel: string }) => b.bindingLevel).sort()).toEqual(['manage', 'read']);
      expect([row.accountLevel, row.effectiveLevel]).toEqual(['read', 'read']);
      expect(row.operations).toEqual({
        readContent: true,
        addComment: false,
        editContent: false,
        revertRevision: false,
        writeAttachments: false,
        changePolicy: false,
      });
      expect(web.body.root).toMatchObject({ scope: 'root', accountLevel: 'manage', effectiveLevel: 'manage', operations: { createPage: true } });
    });

    it('applies the credential: pages:read only cannot create under root, pages:write can', async () => {
      const readOnly = await get('', oauth(['pages:read']));
      expect(readOnly.body.root).toMatchObject({ accountLevel: 'manage', effectiveLevel: 'read', operations: { createPage: false } });
      const write = await get('', oauth(['pages:write']));
      expect(write.body.root).toMatchObject({ effectiveLevel: 'manage', operations: { createPage: true } });
    });

    it('returns root none as a normal value when the exact user binding is none', async () => {
      const everyone = await collectionOf('roles').findOne({ normalizedName: 'everyone' });
      await clearCollections('pageaccesspolicies', 'pageaccessgrants', 'pageaccesssnapshotmanifests');
      await publishPolicy(crowi, [binding('user', user._id, 'none'), binding('role', everyone!._id, 'manage')], { kind: 'root' });
      const res = await get();
      expect(res.status).toBe(200);
      expect(res.body.root).toMatchObject({ accountLevel: 'none', effectiveLevel: 'none', operations: { createPage: false } });
      expect(res.body.root.bindings).toEqual(expect.arrayContaining([{ principalType: 'user', principalId: hexOf(user._id), bindingLevel: 'none' }]));
    });
  });

  describe('public boundary', () => {
    it('omits an anchor the caller cannot read, for an admin as well, and leaks nothing about it', async () => {
      const admin = await createTestUser({ name: 'SA Admin', username: 'saAdmin', email: 'sa-admin@example.com', admin: true });
      const role = await makeRole(crowi, 'hidden-role');
      await joinRole(crowi, role, user._id);
      await joinRole(crowi, role, admin.user._id as Types.ObjectId);
      const hiddenId = newId();
      const hiddenHead = await publishPolicy(crowi, [binding('role', role, 'edit'), binding('user', user._id, 'none')], {
        kind: 'page',
        anchorPageId: hiddenId,
      });
      await pageUnder(hiddenHead, { _id: hiddenId, path: `/authz-hidden-${hexOf(hiddenId)}` });
      const shownId = newId();
      const shownHead = await publishPolicy(crowi, [binding('role', role, 'edit')], { kind: 'page', anchorPageId: shownId });
      await pageUnder(shownHead, { _id: shownId, path: `/authz-shown-${hexOf(shownId)}` });

      const res = await get();
      expect(res.status).toBe(200);
      expect(res.body.policies.map((p: { policyId: string }) => p.policyId)).toEqual([hexOf(shownHead._id)]);
      expect(res.text).not.toContain(hexOf(hiddenId));
      expect(res.text).not.toContain(hexOf(hiddenHead._id));
      expect(res.body.next).toBeNull();
    });

    it('omits a trashed anchor and a policy the Page no longer applies', async () => {
      const role = await makeRole(crowi, 'omit-role');
      await joinRole(crowi, role, user._id);
      const trashedId = newId();
      const trashedHead = await publishPolicy(crowi, [binding('role', role, 'edit')], { kind: 'page', anchorPageId: trashedId });
      await pageUnder(trashedHead, { _id: trashedId, path: `/authz-trashed-${hexOf(trashedId)}`, status: 'deleted' });
      const releasedId = newId();
      const releasedHead = await publishPolicy(crowi, [binding('role', role, 'edit')], { kind: 'page', anchorPageId: releasedId });
      const rootPolicy = await collectionOf('pageaccesspolicies').findOne({ scopeKey: 'root' });
      await pageUnder(releasedHead, { _id: releasedId, path: `/authz-released-${hexOf(releasedId)}`, effectiveAccessPolicyId: rootPolicy!._id });

      const res = await get();
      expect(res.status).toBe(200);
      expect(res.body.policies).toEqual([]);
    });
  });

  describe('fail closed', () => {
    it.each([
      ['null', null],
      ['zero', 0],
      ['fractional', 1.5],
      ['negative', -1],
    ])('answers 503 and no level when the root epoch is %s', async (_name, epoch) => {
      await collectionOf('pageaccesspolicies').updateOne(
        { scopeKey: 'root' },
        epoch === null ? { $unset: { authorizationEpoch: '' } } : { $set: { authorizationEpoch: epoch } },
      );
      const res = await get();
      expect([res.status, res.body.error?.code]).toEqual([503, 'AUTHORIZATION_UNAVAILABLE']);
      expect(res.body.root).toBeUndefined();
      await collectionOf('pageaccesspolicies').updateOne({ scopeKey: 'root' }, { $set: { authorizationEpoch: 1 } });
      const back = await get();
      expect([back.status, back.body.root?.operations?.createPage]).toEqual([200, true]);
    });

    it('answers 503 when the root is missing', async () => {
      await collectionOf('pageaccesspolicies').deleteOne({ scopeKey: 'root' });
      const res = await get();
      expect([res.status, res.body.error?.code]).toEqual([503, 'AUTHORIZATION_UNAVAILABLE']);
    });

    it('answers a fixed 500 that carries no driver text when an owner read fails', async () => {
      const failure = failQueriesOf('UserAuthorizationState');
      try {
        const res = await get();
        expect(res.status).toBe(500);
        expect(res.body.error?.code).toBe('INTERNAL_ERROR');
        expect(res.text).not.toMatch(/not authorized|crowi_test|0123456789abcdef/);
      } finally {
        failure.restore();
      }
    });
  });
});
