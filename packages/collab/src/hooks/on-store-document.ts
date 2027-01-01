import type { onStoreDocumentPayload } from '@hocuspocus/server';
import Debug from 'debug';
import type * as Y from 'yjs';
import type { Compactor } from '../compaction';
import type { DocEpochStore } from '../doc-epoch';
import type { CollabPersistencePort } from '../models';

const debug = Debug('crowi:collab:store');

/** The time trigger: a store that wrote nothing re-tries once the last checkpoint is older than this. */
const TIME_TRIGGER_MS = 10 * 60 * 1000;

export interface OnStoreDocumentDeps {
  persistence: Pick<CollabPersistencePort, 'readPage'>;
  compactor: Pick<Compactor, 'compactDocument'>;
  docEpochs: Pick<DocEpochStore, 'documentEpoch'>;
}

/**
 * Build the Hocuspocus `onStoreDocument` hook: the debounced (and last-close) checkpoint of a live document.
 *
 * Who happened to make the last change does not matter here: edits a connection made before it became readonly were
 * already admitted, and checkpointing them is a maintenance write, not that user's write. What does gate it is the
 * document's epoch: once an external write has moved the page's on, the checkpoint of an older document is refused.
 */
export function createOnStoreDocument(deps: OnStoreDocumentDeps) {
  return async (data: onStoreDocumentPayload): Promise<void> => {
    const name = String(data.documentName);
    const document = data.document as unknown as Y.Doc;
    const epoch = deps.docEpochs.documentEpoch(document);
    if (epoch === undefined) {
      debug('onStoreDocument SKIPPED for page %s — no recorded epoch', name);
      return;
    }

    let prevCheckpointAt: Date | null = null;
    try {
      prevCheckpointAt = (await deps.persistence.readPage(name))?.yjsCheckpointAt ?? null;
    } catch {
      prevCheckpointAt = null;
    }

    const result = await deps.compactor.compactDocument(name, document, epoch);
    debug('onStoreDocument for page %s: result=%o', name, result);
    if (result !== null) return;

    const sinceLastCheckpoint = prevCheckpointAt ? Date.now() - prevCheckpointAt.getTime() : Number.POSITIVE_INFINITY;
    if (sinceLastCheckpoint <= TIME_TRIGGER_MS) return;
    debug('onStoreDocument firing time-trigger compaction for page %s', name);
    void deps.compactor.compactDocument(name, document, epoch).catch((err: unknown) => {
      console.warn(`[crowi:collab] time-trigger compaction failed for ${name}:`, (err as Error)?.message ?? err);
    });
  };
}
