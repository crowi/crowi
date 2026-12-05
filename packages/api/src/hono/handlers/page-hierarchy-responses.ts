import { HIERARCHY_CONFLICT_MESSAGES, type HierarchyConflictCode } from '@crowi/api-contract';
import type { Context } from 'hono';
import type { HierarchyCommandOutcome } from 'src/service/page-access/hierarchy-operations';
import type { HierarchyRefusal } from 'src/service/page-access/move-preview';
import { INTERNAL_ERROR_BODY, PAGE_NOT_FOUND_BODY } from './_helpers/errors';

/**
 * The wire answers of a path operation under the activation arm (RFC-0026 E-6 / E-7), shared by the preview and the
 * execute routes so every route maps a refusal, a conflict and an accepted-but-unfinished operation the same way.
 * Bodies carry a fixed code and message only; a confirmation conflict adds exactly its digest (and reason). No body
 * names a Page id, a path, a count, a policy or an operation it was not asked about.
 */

export const PAGE_NOT_GRANTED_BODY = {
  error: { code: 'PAGE_NOT_GRANTED' as const, message: 'Page is not granted for the user' as const },
};

const PAGE_TRANSITION_IN_PROGRESS_BODY = {
  error: { code: 'PAGE_TRANSITION_IN_PROGRESS' as const, message: 'This page is being moved by another operation.' },
};

export const IDEMPOTENCY_KEY_CONFLICT_BODY = {
  error: { code: 'IDEMPOTENCY_KEY_CONFLICT' as const, message: 'This Idempotency-Key was already used for a different request.' },
};

type PlainConflictCode = Exclude<HierarchyConflictCode, 'HIERARCHY_CONFIRMATION_REQUIRED' | 'DESTRUCTIVE_CONFIRMATION_REQUIRED'>;

/** A conflict whose body is its fixed code and message alone. */
export function hierarchyConflictBody<C extends PlainConflictCode>(code: C) {
  return { error: { code, message: HIERARCHY_CONFLICT_MESSAGES[code] as (typeof HIERARCHY_CONFLICT_MESSAGES)[C] } };
}

/** A confirmation conflict: its fixed code and message, and the digest (and reason) the current preview asks for. */
function confirmationBody(
  code: 'HIERARCHY_CONFIRMATION_REQUIRED' | 'DESTRUCTIVE_CONFIRMATION_REQUIRED',
  details: { digest: string; reason?: string },
): { error: { code: string; message: string; details: { digest: string; reason?: string } } } {
  return { error: { code, message: HIERARCHY_CONFLICT_MESSAGES[code], details } };
}

export const hierarchyPendingBody = (operationId: string) => ({ outcome: 'pending' as const, operationId });

export type HierarchyHttpAnswer =
  | { status: 202; body: ReturnType<typeof hierarchyPendingBody> }
  | { status: 400; body: unknown }
  | { status: 403 | 404 | 500 }
  | { status: 409; body: unknown };

/** A refusal before any operation existed. */
export function answerRefusal(refusal: HierarchyRefusal): HierarchyHttpAnswer {
  switch (refusal.status) {
    case 400:
      return { status: 400, body: refusal.body };
    case 403:
    case 404:
      return { status: refusal.status };
    case 409:
      return {
        status: 409,
        body: refusal.code === 'PAGE_TRANSITION_IN_PROGRESS' ? PAGE_TRANSITION_IN_PROGRESS_BODY : hierarchyConflictBody(refusal.code),
      };
  }
}

/**
 * The failure an operation ended with under the gate, by its stored code. A confirmation the first answer can name
 * (its digest and reason) is returned with them; a replay cannot, and answers that the preview is stale instead.
 */
export function answerFailure(code: string, details: { digest?: string; reason?: string } | null): HierarchyHttpAnswer {
  switch (code) {
    case 'page-hidden':
      return { status: 404 };
    case 'structural-forbidden':
      return { status: 403 };
    case 'policy-unusable':
      return { status: 409, body: hierarchyConflictBody('POLICY_UNUSABLE') };
    case 'policy-in-use':
      return { status: 409, body: hierarchyConflictBody('POLICY_IN_USE') };
    case 'root-page-follows-default':
      return { status: 409, body: hierarchyConflictBody('ROOT_PAGE_FOLLOWS_DEFAULT') };
    case 'busy':
      return { status: 409, body: hierarchyConflictBody('AUTHORIZATION_OPERATION_IN_PROGRESS') };
    case 'destructive-confirmation-required':
      return details?.digest && details.reason
        ? { status: 409, body: confirmationBody('DESTRUCTIVE_CONFIRMATION_REQUIRED', { digest: details.digest, reason: details.reason }) }
        : { status: 409, body: hierarchyConflictBody('PREVIEW_STALE') };
    case 'preview-stale':
    case 'policy-revision-stale':
    case 'policy-snapshot-conflict':
    case 'validation-error':
      return { status: 409, body: hierarchyConflictBody('PREVIEW_STALE') };
    default:
      return { status: 409, body: PAGE_TRANSITION_IN_PROGRESS_BODY };
  }
}

/** Every outcome except a completed one, which the route answers itself with the current Page. */
export function answerOutcome(outcome: Exclude<HierarchyCommandOutcome, { kind: 'completed' }>): HierarchyHttpAnswer {
  switch (outcome.kind) {
    case 'pending':
      return { status: 202, body: hierarchyPendingBody(outcome.operationId) };
    case 'refused':
      return answerRefusal(outcome.refusal);
    case 'confirmation':
      return {
        status: 409,
        body:
          outcome.code === 'HIERARCHY_CONFIRMATION_REQUIRED' || outcome.code === 'DESTRUCTIVE_CONFIRMATION_REQUIRED'
            ? confirmationBody(outcome.code, {
                digest: outcome.digest ?? '',
                ...(outcome.code === 'DESTRUCTIVE_CONFIRMATION_REQUIRED' ? { reason: outcome.reason ?? 'no-actionable-manager' } : {}),
              })
            : hierarchyConflictBody(outcome.code),
      };
    case 'failed':
      return answerFailure(outcome.code, outcome.details);
    case 'idempotency-conflict':
      return { status: 409, body: IDEMPOTENCY_KEY_CONFLICT_BODY };
  }
}

/**
 * Send an answer. The route's declared responses cover every status this can produce for that route (the table of
 * E-7); the bodies are the fixed shapes above, so the dynamic status is cast once here instead of at every call.
 */
export function sendHierarchyAnswer(c: Context, answer: HierarchyHttpAnswer): Response {
  switch (answer.status) {
    case 202:
      return c.json(answer.body, 202);
    case 400:
      return c.json(answer.body as never, 400);
    case 403:
      return c.json(PAGE_NOT_GRANTED_BODY, 403);
    case 404:
      return c.json(PAGE_NOT_FOUND_BODY, 404);
    case 409:
      return c.json(answer.body as never, 409);
    case 500:
      return c.json(INTERNAL_ERROR_BODY, 500);
  }
}
