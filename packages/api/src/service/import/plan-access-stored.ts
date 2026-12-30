/** Whether what was read back after the import is the access the plan describes. */

import { UserPublicStatus } from '@crowi/api-contract';
import type { Level } from './access-types';
import { type ExpectedStoredAccess, type StoredAccessFacts, verifyStoredAccess } from './access-verification';
import { LEVEL_CODES, parseAccessDetails } from './plan-access-codec';
import type { AccessDetails } from './plan-access-types';
import { compareUtf8, importIssue, personUserId } from './plan-allocation';
import type { ImportPlan, PlanIssue, TargetId } from './plan-types';

const LEVEL_OF = new Map(Object.entries(LEVEL_CODES).map(([level, code]) => [code as string, level as Level]));

type Final = Extract<AccessDetails, { stage: 'final' }>;

function expectedStored(plan: ImportPlan, details: Final): ExpectedStoredAccess {
  const everyoneId = plan.target.everyoneId;
  const actors = new Map(details.facts.actors.map((actor) => [actor.userId, { ...actor, roleIds: new Set(actor.roleIds) }]));
  for (const entry of plan.people) {
    if (entry.step.kind !== 'person.create') continue;
    const userId = personUserId(entry);
    actors.set(userId, {
      userId,
      name: entry.step.name,
      status: UserPublicStatus.SUSPENDED,
      generation: 0,
      roleIds: new Set(),
      claimPageIds: [],
    });
  }
  for (const { step } of plan.memberships) {
    const actor = actors.get(step.userId);
    if (!actor) continue;
    actor.roleIds.add(step.roleId);
    actor.generation = Math.max(actor.generation, step.after.generation);
  }

  const roles = [
    ...details.facts.roles,
    ...plan.roles.flatMap(({ step }) =>
      step.kind === 'role.create'
        ? [{ roleId: step.roleId, name: step.displayName, stateRevision: step.stateRevision, membership: 'explicit' as const, protected: false }]
        : [],
    ),
  ];

  const slots = new Map(plan.permissions.value.explicitPolicies.map((policy) => [policy.policyId, policy]));
  const pageByRef = new Map(details.pages.map((page) => [page.page as string, page]));
  const policies = details.policies.map((policy) => {
    const slot = slots.get(policy.policyId);
    const page = slot && pageByRef.get(slot.pageRef);
    if (!slot || !page) throw new Error('import access: a policy without its page');
    return { policyId: policy.policyId, headRevision: slot.headRevision, anchorPageId: page.pageId, bindings: policy.bindings };
  });

  const proofs = new Map(details.proofs.map((proof) => [proof.digest, proof]));
  const seen = new Set<string>();
  const expectedProofs: ExpectedStoredAccess['proofs'][number][] = [];
  const { roleIds, userIds } = details.proofSubjects;
  for (const page of details.pages) {
    const key = `${page.policyId}\0${page.proofDigest}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const proof = proofs.get(page.proofDigest);
    if (!proof) throw new Error('import access: a page without its proof');
    const level = (i: number): Level => LEVEL_OF.get(proof.levels[i]) as Level;
    expectedProofs.push({
      policyId: page.policyId,
      subjects: [
        { userId: null, roleIds: [everyoneId], level: level(0) },
        ...roleIds.map((roleId, i) => ({ userId: null, roleIds: [roleId, everyoneId], level: level(1 + i) })),
        ...userIds.map((userId: TargetId, i) => ({
          userId,
          roleIds: [...(actors.get(userId)?.roleIds ?? []), everyoneId],
          level: level(1 + roleIds.length + i),
        })),
      ],
    });
  }

  return {
    actors: [...actors.values()].map((actor) => ({ ...actor, roleIds: [...actor.roleIds].sort(compareUtf8) })),
    roles,
    policies,
    pages: details.pages.map(({ page, pageId, policyId, own, anchorPageId }) => ({ ref: page, pageId, policyId, own, anchorPageId })),
    proofs: expectedProofs,
  };
}

export function verifyStoredImportAccess(plan: ImportPlan, actual: StoredAccessFacts): { kind: 'matches' } | { kind: 'changed'; issues: PlanIssue[] } {
  const details = parseAccessDetails(plan.permissions.value.details);
  if (details.stage !== 'final') throw new Error('import access: the plan has no final access');
  const result = verifyStoredAccess(expectedStored(plan, details), actual);
  if (result.kind === 'matches') return result;
  return {
    kind: 'changed',
    issues: result.mismatches.map(({ kind, id, field }) => importIssue('target-changed', { field: `${kind}.${field}`, targetIds: [id] })),
  };
}
