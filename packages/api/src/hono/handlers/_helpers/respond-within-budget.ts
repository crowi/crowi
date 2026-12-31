/**
 * Answer a long page policy change or move before it has finished, for a caller that asked for it (`Prefer:
 * respond-async`). The budget starts when the change is accepted: everything refused before that keeps its own
 * answer however long it takes. A change that outlives the budget keeps running, tracked so shutdown drains it, and
 * its progress is read separately.
 */
import type Crowi from 'src/crowi';
import { createLogger } from 'src/util/logger';

export const PAGE_ACCESS_RESPONSE_BUDGET_MS = 2000;

/** The `Prefer` header's `respond-async` token (RFC 7240), among any others. */
export const prefersAsyncResponse = (prefer: string | undefined): boolean =>
  (prefer ?? '').split(',').some((token) => token.split(';')[0].trim().toLowerCase() === 'respond-async');

export type WaitedResponse<T> =
  /** `operationId` is set when the change was accepted during this request. */
  { kind: 'done'; result: T; operationId: string | null } | { kind: 'deferred'; operationId: string };

export async function respondWithinBudget<T>(
  crowi: Crowi,
  input: { prefersAsync: boolean; budgetMs?: number; run: (onAccepted: (operationId: string) => void) => Promise<T> },
): Promise<WaitedResponse<T>> {
  let operationId: string | null = null;
  let elapse: () => void = () => undefined;
  const elapsed = new Promise<'elapsed'>((resolve) => {
    elapse = () => resolve('elapsed');
  });
  let timer: NodeJS.Timeout | undefined;
  const running = input.run((accepted) => {
    operationId = accepted;
    if (!input.prefersAsync) return;
    timer = setTimeout(elapse, input.budgetMs ?? PAGE_ACCESS_RESPONSE_BUDGET_MS);
    timer.unref();
  });
  try {
    const first = await Promise.race([running.then((result) => ({ result })), elapsed]);
    if (first !== 'elapsed') return { kind: 'done', result: first.result, operationId };
  } finally {
    clearTimeout(timer);
  }
  const accepted = operationId as unknown as string;
  // `trackSideEffect` does not handle a rejection, and an unhandled one ends the process: only the handled promise goes to it.
  crowi.trackSideEffect(
    running.catch((err: unknown) => {
      createLogger('crowi:hono:handlers:page-access').warn('an accepted change failed after it was answered', {
        errorName: err instanceof Error ? err.name : 'unknown',
        operationId: accepted,
      });
    }),
  );
  return { kind: 'deferred', operationId: accepted };
}
