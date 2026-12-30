import type { CanonicalPageAccessBinding } from 'src/models/page-access-canonical';
import { maxLevel, type PagePermissionLevel } from 'src/models/page-permission-level';

/** The facts about one actor that decide a level under a policy's bindings. Every ID is a lowercase ObjectId hex. */
export interface BindingActor {
  /**
   * The actor's user ID. `null` is only for a hypothetical subject that names no real User (one holding `everyone`
   * alone): no exact user binding matches it, so passing it for a real User would ignore a binding that denies them.
   */
  readonly userId: string | null;
  /** Active Role IDs the actor holds, including the `everyone` Role. */
  readonly roleIds: ReadonlySet<string>;
  /** IDs of the Pages the actor has claimed through a link. */
  readonly claimPageIds: ReadonlySet<string>;
}

/**
 * The actor's effective level under one policy: an exact user binding replaces everything, else the maximum
 * over their Roles, `everyone` and, for a claimed Page, `linkClaimant`. `pageId` is null for a structural
 * evaluation, which never includes a claim.
 */
export function evaluateBindingLevel(actor: BindingActor, bindings: readonly CanonicalPageAccessBinding[], pageId: string | null): PagePermissionLevel {
  let max: PagePermissionLevel = 'none';
  let exact: PagePermissionLevel | null = null;
  for (const binding of bindings) {
    if (binding.principalType === 'role') {
      if (actor.roleIds.has(binding.principalId)) max = maxLevel(max, binding.level);
    } else if (binding.principalType === 'linkClaimant') {
      if (pageId !== null && actor.claimPageIds.has(pageId)) max = maxLevel(max, binding.level);
    } else if (binding.principalId === actor.userId) {
      exact = binding.level;
    }
  }
  return exact ?? max;
}
