'use client';

import type { PageAccessOperationProgress } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { getPageAccessOperationStore, type HeldPageAccessOperation, type PageAccessOutcome, trackedOperationId } from '@/lib/page-access-operation-store';
import { forgetRunningPageAccessOperation, readRunningPageAccessOperations } from '@/lib/page-access-running-operations';
import {
  invalidateAfterPageAccessChange,
  isEndedPageAccessProgress,
  usePageAccessOperationProgress,
  usePageAccessOperationRunner,
  useRunningPageAccessOperations,
} from '@/lib/use-page-access';

interface PageAccessOperationRecoveryProps {
  actorId: string | null;
  pageId: string | null;
  /** Called with the answer to a status check, so the host can follow up on it as on a first answer. */
  onRecheckOutcome?: (entry: HeldPageAccessOperation, outcome: PageAccessOutcome) => void;
  /** Called once a running change's progress says it ended; `entry` is null for one remembered from before a reload. */
  onRunningFinished?: (entry: HeldPageAccessOperation | null, outcome: PageAccessOutcome) => void;
}

const heldText = (entry: HeldPageAccessOperation): string => {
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

/** A change that has not ended, as its progress says. */
export function pageAccessProgressText(progress: Pick<PageAccessOperationProgress, 'state' | 'done' | 'total'>): string {
  const head =
    progress.state === 'waiting'
      ? m['edit.page_access.held_waiting']()
      : progress.state === 'needs-recovery'
        ? m['edit.page_access.held_needs_recovery']()
        : m['edit.page_access.held_running']();
  return progress.done === null || progress.total === null
    ? head
    : `${head} ${m['edit.page_access.held_progress']({ done: progress.done, total: progress.total })}`;
}

/**
 * The line of one change. An ended progress is stated too: the row is drawn once with it before the effect below takes
 * the row away, and a held entry's own outcome still says `running` then.
 */
export function operationStatusText(entry: HeldPageAccessOperation | null, progress: PageAccessOperationProgress | null | undefined): string {
  if (!entry?.inFlight && progress) return isEndedPageAccessProgress(progress) ? m['edit.page_access.held_finished']() : pageAccessProgressText(progress);
  if (!entry || (entry.outcome?.kind === 'running' && progress === undefined && !entry.inFlight)) return m['edit.page_access.held_running']();
  return heldText(entry);
}

/** What the end of a running change means to the panel: as the first answer would have said it. */
const endOf = (progress: PageAccessOperationProgress): PageAccessOutcome =>
  progress.state === 'failed' ? { kind: 'failed', status: 409, code: progress.code ?? 'CONFLICT', codeOnly: true } : { kind: 'succeeded', body: {} as never };

/**
 * One change not known to have ended: held for this session (`entry`) or remembered from before a reload. A running
 * one is followed by its progress, and ends here.
 */
function OperationRow({
  entry,
  operationId,
  onRecheck,
  onRunningFinished,
}: {
  entry: HeldPageAccessOperation | null;
  operationId: string | null;
  onRecheck: (() => void) | null;
  onRunningFinished?: PageAccessOperationRecoveryProps['onRunningFinished'];
}) {
  const client = useQueryClient();
  const { data: progress } = usePageAccessOperationProgress(operationId);

  useEffect(() => {
    if (operationId === null) return;
    // Not the reader's (or gone): only the remembered record goes; a held request can still be resent.
    if (progress === null) {
      forgetRunningPageAccessOperation(operationId);
      return;
    }
    if (!progress || !isEndedPageAccessProgress(progress)) return;
    const store = getPageAccessOperationStore(client);
    // Another view of the same change may have ended it already.
    const open = (entry && store.get(entry.key)) || readRunningPageAccessOperations().some((record) => record.operationId === operationId);
    if (!open) return;
    if (entry) store.release(entry.key);
    // A failed change releases its Pages too. A host that follows the end up itself reads again without dropping its edit.
    if (progress.state !== 'failed' || !onRunningFinished) invalidateAfterPageAccessChange(client);
    forgetRunningPageAccessOperation(operationId);
    onRunningFinished?.(entry, endOf(progress));
  }, [client, entry, onRunningFinished, operationId, progress]);

  const followed = !entry?.inFlight && progress && !isEndedPageAccessProgress(progress) ? progress : null;
  const label = entry ? (entry.method === 'put' ? m['edit.page_access.held_put']() : m['edit.page_access.held_delete']()) : m['edit.page_access.held_change']();
  const text = operationStatusText(entry, progress);
  return (
    <li className="flex flex-wrap items-center justify-between gap-2" data-testid="page-access-held-operation">
      <span>
        {label} — {text}
      </span>
      {entry && onRecheck && followed?.state !== 'running' && (
        <Button type="button" size="sm" variant="outline" disabled={entry.inFlight} onClick={onRecheck}>
          {m['edit.page_access.held_recheck']()}
        </Button>
      )}
    </li>
  );
}

/**
 * Q-4: the requests this actor sent for this Page whose outcome is not final. A running change shows its progress;
 * any other has a status check that resends it under its own key. It does not wait for the summary or the policy — a
 * Page that now answers 404 still gets its requests checked — and it shows what kind of change each one is, never its
 * bindings.
 */
export function PageAccessOperationRecovery({ actorId, pageId, onRecheckOutcome, onRunningFinished }: PageAccessOperationRecoveryProps) {
  const runner = usePageAccessOperationRunner({ actorId, pageId, pagePath: '' });
  const records = useRunningPageAccessOperations(actorId);
  const heldIds = new Set(runner.held.map((entry) => trackedOperationId(entry.outcome)));
  const remembered = records.filter((record) => record.pageId === pageId && !heldIds.has(record.operationId));
  if (runner.held.length === 0 && remembered.length === 0) return null;
  return (
    <section
      className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-800 dark:bg-amber-950/40"
      aria-label={m['edit.page_access.held_title']()}
    >
      <p className="font-medium">{m['edit.page_access.held_title']()}</p>
      <ul className="space-y-2" aria-live="polite">
        {runner.held.map((entry) => (
          <OperationRow
            key={entry.key}
            entry={entry}
            operationId={trackedOperationId(entry.outcome)}
            onRunningFinished={onRunningFinished}
            onRecheck={async () => {
              const result = await runner.recheck(entry.key);
              if (result) onRecheckOutcome?.(result.entry, result.outcome);
            }}
          />
        ))}
        {remembered.map((record) => (
          <OperationRow key={record.operationId} entry={null} operationId={record.operationId} onRunningFinished={onRunningFinished} onRecheck={null} />
        ))}
      </ul>
    </section>
  );
}
