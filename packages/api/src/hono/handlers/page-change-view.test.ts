import { PageChangeViewResponseSchema } from '@crowi/api-contract';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createPageViaApi, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import request from 'supertest';

const PREFIX = '/page-change-view';

describe('Routes /api/pages/.../changes (Hono)', () => {
  let owner: Awaited<ReturnType<typeof createTestUser>>;
  let other: Awaited<ReturnType<typeof createTestUser>>;
  let page: { _id: string; baseRevisionId: string };
  let foreignRevisionId: string;

  const get = (pageId: string, query: string, token: string) => request(app).get(`/api/pages/${pageId}/changes${query}`).set(authHeaders(token));
  const changes = (pageId: string, baseRevisionId: string, token: string) => get(pageId, `?base_revision_id=${baseRevisionId}`, token);

  const revisionIdOf = async (pageId: string) => String((await crowi.model('Page').findById(pageId))?.revision);

  const seed = async (path: string, grant?: number) => {
    const created = await createPageViaApi(owner.accessToken, path, '# Title\n\nThe old paragraph.\n', grant);
    return { _id: created._id, baseRevisionId: await revisionIdOf(created._id) };
  };

  const edit = async (pageId: string) => {
    const res = await request(app).put('/api/pages').set(authHeaders(owner.accessToken)).send({ page_id: pageId, body: '# Title\n\nThe new paragraph.\n' });
    expect(res.status).toBe(200);
  };

  beforeAll(async () => {
    owner = await createTestUser({ name: 'Change Owner', username: 'changeViewOwner', email: 'change-view-owner@example.com' });
    other = await createTestUser({ name: 'Change Other', username: 'changeViewOther', email: 'change-view-other@example.com' });
    page = await seed(`${PREFIX}/main`);
    await edit(page._id);
    foreignRevisionId = (await seed(`${PREFIX}/foreign`)).baseRevisionId;
  });

  it('answers 200 with the changed blocks, and writes no document', async () => {
    const counts = () =>
      Promise.all(['pages', 'revisions', 'feeds', 'notifications'].map((name) => crowi.getMongo().connection.collection(name).countDocuments()));
    const before = await counts();
    const res = await changes(page._id, page.baseRevisionId, owner.accessToken);
    expect(res.status).toBe(200);
    expect(PageChangeViewResponseSchema.safeParse(res.body).success).toBe(true);
    expect(res.body).toMatchObject({ page_id: page._id, base_revision_id: page.baseRevisionId, mode: 'changes', reason: null, changed_blocks: 1 });
    expect(res.body.current_revision_id).toBe(await revisionIdOf(page._id));
    expect(res.body.blocks.map((block: { kind: string }) => block.kind)).toEqual(['unchanged', 'changed']);
    expect(res.body.blocks[1].inline).toBe(true);
    expect(await counts()).toEqual(before);
  });

  it('answers the same 404 for an unreadable page as for a missing one, and 200 for a trashed page', async () => {
    const secret = await seed(`${PREFIX}/secret`, 4);
    const unreadable = await changes(secret._id, secret.baseRevisionId, other.accessToken);
    const missing = await changes('f'.repeat(24), secret.baseRevisionId, other.accessToken);
    expect([unreadable.status, missing.status]).toEqual([404, 404]);
    expect(unreadable.body).toEqual(missing.body);

    const trashed = await seed(`${PREFIX}/trashed`);
    await crowi.model('Page').updateOne({ _id: trashed._id }, { $set: { status: 'deleted' } });
    const res = await changes(trashed._id, trashed.baseRevisionId, other.accessToken);
    expect(res.status).toBe(200);
    expect(res.body.blocks).toHaveLength(2);
  });

  it('answers base_unavailable for a revision of another page', async () => {
    const res = await changes(page._id, foreignRevisionId, owner.accessToken);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ mode: 'full', reason: 'base_unavailable', changed_blocks: 0 });
    expect(res.body.blocks.map((block: { kind: string }) => block.kind)).toEqual(['unchanged', 'unchanged']);
  });

  it('requires authentication, base_revision_id and the pages:read scope', async () => {
    const anonymous = await request(app).get(`/api/pages/${page._id}/changes?base_revision_id=${page.baseRevisionId}`);
    expect([anonymous.status, anonymous.body.error.code]).toEqual([401, 'AUTHENTICATION_REQUIRED']);

    for (const query of ['', '?base_revision_id=']) {
      const res = await get(page._id, query, owner.accessToken);
      expect([res.status, res.body.error.code]).toEqual([400, 'VALIDATION_ERROR']);
    }
    const scoped = (scopes: string[]) => createJwtUtil(crowi).signOauthAccessToken({ user: owner.user, scopes: scopes as never, clientId: 'crowi-cli' });
    const denied = await changes(page._id, page.baseRevisionId, scoped(['feeds:read']));
    expect([denied.status, denied.body.error.code]).toEqual([403, 'INSUFFICIENT_SCOPE']);
    expect((await changes(page._id, page.baseRevisionId, scoped(['pages:read']))).status).toBe(200);
  });
});
