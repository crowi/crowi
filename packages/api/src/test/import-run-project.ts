/** What the run tests and the timing script share, without the jest setup. */
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import mongoose, { Types } from 'mongoose';

const PACKAGES_DIR = path.resolve(__dirname, '..', '..', '..');

/** A runner project directory with the local storage plugin and a storage directory left relative. */
export async function makeImportRunProject(dir: string): Promise<string> {
  const project = path.join(dir, `runner-${new Types.ObjectId().toHexString()}`);
  const modules = path.join(project, 'node_modules', '@crowi');
  await mkdir(modules, { recursive: true });
  await writeFile(path.join(project, 'package.json'), JSON.stringify({ name: 'import-run-runner' }));
  await writeFile(path.join(project, 'crowi.config.json'), JSON.stringify({ plugins: [], storage: { driver: 'local' }, search: { driver: 'mongo' } }));
  for (const plugin of ['plugin-storage-local', 'plugin-search-mongo', 'plugin-mail-smtp']) {
    await symlink(path.join(PACKAGES_DIR, plugin), path.join(modules, plugin), 'dir');
  }
  return project;
}

/** The stored state of the model authority a data import requires. A running Crowi still has to load it. */
export async function writeModelAuthorityState(): Promise<void> {
  const db = mongoose.connection.db as NonNullable<typeof mongoose.connection.db>;
  await db.collection('authorizationactivationstates').replaceOne(
    { _id: 'global' as never },
    {
      _id: 'global' as never,
      arms: { 'revision-staging': true, 'page-marker-producers': true, 'model-authority': true },
      cutover: { mode: 'model', version: 0, changedAt: new Date(), evidence: null },
    },
    { upsert: true },
  );
}
