'use client';

import type { PageAccessOperationProgress } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { useQueryClient } from '@tanstack/react-query';
import { AlertCircle, Info } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { notify } from '@/lib/notify';
import {
  forgetRunningPageAccessOperation,
  isMoveFollowedHere,
  moveConcernsPath,
  type RunningPageAccessOperation,
  readRunningPageAccessOperations,
  subscribeRunningPageAccessOperations,
} from '@/lib/page-access-running-operations';
import { pagePathToHref } from '@/lib/page-path';
import {
  invalidateAfterPageAccessChange,
  isEndedPageAccessProgress,
  useMovesEndedElsewhere,
  usePageAccessOperationProgress,
  useRunningPageMoves,
} from '@/lib/use-page-access';

const DONE_TOAST_MS = 10_000;

/** A move that has not ended, as its progress says (none yet reads as running). */
export function moveProgressText(progress: Pick<PageAccessOperationProgress, 'state' | 'done' | 'total'> | null | undefined): string {
  const head =
    progress?.state === 'waiting'
      ? m['page.hierarchy.move_waiting']()
      : progress?.state === 'needs-recovery'
        ? m['page.hierarchy.move_needs_recovery']()
        : !progress?.done
          ? m['page.hierarchy.move_preparing']()
          : m['page.hierarchy.move_running']();
  // Nothing is released for a while at the start, so a count of zero would read as stuck.
  return !progress?.done || progress.total === null ? head : `${head} ${m['edit.page_access.held_progress']({ done: progress.done, total: progress.total })}`;
}

/** Where `path` went: under the destination when it was under what moved. */
function movedTo(move: RunningPageAccessOperation, path: string): string {
  const from = move.pagePath === '/' ? '' : move.pagePath.replace(/\/+$/, '');
  const to = move.toPath as string;
  return path !== move.pagePath && path.startsWith(`${from}/`) ? `${to.replace(/\/+$/, '')}${path.slice(from.length)}` : to;
}

/** Said on a view kept on screen for its unsent text, after the move that took its path away. */
export function PageMovedNotice({ move, path, redirectTo }: { move: RunningPageAccessOperation; path: string; redirectTo?: string | null }) {
  return (
    <Alert role="status" data-testid="page-moved" className="mb-4">
      <Info className="h-4 w-4" />
      <AlertDescription className="wrap-anywhere">
        {m['page.hierarchy.move_done']()}{' '}
        <Link href={pagePathToHref(redirectTo ?? movedTo(move, path))} className="font-medium text-foreground underline underline-offset-2">
          {m['page.hierarchy.move_open']()}
        </Link>
      </AlertDescription>
    </Alert>
  );
}

function MoveRow({ move, onFailed }: { move: RunningPageAccessOperation; onFailed: (move: RunningPageAccessOperation) => void }) {
  const client = useQueryClient();
  const router = useRouter();
  const followed = useSyncExternalStore(
    subscribeRunningPageAccessOperations,
    () => isMoveFollowedHere(move.operationId),
    () => false,
  );
  const { data: progress } = usePageAccessOperationProgress(followed ? null : move.operationId);
  const ended = !!progress && isEndedPageAccessProgress(progress);

  useEffect(() => {
    if (followed || progress === undefined) return;
    // Not the reader's (or gone): only the remembered record goes.
    if (progress === null) {
      forgetRunningPageAccessOperation(move.operationId);
      return;
    }
    // Another view of the same move may have reported its end already.
    if (!isEndedPageAccessProgress(progress) || !readRunningPageAccessOperations().some((record) => record.operationId === move.operationId)) return;
    if (progress.state === 'failed') {
      onFailed(move);
    } else {
      const to = move.toPath as string;
      notify.info(m['page.hierarchy.move_done'](), {
        durationMs: DONE_TOAST_MS,
        action: { label: m['page.hierarchy.move_open'](), onClick: () => router.push(pagePathToHref(to)) },
      });
    }
    invalidateAfterPageAccessChange(client);
    forgetRunningPageAccessOperation(move.operationId);
  }, [client, followed, move, onFailed, progress, router]);

  if (followed || ended || progress === null) return null;
  return (
    <Alert role="status" data-testid="page-move-progress">
      <Info className="h-4 w-4" />
      <AlertDescription className="break-words">{moveProgressText(progress)}</AlertDescription>
    </Alert>
  );
}

function MoveBanners({ path, moves }: { path: string; moves: readonly RunningPageAccessOperation[] }) {
  const client = useQueryClient();
  // A failed move's record goes with its end, so what is said about it is kept here.
  const [failed, setFailed] = useState<readonly RunningPageAccessOperation[]>([]);
  const [onFailed] = useState(() => (move: RunningPageAccessOperation) => setFailed((before) => [...before, move]));
  // What was said about a failed move belongs to the view it was said on.
  const [failedAt, setFailedAt] = useState(path);
  if (failedAt !== path) {
    setFailedAt(path);
    setFailed([]);
  }
  useMovesEndedElsewhere((removed) => {
    if (removed.some((move) => moveConcernsPath(move, path))) invalidateAfterPageAccessChange(client);
  });
  const running = moves.filter((move) => moveConcernsPath(move, path));
  const failedHere = failed.filter((move) => moveConcernsPath(move, path));
  if (running.length === 0 && failedHere.length === 0) return null;
  return (
    <div className="mb-4 space-y-2 empty:hidden">
      {failedHere.map((move) => (
        <Alert key={move.operationId} variant="destructive" data-testid="page-move-failed">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription className="break-words">{m['page.hierarchy.move_failed']()}</AlertDescription>
        </Alert>
      ))}
      {running.map((move) => (
        <MoveRow key={move.operationId} move={move} onFailed={onFailed} />
      ))}
    </div>
  );
}

/**
 * The moves this browser is waiting for that start or end at `path`: how far each is, and what it ended with. The end
 * re-reads the Pages; a success is announced with a way to the destination, a failure stays written here.
 */
export function PageMoveProgress({ path, actorId }: { path: string | undefined; actorId: string | null }) {
  const moves = useRunningPageMoves(actorId);
  // Once a move concerned this view it stays tracked, so its end is still heard after the record is gone.
  const [tracking, setTracking] = useState(false);
  if (!tracking && path !== undefined && moves.some((move) => moveConcernsPath(move, path))) setTracking(true);
  return tracking && path !== undefined ? <MoveBanners path={path} moves={moves} /> : null;
}
