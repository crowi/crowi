import { type PolicySnapshotHead, readPolicyByScope } from 'src/models/page-access-policy';
import * as adminOperations from 'src/service/page-access/admin-operations';
import { clearCollections, collectionOf } from 'src/test/authorization-fixtures';
import { armOff, armOn, randomTag, readyPage } from 'src/test/hierarchy-fixtures';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import request from 'supertest';

/**
 * A single move or trash whose redirect stub never gets its first Revision still finishes: the Page has moved, and
 * holding its seal would leave it hidden with nothing an administrator could resume.
 */

describe('a redirect stub that cannot be given its first Revision', () => {
  let alice: { _id: any; token: string };
  let root: PolicySnapshotHead;

  beforeAll(async () => {
    const name = `stubseed${randomTag()}`;
    const created = await createTestUser({ name, username: name, email: `${name}@example.com`, admin: false });
    alice = { _id: created.user._id, token: created.accessToken };
    root = (await readPolicyByScope(crowi, { kind: 'root' })) as PolicySnapshotHead;
  });

  beforeEach(async () => {
    await armOn('model');
    // No realtime publisher runs under test, so accept invalidations as the server's runtime would.
    const dispatcher = adminOperations.createAdminAuthorizationDispatcher;
    jest
      .spyOn(adminOperations, 'createAdminAuthorizationDispatcher')
      .mockImplementation((target, ports) => dispatcher(target, { invalidationPublisher: async () => undefined, ...ports }));
    const Revision = crowi.model('Revision') as unknown as { prepareRevision: (...args: unknown[]) => Promise<unknown> };
    const original = Revision.prepareRevision;
    jest.spyOn(Revision, 'prepareRevision').mockImplementation(async (...args) => {
      if (String(args[1]).startsWith('redirect ')) throw new Error('no revision');
      return original.apply(Revision, args);
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await armOff();
    await clearCollections('pages', 'authorizationoperations', 'pagehistoryoperations');
    await collectionOf('pointeroperationgates' as never).deleteMany({});
  });

  const key = () => `stub-seed-${randomTag()}`.padEnd(32, '0');

  const post = (url: string, body: object) => request(app).post(url).set(authHeaders(alice.token)).set('Idempotency-Key', key()).send(body);

  it.each([
    [
      'a single move',
      async (pageId: string, path: string) => {
        const body = { page_id: pageId, new_path: `${path}-moved`, create_redirect: true };
        const preview = await post('/api/pages/move-preview', body);
        return post('/api/pages/rename', { ...body, previewToken: preview.body.previewToken });
      },
    ],
    [
      'a move to the trash',
      async (pageId: string) => {
        const preview = await post('/api/pages/trash-preview', { page_id: pageId });
        return request(app)
          .delete('/api/pages')
          .set(authHeaders(alice.token))
          .set('Idempotency-Key', key())
          .send({ page_id: pageId, previewToken: preview.body.previewToken });
      },
    ],
  ])('lets %s finish, leaving no Page sealed', async (_label, send) => {
    const path = `/stub-seed-${randomTag()}`;
    const page = await readyPage(path, alice, { head: root });

    const res = await send(String(page._id), path);

    expect({ status: res.status, error: res.body.error }).toEqual({ status: 200, error: undefined });
    const pages = collectionOf('pages');
    expect((await pages.findOne({ _id: page._id }))?.path).not.toBe(path);
    expect(await pages.countDocuments({ accessPolicyTransition: { $ne: null } })).toBe(0);
    expect(await pages.countDocuments({ path, redirectTo: { $ne: null } })).toBe(1);
  });
});
