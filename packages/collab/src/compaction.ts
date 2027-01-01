import Debug from 'debug';
import * as Y from 'yjs';
import {
  type CollabCheckpointBegin,
  type CollabJournalRow,
  type CollabPageSnapshot,
  type CollabPersistencePort,
  type CollabSaveAttempt,
  isSnapshotConflict,
} from './models';
import { persistYjsState } from './persist-yjs-state';
import { judgeStoredCheckpoint } from './stored-checkpoint';
import { CONTENT_FIELD } from './yjs-doc';

const debug = Debug('crowi:collab:compact');

/**
 * Checkpoints of a live document into `Page.yjsState`, as maintenance writes independent of who is connected.
 *
 * Every candidate is built the same way, in a scratch Y.Doc: the Page's existing checkpoint (as the same primary
 * snapshot the write is pinned to saw it), then the captured live bytes, then the journal rows of exactly the
 * document's epoch, in `createdAt` order. The live document is never written to. The candidate always merges the
 * existing checkpoint — another replica may have checkpointed and pruned edits this process never saw — and the
 * write is a compare-and-set on the very checkpoint bytes it merged, so a concurrent winner always makes it miss and
 * is merged into the next candidate instead of being overwritten.
 *
 * Only an accepted write prunes, and only the rows it folded. A miss is retried from a fresh read up to three times;
 * an attempt that cannot finish now (a transition holds the Page, three misses, a read failure) becomes
 * a retry job that owns a copy of the captured bytes and re-tries on a 5 s .. 60 s backoff, so a quiet document is
 * still checkpointed without waiting for new input. A job that sees its Page change path or epoch, or disappear,
 * ends: old bytes never move to a new generation. A candidate the anti-shrink guard refuses ends it too. That candidate
 * is empty, so there is no text to lose, and the same bytes would be refused for as long as the process runs; text typed
 * later makes a checkpoint of its own. The rows it folded stay in the journal.
 */

export interface CompactPageResult {
  /** Journal rows folded into the checkpoint (and pruned). */
  compactedCount: number;
  /** Size in bytes of the written checkpoint. */
  newYjsStateBytes: number;
}

export type SaveCheckpointOutcome = 'accepted' | 'base-moved' | 'failed';

export interface Compactor {
  /** Checkpoint a live document: its bytes now, at the epoch it was materialised under. Null when nothing was written now. */
  compactDocument(pageId: string, document: Y.Doc, epoch: number): Promise<CompactPageResult | null>;
  /** An update was applied to a live document, by whoever: until its bytes are next taken here, it has unstored changes. */
  noteChange(document: Y.Doc): void;
  hasUnstoredChanges(document: Y.Doc): boolean;
  /**
   * The checkpoint a user save must land before its pointer moves: the stored one merged with the save's bytes and
   * nothing else. Journal rows are unsaved edits nobody asked to save, a deletion of everything among them: they stay
   * where they are. It holds more than the Revision only when an automatic checkpoint landed while the save ran.
   */
  saveCheckpoint(pageId: string, attempt: CollabSaveAttempt, bytes: Uint8Array, epoch: number): Promise<SaveCheckpointOutcome>;
  /** Stop accepting new jobs, run every pending job once more, then stop its timers. */
  flush(): Promise<void>;
  /** Jobs still pending, for tests and diagnostics. */
  pendingJobs(): readonly { pageId: string; epoch: number }[];
}

export interface CreateCompactorDeps {
  persistence: CollabPersistencePort;
  /** First retry delay; defaults to 5 s. */
  retryBaseMs?: number;
  /** Retry delay ceiling; defaults to 60 s. */
  retryMaxMs?: number;
  /** Timer seam for tests. */
  schedule?: (fn: () => void, ms: number) => { cancel(): void };
}

const MAX_CAS_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_MS = 5_000;
const DEFAULT_RETRY_MAX_MS = 60_000;

type RunOutcome =
  | { kind: 'accepted'; result: CompactPageResult }
  | { kind: 'gone' }
  | { kind: 'base-moved' }
  | { kind: 'retry' }
  | { kind: 'refused' }
  | { kind: 'nothing' };

interface Job {
  readonly pageId: string;
  readonly epoch: number;
  path: string | null;
  bytes: Uint8Array;
  dirty: boolean;
  running: Promise<void> | null;
  delay: number;
  timer: { cancel(): void } | null;
}

const rowEpoch = (row: CollabJournalRow): number => row.collabLifecycleVersion ?? 0;

const defaultSchedule = (fn: () => void, ms: number): { cancel(): void } => {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return { cancel: () => clearTimeout(timer) };
};

export function createCompactor(deps: CreateCompactorDeps): Compactor {
  const port = deps.persistence;
  const retryBaseMs = deps.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
  const retryMaxMs = deps.retryMaxMs ?? DEFAULT_RETRY_MAX_MS;
  const schedule = deps.schedule ?? defaultSchedule;
  const inflight = new Set<string>();
  const jobs = new Map<string, Job>();
  const unstored = new WeakSet<Y.Doc>();
  let accepting = true;

  const jobKey = (pageId: string, epoch: number): string => `${pageId}\u0000${epoch}`;

  /**
   * Build one candidate: existing checkpoint (unless its lineage is abandoned) → captured live bytes → this epoch's journal rows. Returns the rows it
   * actually folded (a corrupt row is skipped and never counted as folded).
   */
  function buildCandidate(
    state: Uint8Array | null,
    live: Uint8Array | null,
    rows: readonly CollabJournalRow[],
    pageId: string,
  ): { doc: Y.Doc; folded: string[] } {
    const doc = new Y.Doc();
    if (state) Y.applyUpdate(doc, state);
    if (live && live.length > 0) Y.applyUpdate(doc, live);
    const folded: string[] = [];
    for (const row of rows) {
      try {
        Y.applyUpdate(doc, row.payload);
        folded.push(row.id);
      } catch (err) {
        console.warn(`[crowi:collab] compaction: skipping corrupt journal row ${row.id} for page ${pageId}:`, (err as Error).message);
      }
    }
    return { doc, folded };
  }

  /** The canonical body of the very snapshot a write is pinned to. Needed only when something is empty; read at most once. */
  function bodyReader(page: CollabPageSnapshot): () => Promise<string | null> {
    let body: Promise<string | null> | undefined;
    return () => (body ??= port.readCanonicalRevision(page).then((revision) => revision?.body ?? null));
  }

  async function run(input: {
    pageId: string;
    epoch: number;
    live: Uint8Array | null;
    expectedPath: string | null;
    begin: () => Promise<CollabCheckpointBegin>;
    /** A save's checkpoint leaves the journal alone. */
    save: boolean;
    origin: 'save' | 'store' | 'count' | 'retry';
  }): Promise<RunOutcome & { path?: string }> {
    let path = input.expectedPath;
    for (let attempt = 1; attempt <= MAX_CAS_ATTEMPTS; attempt++) {
      let begun: CollabCheckpointBegin;
      try {
        begun = await input.begin();
      } catch (err) {
        debug('checkpoint begin failed for page %s: %s', input.pageId, (err as Error)?.message);
        return { kind: 'retry', path: path ?? undefined };
      }
      if (begun.kind === 'gone') return { kind: 'gone' };
      if (begun.kind === 'held') return { kind: 'retry', path: path ?? undefined };
      if (begun.kind === 'base-moved') return { kind: 'base-moved' };
      if (begun.page.epoch !== input.epoch) return { kind: 'gone' };
      if (path === null) path = begun.page.path;
      if (begun.page.path !== path) return { kind: 'gone' };

      let rows: readonly CollabJournalRow[] = [];
      if (!input.save) {
        try {
          rows = (await port.readJournal(input.pageId)).filter((row) => rowEpoch(row) === input.epoch);
        } catch (err) {
          debug('journal read failed for page %s: %s', input.pageId, (err as Error)?.message);
          return { kind: 'retry', path };
        }
        if (input.live === null && rows.length === 0) return { kind: 'nothing' };
      }

      const readBody = bodyReader(begun.page);
      let candidate: { doc: Y.Doc; folded: string[] } | null = null;
      try {
        let baselineBody: string | null;
        try {
          const stored = await judgeStoredCheckpoint(begun.state, readBody);
          candidate = buildCandidate(stored.kind === 'usable' ? begun.state : null, input.live, rows, input.pageId);
          const text = candidate.doc.getText(CONTENT_FIELD);
          baselineBody = text.length > 0 ? null : await readBody();
        } catch (err) {
          if (isSnapshotConflict(err)) continue;
          return { kind: 'retry', path };
        }
        const { doc, folded } = candidate;
        let persisted: Awaited<ReturnType<typeof persistYjsState>>;
        try {
          persisted = await persistYjsState(port, {
            pageId: input.pageId,
            attempt: begun.attempt,
            document: doc,
            baselineBody,
            origin: input.origin,
          });
        } catch (err) {
          debug('checkpoint outcome unknown for page %s: %s', input.pageId, (err as Error)?.message);
          return { kind: 'retry', path };
        }
        if (!persisted.ok && persisted.reason === 'cas-miss') continue;
        if (!persisted.ok) return { kind: 'refused', path };
        if (folded.length > 0) {
          try {
            await port.pruneJournal(input.pageId, folded);
          } catch (err) {
            console.warn(
              `[crowi:collab] compaction: pruning ${folded.length} folded rows for page ${input.pageId} failed; the TTL sweeps them.`,
              (err as Error).message,
            );
          }
        }
        return { kind: 'accepted', result: { compactedCount: folded.length, newYjsStateBytes: persisted.bytes }, path };
      } finally {
        candidate?.doc.destroy();
      }
    }
    return { kind: 'retry', path: path ?? undefined };
  }

  function armJob(job: Job, ms: number): void {
    job.timer?.cancel();
    job.timer = schedule(() => {
      job.timer = null;
      void runJob(job);
    }, ms);
  }

  function runJob(job: Job): Promise<void> {
    if (job.running) {
      job.dirty = true;
      return job.running;
    }
    job.running = attemptJob(job).finally(() => {
      job.running = null;
    });
    return job.running;
  }

  async function attemptJob(job: Job): Promise<void> {
    const key = jobKey(job.pageId, job.epoch);
    job.dirty = false;
    const outcome = await run({
      pageId: job.pageId,
      epoch: job.epoch,
      live: job.bytes,
      expectedPath: job.path,
      begin: () => port.beginCheckpoint(job.pageId, job.epoch),
      save: false,
      origin: 'retry',
    });
    if (outcome.path) job.path = outcome.path;
    if (outcome.kind === 'gone' || outcome.kind === 'base-moved') {
      jobs.delete(key);
      job.timer?.cancel();
      return;
    }
    if (outcome.kind === 'accepted' || outcome.kind === 'refused' || outcome.kind === 'nothing') {
      if (job.dirty) {
        job.delay = retryBaseMs;
        if (accepting) armJob(job, 0);
        return;
      }
      jobs.delete(key);
      return;
    }
    job.delay = Math.min(job.delay * 2, retryMaxMs);
    if (accepting) armJob(job, job.delay);
  }

  /** Hand captured bytes to the page/epoch job, creating it or marking it dirty: input is never dropped. */
  function enqueue(pageId: string, epoch: number, bytes: Uint8Array, path: string | null, immediate: boolean): void {
    const key = jobKey(pageId, epoch);
    const existing = jobs.get(key);
    if (existing) {
      existing.bytes = Y.mergeUpdates([existing.bytes, bytes]);
      existing.dirty = true;
      if (!existing.running && !existing.timer && accepting) armJob(existing, immediate ? 0 : existing.delay);
      return;
    }
    if (!accepting) return;
    const job: Job = { pageId, epoch, path, bytes: new Uint8Array(bytes), dirty: false, running: null, delay: retryBaseMs, timer: null };
    jobs.set(key, job);
    armJob(job, immediate ? 0 : job.delay);
  }

  async function compactDocument(pageId: string, document: Y.Doc, epoch: number): Promise<CompactPageResult | null> {
    // Captured synchronously, before the first await: later typing goes to the next checkpoint, never this one.
    const live = Y.encodeStateAsUpdate(document);
    unstored.delete(document);
    const key = jobKey(pageId, epoch);
    if (inflight.has(key) || jobs.has(key)) {
      enqueue(pageId, epoch, live, null, false);
      return null;
    }
    inflight.add(key);
    try {
      const outcome = await run({ pageId, epoch, live, expectedPath: null, begin: () => port.beginCheckpoint(pageId, epoch), save: false, origin: 'store' });
      if (outcome.kind === 'accepted') return outcome.result;
      if (outcome.kind === 'retry') enqueue(pageId, epoch, live, outcome.path ?? null, false);
      return null;
    } finally {
      inflight.delete(key);
    }
  }

  async function saveCheckpoint(pageId: string, attempt: CollabSaveAttempt, bytes: Uint8Array, epoch: number): Promise<SaveCheckpointOutcome> {
    const outcome = await run({
      pageId,
      epoch,
      live: bytes,
      expectedPath: null,
      begin: () => port.beginSaveCheckpoint(attempt),
      save: true,
      origin: 'save',
    });
    if (outcome.kind === 'accepted') return 'accepted';
    if (outcome.kind === 'base-moved' || outcome.kind === 'gone') return 'base-moved';
    return 'failed';
  }

  async function flush(): Promise<void> {
    accepting = false;
    const pending = [...jobs.values()];
    for (const job of pending) {
      job.timer?.cancel();
      job.timer = null;
    }
    await Promise.all(
      pending.map(async (job) => {
        // A run that already started took the bytes the job had then; what was merged into it since needs another one.
        await job.running;
        if (jobs.get(jobKey(job.pageId, job.epoch)) === job) await runJob(job);
      }),
    );
    for (const job of jobs.values()) {
      job.timer?.cancel();
      job.timer = null;
    }
  }

  return {
    compactDocument,
    noteChange: (document) => void unstored.add(document),
    hasUnstoredChanges: (document) => unstored.has(document),
    saveCheckpoint,
    flush,
    pendingJobs: () => [...jobs.values()].map((job) => ({ pageId: job.pageId, epoch: job.epoch })),
  };
}
