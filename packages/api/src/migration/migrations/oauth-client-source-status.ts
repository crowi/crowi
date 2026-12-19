import { defineMigration } from '../types';

/**
 * OAuth client rows now carry `source` and `status`. Every row without a
 * `source` was written by the boot seed (nothing else created clients), so it
 * is a first-party client in use. The resolver treats a row without them as
 * unknown, so the backfill has to run before such a client can be used again.
 */
const WITHOUT_SOURCE = { source: { $exists: false } };

export const oauthClientSourceStatus = defineMigration({
  id: 'oauth-client-source-status',
  fromVersion: '2.1',
  toVersion: '2.1',
  layer: 'boot',
  description: 'Mark existing OAuth clients as seeded and active',

  isPending: async (ctx) => {
    const legacy = await ctx.crowi.model('OAuthClient').findOne(WITHOUT_SOURCE).select('_id').lean().exec();
    return legacy != null;
  },

  detect: async (ctx) => {
    const remaining = await ctx.crowi.model('OAuthClient').countDocuments(WITHOUT_SOURCE).exec();
    return {
      summary: `${remaining} OAuth client row(s) without source`,
      counts: { remaining },
    };
  },

  stages: [
    {
      name: 'backfill-oauth-client-source-status',
      fn: async (ctx) => {
        if (ctx.dryRun) {
          return { name: 'backfill-oauth-client-source-status', transformed: 0 };
        }
        const result = await ctx.crowi.model('OAuthClient').updateMany(WITHOUT_SOURCE, { $set: { source: 'seeded', status: 'active' } });
        const modified = (result as { modifiedCount?: number }).modifiedCount ?? 0;
        if (modified > 0) {
          ctx.logger.info(`oauth-client-source-status: marked ${modified} OAuth client row(s) as seeded and active`);
        }
        return { name: 'backfill-oauth-client-source-status', transformed: modified };
      },
    },
  ],
});
