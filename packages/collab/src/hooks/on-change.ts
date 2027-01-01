import type { onChangePayload } from '@hocuspocus/server';
import Debug from 'debug';
import type * as Y from 'yjs';
import type { Compactor } from '../compaction';
import type { ContributorsTracker } from '../contributors';
import type { DocEpochStore } from '../doc-epoch';
import type { CollabPersistencePort } from '../models';
import type { CollabContext } from '../types';

const debug = Debug('crowi:collab:change');

/** Count trigger: compact once roughly this many journal rows are pending (approximate by design). */
const COMPACT_AT = 100;

/** Re-query the real journal count only every Nth append per page: `onChange` fires on every Yjs update. */
const COUNT_QUERY_INTERVAL = 10;

/** While the journal is failing every keystroke ends up in the same warning. */
const WARN_INTERVAL_MS = 60_000;

export interface OnChangeDeps {
  persistence: Pick<CollabPersistencePort, 'appendJournal' | 'countJournal'>;
  compactor: Pick<Compactor, 'compactDocument'>;
  docEpochs: Pick<DocEpochStore, 'documentEpoch'>;
  contributorsTracker: Pick<ContributorsTracker, 'record'>;
}

/**
 * Build the Hocuspocus `onChange` hook: the journal append of every update applied to a document, and the record of
 * who made it.
 *
 * Whatever reached this point was already applied — a client delta through the admission in `beforeSync`, or an
 * update from Redis or the server itself — so it is journalled as it is, never refused here. The row is stamped with
 * the epoch of the document object the update was applied to, captured before the append starts: an older document
 * keeps journalling under its own epoch even after the Page moved on, and is never re-tagged with the newer one.
 *
 * The count trigger hands the compactor the same document and epoch, so a compaction never re-reads which
 * generation is current. Both the append and the trigger are asynchronous as before; a journal row is not a
 * durability acknowledgement for the client.
 *
 * A journal the database refuses must not reject this hook: the engine does not await it, and the unhandled rejection
 * would end the api process. Going on is safe: the update is in the live document, and the replica it was
 * typed on has a store due for it, whose checkpoint takes the document's own bytes and is retried until it lands; an
 * update from Redis is that replica's to store. Only the two database calls are covered. Refusing a change (a moved
 * epoch, lost access) is `beforeSync`'s, before it is applied, and its throws still close the connection.
 *
 * A contributor is the authenticated user of a connection whose update was applied (a readonly connection's never is).
 * Updates from Redis or the server itself record nobody: the replica the editor is on records its own. The record is
 * taken before the first await, but the hook itself is not awaited by the engine, so a save may still drain first and
 * leave the editor to the next one.
 */
export function createOnChange(deps: OnChangeDeps) {
  const counters = new Map<string, number>();
  let warnedAt = Number.NEGATIVE_INFINITY;
  const journalUnavailable = (err: unknown): void => {
    if (Date.now() - warnedAt < WARN_INTERVAL_MS) return;
    warnedAt = Date.now();
    console.warn(
      `[crowi:collab] the edit journal is unavailable (${err instanceof Error ? err.name : 'unknown error'}); new edits are only in memory until the next checkpoint`,
    );
  };

  return async (data: onChangePayload): Promise<void> => {
    const { documentName, update } = data;
    const document = data.document as unknown as Y.Doc;
    const epoch = deps.docEpochs.documentEpoch(document);
    if (epoch === undefined) {
      console.warn(`[crowi:collab] onChange: document ${String(documentName)} has no recorded epoch — update not journalled`);
      return;
    }
    if ((data.transactionOrigin as { source?: unknown } | null | undefined)?.source === 'connection') {
      deps.contributorsTracker.record(documentName, epoch, (data.context as CollabContext).userId);
    }

    try {
      await deps.persistence.appendJournal({ pageId: documentName, payload: new Uint8Array(update), createdAt: new Date(), collabLifecycleVersion: epoch });
    } catch (err) {
      journalUnavailable(err);
      return;
    }

    const next = (counters.get(documentName) ?? 0) + 1;
    counters.set(documentName, next);
    if (next % COUNT_QUERY_INTERVAL !== 0) return;

    let actualCount: number;
    try {
      actualCount = await deps.persistence.countJournal(documentName);
    } catch (err) {
      journalUnavailable(err);
      return;
    }
    debug('onChange counter probe for page %s: in-memory=%d, db=%d', documentName, next, actualCount);
    if (actualCount < COMPACT_AT) return;
    counters.set(documentName, 0);

    void deps.compactor.compactDocument(documentName, document, epoch).catch((err: unknown) => {
      console.warn(`[crowi:collab] count-trigger compaction failed for ${String(documentName)}:`, (err as Error)?.message ?? err);
    });
  };
}
