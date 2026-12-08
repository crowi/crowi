import { randomUUID } from 'node:crypto';
import type { SerializedAccessVectorV1, WsCredentialRef } from '@crowi/api-contract';
import Debug from 'debug';
import type * as Y from 'yjs';
import type { DocEpochStore } from './doc-epoch';
import type { CollabAuthorizationPort, CollabDecision, CollabProbeResult } from './models';
import { type CollabContext, type EditorCapCounter, noopEditorCapCounter } from './types';

const debug = Debug('crowi:collab:authorization');

/**
 * The live connection registry of one collab engine: who is connected, the last authorization decision each
 * connection holds, and the real socket each one rides on. A decision is re-checked on notification and on a fixed
 * tick, together with the credential it was opened with; a definite loss closes the real WebSocket, while an uncertain
 * answer (still checking, a failed read, a pending transition) keeps the last definite decision and never turns into a
 * denial.
 *
 * A connection is keyed by a server-minted id, never by the context object: Hocuspocus copies the context into new
 * objects (hook payloads, token sync), so identity lookups would silently miss.
 */

export type RecheckTarget = { pageId: string } | { userId: string } | 'all';

export type CollabCloseReason = 'page-access-revoked' | 'page-lifecycle-changed' | 'collab-unavailable' | 'forbidden-message' | 'credential-revoked';

const CLOSE_CODES: Readonly<Record<CollabCloseReason, number>> = {
  'page-access-revoked': 4403,
  'page-lifecycle-changed': 4409,
  'collab-unavailable': 1013,
  'forbidden-message': 4403,
  // "Stale token", not "access lost": the client fetches a fresh token, which a still-valid credential is given.
  'credential-revoked': 4401,
};

/** The real socket a connection rides on. `close` must reach the transport, not only the Yjs protocol. */
export interface CollabTransport {
  close(code: number, reason: string): void;
}

/** The slice of a Hocuspocus `Connection` the registry binds to. */
export interface CollabBindableConnection {
  readonly document: Y.Doc;
}

export type CollabAccessPhase = 'decided' | 'checking' | 'failed';

export interface CollabAccessSnapshot {
  readonly connectionId: string;
  readonly userId: string;
  readonly pageId: string;
  readonly open: boolean;
  readonly lastDecided: Readonly<{ read: CollabDecision; edit: CollabDecision }>;
  readonly phase: CollabAccessPhase;
  readonly readonly: boolean;
  readonly epoch: number;
  readonly av: SerializedAccessVectorV1;
  /** The document this connection is bound to, once the first message bound it. */
  readonly document: Y.Doc | null;
}

/** A handle onto one registered connection. `current()` is a snapshot of that moment. */
export interface CollabConnectionAccess {
  readonly connectionId: string;
  current(): CollabAccessSnapshot;
}

/** Every identity, closed or unknown connection is refused with the same generic error. */
export class CollabNotAuthorizedError extends Error {
  readonly code = 4403;
  readonly reason = 'not-authorized';

  constructor() {
    super('not authorized');
    this.name = 'CollabNotAuthorizedError';
  }
}

export interface CreateCollabAuthorizationRecheckerOptions {
  authorization: CollabAuthorizationPort;
  /** Document-epoch store shared with the load hook: an epoch check compares the bound document's own epoch too. */
  docEpochs: Pick<DocEpochStore, 'documentEpoch'>;
  editorCapCounter?: EditorCapCounter;
  /** Re-check tick; defaults to 15 s. `0` disables the timer (tests drive `recheckConnections` themselves). */
  tickMs?: number;
  /** Per-probe deadline; defaults to 5 s. */
  deadlineMs?: number;
  /** Concurrent probes; defaults to 32. */
  concurrency?: number;
}

export interface CollabAuthorizationRechecker {
  /** Register a freshly authenticated connection. Refused once the transport closed or the registry stopped. */
  createAccess(
    context: Omit<CollabContext, 'connectionId'>,
    decisions: Readonly<{ read: CollabDecision; edit: CollabDecision }>,
    transport: CollabTransport | null,
  ): CollabConnectionAccess;
  accessFor(context: Pick<CollabContext, 'connectionId' | 'userId' | 'pageId' | 'epoch'>): CollabConnectionAccess;
  bindConnection(connection: CollabBindableConnection, context: Pick<CollabContext, 'connectionId' | 'userId' | 'pageId' | 'epoch'>): CollabConnectionAccess;
  /** Acquire the connection's editor slot; `false` when the cap is full. A slot acquired after the connection went away is released at once. */
  acquireEditorSlot(id: string): Promise<boolean>;
  /** Fix the readonly the connection is admitted with; only before it is bound. */
  admit(id: string, readonly: boolean): void;
  /** Record a definite decision taken outside a re-check (a fresh probe at document creation or token sync). */
  recordDecisions(id: string, result: CollabProbeResult): void;
  disposeAccess(id: string): Promise<void>;
  closeAccess(id: string, reason: CollabCloseReason): void;
  recheckConnections(target: RecheckTarget): Promise<void>;
  /** Map the upgrade request to its real socket. The returned callback records the transport closed. */
  registerTransport(request: object, transport: CollabTransport): () => void;
  /** The transport registered for an upgrade request, or null. */
  transportFor(request: object): CollabTransport | null;
  stop(): Promise<void>;
}

interface TransportState {
  readonly socket: CollabTransport;
  closed: boolean;
  readonly accesses: Set<string>;
}

interface AccessState {
  readonly id: string;
  readonly userId: string;
  readonly pageId: string;
  readonly epoch: number;
  readonly av: SerializedAccessVectorV1;
  readonly credential: WsCredentialRef;
  readonly transport: TransportState | null;
  readonly: boolean;
  /** Admitted editable: a confirmed edit loss closes it. */
  editable: boolean;
  open: boolean;
  disposed: boolean;
  lastDecided: { read: CollabDecision; edit: CollabDecision };
  phase: CollabAccessPhase;
  connection: CollabBindableConnection | null;
  slot: { acquired: boolean; released: boolean };
  checking: Promise<void> | null;
  dirty: boolean;
  generation: number;
}

const DEFAULT_TICK_MS = 15_000;
const DEFAULT_DEADLINE_MS = 5_000;
const DEFAULT_CONCURRENCY = 32;

const isDeny = (decision: CollabDecision): boolean => decision === 'deny-hidden' || decision === 'deny-forbidden';

export function createCollabAuthorizationRechecker(options: CreateCollabAuthorizationRecheckerOptions): CollabAuthorizationRechecker {
  const port = options.authorization;
  const capCounter = options.editorCapCounter ?? noopEditorCapCounter;
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
  const tickMs = options.tickMs ?? DEFAULT_TICK_MS;

  const accesses = new Map<string, AccessState>();
  const byConnection = new WeakMap<CollabBindableConnection, string>();
  const transports = new WeakMap<object, TransportState>();
  let stopped = false;

  // The probe slots: a query that outlives its deadline keeps holding its slot until it settles.
  let inFlight = 0;
  const waiting: Array<() => void> = [];
  const acquireProbeSlot = async (): Promise<void> => {
    if (inFlight < concurrency) {
      inFlight += 1;
      return;
    }
    await new Promise<void>((resolve) => waiting.push(resolve));
    inFlight += 1;
  };
  const releaseProbeSlot = (): void => {
    inFlight -= 1;
    const next = waiting.shift();
    if (next) next();
  };

  const stateOf = (id: string): AccessState => {
    const state = accesses.get(id);
    if (!state || state.disposed) throw new CollabNotAuthorizedError();
    return state;
  };

  const matches = (state: AccessState, context: Pick<CollabContext, 'userId' | 'pageId' | 'epoch'>): boolean =>
    state.userId === context.userId && state.pageId === context.pageId && state.epoch === context.epoch;

  const snapshot = (state: AccessState): CollabAccessSnapshot =>
    Object.freeze({
      connectionId: state.id,
      userId: state.userId,
      pageId: state.pageId,
      open: state.open,
      lastDecided: Object.freeze({ ...state.lastDecided }),
      phase: state.phase,
      readonly: state.readonly,
      epoch: state.epoch,
      av: state.av,
      document: state.connection?.document ?? null,
    });

  const handleOf = (state: AccessState): CollabConnectionAccess =>
    Object.freeze({
      connectionId: state.id,
      current: () => snapshot(state),
    });

  const releaseSlotOnce = async (state: AccessState): Promise<void> => {
    if (!state.slot.acquired || state.slot.released) return;
    state.slot.released = true;
    try {
      await capCounter.release(state.pageId, state.userId, state.id);
    } catch {
      // The error text of a Redis-backed counter can carry the Redis host: log the fixed reason only.
      console.warn(`[crowi:collab] editor slot release failed (non-blocking): page=${state.pageId} connection=${state.id}`);
    }
  };

  async function disposeAccess(id: string): Promise<void> {
    const state = accesses.get(id);
    if (!state || state.disposed) return;
    state.disposed = true;
    state.open = false;
    accesses.delete(id);
    state.transport?.accesses.delete(id);
    await releaseSlotOnce(state);
  }

  function closeAccess(id: string, reason: CollabCloseReason): void {
    const state = accesses.get(id);
    if (!state) return;
    // Every connection on the same socket is closed with it: the socket is what is torn down.
    const siblings = state.transport ? [...state.transport.accesses].map((sibling) => accesses.get(sibling)).filter((s): s is AccessState => !!s) : [state];
    for (const sibling of siblings) sibling.open = false;
    state.open = false;
    debug('closing connection %s (page=%s user=%s): %s', id, state.pageId, state.userId, reason);
    const socket = state.transport?.socket ?? (state.connection as { webSocket?: CollabTransport } | null)?.webSocket ?? null;
    if (!socket) return;
    try {
      socket.close(CLOSE_CODES[reason], reason);
    } catch (err) {
      debug('socket close failed for %s: %s', id, (err as Error).message);
    }
  }

  /** Apply one definite answer to a connection's last decision; closes it when the answer says so. */
  function applyResult(state: AccessState, result: CollabProbeResult): void {
    if (!state.open || state.disposed) return;
    if (result.kind === 'denied') {
      closeAccess(state.id, 'page-access-revoked');
      return;
    }
    // A generation change is decided before anything else: whatever the decisions say, this connection is
    // attached to a document generation the Page has left.
    const boundEpoch = state.connection ? options.docEpochs.documentEpoch(state.connection.document) : undefined;
    if (result.facts.epoch !== state.epoch || (boundEpoch !== undefined && boundEpoch !== result.facts.epoch)) {
      closeAccess(state.id, 'page-lifecycle-changed');
      return;
    }
    if (result.facts.contentType === 'artifact' || result.facts.status === 'deleted') {
      closeAccess(state.id, 'page-access-revoked');
      return;
    }
    const { read, edit } = result.decisions;
    if (read === 'pending') {
      state.phase = 'decided';
      return;
    }
    if (isDeny(read)) {
      closeAccess(state.id, 'page-access-revoked');
      return;
    }
    state.lastDecided.read = read;
    if (edit !== 'pending') state.lastDecided.edit = edit;
    state.phase = 'decided';
    if (state.editable && isDeny(edit)) closeAccess(state.id, 'page-access-revoked');
  }

  async function runCheck(state: AccessState): Promise<void> {
    await acquireProbeSlot();
    const generation = ++state.generation;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!state.open || state.disposed || stopped) return;
      state.phase = 'checking';
      const probe = port.probe(state.pageId, state.userId);
      const credential = port.checkCredential(state.userId, state.credential, state.editable ? 'pages:write' : 'pages:read');
      const deadline = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), deadlineMs);
        timer.unref?.();
      });
      const settle = <T>(query: Promise<T>) =>
        Promise.race([
          query.then(
            (value) => ({ value }) as const,
            () => 'error' as const,
          ),
          deadline,
        ]);
      const [probed, checked] = await Promise.all([settle(probe), settle(credential)]);
      const current = generation === state.generation && state.open && !state.disposed && !stopped;
      // A revoked credential closes whatever became of the probe; an unreadable one says nothing.
      if (current && typeof checked === 'object' && checked.value === 'revoked') closeAccess(state.id, 'credential-revoked');
      if (probed === 'timeout' || probed === 'error') {
        if (generation === state.generation && state.open && !state.disposed) state.phase = 'failed';
      } else if (generation === state.generation && !stopped) {
        applyResult(state, probed.value);
      }
      // A query that outlived its deadline keeps its probe slot until it settles; its answer is discarded.
      if (probed === 'timeout') await probe.catch(() => undefined);
      if (checked === 'timeout') await credential.catch(() => undefined);
    } finally {
      if (timer) clearTimeout(timer);
      releaseProbeSlot();
    }
  }

  /** Check one connection; a request that arrives during a check is folded into one follow-up check. */
  function requestCheck(state: AccessState): Promise<void> {
    if (state.checking) {
      state.dirty = true;
      return state.checking;
    }
    const loop = async (): Promise<void> => {
      do {
        state.dirty = false;
        await runCheck(state);
      } while (state.dirty && state.open && !state.disposed && !stopped);
    };
    state.checking = loop().finally(() => {
      state.checking = null;
    });
    return state.checking;
  }

  async function recheckConnections(target: RecheckTarget): Promise<void> {
    if (stopped) return;
    const selected = [...accesses.values()].filter((state) => {
      if (!state.open || state.disposed) return false;
      if (target === 'all') return true;
      return 'pageId' in target ? state.pageId === target.pageId : state.userId === target.userId;
    });
    await Promise.all(selected.map((state) => requestCheck(state)));
  }

  const timer = tickMs > 0 ? setInterval(() => void recheckConnections('all'), tickMs) : null;
  timer?.unref?.();

  return {
    createAccess(context, decisions, transport) {
      if (stopped) throw new CollabNotAuthorizedError();
      const transportState = transport ? (transports.get(transport) ?? null) : null;
      if (transportState?.closed) throw new CollabNotAuthorizedError();
      const id = randomUUID();
      const state: AccessState = {
        id,
        userId: context.userId,
        pageId: context.pageId,
        epoch: context.epoch,
        av: context.av,
        credential: context.credential,
        transport: transportState,
        readonly: context.readonly,
        editable: !context.readonly,
        open: true,
        disposed: false,
        lastDecided: { read: decisions.read, edit: decisions.edit },
        phase: 'decided',
        connection: null,
        slot: { acquired: false, released: false },
        checking: null,
        dirty: false,
        generation: 0,
      };
      accesses.set(id, state);
      transportState?.accesses.add(id);
      return handleOf(state);
    },
    accessFor(context) {
      const state = stateOf(context.connectionId);
      if (!matches(state, context)) throw new CollabNotAuthorizedError();
      return handleOf(state);
    },
    bindConnection(connection, context) {
      const state = stateOf(context.connectionId);
      if (!matches(state, context)) throw new CollabNotAuthorizedError();
      const bound = byConnection.get(connection);
      if (bound !== undefined && bound !== state.id) throw new CollabNotAuthorizedError();
      if (state.connection && state.connection !== connection) throw new CollabNotAuthorizedError();
      if (!state.connection) {
        state.connection = connection;
        byConnection.set(connection, state.id);
      }
      return handleOf(state);
    },
    async acquireEditorSlot(id) {
      const state = stateOf(id);
      const result = await capCounter.tryAcquire(state.pageId, state.userId, state.id);
      if (!result.acquired) return false;
      state.slot.acquired = true;
      // The connection went away while the acquire was in flight: give the slot back at once.
      if (state.disposed || !state.open) {
        await releaseSlotOnce(state);
        return false;
      }
      return true;
    },
    admit(id, readonly) {
      const state = stateOf(id);
      if (state.connection) throw new CollabNotAuthorizedError();
      state.readonly = readonly;
      state.editable = !readonly;
    },
    recordDecisions(id, result) {
      const state = accesses.get(id);
      if (state) applyResult(state, result);
    },
    disposeAccess,
    closeAccess,
    recheckConnections,
    registerTransport(request, socket) {
      const state: TransportState = { socket, closed: false, accesses: new Set() };
      transports.set(request, state);
      transports.set(socket, state);
      return () => {
        state.closed = true;
        // A connection still authenticating or loading has no Hocuspocus connection to drain: it goes now. A bound
        // one keeps its decision until Hocuspocus has drained what it already received and fires onDisconnect.
        for (const id of [...state.accesses]) {
          const access = accesses.get(id);
          if (access && !access.connection) void disposeAccess(id);
        }
      };
    },
    transportFor(request) {
      return transports.get(request)?.socket ?? null;
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      if (timer) clearInterval(timer);
      await Promise.all([...accesses.keys()].map((id) => disposeAccess(id)));
    },
  };
}
