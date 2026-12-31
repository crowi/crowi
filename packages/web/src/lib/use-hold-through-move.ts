'use client';

import { createContext, useState } from 'react';
import type { RunningPageAccessOperation } from './page-access-running-operations';
import { moveConcernsPath } from './page-access-running-operations';
import { usePageAccessOperationProgress, useRunningPageMoves } from './use-page-access';

/** How a comment box says it holds text that is not sent yet, to the view it stands on. */
export const CommentDraftContext = createContext<(unsent: boolean) => void>(() => undefined);

export interface HeldThroughMove<T> {
  /** What to keep showing in place of what the path reads as now; null when the view follows the path as usual. */
  held: T | null;
  /** The move that took the path away, once it has gone through. */
  ended: RunningPageAccessOperation | null;
}

/**
 * A move ends by reading the Pages again, which would replace a view someone is writing on (the path then redirects,
 * or has nothing) and lose the text with no question asked. While there is unsent text, what was last readable at the
 * path stays on screen until the reader leaves. `readable` is null when the path no longer shows it.
 */
export function useHeldThroughMove<T>(actorId: string | null, path: string | undefined, readable: T | null, unsent: boolean): HeldThroughMove<T> {
  const moves = useRunningPageMoves(actorId);
  const running = path === undefined ? undefined : moves.find((move) => moveConcernsPath(move, path));
  // The record goes with the move's end, which is when it is needed.
  const [seen, setSeen] = useState<{ path: string; move: RunningPageAccessOperation } | null>(null);
  if (running && path !== undefined && (seen?.path !== path || seen.move.operationId !== running.operationId)) setSeen({ path, move: running });
  const [kept, setKept] = useState<{ path: string; value: T } | null>(null);
  if (unsent && readable !== null && path !== undefined && (kept?.path !== path || kept.value !== readable)) setKept({ path, value: readable });
  // Latched: clearing the field afterwards must not move the screen under the reader.
  const [holdingAt, setHoldingAt] = useState<string | null>(null);
  // Nothing is carried to another path: coming back reads this one afresh.
  const [at, setAt] = useState(path);
  if (at !== path) {
    setAt(path);
    setSeen(null);
    setKept(null);
    setHoldingAt(null);
  }
  if (holdingAt !== path && unsent && readable === null && path !== undefined && seen?.path === path && kept?.path === path) setHoldingAt(path);

  const held = readable === null && path !== undefined && holdingAt === path && kept?.path === path ? kept.value : null;
  const over = held !== null && seen !== null && !moves.some((move) => move.operationId === seen.move.operationId);
  // The record goes with a failure too, so how it ended is asked of the progress.
  const { data: progress } = usePageAccessOperationProgress(over ? seen.move.operationId : null);
  const applied = progress?.state === 'applied' || progress?.state === 'applied-then-superseded';
  return { held, ended: over && applied ? seen.move : null };
}
