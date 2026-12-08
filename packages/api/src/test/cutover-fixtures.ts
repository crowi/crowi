import mongoose from 'mongoose';
import type Crowi from 'src/crowi';
import { MigrationCliApi } from 'src/migration/cli-api';
import type { MigrationApplicationModel } from 'src/models/migration-application';
import { type CutoverState, setCutoverSnapshotForTests } from 'src/service/page-access/cutover-state';

/**
 * Drive the authority cutover on a test database the way an operator does, one migration id at a time through the CLI
 * facade, and put it back afterwards. Shared by the activation and cutover migration tests so both run the same chain.
 */

export const ARM_IDS = {
  revisionStaging: 'authorization-enable-revision-staging',
  pageMarkerProducers: 'authorization-enable-page-marker-producers',
  modelAuthority: 'authorization-enable-model-authority',
} as const;

export const CUTOVER_IDS = {
  backfill: 'authorization-backfill',
  compare: 'authorization-compare',
  freeze: 'authorization-freeze',
  prepare: 'authorization-prepare-cutover',
  cutover: 'authorization-cutover',
} as const;

export const ALL_CUTOVER_MIGRATION_IDS: readonly string[] = [...Object.values(ARM_IDS), ...Object.values(CUTOVER_IDS)];

/** Apply one migration by id; rejects with the stage's error, as the CLI does. */
export async function applyById(crowi: Crowi, id: string): Promise<string> {
  const [outcome] = await new MigrationCliApi(crowi).apply({ id });
  return outcome?.result ?? 'none';
}

/** The first stop and the final stop up to the recorded evidence: backfill, compare, freeze, prepare. */
export async function driveToFrozenEvidence(crowi: Crowi): Promise<void> {
  for (const id of [CUTOVER_IDS.backfill, CUTOVER_IDS.compare, CUTOVER_IDS.freeze, CUTOVER_IDS.prepare]) await applyById(crowi, id);
}

/** Forget the activation row and the history of every cutover migration, and drop a snapshot override. */
export async function resetCutover(crowi: Crowi): Promise<void> {
  await mongoose.connection.db?.dropCollection('authorizationactivationstates').catch(() => undefined);
  await (crowi.model('MigrationApplication') as MigrationApplicationModel).deleteMany({ migrationId: { $in: [...ALL_CUTOVER_MIGRATION_IDS] } });
  setCutoverSnapshotForTests(crowi, null);
}

/** Run `fn` with the process's boot-time cutover snapshot replaced. */
export async function withCutoverSnapshot<T>(crowi: Crowi, state: Partial<CutoverState> & Pick<CutoverState, 'mode'>, fn: () => Promise<T>): Promise<T> {
  setCutoverSnapshotForTests(crowi, { version: 1, changedAt: null, evidence: null, ...state });
  try {
    return await fn();
  } finally {
    setCutoverSnapshotForTests(crowi, null);
  }
}
