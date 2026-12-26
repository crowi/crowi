/**
 * The realtime session behind the iOS app's editor. One Y.Doc lives for as long as its server lineage does: a fresh
 * wsToken is asked for on every (re)connect, so an expired token or a dropped socket never rebuilds the editor.
 */
import { HocuspocusProvider, type HocuspocusProviderWebsocket, WebSocketStatus } from '@hocuspocus/provider';
import * as Y from 'yjs';
import { installRemoteAwarenessSanitizer } from '../src/lib/collab-awareness-sanitize';
import { type CollabInboundGate, installCollabInboundGate, textWithHeld } from '../src/lib/collab-inbound-gate';
import { stopReasonForCloseCode } from '../src/lib/collab-stop-reason';
import { userColor } from '../src/lib/collab-user-color';
import type { CollabAwareness, CollabUserField } from '../src/lib/use-collab-document';
import { createTrackedSocket } from './delivery';
import { type LineageVerdict, lineageSurvives, serverClocks } from './lineage';
import { askNative, type StoppedReason, type TokenReply, tellNative } from './native';

export interface EditorUser {
  id: string;
  username?: string;
  name?: string;
  image?: string | null;
}

export interface SessionOptions {
  url: string;
  pageId: string;
  user: EditorUser;
}

export interface SessionCallbacks {
  /** The first sync of a document landed: bind the editor to it. Called again if the document had to be replaced. */
  onReady(session: LiveDocument): void;
  onReadonly(state: { readonly: boolean; replacing: boolean }): void;
}

export interface LiveDocument {
  doc: Y.Doc;
  text: Y.Text;
  awareness: CollabAwareness;
  undoManager: Y.UndoManager;
  gate: CollabInboundGate;
}

export type SaveResult = { ok: true; revisionId?: string } | { ok: false; code?: string; message?: string };

const PROBE_TIMEOUT_MS = 10_000;
const PROBE_CLOSE_TIMEOUT_MS = 2_000;
/** The server frees the probe's editor slot asynchronously after it sees the close. */
const SLOT_RELEASE_MS = 200;
const SAVE_TIMEOUT_MS = 10_000;
const BACKOFF_MIN_MS = 500;
const BACKOFF_MAX_MS = 8_000;
/** WebKit may never report the close of a dead socket. */
const CLOSE_WATCHDOG_MS = 3_000;
const TYPING_STAMP_MS = 750;
/** The prefix the provider puts on a failure that came from our token callback rather than from the server. */
const TOKEN_FAILURE = 'Failed to get token';

/** A token callback that was overtaken neither resolves nor rejects: the provider would act on either one. */
function never(): Promise<never> {
  return new Promise<never>(() => undefined);
}

/** Everything that belongs to one document and dies with it. */
interface DocumentState extends LiveDocument {
  provider: HocuspocusProvider;
  socket: HocuspocusProviderWebsocket;
  removeSanitizer: () => void;
  known: Map<number, number>;
  synced: boolean;
  everReady: boolean;
  /** Local changes to the text so far, and how many of them the server is known to hold. */
  editSeq: number;
  deliveredSeq: number;
  unsaved: boolean;
  saveTimedOut: boolean;
  discarded: boolean;
}

interface Probe {
  verdict: Promise<LineageVerdict>;
  cancel(): Promise<LineageVerdict>;
}

/**
 * Ask the server, on a connection of its own, whether it still has this document's history. Anything but a completed
 * sync is `'unknown'`: a slow or refused probe says nothing about the lineage. The verdict is delivered only after the
 * probe's socket has closed and the server had time to free its slot.
 */
function startProbe(url: string, pageId: string, token: string, known: Map<number, number>, ownClient: number): Probe {
  const doc = new Y.Doc();
  let finished = false;
  let resolve: (verdict: LineageVerdict) => void = () => undefined;
  const verdict = new Promise<LineageVerdict>((done) => {
    resolve = done;
  });
  const timer = setTimeout(() => finish('unknown'), PROBE_TIMEOUT_MS);
  const provider = new HocuspocusProvider({
    url,
    name: pageId,
    token,
    document: doc,
    awareness: null,
    onSynced: ({ state }) => {
      if (state) finish(lineageSurvives(known, serverClocks(doc), ownClient) ? 'same' : 'diverged');
    },
    onClose: () => finish('unknown'),
    onAuthenticationFailed: () => finish('unknown'),
  });

  function finish(result: LineageVerdict): void {
    // `onClose` arrives twice for one close.
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    const socket = provider.configuration.websocketProvider.webSocket;
    provider.destroy();
    doc.destroy();
    if (!socket) {
      resolve(result);
      return;
    }
    const released = () => setTimeout(() => resolve(result), SLOT_RELEASE_MS);
    if (socket.readyState === WebSocket.CLOSED) {
      released();
      return;
    }
    const limit = setTimeout(released, PROBE_CLOSE_TIMEOUT_MS);
    socket.addEventListener('close', () => {
      clearTimeout(limit);
      released();
    });
  }

  return {
    verdict,
    cancel: () => {
      finish('unknown');
      return verdict;
    },
  };
}

type Retry = { kind: 'closing'; immediate: boolean } | { kind: 'waiting'; timer: ReturnType<typeof setTimeout> } | null;

export class CollabSession {
  private current: DocumentState;
  private stopped = false;
  /** A refused credential before the first sync: nothing is retried, the app shows why. */
  private halted = false;
  private replacing = false;
  private tokenReadonly = false;
  private authReadonly = false;
  private generation = 0;
  private probe: Probe | null = null;
  private retry: Retry = null;
  private failures = 0;
  private closeWatchdog: ReturnType<typeof setTimeout> | undefined;
  private wasReady = false;
  private rereadRequested = false;
  private lastTypingStamp = 0;
  private readonly seenCloses = new WeakSet<object>();
  private pendingSave: { resolve: (result: SaveResult) => void; timer: ReturnType<typeof setTimeout>; editSeq: number } | null = null;

  constructor(
    private readonly options: SessionOptions,
    private readonly callbacks: SessionCallbacks,
  ) {
    this.current = this.open();
  }

  private open(): DocumentState {
    const doc = new Y.Doc();
    const text = doc.getText('content');
    // The provider's callbacks close over it, and some run before it can be built.
    // eslint-disable-next-line prefer-const
    let state: DocumentState;
    const Socket = createTrackedSocket({
      editSeq: () => state.editSeq,
      onDelivered: (seq) => {
        if (state.discarded || seq <= state.deliveredSeq) return;
        state.deliveredSeq = seq;
        this.publishSync();
      },
    });
    const socketOptions: object = { WebSocketPolyfill: Socket };

    const provider: HocuspocusProvider = new HocuspocusProvider({
      ...socketOptions,
      url: this.options.url,
      name: this.options.pageId,
      document: doc,
      token: () => this.issueToken(state),
      onAuthenticated: ({ scope }) => {
        if (state.discarded) return;
        this.cancelRetry();
        this.failures = 0;
        this.authReadonly = scope !== 'read-write';
        this.publishReadonly();
      },
      onStatus: ({ status }) => {
        // The library reports `connecting` from inside the provider's constructor, before there is a state.
        const opened = state as DocumentState | undefined;
        if (opened?.discarded) return;
        if (status === WebSocketStatus.Connecting) opened?.gate.drop();
        tellNative({ type: 'status', status });
        if (status === WebSocketStatus.Disconnected && opened) {
          // Giving up on a dead socket, the library reports this status and no `close`. Without the reset the provider
          // still counts as synced and never says so again on the next socket.
          opened.provider.onClose();
          this.goOffline(opened);
          this.handleClose(opened, undefined);
        }
      },
      onSynced: ({ state: synced }) => {
        if (!synced || state.discarded) return;
        state.synced = true;
        state.known = serverClocks(doc, doc.clientID);
        const rereadRequested = this.rereadRequested;
        this.rereadRequested = false;
        if (!state.everReady) {
          state.everReady = true;
          this.replacing = false;
          this.callbacks.onReady(state);
          this.publishReadonly();
        }
        // A rename while offline leaves nothing else to tell the app about it.
        if (this.wasReady && !rereadRequested) tellNative({ type: 'page-changed', reason: 'reconnected' });
        this.wasReady = true;
        this.publishSync();
      },
      onAuthenticationFailed: ({ reason }) => {
        if (state.discarded) return;
        this.goOffline(state);
        if (!reason.startsWith(TOKEN_FAILURE)) tellNative({ type: 'error', message: `auth failed: ${reason}` });
        if (!this.stopped && !this.halted) this.retryAfterFailure(state);
      },
      onClose: (data) => {
        // Registered on both the provider and its socket, so every close is reported twice.
        if (state.discarded || this.seenCloses.has(data)) return;
        this.seenCloses.add(data);
        this.handleClose(state, data.event?.code);
      },
      onStateless: ({ payload }) => {
        if (!state.discarded) this.receive(state, payload);
      },
    });

    const gate = installCollabInboundGate(provider);
    const awareness = provider.awareness as CollabAwareness;
    // Before the editor's cursor renderer and the peer list, which both read the states it repairs.
    const removeSanitizer = installRemoteAwarenessSanitizer(awareness);
    awareness.setLocalStateField('user', {
      id: this.options.user.id,
      username: this.options.user.username,
      name: this.options.user.name?.trim() || this.options.user.username || this.options.user.id,
      image: this.options.user.image ?? null,
      ...userColor(this.options.user.id),
    });
    awareness.on('change', () => this.publishPeers(awareness));

    state = {
      doc,
      text,
      awareness,
      undoManager: new Y.UndoManager(text),
      gate,
      provider,
      socket: provider.configuration.websocketProvider,
      removeSanitizer,
      known: new Map(),
      synced: false,
      everReady: false,
      editSeq: 0,
      deliveredSeq: 0,
      unsaved: false,
      saveTimedOut: false,
      discarded: false,
    };

    doc.on('afterTransaction', (transaction: Y.Transaction) => {
      if (state.discarded) return;
      if (!transaction.local) {
        if (state.synced) state.known = serverClocks(doc, doc.clientID);
        return;
      }
      if (transaction.changed.size === 0) return;
      state.editSeq += 1;
      state.unsaved = true;
      const now = Date.now();
      if (now - this.lastTypingStamp >= TYPING_STAMP_MS) {
        this.lastTypingStamp = now;
        awareness.setLocalStateField('typingAt', now);
      }
      this.publishSync();
    });

    return state;
  }

  private goOffline(state: DocumentState): void {
    state.gate.suspend();
    state.synced = false;
    this.publishSync();
  }

  private async issueToken(state: DocumentState): Promise<string> {
    const generation = ++this.generation;
    const overtaken = () => generation !== this.generation || state.discarded;
    if (this.stopped || this.halted) {
      state.provider.disconnect();
      throw new Error('editing stopped');
    }
    if (this.probe) {
      await this.probe.cancel();
      if (overtaken()) return never();
    }

    let reply: TokenReply;
    try {
      reply = (await askNative({ type: 'token' })) as TokenReply;
    } catch (err) {
      if (overtaken()) return never();
      this.tokenFailed(state, err instanceof Error ? err.message : String(err));
      throw err;
    }
    if (overtaken()) return never();
    this.tokenReadonly = reply.readonly;
    this.publishReadonly();
    if (!state.everReady) return reply.wsToken;

    // Every connect after the first sync checks the history before this document may sync again.
    const probe = startProbe(this.options.url, this.options.pageId, reply.wsToken, state.known, state.doc.clientID);
    this.probe = probe;
    const verdict = await probe.verdict;
    if (this.probe === probe) this.probe = null;
    if (overtaken()) return never();
    if (verdict === 'unknown') throw new Error('the lineage could not be checked');
    if (verdict === 'diverged') {
      this.replaceDocument(state);
      return never();
    }
    return reply.wsToken;
  }

  /** `message` is the app's reply: `not found`, `unauthorized`, `insufficient scope` or anything else. */
  private tokenFailed(state: DocumentState, message: string): void {
    const refused = message === 'unauthorized' || message === 'insufficient scope';
    if (state.everReady && (refused || message === 'not found')) {
      this.stop(message === 'not found' ? 'gone' : message === 'unauthorized' ? 'unauthorized' : 'forbidden');
      return;
    }
    tellNative({ type: 'error', message });
    if (refused) this.halt(state);
  }

  private halt(state: DocumentState): void {
    this.halted = true;
    this.cancelRetry();
    state.socket.stopConnectionAttempt();
    state.provider.disconnect();
  }

  private handleClose(state: DocumentState, code: number | undefined): void {
    this.generation += 1;
    state.synced = false;
    clearTimeout(this.closeWatchdog);
    const reason = stopReasonForCloseCode(code);
    if (reason === 'revoked') {
      this.stop('revoked');
      return;
    }
    if (reason === 'epoch-changed' && !this.stopped) this.requestReread('epoch-changed');
    if (this.retry?.kind === 'closing') this.scheduleConnect(state, this.retry.immediate ? 0 : this.nextBackoff());
    this.publishSync();
  }

  private requestReread(reason: string): void {
    this.rereadRequested = true;
    tellNative({ type: 'page-changed', reason });
  }

  /**
   * The provider leaves the socket open after a failed authentication, so it is closed here and reopened after a
   * pause. `stopConnectionAttempt` keeps the library's own retryer from opening a second socket.
   */
  private retryAfterFailure(state: DocumentState): void {
    if (this.retry) return;
    state.socket.stopConnectionAttempt();
    if (!state.socket.webSocket) {
      state.provider.disconnect();
      this.scheduleConnect(state, this.nextBackoff());
      return;
    }
    this.retry = { kind: 'closing', immediate: false };
    this.armCloseWatchdog(state);
    state.provider.disconnect();
  }

  private nextBackoff(): number {
    return Math.min(BACKOFF_MIN_MS * 2 ** this.failures++, BACKOFF_MAX_MS);
  }

  /** Never connects synchronously: during a close callback the socket still says connected and `connect()` does nothing. */
  private scheduleConnect(state: DocumentState, delayMs: number): void {
    this.retry = {
      kind: 'waiting',
      timer: setTimeout(() => {
        this.retry = null;
        void state.socket.connect();
      }, delayMs),
    };
  }

  private cancelRetry(): void {
    if (this.retry?.kind === 'waiting') clearTimeout(this.retry.timer);
    this.retry = null;
  }

  private armCloseWatchdog(state: DocumentState): void {
    clearTimeout(this.closeWatchdog);
    // Emitting `close` (rather than calling `onClose`) also resets the provider's `synced`; a later real close is not
    // heard, because the socket's listeners are removed with it.
    const socket = state.socket as unknown as { emit(name: 'close', data: { event: { code: number; reason: string } }): void };
    this.closeWatchdog = setTimeout(() => socket.emit('close', { event: { code: 4408, reason: 'forced' } }), CLOSE_WATCHDOG_MS);
  }

  /** Coming back to the foreground, or told to reload: a socket that died while suspended may not know it yet. */
  reconnect(): void {
    if (this.stopped || this.halted) return;
    const state = this.current;
    const { socket } = state;
    if (this.retry?.kind === 'closing') {
      this.retry.immediate = true;
    } else if (this.retry?.kind === 'waiting') {
      this.cancelRetry();
      void socket.connect();
    } else if (socket.status === WebSocketStatus.Connected) {
      // `disconnect()` then `connect()` would leave it closed for good: closing the socket alone lets the provider
      // reconnect. A socket that has received nothing still counts as connecting to the library's retryer.
      socket.stopConnectionAttempt();
      this.armCloseWatchdog(state);
      socket.webSocket?.close();
    } else if (socket.status === WebSocketStatus.Disconnected) {
      void socket.connect();
    }
  }

  stopEditing(): void {
    this.stop('gone');
  }

  private stop(reason: StoppedReason): void {
    if (this.stopped) return;
    this.stopped = true;
    this.generation += 1;
    void this.probe?.cancel();
    this.cancelRetry();
    clearTimeout(this.closeWatchdog);
    const state = this.current;
    // Where the server's copy is being rebuilt or removed, delivered text is not safe either.
    const keep = reason === 'revoked' || reason === 'gone' ? state.unsaved : this.isUnsent(state);
    tellNative({ type: 'stopped', reason, text: textWithHeld(state.doc, state.gate), keep });
    this.publishReadonly();
    state.socket.stopConnectionAttempt();
    state.provider.disconnect();
  }

  /** The server's history moved on without us: hand the unsaved text to the app, then start over. */
  private replaceDocument(state: DocumentState): void {
    if (state.unsaved) tellNative({ type: 'diverged', text: textWithHeld(state.doc, state.gate) });
    // Typing into the old view would be lost with the old document.
    this.replacing = true;
    this.publishReadonly();
    this.discard(state);
    this.generation += 1;
    this.cancelRetry();
    clearTimeout(this.closeWatchdog);
    this.failures = 0;
    this.settleSave({ ok: false, code: 'NOT_READY' });
    this.current = this.open();
    this.publishSync();
  }

  private discard(state: DocumentState): void {
    state.discarded = true;
    state.removeSanitizer();
    state.undoManager.destroy();
    state.gate.dispose();
    state.provider.destroy();
    state.doc.destroy();
  }

  private publishReadonly(): void {
    const readonly = this.stopped || this.tokenReadonly || this.authReadonly;
    this.callbacks.onReadonly({ readonly, replacing: this.replacing });
    tellNative({ type: 'readonly', readonly, replacing: this.replacing });
  }

  private isUnsent(state: DocumentState): boolean {
    return state.unsaved && state.editSeq > state.deliveredSeq;
  }

  private publishSync(): void {
    const state = this.current;
    const unsent = this.isUnsent(state);
    // The app keeps a copy while the server may not have the text, so a killed web view loses nothing.
    tellNative({ type: 'sync', synced: state.synced, unsent, text: unsent ? textWithHeld(state.doc, state.gate) : null });
  }

  private publishPeers(awareness: CollabAwareness): void {
    const peers = [...awareness.getStates()]
      .filter(([clientId]) => clientId !== awareness.clientID)
      .flatMap(([clientId, state]) => {
        const user = state.user as Partial<CollabUserField> | undefined;
        if (!user) return [];
        const { id = '', username = '', name = '', image = null, color = '' } = user;
        return [{ clientId, id, username, name, image, color }];
      });
    // One face per person, however many tabs or devices they have open.
    tellNative({ type: 'peers', peers: [...new Map(peers.map((peer) => [peer.id || String(peer.clientId), peer])).values()] });
  }

  save(): Promise<SaveResult> {
    const state = this.current;
    if (!state.synced || this.stopped || this.tokenReadonly || this.authReadonly || this.replacing) {
      return Promise.resolve({ ok: false, code: 'NOT_READY' });
    }
    if (this.pendingSave) return Promise.resolve({ ok: false, code: 'BUSY' });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        state.saveTimedOut = true;
        this.settleSave({ ok: false, code: 'TIMEOUT' });
      }, SAVE_TIMEOUT_MS);
      this.pendingSave = { resolve, timer, editSeq: state.editSeq };
      state.provider.sendStateless(JSON.stringify({ kind: 'crowi:save' }));
    });
  }

  private settleSave(result: SaveResult): void {
    if (!this.pendingSave) return;
    clearTimeout(this.pendingSave.timer);
    this.pendingSave.resolve(result);
    this.pendingSave = null;
  }

  private receive(state: DocumentState, payload: string): void {
    let message: { kind?: unknown; revisionId?: string; code?: string; message?: string; reason?: unknown };
    try {
      message = JSON.parse(payload);
    } catch {
      return;
    }
    if (message?.kind === 'crowi:save-ok') {
      // The server saved the text it had when asked. After a timeout the answer cannot be told apart from an older
      // one, so it never clears the flag again for this document.
      if (this.pendingSave && !state.saveTimedOut && state.editSeq === this.pendingSave.editSeq) state.unsaved = false;
      this.publishSync();
      this.settleSave({ ok: true, revisionId: message.revisionId });
    } else if (message?.kind === 'crowi:save-error') {
      this.settleSave({ ok: false, code: message.code, message: message.message });
    } else if (message?.kind === 'crowi:force-reload' && !this.stopped) {
      this.requestReread(typeof message.reason === 'string' ? message.reason : '');
      this.reconnect();
    }
  }
}
