import { defineMigration, type MigrationStage } from '../types';

/**
 * Stamps API credential version 1 on the users and credential rows that
 * predate the field, so an upgrade signs nobody out. Device codes carry a
 * version only once approved (the user is unknown before that), so pending
 * and denied rows are never counted.
 */
const MISSING = { apiCredentialVersion: { $exists: false } };

const TARGETS = [
  { collection: 'users', filter: MISSING },
  { collection: 'personalaccesstokens', filter: MISSING },
  { collection: 'oauthrefreshtokens', filter: MISSING },
  { collection: 'oauthauthorizationcodes', filter: MISSING },
  { collection: 'oauthdevicecodes', filter: { status: 'approved', ...MISSING } },
] as const;

// A `for...of` over the literal table: the write registry's source scan can only resolve collection names that way.
const stages: MigrationStage[] = [];
for (const { collection, filter } of TARGETS) {
  const name = `stamp-${collection}`;
  stages.push({
    name,
    fn: async (ctx) => {
      if (ctx.dryRun) return { name, transformed: 0 };
      const result = await ctx.db.collection(collection).updateMany(filter, { $set: { apiCredentialVersion: 1 } });
      if (result.modifiedCount > 0) {
        ctx.logger.info(`api-credential-version: stamped ${result.modifiedCount} row(s) in ${collection}`);
      }
      return { name, transformed: result.modifiedCount };
    },
  });
}

export const apiCredentialVersion = defineMigration({
  id: 'api-credential-version',
  fromVersion: '2.4',
  toVersion: '2.4',
  layer: 'preflight',
  severity: 'blocking',
  description: 'Set the API credential version on users, access tokens and OAuth grants that predate it (nobody is signed out)',

  // Unindexed existence probes: the collections are bounded by users and their tokens, which stays small.
  isPending: async (ctx) => {
    for (const { collection, filter } of TARGETS) {
      const row = await ctx.db.collection(collection).findOne(filter, { projection: { _id: 1 }, readPreference: 'primary' });
      if (row) return true;
    }
    return false;
  },

  detect: async (ctx) => {
    const counts: Record<string, number> = {};
    for (const { collection, filter } of TARGETS) {
      counts[collection] = await ctx.db.collection(collection).countDocuments(filter);
    }
    const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
    return { summary: `${total} row(s) without an API credential version`, counts };
  },

  stages,
});
