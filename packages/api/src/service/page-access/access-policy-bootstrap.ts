import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { ensureAccessChangePlanIndexes } from 'src/models/access-change-plan';
import { ensureAuthorizationAuditEventIndexes } from 'src/models/authorization-audit-event';
import { AuthorizationModelError } from 'src/models/authorization-model-support';
import { ensureAuthorizationOperationIndexes } from 'src/models/authorization-operation';
import { ensureBatchMoveIndexes } from 'src/models/batch-move';
import { ensurePageIndexes } from 'src/models/page';
import { type LowercaseObjectIdHex, objectIdHex } from 'src/models/page-access-canonical';
import { ensurePageAccessGrantIndexes, readCurrentPolicyGrants, SnapshotIntegrityError } from 'src/models/page-access-grant';
import { ensurePageAccessPolicyIndexes, insertHeadedPolicy, type PolicySnapshotHead, readPolicyByScope } from 'src/models/page-access-policy';
import { ensurePageAccessSnapshotManifestIndexes } from 'src/models/page-access-snapshot-manifest';
import { ensurePageLinkClaimIndexes } from 'src/models/page-link-claim';
import { ensurePageLinkShareIndexes } from 'src/models/page-link-share';
import { ensurePageSearchWorkIndexes } from 'src/models/page-search-work';
import { ensurePointerOperationGateIndexes } from 'src/models/pointer-operation-gate';
import { ensureEveryoneRoleAtBoot, ensureRoleIndexes, RoleHealthError, readEveryoneRole } from 'src/models/role';
import { ensureRoleExternalKeyIndexes } from 'src/models/role-external-key';
import { ensureRoleExternalKeyWriteStateIndexes } from 'src/models/role-external-key-write-state';
import { ensureRoleMembershipIndexes } from 'src/models/role-membership';
import { ensureUserAuthorizationStateIndexes } from 'src/models/user-authorization-state';
import { createLogger } from 'src/util/logger';
import { createSnapshot, type SnapshotConfirmation, type ValidateBindingsResult, validatePageAccessBindings } from './policy-bindings';

export class AccessPolicyBootstrapError extends AuthorizationModelError {
  constructor(code: 'binding-rejected' | 'snapshot-conflict' | 'publish-rejected' | 'root-missing') {
    super(code, `access policy bootstrap failed: ${code}`);
  }
}

export interface AccessPolicyBootstrapResult {
  everyone: { kind: 'inserted' | 'concurrent' | 'existing'; roleId: Types.ObjectId };
  root: { kind: 'inserted' | 'duplicate-scope' | 'existing'; policyId: Types.ObjectId };
}

/**
 * The one exemption from "a policy needs an actionable manager": the fresh-install root. It applies only
 * when the root does not exist yet, there is no owning operation, and the bindings are exactly one
 * `everyone: manage` — which can only add access, never remove a manager. Module-private on purpose:
 * no option or export lets a general producer claim it, and everything else still has to present a
 * matching destructive confirmation.
 */
function acceptRootBootstrapBindings(input: {
  validation: ValidateBindingsResult;
  everyoneHex: string;
  rootExists: boolean;
  ownerOperationId: Types.ObjectId | null;
}): SnapshotConfirmation | null {
  const { validation } = input;
  if (validation.kind !== 'ok' || input.rootExists || input.ownerOperationId !== null) return null;
  if (validation.bindings.length !== 1) return null;
  const [only] = validation.bindings;
  if (only.principalType !== 'role' || only.principalId !== input.everyoneHex || only.level !== 'manage') return null;
  // The only reason a fresh-install root can need confirming: nobody is able to manage it yet.
  return { destructive: true, digest: validation.digest, reason: 'no-actionable-manager' };
}

/**
 * A root whose head or snapshot cannot be verified is reported and left alone: repairing it here would
 * mean choosing what access to grant, and the only safe default (opening it up) is the one thing that
 * must never happen automatically. The operator repairs it through the recovery path.
 */
async function reportRootHealth(crowi: Crowi, head: PolicySnapshotHead): Promise<void> {
  try {
    await readCurrentPolicyGrants(crowi, head);
  } catch (err) {
    if (!(err instanceof SnapshotIntegrityError)) throw err;
    createLogger('crowi:authorization:bootstrap').warn('root access policy is unusable and was left unchanged', {
      policyId: head._id.toHexString(),
      code: err.code,
    });
  }
}

/**
 * The boot step that makes the authorization collections real. It confirms every collection and its
 * indexes first — a mismatch stops boot before a single initial row is written — then converges on the
 * protected `everyone` Role and a fully-headed root policy granting `everyone: manage`. It is idempotent
 * and safe against concurrent boots: rows are inserted with `$setOnInsert`, and every caller reports the
 * ids it re-reads from the primary rather than the candidates it generated. It takes no input, so nothing
 * a caller passes can change what it writes.
 */
export async function ensureAccessPolicyBootstrap(crowi: Crowi): Promise<AccessPolicyBootstrapResult> {
  await ensureRoleIndexes(crowi);
  await ensureRoleExternalKeyIndexes(crowi);
  await ensureRoleMembershipIndexes(crowi);
  await ensurePageAccessPolicyIndexes(crowi);
  await ensurePageAccessSnapshotManifestIndexes(crowi);
  await ensurePageAccessGrantIndexes(crowi);
  await ensurePageLinkClaimIndexes(crowi);
  await ensurePageLinkShareIndexes(crowi);
  await ensureUserAuthorizationStateIndexes(crowi);
  await ensureAuthorizationOperationIndexes(crowi);
  await ensureAuthorizationAuditEventIndexes(crowi);
  await ensureRoleExternalKeyWriteStateIndexes(crowi);
  await ensurePointerOperationGateIndexes(crowi);
  await ensureAccessChangePlanIndexes(crowi);
  await ensurePageSearchWorkIndexes(crowi);
  await ensureBatchMoveIndexes(crowi);
  await ensurePageIndexes(crowi);

  const ensured = await ensureEveryoneRoleAtBoot(crowi);
  const everyone = await readEveryoneRole(crowi);
  if (!everyone || everyone.membership !== 'implicit-all' || !everyone.protected || !everyone._id.equals(ensured.roleId)) {
    throw new RoleHealthError('everyone-identity');
  }
  const everyoneResult = { kind: ensured.kind, roleId: everyone._id } as const;

  const existing = await readPolicyByScope(crowi, { kind: 'root' });
  if (existing) {
    await reportRootHealth(crowi, existing);
    return { everyone: everyoneResult, root: { kind: 'existing', policyId: existing._id } };
  }

  const everyoneHex = objectIdHex(everyone._id);
  const validation = await validatePageAccessBindings(crowi, [{ principalType: 'role', principalId: everyoneHex, level: 'manage' }]);
  const confirmation = acceptRootBootstrapBindings({ validation, everyoneHex, rootExists: false, ownerOperationId: null });
  if (validation.kind !== 'ok' || !confirmation) throw new AccessPolicyBootstrapError('binding-rejected');

  // Every attempt uses a fresh id and revision: a snapshot left half-written or unpublished by an
  // earlier crash is never adopted, only orphaned.
  const policyId = new Types.ObjectId();
  const policyRevision = objectIdHex(new Types.ObjectId()) as LowercaseObjectIdHex;
  const snapshot = await createSnapshot(crowi, {
    policyId,
    policyRevision,
    ownerOperationId: null,
    expectedHeadRevision: null,
    bindings: validation.bindings,
    scope: { kind: 'root' },
    confirmation,
  });
  if (snapshot.kind !== 'complete') throw new AccessPolicyBootstrapError('snapshot-conflict');

  const inserted = await insertHeadedPolicy(crowi, { policyId, scope: { kind: 'root' }, snapshotRef: snapshot.ref });
  if (inserted.kind === 'invalid-snapshot') throw new AccessPolicyBootstrapError('publish-rejected');
  const winner = inserted.policy ?? (await readPolicyByScope(crowi, { kind: 'root' }));
  if (!winner) throw new AccessPolicyBootstrapError('root-missing');
  if (inserted.kind !== 'inserted') await reportRootHealth(crowi, winner);
  return { everyone: everyoneResult, root: { kind: inserted.kind === 'inserted' ? 'inserted' : 'duplicate-scope', policyId: winner._id } };
}
