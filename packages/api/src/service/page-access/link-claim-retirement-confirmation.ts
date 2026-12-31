/**
 * The confirmation a page policy change asks for before it takes link access away: people who joined through a shared
 * link lose it, and shared links of the re-pointed Pages stop working. It runs once, when a new change is accepted, and
 * only reads; the count states who is in by link at that moment, never what the change will remove.
 */
import type { LinkClaimRetirementConfirmation } from '@crowi/api-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { AuthorizationReadBudgetExceededError, canonicalJson, isRecord, SnapshotIntegrityError, sha256Hex } from 'src/models/authorization-model-support';
import { type CanonicalPageAccessBinding, isLowercaseObjectIdHex, objectIdHex } from 'src/models/page-access-canonical';
import { type PolicySnapshotHead, readCurrentPolicy } from 'src/models/page-access-policy';
import { capturePageLinkSharePresence } from 'src/models/page-link-share';
import { captureConfirmedLinkClaimantIds } from 'src/models/user-authorization-state';
import { AuthorizationUnstableError } from '../page-authorization';
import {
  CAPTURE_BATCH_SIZE,
  type CaptureBudget,
  capturePolicyReferences,
  captureRegion,
  captureVerifiedBindings,
  newCaptureBudget,
  sizeOf,
  verifiedBindingsKey,
} from './access-change-capture';
import { IMPACT_DEADLINE_MS, IMPACT_EVIDENCE_BYTES, IMPACT_LIMITS, IMPACT_QUERY_MAX_TIME_MS, linkShareOf } from './access-change-impact';
import { authorizeStructuralPolicy, type RegionMember, type StructuralTarget } from './anchor-resolver';
import { composeStored } from './default-overlay';
import { POINTER_OPERATION_COMMANDS } from './pointer-commands';
import { readIntentBindings, readPointerOperationIntent } from './pointer-operation';
import { policyPointerChange } from './policy-history-sides';

export const LINK_CLAIM_CONFIRMATION_LIMITS = {
  /** Claimant rows read across all batches; a user met in two batches counts twice. */
  claimantRows: 5000,
};

const [PUT_COMMAND, DELETE_COMMAND] = POINTER_OPERATION_COMMANDS;

export type LinkClaimRetirementTarget =
  | { kind: 'pointer'; anchorPageId: Types.ObjectId; anchorPath: string; targetPolicyId: Types.ObjectId; newPolicy: boolean }
  | { kind: 'replace'; policyId: Types.ObjectId };

export type LinkClaimantCount = { claimants: number | null; linkShareRevoked: boolean | null };

const unreadableIntent = (): never => {
  throw new Error('link claim retirement: unreadable page policy intent');
};

/** What a page policy command retires link access from, or `null` when it takes none away. */
export function linkClaimRetirementTargetOf(input: {
  command: string;
  intent: Record<string, unknown>;
  /** The bindings a replacement decides with, when they are not the ones it stores (a "follows the default" publication). */
  decidingBindings?: readonly { principalType: string; level: string }[] | null;
}): LinkClaimRetirementTarget | null {
  const { command, intent } = input;
  if (command !== PUT_COMMAND && command !== DELETE_COMMAND) return null;
  if (intent.mode === 'replace') {
    const bindings = readIntentBindings(intent.bindings);
    const policyId = isRecord(intent.policy) ? intent.policy.policyId : null;
    if (!bindings || !isLowercaseObjectIdHex(policyId)) return unreadableIntent();
    return linkShareOf(input.decidingBindings ?? bindings) === null ? { kind: 'replace', policyId: new Types.ObjectId(policyId) } : null;
  }
  if (intent.mode !== 'install' && intent.mode !== 'remove') return null;
  const pointer = readPointerOperationIntent({ intent, command });
  if (!pointer) return unreadableIntent();
  return {
    kind: 'pointer',
    anchorPageId: pointer.anchorPageId,
    anchorPath: pointer.anchorPath,
    targetPolicyId: pointer.targetPolicyId,
    newPolicy: pointer.publish?.newPolicy === true,
  };
}

export function linkClaimConfirmationDigestOf(input: { kind: 'page-policy' | 'plan-approval'; actorId: string; scope: readonly (string | null)[] }): string {
  return sha256Hex(canonicalJson({ reason: 'link-claims-retired', kind: input.kind, actorId: input.actorId, scope: input.scope }));
}

const uncounted = (target: LinkClaimRetirementTarget): LinkClaimantCount => ({
  claimants: null,
  linkShareRevoked: target.kind === 'replace' ? false : null,
});

const exhausted = (budget: CaptureBudget): boolean => Date.now() >= budget.deadline || budget.remainingBytes < 0;

const chunksOf = <T>(items: readonly T[]): T[][] => {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += CAPTURE_BATCH_SIZE) chunks.push(items.slice(i, i + CAPTURE_BATCH_SIZE));
  return chunks;
};

/** Distinct users holding a confirmed claim on any of the Pages, or `null` when they could not all be read. */
async function countClaimants(crowi: Crowi, pageIds: readonly Types.ObjectId[], budget: CaptureBudget): Promise<number | null> {
  const users = new Set<string>();
  let rows = 0;
  for (const chunk of chunksOf(pageIds)) {
    let after: Types.ObjectId | null = null;
    do {
      if (exhausted(budget)) return null;
      const batch: Awaited<ReturnType<typeof captureConfirmedLinkClaimantIds>> = await captureConfirmedLinkClaimantIds(crowi, {
        pageIds: chunk,
        after,
        limit: CAPTURE_BATCH_SIZE,
        budget,
      });
      budget.remainingBytes -= sizeOf(batch.items);
      rows += batch.items.length;
      if (exhausted(budget) || rows > LINK_CLAIM_CONFIRMATION_LIMITS.claimantRows) return null;
      for (const userId of batch.items) users.add(objectIdHex(userId));
      after = batch.next;
    } while (after);
  }
  return users.size;
}

/** The verified bindings of one head, or `null` when they cannot be read within the budget. */
async function readBindingsOf(crowi: Crowi, head: PolicySnapshotHead, budget: CaptureBudget): Promise<readonly CanonicalPageAccessBinding[] | null> {
  const verified = await captureVerifiedBindings(crowi, { heads: [head], budget });
  if ('incomplete' in verified) return null;
  const read = verified.bindings.get(verifiedBindingsKey(head));
  return read?.kind === 'ok' ? composeStored(crowi, head, read.bindings) : null;
}

async function countForReplacement(crowi: Crowi, target: LinkClaimRetirementTarget & { kind: 'replace' }, budget: CaptureBudget): Promise<LinkClaimantCount> {
  const head = await readCurrentPolicy(crowi, target.policyId, budget);
  const bindings = head ? await readBindingsOf(crowi, head, budget) : null;
  if (!bindings) return uncounted(target);
  // Without a link share now there is nothing to lose, and the Pages following the policy need not be listed.
  if (linkShareOf(bindings) === null) return { claimants: 0, linkShareRevoked: false };
  const references = await capturePolicyReferences(crowi, { policyId: target.policyId, after: null, limit: IMPACT_LIMITS.pages, budget });
  if (references.limitExceeded || references.incomplete) return uncounted(target);
  const claimants = await countClaimants(
    crowi,
    references.items.map((page) => page.pageId),
    budget,
  );
  return claimants === null ? uncounted(target) : { claimants, linkShareRevoked: false };
}

/**
 * Reads the region the operation would mark, judging each batch's new policies as soon as they are verified: a refusal
 * established before the budget runs out wins over the uncounted answer.
 */
async function countForRepointing(
  crowi: Crowi,
  target: LinkClaimRetirementTarget & { kind: 'pointer' },
  actorId: Types.ObjectId,
  budget: CaptureBudget,
): Promise<LinkClaimantCount | 'denied'> {
  const verified = new Map<string, readonly CanonicalPageAccessBinding[]>();
  const seen = new Set<string>();
  let denied = false;
  let undetermined = false;

  const judgeBatch = async (members: readonly RegionMember[]): Promise<'continue' | 'stop'> => {
    const fresh: Types.ObjectId[] = [];
    for (const member of members) {
      if (member.kind !== 'page') continue;
      if (!member.effectiveAccessPolicyId) {
        undetermined = true;
        continue;
      }
      const key = objectIdHex(member.effectiveAccessPolicyId);
      if (seen.has(key)) continue;
      seen.add(key);
      fresh.push(member.effectiveAccessPolicyId);
    }
    // Policies past the bound are not read, but the ones within it can still refuse.
    const room = Math.max(0, IMPACT_LIMITS.policies - (seen.size - fresh.length));
    let cutShort = fresh.length > room;
    const targets: StructuralTarget[] = [];
    try {
      for (const policyId of fresh.slice(0, room)) {
        const head = await readCurrentPolicy(crowi, policyId, budget);
        const bindings = head ? await readBindingsOf(crowi, head, budget) : null;
        if (!head || !bindings) {
          undetermined = true;
          continue;
        }
        verified.set(objectIdHex(policyId), bindings);
        targets.push({ policy: head, bindings });
      }
    } catch (err) {
      if (!(err instanceof AuthorizationReadBudgetExceededError) && !(err instanceof SnapshotIntegrityError)) throw err;
      cutShort = true;
    }
    if (targets.length > 0) {
      if (Date.now() >= budget.deadline) cutShort = true;
      else {
        const decided = await authorizeStructuralPolicy(crowi, { actorId, targets });
        if (decided.kind === 'deny') {
          denied = true;
          return 'stop';
        }
        if (decided.kind === 'unavailable' || Date.now() >= budget.deadline) cutShort = true;
      }
    }
    if (cutShort) undetermined = true;
    return cutShort ? 'stop' : 'continue';
  };

  const region = await captureRegion(crowi, {
    rootPath: target.anchorPath,
    rootPageId: target.anchorPageId,
    after: null,
    limit: IMPACT_LIMITS.pages,
    budget,
    limitRegionQueryTime: true,
    onBatch: judgeBatch,
  });
  if (denied) return 'denied';
  if (undetermined || region.limitExceeded || region.incomplete || exhausted(budget)) return uncounted(target);

  // The same pointer comparison the operation makes against each marker, over the pointer read here.
  const moved = region.items.filter(
    (member) => member.kind === 'page' && policyPointerChange(member.effectiveAccessPolicyId ?? null, target.targetPolicyId ?? null) !== null,
  );
  const movedIds = moved.map((member) => member._id);

  let linkShareRevoked = false;
  for (const chunk of chunksOf(movedIds)) {
    if (exhausted(budget)) return uncounted(target);
    linkShareRevoked = await capturePageLinkSharePresence(crowi, { pageIds: chunk, budget });
    if (linkShareRevoked) break;
  }

  const sharedIds = moved
    .filter((member) => {
      const bindings = member.effectiveAccessPolicyId ? verified.get(objectIdHex(member.effectiveAccessPolicyId)) : undefined;
      return !!bindings && linkShareOf(bindings) !== null;
    })
    .map((member) => member._id);
  const claimants = await countClaimants(crowi, sharedIds, budget);
  return claimants === null ? uncounted(target) : { claimants, linkShareRevoked };
}

/**
 * `'denied'` when the actor is established not to manage a policy the change would move: the change fails on its own, and
 * no count is shown. A count that could not be completed is `null`, never a partial number.
 */
export async function countLinkClaimantsToRetire(
  crowi: Crowi,
  input: { target: LinkClaimRetirementTarget; actorId: Types.ObjectId },
): Promise<LinkClaimantCount | 'denied'> {
  const { target, actorId } = input;
  const budget = newCaptureBudget({
    deadline: Date.now() + IMPACT_DEADLINE_MS,
    maxTimeMS: IMPACT_QUERY_MAX_TIME_MS,
    remainingBytes: IMPACT_EVIDENCE_BYTES,
  });
  try {
    return target.kind === 'replace' ? await countForReplacement(crowi, target, budget) : await countForRepointing(crowi, target, actorId, budget);
  } catch (err) {
    if (err instanceof AuthorizationReadBudgetExceededError || err instanceof SnapshotIntegrityError || err instanceof AuthorizationUnstableError)
      return uncounted(target);
    throw err;
  }
}

/** The warning to answer with, or `null` when the change may go on: confirmed already, or nothing to warn of. */
export async function requireLinkClaimRetirementConfirmation(
  crowi: Crowi,
  input: { target: LinkClaimRetirementTarget; actorId: Types.ObjectId; digest: string; confirmedDigest?: string },
): Promise<LinkClaimRetirementConfirmation | null> {
  if (input.confirmedDigest === input.digest) return null;
  const counted = await countLinkClaimantsToRetire(crowi, { target: input.target, actorId: input.actorId });
  if (counted === 'denied' || (counted.claimants === 0 && counted.linkShareRevoked === false)) return null;
  return { reason: 'link-claims-retired', digest: input.digest, linkClaimantCount: counted.claimants, linkShareRevoked: counted.linkShareRevoked };
}
