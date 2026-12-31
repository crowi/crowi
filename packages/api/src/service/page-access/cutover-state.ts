import type Crowi from 'src/crowi';
import type { AuthorizationActivationState } from 'src/models/authorization-activation-state';
import { CutoverError, type CutoverState, hasActivationRow, isBornModelCutover, readActivationAndCutover } from 'src/models/authorization-activation-state';
import { guarded } from 'src/models/authorization-model-support';
import { hasPageScopePolicy } from 'src/models/page-access-policy';
import { GRANT_PUBLIC } from 'src/models/page-grants';
import { STATUS_DELETED } from 'src/models/page-visibility';

export type { CutoverEvidence, CutoverIndexReceipt, CutoverMode, CutoverState } from 'src/models/authorization-activation-state';
export { CutoverError };

const ACTIVATION_ROW_MISSING_REMEDY =
  'Pages point to access policies, or page-scope policies exist, but the authorizationactivationstates row is missing, so this database cannot be read as legacy. Stop every replica and restore the database, that row included, from one backup taken at a single point in time; if the row never existed because authorization-backfill ran before any other upgrade migration, restore the backup taken before authorization-backfill. If you deleted the row on a wiki that was installed under the model authority, load the legacy data into an empty database instead. Never create or delete that row by hand';

const UNMIGRATED_IDS_SHOWN = 20;
const BORN_MODEL_WITH_LEGACY_PAGES_REMEDY =
  'These live pages (at most 20 are listed) have no access policy. If this wiki was already in use, their permission data was damaged: keep every replica stopped and repair each page with `crowi-admin access-repair` (repoint-page), or restore its effectiveAccessPolicyId from a backup when that command refuses it, then start again. If legacy data was loaded into this wiki after it was installed, load that data into an empty database instead, start this release on it and apply the upgrade migrations. Deleting the authorizationactivationstates row is possible only when no page has ever been created on this wiki (trashed or deleted pages included); startup refuses it otherwise';

/**
 * The cutover mode a process runs under, read once at boot. Every mode change happens while every API replica and
 * worker is stopped, so the value a process read at boot is the value for its whole life; there is no cache to
 * expire and no per-request read. Migrations and readiness checks read the row itself instead.
 */
const snapshots = new WeakMap<Crowi, CutoverState>();
const testOverrides = new WeakMap<Crowi, CutoverState>();

/** Read the cutover state from the primary and keep it as this process's snapshot. A failed or corrupt read fails the boot. */
export async function loadCutoverSnapshot(crowi: Crowi): Promise<{ cutover: CutoverState; arms: AuthorizationActivationState['arms'] }> {
  const row = await readActivationAndCutover(crowi);
  snapshots.set(crowi, row.cutover);
  return row;
}

/** The boot-time cutover state. Throws when the boot step has not run: a missing snapshot never reads as legacy. */
export function getCutoverSnapshot(crowi: Crowi): CutoverState {
  const override = testOverrides.get(crowi);
  if (override) return override;
  const state = snapshots.get(crowi);
  if (!state) throw new CutoverError('cutover-not-loaded');
  return state;
}

/** Test seam: replace the boot snapshot of one Crowi instance. Refuses to run outside a test process. */
export function setCutoverSnapshotForTests(crowi: Crowi, state: CutoverState | null): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('setCutoverSnapshotForTests is only available under test');
  if (state === null) testOverrides.delete(crowi);
  else testOverrides.set(crowi, Object.freeze({ ...state }));
}

/**
 * The local boot check: a server starts only when the cutover and the model-authority arm agree (model with the arm
 * on, any other mode with it off). The CLI may also start on frozen with the arm on, which is where an interrupted
 * final maintenance resumes; a model mode without the arm is refused everywhere. Nothing here looks at other
 * processes.
 */
export function assertCutoverBootConsistency(cutover: CutoverState, arms: AuthorizationActivationState['arms'], process: 'server' | 'cli'): void {
  const armOn = arms['model-authority'];
  const isModel = cutover.mode === 'model';
  if (isModel === armOn) return;
  if (process === 'cli' && cutover.mode === 'frozen' && armOn) return;
  throw new CutoverError('cutover-maintenance-required', { reason: isModel ? 'model-without-arm' : 'arm-without-model' });
}

/**
 * A deployment born under the model authority never ran the migrations that give legacy Pages a policy pointer. Data
 * restored into it afterwards (a legacy dump loaded after the first boot) would then be hidden from everyone, the
 * cutover migration would report nothing to migrate, and only a recovery re-point under the root could reach it. One
 * indexed probe for live real Pages without a pointer finds that state; Pages a creation has not published yet carry
 * no pointer by design and are left out. A single Page whose pointer was damaged looks the same, so the refusal names
 * the Pages, and the access repair, which is what puts a pointer back, does not run this check.
 */
export async function assertBornModelHoldsNoLegacyData(crowi: Crowi, cutover: CutoverState): Promise<void> {
  if (!isBornModelCutover(cutover)) return;
  const unmigrated = await guarded('page', () =>
    crowi
      .model('Page')
      .collection.find(
        { effectiveAccessPolicyId: null, status: { $ne: STATUS_DELETED }, redirectTo: null, 'creationReceipt.state': { $nin: ['prepared', 'cancelled'] } },
        { projection: { _id: 1 }, readPreference: 'primary', limit: UNMIGRATED_IDS_SHOWN },
      )
      .toArray(),
  );
  if (unmigrated.length === 0) return;
  throw new CutoverError('cutover-unmigrated-data', {
    reason: 'born-model-with-legacy-pages',
    ids: unmigrated.map((page) => String(page._id)),
    remedy: BORN_MODEL_WITH_LEGACY_PAGES_REMEDY,
  });
}

/**
 * Data that only makes sense next to the activation row: a Page naming an access policy, or a page-scope policy, in
 * any Page status. Pages are read from the raw collection because this runs before the Page write boundary is set up.
 */
export async function holdsPolicyData(crowi: Crowi): Promise<boolean> {
  const pointed = await guarded('page', () =>
    crowi.model('Page').collection.findOne({ effectiveAccessPolicyId: { $ne: null } }, { projection: { _id: 1 }, readPreference: 'primary' }),
  );
  return pointed !== null || (await hasPageScopePolicy(crowi));
}

/**
 * A missing activation row reads as legacy, and a Page created under the model authority carries the public legacy
 * grant, so policy data without the row must never be served or migrated as legacy.
 */
export async function assertActivationRowCoversPolicyData(crowi: Crowi): Promise<void> {
  if (await hasActivationRow(crowi)) return;
  if (!(await holdsPolicyData(crowi))) return;
  throw new CutoverError('cutover-state-corrupt', { reason: 'activation-row-missing', remedy: ACTIVATION_ROW_MISSING_REMEDY });
}

export type LegacyAuthorizationWrite =
  | { kind: 'visibility' | 'claim-add' }
  | { kind: 'initial-acl'; grant: number | undefined; grantedUsers: readonly string[]; creatorId: string };

/**
 * Refuse a legacy ACL write the boot-time cutover mode has frozen. Visibility changes stop at frozen and stay
 * stopped under model (the policy commands replace them). A legacy link claim stops at frozen; under model the
 * claim follows the policy and its reservation, so it is not refused here. A new Page is refused outright while
 * frozen; under model its initial ACL may only be the default (PUBLIC or omitted, with no one but the creator
 * granted), which means "inherit the parent's policy", never "public".
 */
export function assertLegacyAuthorizationWritable(crowi: Crowi, input: LegacyAuthorizationWrite): void {
  const { mode } = getCutoverSnapshot(crowi);
  if (mode === 'legacy' || mode === 'compare') return;
  switch (input.kind) {
    case 'visibility':
      throw new CutoverError('authorization-frozen');
    case 'claim-add':
      if (mode === 'frozen') throw new CutoverError('authorization-frozen');
      return;
    case 'initial-acl': {
      if (mode === 'frozen') throw new CutoverError('authorization-frozen');
      // A legacy falsy grant (0) reads as PUBLIC everywhere, so it is the default here too.
      const explicitPrivate = input.grant !== undefined && input.grant !== GRANT_PUBLIC && input.grant !== 0;
      const othersGranted = input.grantedUsers.some((id) => id !== input.creatorId);
      if (explicitPrivate || othersGranted) throw new CutoverError('authorization-frozen');
      return;
    }
  }
}

/** Whether `err` is the frozen-write refusal, for the HTTP and tool adapters that map it to their own 409. */
export const isAuthorizationFrozenError = (err: unknown): err is CutoverError => err instanceof CutoverError && err.code === 'authorization-frozen';
