import type { Document, Model, Types } from 'mongoose';
import { model, Schema } from 'mongoose';
import type Crowi from 'src/crowi';
import { ensureCollectionAndIndexes, guarded, resolveLimit } from './authorization-model-support';

const MODULE = 'role-external-key';

const EXTERNAL_KEY_PAGE_LIMIT = 100;
const EXTERNAL_KEY_PAGE_MAX = 200;

/**
 * `(provider, externalId) → roleId`: the stable external identity of a Role, independent of its display
 * name, so a rename never breaks a mapping to an outside identity provider's group. Unlike the eight
 * authority models this one confers no access, so it is an ordinary registered model. A row is the
 * current mapping and nothing more: who wrote it, and whether a given administrative write took effect,
 * is recorded by the private pair owner in `role-external-key-write-state.ts`.
 */
export interface RoleExternalKeyDocument extends Document {
  _id: Types.ObjectId;
  provider: string;
  externalId: string;
  roleId: Types.ObjectId;
  createdAt: Date;
}

// biome-ignore lint/suspicious/noEmptyInterface: no statics — the mapping is written by the admin routes.
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface RoleExternalKeyModel extends Model<RoleExternalKeyDocument> {}

const roleExternalKeySchema = new Schema<RoleExternalKeyDocument, RoleExternalKeyModel>(
  {
    provider: { type: String, required: true },
    externalId: { type: String, required: true },
    roleId: { type: Schema.Types.ObjectId, required: true },
    createdAt: { type: Date, default: Date.now },
  },
  { autoIndex: false, autoCreate: false },
);
roleExternalKeySchema.index({ provider: 1, externalId: 1 }, { unique: true });
roleExternalKeySchema.index({ roleId: 1 });
roleExternalKeySchema.index({ roleId: 1, _id: 1 });

export const RoleExternalKey = (_crowi: Crowi) => model<RoleExternalKeyDocument, RoleExternalKeyModel>('RoleExternalKey', roleExternalKeySchema);

export async function ensureRoleExternalKeyIndexes(crowi: Crowi): Promise<void> {
  await ensureCollectionAndIndexes(MODULE, crowi.model('RoleExternalKey'), [
    { key: { provider: 1, externalId: 1 }, unique: true },
    { key: { roleId: 1 } },
    { key: { roleId: 1, _id: 1 } },
  ]);
}

/** One current mapping as the admin reads hand it out: plain, frozen, no operation evidence. */
export type RoleExternalKeyEntry = Readonly<{
  id: Types.ObjectId;
  provider: string;
  externalId: string;
  roleId: Types.ObjectId;
  createdAt: Date;
}>;

interface RoleExternalKeyRow {
  _id: Types.ObjectId;
  provider: string;
  externalId: string;
  roleId: Types.ObjectId;
  createdAt?: Date;
}

const toEntry = (row: RoleExternalKeyRow): RoleExternalKeyEntry =>
  Object.freeze({ id: row._id, provider: row.provider, externalId: row.externalId, roleId: row.roleId, createdAt: row.createdAt ?? new Date(0) });

/** The mappings that point at `roleId`, from the primary in `_id` order with an exclusive cursor. Any Role status. */
export async function readRoleExternalKeys(
  crowi: Crowi,
  input: { roleId: Types.ObjectId; after?: Types.ObjectId; limit?: number },
): Promise<{ items: readonly RoleExternalKeyEntry[]; next: Types.ObjectId | null }> {
  const limit = resolveLimit(MODULE, input.limit, { fallback: EXTERNAL_KEY_PAGE_LIMIT, max: EXTERNAL_KEY_PAGE_MAX });
  return guarded(MODULE, async () => {
    const filter: Record<string, unknown> = { roleId: input.roleId };
    if (input.after) filter._id = { $gt: input.after };
    const rows = await crowi
      .model('RoleExternalKey')
      .find(filter)
      .sort({ _id: 1 })
      .limit(limit + 1)
      .read('primary')
      .lean<RoleExternalKeyRow[]>()
      .exec();
    const page = rows.slice(0, limit);
    const next = rows.length > limit ? page[page.length - 1]._id : null;
    return Object.freeze({ items: Object.freeze(page.map(toEntry)), next });
  });
}

/** The Role a pair maps to right now, whichever Role that is and whatever its status; `null` when unmapped. */
export async function findRoleExternalKey(crowi: Crowi, pair: { provider: string; externalId: string }): Promise<RoleExternalKeyEntry | null> {
  return guarded(MODULE, async () => {
    const row = await crowi
      .model('RoleExternalKey')
      .findOne({ provider: pair.provider, externalId: pair.externalId })
      .read('primary')
      .lean<RoleExternalKeyRow | null>()
      .exec();
    return row ? toEntry(row) : null;
  });
}

/** Remove every mapping of a deactivated Role. Idempotent: a resumed delete finds nothing left to remove. */
export async function cleanupRoleExternalKeys(crowi: Crowi, roleId: Types.ObjectId): Promise<{ removed: number }> {
  return guarded(MODULE, async () => {
    const result = await crowi.model('RoleExternalKey').deleteMany({ roleId });
    return { removed: result.deletedCount ?? 0 };
  });
}
