import type { BatchMoveEntry } from '@crowi/api-contract';
import type { Model, Types } from 'mongoose';
import { model, Schema } from 'mongoose';
import type Crowi from 'src/crowi';
import { ensureCollectionAndIndexes, guarded } from './authorization-model-support';

/**
 * The per-entry and per-Page record of a batch move (`batch_move_entries`, `batch_move_pages`), keyed by the
 * `AuthorizationOperation` that runs it (`batchId`). An operation envelope is rewritten whole on every progress
 * write, so per-Page state lives here; and no TTL, because an undo reads these rows long after the history rows of
 * the move have expired. A row's `status` only moves forward: a mover `planned → moved → released`, a stub
 * `planned → deleted`. Why a batch stopped is the operation's `progress.recoveryCode`, never a row's.
 */

const MODULE = 'batch-move';

export type BatchMovePageRole = 'mover' | 'stub';
export type BatchMovePageStatus = 'planned' | 'moved' | 'released' | 'deleted';

export interface BatchMoveEntryDocument {
  batchId: Types.ObjectId;
  index: number;
  sourcePageId: Types.ObjectId | null;
  fromPath: string;
  toPath: string;
  includeDescendants: boolean;
  createRedirect: boolean;
  /** The Pages of the entry the caller could read when the batch was accepted. */
  pageCount: number;
  /** The entry as the request sent it, so a re-plan sees exactly the same table. */
  request?: BatchMoveEntry;
}

/** The Page as the batch was accepted on it. */
export interface BatchMovePageExpected {
  path: string;
  generation: number;
  revision: Types.ObjectId | null;
  currentRevision: Types.ObjectId | null;
  collabLifecycleVersion: number;
  pointer: Types.ObjectId | null;
  status: string | null;
  redirectTo: string | null;
}

/** The Page as the batch left it. */
export interface BatchMovePagePost {
  path: string;
  generation: number;
  revision: Types.ObjectId | null;
  pointer: Types.ObjectId | null;
  status: string | null;
}

export interface BatchMovePageDocument {
  batchId: Types.ObjectId;
  pageId: Types.ObjectId;
  entryIndex: number;
  role: BatchMovePageRole;
  subtree: boolean;
  fromPath: string;
  toPath: string;
  expected: BatchMovePageExpected;
  post: BatchMovePagePost | null;
  redirectStubId: Types.ObjectId | null;
  redirectPath: string | null;
  status: BatchMovePageStatus;
  /** Whether the caller could read the Page when the batch was accepted; only such Pages are counted or named back. */
  visible?: boolean;
}

const nullableId = { type: Schema.Types.ObjectId, default: null };
const nullableString = { type: String, default: null };

const entrySchema = new Schema<BatchMoveEntryDocument>(
  {
    batchId: { type: Schema.Types.ObjectId, required: true },
    index: { type: Number, required: true },
    sourcePageId: nullableId,
    fromPath: { type: String, required: true },
    toPath: { type: String, required: true },
    includeDescendants: { type: Boolean, required: true },
    createRedirect: { type: Boolean, required: true },
    pageCount: { type: Number, required: true },
    request: { type: Schema.Types.Mixed },
  },
  { autoIndex: false, autoCreate: false, versionKey: false },
);
entrySchema.index({ batchId: 1, index: 1 }, { unique: true });

const expectedSchema = new Schema<BatchMovePageExpected>(
  {
    path: { type: String, required: true },
    generation: { type: Number, required: true },
    revision: nullableId,
    currentRevision: nullableId,
    collabLifecycleVersion: { type: Number, required: true },
    pointer: nullableId,
    status: nullableString,
    redirectTo: nullableString,
  },
  { _id: false },
);

const postSchema = new Schema<BatchMovePagePost>(
  {
    path: { type: String, required: true },
    generation: { type: Number, required: true },
    revision: nullableId,
    pointer: nullableId,
    status: nullableString,
  },
  { _id: false },
);

const pageSchema = new Schema<BatchMovePageDocument>(
  {
    batchId: { type: Schema.Types.ObjectId, required: true },
    pageId: { type: Schema.Types.ObjectId, required: true },
    entryIndex: { type: Number, required: true },
    role: { type: String, enum: ['mover', 'stub'], required: true },
    subtree: { type: Boolean, required: true },
    fromPath: { type: String, required: true },
    toPath: { type: String, required: true },
    expected: { type: expectedSchema, required: true },
    post: { type: postSchema, default: null },
    redirectStubId: nullableId,
    redirectPath: nullableString,
    status: { type: String, enum: ['planned', 'moved', 'released', 'deleted'], required: true, default: 'planned' },
    visible: { type: Boolean, default: true },
  },
  { autoIndex: false, autoCreate: false, versionKey: false },
);
pageSchema.index({ batchId: 1, pageId: 1 }, { unique: true });

let compiledEntry: Model<BatchMoveEntryDocument> | undefined;
let compiledPage: Model<BatchMovePageDocument> | undefined;

function compileEntry(_crowi: Crowi) {
  compiledEntry ??= model('BatchMoveEntry', entrySchema, 'batch_move_entries') as unknown as Model<BatchMoveEntryDocument>;
  return compiledEntry;
}

function compilePage(_crowi: Crowi) {
  compiledPage ??= model('BatchMovePage', pageSchema, 'batch_move_pages') as unknown as Model<BatchMovePageDocument>;
  return compiledPage;
}

export async function ensureBatchMoveIndexes(crowi: Crowi): Promise<void> {
  await ensureCollectionAndIndexes(MODULE, compileEntry(crowi), [{ key: { batchId: 1, index: 1 }, unique: true }]);
  await ensureCollectionAndIndexes(MODULE, compilePage(crowi), [{ key: { batchId: 1, pageId: 1 }, unique: true }]);
}

export type NewBatchMoveEntry = Omit<BatchMoveEntryDocument, 'batchId'>;
export type NewBatchMovePage = Omit<BatchMovePageDocument, 'batchId' | 'post' | 'redirectStubId' | 'redirectPath' | 'status'>;

/** Record one accepted batch. Every Page row starts `planned`. Called once, by the request that created the operation. */
export async function createBatchMoveRows(
  crowi: Crowi,
  input: { batchId: Types.ObjectId; entries: readonly NewBatchMoveEntry[]; pages: readonly NewBatchMovePage[] },
): Promise<void> {
  await guarded(MODULE, async () => {
    await compileEntry(crowi).insertMany(input.entries.map((entry) => ({ ...entry, batchId: input.batchId })));
    await compilePage(crowi).insertMany(input.pages.map((page) => ({ ...page, batchId: input.batchId })));
  });
}

/** A batch's entries in request order, from the primary. */
export async function readBatchMoveEntries(crowi: Crowi, batchId: Types.ObjectId): Promise<BatchMoveEntryDocument[]> {
  return guarded(MODULE, () => compileEntry(crowi).find({ batchId }).sort({ index: 1 }).read('primary').lean<BatchMoveEntryDocument[]>().exec());
}

/** A batch's Page rows in Page id order, from the primary. */
export async function readBatchMovePages(crowi: Crowi, batchId: Types.ObjectId): Promise<BatchMovePageDocument[]> {
  return guarded(MODULE, () => compilePage(crowi).find({ batchId }).sort({ pageId: 1 }).read('primary').lean<BatchMovePageDocument[]>().exec());
}

/** One Page row of a batch, from the primary. */
export async function readBatchMovePage(crowi: Crowi, batchId: Types.ObjectId, pageId: Types.ObjectId): Promise<BatchMovePageDocument | null> {
  return guarded(MODULE, () => compilePage(crowi).findOne({ batchId, pageId }).read('primary').lean<BatchMovePageDocument>().exec());
}

/** The mover of a batch that started at `fromPath`, from the primary. */
export async function findBatchMoveMoverFrom(crowi: Crowi, batchId: Types.ObjectId, fromPath: string): Promise<BatchMovePageDocument | null> {
  return guarded(MODULE, () => compilePage(crowi).findOne({ batchId, role: 'mover', fromPath }).read('primary').lean<BatchMovePageDocument>().exec());
}

export type BatchMovePageUpdate =
  | { role: 'mover'; status: 'moved'; post: BatchMovePagePost; redirectStubId: Types.ObjectId | null; redirectPath: string | null }
  | { role: 'mover'; status: 'released'; post: BatchMovePagePost }
  | { role: 'stub'; status: 'deleted' };

/** The states each target may be written over: itself (a replay) and the ones before it. */
const UPDATABLE_FROM: Readonly<Record<BatchMovePageUpdate['status'], readonly BatchMovePageStatus[]>> = {
  moved: ['planned', 'moved'],
  released: ['moved', 'released'],
  deleted: ['planned', 'deleted'],
};

/** Advance one Page row. `rejected` means no row of this role is in a state the target may follow; nothing is written. */
export async function updateBatchMovePage(
  crowi: Crowi,
  input: { batchId: Types.ObjectId; pageId: Types.ObjectId } & BatchMovePageUpdate,
): Promise<'updated' | 'rejected'> {
  const { batchId, pageId, role, ...patch } = input;
  return guarded(MODULE, async () => {
    const result = await compilePage(crowi)
      .updateOne({ batchId, pageId, role, status: { $in: UPDATABLE_FROM[patch.status] } }, { $set: patch })
      .exec();
    return result.matchedCount === 1 ? 'updated' : 'rejected';
  });
}
