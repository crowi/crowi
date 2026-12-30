/**
 * Standalone process for `repository/mongoose/import-read-context.test.ts`, started with a fixture runner directory as
 * its working directory. It prepares the import context, puts one object through the active storage driver if there is
 * one, reports the search driver when it was asked for, and prints one JSON line.
 *
 * `CROWI_IMPORT_STORAGE_INPUT` is the JSON of `ImportStorageWorkerInput`.
 */
import path from 'node:path';
import { prepareImportReadContext } from 'src/repository/mongoose/import-read-context';

export type ImportStorageWorkerInput = Readonly<{ registerTargetStorage?: boolean; registerTargetSearch?: boolean; key: string }>;

async function main(input: ImportStorageWorkerInput): Promise<Record<string, unknown>> {
  let context: Awaited<ReturnType<typeof prepareImportReadContext>>;
  try {
    context = await prepareImportReadContext({
      rootDir: path.join(__dirname, '../..'),
      projectDir: process.cwd(),
      env: process.env,
      registerTargetStorage: input.registerTargetStorage,
      registerTargetSearch: input.registerTargetSearch,
    });
  } catch (err) {
    const { code, reason, message } = err as { code?: string; reason?: string; message: string };
    return { error: { code, reason, message } };
  }
  const { crowi } = context;
  const { storage } = crowi.getPlugins().active;
  if (storage) await storage.put(input.key, Buffer.from('imported'), { contentType: 'text/plain' });
  const report = {
    active: storage !== null,
    drivers: crowi.getPlugins().storage.list(),
    hooks: (globalThis as { __importStorageFixture?: unknown }).__importStorageFixture ?? null,
    ...(input.registerTargetSearch && { searchActive: crowi.getSearcher() !== null, searchDrivers: crowi.getPlugins().search.list() }),
  };
  await crowi.teardownForCli();
  return report;
}

main(JSON.parse(process.env.CROWI_IMPORT_STORAGE_INPUT as string) as ImportStorageWorkerInput).then(
  (report) => {
    process.stdout.write(`@@report ${JSON.stringify(report)}\n`);
    process.exit(0);
  },
  (err: unknown) => {
    process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exit(1);
  },
);
