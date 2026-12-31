/**
 * The one background pass that continues a person's page policy change or path operation (rename, move, trash,
 * restore, hard delete) when nobody resends it: a process that stopped mid-way, or work left unfinished by a search or
 * notification failure, would otherwise wait for the same key or an admin's sweep, with its Pages unreadable and the
 * gate held against every new Page. Only what was accepted is run, by its own resumer with
 * its own authorization checks; the reclaim is one conditional update, so replicas never run an operation twice.
 */
import { randomBytes } from 'node:crypto';
import type Crowi from 'src/crowi';
import { readExecutingAccessChangePlans } from 'src/models/access-change-plan';
import {
  AUTHORIZATION_OPERATION_LEASE_MS,
  type AuthorizationOperationDocument,
  findExpiredPendingOperations,
  readAuthorizationOperationPrimary,
  readPrimaryServerTime,
} from 'src/models/authorization-operation';
import { objectIdHex } from 'src/models/page-access-canonical';
import { createLogger } from 'src/util/logger';
import { readRequestAuthority } from '../page-authorization-evaluator';
import { readExecutionOperation, settlePlanFromOperation } from './access-change-execution';
import { createAdminAuthorizationDispatcher } from './admin-operations';
import { type AuthorizationOperationDispatcher, isHeldForPerson, readOperationProgress, reclaimAuthorizationOperation } from './authorization-operations';
import { finishHierarchyOperation, isHierarchyOperationCommand } from './hierarchy-operations';
import { POINTER_OPERATION_COMMANDS } from './pointer-commands';

export const PAGE_POLICY_RESUME_INTERVAL_MS = 2 * AUTHORIZATION_OPERATION_LEASE_MS;
const BATCH = 100;

const logger = () => createLogger('crowi:authorization:page-policy-resume');
const errorNameOf = (err: unknown): string => (err instanceof Error ? err.name : 'unknown');

/**
 * A page policy change moving pointers, or a path operation, that nothing but this pass would continue. User page operations carry
 * another command and are the rollout's. One held for a person or a repair is theirs, and a plan operation whose
 * impact could not be evaluated waits for its approver's retry: evaluating it again here would only run its
 * window out.
 */
const isResumable = (operation: AuthorizationOperationDocument): boolean =>
  operation.kind === 'page-transition' &&
  ((POINTER_OPERATION_COMMANDS as readonly string[]).includes(operation.command) || isHierarchyOperationCommand(operation.command)) &&
  !isHeldForPerson(operation) &&
  readOperationProgress(operation).planValidation?.code !== 'evaluation-unavailable';

/**
 * A plan is settled by the run that ends its operation; a process stopped between the two leaves it executing, and
 * nothing else looks at an ended operation.
 */
async function settleEndedPlans(crowi: Crowi, stopped: () => boolean): Promise<void> {
  let after: Parameters<typeof readExecutingAccessChangePlans>[1]['after'] = null;
  let page: Awaited<ReturnType<typeof readExecutingAccessChangePlans>>;
  do {
    page = await readExecutingAccessChangePlans(crowi, { after, limit: BATCH });
    for (const plan of page) {
      if (stopped()) return;
      try {
        const operation = await readExecutionOperation(crowi, plan);
        if (operation && operation.state !== 'pending') await settlePlanFromOperation(crowi, operation._id);
      } catch (err) {
        logger().warn('an ended plan could not be settled', { errorName: errorNameOf(err), planId: objectIdHex(plan._id) });
      }
    }
    after = page.at(-1)?._id ?? null;
  } while (page.length === BATCH && !stopped());
}

export async function runPagePolicyResumeTick(
  crowi: Crowi,
  options: { dispatcher?: AuthorizationOperationDispatcher; stopped?: () => boolean } = {},
): Promise<{ resumed: number }> {
  const stopped = options.stopped ?? (() => false);
  let resumed = 0;
  if (stopped() || readRequestAuthority(crowi).mode !== 'model') return { resumed };
  const dispatcher = options.dispatcher ?? createAdminAuthorizationDispatcher(crowi);
  const now = await readPrimaryServerTime(crowi);
  const owner = `page-policy-resume:${randomBytes(8).toString('hex')}`;
  let after: Awaited<ReturnType<typeof findExpiredPendingOperations>>['next'] = null;
  do {
    const page: Awaited<ReturnType<typeof findExpiredPendingOperations>> = await findExpiredPendingOperations(crowi, { after, limit: BATCH, now });
    for (const operation of page.items) {
      if (stopped()) return { resumed };
      if (!isResumable(operation)) continue;
      try {
        const reclaimed = await reclaimAuthorizationOperation(crowi, operation._id, owner);
        // Judged again on the row as reclaimed: it may have changed since it was listed.
        if (reclaimed.kind !== 'ok' || !isResumable(reclaimed.operation)) continue;
        await dispatcher.dispatch(reclaimed.operation, reclaimed.token);
        resumed += 1;
        if (isHierarchyOperationCommand(reclaimed.operation.command)) {
          const ended = await readAuthorizationOperationPrimary(crowi, operation._id);
          if (ended) await finishHierarchyOperation(crowi, ended);
        }
      } catch (err) {
        logger().warn('an accepted operation could not be continued', { errorName: errorNameOf(err), operationId: objectIdHex(operation._id) });
      }
    }
    after = page.next;
  } while (after && !stopped());
  if (!stopped()) await settleEndedPlans(crowi, stopped);
  return { resumed };
}

/**
 * Run a pass every interval, the next one only once the last has ended. After `shutdown` no pass starts, and a
 * running one takes no further operation. A pass is not tracked as a side effect: one that never ends would keep
 * the shutdown drain from ending.
 */
export function startPagePolicyResumeTimer(crowi: Crowi): { shutdown(): Promise<void> } {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const run = async (): Promise<void> => {
    try {
      await runPagePolicyResumeTick(crowi, { stopped: () => stopped });
    } catch (err) {
      logger().warn('page policy resume pass failed', { errorName: errorNameOf(err) });
    }
    schedule();
  };
  const schedule = (): void => {
    if (stopped) return;
    timer = setTimeout(() => void run(), PAGE_POLICY_RESUME_INTERVAL_MS);
    timer.unref();
  };
  schedule();
  return {
    async shutdown() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
