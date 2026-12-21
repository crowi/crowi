import type { Document, Model, Types } from 'mongoose';
import { model, Schema } from 'mongoose';
import type Crowi from 'src/crowi';
import { AuthorizationModelValidationError, ensureCollectionAndIndexes, guarded, resolveLimit } from './authorization-model-support';

const MODULE = 'role-external-key';

const EXTERNAL_KEY_PAGE_LIMIT = 100;
const EXTERNAL_KEY_PAGE_MAX = 200;
const PROVIDER_MAPPING_BATCH = 500;
const PROVIDER_MAPPING_MAX = 5000;
const ROLE_ID_CHUNK = 256;

export const EXTERNAL_KEY_LABEL_MAX = 64;

/**
 * `(provider, externalId) → roleId`: the stable external identity of a Role, independent of its display
 * name, so a rename never breaks a mapping to an outside identity provider's group. The rows of a
 * role-syncing provider decide who owns a Role and who is a member of it, so plugins are never handed
 * this model; core still reads it as an ordinary registered model. A row is the current mapping and
 * nothing more: who wrote it, and whether a given administrative write took effect, is recorded by the
 * private pair owner in `role-external-key-write-state.ts`.
 */
export interface RoleExternalKeyDocument extends Document {
  _id: Types.ObjectId;
  provider: string;
  externalId: string;
  roleId: Types.ObjectId;
  /** Display only; nothing matches on it. */
  label?: string;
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
    label: { type: String, maxlength: EXTERNAL_KEY_LABEL_MAX },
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
  label: string | null;
  createdAt: Date;
}>;

interface RoleExternalKeyRow {
  _id: Types.ObjectId;
  provider: string;
  externalId: string;
  roleId: Types.ObjectId;
  label?: string | null;
  createdAt?: Date;
}

const toEntry = (row: RoleExternalKeyRow): RoleExternalKeyEntry =>
  Object.freeze({
    id: row._id,
    provider: row.provider,
    externalId: row.externalId,
    roleId: row.roleId,
    label: row.label ?? null,
    createdAt: row.createdAt ?? new Date(0),
  });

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

/**
 * Every mapping of one provider, from the primary in `externalId` order. It throws rather than return part
 * of them: a short list would read as Roles that are no longer mapped.
 */
export async function readProviderMappings(
  crowi: Crowi,
  provider: string,
): Promise<readonly { roleId: Types.ObjectId; externalId: string; label: string | null }[]> {
  return guarded(MODULE, async () => {
    const mappings: { roleId: Types.ObjectId; externalId: string; label: string | null }[] = [];
    let after: string | null = null;
    for (;;) {
      const rows: RoleExternalKeyRow[] = await crowi
        .model('RoleExternalKey')
        .find(after === null ? { provider } : { provider, externalId: { $gt: after } })
        .sort({ externalId: 1 })
        .limit(PROVIDER_MAPPING_BATCH)
        .read('primary')
        .lean<RoleExternalKeyRow[]>()
        .exec();
      mappings.push(...rows.map(({ roleId, externalId, label }) => ({ roleId, externalId, label: label ?? null })));
      if (mappings.length > PROVIDER_MAPPING_MAX) throw new AuthorizationModelValidationError(MODULE, 'too many mappings for one provider');
      if (rows.length < PROVIDER_MAPPING_BATCH) return mappings;
      after = rows[rows.length - 1].externalId;
    }
  });
}

/** The providers that have a mapping to each of `roleIds`, from the primary, keyed by Role id hex. A Role without one has no entry. */
export async function readRoleMappingProviders(crowi: Crowi, roleIds: readonly Types.ObjectId[]): Promise<Map<string, ReadonlySet<string>>> {
  return guarded(MODULE, async () => {
    const providers = new Map<string, Set<string>>();
    for (let i = 0; i < roleIds.length; i += ROLE_ID_CHUNK) {
      const groups = await crowi
        .model('RoleExternalKey')
        .aggregate<{ _id: { roleId: Types.ObjectId; provider: string } }>([
          { $match: { roleId: { $in: roleIds.slice(i, i + ROLE_ID_CHUNK) } } },
          { $group: { _id: { roleId: '$roleId', provider: '$provider' } } },
        ])
        .read('primary')
        .exec();
      for (const { _id } of groups) {
        const key = _id.roleId.toHexString();
        const set = providers.get(key) ?? new Set<string>();
        providers.set(key, set.add(_id.provider));
      }
    }
    return providers;
  });
}

/** Remove every mapping of a deactivated Role. Idempotent: a resumed delete finds nothing left to remove. */
export async function cleanupRoleExternalKeys(crowi: Crowi, roleId: Types.ObjectId): Promise<{ removed: number }> {
  return guarded(MODULE, async () => {
    const result = await crowi.model('RoleExternalKey').deleteMany({ roleId });
    return { removed: result.deletedCount ?? 0 };
  });
}
