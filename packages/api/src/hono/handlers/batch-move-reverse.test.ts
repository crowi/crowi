import type { Types } from 'mongoose';
import mongoose from 'mongoose';
import { ensureBatchMoveIndexes } from 'src/models/batch-move';
import { type PolicySnapshotHead, readPolicyByScope } from 'src/models/page-access-policy';
import * as adminOperations from 'src/service/page-access/admin-operations';
import { clearCollections, collectionOf, newId, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { bulkPages, fabricateBatch } from 'src/test/batch-move-fixtures';
import { armOff, armOn, randomTag, readyPage } from 'src/test/hierarchy-fixtures';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import request from 'supertest';

/** `GET /pages/batch-moves/{operationId}/reverse` over HTTP, together with the preview and execute it feeds. */

/** Before every batch in these cases, so a Page made now counts as created later. */
const OLD = new Date('2020-01-01T00:00:00Z');

describe('GET /api/pages/batch-moves/{operationId}/reverse (Hono)', () => {
  let alice: { _id: Types.ObjectId; token: string };
  let bob: { _id: Types.ObjectId; token: string };
  let root: PolicySnapshotHead;
  let tag: string;
  let sequence = 0;
  const nextKey = () => `reverse-http-${Date.now().toString(36)}-${(sequence++).toString(36).padStart(8, '0')}`;

  beforeAll(async () => {
    const account = async (name: string) => {
      const created = await createTestUser({ name, username: name, email: `${name}@example.com` });
      return { _id: created.user._id as Types.ObjectId, token: created.accessToken };
    };
    alice = await account(`bmrvalice${randomTag()}`);
    bob = await account(`bmrvbob${randomTag()}`);
    root = (await readPolicyByScope(crowi, { kind: 'root' })) as PolicySnapshotHead;
    await ensureBatchMoveIndexes(crowi);
  });

  beforeEach(async () => {
    tag = `/bmrh-${randomTag()}`;
    await armOn('model');
    // No realtime publisher runs under test, so accept invalidations as the server's runtime would.
    const original = adminOperations.createAdminAuthorizationDispatcher;
    jest
      .spyOn(adminOperations, 'createAdminAuthorizationDispatcher')
      .mockImplementation((target, ports) => original(target, { invalidationPublisher: async () => undefined, ...ports }));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await armOff();
    await clearCollections('pages', 'authorizationoperations', 'pagehistoryoperations');
    for (const name of ['batch_move_pages', 'batch_move_entries', 'pagehistoryevents', 'pointeroperationgates']) {
      await collectionOf(name as never).deleteMany({});
    }
    await resetNonRootPolicies();
  });

  const at = (path: string) => `${tag}${path}`;
  const move = (from: string, to: string, extra: Record<string, unknown> = {}) => ({ from_path: at(from), to_path: at(to), ...extra });
  const page = (path: string) => readyPage(at(path), alice, { head: root });
  const pages = () => collectionOf('pages');
  const pathOf = async (id: Types.ObjectId) => (await pages().findOne({ _id: id }))?.path as string;
  const reverse = (operationId: string, token = alice.token) => request(app).get(`/api/pages/batch-moves/${operationId}/reverse`).set(authHeaders(token));
  const preview = (moves: unknown[]) => request(app).post('/api/pages/batch-moves/preview').set(authHeaders(alice.token)).send({ moves });

  /** Preview then execute, expecting both to go through, and answer the operation id. */
  const run = async (moves: unknown[]): Promise<string> => {
    const shown = await preview(moves);
    expect({ status: shown.status, canExecute: shown.body.canExecute, conflicts: shown.body.conflicts }).toEqual({
      status: 200,
      canExecute: true,
      conflicts: [],
    });
    const done = await request(app)
      .post('/api/pages/batch-moves')
      .set(authHeaders(alice.token))
      .set('Idempotency-Key', nextKey())
      .send({ moves, previewToken: shown.body.previewToken });
    expect(done.status).toBe(200);
    return done.body.operationId;
  };

  it('moves a chain back, replacing the redirects, and can be reversed again (AC-1)', async () => {
    const a = await page('/a');
    const b = await page('/b');
    const operationId = await run([move('/a', '/b', { create_redirect: true }), move('/b', '/c')]);
    const stubs = () => pages().countDocuments({ redirectTo: { $ne: null }, path: { $regex: `^${tag}/` } });
    expect(await stubs()).toBe(1);

    const first = await reverse(operationId);
    expect(first.status).toBe(200);
    const undone = await run(first.body.moves);
    expect([await pathOf(a._id), await pathOf(b._id)]).toEqual([at('/a'), at('/b')]);
    // The redirect at `/a` was replaced by the page, and no new one was left behind.
    expect(await stubs()).toBe(0);

    const second = await reverse(undone);
    await run(second.body.moves);
    expect([await pathOf(a._id), await pathOf(b._id)]).toEqual([at('/b'), at('/c')]);
  });

  it('keeps a body edited after the move (AC-4)', async () => {
    const one = await page('/a');
    const operationId = await run([move('/a', '/b')]);
    const read = () =>
      request(app)
        .get(`/api/pages?page_id=${String(one._id)}`)
        .set(authHeaders(alice.token));
    const current = (await read()).body.page;
    const edited = await request(app)
      .put('/api/pages')
      .set(authHeaders(alice.token))
      .send({ page_id: String(one._id), body: 'edited after the move', revision_id: current.revision._id });
    expect(edited.status).toBe(200);

    await run((await reverse(operationId)).body.moves);

    const after = (await read()).body.page;
    expect([after.path, after.revision.body]).toEqual([at('/a'), 'edited after the move']);
  });

  it('writes nothing, except that a PAT records when it was used (AC-2)', async () => {
    await page('/a/x');
    await page('/a/y');
    const operationId = await run([move('/a', '/b', { include_descendants: true })]);
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const { token, tokenHash } = PersonalAccessToken.generateToken();
    await PersonalAccessToken.create({ tokenHash, userId: alice._id, name: 'reverse-pat', scopes: ['pages:write'] });

    const snapshot = async (): Promise<Record<string, unknown[]>> => {
      const db = mongoose.connection.db;
      if (!db) throw new Error('no database');
      const names = (await db.listCollections().toArray()).map((collection) => collection.name).sort();
      const rows: Record<string, unknown[]> = {};
      for (const name of names) rows[name] = await db.collection(name).find({}).sort({ _id: 1 }).toArray();
      return rows;
    };
    const before = await snapshot();

    expect((await reverse(operationId)).status).toBe(200);
    expect(await snapshot()).toEqual(before);

    expect((await reverse(operationId, token)).status).toBe(200);
    const after = await snapshot();
    const strip = (rows: Record<string, unknown[]>) => ({
      ...rows,
      personalaccesstokens: rows.personalaccesstokens.map((row) => ({ ...(row as Record<string, unknown>), lastUsedAt: null })),
    });
    expect(strip(after)).toEqual(strip(before));
  });

  it('answers only the owner of a finished batch (AC-9)', async () => {
    const make = (state: 'pending' | 'succeeded' | 'failed', command?: string) =>
      fabricateBatch({ actorId: alice._id, state, command, entries: [{ fromPath: at('/a'), toPath: at('/b'), includeDescendants: false, movers: [] }] });
    const pending = await make('pending');
    expect((await request(app).get(`/api/pages/batch-moves/${pending}/reverse`)).status).toBe(401);
    const notFinished = await reverse(pending);
    expect(notFinished.status).toBe(409);
    expect(notFinished.body).toEqual({
      error: {
        code: 'BATCH_MOVE_NOT_FINISHED',
        message:
          'This batch has not finished yet. Continue it with the same request and Idempotency-Key, or ask an administrator to repair it, then try again.',
      },
    });

    const others = await Promise.all([pending, await make('succeeded'), await make('failed')].map((id) => reverse(id, bob.token)));
    const unknown = [await reverse(newId().toHexString()), await reverse('not-an-id'), await reverse(await make('succeeded', 'pages.hierarchy.rename'))];
    const answers = [...others, ...unknown].map((res) => [res.status, res.body]);
    expect(answers).toEqual(answers.map(() => [404, others[0].body]));
    expect(others[0].body.error.code).toBe('PAGE_NOT_FOUND');

    const user = await crowi.model('User').findById(alice._id);
    const readOnly = createJwtUtil(crowi).signOauthAccessToken({
      apiCredentialVersion: 1,
      user: user as never,
      scopes: ['pages:read'],
      clientId: 'crowi-cli',
    });
    expect((await reverse(pending, readOnly)).status).toBe(403);
  });

  /** A finished move of `count` Pages from `/old` to `/new`, with a redirect left for each. */
  async function fabricatedFolderMove(count: number) {
    const names = Array.from({ length: count }, (_, i) => `p${i}`);
    const ids = await bulkPages(
      names.map((name) => at(`/new/${name}`)),
      { creator: alice._id, policyId: root._id, createdAt: OLD },
    );
    await pages().insertMany(
      names.map((name) => ({
        _id: newId(),
        path: at(`/old/${name}`),
        redirectTo: at(`/new/${name}`),
        status: 'published',
        grant: 1,
        grantedUsers: [],
        creator: alice._id,
        effectiveAccessPolicyId: root._id,
        authorizationPath: at(`/old/${name}`),
        createdAt: OLD,
        updatedAt: OLD,
      })),
    );
    return fabricateBatch({
      actorId: alice._id,
      createdAt: new Date('2021-01-01T00:00:00Z'),
      entries: [
        {
          fromPath: at('/old'),
          toPath: at('/new'),
          includeDescendants: true,
          movers: names.map((name, i) => ({ pageId: ids[i], fromPath: at(`/old/${name}`), toPath: at(`/new/${name}`) })),
        },
      ],
    });
  }

  it('previews a 500-page table with redirects, and leaves the limit to the preview once a page is added (AC-11)', async () => {
    const operationId = await fabricatedFolderMove(500);

    const full = await reverse(operationId);
    expect(full.body.entries[0]).toMatchObject({ form: 'folder', pageCount: 500 });
    const shown = await preview(full.body.moves);
    expect({ status: shown.status, conflicts: shown.body.conflicts }).toEqual({ status: 200, conflicts: [] });

    await bulkPages([at('/new/late')], { creator: alice._id, policyId: root._id });
    const grown = await reverse(operationId);
    expect(grown.body.entries[0]).toMatchObject({ form: 'folder', comesAlong: [{ path: at('/new/late'), returnsTo: at('/old/late') }] });
    const refused = await preview(grown.body.moves);
    expect([refused.status, refused.body.error.code]).toEqual([400, 'BATCH_MOVE_TOO_LARGE']);
  }, 120_000);

  it('keeps the folder form past 501 new pages, naming at most 501, and lets the preview refuse (AC-11)', async () => {
    const operationId = await fabricatedFolderMove(2);
    await bulkPages(
      Array.from({ length: 505 }, (_, i) => at(`/new/n${i}`)),
      { creator: alice._id, policyId: root._id },
    );

    const res = await reverse(operationId);

    expect(res.body.entries[0]).toMatchObject({ form: 'folder', reason: null, pageCount: 503 });
    expect(res.body.entries[0].comesAlong).toHaveLength(501);
    const refused = await preview(res.body.moves);
    expect([refused.status, refused.body.error.code]).toEqual([400, 'BATCH_MOVE_TOO_LARGE']);
  }, 120_000);
});
