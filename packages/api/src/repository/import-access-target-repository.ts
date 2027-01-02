/**
 * The read-only facts about the target wiki's authorization that the data import's access plan computes from. A value
 * that cannot be understood stops the read with `ImportPlanError` instead of being left out. The reads are not a
 * snapshot: the caller stops every other writer first, and drops whatever it received when a read throws.
 */
import type { AccessActorFact, AccessPolicyFact, AccessRoleFact } from 'src/service/import/access-types';
import type { TargetId } from 'src/service/import/plan-types';

export type ExistingAccessPage = Readonly<{
  pageId: TargetId;
  path: string;
  status: null | 'published' | 'deleted' | 'wip' | 'deprecated' | 'draft';
  creatorId: TargetId | null;
  /** On a Page that follows the default: the user who manages it whatever the default says. */
  homeOwnerId?: TargetId;
}>;

export interface ImportAccessTargetReader {
  /** Every user that is not deleted, in id order. */
  readAccessActors(): AsyncIterable<AccessActorFact>;
  /** Every active Role, `everyone` included, in id order. */
  readAccessRoles(): AsyncIterable<AccessRoleFact>;
  /** Every user id whose authorization state holds the Role, whatever became of the user or the Role. */
  scanRoleWitnessStateUserIds(roleId: TargetId): AsyncIterable<TargetId>;
  readAccessPolicy(policyId: TargetId): Promise<AccessPolicyFact>;
  /** The Pages the policy decides (for the root, those that follow the default too), redirect stubs and Pages mid-move left out, in no particular order. */
  scanAccessScopePages(policyId: TargetId): AsyncIterable<ExistingAccessPage>;
}
