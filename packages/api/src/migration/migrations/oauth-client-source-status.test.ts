import type { MigrationApplicationModel } from 'src/models/migration-application';
import { crowi } from 'src/test/setup';

import { MigrationRegistry } from '../registry';
import { runBootMigrations } from '../run-boot-migrations';
import { MigrationRunner } from '../runner';
import { allMigrations } from './index';
import { oauthClientSourceStatus } from './oauth-client-source-status';
import { oauthTokenFamilyId } from './oauth-token-family-id';
import { pageLikerSeenUsersToRelations } from './page-liker-seenusers-to-relations';

const ID = 'oauth-client-source-status';

describe('migration/oauth-client-source-status', () => {
  const Client = () => crowi.model('OAuthClient');
  const MigrationApplication = () => crowi.model('MigrationApplication') as MigrationApplicationModel;
  const insert = (clientId: string, extra: Record<string, unknown> = {}) => Client().collection.insertOne({ clientId, name: clientId, ...extra });
  const stored = (clientId: string) => Client().collection.findOne({ clientId });

  const cleanup = async () => {
    await Client().deleteMany({});
    await MigrationApplication().deleteMany({ migrationId: ID });
  };
  beforeEach(cleanup);
  afterAll(cleanup);

  it('backfills seeded rows once and leaves other rows alone', async () => {
    await insert('crowi-cli');
    await insert('crowi-ios');
    await insert('https://chatgpt.com/client.json', { source: 'cimd', status: 'revoked' });

    const runner = new MigrationRunner(crowi);
    expect(await runner.isPending(oauthClientSourceStatus)).toBe(true);
    expect((await oauthClientSourceStatus.detect?.({ crowi } as never))?.counts).toEqual({ remaining: 2 });
    await new MigrationRunner(crowi, { dryRun: true }).apply(oauthClientSourceStatus);
    expect((await stored('crowi-cli'))?.source).toBeUndefined();

    expect((await runner.apply(oauthClientSourceStatus)).result).toBe('applied');
    for (const clientId of ['crowi-cli', 'crowi-ios']) {
      expect(await stored(clientId)).toMatchObject({ source: 'seeded', status: 'active' });
    }
    expect(await stored('https://chatgpt.com/client.json')).toMatchObject({ source: 'cimd', status: 'revoked' });

    expect(await runner.isPending(oauthClientSourceStatus)).toBe(false);
    const before = await Client().collection.find({}).sort({ clientId: 1 }).toArray();
    await runner.apply(oauthClientSourceStatus);
    expect(await Client().collection.find({}).sort({ clientId: 1 }).toArray()).toEqual(before);
  });

  it('is safe when two runners apply concurrently', async () => {
    await insert('crowi-cli');
    await insert('crowi-ios');
    await Promise.all([new MigrationRunner(crowi).apply(oauthClientSourceStatus), new MigrationRunner(crowi).apply(oauthClientSourceStatus)]);
    expect(await Client().countDocuments({ source: 'seeded', status: 'active' })).toBe(2);
  });

  it('is registered last, runs at boot, and keeps the token-family neighbours together', async () => {
    expect(allMigrations.at(-1)).toBe(oauthClientSourceStatus);
    expect(allMigrations[allMigrations.indexOf(oauthTokenFamilyId) + 1]).toBe(pageLikerSeenUsersToRelations);

    await insert('crowi-cli');
    const outcome = await runBootMigrations(crowi, { registry: new MigrationRegistry([oauthClientSourceStatus]), policy: 'block' });
    expect(outcome.appliedBootIds).toEqual([ID]);
    expect(await stored('crowi-cli')).toMatchObject({ source: 'seeded', status: 'active' });
  });
});
