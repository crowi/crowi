import { Types } from 'mongoose';
import { readPageLinkShare } from 'src/models/page-link-share';
import { readPolicyByScope } from 'src/models/page-access-policy';
import { readEveryoneRole } from 'src/models/role';
import { readUserAuthorizationState } from 'src/models/user-authorization-state';
import * as operationsModule from 'src/service/page-access/authorization-operations';
import * as mutationOperations from 'src/service/page-access/mutation-operations';
import { binding, claimPageFor, clearCollections, collectionOf, pageUnder, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { createRecordingPorts } from 'src/test/authorization-operation-fixtures';
import { armOff, armOn, randomTag, readyPage } from 'src/test/hierarchy-fixtures';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import request from 'supertest';

/** The HTTP side of link sharing: the claim with its key, and the routes a manager of the share uses. */

type Actor = { _id: Types.ObjectId; username: string; token: string };

let manager: Actor;
let reader: Actor;
let outsider: Actor;

const pages = () => collectionOf('pages');
const audits = () => collectionOf('authorizationauditevents');

async function makeActor(tag: string): Promise<Actor> {
  const username = `pls${tag}`;
  const created = await createTestUser({ name: `PLS ${tag}`, username, email: `${username}@example.com` });
  return { _id: created.user._id as Types.ObjectId, username, token: created.accessToken };
}

/** A seeded Page under its own policy: the manager manages it, the reader only reads it, and it may share by link. */
async function anchored(shared: boolean) {
  const path = `/pls-${randomTag()}`;
  const page = await readyPage(path, manager, { grant: 2 });
  const head = await publishPolicy(
    crowi,
    [binding('user', manager._id, 'manage'), binding('user', reader._id, 'read'), ...(shared ? [binding('linkClaimant', '*', 'read')] : [])],
    { kind: 'page', anchorPageId: page._id as Types.ObjectId },
  );
  await pages().updateOne({ _id: page._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: path } });
  return String(page._id);
}

const get = (actor: Actor | string, path: string) =>
  request(app)
    .get(`/api${path}`)
    .set(authHeaders(typeof actor === 'string' ? actor : actor.token));
const post = (actor: Actor | string, path: string, body: object = {}) =>
  request(app)
    .post(`/api${path}`)
    .set(authHeaders(typeof actor === 'string' ? actor : actor.token))
    .send(body);
const claim = (actor: Actor, pageId: string, access?: string) => post(actor, '/pages/link-access', { page_id: pageId, ...(access ? { access } : {}) });
const readKey = (actor: Actor | string, pageId: string) => get(actor, `/pages/${pageId}/access/link-share`);
const rotate = (actor: Actor | string, pageId: string) => post(actor, `/pages/${pageId}/access/link-share/regenerate`);
const claimants = (actor: Actor | string, pageId: string) => get(actor, `/pages/${pageId}/access/link-share/claims`);
const revoke = (actor: Actor | string, pageId: string, userId: Types.ObjectId) =>
  request(app)
    .delete(`/api/pages/${pageId}/access/link-share/claims/${String(userId)}`)
    .set(authHeaders(typeof actor === 'string' ? actor : actor.token));

const keyOf = async (pageId: string, actor: Actor = manager): Promise<string> => {
  const res = await readKey(actor, pageId);
  expect(res.status).toBe(200);
  return res.body.accessKey;
};

const holdsClaim = async (userId: Types.ObjectId, pageId: string): Promise<boolean> =>
  (await readUserAuthorizationState(crowi, userId)).claims.some((entry) => String(entry.pageId) === pageId);

beforeAll(async () => {
  manager = await makeActor('manager');
  reader = await makeActor('reader');
  outsider = await makeActor('outsider');
});

afterEach(async () => {
  jest.restoreAllMocks();
  await armOff();
  await clearCollections('pages', 'authorizationoperations', 'authorizationauditevents', 'userauthorizationstates', 'pagelinkclaims', 'pagelinkshares');
  await resetNonRootPolicies();
});

describe('POST /api/pages/link-access with the access key', () => {
  it("refuses a claim without the page's access key", async () => {
    await armOn('model');
    const pageId = await anchored(true);
    await keyOf(pageId);

    for (const res of [await claim(outsider, pageId), await claim(outsider, pageId, 'short'), await claim(outsider, 'not-an-id', 'x'.repeat(22))]) {
      expect([res.status, res.body.error?.code]).toEqual([400, 'VALIDATION_ERROR']);
    }
    expect(await holdsClaim(outsider._id, pageId)).toBe(false);
  });

  it("claims with the manager's access key and audits it", async () => {
    // The test server registers no realtime invalidation; accept it so that only the claim's own obligations decide.
    jest.spyOn(operationsModule, 'createDefaultAuthorizationPorts').mockImplementation(() => createRecordingPorts().ports);
    await armOn('model');
    const pageId = await anchored(true);
    const key = await keyOf(pageId);
    expect(key).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(await keyOf(pageId)).toBe(key);

    const res = await claim(outsider, pageId, key);

    expect({ status: res.status, granted: res.body.granted }).toEqual({ status: 200, granted: true });
    expect('grantedUsers' in res.body.page).toBe(false);
    expect(await holdsClaim(outsider._id, pageId)).toBe(true);
    const operations = await collectionOf('authorizationoperations').find({ kind: 'claim-change' }).toArray();
    expect(operations.map((operation) => operation.state)).toEqual(['succeeded']);
    const rows = await audits().find({ kind: 'link-claim.add' }).toArray();
    expect(rows.map((row) => [String(row.actorId), String(row.target.pageId)])).toEqual([[String(outsider._id), pageId]]);
    const stored = JSON.stringify([rows, await collectionOf('authorizationoperations').find({}).toArray()]);
    expect(stored).not.toContain(key);
    expect(stored).not.toContain((await readPageLinkShare(crowi, new Types.ObjectId(pageId)))?.nonce);
  });

  it('a wrong, foreign or rotated key answers like an ineligible caller', async () => {
    await armOn('model');
    const pageId = await anchored(true);
    const old = await keyOf(pageId);
    const foreign = await keyOf(await anchored(true));
    const ineligible = await claim(outsider, await anchored(false), old);
    expect(ineligible.status).not.toBe(200);
    expect((await rotate(manager, pageId)).body.accessKey).not.toBe(old);

    for (const key of ['x'.repeat(22), foreign, old]) {
      const res = await claim(outsider, pageId, key);
      expect([res.status, res.body]).toEqual([ineligible.status, ineligible.body]);
    }
    for (const key of ['x'.repeat(22), old]) {
      const res = await claim(reader, pageId, key);
      expect([res.status, res.body.granted]).toEqual([200, false]);
    }
    expect(await holdsClaim(reader._id, pageId)).toBe(false);
    expect(await holdsClaim(outsider._id, pageId)).toBe(false);
    expect(await audits().countDocuments({ kind: 'link-share.regenerate', 'target.pageId': new Types.ObjectId(pageId) })).toBe(1);
  });
});

describe('/api/pages/{pageId}/access/link-share', () => {
  it('answers 401 on every link share route without a session', async () => {
    const pageId = String(new Types.ObjectId());
    const base = `/api/pages/${pageId}/access/link-share`;

    const answers = await Promise.all([
      request(app).get(base),
      request(app).post(`${base}/regenerate`),
      request(app).get(`${base}/claims`),
      request(app).delete(`${base}/claims/${pageId}`),
    ]);

    expect(answers.map((res) => res.status)).toEqual([401, 401, 401, 401]);
  });

  it('answers 409 when a write would share by link again while leftover claims cannot be retired', async () => {
    await armOn('model');
    const pageId = await anchored(false);
    await claimPageFor(crowi, outsider._id, new Types.ObjectId(pageId));
    const root = await readPolicyByScope(crowi, { kind: 'root' });
    const underRoot = await pageUnder(root, { path: `/pls-${randomTag()}`, grant: 2 });
    await claimPageFor(crowi, outsider._id, underRoot);
    const everyone = (await readEveryoneRole(crowi)) as { _id: Types.ObjectId };
    const admin = await makeActor(`admin${randomTag()}`);
    await collectionOf('users').updateOne({ _id: admin._id }, { $set: { admin: true } });
    const own = await readPolicyByScope(crowi, { kind: 'page', anchorPageId: new Types.ObjectId(pageId) });
    const put = (actor: Actor, path: string, body: object) =>
      request(app)
        .put(`/api${path}`)
        .set({ ...authHeaders(actor.token), 'idempotency-key': `pls-${randomTag()}-xxxxxxxxxxxxxxxx` })
        .send(body);
    const stuck = jest.spyOn(mutationOperations, 'runClaimChangeOperation').mockResolvedValue({ kind: 'not-found' });

    const answers = [
      await put(manager, `/pages/${pageId}/access/policy`, {
        expectedRevision: own?.headRevision,
        bindings: [binding('user', manager._id, 'manage'), binding('linkClaimant', '*', 'read')],
      }),
      await put(admin, '/admin/access/root-policy', {
        expectedRevision: root?.headRevision,
        bindings: [binding('role', everyone._id, 'manage'), binding('linkClaimant', '*', 'edit')],
      }),
    ];
    stuck.mockRestore();

    expect(answers.map((res) => [res.status, res.body.error?.code])).toEqual(Array(2).fill([409, 'AUTHORIZATION_OPERATION_IN_PROGRESS']));
    expect((await readPolicyByScope(crowi, { kind: 'root' }))?.headRevision).toBe(root?.headRevision);
    expect((await readPolicyByScope(crowi, { kind: 'page', anchorPageId: new Types.ObjectId(pageId) }))?.headRevision).toBe(own?.headRevision);
    expect(await collectionOf('authorizationoperations').countDocuments({ kind: 'policy-edit' })).toBe(0);
  });

  it('only managers on a web session read or rotate the key', async () => {
    await armOn('model');
    const pageId = await anchored(true);
    const token = createJwtUtil(crowi).signOauthAccessToken({
      apiCredentialVersion: 1,
      user: { _id: manager._id } as never,
      scopes: ['pages:read', 'pages:write'] as never,
      clientId: 'crowi-cli',
    });

    for (const call of [readKey, rotate, claimants]) {
      const asToken = await call(token, pageId);
      expect([asToken.status, asToken.body.error?.code]).toEqual([403, 'WEB_APPROVAL_REQUIRED']);
      const asReader = await call(reader, pageId);
      expect([asReader.status, asReader.body.error?.code]).toEqual([403, 'PAGE_NOT_GRANTED']);
      expect((await call(outsider, pageId)).status).toBe(404);
    }
    expect((await revoke(token, pageId, outsider._id)).status).toBe(403);
    expect((await revoke(reader, pageId, outsider._id)).status).toBe(403);
    expect(await readPageLinkShare(crowi, new Types.ObjectId(pageId))).toBeNull();

    const unshared = await anchored(false);
    for (const call of [readKey, rotate]) {
      const res = await call(manager, unshared);
      expect([res.status, res.body.error?.code]).toEqual([409, 'LINK_SHARE_DISABLED']);
    }
    expect((await claimants(manager, unshared)).status).toBe(200);
  });

  it('managers list and revoke claimants; a non-claimant revoke writes nothing', async () => {
    await armOn('model');
    const pageId = await anchored(true);
    const readByOutsider = async () => (await get(outsider, `/pages?page_id=${pageId}`)).status;
    const unclaimed = await readByOutsider();
    expect(unclaimed).not.toBe(200);
    expect((await claim(outsider, pageId, await keyOf(pageId))).status).toBe(200);
    expect(await readByOutsider()).toBe(200);

    // A claimant's cached attachment keeps revalidating only while the claim exists.
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=', 'base64');
    const uploaded = await request(app)
      .post(`/api/pages/${pageId}/attachments`)
      .set(authHeaders(manager.token))
      .attach('file', png, { filename: 'p.png', contentType: 'image/png' });
    expect(uploaded.status).toBe(200);
    const attachmentUrl = `/api/attachments/${uploaded.body.attachment._id}`;
    const tag = (await request(app).get(attachmentUrl).set(authHeaders(outsider.token))).headers.etag;
    expect(tag).toBeTruthy();
    expect((await request(app).get(attachmentUrl).set(authHeaders(outsider.token)).set('If-None-Match', tag)).status).toBe(304);

    expect((await claimants(manager, pageId)).body).toEqual({
      claimantCount: 1,
      claimants: [{ userId: String(outsider._id), username: outsider.username, name: 'PLS outsider' }],
      claimantsTruncated: false,
    });
    const durable = async () => [await collectionOf('authorizationoperations').countDocuments({}), await audits().countDocuments({})];
    const before = await durable();
    expect((await revoke(manager, pageId, reader._id)).body).toEqual({ revoked: false });
    expect(await durable()).toEqual(before);

    expect((await revoke(manager, pageId, outsider._id)).body).toEqual({ revoked: true });
    expect(await holdsClaim(outsider._id, pageId)).toBe(false);
    expect((await claimants(manager, pageId)).body.claimantCount).toBe(0);
    expect(await readByOutsider()).toBe(unclaimed);
    for (const suffix of ['', '/original']) {
      const afterRevoke = await request(app).get(`${attachmentUrl}${suffix}`).set(authHeaders(outsider.token)).set('If-None-Match', tag);
      expect([afterRevoke.status, afterRevoke.headers.etag]).toEqual([200, undefined]);
    }
    const rows = await audits().find({ kind: 'link-claim.remove' }).toArray();
    expect(rows.map((row) => [String(row.actorId), String(row.target.userId), row.detail])).toEqual([[String(manager._id), String(outsider._id), 'revoked']]);
  });

  it('lists a deleted claimant as the blank deleted user and still revokes them by id', async () => {
    await armOn('model');
    const pageId = await anchored(true);
    expect((await claim(outsider, pageId, await keyOf(pageId))).status).toBe(200);
    await collectionOf('users').updateOne({ _id: outsider._id }, { $set: { status: crowi.model('User').STATUS_DELETED } });

    try {
      expect((await claimants(manager, pageId)).body).toEqual({
        claimantCount: 1,
        claimants: [{ userId: String(outsider._id), username: '', name: '', deleted: true }],
        claimantsTruncated: false,
      });
      expect((await revoke(manager, pageId, outsider._id)).body).toEqual({ revoked: true });
      expect((await claimants(manager, pageId)).body.claimantCount).toBe(0);
    } finally {
      await collectionOf('users').updateOne({ _id: outsider._id }, { $set: { status: crowi.model('User').STATUS_ACTIVE } });
    }
  });

  it('legacy authority needs the key and a grant change deletes the share record', async () => {
    for (const arm of ['off', 'on'] as const) {
      if (arm === 'on') await armOn('legacy');
      const page = await readyPage(`/pls-${randomTag()}`, manager, { grant: 2 });
      const pageId = String(page._id);
      const key = await keyOf(pageId);
      expect((await claim(outsider, pageId)).status).toBe(400);
      expect((await claim(outsider, pageId, 'x'.repeat(22))).status).not.toBe(200);
      expect((await claim(outsider, pageId, key)).status).toBe(200);
      expect((await get(outsider, `/pages?page_id=${pageId}`)).status).toBe(200);
      const listed = await claimants(manager, pageId);
      expect([listed.status, listed.body.error?.code]).toEqual([409, 'POLICY_MODEL_REQUIRED']);
      const revoked = await revoke(manager, pageId, outsider._id);
      expect([revoked.status, revoked.body.error?.code]).toEqual([409, 'POLICY_MODEL_REQUIRED']);

      for (const grant of [4, 2]) {
        const changed = await request(app).put('/api/pages/grant').set(authHeaders(manager.token)).send({ page_id: pageId, grant });
        expect(changed.status).toBe(200);
      }
      expect({ arm, share: await readPageLinkShare(crowi, page._id as Types.ObjectId) }).toEqual({ arm, share: null });
      expect((await claim(outsider, pageId, key)).status).not.toBe(200);
    }
  });
});
