import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { CutoverError, ensureActivationRow, hasActivationRow, readActivationAndCutover } from 'src/models/authorization-activation-state';
import { isObjectId } from 'src/models/authorization-model-support';
import { type CanonicalBindingDigest, objectIdHex as hex, type LowercaseObjectIdHex } from 'src/models/page-access-canonical';
import {
  insertHeadedPolicy,
  type PolicyScopeInput,
  type PolicySnapshotHead,
  readCurrentPolicy,
  readPolicyByScope,
  swapHead,
} from 'src/models/page-access-policy';
import { acquirePageWriteSite } from 'src/models/page-write-site';
import { compareAndSetClaims, countClaimReservationsPrimary, readUserAuthorizationState, reconcileActorRelations } from 'src/models/user-authorization-state';
import { ensureAccessPolicyBootstrap } from './access-policy-bootstrap';
import { anchorCandidatePaths, resolveNearestAnchor } from './anchor-resolver';
import {
  type CutoverReconciliation,
  classifyMigrationRow,
  DifferenceCollector,
  expectedAuthorizationPath,
  expectedClaimsOf,
  forEachMigrationActor,
  forEachMigrationRow,
  isTopMigrationPage,
  legacyTargetOf,
  type MigrationCursor,
  type MigrationPageClass,
  type MigrationPageRow,
  readEveryoneHex,
  readMigrationBatch,
  readPolicySafe,
  reconcileLegacyAccess,
  verifiedHeadDigest,
} from './cutover-reconcile';
import { assertActivationRowCoversPolicyData } from './cutover-state';
import {
  computeActionableManagers,
  createSnapshot,
  isLegacyPublicGrant,
  type LegacyAccessTarget,
  type SnapshotConfirmation,
  validateLegacyPageAccessBindings,
} from './policy-bindings';

/**
 * B: carry each legacy ACL over to the policy model while every API replica is stopped. For every covered Page the
 * migrated state is a pointer to a complete policy head whose bindings mean what the legacy grant meant; for every
 * actor it is exactly the exact-Page claims the RESTRICTED Pages give it. The work converges: each Page and each actor
 * that is already in its migrated state is left alone, so an interrupted run is resumed by running it again.
 *
 * The run refuses before its first write under the model authority or once the model-authority arm is on. A Page
 * whose new policy would leave nobody able to manage it is published only with the operator's confirmation for that
 * Page and binding digest; without one it is left for the reconciliation to report.
 */

const writer = acquirePageWriteSite('service/page-access/legacy-access-backfill.ts#writeMigratedPageAccess');

export type BackfillConfirmation = Readonly<{ pageId: string; digest: string; reason: 'no-actionable-manager' }>;

type Confirmations = ReadonlyMap<string, string>;

/** The fields whose stored presence and value a migrated Page write is pinned to. */
const CAPTURED_FIELDS = ['path', 'status', 'redirectTo', 'creator', 'grant', 'grantedUsers', 'effectiveAccessPolicyId', 'accessGeneration'] as const;

const capturedFilter = (row: MigrationPageRow): Record<string, unknown> => {
  const filter: Record<string, unknown> = { _id: row._id, accessPolicyTransition: null, historyTransition: null };
  for (const field of CAPTURED_FIELDS) filter[field] = Object.hasOwn(row, field) ? { $eq: row[field] } : { $exists: false };
  if (row.creationReceipt !== undefined && row.creationReceipt !== null) filter['creationReceipt.state'] = 'published';
  else filter.$or = [{ creationReceipt: { $exists: false } }, { creationReceipt: null }];
  return filter;
};

/**
 * The migrated Page write: the pointer, the authorization path and the generation, and nothing else, pinned to every
 * captured authorization input, both markers null and the receipt it was read with. A generation that was never set
 * becomes 0; one that was set advances by one only when the pointer or the path actually changes. A write that matched
 * nothing is read once more: a row already in exactly this state is done, anything else is a conflict.
 */
export async function writeMigratedPageAccess(
  crowi: Crowi,
  input: { row: MigrationPageRow; policyId: Types.ObjectId; authorizationPath: string },
): Promise<'unchanged' | 'written' | 'conflict'> {
  const { row, policyId, authorizationPath } = input;
  const pointer = row.effectiveAccessPolicyId;
  const pointerSame = isObjectId(pointer) && pointer.equals(policyId);
  const pathSame = row.authorizationPath === authorizationPath;
  const generation = row.accessGeneration;
  const generationSet = typeof generation === 'number' && Number.isSafeInteger(generation) && generation >= 0;
  if (pointerSame && pathSame && generationSet) return 'unchanged';
  const nextGeneration = !generationSet ? 0 : pointerSame && pathSame ? generation : generation + 1;
  const result = await writer.updateOne(crowi, capturedFilter(row), {
    $set: { effectiveAccessPolicyId: policyId, authorizationPath, accessGeneration: nextGeneration },
  });
  if (result.matchedCount === 1) return 'written';
  const reread = (await crowi.model('Page').collection.findOne({ _id: row._id }, { readPreference: 'primary' })) as Record<string, unknown> | null;
  if (
    reread &&
    isObjectId(reread.effectiveAccessPolicyId) &&
    reread.effectiveAccessPolicyId.equals(policyId) &&
    reread.authorizationPath === authorizationPath &&
    typeof reread.accessGeneration === 'number'
  ) {
    return 'unchanged';
  }
  return 'conflict';
}

type PageOutcome =
  | { kind: 'done' }
  | { kind: 'difference'; code: 'binding' | 'pointer' | 'topology' | 'malformed' | 'limit' | 'pending' | 'top-page-not-public' };

const newRevision = (): LowercaseObjectIdHex => hex(new Types.ObjectId()) as LowercaseObjectIdHex;

/**
 * Publish `target` as the head of the Page's own page-scope policy: reuse the row when it exists (its head is moved by
 * one compare-and-set only when it does not already hold an equivalent complete snapshot), create it otherwise. Every
 * snapshot is new; one an interrupted run left behind is never resumed and stays unreferenced.
 */
async function publishOwnPolicy(
  crowi: Crowi,
  input: { pageId: Types.ObjectId; target: Extract<LegacyAccessTarget, { kind: 'ok' }>; confirmations: Confirmations },
): Promise<{ kind: 'ok'; policyId: Types.ObjectId } | { kind: 'difference'; code: 'binding' | 'malformed' } | { kind: 'confirmation-required' }> {
  const scope: PolicyScopeInput = { kind: 'page', anchorPageId: input.pageId };
  const validation = await validateLegacyPageAccessBindings(crowi, { pageId: input.pageId, bindings: input.target.bindings });
  if (validation.kind !== 'ok') return { kind: 'difference', code: 'malformed' };
  const confirmedDigest = input.confirmations.get(hex(input.pageId));
  const confirmation: SnapshotConfirmation =
    confirmedDigest === validation.digest
      ? { destructive: true, digest: validation.digest as CanonicalBindingDigest, reason: 'no-actionable-manager' }
      : { destructive: false };

  for (let attempt = 0; attempt < 2; attempt++) {
    const own = await readPolicySafe(crowi, () => readPolicyByScope(crowi, scope));
    if (own === 'malformed') return { kind: 'difference', code: 'malformed' };
    if (own && (await verifiedHeadDigest(crowi, own)) === input.target.digest) return { kind: 'ok', policyId: own._id };

    const policyId = own ? own._id : new Types.ObjectId();
    const snapshot = await createSnapshot(crowi, {
      policyId,
      policyRevision: newRevision(),
      ownerOperationId: null,
      expectedHeadRevision: own ? own.headRevision : null,
      bindings: validation.bindings,
      scope: { ...scope, publisher: 'system' },
      confirmation,
    });
    if (snapshot.kind === 'destructive-confirmation-required') return { kind: 'confirmation-required' };
    if (snapshot.kind !== 'complete') continue;

    if (own) {
      const swapped = await swapHead(crowi, own._id, own.headRevision, snapshot.ref);
      if (swapped === 'ok') return { kind: 'ok', policyId: own._id };
      continue;
    }
    const inserted = await insertHeadedPolicy(crowi, { policyId, scope, snapshotRef: snapshot.ref });
    if (inserted.kind === 'inserted') return { kind: 'ok', policyId: inserted.policy._id };
    if (inserted.kind === 'invalid-snapshot') return { kind: 'difference', code: 'malformed' };
    // Another row won the scope: converge on it on the next pass.
  }
  return { kind: 'difference', code: 'binding' };
}

/** Where a covered Page's pointer must go, publishing a policy when its legacy ACL needs one. */
async function migratePage(
  crowi: Crowi,
  row: MigrationPageRow,
  cls: MigrationPageClass,
  everyoneHex: string,
  confirmations: Confirmations,
): Promise<PageOutcome> {
  const target = legacyTargetOf(row, everyoneHex);
  if (target.kind !== 'ok') return { kind: 'difference', code: target.code === 'binding-limit' ? 'limit' : 'malformed' };
  const authorizationPath = expectedAuthorizationPath(row, cls);
  if (authorizationPath === null) return { kind: 'difference', code: 'malformed' };
  if ((row.accessPolicyTransition ?? null) !== null || (row.historyTransition ?? null) !== null) return { kind: 'difference', code: 'pending' };

  if (isTopMigrationPage(cls, authorizationPath)) {
    // `/` never holds its own policy. Folding a non-public `/` into the root would widen who reads it, so the
    // operator makes it public first.
    if (!isLegacyPublicGrant(row.grant)) return { kind: 'difference', code: 'top-page-not-public' };
    const root = await readPolicySafe(crowi, () => readPolicyByScope(crowi, { kind: 'root' }));
    if (!root || root === 'malformed') return { kind: 'difference', code: 'malformed' };
    const written = await writeMigratedPageAccess(crowi, { row, policyId: root._id, authorizationPath });
    return written === 'conflict' ? { kind: 'difference', code: 'pointer' } : { kind: 'done' };
  }

  let policyId: Types.ObjectId | null = null;
  const own = await readPolicySafe(crowi, () => readPolicyByScope(crowi, { kind: 'page', anchorPageId: row._id }));
  if (own === 'malformed') return { kind: 'difference', code: 'malformed' };

  if (cls !== 'live' && isObjectId(row.effectiveAccessPolicyId)) {
    // A trashed Page or a stub keeps the policy it names when that policy already means its legacy ACL.
    const current = await readPolicySafe(crowi, () => readCurrentPolicy(crowi, row.effectiveAccessPolicyId as Types.ObjectId));
    if (current && current !== 'malformed' && (await verifiedHeadDigest(crowi, current)) === target.digest) policyId = current._id;
  }
  if (!policyId && cls === 'live' && !own) {
    const anchor = await resolveNearestAnchor(crowi, authorizationPath, { ignoreAnchorPageIds: [hex(row._id)] });
    if (anchor.kind !== 'ok') return { kind: 'difference', code: 'topology' };
    if (anchor.anchor.manifestDigest === target.digest) policyId = anchor.anchor.policy._id;
  }
  if (!policyId) {
    const published = await publishOwnPolicy(crowi, { pageId: row._id, target, confirmations });
    if (published.kind === 'confirmation-required') return { kind: 'difference', code: 'pointer' };
    if (published.kind === 'difference') return published;
    policyId = published.policyId;
  }

  const written = await writeMigratedPageAccess(crowi, { row, policyId, authorizationPath });
  return written === 'conflict' ? { kind: 'difference', code: 'pointer' } : { kind: 'done' };
}

/**
 * One actor: its claims become exactly the Pages that list it (a reservation still held is left for its owner), then
 * its relation rows are re-derived from the authoritative state. Roles are never touched; the generation advances only
 * when the claims change.
 */
async function migrateActor(crowi: Crowi, actorId: Types.ObjectId, differences: DifferenceCollector): Promise<void> {
  const id = hex(actorId);
  if ((await countClaimReservationsPrimary(crowi, actorId)) > 0) {
    differences.add('pending', id);
    return;
  }
  const expected = await expectedClaimsOf(crowi, actorId);
  if (expected.kind === 'limit') {
    differences.add('limit', id);
    return;
  }
  const state = await readUserAuthorizationState(crowi, actorId);
  const current = new Set(state.claims.map((claim) => hex(claim.pageId)));
  const same = current.size === expected.pageIds.length && expected.pageIds.every((pageId) => current.has(hex(pageId)));
  if (!same) {
    const result = await compareAndSetClaims(crowi, {
      userId: actorId,
      expectedGeneration: state.generation,
      next: expected.pageIds.map((pageId) => ({ pageId })),
    });
    if (result.kind !== 'accepted') {
      differences.add(result.kind === 'rejected' && result.reason === 'claim-limit-exceeded' ? 'limit' : 'claim', id);
      return;
    }
  }
  await reconcileActorRelations(crowi, actorId);
}

/** Refuse a confirmation file that names anything but a covered Page whose legacy target has exactly that digest. */
async function validateConfirmations(crowi: Crowi, input: readonly BackfillConfirmation[], everyoneHex: string): Promise<Confirmations> {
  const out = new Map<string, string>();
  const rejected: string[] = [];
  for (const entry of input) {
    const pageId = typeof entry?.pageId === 'string' ? entry.pageId.toLowerCase() : '';
    if (entry?.reason !== 'no-actionable-manager' || !/^[0-9a-f]{24}$/.test(pageId) || typeof entry.digest !== 'string' || out.has(pageId)) {
      rejected.push(pageId || 'invalid');
      continue;
    }
    const row = (await crowi.model('Page').collection.findOne({ _id: new Types.ObjectId(pageId) }, { readPreference: 'primary' })) as MigrationPageRow | null;
    const target = row && classifyMigrationRow(row).kind === 'target' ? legacyTargetOf(row, everyoneHex) : null;
    if (!target || target.kind !== 'ok' || target.digest !== entry.digest) {
      rejected.push(pageId);
      continue;
    }
    out.set(pageId, entry.digest);
  }
  if (rejected.length > 0)
    throw new CutoverError('cutover-not-ready', { reason: 'confirmation-invalid', ids: rejected, counts: { rejected: rejected.length } });
  return out;
}

/**
 * B: migrate every covered Page (live Pages in path order, then the trash and the stubs) and every actor, then
 * reconcile. Without an activation row it refuses, writing nothing, when policy data exists, and otherwise creates the
 * all-off row first, so a migrated database always has one. A cutover at model only reconciles. An enabled
 * model-authority arm, or a confirmation entry that does not match, is refused before any other write.
 */
export async function runLegacyAccessBackfill(crowi: Crowi, confirmations: readonly BackfillConfirmation[] = []): Promise<CutoverReconciliation> {
  // Only when there is no row: ensuring one next to a corrupt row would add to the corruption.
  if (!(await hasActivationRow(crowi))) {
    await assertActivationRowCoversPolicyData(crowi);
    await ensureActivationRow(crowi);
  }
  const activation = await readActivationAndCutover(crowi);
  if (activation.cutover.mode === 'model') return reconcileLegacyAccess(crowi);
  if (activation.arms['model-authority']) throw new CutoverError('backfill-arm-enabled');

  // Confirmations are checked before anything else is written, the bootstrap included. A confirmation names a Page whose
  // migrated bindings hold no active manager, which a PUBLIC Page (granting `everyone`) never is, so the digests it can
  // match do not depend on which `everyone` Role exists yet.
  const knownEveryone = await readEveryoneHex(crowi);
  const confirmed = await validateConfirmations(crowi, confirmations, knownEveryone ?? '0'.repeat(24));
  if (knownEveryone === null || !(await readPolicyByScope(crowi, { kind: 'root' }))) await ensureAccessPolicyBootstrap(crowi);
  const everyoneHex = knownEveryone ?? (await readEveryoneHex(crowi));
  if (everyoneHex === null) throw new CutoverError('cutover-state-corrupt', { reason: 'everyone-unavailable' });

  const differences = new DifferenceCollector();
  await forEachMigrationRow(crowi, async (row) => {
    const classified = classifyMigrationRow(row);
    if (classified.kind !== 'target') return;
    const outcome = await migratePage(crowi, row, classified.class, everyoneHex, confirmed);
    if (outcome.kind === 'difference') differences.add(outcome.code, hex(row._id));
  });
  await forEachMigrationActor(crowi, (actorId) => migrateActor(crowi, actorId, differences));
  return reconcileLegacyAccess(crowi);
}

export type BackfillConfirmationPage = {
  items: BackfillConfirmation[];
  next: MigrationCursor | null;
};

/**
 * The dry run of B-1b: one cursor batch of the covered Pages whose migration would publish a policy no active
 * principal can manage, each with the binding digest a confirmation must name. Read-only. Inheritance is simulated over
 * the Pages already walked (the walk is in path order), so a Page that would inherit an equivalent new anchor is not
 * listed.
 */
export async function listBackfillConfirmations(
  crowi: Crowi,
  input: { cursor: MigrationCursor | null; simulatedAnchors: Map<string, string> },
): Promise<BackfillConfirmationPage> {
  const everyoneHex = await readEveryoneHex(crowi);
  if (everyoneHex === null) return { items: [], next: null };
  const root = await readPolicySafe(crowi, () => readPolicyByScope(crowi, { kind: 'root' }));
  const rootDigest = root && root !== 'malformed' ? await verifiedHeadDigest(crowi, root) : null;
  const batch = await readMigrationBatch(crowi, input.cursor ?? { phase: 'live', afterPath: null });
  const items: BackfillConfirmation[] = [];
  for (const row of batch.rows) {
    const classified = classifyMigrationRow(row);
    if (classified.kind !== 'target') continue;
    const target = legacyTargetOf(row, everyoneHex);
    if (target.kind !== 'ok') continue;
    // `/` never publishes a policy: a public one lands on the root, any other is a blocker, not a confirmation.
    if (typeof row.path === 'string' && isTopMigrationPage(classified.class, row.path)) continue;
    const own = await readPolicySafe(crowi, () => readPolicyByScope(crowi, { kind: 'page', anchorPageId: row._id }));
    if (own === 'malformed') continue;
    const ownDigest = own ? await verifiedHeadDigest(crowi, own) : null;
    let needsSnapshot: boolean;
    if (classified.class === 'live') {
      const path = String(row.path);
      let inherited = rootDigest;
      for (const candidate of anchorCandidatePaths(path)) {
        if (candidate === path) continue;
        const digest = input.simulatedAnchors.get(candidate);
        if (digest !== undefined) {
          inherited = digest;
          break;
        }
      }
      needsSnapshot = own ? ownDigest !== target.digest : inherited !== target.digest;
      if (own || inherited !== target.digest) input.simulatedAnchors.set(path, target.digest);
    } else {
      let currentDigest: string | null = null;
      if (isObjectId(row.effectiveAccessPolicyId)) {
        const current = await readPolicySafe(crowi, () => readCurrentPolicy(crowi, row.effectiveAccessPolicyId as Types.ObjectId));
        if (current && current !== 'malformed') currentDigest = await verifiedHeadDigest(crowi, current as PolicySnapshotHead);
      }
      needsSnapshot = currentDigest !== target.digest && ownDigest !== target.digest;
    }
    if (needsSnapshot && (await computeActionableManagers(crowi, target.bindings)).length === 0) {
      items.push({ pageId: hex(row._id), digest: target.digest, reason: 'no-actionable-manager' });
    }
  }
  return { items, next: batch.next };
}
