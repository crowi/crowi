import type { Document, Extension, Hocuspocus } from '@hocuspocus/server';
import Debug from 'debug';
import { type CollabTransport, CollabNotAuthorizedError, createCollabAuthorizationRechecker, type RecheckTarget } from './authorization';
import { AuthorizedHocuspocus } from './authorized-hocuspocus';
import { createCompactor } from './compaction';
import { type ContributorsTracker, createContributorsTracker } from './contributors';
import { createDocEpochStore, type DocEpochStore } from './doc-epoch';
import { createBeforeSync } from './hooks/before-sync';
import { createOnAuthenticate, createOnTokenSync, type OnAuthenticateDeps } from './hooks/on-authenticate';
import { createOnChange } from './hooks/on-change';
import { createOnDisconnect } from './hooks/on-disconnect';
import { createOnLoadDocument } from './hooks/on-load-document';
import { createOnStateless } from './hooks/on-stateless';
import { createOnStoreDocument } from './hooks/on-store-document';
import { guardInboundFrame, keepAliveFrame } from './inbound-frame';
import { createPageInvalidator, type PageInvalidator } from './invalidation';
import { createLiveReadNotifier, type LiveReadNotifyInput } from './live-read';
import { createLiveWriter, type LiveWriteInput, type LiveWriteResult } from './live-write';
import type { CollabAuthorizationPort, CollabContentSequenceAllocator, CollabDraftPublisher, CollabPersistencePort } from './models';
import { noopPresenceHooks, type PresenceHooks } from './presence';
import { markEditingOnConnected, wrapOnDisconnectWithPresence } from './presence-wiring';
import { CHECKPOINT_ORIGIN, createSaveFlow, type SaveFlow } from './save-flow';
import {
  type CollabContext,
  type CollabPageEventPublisher,
  type CollabWsTokenUtil,
  type EditorCapCounter,
  noopEditorCapCounter,
  noopPageEventPublisher,
} from './types';
import { containedHooks, containRejections } from './unawaited-hooks';

const debug = Debug('crowi:collab:server');

export interface CreateCollabServerOptions {
  /** The api's typed persistence port: the only way collab reads or writes Pages, Revisions and the journal. */
  persistence: CollabPersistencePort;
  /** The api's authorization port: full probes and the light admission read. */
  authorization: CollabAuthorizationPort;
  wsTokenUtil: CollabWsTokenUtil;
  /** Required: the api-side draft-publish command. */
  draftPublisher: CollabDraftPublisher;
  /** Hocuspocus `debounce` (ms); production keeps 2000. */
  debounce?: number;
  /** Hocuspocus `maxDebounce` (ms). */
  maxDebounce?: number;
  /** The cap peek; OR'd with the token's readonly bit. */
  checkEditorCap?: OnAuthenticateDeps['checkEditorCap'];
  pageEventPublisher?: CollabPageEventPublisher;
  contributorsTracker?: ContributorsTracker;
  /** Pre-built save flow (tests). */
  saveFlow?: SaveFlow;
  editorCapCounter?: EditorCapCounter;
  /** Host-injected Hocuspocus extensions (the Redis relay when `crowi.redis` is configured). */
  extensions?: Array<Extension>;
  /** Share the store with an injected extension that has to tell a document's generation. */
  docEpochs?: DocEpochStore;
  presence?: PresenceHooks;
  invalidateGraceMs?: number;
  invalidateSchedule?: (fn: () => void, ms: number) => void;
  contentSequenceAllocator?: CollabContentSequenceAllocator;
  /** Connection re-check tick (ms); defaults to 15 s, `0` disables the timer. */
  recheckTickMs?: number;
  /** Per-probe deadline of a re-check (ms); defaults to 5 s. */
  recheckDeadlineMs?: number;
  /** First checkpoint retry delay (ms); defaults to 5 s. */
  checkpointRetryBaseMs?: number;
  /** How long `shutdown` waits for stores and checkpoint jobs (ms); defaults to 4.5 s. */
  shutdownPersistLimitMs?: number;
}

/**
 * The api process gives its whole shutdown 8 s (`SERVER_DRAIN_GRACE_MS`) to stay inside the 10 s Docker waits before it
 * kills. Up to 2 s of that goes to releasing the permission channel and to the collab, presence and notification sockets
 * (0.5 s each). These two take up to 5 s, which leaves 1 s for the HTTP requests and side effects that come after.
 */
const DEFAULT_SHUTDOWN_PERSIST_LIMIT_MS = 4_500;
const SHUTDOWN_RELEASE_LIMIT_MS = 500;

/** Whether `work` settled within `ms`. It is not cancelled when it did not. */
async function settledWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([work.then(() => true as const), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The engine plus the handles the host needs: the external-edit invalidator, the transport registry the upgrade
 * handler feeds, the re-check entry point invalidations call, and the shutdown that flushes pending checkpoint jobs
 * and releases every connection's editor slot.
 */
export interface CollabEngine {
  hocuspocus: Hocuspocus<CollabContext>;
  invalidator: PageInvalidator;
  /** Map an upgrade request to its real socket, before `handleConnection`. Call the result on the socket's close, before `handleClose`. */
  registerTransport(request: object, transport: CollabTransport): () => void;
  recheckConnections(target: RecheckTarget): Promise<void>;
  /** Merge a full-body write into the page's live document and save it; `not-live` when there is none to write to. */
  writeLive(input: LiveWriteInput): Promise<LiveWriteResult>;
  /** Tell the reader's own connections to the page in this process that their tool read it. Never throws. */
  notifyLiveRead(input: LiveReadNotifyInput): void;
  /** After the sockets drained: finish the stores and the checkpoint jobs, then stop the registry and its timer, each within a limit. */
  shutdown(): Promise<void>;
}

/**
 * Build a Hocuspocus engine wired to the api's ports. The host api process attaches it to its own http.Server
 * (`attachCollabServer`); this package never listens.
 */
export function createCollabServer(opts: CreateCollabServerOptions): CollabEngine {
  const { persistence, authorization, wsTokenUtil, debounce, maxDebounce, checkEditorCap } = opts;
  if (typeof opts.draftPublisher !== 'function') throw new Error('createCollabServer: draftPublisher is required');
  const pageEventPublisher = opts.pageEventPublisher ?? noopPageEventPublisher;
  const contributorsTracker = opts.contributorsTracker ?? createContributorsTracker();
  const editorCapCounter = opts.editorCapCounter ?? noopEditorCapCounter;
  const docEpochRevisions = opts.docEpochs ?? createDocEpochStore();
  const presence = opts.presence ?? noopPresenceHooks;

  const rechecker = createCollabAuthorizationRechecker({
    authorization,
    docEpochs: docEpochRevisions,
    editorCapCounter,
    tickMs: opts.recheckTickMs,
    deadlineMs: opts.recheckDeadlineMs,
  });
  const compactor = createCompactor({ persistence, retryBaseMs: opts.checkpointRetryBaseMs });
  const saveFlow =
    opts.saveFlow ??
    createSaveFlow({
      persistence,
      compactor,
      contributorsTracker,
      pageEventPublisher,
      docEpochRevisions,
      contentSequenceAllocator: opts.contentSequenceAllocator,
      draftPublisher: opts.draftPublisher,
    });

  const onAuthenticate = createOnAuthenticate({ wsTokenUtil, authorization, rechecker, checkEditorCap });
  const onTokenSync = createOnTokenSync({ wsTokenUtil, authorization, rechecker });
  const beforeSync = createBeforeSync({ authorization, rechecker, docEpochs: docEpochRevisions });
  const onDisconnect = wrapOnDisconnectWithPresence(createOnDisconnect({ rechecker }), presence);
  const connected = markEditingOnConnected(presence);
  const onLoadDocument = createOnLoadDocument({ persistence, compactor, docEpochRevisions });
  const onStoreDocument = createOnStoreDocument({ persistence, compactor, docEpochs: docEpochRevisions });
  const onChange = createOnChange({ persistence, compactor, docEpochs: docEpochRevisions, contributorsTracker });
  const onStateless = createOnStateless({ saveFlow, rechecker });

  const storeLeftovers = (document: Document): Promise<void> | null => {
    const epoch = docEpochRevisions.documentEpoch(document);
    if (epoch === undefined || !compactor.hasUnstoredChanges(document)) return null;
    return compactor.compactDocument(document.name, document, epoch).then(
      () => undefined,
      (err: unknown) =>
        console.warn(`[crowi:collab] the last checkpoint of page ${document.name} failed (${err instanceof Error ? err.name : 'unknown error'})`),
    );
  };

  const configuration: ConstructorParameters<typeof AuthorizedHocuspocus>[0] = {
    name: 'crowi-collab',
    debounce: debounce ?? 2000,
    maxDebounce: maxDebounce ?? 10000,
    // Every idle Y.Doc is released as soon as its last client disconnects.
    unloadImmediately: true,
    extensions: (opts.extensions ?? []).map(containRejections),
    async onAuthenticate(payload) {
      return onAuthenticate(payload);
    },
    async onTokenSync(payload) {
      await onTokenSync(payload as unknown as { token: string; context: CollabContext });
    },
    async beforeHandleMessage(payload) {
      // The first message of a connection binds it: Hocuspocus replays the queued initial messages before
      // `connected` fires, so binding cannot wait for that hook.
      const access = rechecker.bindConnection(payload.connection, payload.context);
      if (!access.current().open) throw new CollabNotAuthorizedError();
      const verdict = guardInboundFrame(payload.update, payload.connection.readOnly);
      if (verdict === 'refuse') {
        // A throw only detaches the document; the socket has to be closed here.
        rechecker.closeAccess(access.connectionId, 'forbidden-message');
        throw new CollabNotAuthorizedError();
      }
      if (verdict === 'neutralized') payload.connection.send(keepAliveFrame(payload.connection.messageAddress));
    },
    async beforeSync(payload) {
      await beforeSync(payload as unknown as Parameters<typeof beforeSync>[0]);
    },
    async connected(payload) {
      rechecker.bindConnection(payload.connection, payload.context);
      await connected(payload);
    },
    async onLoadDocument(payload) {
      await onLoadDocument(payload);
    },
    async onChange(payload) {
      if (payload.transactionOrigin === CHECKPOINT_ORIGIN) return;
      compactor.noteChange(payload.document);
      await onChange(payload);
    },
    async onStoreDocument(payload) {
      await onStoreDocument(payload);
    },
    async afterStoreDocument({ document }) {
      hocuspocus.releaseDetached(document);
    },
    async beforeUnloadDocument({ document }) {
      // The relay's own part of this hook, which runs first, waits a second for the other replicas' last edits.
      await hocuspocus.storeLeftovers(document);
    },
    async onStateless(payload) {
      await onStateless(payload);
    },
    async onDisconnect(payload) {
      try {
        await onDisconnect(payload);
      } finally {
        hocuspocus.releaseDetached(payload.document);
      }
    },
  };

  const hocuspocus: AuthorizedHocuspocus = new AuthorizedHocuspocus(
    { ...configuration, ...containedHooks(configuration) },
    { authorization, rechecker, docEpochs: docEpochRevisions, storeLeftovers },
  );

  const invalidator = createPageInvalidator({
    instance: hocuspocus,
    graceMs: opts.invalidateGraceMs,
    schedule: opts.invalidateSchedule,
  });

  const liveWriter = createLiveWriter({
    getDocument: (name) => hocuspocus.documents.get(name),
    persistence,
    authorization,
    saveFlow,
    docEpochRevisions,
  });

  const liveReadNotifier = createLiveReadNotifier({
    getConnections: (name) => hocuspocus.documents.get(name)?.getConnections(),
  });

  debug('collab Hocuspocus engine constructed (debounce=%d/%d)', debounce ?? 2000, maxDebounce ?? 10000);
  return {
    hocuspocus,
    invalidator,
    registerTransport: (request, transport) => rechecker.registerTransport(request, transport),
    recheckConnections: (target) => rechecker.recheckConnections(target),
    writeLive: (input) => liveWriter.writeLive(input),
    notifyLiveRead: (input) => liveReadNotifier.notifyLiveRead(input),
    async shutdown() {
      let expired = false;
      // Stores first: one that cannot finish leaves its bytes to a checkpoint job, and the flush stops accepting those.
      const persisted = hocuspocus.settleStores(() => expired).then(() => compactor.flush());
      try {
        expired = !(await settledWithin(persisted, opts.shutdownPersistLimitMs ?? DEFAULT_SHUTDOWN_PERSIST_LIMIT_MS));
        if (expired) console.warn('[crowi:collab] shutdown: some checkpoints did not finish in time; their edits are only in the journal');
      } finally {
        // The registry releases its editor slots in Redis, which does not answer while it is away.
        await settledWithin(rechecker.stop(), SHUTDOWN_RELEASE_LIMIT_MS);
      }
    },
  };
}
