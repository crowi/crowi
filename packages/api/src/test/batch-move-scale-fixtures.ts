import type { Types } from 'mongoose';
import { ensureBatchMoveIndexes } from 'src/models/batch-move';
import { type PolicySnapshotHead, readPolicyByScope } from 'src/models/page-access-policy';
import * as adminOperations from 'src/service/page-access/admin-operations';
import { clearCollections, collectionOf, newId } from 'src/test/authorization-fixtures';
import { armOff, armOn, randomTag } from 'src/test/hierarchy-fixtures';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import request from 'supertest';

/** A loaded machine plans 500 one-Page entries in tens of seconds, and an execute plans three times. */
export const SCALE_TIMEOUT_MS = 600_000;

/** The shared setup of the size-limit suites of `/pages/batch-moves*`. Call inside a `describe`. */
export function useBatchMoveScale() {
  let alice: { _id: Types.ObjectId; token: string };
  let root: PolicySnapshotHead;
  let tag: string;
  let sequence = 0;
  const pagesCollection = () => collectionOf('pages');
  const nextKey = () => `batch-scale-${Date.now().toString(36)}-${(sequence++).toString(36).padStart(8, '0')}`;
  const operationOf = async (key: string) => (await collectionOf('authorizationoperations').findOne({ idempotencyKey: key })) as Record<string, any>;
  const moveOf = (from: string, to: string) => ({ from_path: `${tag}${from}`, to_path: `${tag}${to}` });
  const preview = (moves: unknown[]) => request(app).post('/api/pages/batch-moves/preview').set(authHeaders(alice.token)).send({ moves });
  const execute = (moves: unknown[], previewToken: string, key: string) =>
    request(app).post('/api/pages/batch-moves').set(authHeaders(alice.token)).set('Idempotency-Key', key).send({ moves, previewToken });
  const tokenOf = async (moves: unknown[]): Promise<string> => {
    const res = await preview(moves);
    expect({ status: res.status, conflicts: res.body.conflicts }).toEqual({ status: 200, conflicts: [] });
    return res.body.previewToken;
  };
  /** Resend until the batch finishes: a request that runs out of its budget answers 202 and gives its lease back. */
  const finish = async (moves: unknown[], token: string, key: string) => {
    let res = await execute(moves, token, key);
    for (let attempt = 0; res.status === 202 && attempt < 30; attempt++) {
      await collectionOf('authorizationoperations').updateOne({ idempotencyKey: key }, { $set: { 'lease.until': new Date(Date.now() - 1000) } });
      res = await execute(moves, token, key);
    }
    return res;
  };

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

  const acceptInvalidations = () => {
    const original = adminOperations.createAdminAuthorizationDispatcher;
    jest
      .spyOn(adminOperations, 'createAdminAuthorizationDispatcher')
      .mockImplementation((target, ports) => original(target, { invalidationPublisher: async () => undefined, ...ports }));
  };

  beforeAll(async () => {
    await ensureBatchMoveIndexes(crowi);
    const name = `bmscale${randomTag()}`;
    const created = await createTestUser({ name, username: name, email: `${name}@example.com`, admin: false });
    alice = { _id: created.user._id as Types.ObjectId, token: created.accessToken };
    root = (await readPolicyByScope(crowi, { kind: 'root' })) as PolicySnapshotHead;
  });

  beforeEach(async () => {
    tag = `/bms-${randomTag()}`;
    await armOn('model');
    acceptInvalidations();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await armOff();
    await clearCollections('pages', 'authorizationoperations', 'pagehistoryoperations');
    for (const name of ['batch_move_pages', 'batch_move_entries', 'pagehistoryevents', 'pointeroperationgates']) {
      await collectionOf(name as never).deleteMany({});
    }
  });

  return { tagOf: () => tag, pagesCollection, nextKey, operationOf, moveOf, preview, execute, tokenOf, finish, bulkPages, acceptInvalidations };
}
