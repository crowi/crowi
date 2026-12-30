import { Types } from 'mongoose';
import { sha256Hex } from 'src/models/authorization-model-support';
import { readImportInstallationId } from 'src/models/config';
import { ImportInstallationIdError, INSTALLATION_ID_ROW } from 'src/util/import-installation-id';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';
import { defineMigration } from '../types';

/**
 * Gives the installation the id a data import tells it apart by. `configs` has no unique index on `ns` + `key`,
 * so the row takes a fixed `_id`: two processes booting together cannot both insert it.
 */
const ROW_ID = new Types.ObjectId(sha256Hex('crowi.import.installationId').slice(0, 24));
const STAGE = 'create-installation-id';

export const importInstallationId = defineMigration({
  id: 'import-installation-id',
  fromVersion: '2.2',
  toVersion: '2.2',
  layer: 'boot',
  description: 'Create the installation id that data import identifies this wiki by',

  isPending: async (ctx) => (await readImportInstallationId(ctx.crowi)) === null,

  stages: [
    {
      name: STAGE,
      fn: async (ctx) => {
        if (ctx.dryRun || (await readImportInstallationId(ctx.crowi)) !== null) return { name: STAGE, transformed: 0 };
        let inserted = false;
        let duplicate = false;
        try {
          const result = await ctx.db
            .collection('configs')
            .updateOne(
              { _id: ROW_ID, ...INSTALLATION_ID_ROW },
              { $setOnInsert: { ...INSTALLATION_ID_ROW, value: JSON.stringify(new Types.ObjectId().toHexString()) } },
              { upsert: true },
            );
          inserted = result.upsertedCount === 1;
        } catch (err) {
          if (!isDuplicateKeyError(err)) throw new ImportInstallationIdError('import-installation-id-unavailable');
          duplicate = true;
        }
        if ((await readImportInstallationId(ctx.crowi)) === null) {
          // A duplicate key with no id row behind it means something else holds the fixed `_id`.
          throw new ImportInstallationIdError(duplicate ? 'import-installation-id-conflict' : 'import-installation-id-unavailable');
        }
        return { name: STAGE, transformed: inserted ? 1 : 0 };
      },
    },
  ],
});
