import { isDeepStrictEqual } from 'node:util';
import { mongoErrorCode } from 'src/models/authorization-model-support';

import { defineMigration, type MigrationDb } from '../types';

/**
 * RFC-0008 — `activity-unique-index-rekey` (boot layer).
 *
 * The unique index on `activities` over `{ user, target, action, createdAt }`
 * does not deduplicate anything (`createdAt` differs for repeats), but it
 * rejects two legitimate rows created in the same millisecond, which loses
 * mention notifications. autoIndex never drops an index that left the
 * schema, so this migration removes it from existing datasets.
 *
 * It only drops an index nobody depends on, so it never gates boot.
 */

const COLLECTION = 'activities';

/** Key order is part of an index's identity, so it is compared as entries. */
const LEGACY_KEY_ENTRIES = Object.entries({ user: 1, target: 1, action: 1, createdAt: 1 });

const NAMESPACE_NOT_FOUND = 26;
const INDEX_NOT_FOUND = 27;

/** The name of the legacy unique index, or null when it (or the whole collection) is absent. */
async function findLegacyIndexName(db: MigrationDb): Promise<string | null> {
  try {
    const indexes = await db.collection(COLLECTION).indexes();
    const legacy = indexes.find((index) => index.unique === true && isDeepStrictEqual(Object.entries(index.key), LEGACY_KEY_ENTRIES));
    return legacy?.name ?? null;
  } catch (err) {
    if (mongoErrorCode(err) === NAMESPACE_NOT_FOUND) return null;
    throw err;
  }
}

export const activityUniqueIndexRekey = defineMigration({
  id: 'activity-unique-index-rekey',
  fromVersion: '2.0',
  toVersion: '2.0',
  layer: 'boot',
  description: 'Drop the unique index on activities that rejects same-millisecond rows',

  isPending: async (ctx) => (await findLegacyIndexName(ctx.db)) !== null,

  detect: async (ctx) => {
    const name = await findLegacyIndexName(ctx.db);
    return {
      summary: name === null ? `no legacy unique index on ${COLLECTION}` : `legacy unique index ${name} on ${COLLECTION}`,
    };
  },

  stages: [
    {
      name: 'drop-legacy-unique-index',
      fn: async (ctx) => {
        const stage = 'drop-legacy-unique-index';
        const name = ctx.dryRun ? null : await findLegacyIndexName(ctx.db);
        if (name === null) {
          return { name: stage, transformed: 0 };
        }
        try {
          await ctx.db.collection(COLLECTION).dropIndex(name);
        } catch (err) {
          // Another replica dropped it between the lookup and here.
          if (mongoErrorCode(err) === INDEX_NOT_FOUND) return { name: stage, transformed: 0 };
          throw err;
        }
        ctx.logger.info(`activity-unique-index-rekey: dropped index ${name} on ${COLLECTION}`);
        return { name: stage, transformed: 1 };
      },
    },
  ],
});
