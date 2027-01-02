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

describe('projectPageForSearch — time-sort eligibility', () => {
  it('marks only a row that stores a real date, while the ranked search keeps the cast value', async () => {
    const user = await createTestUser({ name: 'Eligibility', username: 'eligibility', email: 'eligibility@example.com' });
    const page = await crowi
      .model('Page')
      .createPage('/search-projection-dates', 'body', user.user, { grant: 1, creation: { kind: 'user', actorId: user.user._id } });
    const metaAfter = async (update: Record<string, unknown>) => {
      await crowi.model('Page').collection.updateOne({ _id: page._id }, update);
      const projection = await projectPageForSearch(crowi, String(page._id));
      if (projection.kind !== 'index') throw new Error(`not indexed: ${projection.kind}`);
      return projection.doc.meta ?? {};
    };
    const stored = new Date('2026-05-01T00:00:00.000Z');

    expect(await metaAfter({ $set: { updatedAt: stored } })).toMatchObject({ updated_at: stored, feed_time_eligible: true });
    expect(await metaAfter({ $set: { updatedAt: stored.toISOString() } })).toMatchObject({ updated_at: stored, feed_time_eligible: false });
    expect(await metaAfter({ $set: { updatedAt: null } })).toMatchObject({ feed_time_eligible: false });
    expect(await metaAfter({ $unset: { updatedAt: '' } })).toMatchObject({ feed_time_eligible: false });
  });
});
