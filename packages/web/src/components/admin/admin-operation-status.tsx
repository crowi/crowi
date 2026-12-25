'use client';

import * as m from '@paraglide/messages.js';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { errorMessage } from '@/lib/error-message';
import type { AdminAuthorizationRequest, AdminMutationOutcome, useAdminOperationRunner } from '@/lib/use-admin-access';

/**
 * How one admin authorization request ended, in the words the operator needs: finished, applied but waiting
 * for its invalidation (with the operation id and a status check that resends the same request), still
 * running, or refused. A refusal that arrives without details is a replayed refusal — the screen has re-read
 * what it concerns, and says so.
 */
export function AdminOperationStatus({
  outcome,
  onRecheck,
  busy,
  testId = 'admin-operation-status',
}: {
  outcome: AdminMutationOutcome | null;
  /** Given only while the request's key is held: its outcome is not final, and a status check resends it. */
  onRecheck?: () => void;
  busy?: boolean;
  testId?: string;
}) {
  if (!outcome) return null;
  const recheck = onRecheck && (
    <Button type="button" size="sm" variant="outline" onClick={onRecheck} disabled={busy}>
      {m['admin.authorization.recheck']()}
    </Button>
  );
  switch (outcome.kind) {
    case 'succeeded':
      return (
        <Alert>
          <AlertDescription data-testid={testId}>{m['admin.authorization.status_succeeded']()}</AlertDescription>
        </Alert>
      );
    case 'pending':
    case 'in-progress':
      return (
        <Alert>
          <AlertDescription data-testid={testId} className="space-y-2">
            <p>
              {outcome.kind === 'pending'
                ? m['admin.authorization.status_pending']({ operationId: outcome.operationId })
                : m['admin.authorization.status_in_progress']({ operationId: outcome.operationId ?? '' })}
            </p>
            {recheck}
          </AlertDescription>
        </Alert>
      );
    case 'failed':
      return (
        <Alert variant="destructive">
          <AlertDescription data-testid={testId} className="space-y-1">
            <p>
              {outcome.code === 'AUTHORIZATION_OPERATION_IN_PROGRESS'
                ? m['admin.authorization.status_blocked_by_pending']()
                : errorMessage(outcome.code, m['errors.unknown']())}
            </p>
            {outcome.codeOnly && <p className="text-xs">{m['admin.authorization.status_reloaded']()}</p>}
            {recheck}
          </AlertDescription>
        </Alert>
      );
    case 'unknown':
      return (
        <Alert variant="destructive">
          <AlertDescription data-testid={testId} className="space-y-2">
            <p>{m['admin.authorization.status_unknown']()}</p>
            {recheck}
          </AlertDescription>
        </Alert>
      );
  }
}

/**
 * The latest outcome, then every other request still held: each keeps its own status check, so a later
 * request's outcome never hides one that has not finished. A status check's answer goes to `onRecheckOutcome`
 * with the request it resent, so the screen follows up on it (a confirmation to ask for, a re-read) exactly as
 * it does on a first answer.
 */
export function AdminOperationPanel({
  runner,
  onRecheckOutcome,
}: {
  runner: ReturnType<typeof useAdminOperationRunner>;
  onRecheckOutcome?: (request: AdminAuthorizationRequest, outcome: AdminMutationOutcome) => void | Promise<void>;
}) {
  const heldKeys = new Set(runner.held.map((entry) => entry.key));
  const others = runner.held.filter((entry) => entry.key !== runner.latestKey && entry.outcome !== null);
  const latestKey = runner.latestKey;
  const recheck = async (key: string) => {
    const result = await runner.recheck(key);
    if (result && onRecheckOutcome) await onRecheckOutcome(result.request, result.outcome);
  };
  // The follow-up handles its own failures; this only keeps a slip from escaping the click handler.
  const recheckFromClick = (key: string) => () => void recheck(key).catch(() => undefined);
  return (
    <>
      <AdminOperationStatus
        outcome={runner.outcome}
        onRecheck={latestKey && heldKeys.has(latestKey) ? recheckFromClick(latestKey) : undefined}
        busy={runner.isPending}
      />
      {others.length > 0 && (
        <section className="space-y-2" aria-label={m['admin.authorization.held_heading']()}>
          {others.map((entry) => (
            <AdminOperationStatus
              key={entry.key}
              outcome={entry.outcome}
              onRecheck={recheckFromClick(entry.key)}
              busy={runner.isPending}
              testId="admin-held-operation"
            />
          ))}
        </section>
      )}
    </>
  );
}
