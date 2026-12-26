import mongoose from 'mongoose';
import { hexOf, newId } from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import {
  createBatchMoveRows,
  ensureBatchMoveIndexes,
  type NewBatchMoveEntry,
  type NewBatchMovePage,
  readBatchMoveEntries,
  readBatchMovePages,
  updateBatchMovePage,
} from './batch-move';

const entry = (index: number): NewBatchMoveEntry => ({
  index,
  sourcePageId: newId(),
  fromPath: `/from-${index}`,
  toPath: `/to-${index}`,
  includeDescendants: false,
  createRedirect: true,
  pageCount: 1,
});

const page = (role: 'mover' | 'stub' = 'mover'): NewBatchMovePage => ({
  pageId: newId(),
  entryIndex: 0,
  role,
  subtree: false,
  fromPath: '/from',
  toPath: '/to',
  expected: {
    path: '/from',
    generation: 2,
    revision: newId(),
    currentRevision: null,
    collabLifecycleVersion: 0,
    pointer: newId(),
    status: 'published',
    redirectTo: null,
  },
});

const post = () => ({ path: '/to', generation: 3, revision: newId(), pointer: newId(), status: 'published' });

describe('batch move rows', () => {
  beforeAll(async () => {
    await ensureBatchMoveIndexes(crowi);
  });

  beforeEach(async () => {
    await mongoose.connection.collection('batch_move_entries').deleteMany({});
    await mongoose.connection.collection('batch_move_pages').deleteMany({});
  });

  it('stores the named fields and reads them back per batch, entries in request order', async () => {
    const batchId = newId();
    const mover = page();
    await createBatchMoveRows(crowi, { batchId, entries: [entry(1), entry(0)], pages: [mover] });
    await createBatchMoveRows(crowi, { batchId: newId(), entries: [entry(0)], pages: [page()] });

    const entries = await readBatchMoveEntries(crowi, batchId);
    expect(entries.map((row) => row.index)).toEqual([0, 1]);
    expect(Object.keys(entries[0])).toEqual(
      expect.arrayContaining(['batchId', 'index', 'sourcePageId', 'fromPath', 'toPath', 'includeDescendants', 'createRedirect', 'pageCount']),
    );

    const [row] = await readBatchMovePages(crowi, batchId);
    expect(hexOf(row.pageId)).toBe(hexOf(mover.pageId));
    expect(row).toMatchObject({ role: 'mover', status: 'planned', post: null, redirectStubId: null, redirectPath: null, subtree: false });
    expect(Object.keys(row.expected).sort()).toEqual(Object.keys(mover.expected).sort());
  });

  it('refuses a second row for the same (batchId, index) or (batchId, pageId)', async () => {
    const batchId = newId();
    const mover = page();
    await createBatchMoveRows(crowi, { batchId, entries: [entry(0)], pages: [mover] });
    await expect(createBatchMoveRows(crowi, { batchId, entries: [entry(0)], pages: [] })).rejects.toThrow();
    await expect(createBatchMoveRows(crowi, { batchId, entries: [entry(1)], pages: [mover] })).rejects.toThrow();
  });

  it('keeps no expiry on either collection', async () => {
    for (const name of ['batch_move_entries', 'batch_move_pages']) {
      const indexes = await mongoose.connection.collection(name).indexes();
      expect(indexes.filter((index) => index.expireAfterSeconds !== undefined)).toEqual([]);
      expect(indexes.filter((index) => index.unique)).toHaveLength(1);
    }
  });

  it('advances a mover planned, moved, released and never back', async () => {
    const batchId = newId();
    const mover = page();
    await createBatchMoveRows(crowi, { batchId, entries: [entry(0)], pages: [mover] });
    const moved = {
      batchId,
      pageId: mover.pageId,
      role: 'mover' as const,
      status: 'moved' as const,
      post: post(),
      redirectStubId: newId(),
      redirectPath: '/from',
    };
    const released = { batchId, pageId: mover.pageId, role: 'mover' as const, status: 'released' as const, post: post() };

    expect(await updateBatchMovePage(crowi, released)).toBe('rejected');
    expect(await updateBatchMovePage(crowi, moved)).toBe('updated');
    expect(await updateBatchMovePage(crowi, moved)).toBe('updated');
    expect(await updateBatchMovePage(crowi, released)).toBe('updated');
    expect(await updateBatchMovePage(crowi, moved)).toBe('rejected');
    expect((await readBatchMovePages(crowi, batchId))[0]).toMatchObject({ status: 'released', redirectPath: '/from' });
  });

  it('deletes only a stub row, and never a mover as a stub', async () => {
    const batchId = newId();
    const stub = page('stub');
    const mover = page();
    await createBatchMoveRows(crowi, { batchId, entries: [entry(0)], pages: [stub, mover] });
    const deleted = (pageId: typeof stub.pageId) => ({ batchId, pageId, role: 'stub' as const, status: 'deleted' as const });

    expect(await updateBatchMovePage(crowi, deleted(mover.pageId))).toBe('rejected');
    expect(await updateBatchMovePage(crowi, deleted(stub.pageId))).toBe('updated');
    expect((await readBatchMovePages(crowi, batchId)).find((row) => row.role === 'stub')).toMatchObject({ status: 'deleted', post: null });
  });
});
