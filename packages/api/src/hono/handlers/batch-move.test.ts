import { BATCH_MOVE_HIDDEN_PAGES_NOTICE } from '@crowi/api-contract';
import type { Types } from 'mongoose';
import mongoose from 'mongoose';
import { ensureBatchMoveIndexes } from 'src/models/batch-move';
import { type PolicySnapshotHead, readPolicyByScope } from 'src/models/page-access-policy';
import * as renameCommand from 'src/service/page-history/commands/rename';
import * as historyOperation from 'src/service/page-history/operation';
import * as transition from 'src/service/page-history/transition';
import * as adminOperations from 'src/service/page-access/admin-operations';
import { binding, clearCollections, collectionOf, makeUser, newId, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { armOff, armOn, randomTag, rawStub, readyPage } from 'src/test/hierarchy-fixtures';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import * as searchIndex from 'src/util/page-search-index';
import request from 'supertest';

/** `/pages/batch-moves*` over HTTP: the preview, who may run it, and the routes' scope. */

describe('Routes /api/pages/batch-moves (Hono)', () => {
  let alice: { _id: Types.ObjectId; token: string };
  let admin: { _id: Types.ObjectId; token: string };
  let root: PolicySnapshotHead;
  let tag: string;

  beforeAll(async () => {
    const account = async (name: string, isAdmin = false) => {
      const created = await createTestUser({ name, username: name, email: `${name}@example.com`, admin: isAdmin });
      return { _id: created.user._id as Types.ObjectId, token: created.accessToken };
    };
    alice = await account(`bmalice${randomTag()}`);
    admin = await account(`bmadmin${randomTag()}`, true);
    root = (await readPolicyByScope(crowi, { kind: 'root' })) as PolicySnapshotHead;
  });

  beforeEach(() => {
    tag = `/bmh-${randomTag()}`;
  });

  afterEach(async () => {
    await armOff();
    await clearCollections('pages', 'authorizationoperations', 'pagehistoryoperations');
    await resetNonRootPolicies();
  });

  const preview = (moves: unknown[], token = alice.token) => request(app).post('/api/pages/batch-moves/preview').set(authHeaders(token)).send({ moves });

  const countAll = async (): Promise<Record<string, number>> => {
    const db = mongoose.connection.db;
    if (!db) throw new Error('no database');
    const names = (await db.listCollections().toArray()).map((collection) => collection.name).sort();
    const counts: Record<string, number> = {};
    for (const name of names) counts[name] = await db.collection(name).countDocuments();
    return counts;
  };

  it('answers a preview with each entry and a token, writing nothing (AC-1)', async () => {
    await armOn('model');
    const one = await readyPage(`${tag}/one`, alice, { head: root });
    await readyPage(`${tag}/dir/a`, alice, { head: root });
    await readyPage(`${tag}/dir/b`, alice, { head: root });
    const before = await countAll();

    const res = await preview([
      { page_id: String(one._id), to_path: `${tag}/moved-one`, create_redirect: true },
      { from_path: `${tag}/dir`, to_path: `${tag}/moved-dir` },
    ]);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      notice: BATCH_MOVE_HIDDEN_PAGES_NOTICE,
      canExecute: true,
      accessChange: 'none',
      conflicts: [],
      limits: { maxEntries: 500, maxPages: 500, entries: 2, pages: 3 },
      entries: [
        {
          index: 0,
          source: { pageId: String(one._id), path: `${tag}/one` },
          toPath: `${tag}/moved-one`,
          pageCount: 1,
          redirectPaths: [`${tag}/one`],
        },
        { index: 1, source: { pageId: null, path: `${tag}/dir` }, toPath: `${tag}/moved-dir`, includeDescendants: true, pageCount: 2, redirectPaths: [] },
      ],
    });
    expect(res.body.previewToken).toMatch(/^v1\./);
    expect(await countAll()).toEqual(before);
  });

  it('refuses a move the caller may not make, the admin flag included (AC-9)', async () => {
    await armOn('model');
    const owner = await makeUser(crowi);
    const anchorId = newId();
    const owned = await publishPolicy(crowi, [binding('user', owner._id, 'manage'), binding('user', alice._id, 'read'), binding('user', admin._id, 'read')], {
      kind: 'page',
      anchorPageId: anchorId,
    });
    const readable = await readyPage(`${tag}/readable`, owner, { head: owned });

    for (const token of [alice.token, admin.token]) {
      const res = await preview([{ page_id: String(readable._id), to_path: `${tag}/elsewhere` }], token);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        canExecute: false,
        previewToken: null,
        conflicts: [{ code: 'BATCH_MOVE_NOT_PERMITTED', entryIndexes: [0], path: null }],
      });
    }
  });

  it.each(['a descendant', 'the destination scope', 'a replaced stub'])('refuses the whole batch when %s is one permission short (AC-9)', async (short) => {
    await armOn('model');
    const owner = await makeUser(crowi);
    // Alice may read and edit, but not manage.
    const lacking = (anchorPageId: Types.ObjectId) =>
      publishPolicy(crowi, [binding('user', owner._id, 'manage'), binding('user', alice._id, 'read')], { kind: 'page', anchorPageId });
    await readyPage(`${tag}/mine`, alice, { head: root });
    let move: { from_path: string; to_path: string };

    if (short === 'a descendant') {
      await readyPage(`${tag}/dir/a`, alice, { head: root });
      await readyPage(`${tag}/dir/b`, owner, { head: await lacking(newId()) });
      move = { from_path: `${tag}/dir`, to_path: `${tag}/moved-dir` };
    } else if (short === 'the destination scope') {
      const dest = await readyPage(`${tag}/dest`, owner, { head: root });
      const head = await lacking(dest._id);
      await collectionOf('pages').updateOne({ _id: dest._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: dest.path } });
      await readyPage(`${tag}/pub`, alice, { head: root });
      move = { from_path: `${tag}/pub`, to_path: `${tag}/dest/pub` };
    } else {
      await readyPage(`${tag}/pub`, alice, { head: root });
      await rawStub(`${tag}/left`, `${tag}/gone`, { head: await lacking(newId()) });
      move = { from_path: `${tag}/pub`, to_path: `${tag}/left` };
    }

    const res = await preview([{ from_path: `${tag}/mine`, to_path: `${tag}/moved-mine` }, move]);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ canExecute: false, previewToken: null, accessChange: null });
    expect(res.body.conflicts).toEqual([expect.objectContaining({ code: 'BATCH_MOVE_NOT_PERMITTED', entryIndexes: [1], path: null })]);
  });

  it('refuses a request without a token', async () => {
    const res = await request(app)
      .post('/api/pages/batch-moves/preview')
      .send({ moves: [{ from_path: `${tag}/a`, to_path: `${tag}/b` }] });
    expect(res.status).toBe(401);
  });

  it('answers a transition in progress when a page to move is held', async () => {
    await armOn('model');
    const held = await readyPage(`${tag}/held`, alice, { head: root });
    await collectionOf('pages').updateOne({ _id: held._id }, { $set: { historyTransition: { operationId: 'another-operation', kind: 'rename' } } });
    const res = await preview([{ page_id: String(held._id), to_path: `${tag}/moved` }]);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PAGE_TRANSITION_IN_PROGRESS');
  });

  it('refuses the whole batch under legacy authority and for a request it cannot read', async () => {
    await armOn('legacy');
    const legacy = await preview([{ from_path: `${tag}/a`, to_path: `${tag}/b` }]);
    expect(legacy.status).toBe(409);
    expect(legacy.body.error.code).toBe('POLICY_MODEL_REQUIRED');
    const run = await request(app)
      .post('/api/pages/batch-moves')
      .set(authHeaders(alice.token))
      .set('Idempotency-Key', `batch-http-legacy-${randomTag()}`)
      .send({ moves: [{ from_path: `${tag}/a`, to_path: `${tag}/b` }], previewToken: 'v1.x' });
    expect(run.status).toBe(409);
    expect(run.body.error.code).toBe('POLICY_MODEL_REQUIRED');
    expect(await collectionOf('authorizationoperations').countDocuments()).toBe(0);

    await armOff();
    await armOn('model');
    const invalid = await preview([]);
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe('BATCH_MOVE_ENTRY_INVALID');
    const extra = await preview([{ from_path: `${tag}/a`, to_path: `${tag}/b`, strategy: 'adopt-destination' }]);
    expect(extra.status).toBe(400);
    expect(extra.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('requires pages:write (AC-24)', async () => {
    await armOn('model');
    const user = await crowi.model('User').findById(alice._id);
    const readOnly = createJwtUtil(crowi).signOauthAccessToken({
      apiCredentialVersion: 1,
      user: user as never,
      scopes: ['pages:read'],
      clientId: 'crowi-cli',
    });
    const res = await preview([{ from_path: `${tag}/a`, to_path: `${tag}/b` }], readOnly);
    expect(res.status).toBe(403);
  });

  it('answers busy while another operation holds an overlapping region', async () => {
    await armOn('model');
    await readyPage(`${tag}/held/a`, alice, { head: root });
    await collectionOf('authorizationoperations').insertOne({
      state: 'pending',
      actorKey: newId().toHexString(),
      command: 'pages.hierarchy.test',
      idempotencyKey: newId().toHexString(),
      intent: { transition: { region: { kind: 'path-prefix', prefix: `${tag}/held` } } },
    });
    const res = await preview([{ from_path: `${tag}/held`, to_path: `${tag}/moved` }]);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('AUTHORIZATION_OPERATION_IN_PROGRESS');
  });

  describe('execute and status', () => {
    let sequence = 0;
    const nextKey = () => `batch-http-${Date.now().toString(36)}-${(sequence++).toString(36).padStart(8, '0')}`;
    const pagesCollection = () => collectionOf('pages');
    const batchCollection = (name: 'batch_move_pages' | 'batch_move_entries') => collectionOf(name as never);

    const execute = (moves: unknown[], previewToken: string, key: string | null, token = alice.token) => {
      const call = request(app).post('/api/pages/batch-moves').set(authHeaders(token));
      if (key) call.set('Idempotency-Key', key);
      return call.send({ moves, previewToken });
    };
    const status = (operationId: string, token = alice.token) => request(app).get(`/api/pages/batch-moves/${operationId}`).set(authHeaders(token));
    const tokenOf = async (moves: unknown[]): Promise<string> => {
      const res = await preview(moves);
      expect({ status: res.status, conflicts: res.body.conflicts }).toEqual({ status: 200, conflicts: [] });
      return res.body.previewToken;
    };
    const moveOf = (from: string, to: string, extra: Record<string, unknown> = {}) => ({ from_path: `${tag}${from}`, to_path: `${tag}${to}`, ...extra });
    const get = (id: Types.ObjectId) =>
      request(app)
        .get(`/api/pages?page_id=${String(id)}`)
        .set(authHeaders(alice.token));
    const operationOf = async (key: string) => (await collectionOf('authorizationoperations').findOne({ idempotencyKey: key })) as Record<string, any>;

    /** Rows with no content Revision: enough to move, and quick to make by the hundred. */
    async function bulkPages(paths: string[], fields: Record<string, unknown> = {}): Promise<Types.ObjectId[]> {
      const rows = paths.map((path) => ({
        _id: newId(),
        path,
        status: 'published',
        grant: 1,
        redirectTo: null,
        creator: alice._id,
        grantedUsers: [alice._id],
        accessGeneration: 1,
        effectiveAccessPolicyId: root._id,
        authorizationPath: path,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...fields,
      }));
      await pagesCollection().insertMany(rows);
      return rows.map((row) => row._id);
    }

    beforeAll(async () => {
      await ensureBatchMoveIndexes(crowi);
    });

    /** No realtime publisher runs under test, so accept invalidations as the server's runtime would. */
    const acceptInvalidations = () => {
      const original = adminOperations.createAdminAuthorizationDispatcher;
      jest
        .spyOn(adminOperations, 'createAdminAuthorizationDispatcher')
        .mockImplementation((target, ports) => original(target, { invalidationPublisher: async () => undefined, ...ports }));
    };

    beforeEach(async () => {
      await armOn('model');
      acceptInvalidations();
    });

    afterEach(async () => {
      jest.restoreAllMocks();
      await batchCollection('batch_move_pages').deleteMany({});
      await batchCollection('batch_move_entries').deleteMany({});
      await collectionOf('pagehistoryevents' as never).deleteMany({});
      await collectionOf('pointeroperationgates' as never).deleteMany({});
    });

    it('requires an Idempotency-Key and refuses a token that is not the preview (AC-12)', async () => {
      await readyPage(`${tag}/a`, alice, { head: root });
      const moves = [moveOf('/a', '/b')];
      const token = await tokenOf(moves);

      const missing = await execute(moves, token, null);
      expect(missing.status).toBe(400);
      expect(missing.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

      const wrong = await execute(moves, `${token}x`, nextKey());
      expect(wrong.status).toBe(409);
      expect(wrong.body.error.code).toBe('PREVIEW_STALE');
      expect(await collectionOf('authorizationoperations').countDocuments()).toBe(0);
    });

    /** A new revision of a policy's head with the same bindings, as a policy edit leaves. */
    async function bumpHead(policyId: Types.ObjectId) {
      const head = (await collectionOf('pageaccesspolicies').findOne({ _id: policyId })) as Record<string, any>;
      const next = newId().toHexString();
      for (const name of ['pageaccesssnapshotmanifests', 'pageaccessgrants'] as const) {
        const rows = await collectionOf(name).find({ policyId, policyRevision: head.headRevision }).toArray();
        if (rows.length) await collectionOf(name).insertMany(rows.map(({ _id, ...row }) => ({ ...row, policyRevision: next, ownerOperationId: newId() })));
      }
      await collectionOf('pageaccesspolicies').updateOne({ _id: policyId }, { $set: { headRevision: next } });
    }

    it.each([
      ['the content', (ids: Types.ObjectId[]) => pagesCollection().updateOne({ _id: ids[0] }, { $set: { currentRevision: newId() } })],
      ['the path', (ids: Types.ObjectId[]) => pagesCollection().updateOne({ _id: ids[0] }, { $set: { path: `${tag}/elsewhere` } })],
      ['the collab version', (ids: Types.ObjectId[]) => pagesCollection().updateOne({ _id: ids[0] }, { $inc: { collabLifecycleVersion: 1 } })],
      ['the generation', (ids: Types.ObjectId[]) => pagesCollection().updateOne({ _id: ids[0] }, { $inc: { accessGeneration: 1 } })],
      ['a descendant', () => bulkPages([`${tag}/dir/late`])],
      ['the destination', () => bulkPages([`${tag}/moved`])],
      ['the policy head', () => bumpHead(root._id)],
    ])('answers PREVIEW_STALE and writes nothing when %s changes after the preview (AC-12)', async (_label, change) => {
      const one = await readyPage(`${tag}/a`, alice, { head: root });
      await readyPage(`${tag}/dir/x`, alice, { head: root });
      const moves = [{ page_id: String(one._id), to_path: `${tag}/moved` }, moveOf('/dir', '/moved-dir')];
      const token = await tokenOf(moves);
      await change([one._id]);
      const before = (await pagesCollection().find({}).sort({ _id: 1 }).toArray()).map((row) => [row.path, row.accessGeneration, row.accessPolicyTransition]);

      const res = await execute(moves, token, nextKey());

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('PREVIEW_STALE');
      expect((await pagesCollection().find({}).sort({ _id: 1 }).toArray()).map((row) => [row.path, row.accessGeneration, row.accessPolicyTransition])).toEqual(
        before,
      );
      expect(await collectionOf('authorizationoperations').countDocuments()).toBe(0);
      expect(await batchCollection('batch_move_pages').countDocuments()).toBe(0);
    });

    it.each([
      ['a replaced stub', false],
      ['the policy head of a replaced stub', true],
    ])('answers PREVIEW_STALE when %s changes after the preview (AC-12 / AC-25)', async (_label, head) => {
      const anchor = await readyPage(`${tag}/area`, alice, { head: root });
      const own = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: anchor._id });
      await pagesCollection().updateOne({ _id: anchor._id }, { $set: { effectiveAccessPolicyId: own._id } });
      await readyPage(`${tag}/area/from`, alice, { head: own });
      const stub = await rawStub(`${tag}/area/to`, `${tag}/gone`, { head: own });
      const moves = [moveOf('/area/from', '/area/to')];
      const token = await tokenOf(moves);
      if (head) await bumpHead(own._id);
      else await pagesCollection().updateOne({ _id: stub }, { $set: { redirectTo: `${tag}/other` } });

      const res = await execute(moves, token, nextKey());

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('PREVIEW_STALE');
      expect(await collectionOf('authorizationoperations').countDocuments()).toBe(0);
    });

    it('hides the sealed Pages until the batch finishes, then shows them at their new paths (AC-14 / AC-22)', async () => {
      const page = await readyPage(`${tag}/seal`, alice, { head: root });
      const moves = [moveOf('/seal', '/sealed-to')];
      const token = await tokenOf(moves);
      const spy = jest.spyOn(searchIndex, 'indexPageInSearchByIdStrict').mockResolvedValue({ ok: false, reason: 'SEARCH_UNAVAILABLE' } as never);
      const key = nextKey();

      const pending = await execute(moves, token, key);
      expect(pending.status).toBe(202);
      expect(pending.body).toMatchObject({ outcome: 'pending', operationId: expect.any(String) });
      expect(pending.body.retryAt).toEqual(expect.any(String));

      expect((await get(page._id)).status).toBe(404);
      const list = await request(app)
        .get(`/api/pages/list?path=${encodeURIComponent(`${tag}/`)}`)
        .set(authHeaders(alice.token));
      expect(JSON.stringify(list.body)).not.toContain(String(page._id));
      const write = await request(app)
        .put('/api/pages')
        .set(authHeaders(alice.token))
        .send({ page_id: String(page._id), body: 'x', revision_id: String(page.revision) });
      expect(write.status).toBeGreaterThanOrEqual(400);

      const running = await status(pending.body.operationId);
      expect(running.body).toMatchObject({
        state: 'pending',
        counts: { entries: 1, pages: 1, sealed: 1, moved: 1, released: 0 },
        blocked: { code: 'busy' },
        resumable: true,
        undoable: false,
      });
      expect((await status(pending.body.operationId, admin.token)).status).toBe(404);
      expect((await status(newId().toHexString())).status).toBe(404);
      expect((await status('not-an-id')).status).toBe(404);

      await collectionOf('authorizationoperations').updateOne(
        { idempotencyKey: key },
        { $set: { 'progress.recovery': 'required', 'progress.recoveryCode': 'marker-source-mismatch' } },
      );
      expect((await status(pending.body.operationId)).body).toMatchObject({ blocked: { code: 'marker-source-mismatch' }, resumable: false });
      await collectionOf('authorizationoperations').updateOne({ idempotencyKey: key }, { $unset: { 'progress.recovery': 1, 'progress.recoveryCode': 1 } });

      spy.mockRestore();
      await collectionOf('authorizationoperations').updateOne({ idempotencyKey: key }, { $set: { 'lease.until': new Date(Date.now() - 1000) } });
      const done = await execute(moves, token, key);
      expect(done.status).toBe(200);
      expect(done.body).toMatchObject({
        outcome: 'succeeded',
        accessChange: 'none',
        counts: { entries: 1, pages: 1, moved: 1, redirects: 0 },
        entries: [{ index: 0, fromPath: `${tag}/seal`, toPath: `${tag}/sealed-to`, pageCount: 1, redirectPaths: [] }],
      });
      expect((await get(page._id)).body.page.path).toBe(`${tag}/sealed-to`);
      expect((await status(done.body.operationId)).body).toMatchObject({ state: 'succeeded', blocked: null, resumable: false, undoable: true });

      const other = await execute([moveOf('/seal', '/other')], token, key);
      expect(other.status).toBe(409);
      expect(other.body.error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
    });

    it('requires pages:write to execute and to read a status (AC-24)', async () => {
      const user = await crowi.model('User').findById(alice._id);
      const readOnly = createJwtUtil(crowi).signOauthAccessToken({
        apiCredentialVersion: 1,
        user: user as never,
        scopes: ['pages:read'],
        clientId: 'crowi-cli',
      });
      expect((await execute([moveOf('/a', '/b')], 'v1.x', nextKey(), readOnly)).status).toBe(403);
      expect((await status(newId().toHexString(), readOnly)).status).toBe(403);
    });

    it('moves a folder with a draft the caller cannot read, counting and naming only what they can (AC-27)', async () => {
      const other = await makeUser(crowi);
      await readyPage(`${tag}/dir/open`, alice, { head: root });
      const draftHead = await publishPolicy(crowi, [binding('user', other._id, 'manage')]);
      const draft = await readyPage(`${tag}/dir/draft`, other, { head: root, status: 'draft' });
      await pagesCollection().updateOne({ _id: draft._id }, { $set: { grant: 4 } });
      expect(draftHead).toBeTruthy();
      const moves = [moveOf('/dir', '/newdir', { create_redirect: true })];

      const shown = await preview(moves);
      expect(shown.body.entries[0]).toMatchObject({ pageCount: 1, redirectPaths: [`${tag}/dir/open`] });
      expect(shown.body.notice).toBe(BATCH_MOVE_HIDDEN_PAGES_NOTICE);

      const res = await execute(moves, shown.body.previewToken, nextKey());
      expect(res.status).toBe(200);
      expect(res.body.counts).toMatchObject({ pages: 1, moved: 1, redirects: 1 });
      expect(res.body.entries[0].redirectPaths).toEqual([`${tag}/dir/open`]);
      expect((await pagesCollection().findOne({ _id: draft._id }))?.path).toBe(`${tag}/newdir/draft`);
    });

    it('refuses 501 entries and 501 Pages (AC-21)', async () => {
      const many = await preview(Array.from({ length: 501 }, (_, i) => moveOf(`/n${i}`, `/m${i}`)));
      expect(many.status).toBe(400);
      expect(many.body.error.code).toBe('BATCH_MOVE_ENTRY_INVALID');

      await bulkPages(Array.from({ length: 501 }, (_, i) => `${tag}/big/p${i}`));
      const big = await preview([moveOf('/big', '/bigger')]);
      expect(big.status).toBe(400);
      expect(big.body.error.code).toBe('BATCH_MOVE_TOO_LARGE');
    });

    // Each entry is planned on its own, so 500 entries cost minutes; a folder of 500 is planned once and seals,
    // moves and releases item by item all the same.
    it.each([
      ['one folder of 500 Pages over 500 stubs', 500, (_names: string[]) => [moveOf('/s', '/t')]],
      ['one entry per Page over a stub each', 25, (names: string[]) => names.map((name) => moveOf(`/s/${name}`, `/t/${name}`))],
    ])(
      'answers 202 at the deadline and finishes on resends, renewing the lease per item: %s (AC-21 / AC-27)',
      async (_label, count, movesOf) => {
        const names = Array.from({ length: count }, (_, i) => `p${i}`);
        const ids = await bulkPages(names.map((name) => `${tag}/s/${name}`));
        await bulkPages(
          names.map((name) => `${tag}/t/${name}`),
          { redirectTo: `${tag}/gone` },
        );
        const moves = movesOf(names);
        const token = await tokenOf(moves);
        const key = nextKey();

        // Each sealed source counts as 2 s of request time, so the deadline passes inside the re-check whatever the machine.
        const realNow = Date.now.bind(Date);
        let elapsed = 0;
        jest.spyOn(Date, 'now').mockImplementation(() => realNow() + elapsed);
        /** `lease.until` as each item of a stage starts: an item that did not renew would repeat the one before it. */
        const leases: Record<string, number[]> = { sealing: [], moving: [], releasing: [] };
        const observe = <M extends object>(module: M, name: keyof M, stage: keyof typeof leases, cost = 0) => {
          const target = module as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
          const original = target[name as string];
          jest.spyOn(target, name as string).mockImplementation(async (...args: unknown[]) => {
            elapsed += cost;
            leases[stage].push((await operationOf(key)).lease.until.getTime());
            return original(...args);
          });
        };
        observe(historyOperation, 'sealJointChildSource', 'sealing', 2000);
        observe(renameCommand, 'runJointRenameEffects', 'moving');
        observe(transition, 'exitJointTransition', 'releasing');

        let res = await execute(moves, token, key);
        expect({ status: res.status, retryAt: res.body.retryAt }).toEqual({ status: 202, retryAt: null });
        expect((await operationOf(key)).progress.extensionSealed).toBe(true);
        elapsed = 0;
        for (let resend = 0; res.status === 202 && resend < 20; resend++) res = await execute(moves, token, key);

        expect(res.status).toBe(200);
        expect(res.body.counts).toMatchObject({ entries: moves.length, pages: count, moved: count });
        expect(await pagesCollection().countDocuments({ _id: { $in: ids }, path: { $regex: `^${tag}/t/` }, accessPolicyTransition: null })).toBe(count);
        expect(await pagesCollection().countDocuments({ redirectTo: `${tag}/gone` })).toBe(0);
        for (const [stage, seen] of Object.entries(leases)) {
          expect({ stage, items: seen.length >= count, stale: seen.filter((until, i) => i > 0 && until <= seen[i - 1]).length }).toEqual({
            stage,
            items: true,
            stale: 0,
          });
        }
      },
      300_000,
    );
  });
});
