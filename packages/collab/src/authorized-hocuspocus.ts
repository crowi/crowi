import { type ConnectionConfiguration, type Document, Hocuspocus } from '@hocuspocus/server';
import type * as Y from 'yjs';
import { type CollabAuthorizationRechecker, CollabNotAuthorizedError } from './authorization';
import type { DocEpochStore } from './doc-epoch';
import type { CollabAuthorizationPort } from './models';
import type { CollabContext } from './types';

const SETTLE_POLL_MS = 10;
const MAX_LEFTOVER_PASSES = 5;
const MAX_UNLOAD_PASSES = 5;

export interface AuthorizedHocuspocusDeps {
  authorization: Pick<CollabAuthorizationPort, 'probe'>;
  rechecker: CollabAuthorizationRechecker;
  docEpochs: Pick<DocEpochStore, 'documentEpoch'>;
  /** Checkpoint what a document holds that was never handed to a checkpoint, or null when there is nothing. Never rejects. */
  storeLeftovers: (document: Document) => Promise<void> | null;
}

/**
 * The Hocuspocus engine with one more check where a connection meets its document: before a document is created or
 * an existing live one is reused, the connection's registry entry must still be open and a fresh read decision must
 * not have lost it (an uncertain answer keeps the last definite one); the document handed back must carry the
 * connection's own epoch. A load that fails anywhere — `onLoadDocument`, `afterLoadDocument`, the Redis extension —
 * disposes the connection's entry (and its editor slot) before the failure propagates.
 */
export class AuthorizedHocuspocus extends Hocuspocus<CollabContext> {
  private readonly authorizationDeps: AuthorizedHocuspocusDeps;
  private readonly leftovers = new Set<Promise<void>>();

  constructor(configuration: ConstructorParameters<typeof Hocuspocus<CollabContext>>[0], deps: AuthorizedHocuspocusDeps) {
    super(configuration);
    this.authorizationDeps = deps;
  }

  public override async createDocument(
    documentName: string,
    request: Request,
    socketId: string,
    connection: ConnectionConfiguration,
    context?: CollabContext,
  ): Promise<Document> {
    const { rechecker, authorization, docEpochs } = this.authorizationDeps;
    if (!context?.connectionId) throw new CollabNotAuthorizedError();
    const access = rechecker.accessFor(context);
    if (!access.current().open || context.pageId !== documentName) throw new CollabNotAuthorizedError();

    try {
      rechecker.recordDecisions(access.connectionId, await authorization.probe(context.pageId, context.userId));
    } catch {
      // An unreadable decision keeps the last definite one.
    }
    const before = access.current();
    if (!before.open || before.lastDecided.read !== 'allow') {
      await rechecker.disposeAccess(access.connectionId);
      throw new CollabNotAuthorizedError();
    }

    let document: Document;
    try {
      document = await super.createDocument(documentName, request, socketId, connection, context);
    } catch (err) {
      await rechecker.disposeAccess(access.connectionId);
      throw err;
    }
    const sameGeneration = docEpochs.documentEpoch(document as unknown as Y.Doc) === before.epoch;
    if (!sameGeneration || !access.current().open) {
      if (!sameGeneration) rechecker.closeAccess(access.connectionId, 'page-lifecycle-changed');
      await rechecker.disposeAccess(access.connectionId);
      // A document this refusal loaded has no connection to unload it later.
      if (document.getConnectionsCount() === 0) this.unloadUnawaited(document);
      throw new CollabNotAuthorizedError();
    }
    return document;
  }

  /**
   * Run every store that is still due and wait until none is left, or until `expired`. A store can be due, running, or
   * queued behind a running one, and a closing connection can add another, so this asks the engine's own state again
   * instead of collecting promises. It is the question `shouldUnloadDocument` asks.
   */
  public async settleStores(expired: () => boolean): Promise<void> {
    while (!expired()) {
      let settled = true;
      for (const document of this.documents.values()) {
        const debounceId = `onStoreDocument-${document.name}`;
        const running = this.debouncer.isCurrentlyExecuting(debounceId) || document.saveMutex.isLocked();
        const due = this.debouncer.isDebounced(debounceId);
        if (!running && !due) {
          void this.storeLeftovers(document);
          continue;
        }
        settled = false;
        if (!running) void this.debouncer.executeNow(debounceId);
      }
      if (settled && this.leftovers.size === 0) return;
      await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
    }
  }

  /**
   * Only the document registered under its name may be unloaded. Upstream unloads by name: it removes
   * `documents.get(document.name)`, whichever instance that is. An invalidation detaches a live document from the
   * registry before its connections close, so a new document can be registered under the same name while the old one
   * drains, and the old one's late unload would then remove the new one. Upstream asks this question when an unload
   * starts and again right before it removes the registry entry, so answering it by identity covers an unload that was
   * already waiting in its hooks when the page was invalidated.
   */
  public override shouldUnloadDocument(document: Document): boolean {
    return this.documents.get(document.name) === document && super.shouldUnloadDocument(document);
  }

  /**
   * An instance no longer registered under its name is skipped by the unload above, and upstream never destroys an
   * unregistered one either; its awareness timer would keep it alive for good. Once it has no connections and no save
   * running, nothing can reach it again, so destroy it here without touching the registry.
   */
  public override async unloadDocument(document: Document): Promise<void> {
    for (let pass = 1; this.shouldUnloadDocument(document); pass += 1) {
      await this.storeLeftovers(document);
      // Upstream keeps one unload per page name and returns it for any document of that name. When it is an earlier
      // document's, nothing was done for this one, which an external write put in its place, and nobody asks again.
      const earlier = this.unloadingDocuments.has(document.name);
      await super.unloadDocument(document);
      if (!earlier) break;
      if (pass === MAX_UNLOAD_PASSES) {
        console.warn(`[crowi:collab] a closed document of page ${document.name} could not be unloaded; it goes with the next close`);
        break;
      }
      // The name is given up right after the unload that held it ends.
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (document.isDestroyed || this.documents.get(document.name) === document) return;
    if (document.getConnectionsCount() > 0 || document.saveMutex.isLocked()) return;
    document.destroy();
  }

  /**
   * Upstream makes a store due only for a change that came in over a connection of its own. One that came over Redis is
   * the other replica's to store, but that one may be gone before it did, and the journal keeps a row for an hour only.
   * So whatever this process never stored is stored before its document is let go.
   */
  public async storeLeftovers(document: Document): Promise<void> {
    // Another replica's edit can arrive while a store runs. One that types without a pause has the edits itself.
    for (let pass = 0; pass < MAX_LEFTOVER_PASSES; pass += 1) {
      const stored = this.authorizationDeps.storeLeftovers(document);
      if (!stored) return;
      this.leftovers.add(stored);
      await stored;
      this.leftovers.delete(stored);
    }
  }

  /**
   * Unload a document an invalidation detached, once its last connection closed and its last store ended. Upstream does
   * neither: after a store it unloads only a registered document, and at a last close it asks whether a store is due by
   * name, so one due for the document that replaced this one is run instead. The detached document would stay for good,
   * with its timer and its Redis subscription.
   */
  public releaseDetached(document: Document): void {
    // After the hook that calls this: a store's lock is still held inside it. Whether the document is detached is asked
    // only then, because it can become so in between, when nothing else would ask for it again.
    setTimeout(() => {
      if (this.documents.get(document.name) !== document) this.unloadUnawaited(document);
    }, 0);
  }

  /** Nobody awaits the unload, and an unhandled rejection would end the api process. */
  private unloadUnawaited(document: Document): void {
    this.unloadDocument(document).catch((err: unknown) => {
      console.warn(`[crowi:collab] unloading a document failed (${err instanceof Error ? err.name : 'unknown error'})`);
    });
  }
}
