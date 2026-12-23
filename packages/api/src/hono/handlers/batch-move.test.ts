import { BATCH_MOVE_HIDDEN_PAGES_NOTICE } from '@crowi/api-contract';
import type { Types } from 'mongoose';
import mongoose from 'mongoose';
import { type PolicySnapshotHead, readPolicyByScope } from 'src/models/page-access-policy';
import { binding, clearCollections, collectionOf, makeUser, newId, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { armOff, armOn, randomTag, rawStub, readyPage } from 'src/test/hierarchy-fixtures';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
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
});
