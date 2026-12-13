import type { MigrationApplicationModel } from 'src/models/migration-application';
import { crowi } from 'src/test/setup';

import { allMigrations } from './index';
import { MigrationRunner } from '../runner';
import { activityUniqueIndexRekey } from './activity-unique-index-rekey';

const MigrationApplication = () => crowi.model('MigrationApplication') as MigrationApplicationModel;

describe('migration/activity-unique-index-rekey', () => {
  const ID = 'activity-unique-index-rekey';
  const LEGACY_KEY = { user: 1, target: 1, action: 1, createdAt: 1 } as const;

  const activities = () => crowi.model('Activity').collection;
  const indexNames = async () => (await activities().indexes()).map((index) => index.name);
  const records = () => MigrationApplication().countDocuments({ migrationId: ID });

  beforeAll(async () => {
    // Let autoIndex finish first, so it cannot recreate a collection a test dropped.
    await crowi.model('Activity').init();
  });

  beforeEach(async () => {
    await MigrationApplication().deleteMany({ migrationId: ID });
    await activities().createIndex({ target: 1, action: 1 });
    await activities().createIndex(LEGACY_KEY, { unique: true });
  });

  it('is registered as a boot migration', () => {
    expect(allMigrations).toContain(activityUniqueIndexRekey);
    expect(activityUniqueIndexRekey.layer).toBe('boot');
  });

  it('drops the legacy unique index, keeps the others and records the application', async () => {
    const outcome = await new MigrationRunner(crowi).apply(activityUniqueIndexRekey);

    expect(outcome.result).toBe('applied');
    expect(outcome.stats['drop-legacy-unique-index']).toEqual({ transformed: 1 });
    expect(await indexNames()).not.toContain('user_1_target_1_action_1_createdAt_1');
    expect(await indexNames()).toEqual(expect.arrayContaining(['target_1_action_1', 'user_1']));
    expect(await records()).toBe(1);
  });

  it('does nothing on a second run', async () => {
    const runner = new MigrationRunner(crowi);
    await runner.apply(activityUniqueIndexRekey);

    expect(await runner.isPending(activityUniqueIndexRekey)).toBe(false);
    const outcome = await runner.apply(activityUniqueIndexRekey);
    expect(outcome.stats).toEqual({});
    expect(await records()).toBe(1);
  });

  it('dry-run keeps the index and records nothing', async () => {
    await new MigrationRunner(crowi, { dryRun: true }).apply(activityUniqueIndexRekey);

    expect(await indexNames()).toContain('user_1_target_1_action_1_createdAt_1');
    expect(await records()).toBe(0);
  });

  it('succeeds when another replica drops the index first, and fails on any other drop error', async () => {
    const stageWith = (code: number) => {
      const db = {
        collection: () => ({
          indexes: () => activities().indexes(),
          dropIndex: () => Promise.reject(Object.assign(new Error('injected'), { code })),
        }),
      };
      return activityUniqueIndexRekey.stages[0].fn({ db, dryRun: false } as never);
    };

    // IndexNotFound is injected: newer servers no longer raise it for a repeated drop.
    await expect(stageWith(27)).resolves.toMatchObject({ transformed: 0 });
    await expect(stageWith(13)).rejects.toThrow('injected');
  });

  it('is not pending without an activities collection', async () => {
    await activities().drop();

    expect(await new MigrationRunner(crowi).isPending(activityUniqueIndexRekey)).toBe(false);
  });
});
