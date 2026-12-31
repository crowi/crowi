import type { PageAccessOperationProgress } from '@crowi/api-contract';
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { isRecord } from 'src/models/authorization-model-support';
import { readAuthorizationOperationPrimary, readPrimaryServerTime } from 'src/models/authorization-operation';
import { objectIdHex } from 'src/models/page-access-canonical';
import { isHeldForPerson, type OperationProgress, readOperationProgress } from './authorization-operations';
import { POINTER_OPERATION_COMMANDS } from './pointer-commands';
import { isHierarchyOperationCommand } from './hierarchy-operations';
import { countMarkedPages } from './pointer-operation';

const stageOf = (progress: OperationProgress): NonNullable<PageAccessOperationProgress['stage']> => {
  if (progress.applyStarted !== true) return 'preparing';
  if (progress.domainClosed !== true) return 'writing';
  return progress.strictDone !== true ? 'releasing' : 'finishing';
};

/** Pages released so far: none until the domain closes, so markers given back by a refusal never count as progress. */
async function countsOf(crowi: Crowi, operationId: Types.ObjectId, progress: OperationProgress): Promise<{ done: number; total: number } | null> {
  const total = progress.markedCount;
  if (typeof total !== 'number') return null;
  if (progress.domainClosed !== true) return { done: 0, total };
  const remaining = await countMarkedPages(crowi, operationId);
  return { done: Math.min(total, Math.max(0, total - remaining)), total };
}

const isFollowable = (command: string): boolean => (POINTER_OPERATION_COMMANDS as readonly string[]).includes(command) || isHierarchyOperationCommand(command);

/**
 * Where one of the actor's own page policy changes or path operations stands. The actor is checked against the operation rather than
 * against the Page, which cannot be read while the change holds it. Only counts and the ending are answered, never
 * a path, a binding or anything of the Page. `null` for anything that is not one of those of the actor. A
 * failure's `code` is the stored one, for the route to turn into a public code.
 */
export async function readPageAccessOperationProgress(
  crowi: Crowi,
  input: { operationId: Types.ObjectId; actorId: Types.ObjectId },
): Promise<PageAccessOperationProgress | null> {
  const operation = await readAuthorizationOperationPrimary(crowi, input.operationId);
  if (!operation || operation.kind !== 'page-transition' || !isFollowable(operation.command) || operation.actorKey !== objectIdHex(input.actorId)) {
    return null;
  }
  const progress = readOperationProgress(operation);
  const counts = await countsOf(crowi, operation._id, progress);
  const base = { operationId: objectIdHex(operation._id), done: counts?.done ?? null, total: counts?.total ?? null };
  const result = isRecord(operation.result) ? operation.result : {};
  if (operation.state === 'succeeded') {
    return { ...base, state: result.kind === 'applied-then-superseded' ? 'applied-then-superseded' : 'applied', stage: null, code: null };
  }
  if (operation.state === 'failed') {
    const failure = isRecord(result.failure) ? result.failure : {};
    return { ...base, state: 'failed', stage: null, code: typeof failure.code === 'string' ? failure.code : 'unspecified' };
  }
  const stage = stageOf(progress);
  if (isHeldForPerson(operation)) return { ...base, state: 'needs-recovery', stage, code: null };
  const now = await readPrimaryServerTime(crowi);
  const expired = !operation.lease || operation.lease.until.getTime() <= now.getTime();
  return { ...base, state: expired ? 'waiting' : 'running', stage, code: null };
}
