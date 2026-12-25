'use client';

import * as m from '@paraglide/messages.js';
import { Button } from '@/components/ui/button';
import type { HeldPageAccessOperation, PageAccessOutcome } from '@/lib/page-access-operation-store';
import { usePageAccessOperationRunner } from '@/lib/use-page-access';

interface PageAccessOperationRecoveryProps {
  actorId: string | null;
  pageId: string | null;
  /** Called with the answer to a status check, so the host can follow up on it as on a first answer. */
  onRecheckOutcome?: (entry: HeldPageAccessOperation, outcome: PageAccessOutcome) => void;
}

const statusText = (entry: HeldPageAccessOperation): string => {
  if (entry.inFlight || entry.outcome === null) return m['edit.page_access.held_in_flight']();
  switch (entry.outcome.kind) {
    case 'pending':
      return m['edit.page_access.held_pending']();
    case 'in-progress':
      return m['edit.page_access.held_busy']();
    case 'failed':
      return entry.outcome.code === 'AUTHORIZATION_OPERATION_IN_PROGRESS' ? m['edit.page_access.held_busy']() : m['edit.page_access.held_server_error']();
    default:
      return m['edit.page_access.held_unknown']();
  }
};

/**
 * Q-4: the requests this actor sent for this Page whose outcome is not final, each with a status check that
 * resends it under its own key. It does not wait for the summary or the policy — a Page that now answers 404 still
 * gets its requests checked — and it shows what kind of change each one is, never its bindings.
 */
export function PageAccessOperationRecovery({ actorId, pageId, onRecheckOutcome }: PageAccessOperationRecoveryProps) {
  const runner = usePageAccessOperationRunner({ actorId, pageId, pagePath: '' });
  if (runner.held.length === 0) return null;
  return (
    <section
      className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-800 dark:bg-amber-950/40"
      aria-label={m['edit.page_access.held_title']()}
    >
      <p className="font-medium">{m['edit.page_access.held_title']()}</p>
      <ul className="space-y-2">
        {runner.held.map((entry) => (
          <li key={entry.key} className="flex flex-wrap items-center justify-between gap-2" data-testid="page-access-held-operation">
            <span>
              {entry.method === 'put' ? m['edit.page_access.held_put']() : m['edit.page_access.held_delete']()} — {statusText(entry)}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={entry.inFlight}
              onClick={async () => {
                const result = await runner.recheck(entry.key);
                if (result) onRecheckOutcome?.(result.entry, result.outcome);
              }}
            >
              {m['edit.page_access.held_recheck']()}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
