import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { binding, collectionOf, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import * as cutover from 'src/test/cutover-fixtures';
import * as hierarchy from 'src/test/hierarchy-fixtures';
import * as helpers from 'src/test/page-write-helpers';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import request from 'supertest';

describe('page-create-existence: POST /pages answers by what the caller may create', () => {
  const PREFIX = '/page-create-existence/';
  // Sent to the API without the leading slash.
  const UNSLASHED = 'page-create-existence-c3/';
  type Seeded = Awaited<ReturnType<typeof createTestUser>>;
  let owner: Seeded;
  let editor: Seeded;
  let stranger: Seeded;

  beforeAll(async () => {
    [owner, editor, stranger] = await Promise.all([
      createTestUser({ name: 'Create Owner', username: 'createExistOwner', email: 'create-exist-owner@example.com' }),
      createTestUser({ name: 'Create Editor', username: 'createExistEditor', email: 'create-exist-editor@example.com' }),
      createTestUser({ name: 'Create Stranger', username: 'createExistStranger', email: 'create-exist-stranger@example.com' }),
    ]);
  });

  afterEach(async () => {
    setRequestAuthorityForTests(crowi, null);
    await cutover.resetCutover(crowi);
    await helpers.resetArmsForTest();
    await collectionOf('pages').deleteMany({ path: { $regex: `^/?(${PREFIX.slice(1)}|${UNSLASHED})` } });
    await collectionOf('userauthorizationstates').deleteMany({});
    await resetNonRootPolicies();
  });

  /** An area only the owner and the editor may create in; every Page inside points at its policy. */
  const seedOccupiedArea = async () => {
    const secret = await hierarchy.readyPage(`${PREFIX}secret`, owner.user);
    const head = await publishPolicy(crowi, [binding('user', owner.user._id, 'manage'), binding('user', editor.user._id, 'edit')], {
      kind: 'page',
      anchorPageId: secret._id,
    });
    await collectionOf('pages').updateOne({ _id: secret._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: secret.path } });
    for (const [suffix, status] of [['plan'], ['twin/'], ['moving/', 'renaming']]) {
      const page = await hierarchy.readyPage(`${PREFIX}secret/${suffix}`, owner.user, { status });
      await collectionOf('pages').updateOne({ _id: page._id }, { $set: { effectiveAccessPolicyId: head._id } });
    }
    await hierarchy.readyPage(`${PREFIX}outside`, owner.user, { grant: 4 });
    await hierarchy.rawStub(`${PREFIX}secret/stub`, `${PREFIX}outside`, { head, creator: owner.user._id });
  };

  const asModel = async (fn: () => Promise<void>) => {
    await helpers.enableArmsForTest('model-authority');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    await cutover.withCutoverSnapshot(crowi, { mode: 'model' }, fn);
  };

  const create = async (user: Seeded, path: string) => {
    const res = await request(app).post('/api/pages').set(authHeaders(user.accessToken)).send({ path, body: 'x' });
    return { status: res.status, body: res.body };
  };

  const REFUSED = { status: 400, body: { error: { code: 'PAGE_EXISTS', message: 'Page exists' } } };

  it('answers a caller without create permission alike for a twin, an existing page and a free path', async () => {
    await seedOccupiedArea();
    await asModel(async () => {
      for (const suffix of ['twin', 'moving', 'plan', 'stub', 'free']) {
        expect({ suffix, ...(await create(stranger, `${PREFIX}secret/${suffix}`)) }).toEqual({ suffix, ...REFUSED });
      }
    });
  });

  it('still tells an editor of the area PAGE_EXISTS and PAGE_TWIN_EXISTS', async () => {
    await seedOccupiedArea();
    await asModel(async () => {
      expect(await create(editor, `${PREFIX}secret/plan`)).toEqual(REFUSED);
      const twin = await create(editor, `${PREFIX}secret/twin`);
      expect({ status: twin.status, code: twin.body.error.code }).toEqual({ status: 400, code: 'PAGE_TWIN_EXISTS' });
    });
  });

  it('stores and checks the normalized path', async () => {
    const created = await create(owner, `${UNSLASHED}no-slash`);
    expect(created.status).toBe(200);
    expect(created.body.page.path).toBe(`/${UNSLASHED}no-slash`);
    expect((await collectionOf('pages').findOne({ path: { $regex: 'no-slash$' } }))?.path).toBe(`/${UNSLASHED}no-slash`);

    await hierarchy.readyPage(`/${UNSLASHED}exists`, owner.user);
    const rows = await collectionOf('pages').countDocuments({});
    expect(await create(owner, `${UNSLASHED}exists`)).toEqual(REFUSED);
    expect(await collectionOf('pages').countDocuments({})).toBe(rows);
  });
});
