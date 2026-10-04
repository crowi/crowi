/**
 * Type-level gates for the authorization model boundary. Nothing here runs: `pnpm --filter @crowi/api type-check`
 * compiles it through `tsconfig.typecheck.json`, and every `@ts-expect-error` below must actually be an error.
 */
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { AuthorizationAuditEventEntry } from './authorization-audit-event';
import type { PageDocumentReadView, PageModelReadView } from './page';
import { addPageLinkClaim } from './page-link-claim';
import { deactivateRole, preflightRoleDeactivation } from './role';
import { addRoleMembership, removeRoleMembership } from './role-membership';
import {
  type AcceptedActorCas,
  type AuthoritativeActorSnapshot,
  compareAndSetClaims,
  compareAndSetRoleIds,
  type ManagerLossAssessment,
  assessManagerLoss,
  replayRoleRemoval,
} from './user-authorization-state';

declare const crowi: Crowi;
declare const userId: Types.ObjectId;
declare const roleId: Types.ObjectId;
declare const pageId: Types.ObjectId;
declare const operationId: Types.ObjectId;

type Expect<T extends true> = T;
type ModelName = Parameters<Crowi['model']>[0];

// Case: rejects every authority model name while including RoleExternalKey through keyof Models and crowi model lookup
// The eight authority models are unreachable through `crowi.model()`; the non-authoritative external key is reachable.
export type AuthorityNamesAreNotModelNames = Expect<
  'Role' extends ModelName
    ? false
    : 'RoleMembership' extends ModelName
      ? false
      : 'PageAccessPolicy' extends ModelName
        ? false
        : 'PageAccessSnapshotManifest' extends ModelName
          ? false
          : 'PageAccessGrant' extends ModelName
            ? false
            : 'PageLinkClaim' extends ModelName
              ? false
              : 'UserAuthorizationState' extends ModelName
                ? false
                : 'AuthorizationOperation' extends ModelName
                  ? false
                  : 'AuthorizationAuditEvent' extends ModelName
                    ? false
                    : 'RoleExternalKeyWriteState' extends ModelName
                      ? false
                      : true
>;
export type ExternalKeyIsAnOrdinaryModel = Expect<'RoleExternalKey' extends ModelName ? true : false>;
crowi.model('RoleExternalKey');
// @ts-expect-error the Role Model is not registered
crowi.model('Role');
// @ts-expect-error the actor state Model is not registered
crowi.model('UserAuthorizationState');

// Case: prevents importing user authorization state model schema collection and arbitrary mutation APIs
// Case: prevents importing authority models and exposes only the new write-free Page read types without changing the existing Page model type
// Case: keeps raw authority models private hides the accepted actor cas brand and rejects fabricated relation capabilities
// No owner module exports its Model, schema, compile function or a default factory.
// @ts-expect-error not exported
import { compileRole } from './role';
// @ts-expect-error not exported
import { roleSchema } from './role';
// @ts-expect-error not exported
import { compilePageAccessPolicy } from './page-access-policy';
// @ts-expect-error not exported
import { compileUserAuthorizationState } from './user-authorization-state';
// @ts-expect-error not exported: there is no default factory
import RoleDefault from './role';
// @ts-expect-error brand symbols are never exported
import { roleDeactivationPermitBrand } from './role';
// @ts-expect-error brand symbols are never exported
import { acceptedActorCasBrand, managerLossAssessmentBrand } from './user-authorization-state';

// Case: rejects deactivation without the opaque preflight permit and prevents forging it from a role id
// Deactivation needs the opaque permit only a `clear` preflight issues; a bare Role id is refused.
// @ts-expect-error a plain role id is not a permit
deactivateRole(crowi, { permit: { roleId }, operationId });
// @ts-expect-error the permit is required
deactivateRole(crowi, { roleId, operationId });
export async function deactivateThroughPreflight(): Promise<void> {
  const preflight = await preflightRoleDeactivation(crowi, roleId);
  if (preflight.kind === 'clear') await deactivateRole(crowi, { permit: preflight.permit, operationId });
  // @ts-expect-error only the `clear` variant carries a permit
  await deactivateRole(crowi, { permit: preflight.permit, operationId });
  // @ts-expect-error the tombstone names its operation: the operation id is required
  if (preflight.kind === 'clear') await deactivateRole(crowi, { permit: preflight.permit });
}

// Case: rejects a role removal cas without an opaque manager loss assessment while allowing add only cas without one
// Removing a Role needs the assessment; adding one does not.
// @ts-expect-error a remove without an assessment is refused
compareAndSetRoleIds(crowi, { kind: 'remove', operationId, userId, expectedGeneration: 1, roleId });
compareAndSetRoleIds(crowi, { kind: 'add-only', operationId, userId, expectedGeneration: 1, next: [roleId] });
// @ts-expect-error an assessment cannot be built by hand
compareAndSetRoleIds(crowi, { kind: 'remove', operationId, userId, expectedGeneration: 1, roleId, assessment: { userId, roleId, expectedGeneration: 1 } });
export async function removeThroughAssessment(): Promise<void> {
  const assessed = await assessManagerLoss(crowi, { roleId, userId, expectedGeneration: 1 });
  const assessment: ManagerLossAssessment = assessed.assessment;
  await compareAndSetRoleIds(crowi, { kind: 'remove', operationId, userId, expectedGeneration: 1, roleId, assessment });
}

// Case: D-3 の operationId 必須と opaque capability、D-2 の非公開型境界
// Every Role-set compare-and-set names the operation it belongs to, add and remove alike, and the replay of a removal
// hands out the same opaque capability the CAS does.
// @ts-expect-error an add names its operation
compareAndSetRoleIds(crowi, { kind: 'add-only', userId, expectedGeneration: 1, next: [roleId] });
export async function removeWithoutOperation(): Promise<void> {
  const assessed = await assessManagerLoss(crowi, { roleId, userId, expectedGeneration: 1 });
  // @ts-expect-error a removal names its operation
  await compareAndSetRoleIds(crowi, { kind: 'remove', userId, expectedGeneration: 1, roleId, assessment: assessed.assessment });
  const replay = await replayRoleRemoval(crowi, { operationId, userId, roleId, expectedGeneration: 1 });
  if (replay.kind === 'accepted') {
    const accepted: AcceptedActorCas = replay.accepted;
    await removeRoleMembership(crowi, { roleId, accepted });
  }
  // @ts-expect-error a not-replay result carries no capability
  if (replay.kind === 'not-replay') await removeRoleMembership(crowi, { roleId, accepted: replay.accepted });
}
// The audit trail and the external-key write evidence keep their Models private like the authority models.
// @ts-expect-error not exported
import { compileAuthorizationAuditEvent } from './authorization-audit-event';
// @ts-expect-error not exported
import { auditSchema } from './authorization-audit-event';
// @ts-expect-error not exported
import { compileRoleExternalKeyWriteState } from './role-external-key-write-state';
// @ts-expect-error not exported
import { writeStateSchema } from './role-external-key-write-state';
declare const auditEntry: AuthorizationAuditEventEntry;
// @ts-expect-error an audit entry is a plain value with no write method
auditEntry.save();
// @ts-expect-error an audit entry is read-only
auditEntry.kind = 'role.create';

// Case: allows relation writes from accepted replay capabilities and rejects stale and rejected actor cas results
// Relation writers take only a capability minted by the actor CAS; stale and rejected results carry none.
// @ts-expect-error a plain user id and generation is not a capability
addRoleMembership(crowi, { roleId, accepted: { userId, generation: 1 } });
// @ts-expect-error the capability is required
addPageLinkClaim(crowi, { pageId });
export async function relationWritesFromAcceptedResults(): Promise<void> {
  const roles = await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId, userId, expectedGeneration: 0, next: [roleId] });
  // @ts-expect-error the union itself is not a capability
  await addRoleMembership(crowi, { roleId, accepted: roles });
  if (roles.kind === 'accepted') {
    const accepted: AcceptedActorCas = roles.accepted;
    await addRoleMembership(crowi, { roleId, accepted });
    await removeRoleMembership(crowi, { roleId, accepted });
  }
  if (roles.kind === 'stale') {
    // @ts-expect-error a stale result has no capability
    await addRoleMembership(crowi, { roleId, accepted: roles.accepted });
  }
  if (roles.kind === 'rejected') {
    // @ts-expect-error a rejected result has no capability
    await addRoleMembership(crowi, { roleId, accepted: roles.accepted });
  }
  const claims = await compareAndSetClaims(crowi, { userId, expectedGeneration: 0, next: [{ pageId }] });
  if (claims.kind === 'accepted') await addPageLinkClaim(crowi, { pageId, accepted: claims.accepted });
}

// An authoritative snapshot is minted by the state owner alone.
// @ts-expect-error a hand-built snapshot is not authoritative
export const forgedSnapshot: AuthoritativeActorSnapshot = { userId, generation: 1, roleIds: [], claims: [] };

// Case: exposes write-free Page read views while keeping the existing crowi Page model type compatible
// New code gets a read-only Page surface: no generic write, no raw handle, no arbitrary-object property update.
declare const pageModelView: PageModelReadView;
declare const pageView: PageDocumentReadView;
pageModelView.findPageById(pageId);
pageModelView.normalizePath('/x');
// @ts-expect-error no generic update
pageModelView.updateOne({}, {});
// @ts-expect-error no create
pageModelView.create({});
// @ts-expect-error no raw collection handle
void pageModelView.collection;
// @ts-expect-error no arbitrary-object property update
pageModelView.updatePageProperty({}, {});
// @ts-expect-error no generic query
pageModelView.find({});
// @ts-expect-error a document view cannot be saved
pageView.save();
// @ts-expect-error a document view cannot be updated
pageView.updateOne({});
// @ts-expect-error the authorization fields are read-only
pageView.effectiveAccessPolicyId = null;
export const readableFields = [
  pageView.path,
  pageView.effectiveAccessPolicyId,
  pageView.accessGeneration,
  pageView.authorizationPath,
  pageView.accessPolicyTransition,
];

// The existing `crowi.model('Page')` type is unchanged in this phase: it still has its write surface.
const legacyPage = crowi.model('Page');
legacyPage.updateOne({}, {});
legacyPage.updatePageProperty({}, {});
legacyPage.createPage('/x', 'body', null, {} as Parameters<typeof legacyPage.createPage>[3]);
