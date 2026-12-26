import type Crowi from 'src/crowi';
import { type Document, type Model, Schema, type Types, type mongo, model } from 'mongoose';
import type { RenderResult } from '@crowi/plugin-api';
import { RETENTION_AFTER_EXPIRY_SEC } from 'src/renderer/cache/retention';

const COLLECTION_NAME = 'pluginrendercaches';
const TTL_INDEX_NAME = 'pluginRenderCache_ttl';

/**
 * Persisted entry in the renderer plugin cache. One document per
 * `(pluginName, pluginCacheVersion, pageId, embedKey)` 4-tuple.
 *
 * Indexes (Phase 4 RFC §"MongoDB collection schema"):
 *   1. compound unique on the 4-tuple — the read/write key. Also
 *      covers `invalidatePage(pageId)` via its `pageId` prefix.
 *   2. TTL on `expiresAt` — MongoDB removes a row
 *      `RETENTION_AFTER_EXPIRY_SEC` after it expired. Until then the SWR
 *      wrapper can still use it, so we do not pre-filter
 *      `expiresAt < now` on read.
 *   3. `pluginName` — supports `invalidatePlugin(name)`.
 *
 * `result` stores the plugin's full `RenderResult` so a read can
 * surface the same error placeholder + assets the original render
 * produced. `html` is duplicated for log/admin clarity (also in
 * `result.html`); `htmlBytes` is denormalised so the per-page quota
 * aggregate doesn't have to `$strLenBytes` over every cached HTML
 * string on every write. `lastGoodFetchedAt` backs the stale-if-error
 * policy (`packages/api/src/renderer/cache/index.ts`) — optional and
 * unset on rows written before that policy existed (no migration).
 */
export interface PluginRenderCacheDocument extends Document {
  _id: Types.ObjectId;
  pluginName: string;
  pluginCacheVersion: number;
  pageId: Types.ObjectId;
  embedKey: string;
  html: string;
  htmlBytes: number;
  fetchedAt: Date;
  expiresAt: Date;
  result: RenderResult;
  lastGoodFetchedAt?: Date;
  /**
   * RFC-0023 (design doc §11) — JSON byte length of `result.structured`
   * (0 when absent), denormalised for the per-page structured-budget
   * aggregate (mirrors `htmlBytes`). Pre-existing rows read as 0 via
   * the schema default — full backward compatibility, no migration.
   */
  structuredBytes: number;
}

export interface PluginRenderCacheModel extends Model<PluginRenderCacheDocument> {
  /** Plugin scope identifier for log messages / admin UI surfacing. */
  readonly modelName: 'PluginRenderCache';
}

/**
 * Brings the TTL index an earlier version created to the current retention. Mongoose cannot: creating an index that
 * exists with another `expireAfterSeconds` is an options conflict, and the old one would keep deleting rows. `collMod`
 * changes it in place, so there is no moment without a TTL index, rows already stored follow the new retention, and
 * replicas doing it at the same time all set the same value.
 *
 * @returns whether the index was changed
 */
export async function ensureRenderCacheRetention(db: mongo.Db): Promise<boolean> {
  const [exists] = await db.listCollections({ name: COLLECTION_NAME }, { nameOnly: true }).toArray();
  if (!exists) return false;
  const ttl = (await db.collection(COLLECTION_NAME).indexes()).find((index) => index.name === TTL_INDEX_NAME);
  if (!ttl || ttl.expireAfterSeconds === RETENTION_AFTER_EXPIRY_SEC) return false;
  await db.command({ collMod: COLLECTION_NAME, index: { name: TTL_INDEX_NAME, expireAfterSeconds: RETENTION_AFTER_EXPIRY_SEC } });
  return true;
}

export default (_crowi: Crowi) => {
  const PluginRenderCacheSchema = new Schema<PluginRenderCacheDocument, PluginRenderCacheModel>(
    {
      pluginName: { type: String, required: true },
      pluginCacheVersion: { type: Number, required: true },
      pageId: { type: Schema.Types.ObjectId, required: true, ref: 'Page' },
      embedKey: { type: String, required: true },
      html: { type: String, required: true, default: '' },
      // Denormalised byte length so the per-page quota aggregate avoids
      // `$strLenBytes` (which forces the whole html into the working
      // set) on every write.
      htmlBytes: { type: Number, required: true, default: 0 },
      fetchedAt: { type: Date, required: true, default: () => new Date() },
      expiresAt: { type: Date, required: true },
      // `RenderResult` is stored as a free-form sub-doc — Mongoose's
      // `Schema.Types.Mixed` lets us round-trip the plugin's exact
      // shape (html / assets / ttlSec / error).
      result: { type: Schema.Types.Mixed, required: true },
      // Optional — see `PluginRenderCacheDocument.lastGoodFetchedAt`.
      lastGoodFetchedAt: { type: Date, required: false },
      // RFC-0023 — see `PluginRenderCacheDocument.structuredBytes`.
      structuredBytes: { type: Number, required: true, default: 0 },
    },
    {
      // No `createdAt` / `updatedAt` — `fetchedAt` already captures
      // the only timestamp we care about and `expiresAt` is the TTL
      // anchor. Skipping timestamps trims ~20 bytes per doc.
      timestamps: false,
    },
  );

  // (1) Compound unique on the read/write key.
  PluginRenderCacheSchema.index({ pageId: 1, pluginName: 1, embedKey: 1, pluginCacheVersion: 1 }, { unique: true, name: 'pluginRenderCache_key' });

  // (2) TTL — see `retention.ts`. Changing the number needs nothing else: `ensureRenderCacheRetention` brings an
  // existing index to it at boot.
  PluginRenderCacheSchema.index({ expiresAt: 1 }, { expireAfterSeconds: RETENTION_AFTER_EXPIRY_SEC, name: TTL_INDEX_NAME });

  // (3) Plugin-scope invalidation lookup.
  PluginRenderCacheSchema.index({ pluginName: 1 }, { name: 'pluginRenderCache_pluginName' });

  // `invalidatePage(pageId)` is covered by index (1)'s `pageId` prefix
  // — no separate `{ pageId: 1 }` index is needed and the redundant
  // index would only widen write amplification on this hot collection.

  return model<PluginRenderCacheDocument, PluginRenderCacheModel>('PluginRenderCache', PluginRenderCacheSchema, COLLECTION_NAME);
};
