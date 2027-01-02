/**
 * Standalone process for `service/import/import-run-control.test.ts`: it claims one run the way an import process does
 * and then waits to be killed.
 *
 * `CROWI_IMPORT_CLAIM_INPUT` is the JSON of `ImportRunIdentity`; the database is the one `MONGO_URI` names.
 */
import path from 'node:path';
import mongoose from 'mongoose';
import { createImportRunReadContext } from 'src/adapters/mongoose/import-maintenance';
import Crowi from 'src/crowi';
import { acquireImportRunClaim, type ImportRunIdentity } from 'src/service/import/maintenance';

async function main(): Promise<void> {
  mongoose.set('autoIndex', false);
  mongoose.set('autoCreate', false);
  const crowi = new Crowi(path.join(__dirname, '../..'), process.env);
  await crowi.setupDatabase();
  await crowi.setupModels();
  const identity = JSON.parse(process.env.CROWI_IMPORT_CLAIM_INPUT as string) as ImportRunIdentity;
  const result = await acquireImportRunClaim(identity, createImportRunReadContext(crowi));
  if (result.kind !== 'claimed') throw new Error(`the claim was refused: ${result.code}`);
  process.stdout.write(`@@claimed ${result.token}\n`);
  setInterval(() => undefined, 60_000);
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
