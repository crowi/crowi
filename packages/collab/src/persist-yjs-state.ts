import Debug from 'debug';
import * as Y from 'yjs';
import type { CollabCheckpointAttempt, CollabPersistencePort } from './models';
import { type AntiShrinkVerdict, evaluateAntiShrink } from './yjs-anti-shrink';

const debug = Debug('crowi:collab:persist');

/**
 * The single chokepoint every `Page.yjsState` checkpoint goes through. It applies the desync guard here and hands
 * the encoded candidate to the persistence port's checkpoint compare-and-set, which is the only writer of the field.
 *
 * Reject policy (no-data-loss, the same for every checkpoint path): an anti-shrink reject or a compare-and-set miss
 * writes nothing, and the caller must not prune the journal rows it folded. A thrown error is an outcome nobody could
 * judge: no cleanup either.
 *
 * Only the checkpoint a user save opened may shrink (`allowShrink`): a save is explicit intent, so its merged candidate
 * persists even when later accepted deletions emptied it (the save flow refuses an empty save body earlier). Every automatic checkpoint keeps the desync guard: an empty candidate over a non-empty baseline
 * body is the tell-tale of a document that was materialised empty, and is never written.
 */

export interface PersistYjsStateInput {
  pageId: string;
  attempt: CollabCheckpointAttempt;
  /** The candidate document whose encoded state is written. */
  document: Y.Doc;
  /** The canonical revision body of the attempt's base: the protected anti-shrink baseline. */
  baselineBody: string | null | undefined;
  /** Set only by the checkpoint a user save opened. */
  allowShrink?: boolean;
  /** Label of the write site for the warn log. */
  origin: 'save' | 'store' | 'count' | 'retry';
}

export type PersistYjsStateResult =
  | { ok: true; bytes: number; verdict: AntiShrinkVerdict }
  | { ok: false; reason: 'anti-shrink'; verdict: AntiShrinkVerdict }
  | { ok: false; reason: 'cas-miss' };

/** One warning for the first reject per page, then 1-in-N, so a wedged-empty page does not flood the log. */
const REJECT_LOG_SAMPLE = 20;
const rejectCounts = new Map<string, number>();

export async function persistYjsState(port: Pick<CollabPersistencePort, 'commitCheckpoint'>, input: PersistYjsStateInput): Promise<PersistYjsStateResult> {
  const verdict = evaluateAntiShrink({ candidate: input.document, baselineBody: input.baselineBody, allowShrink: input.allowShrink });
  if (!verdict.ok) {
    const n = (rejectCounts.get(input.pageId) ?? 0) + 1;
    rejectCounts.set(input.pageId, n);
    if (n === 1 || n % REJECT_LOG_SAMPLE === 0) {
      console.warn(
        `[crowi:collab] persistYjsState: desync guard rejected the ${input.origin} checkpoint for page ${input.pageId} ` +
          `(reason=${verdict.reason}, candidate=${verdict.candidateChars} chars, baseline=${verdict.baselineChars} chars, occurrence #${n}); ` +
          'yjsState left intact and folded rows preserved.',
      );
    }
    return { ok: false, reason: 'anti-shrink', verdict };
  }
  rejectCounts.delete(input.pageId);

  const bytes = Y.encodeStateAsUpdate(input.document);
  const committed = await port.commitCheckpoint(input.attempt, bytes);
  if (committed.kind !== 'accepted') {
    debug('persistYjsState: %s checkpoint for page %s missed its compare-and-set', input.origin, input.pageId);
    return { ok: false, reason: 'cas-miss' };
  }
  debug('persistYjsState: wrote %d bytes for page %s (origin=%s)', bytes.length, input.pageId, input.origin);
  return { ok: true, bytes: bytes.length, verdict };
}
