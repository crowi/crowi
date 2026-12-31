import { randomBytes } from 'node:crypto';
import type { Model, Types } from 'mongoose';
import { model, Schema } from 'mongoose';
import type Crowi from 'src/crowi';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';
import { ensureCollectionAndIndexes, guarded } from './authorization-model-support';

const MODULE = 'page-search-work';

/**
 * The durable work row behind every per-Page search index write (I-2). Each request to bring a Page's index entry
 * up to date takes a ticket (`requested` + 1). A worker owns the row by token, captures the highest ticket at that
 * moment, writes the Page's CURRENT state once, and only then records that ticket as completed. A strict caller
 * acknowledges only when its own ticket is completed, so a write that started before the caller's change can never
 * acknowledge it.
 *
 * Ownership has no expiry. A worker that reached the driver and could not show the write did not happen keeps the
 * row (`blockedCode` set) until an operator resolves it during a maintenance stop: elapsed time is never evidence
 * that an in-flight backend write will not land later. A worker that was killed leaves its row owned without a code;
 * `ownedAt` tells that row from one a live worker holds.
 */

interface WorkFields {
  pageId: Types.ObjectId;
  requested: number;
  completed: number;
  ownerToken: string | null;
  ownerTicket: number | null;
  blockedCode: string | null;
  ownedAt?: Date | null;
  updatedAt: Date;
}

const workSchema = new Schema<WorkFields>(
  {
    pageId: { type: Schema.Types.ObjectId, required: true },
    requested: { type: Number, required: true },
    completed: { type: Number, required: true },
    ownerToken: { type: String, default: null },
    ownerTicket: { type: Number, default: null },
    blockedCode: { type: String, default: null },
    ownedAt: { type: Date, default: null },
    updatedAt: { type: Date, default: Date.now },
  },
  { autoIndex: false, autoCreate: false, versionKey: false },
);
workSchema.index({ pageId: 1 }, { unique: true });
// The explicit sweep walks rows that still owe a write, and the inventory walks held rows.
workSchema.index({ ownerToken: 1, _id: 1 });

let compiled: Model<WorkFields> | undefined;

function compilePageSearchWork(_crowi: Crowi) {
  compiled ??= model('PageSearchWork', workSchema) as unknown as Model<WorkFields>;
  return compiled;
}

export type PageSearchWorkRow = Readonly<{
  _id: Types.ObjectId;
  pageId: Types.ObjectId;
  requested: number;
  completed: number;
  ownerToken: string | null;
  ownerTicket: number | null;
  blockedCode: string | null;
}>;

const toRow = (raw: Record<string, unknown>): PageSearchWorkRow =>
  Object.freeze({
    _id: raw._id as Types.ObjectId,
    pageId: raw.pageId as Types.ObjectId,
    requested: typeof raw.requested === 'number' ? raw.requested : 0,
    completed: typeof raw.completed === 'number' ? raw.completed : 0,
    ownerToken: typeof raw.ownerToken === 'string' ? raw.ownerToken : null,
    ownerTicket: typeof raw.ownerTicket === 'number' ? raw.ownerTicket : null,
    blockedCode: typeof raw.blockedCode === 'string' ? raw.blockedCode : null,
  });

export async function ensurePageSearchWorkIndexes(crowi: Crowi): Promise<void> {
  await ensureCollectionAndIndexes(MODULE, compilePageSearchWork(crowi), [{ key: { pageId: 1 }, unique: true }, { key: { ownerToken: 1, _id: 1 } }]);
}

export async function readPageSearchWork(crowi: Crowi, pageId: Types.ObjectId): Promise<PageSearchWorkRow | null> {
  return guarded(MODULE, async () => {
    const row = await compilePageSearchWork(crowi).collection.findOne({ pageId }, { readPreference: 'primary' });
    return row ? toRow(row as Record<string, unknown>) : null;
  });
}

/** Take the next ticket for `pageId`: `requested` + 1, atomically. The ticket is what a strict caller waits for. */
export async function enqueuePageSearchWork(crowi: Crowi, pageId: Types.ObjectId): Promise<number> {
  return guarded(MODULE, async () => {
    const collection = compilePageSearchWork(crowi).collection;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const row = await collection.findOneAndUpdate(
          { pageId },
          {
            $inc: { requested: 1 },
            $setOnInsert: { pageId, completed: 0, ownerToken: null, ownerTicket: null, blockedCode: null },
            $currentDate: { updatedAt: true },
          },
          { upsert: true, returnDocument: 'after' },
        );
        if (row && typeof row.requested === 'number') return row.requested;
      } catch (err) {
        // Two first enqueues raced on the unique page id; the loser increments the winner's row.
        if (!isDuplicateKeyError(err)) throw err;
      }
    }
    throw new Error('page search work: enqueue did not converge');
  });
}

export type ClaimedPageSearchWork = Readonly<{ pageId: Types.ObjectId; token: string; ticket: number }>;

/**
 * Own the row by a fresh token, capturing the highest ticket at this instant as the one the write will complete.
 * Only an unowned row can be claimed: a live or held owner is never taken over.
 */
export async function claimPageSearchWork(crowi: Crowi, pageId: Types.ObjectId): Promise<ClaimedPageSearchWork | null> {
  const token = randomBytes(12).toString('hex');
  return guarded(MODULE, async () => {
    const row = await compilePageSearchWork(crowi).collection.findOneAndUpdate(
      { pageId, ownerToken: null, $expr: { $gt: ['$requested', '$completed'] } },
      [{ $set: { ownerToken: token, ownerTicket: '$requested', blockedCode: null, ownedAt: '$$NOW', updatedAt: '$$NOW' } }],
      { returnDocument: 'after' },
    );
    if (!row || row.ownerToken !== token || typeof row.ownerTicket !== 'number') return null;
    return Object.freeze({ pageId, token, ticket: row.ownerTicket });
  });
}

/** The row's tickets after an acknowledgement. */
export type AckedPageSearchWork = Readonly<{ requested: number; completed: number }>;

/**
 * Record the captured ticket as completed and release the row, by the owning token only. Later tickets stay owed.
 * `null` when the row is no longer owned by this claim (maintenance released it).
 */
export async function ackPageSearchWork(crowi: Crowi, claim: ClaimedPageSearchWork): Promise<AckedPageSearchWork | null> {
  return guarded(MODULE, async () => {
    const row = await compilePageSearchWork(crowi).collection.findOneAndUpdate(
      { pageId: claim.pageId, ownerToken: claim.token, ownerTicket: claim.ticket },
      [{ $set: { completed: { $max: ['$completed', claim.ticket] }, ownerToken: null, ownerTicket: null, blockedCode: null, updatedAt: '$$NOW' } }],
      { returnDocument: 'after' },
    );
    if (!row) return null;
    const { requested, completed } = toRow(row as Record<string, unknown>);
    return Object.freeze({ requested, completed });
  });
}

/** Release the row without completing anything: the write never reached the driver. */
export async function releasePageSearchWork(crowi: Crowi, claim: ClaimedPageSearchWork): Promise<void> {
  await guarded(MODULE, async () => {
    await compilePageSearchWork(crowi).collection.updateOne(
      { pageId: claim.pageId, ownerToken: claim.token },
      { $set: { ownerToken: null, ownerTicket: null, updatedAt: new Date() } },
    );
  });
}

/** Keep the row owned and record why: a driver write whose outcome cannot be ruled out. Only maintenance releases it. */
export async function blockPageSearchWork(crowi: Crowi, claim: ClaimedPageSearchWork, code: string): Promise<void> {
  await guarded(MODULE, async () => {
    await compilePageSearchWork(crowi).collection.updateOne(
      { pageId: claim.pageId, ownerToken: claim.token },
      { $set: { blockedCode: code, updatedAt: new Date() } },
    );
  });
}

/**
 * The maintenance release of a held row: only for the exact owner token the operator inspected, completing exactly
 * the ticket that owner captured, after a fresh sync of the Page succeeded during the stop.
 */
export async function resolveHeldPageSearchWork(crowi: Crowi, input: { pageId: Types.ObjectId; token: string; ticket: number }): Promise<boolean> {
  return (await ackPageSearchWork(crowi, { pageId: input.pageId, token: input.token, ticket: input.ticket })) !== null;
}

/** Rows a worker could pick up now (owed and unowned), in `_id` order. */
export async function listOwedPageSearchWork(crowi: Crowi, input: { after: Types.ObjectId | null; limit: number }): Promise<readonly PageSearchWorkRow[]> {
  return guarded(MODULE, async () => {
    const filter: Record<string, unknown> = { ownerToken: null, $expr: { $gt: ['$requested', '$completed'] } };
    if (input.after) filter._id = { $gt: input.after };
    const rows = await compilePageSearchWork(crowi)
      .collection.find(filter, { sort: { _id: 1 }, limit: input.limit, readPreference: 'primary' })
      .toArray();
    return Object.freeze(rows.map((row) => toRow(row as Record<string, unknown>)));
  });
}

/**
 * When an owner that recorded nothing is worth showing to an operator. It is not proof that its worker is gone, which
 * only a maintenance stop gives.
 */
const OWNER_SHOWN_AFTER_MS = 5 * 60_000;

/**
 * Held rows, in `_id` order: an owner that recorded a blocked driver write, or one that has recorded nothing for long. `everyOwner` is for a maintenance stop, where no worker is alive and every owner is one or the other.
 */
export async function listHeldPageSearchWork(
  crowi: Crowi,
  input: { after: Types.ObjectId | null; limit: number; everyOwner?: boolean },
): Promise<readonly PageSearchWorkRow[]> {
  return guarded(MODULE, async () => {
    const filter: Record<string, unknown> = { ownerToken: { $type: 'string' } };
    // A row owned before `ownedAt` existed compares as older than any date.
    if (!input.everyOwner)
      filter.$or = [{ blockedCode: { $type: 'string' } }, { $expr: { $lt: ['$ownedAt', { $subtract: ['$$NOW', OWNER_SHOWN_AFTER_MS] }] } }];
    if (input.after) filter._id = { $gt: input.after };
    const rows = await compilePageSearchWork(crowi)
      .collection.find(filter, { sort: { _id: 1 }, limit: input.limit, readPreference: 'primary' })
      .toArray();
    return Object.freeze(rows.map((row) => toRow(row as Record<string, unknown>)));
  });
}
