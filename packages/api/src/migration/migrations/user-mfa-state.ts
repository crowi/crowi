import { defineMigration, type MigrationStage } from '../types';

/**
 * Gives users that predate two-factor authentication an explicit 0 in the two
 * new counters. 0 and not 1: readers treat a missing value as 0, and activation
 * links already issued carry 0.
 */
const FIELDS = ['mfaFenceVersion', 'activationGeneration'] as const;

const notNumber = (field: (typeof FIELDS)[number]) => ({ [field]: { $not: { $type: 'number' as const } } });

const stages: MigrationStage[] = FIELDS.map((field) => {
  const name = `stamp-${field}`;
  return {
    name,
    fn: async (ctx) => {
      if (ctx.dryRun) return { name, transformed: 0 };
      const result = await ctx.db.collection('users').updateMany(notNumber(field), { $set: { [field]: 0 } });
      if (result.modifiedCount > 0) {
        ctx.logger.info(`user-mfa-state: set ${field} on ${result.modifiedCount} user(s)`);
      }
      return { name, transformed: result.modifiedCount };
    },
  };
});

export const userMfaState = defineMigration({
  id: 'user-mfa-state',
  fromVersion: '2.4',
  toVersion: '2.4',
  layer: 'boot',
  description: 'Set the two-factor fence and activation counters on users that predate them',

  isPending: async (ctx) => {
    const row = await ctx.db.collection('users').findOne({ $or: FIELDS.map(notNumber) }, { projection: { _id: 1 }, readPreference: 'primary' });
    return row !== null;
  },

  stages,
});
