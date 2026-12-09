import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';
import { projectPageForSearch } from './page-search-projection';

describe('projectPageForSearch — legacy ACL fields', () => {
  afterEach(() => setRequestAuthorityForTests(crowi, null));

  it('model authority documents omit granted_users', async () => {
    const user = await createTestUser({ name: 'Projection', username: 'projectionacl', email: 'projectionacl@example.com' });
    const page = await crowi
      .model('Page')
      .createPage('/search-projection-acl', 'body', user.user, { grant: 2, creation: { kind: 'user', actorId: user.user._id } });
    const metaOf = async () => {
      const projection = await projectPageForSearch(crowi, String(page._id));
      if (projection.kind !== 'index') throw new Error(`not indexed: ${projection.kind}`);
      return projection.doc.meta ?? {};
    };

    expect((await metaOf()).granted_users).toEqual([String(user.user._id)]);
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    const meta = await metaOf();
    expect(meta.grant).toBe(2);
    expect('granted_users' in meta).toBe(false);
  });
});
