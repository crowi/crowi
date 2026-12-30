import { randomBytes } from 'node:crypto';
import type { Model, Types } from 'mongoose';
import { model, Schema } from 'mongoose';
import type Crowi from 'src/crowi';
import { type AuthorizationReadBudget, ensureCollectionAndIndexes, guarded, readBudgetMaxTimeMs } from './authorization-model-support';

const MODULE = 'page-link-share';

const SHARE_PAGE_LIMIT = 512;

interface ShareFields {
  pageId: Types.ObjectId;
  nonce: string;
  createdAt: Date;
  createdBy: Types.ObjectId;
}

// The row holds no key: the access key is derived from the nonce and the server's signing secret,
// so reading the database alone cannot produce a share URL.
const shareSchema = new Schema<ShareFields>(
  {
    pageId: { type: Schema.Types.ObjectId, required: true },
    nonce: { type: String, required: true },
    createdAt: { type: Date, required: true },
    createdBy: { type: Schema.Types.ObjectId, required: true },
  },
  { autoIndex: false, autoCreate: false },
);
shareSchema.index({ pageId: 1 }, { unique: true });

let compiled: Model<ShareFields> | undefined;

function compilePageLinkShare(_crowi: Crowi) {
  compiled ??= model('PageLinkShare', shareSchema) as unknown as Model<ShareFields>;
  return compiled;
}

export async function ensurePageLinkShareIndexes(crowi: Crowi): Promise<void> {
  await ensureCollectionAndIndexes(MODULE, compilePageLinkShare(crowi), [{ key: { pageId: 1 }, unique: true }]);
}

const newNonce = (): string => randomBytes(16).toString('hex');

/** The share record of one Page, from the primary, or `null`. */
export async function readPageLinkShare(crowi: Crowi, pageId: Types.ObjectId): Promise<Readonly<{ nonce: string }> | null> {
  return guarded(MODULE, async () => {
    const row = await compilePageLinkShare(crowi).findOne({ pageId }).read('primary').lean<ShareFields | null>().exec();
    return row ? Object.freeze({ nonce: row.nonce }) : null;
  });
}

/** The Page's share record, created when it has none. Concurrent calls converge on one row through the unique index. */
export async function ensurePageLinkShare(crowi: Crowi, input: { pageId: Types.ObjectId; actorId: Types.ObjectId }): Promise<Readonly<{ nonce: string }>> {
  return guarded(MODULE, async () => {
    const Share = compilePageLinkShare(crowi);
    const upsert = () =>
      Share.collection.findOneAndUpdate(
        { pageId: input.pageId },
        { $setOnInsert: { pageId: input.pageId, nonce: newNonce(), createdAt: new Date(), createdBy: input.actorId } },
        { upsert: true, returnDocument: 'after', readPreference: 'primary' },
      );
    let row: unknown;
    try {
      row = await upsert();
    } catch (err) {
      // Two upserts of one new Page can both try to insert; the loser reads the winner's row.
      if ((err as { code?: number }).code !== 11000) throw err;
      row = await upsert();
    }
    return Object.freeze({ nonce: (row as ShareFields).nonce });
  });
}

/** Replace the Page's nonce, so every key issued before stops matching. */
export async function rotatePageLinkShare(crowi: Crowi, input: { pageId: Types.ObjectId; actorId: Types.ObjectId }): Promise<Readonly<{ nonce: string }>> {
  return guarded(MODULE, async () => {
    const nonce = newNonce();
    await compilePageLinkShare(crowi).collection.updateOne(
      { pageId: input.pageId },
      { $set: { nonce, createdAt: new Date(), createdBy: input.actorId } },
      { upsert: true },
    );
    return Object.freeze({ nonce });
  });
}

/** Whether any of the Pages has a share record, from the primary, bounded by `budget`. */
export async function capturePageLinkSharePresence(
  crowi: Crowi,
  input: { pageIds: readonly Types.ObjectId[]; budget: AuthorizationReadBudget },
): Promise<boolean> {
  if (input.pageIds.length === 0) return false;
  const maxTimeMS = readBudgetMaxTimeMs(input.budget);
  return guarded(
    MODULE,
    async () => {
      const rows = await compilePageLinkShare(crowi)
        .collection.find({ pageId: { $in: [...input.pageIds] } }, { projection: { _id: 1 }, limit: 1, maxTimeMS, readPreference: 'primary' })
        .toArray();
      return rows.length > 0;
    },
    input.budget,
  );
}

/** Idempotent: a Page without a record is left as it is. */
export async function deletePageLinkShare(crowi: Crowi, pageId: Types.ObjectId): Promise<void> {
  await guarded(MODULE, () => compilePageLinkShare(crowi).collection.deleteOne({ pageId }));
}

/** {@link deletePageLinkShare} for many Pages in one delete. */
export async function deletePageLinkShares(crowi: Crowi, pageIds: readonly Types.ObjectId[]): Promise<void> {
  if (pageIds.length === 0) return;
  await guarded(MODULE, () => compilePageLinkShare(crowi).collection.deleteMany({ pageId: { $in: [...pageIds] } }));
}

/** The Pages that have a share record, `pageId`-ascending from the primary with an exclusive cursor. */
export async function listPageLinkSharePageIds(
  crowi: Crowi,
  input: { after?: Types.ObjectId | null } = {},
): Promise<Readonly<{ items: readonly Types.ObjectId[]; next: Types.ObjectId | null }>> {
  return guarded(MODULE, async () => {
    const rows = await compilePageLinkShare(crowi)
      .find(input.after ? { pageId: { $gt: input.after } } : {})
      .select('pageId')
      .sort({ pageId: 1 })
      .limit(SHARE_PAGE_LIMIT + 1)
      .read('primary')
      .lean<{ pageId: Types.ObjectId }[]>()
      .exec();
    const items = rows.slice(0, SHARE_PAGE_LIMIT).map((row) => row.pageId);
    return Object.freeze({ items: Object.freeze(items), next: rows.length > SHARE_PAGE_LIMIT ? items[items.length - 1] : null });
  });
}
