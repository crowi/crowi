import type { AccessChangeCommand, AccessChangePlan, AccessChangePreview } from '@crowi/api-contract';
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { readAccessChangePlanByCreationKey } from 'src/models/access-change-plan';
import { readPrimaryServerTime } from 'src/models/authorization-operation';
import { newRestoreCheckBudget } from './access-change-execution';
import { withImpactEvaluationSlot } from './access-change-impact';
import { type AccessChangePrincipal, AccessChangeRefusal, previewAccessChange, projectAccessChangePlan, proposeAccessChange } from './access-change-plans';
import { compareRestoreReceipt, deriveRestoreCommand, type RestoreSource, restoreUnavailableReason } from './access-change-restore';

const incomplete = (limit: 'pages' | 'deadline' | 'unstable' | 'evidenceBytes') =>
  new AccessChangeRefusal('IMPACT_INCOMPLETE', { blockers: [{ code: 'IMPACT_INCOMPLETE', limit }] });

/** A resent key returns the stored plan before the operation or the present is read at all. */
export async function resolvePolicyRestoreReplay(
  crowi: Crowi,
  principal: AccessChangePrincipal,
  operationId: string,
  creationKey: string,
): Promise<{ kind: 'replay'; plan: AccessChangePlan } | { kind: 'continue' } | AccessChangeRefusal> {
  const existing = await readAccessChangePlanByCreationKey(crowi, { proposerId: principal.userId, creationKey });
  if (!existing) return { kind: 'continue' };
  if (existing.restoreOfOperationId !== operationId) return new AccessChangeRefusal('IDEMPOTENCY_KEY_CONFLICT', { creationKey });
  const plan = await projectAccessChangePlan(crowi, principal, existing, { now: await readPrimaryServerTime(crowi), replay: true });
  return plan instanceof AccessChangeRefusal ? plan : { kind: 'replay', plan };
}

/** The reverse command, or the refusal that explains why there is none; holds the evaluation slot while it reads. */
async function deriveUnderSlot(crowi: Crowi, principal: AccessChangePrincipal, source: RestoreSource): Promise<AccessChangeCommand | AccessChangeRefusal> {
  const held = await withImpactEvaluationSlot(async (): Promise<{ outcome: AccessChangeCommand | AccessChangeRefusal }> => {
    const outcome = await derive();
    return { outcome };
  });
  if (!('outcome' in held)) return new AccessChangeRefusal('IMPACT_BUSY');
  return held.outcome;

  async function derive(): Promise<AccessChangeCommand | AccessChangeRefusal> {
    const unavailable = restoreUnavailableReason(source.receipt);
    if (unavailable) return new AccessChangeRefusal('RESTORE_UNAVAILABLE', { blockers: [{ reason: unavailable }] });
    const budget = newRestoreCheckBudget();
    const compared = await compareRestoreReceipt(crowi, source.receipt, budget, { actorId: principal.userId as Types.ObjectId });
    if (compared.kind === 'conflict') return new AccessChangeRefusal('RESTORE_CONFLICT', { blockers: compared.blockers });
    if (compared.kind === 'incomplete') return incomplete(compared.limit);
    const derived = await deriveRestoreCommand(crowi, source, budget);
    if (derived.kind === 'snapshot-missing') return new AccessChangeRefusal('RESTORE_UNAVAILABLE', { blockers: [{ reason: 'snapshot-missing' }] });
    if (derived.kind === 'incomplete') return incomplete(derived.limit);
    return derived.command;
  }
}

export async function previewPolicyRestore(
  crowi: Crowi,
  principal: AccessChangePrincipal,
  source: RestoreSource,
): Promise<AccessChangePreview | AccessChangeRefusal> {
  const command = await deriveUnderSlot(crowi, principal, source);
  if (command instanceof AccessChangeRefusal) return command;
  return previewAccessChange(crowi, principal, { command });
}

export async function createPolicyRestorePlan(
  crowi: Crowi,
  principal: AccessChangePrincipal,
  source: RestoreSource,
  creationKey: string,
): Promise<AccessChangePlan | AccessChangeRefusal> {
  const command = await deriveUnderSlot(crowi, principal, source);
  if (command instanceof AccessChangeRefusal) return command;
  return proposeAccessChange(crowi, principal, { command }, creationKey, { restoreOfOperationId: source.operationId });
}
