import type { Server as HttpServer, IncomingMessage } from 'node:http';
// Runtime values are loaded lazily inside `attachCollabServer` so the
// transitive `crossws` ESM-only dependency of `@hocuspocus/server`
// doesn't break Jest at test-collect time. Only TS types are imported
// statically here (type imports are erased at runtime).
import type {
  CollabContentSequenceAllocator,
  CollabDraftPublisher,
  CollabPageEventPublisher,
  CollabWsTokenUtil,
  EditorCapCounter,
  InvalidateReason,
  LiveReadNotifyInput,
  LiveWriteAvoid,
  LiveWriteInput,
  RecheckTarget,
} from '@crowi/collab';
import type { Extension } from '@hocuspocus/server';
import Debug from 'debug';
import type Crowi from 'src/crowi';
import type { PageDocument } from 'src/models/page';
import { publishDraftPage } from 'src/service/page-history/commands/publish-draft';
import { allocateContentSequence } from 'src/service/page-history/content-sequence';
import { createPresenceCollabDeps } from 'src/service/presence';
import { getEditorCapCounter } from 'src/util/collab-cap';
import { resolveRedisKeyspaceIfEnabled } from 'src/util/redis-keyspace';
import { createWsTokenUtil } from 'src/util/ws-token';
import { attachWsNamespace } from 'src/ws/attach-namespace';
import type { WebSocket as WsWebSocket } from 'ws';
import { createCollabAuthorizationAdapter } from './authorization';
import { createRedisContributorsTracker } from './contributors-redis';
import { buildCollabRedisExtension } from './extension-redis';
import { createCollabPersistenceAdapter } from './persistence';

const debug = Debug('crowi:collab:attach');

/**
 * Path namespace the Hocuspocus engine answers on. HocuspocusProvider
 * uses `url` verbatim as the WebSocket endpoint and sends the document
 * name (= pageId) through the protocol after the handshake, so the
 * path the browser hits is `/collab` (no document segment). The
 * upgrade filter accepts both `/collab` and `/collab/...` so future
 * variants that *do* include the document in the path keep working,
 * and so sibling WebSocket handlers (socket.io etc.) can coexist on
 * the same listener.
 */
const COLLAB_PATH = '/collab';

/**
 * Default Hocuspocus debounce window (ms) — matches the upstream v4
 * default (`debounce: 2000`). Re-declared here so the api-side attach
 * can pin it explicitly without importing private upstream constants.
 */
const DEFAULT_DEBOUNCE_MS = 2000;
const DEFAULT_MAX_DEBOUNCE_MS = 10000;

/** How a live write ended, as the HTTP layer needs it; `@crowi/collab` documents each kind. */
export type AttachedLiveWriteResult =
  /** `page` is null when this process holds no snapshot of the saved write; the caller re-reads the page. */
  | Readonly<{ kind: 'saved'; revisionId: string; page: PageDocument | null }>
  | Readonly<{ kind: 'not-live' }>
  | Readonly<{ kind: 'stale' }>
  /** `avoid` is relayed as the engine found it: line numbers and a revision id, never anyone's typing. */
  | Readonly<{ kind: 'conflict'; avoid?: LiveWriteAvoid }>
  | Readonly<{ kind: 'save-conflict' }>
  | Readonly<{ kind: 'applied-unsaved' }>;

/**
 * Public surface returned from `attachCollabServer`. The api boot
 * keeps the handle so SIGINT teardown can flush pending stores,
 * destroy the engine, and disconnect the cap counter before mongoose
 * shuts down.
 */
export interface AttachedCollab {
  /**
   * Detach + tear down the Hocuspocus engine. Idempotent and safe to
   * call from a SIGINT handler that also calls other shutdown hooks.
   * `flushPendingStores` is fired so the next-after-debounce
   * `onStoreDocument` actually runs before the engine drops references
   * to live Y.Docs.
   */
  shutdown(): Promise<void>;
  /**
   * feature-editor-preview-reliability G1 — invalidate the live collab
   * doc(s) for the given pages after an external edit committed (an HTTP /
   * MCP / in-process `Page.updatePage` that nulled `yjsState` + bumped
   * `currentRevision`). Broadcasts `crowi:force-reload`, tombstones the doc
   * base so an in-flight stale save CONFLICTs, gates new connections during
   * the drain, and force-closes the stale connections after a short grace.
   *
   * In-process / single-instance ONLY: a live doc on a DIFFERENT replica is
   * not reachable here (RFC-0003 §5b — documented limitation). Best-effort:
   * never throws back into the triggering write.
   */
  invalidatePages(pageIds: string[], reason: InvalidateReason): Promise<void>;
  /**
   * Re-check the authorization of the live connections a target names (one Page, one actor, or all of them): a
   * definite loss closes the real socket, an uncertain answer keeps the last definite decision. Resolves when every
   * selected connection reached a decided, failed or closed state for this round — never a claim that access holds.
   */
  recheckConnections(target: RecheckTarget): Promise<void>;
  /**
   * Merge a full-body write into the document being edited in this process and save it once, without making anyone
   * reload. `not-live` means nothing was touched and the write belongs on the ordinary path.
   */
  writeLive(input: LiveWriteInput): Promise<AttachedLiveWriteResult>;
  /**
   * Tell the reader's own connections to the page's document in this process that their tool read it; nobody else
   * and no other replica is told. Does nothing when the page is not being edited here. Never throws.
   */
  notifyLiveRead(input: LiveReadNotifyInput): void;
}

/**
 * Wire the `@crowi/collab` Hocuspocus engine into the api's existing
 * Express http.Server. The engine handles `ws://<api-host>/collab/:pageId?token=<wsToken>`
 * via the `ws` library's `noServer` mode — same Node process, same
 * event loop, same Mongoose connection, same Redis client.
 *
 * Replaces the standalone `@crowi/collab` CLI from RFC-0003 Phase 3-8.
 * The motivation + design lives in `.feature-state/specs/feature-collab-embed-into-api.md`.
 *
 * Boot order: must be called **after** `setupModels` + `setupRenderer`
 * (renderer pipeline is read by `Revision.prepareRevision` from the
 * save flow). The api's `Crowi.start` invokes this right before
 * `server.listen`.
 */
export async function attachCollabServer(httpServer: HttpServer, crowi: Crowi): Promise<AttachedCollab> {
  // The typed ports: collab never holds a Page or Revision model. Every read and write of those collections, and
  // every authorization question, goes through these two adapters.
  const persistence = createCollabPersistenceAdapter(crowi);
  const authorization = createCollabAuthorizationAdapter(crowi);

  // Independent `createWsTokenUtil()` call from the one
  // `hono/handlers/page-collab.ts` builds for signing — each resolves
  // its own secret via `util/signed-token-factory.ts`, but both agree
  // on the same mandatory `SECRET_TOKEN` (or its legacy `WS_TOKEN_SECRET`
  // alias) read fresh from the same env, so sign / verify can never drift
  // apart within one process. No env distribution drift either way.
  const wsTokenUtil: CollabWsTokenUtil = createWsTokenUtil();

  // Process-wide cap counter shared with the wsToken HTTP handler
  // (`util/collab-cap.ts:checkEditorCap`). Both call sites route
  // through `getEditorCapCounter(crowi)` so sign-time `peek` and
  // connect-time `tryAcquire` operate on the same instance — one
  // Redis client, one cap key, one in-process cache. When
  // `crowi.redis` is null (REDIS_URL unset) the counter degrades to
  // its built-in no-op shape (same fail-open posture as Phase 6).
  const editorCapCounter: EditorCapCounter = await getEditorCapCounter(crowi);

  // The page event of an accepted collab save: the Page as that save left it — the base it began from, the exact set
  // it wrote and its own Revision — never a pointer some later save moved. Same wire shape as `Page.updatePage`, so
  // the api-side listeners need no collab branch; the fourth argument flags that a new revision was created.
  const pageEventPublisher: CollabPageEventPublisher = {
    async publish(eventName, committed) {
      try {
        const [pageDoc, userDoc] = await Promise.all([persistence.committedPage(committed), crowi.model('User').findById(committed.userId).exec()]);
        if (!pageDoc) {
          debug('pageEventPublisher: no committed snapshot for page %s, skipping emit', committed.pageId);
          return;
        }
        crowi.event('Page').emit(eventName, pageDoc, userDoc, 0, eventName === 'update');
      } catch {
        // The save already committed; fan-out is best-effort.
        console.warn(`[crowi:collab] pageEventPublisher.publish failed for page ${committed.pageId}`);
      }
    },
  };

  // Phase 6 cap peek used by `on-authenticate`. The collab hook OR's
  // this peek result with the token's readonly bit, so a Redis-reported
  // cap-reached reading downgrades the connection to readonly even
  // when the token was minted editable. Same `peek` implementation
  // the wsToken endpoint uses → no drift between sign-time and
  // connect-time cap state.
  const checkEditorCap = async (pageId: string): Promise<{ readonly: boolean }> => {
    const { count, cap } = await editorCapCounter.peek(pageId);
    return { readonly: count >= cap };
  };

  // Phase 9 — when this api process has a Redis client wired
  // (`REDIS_URL` set), attach `@hocuspocus/extension-redis` so cross-
  // instance Y.Doc updates + awareness fan out via Redis pub/sub.
  // When `crowi.redis === null` (single-instance dev) the extensions
  // array stays empty and Hocuspocus runs in standalone mode — same
  // shape as Phase 8.5 landed.
  //
  // The extension creates its own ioredis clients (pub + sub) via the
  // `createClient` callback we provide; api's existing node-redis v4
  // client is not shared (the two libraries have incompatible APIs).
  const extensions: Extension[] = [];
  const redisExtension = buildCollabRedisExtension(crowi);
  if (redisExtension !== null) {
    extensions.push(redisExtension);
  }

  // With Redis, replicas share one contributors set per page; without it the engine keeps its own in-process set.
  const keyspace = resolveRedisKeyspaceIfEnabled(crowi);
  const contributorsTracker = keyspace ? createRedisContributorsTracker({ redisClient: crowi.redis, keyspace }) : undefined;

  // Lazy `require()` so Jest never tries to parse `crossws`'s ESM
  // bundle during test collection (the api boot graph reaches this
  // file via `src/crowi/index.ts` even when tests don't actually
  // call `start()`). The collab dist is plain CJS so the require
  // resolves cleanly under both jest and the dev runner.
  //
  // eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports
  const collab = require('@crowi/collab') as typeof import('@crowi/collab');
  // RFC-0005 — the api-side presence adapter so a collab connect /
  // disconnect records a short-lived editing signal (the `✏️` badge).
  // `@crowi/collab` is crowi-agnostic; this adapter resolves the
  // process-shared presence service lazily and swallows failures. It
  // also owns a periodic refresher whose timer must be stopped on
  // shutdown — hence the handle is kept (see `shutdown()` below).
  const presenceDeps = createPresenceCollabDeps(crowi);
  // RFC-0021 §D-7 (Phase 2a) — the collab library never imports
  // `@crowi/api`, so the real allocator is bound here, in the api process,
  // and handed through as a verbatim function (same shape as
  // `CollabRenderer`). `CollabContentSequenceAllocator` returns `unknown`
  // (collab never inspects the result, §D-6/§D-7), so the outcome-aware
  // debug logging the spec's operator-output contract calls for
  // (pageId/revisionId/reason only) has to happen HERE, not inside
  // `@crowi/collab`'s own generic-defensive catch around this call.
  const contentSequenceAllocator: CollabContentSequenceAllocator = async (pageId, revisionId) => {
    const outcome = await allocateContentSequence(crowi, pageId, revisionId);
    if (!outcome.allocated) {
      debug('contentSequenceAllocator: allocateContentSequence did not allocate for page %s revision %s: %s', pageId, revisionId, outcome.reason);
    }
    return outcome;
  };
  // RFC-0021 §6.3/DC-6 (Phase 2c-1) — same injection shape as
  // `contentSequenceAllocator` above: `@crowi/collab` never imports
  // `@crowi/api`, so `publishDraftPage` is bound here and handed through as
  // a verbatim function. `PageEventCommandOutcome` is a superset of what
  // `CollabDraftPublisher`'s `unknown` return promises (collab never
  // inspects it — a publish failure never fails the save, DC-1/F-5 step 5),
  // so the outcome-aware debug logging happens HERE.
  const draftPublisher: CollabDraftPublisher = async (pageId, actorId) => {
    const outcome = await publishDraftPage(crowi, { pageId, actor: actorId });
    if (outcome.status !== 'committed') {
      const reason = 'reason' in outcome ? outcome.reason : '(none)';
      debug('draftPublisher: publishDraftPage did not commit for page %s: status=%s reason=%s', pageId, outcome.status, reason);
    }
    return outcome;
  };
  const engine = collab.createCollabServer({
    persistence,
    authorization,
    wsTokenUtil,
    debounce: DEFAULT_DEBOUNCE_MS,
    maxDebounce: DEFAULT_MAX_DEBOUNCE_MS,
    checkEditorCap,
    editorCapCounter,
    pageEventPublisher,
    contributorsTracker,
    extensions,
    presence: presenceDeps,
    contentSequenceAllocator,
    draftPublisher,
    // The authorization invalidation runtime owns the 15-second re-check tick of every realtime connection.
    recheckTickMs: 0,
  });

  /**
   * `attachWsNamespace`'s `onOpen` — collab's `resolveContext` is the
   * identity (no attach-time auth; Hocuspocus's own `onAuthenticate` hook
   * does auth downstream, from inside `handleMessage`), so the primitive
   * hands `onOpen` the raw `IncomingMessage` as its context and calls it
   * immediately. Wires one
   * `ws.WebSocket` to its Hocuspocus `ClientConnection`. Hocuspocus
   * delivers events into the connection via `handleMessage` /
   * `handleClose` — when running through the `Server` wrapper (crossws)
   * it's done by the adapter; here we do it manually so the dependency
   * on `ws` stays narrow.
   *
   * Buffer → Uint8Array: the default `binaryType` for the `ws`
   * server is `nodebuffer`, and Hocuspocus expects `Uint8Array` in
   * `handleMessage`. `Buffer` inherits from `Uint8Array` so a
   * direct pass-through is structurally valid, but we coerce
   * explicitly so a future `binaryType` flip stays safe.
   *
   * No `ws.on('error', ...)` here — the primitive already registers a
   * generic one (before `onOpen` runs) so a single bad socket can never
   * crash the process.
   */
  const { hocuspocus, invalidator } = engine;
  const onOpen = (ws: WsWebSocket, request: IncomingMessage): void => {
    // The real socket is registered before Hocuspocus sees the connection, so a revoked connection is closed at the
    // transport and not only in the Yjs protocol.
    const transportClosed = engine.registerTransport(request, ws);
    const clientConnection = hocuspocus.handleConnection(ws as never, request as never);
    ws.on('message', (data: Buffer | ArrayBuffer) => {
      // `ws` default `binaryType: 'nodebuffer'` → Buffer (extends
      // Uint8Array, structurally compatible with Hocuspocus). The
      // ArrayBuffer branch covers `binaryType: 'arraybuffer'` if it
      // ever flips. We don't request `'fragments'` mode, so the
      // `Buffer[]` shape never reaches us.
      const view: Uint8Array = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
      clientConnection.handleMessage(view);
    });
    ws.on('close', (code: number, reason: Buffer) => {
      // Recorded before Hocuspocus handles the close: no new authentication may start on this socket, while
      // connections already bound keep their decision until Hocuspocus drained what they had received.
      transportClosed();
      clientConnection.handleClose({ code, reason: reason?.toString?.() ?? '' });
    });
  };

  const wsNamespace = attachWsNamespace<IncomingMessage>(httpServer, {
    path: COLLAB_PATH,
    // Identity resolver — collab does no attach-time auth (Hocuspocus owns
    // it via its own `onAuthenticate` hook, invoked downstream from
    // `onOpen`), so every upgrade is accepted with the raw request as its
    // context.
    resolveContext: async (request) => request,
    onOpen,
    // Ask Hocuspocus to close connections politely. The primitive calls this
    // once per currently-open connection, but `closeConnections()` is
    // Hocuspocus's own engine-wide API (no single-connection variant) — it
    // already closes ALL connections, so a one-shot guard runs it exactly once
    // instead of O(N) times (each of which re-walks every connection). Clients
    // see a normal close frame and can flush their last `update` before
    // disconnecting, which `afterDrain`'s flush then persists.
    politeClose: (() => {
      let closed = false;
      return () => {
        if (closed) return;
        closed = true;
        hocuspocus.closeConnections();
      };
    })(),
    // Flush any in-flight `onStoreDocument` debounces once sockets have
    // had the drain window to deliver their final updates, before
    // stragglers are force-terminated. The next-after-debounce
    // `onStoreDocument` actually runs before we drop references to the
    // Y.Docs.
    afterDrain: () => {
      hocuspocus.flushPendingStores();
    },
  });

  debug('collab attached to http.Server (path=%s)', COLLAB_PATH);

  let didShutdown = false;
  return {
    async invalidatePages(pageIds, reason) {
      await invalidator.invalidatePages(pageIds, reason);
    },
    recheckConnections(target) {
      return engine.recheckConnections(target);
    },
    async writeLive(input) {
      const result = await engine.writeLive(input);
      if (result.kind === 'saved') {
        return { kind: 'saved', revisionId: result.revisionId, page: await persistence.committedPage(result.committed) };
      }
      if (result.kind === 'not-live') debug('writeLive: page %s is not written live: %s', input.pageId, result.reason);
      if (result.kind === 'conflict') return result;
      return { kind: result.kind };
    },
    notifyLiveRead(input) {
      engine.notifyLiveRead(input);
    },
    async shutdown() {
      // Re-entry from a second SIGINT (operator impatient with Ctrl-C)
      // or from app.ts orchestration. The first call owns the teardown.
      if (didShutdown) return;
      didShutdown = true;

      // off upgrade → closeConnections (politely) → drain wait →
      // flushPendingStores → force-terminate stragglers → wss.close().
      await wsNamespace.shutdown();

      // After the drain flushed the live documents: run the pending checkpoint jobs once more, then stop the
      // connection registry (every remaining editor slot is released once) and its re-check timer.
      try {
        await engine.shutdown();
      } catch (err) {
        console.error('[crowi:collab] engine shutdown failed:', err);
      }

      // Stop the RFC-0005 presence editing-hash refresher so its
      // `setInterval` does not outlive the collab engine. The timer is
      // already `.unref()`-d (it never blocks process exit), but a test
      // harness that calls `shutdown()` and keeps the process alive
      // would otherwise see it tick on.
      try {
        presenceDeps.shutdown();
      } catch (err) {
        console.error('[crowi:collab] presence refresher shutdown failed:', err);
      }

      // Disconnect the cap counter last. With a shared `crowi.redis`
      // this is a documented no-op, but we still await it so a
      // future per-counter client doesn't silently regress this
      // ordering.
      //
      // Note (Phase 9): registered Hocuspocus extensions
      // (`@hocuspocus/extension-redis`) define `onDestroy` lifecycle
      // hooks, but the pure `Hocuspocus` engine we use here doesn't
      // expose a `destroy()` method — only the wrapping `Server`
      // class (= the crossws adapter we replaced with our own ws
      // attach) calls extension `onDestroy`. The extension's pub +
      // sub ioredis clients therefore live until process exit,
      // which the OS reaps along with everything else. Test
      // harnesses that call `shutdown()` and keep the process alive
      // are the only ones that observe the leak; jest exits its
      // worker after the suite anyway, so this is acceptable.
      try {
        await editorCapCounter.disconnect();
      } catch (err) {
        console.error('[crowi:collab] editorCapCounter.disconnect failed during shutdown:', err);
      }
    },
  };
}
