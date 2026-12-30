import mongoose from 'mongoose';
import { sha256Hex } from 'src/models/authorization-model-support';
import type { MigrationApplicationModel } from 'src/models/migration-application';
import { crowi } from 'src/test/setup';

import { MigrationRunner } from '../runner';
import { importInstallationId } from './import-installation-id';
import { allMigrations } from './index';

describe('migration/import-installation-id', () => {
  const rows = () => mongoose.connection.collection('configs');
  const filter = { ns: 'import', key: 'installationId' };
  const fixedId = new mongoose.Types.ObjectId(sha256Hex('crowi.import.installationId').slice(0, 24));
  const idRows = () => rows().find(filter).toArray();
  const apply = () => new MigrationRunner(crowi).apply(importInstallationId);

  beforeEach(async () => {
    await rows().deleteMany({ $or: [filter, { _id: fixedId }] });
    await mongoose.connection.collection('migrationapplications').deleteMany({ migrationId: importInstallationId.id });
  });

  it('is the last boot migration in the barrel', () => {
    expect(importInstallationId).toMatchObject({ layer: 'boot', fromVersion: '2.2', toVersion: '2.2' });
    expect(allMigrations[allMigrations.length - 1]).toBe(importInstallationId);
  });

  it('creates one well formed row under the fixed _id and keeps it on a re-run', async () => {
    expect((await apply()).result).toBe('applied');
    const [created, ...rest] = await idRows();
    expect(rest).toEqual([]);
    expect(created._id).toEqual(fixedId);
    expect(JSON.parse(created.value)).toMatch(/^[0-9a-f]{24}$/);

    await apply();
    expect(await idRows()).toEqual([created]);
  });

  it('keeps an id that is already there, whatever its _id', async () => {
    const value = JSON.stringify('c'.repeat(24));
    await rows().insertOne({ ...filter, value });

    expect((await apply()).result).toBe('detected-clean');
    for (const stage of importInstallationId.stages) {
      expect(await stage.fn({ crowi, db: mongoose.connection.db!, dryRun: false } as never)).toMatchObject({ transformed: 0 });
    }
    expect((await idRows()).map((row) => row.value)).toEqual([value]);
  });

  it('writes nothing in a dry run', async () => {
    await new MigrationRunner(crowi, { dryRun: true }).apply(importInstallationId);
    for (const stage of importInstallationId.stages) {
      expect(await stage.fn({ crowi, db: mongoose.connection.db!, dryRun: true } as never)).toMatchObject({ transformed: 0 });
    }
    expect(await idRows()).toEqual([]);
  });

  it('leaves one row when two processes apply it at once', async () => {
    const results = await Promise.all([apply(), apply()]);
    expect(results.map((r) => r.result)).not.toContain('failed');
    expect(await idRows()).toHaveLength(1);
  });

  it.each([
    ['a malformed row', ['secret-value']],
    ['two rows', [JSON.stringify('a'.repeat(24)), JSON.stringify('b'.repeat(24))]],
  ])('stops on %s without changing it', async (_label, values) => {
    await rows().insertMany(values.map((value) => ({ ...filter, value })));
    await expect(apply()).rejects.toMatchObject({ message: 'import-installation-id-invalid' });
    expect((await idRows()).map((row) => row.value)).toEqual(values);
  });

  it('stops and records the fixed code when something else holds the fixed _id', async () => {
    const other = { _id: fixedId, ns: 'crowi', key: 'something:else', value: '"x"' };
    await rows().insertOne(other);

    await expect(apply()).rejects.toMatchObject({ message: 'import-installation-id-conflict' });
    const MigrationApplication = crowi.model('MigrationApplication') as MigrationApplicationModel;
    expect(await MigrationApplication.latestFor(importInstallationId.id)).toMatchObject({ result: 'failed', error: 'import-installation-id-conflict' });
    expect(await rows().findOne({ _id: fixedId })).toEqual(other);
    expect(await idRows()).toEqual([]);
  });
});
