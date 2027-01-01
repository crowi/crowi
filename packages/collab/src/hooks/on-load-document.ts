import { createHash } from 'node:crypto';
import type { Hocuspocus, onLoadDocumentPayload } from '@hocuspocus/server';
import Debug from 'debug';
import * as Y from 'yjs';
import type { Compactor } from '../compaction';
import type { DocBaseRevisionStore } from '../doc-base-revision';
import type { DocEpochStore } from '../doc-epoch';
import type { InvalidatedPagesStore } from '../invalidation';
import type { CollabJournalRow, CollabPageSnapshot, CollabPersistencePort } from '../models';
import { DELETED_STATUS } from '../page-status';
import { CONTENT_FIELD } from '../yjs-doc';

const debug = Debug('crowi:collab:load');

const MAX_SNAPSHOT_ATTEMPTS = 3;

export interface OnLoadDocumentDeps {
  persistence: Pick<CollabPersistencePort, 'readPage' | 'readCanonicalRevision' | 'readJournal' | 'pruneJournal'>;
  /** Checkpoints a document that got edits back from the journal. */
  compactor?: Pick<Compactor, 'compactDocument'>;
  /** The server-doc save lock anchor: the revision each materialised document was seeded from. */
  docBaseRevisions?: DocBaseRevisionStore;
  /** The epoch anchor: recorded per document object (and by name) on every load. */
  docEpochRevisions: DocEpochStore;
  /** A document materialised during an external-edit drain keeps the sentinel base until the drain ends. */
  invalidatedPages?: InvalidatedPagesStore;
}

/**
 * Wire-format reason codes for `crowi:force-reload`. The client reads `kind` only and treats `reason` as telemetry.
 *
 *   - `'page-body-replaced'`   — the stored checkpoint was dropped or decoded empty; the document was rebuilt from the
 *                                latest revision body.
 *   - `'yjs-state-corruption'` — `Y.applyUpdate(yjsState)` threw; same body-seed fallback, different cause.
 */
export type ForceReloadReason = 'page-body-replaced' | 'yjs-state-corruption';

const isSnapshotConflict = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'collab-snapshot-conflict';

class LoadSnapshotConflict extends Error {}

/**
 * The Yjs client id a body seed is written under. Until the first checkpoint every load builds the document from the
 * body again: on another replica, after a restart, after everyone left. Yjs tells content apart by who wrote it, so
 * under a random id the same body is new text each time. Merged with a browser or a replica holding an earlier seed it
 * would stand twice, and the journalled edits made on that seed would not apply. The id therefore comes from what is
 * seeded.
 *
 * `abandoned` is the checkpoint the seed replaces. Its text may have been this very seed, deleted since; under the same
 * id the body would arrive as already deleted.
 */
function seedClientId(page: CollabPageSnapshot, body: string, abandoned: Uint8Array | null): number {
  const hash = createHash('sha256').update(`${page.pageId}:${page.canonicalRevisionId}:${page.epoch}:${body}`);
  if (abandoned) hash.update(abandoned);
  return hash.digest().readUInt32BE(0);
}

/**
 * Build the Hocuspocus `onLoadDocument` hook.
 *
 * The Page is read once through the persistence port, and everything the document is seeded from comes from that
 * one snapshot: its checkpoint, the body of its own canonical revision (never another pointer's) and its epoch. When
 * the primary moved under the snapshot the whole load starts again from a fresh read, so a document is never seeded
 * from one pointer's body while its save base names another.
 *
 * Restore order:
 *   1. A non-empty checkpoint is applied. One that decodes to an empty text over a non-empty body, or that fails to
 *      decode, abandons that lineage: the body seeds instead and `crowi:force-reload` is broadcast.
 *   2. Without a usable checkpoint the canonical revision body seeds the document (CRLF normalized to LF), the same
 *      document on every load (`seedClientId`).
 *   3. Journal rows of exactly this epoch replay on top (Yjs updates are idempotent); rows of other epochs and
 *      corrupt rows are swept by id. After an abandoned lineage with a non-empty body seed the rows are dropped
 *      instead: they descend from the discarded lineage. With no checkpoint and a non-empty body seed, rows older
 *      than the seeded revision descend from a superseded lineage and are swept; newer ones replay.
 *
 * The document's epoch is fixed on the document object itself, and the doc base is recorded — or, while an
 * external-edit drain holds the sentinel, handed to the drain to record when it ends.
 */
export function createOnLoadDocument(deps: OnLoadDocumentDeps) {
  const { persistence, compactor, docBaseRevisions, docEpochRevisions, invalidatedPages } = deps;

  /** Whether none of the rows is left. */
  async function sweep(pageId: string, ids: readonly string[], what: string): Promise<boolean> {
    if (ids.length === 0) return true;
    try {
      await persistence.pruneJournal(pageId, ids);
      return true;
    } catch (err) {
      console.warn(`[crowi:collab] onLoadDocument: failed to clean up ${ids.length} ${what} rows for page ${pageId}:`, (err as Error).message);
      return false;
    }
  }

  function broadcastForceReload(instance: Hocuspocus | undefined, documentName: string, reason: ForceReloadReason): void {
    if (!instance) return;
    try {
      const doc = instance.documents.get(documentName);
      if (!doc) return;
      doc.broadcastStateless(JSON.stringify({ kind: 'crowi:force-reload', reason }));
    } catch (err) {
      console.warn(`[crowi:collab] onLoadDocument: broadcastStateless failed for ${documentName}:`, (err as Error).message);
    }
  }

  /** Build the document content from one snapshot into a scratch doc; throws `LoadSnapshotConflict` to restart. */
  async function materialise(
    page: CollabPageSnapshot,
    scratch: Y.Doc,
  ): Promise<{ forceReload: ForceReloadReason | null; sweepIds: string[]; replay: CollabJournalRow[] }> {
    const pageId = page.pageId;
    const epoch = page.epoch;
    let baseRestored = false;
    let forceReload: ForceReloadReason | null = null;
    let bodySeedFallback = false;
    if (page.yjsState && page.yjsState.length > 0) {
      try {
        Y.applyUpdate(scratch, page.yjsState);
        if (scratch.getText(CONTENT_FIELD).length > 0) {
          baseRestored = true;
        } else {
          forceReload = 'page-body-replaced';
          bodySeedFallback = true;
        }
      } catch (err) {
        console.warn(`[crowi:collab] yjsState for page ${pageId} failed Y.applyUpdate; falling back to body seed.`, (err as Error).message);
        forceReload = 'yjs-state-corruption';
        bodySeedFallback = true;
      }
    }

    let bodySeedChars = 0;
    let seededRevisionCreatedAt: Date | null = null;
    let seedText: Y.Doc | null = null;
    if (!baseRestored) {
      let revision: Awaited<ReturnType<typeof persistence.readCanonicalRevision>>;
      try {
        revision = await persistence.readCanonicalRevision(page);
      } catch (err) {
        if (isSnapshotConflict(err)) throw new LoadSnapshotConflict();
        throw err;
      }
      if (revision) seededRevisionCreatedAt = revision.createdAt;
      if (revision && revision.body.length > 0) {
        const body = revision.body.replace(/\r\n?/g, '\n');
        // An abandoned lineage may already have put a (decoded-empty) state into the scratch doc; the body seeds a
        // fresh doc instead so nothing of the abandoned lineage survives.
        seedText = new Y.Doc();
        seedText.clientID = seedClientId(page, body, bodySeedFallback ? page.yjsState : null);
        seedText.getText(CONTENT_FIELD).insert(0, body);
        bodySeedChars = body.length;
      }
    }

    let rows: readonly CollabJournalRow[] = [];
    try {
      rows = await persistence.readJournal(pageId);
    } catch (err) {
      console.warn(`[crowi:collab] onLoadDocument: journal read failed for page ${pageId}:`, (err as Error).message);
    }

    if (bodySeedFallback && bodySeedChars > 0) {
      // The rows descend from the abandoned lineage: drop them unapplied.
      copyInto(seedText, scratch, true);
      return { forceReload, sweepIds: rows.map((row) => row.id), replay: [] };
    }
    if (seedText) copyInto(seedText, scratch, bodySeedFallback);

    const sweepIds: string[] = [];
    const replay: CollabJournalRow[] = [];
    const supersededBefore = !baseRestored && !bodySeedFallback && bodySeedChars > 0 ? seededRevisionCreatedAt : null;
    for (const row of rows) {
      const rowEpoch = row.collabLifecycleVersion ?? 0;
      if (rowEpoch !== epoch || (supersededBefore && row.createdAt.getTime() < supersededBefore.getTime())) {
        sweepIds.push(row.id);
        continue;
      }
      replay.push(row);
    }
    return { forceReload, sweepIds, replay };
  }

  /** Copy a seed into the scratch doc; `replace` starts the scratch over so an abandoned lineage does not survive. */
  function copyInto(seed: Y.Doc | null, scratch: Y.Doc, replace: boolean): void {
    if (!seed) return;
    if (replace) {
      const text = scratch.getText(CONTENT_FIELD);
      if (text.length > 0) text.delete(0, text.length);
    }
    Y.applyUpdate(scratch, Y.encodeStateAsUpdate(seed));
    seed.destroy();
  }

  return async (data: onLoadDocumentPayload): Promise<void> => {
    const { documentName, instance } = data;
    const document = data.document as unknown as Y.Doc;
    const name = String(documentName);

    for (let attempt = 1; attempt <= MAX_SNAPSHOT_ATTEMPTS; attempt++) {
      const page = await persistence.readPage(name);
      if (!page || page.contentType === 'artifact') {
        debug('page %s not found or not collaborative at load time', name);
        throw new Error('page not found');
      }
      if (page.status === DELETED_STATUS) {
        debug('page %s is deleted at load time — rejecting materialisation', name);
        throw new Error('page not found');
      }

      const scratch = new Y.Doc();
      let built: Awaited<ReturnType<typeof materialise>>;
      try {
        built = await materialise(page, scratch);
      } catch (err) {
        scratch.destroy();
        if (err instanceof LoadSnapshotConflict) continue;
        throw err;
      }

      Y.applyUpdate(document, Y.encodeStateAsUpdate(scratch));
      scratch.destroy();
      let applied = 0;
      for (const row of built.replay) {
        try {
          Y.applyUpdate(document, row.payload);
          applied += 1;
        } catch (err) {
          built.sweepIds.push(row.id);
          console.warn(`[crowi:collab] onLoadDocument: skipping corrupt journal row for page ${name}:`, (err as Error).message);
        }
      }

      docEpochRevisions.bindDocument(document, page.epoch);
      docEpochRevisions.set(name, page.epoch);
      if (!invalidatedPages?.isInvalidating(name)) {
        docBaseRevisions?.set(name, page.canonicalRevisionId);
      } else {
        invalidatedPages.deferDocBase(name, page.canonicalRevisionId);
        debug('page %s is mid-invalidation drain — the sentinel doc base stays until the drain ends', name);
      }
      if (built.forceReload) broadcastForceReload(instance as Hocuspocus | undefined, name, built.forceReload);
      const swept = await sweep(name, built.sweepIds, 'stale-epoch, superseded or corrupt');
      if (applied > 0 && swept && !invalidatedPages?.isInvalidating(name)) {
        // Only a new change makes the engine store a document. Without this the replayed edits would stay in the journal
        // and expire with it an hour after they were typed. Only once the rows refused above are gone: the candidate folds
        // every row of the epoch.
        void compactor?.compactDocument(name, document, page.epoch).catch((err: unknown) => {
          console.warn(`[crowi:collab] onLoadDocument: checkpoint of the replayed journal failed for page ${name}:`, (err as Error)?.name);
        });
      }
      debug('loaded page %s at epoch %d (replayed %d journal rows)', name, page.epoch, applied);
      return;
    }
    throw new Error('page snapshot kept changing');
  };
}
