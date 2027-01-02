/**
 * The real-engine harness of the realtime authorization tests (RFC-0026 D-1..D-6).
 *
 * Jest's CJS runtime cannot load `@hocuspocus/server` (its `crossws` adapter is ESM-only), so the integration tests run
 * a real engine here, in a `tsx` child process, and drive it over a line protocol. This process boots a real Crowi on
 * the test file's own database, builds the engine with `createCollabServer` exactly as `attachCollabServer` does —
 * the api's real persistence and authorization adapters, a real `http.Server` and `ws` upgrade with the transport
 * registered before Hocuspocus sees the socket — and wraps each port method in a fault point the test can hold,
 * delay or fail. With `CROWI_RT_REDIS_URL` set it also attaches the real Redis relay, so two harnesses behave as
 * two replicas.
 *
 * Protocol: one JSON line `{"ready":true,"port":N}` on stdout once listening; then requests `{id, op, args}` on stdin,
 * each answered by `{id, ok, result}` or `{id, ok: false, error}` on stdout. Any other stdout line is noise to ignore.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import type { WsCredentialRef } from '@crowi/api-contract';
import type {
  CollabAuthorizationPort,
  CollabDecision,
  CollabPersistencePort,
  EditorCapCounter,
  InvalidateReason,
  LiveReadNotifyInput,
  LiveWriteInput,
  RecheckTarget,
} from '@crowi/collab';
import type { Document, Extension } from '@hocuspocus/server';
import Crowi from 'src/crowi';
import { createWsTokenUtil } from 'src/util/ws-token';
import { WebSocketServer, type WebSocket as WsWebSocket } from 'ws';
import { createCollabAuthorizationAdapter } from './authorization';
import { buildCollabRedisExtension } from './extension-redis';
import { createCollabPersistenceAdapter } from './persistence';
import { createFuzzSupport } from './realtime-fuzz-test-support';

interface FaultPoint {
  fail: number;
  delayMs: number;
  hold: { promise: Promise<void>; release: () => void } | null;
  entered: number;
}

const faults = new Map<string, FaultPoint>();
const pointOf = (name: string): FaultPoint => {
  let point = faults.get(name);
  if (!point) {
    point = { fail: 0, delayMs: 0, hold: null, entered: 0 };
    faults.set(name, point);
  }
  return point;
};

/** Run a fault point: count the entry, wait on a hold, delay, then fail if armed. */
async function pass(name: string): Promise<void> {
  const point = pointOf(name);
  point.entered += 1;
  if (point.hold) await point.hold.promise;
  if (point.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, point.delayMs));
  if (point.fail > 0) {
    point.fail -= 1;
    throw new Error(`fault injected at ${name}`);
  }
}

function wrapPort<T extends object>(prefix: string, port: T): T {
  const wrapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(port)) {
    if (typeof value !== 'function') continue;
    const fn = value as (...args: unknown[]) => unknown;
    // `<point>` runs before the call (a failure means the call never happened); `<point>:after` runs after it (a
    // failure is an answer lost after the call took effect).
    wrapped[key] = (...args: unknown[]) => {
      if (fn.constructor.name !== 'AsyncFunction') return fn(...args);
      return pass(`${prefix}.${key}`)
        .then(() => fn(...args))
        .then(async (result) => {
          await pass(`${prefix}.${key}:after`);
          return result;
        });
    };
  }
  return wrapped as T;
}

/** Per-actor decision overrides on top of the real probe (its vector and facts stay real). */
const decisionOverrides = new Map<string, { read: CollabDecision; edit: CollabDecision } | 'denied'>();
let probeCalls = 0;

const capCalls: Array<{ method: 'tryAcquire' | 'release'; pageId: string; userId: string; slot: string }> = [];
let capFull = false;
const capCounter: EditorCapCounter = {
  maxEditorsPerPage: 20,
  async peek() {
    return { count: 0, cap: 20 };
  },
  async tryAcquire(pageId, userId, slot) {
    await pass('cap.tryAcquire');
    capCalls.push({ method: 'tryAcquire', pageId, userId, slot });
    return { acquired: !capFull, count: 1, cap: 20 };
  },
  async release(pageId, userId, slot) {
    capCalls.push({ method: 'release', pageId, userId, slot });
  },
  async disconnect() {},
};

function write(line: unknown): void {
  process.stdout.write(`${JSON.stringify(line)}\n`);
}

async function main(): Promise<void> {
  const mongoUri = process.env.CROWI_RT_MONGO_URI;
  if (!mongoUri) throw new Error('realtime-test-harness: CROWI_RT_MONGO_URI is required');
  const rootDir = path.join(__dirname, '../..');
  const env: Record<string, string | undefined> = {
    ...process.env,
    PORT: '13099',
    MONGO_URI: mongoUri,
    BASE_URL: 'http://localhost:13001',
    CLIENT_URL: 'http://localhost:13001',
    REDIS_URL: '',
  };
  const crowi = new Crowi(rootDir, env as NodeJS.ProcessEnv);
  await crowi.init();

  const realAuthorization = createCollabAuthorizationAdapter(crowi);
  const authorization: CollabAuthorizationPort = {
    async probe(pageId, userId) {
      probeCalls += 1;
      await pass('authorization.probe');
      const real = await realAuthorization.probe(pageId, userId);
      const override = decisionOverrides.get(userId) ?? decisionOverrides.get('*');
      if (!override || real.kind !== 'versioned') return real;
      if (override === 'denied') return { kind: 'denied' };
      return { ...real, decisions: override };
    },
    async readCollabAdmissionFacts(pageId) {
      await pass('authorization.readCollabAdmissionFacts');
      return realAuthorization.readCollabAdmissionFacts(pageId);
    },
    async checkCredential(userId, cred, scope) {
      await pass('authorization.checkCredential');
      return realAuthorization.checkCredential(userId, cred, scope);
    },
  };
  const realPersistence = createCollabPersistenceAdapter(crowi);
  const fuzz = createFuzzSupport(crowi);
  const persistence: CollabPersistencePort = fuzz.observe(wrapPort('persistence', realPersistence));

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const collab = require('@crowi/collab') as typeof import('@crowi/collab');
  const docEpochs = collab.createDocEpochStore();
  const extensions: Extension[] = [];
  const redisUrl = process.env.CROWI_RT_REDIS_URL;
  if (redisUrl) {
    const fakeCrowi = {
      redis: {},
      redisUrl,
      getBaseUrl: () => 'https://collab-rt-harness.example.com',
      getEnv: () => ({}) as NodeJS.ProcessEnv,
    } as unknown as Crowi;
    const extension = buildCollabRedisExtension(fakeCrowi, (document) => docEpochs.documentEpoch(document));
    if (!extension) throw new Error('realtime-test-harness: the Redis relay was not built');
    if (process.env.CROWI_RT_REDIS_MAX_RETRIES) {
      // ioredis gives up on queued commands after this many reconnects; its default takes about ten seconds to reach.
      const { pub, sub } = extension as unknown as Record<'pub' | 'sub', { options: { maxRetriesPerRequest: number } }>;
      for (const client of [pub, sub]) client.options.maxRetriesPerRequest = Number(process.env.CROWI_RT_REDIS_MAX_RETRIES);
    }
    extensions.push(extension);
  }
  // Every document instance the engine loads, per page in load order. The registry answers by name, so after an
  // invalidation detaches a document only these references still reach it.
  const instances = new Map<string, Array<{ document: Document; unloadsSettled: number }>>();
  extensions.push({
    async afterLoadDocument({ document, documentName }: { document: Document; documentName: string }) {
      const list = instances.get(documentName) ?? [];
      list.push({ document, unloadsSettled: 0 });
      instances.set(documentName, list);
      await pass('engine.afterLoadDocument');
    },
    async beforeUnloadDocument() {
      await pass('engine.beforeUnloadDocument');
    },
  } as Extension);

  const draftsPublished: string[] = [];
  const engine = collab.createCollabServer({
    persistence,
    authorization,
    wsTokenUtil: createWsTokenUtil(),
    draftPublisher: async (pageId) => {
      draftsPublished.push(String(pageId));
      return { status: 'skipped' };
    },
    editorCapCounter: capCounter,
    extensions,
    docEpochs,
    debounce: Number(process.env.CROWI_RT_DEBOUNCE ?? 50),
    maxDebounce: Number(process.env.CROWI_RT_MAX_DEBOUNCE ?? 200),
    recheckTickMs: Number(process.env.CROWI_RT_TICK_MS ?? 0),
    recheckDeadlineMs: Number(process.env.CROWI_RT_DEADLINE_MS ?? 5000),
    invalidateGraceMs: Number(process.env.CROWI_RT_GRACE_MS ?? 100),
    // The drain runs through a fault point so a test can hold it past the grace. `CROWI_RT_DRAIN_DELAY_MS` starts it
    // sooner than the grace, so a test can keep the drain window open by the hold alone, not by the clock.
    invalidateSchedule: (fn, ms) => {
      setTimeout(() => void pass('engine.invalidateDrain').then(fn), Number(process.env.CROWI_RT_DRAIN_DELAY_MS ?? ms));
    },
    checkpointRetryBaseMs: Number(process.env.CROWI_RT_RETRY_MS ?? 5000),
    shutdownPersistLimitMs: process.env.CROWI_RT_PERSIST_LIMIT_MS ? Number(process.env.CROWI_RT_PERSIST_LIMIT_MS) : undefined,
  });
  const { hocuspocus } = engine;
  // Count each instance's settled unloads: an unload that removes nothing leaves no other trace to wait on.
  const unloadDocument = hocuspocus.unloadDocument.bind(hocuspocus);
  hocuspocus.unloadDocument = async (document: Document) => {
    try {
      return await unloadDocument(document);
    } finally {
      const entry = instances.get(document.name)?.find((candidate) => candidate.document === document);
      if (entry) entry.unloadsSettled += 1;
    }
  };

  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let openTransports = 0;
  server.on('upgrade', (request, socket, head) => {
    wss.handleUpgrade(request, socket, head, (ws: WsWebSocket) => {
      const transportClosed = engine.registerTransport(request, ws);
      openTransports += 1;
      const clientConnection = hocuspocus.handleConnection(ws as never, request as never);
      ws.on('message', (data: Buffer | ArrayBuffer) => {
        clientConnection.handleMessage(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
      });
      ws.on('close', (code: number, reason: Buffer) => {
        transportClosed();
        openTransports -= 1;
        clientConnection.handleClose({ code, reason: reason?.toString?.() ?? '' });
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const tokens = createWsTokenUtil();

  const ops: Record<string, (args: Record<string, unknown>) => Promise<unknown> | unknown> = {
    async mint(args) {
      const pageId = String(args.pageId);
      const userId = String(args.userId);
      const probe = await realAuthorization.probe(pageId, userId);
      if (probe.kind !== 'versioned') throw new Error('not authorized');
      let cred = args.cred as WsCredentialRef | undefined;
      if (!cred) {
        const user = await crowi.model('User').findById(userId);
        cred = { kind: 'web', authVersion: user?.authVersion ?? 0 };
      }
      return tokens.signWsToken({ userId, pageId, readonly: Boolean(args.readonly), epoch: probe.facts.epoch, av: probe.av, cred }).token;
    },
    decide(args) {
      const key = String(args.userId ?? '*');
      if (args.clear) decisionOverrides.delete(key);
      else if (args.denied) decisionOverrides.set(key, 'denied');
      else decisionOverrides.set(key, { read: args.read as CollabDecision, edit: args.edit as CollabDecision });
      return null;
    },
    fault(args) {
      const point = pointOf(String(args.point));
      if (typeof args.fail === 'number') point.fail = args.fail;
      if (typeof args.delayMs === 'number') point.delayMs = args.delayMs;
      if (args.hold === true && !point.hold) {
        let release!: () => void;
        const promise = new Promise<void>((resolve) => {
          release = resolve;
        });
        point.hold = { promise, release };
      }
      if (args.hold === false && point.hold) {
        point.hold.release();
        point.hold = null;
      }
      if (args.reset) point.entered = 0;
      return null;
    },
    entered(args) {
      return pointOf(String(args.point)).entered;
    },
    recheck(args) {
      return engine.recheckConnections(args.target as RecheckTarget);
    },
    invalidate(args) {
      return engine.invalidator.invalidatePages(args.pageIds as string[], args.reason as InvalidateReason);
    },
    document(args) {
      const doc = hocuspocus.documents.get(String(args.pageId));
      if (!doc) return { loaded: false, connections: 0, text: null };
      return { loaded: true, connections: doc.getConnectionsCount(), text: doc.getText('content').toString() };
    },
    documentInstances(args) {
      const pageId = String(args.pageId);
      return (instances.get(pageId) ?? []).map(({ document, unloadsSettled }) => ({
        registered: hocuspocus.documents.get(pageId) === document,
        connections: document.getConnectionsCount(),
        unloadsSettled,
        destroyed: document.isDestroyed,
        text: document.getText('content').toString(),
      }));
    },
    notifyLiveRead(args) {
      engine.notifyLiveRead(args as unknown as LiveReadNotifyInput);
      return null;
    },
    async writeLive(args) {
      const result = await engine.writeLive(args as unknown as LiveWriteInput);
      if (result.kind !== 'saved') return result;
      const { committed: _committed, ...saved } = result;
      return saved;
    },
    openTransports() {
      return openTransports;
    },
    capCalls() {
      return capCalls;
    },
    setCapFull(args) {
      capFull = Boolean(args.full);
      return null;
    },
    probeCalls() {
      return probeCalls;
    },
    draftsPublished() {
      return draftsPublished;
    },
    flushStores() {
      hocuspocus.flushPendingStores();
      return null;
    },
    async engineShutdown() {
      await engine.shutdown();
      return null;
    },
    ...fuzz.ops(engine, instances, (document) => docEpochs.documentEpoch(document), realPersistence),
  };

  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    let request: { id: number; op: string; args?: Record<string, unknown> };
    try {
      request = JSON.parse(line);
    } catch {
      return;
    }
    const handler = ops[request.op];
    if (!handler) {
      write({ id: request.id, ok: false, error: `unknown op ${request.op}` });
      return;
    }
    Promise.resolve()
      .then(() => handler(request.args ?? {}))
      .then(
        (result) => write({ id: request.id, ok: true, result: result ?? null }),
        (err: unknown) => write({ id: request.id, ok: false, error: err instanceof Error ? err.message : String(err) }),
      );
  });

  write({ ready: true, port });

  let stopping = false;
  const stop = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    for (const point of faults.values()) point.hold?.release();
    try {
      hocuspocus.closeConnections();
      hocuspocus.flushPendingStores();
      await new Promise((resolve) => setTimeout(resolve, 100));
      for (const ws of wss.clients) ws.terminate();
      await engine.shutdown();
      await hocuspocus.hooks('onDestroy', { instance: hocuspocus });
    } catch {
      // Going away anyway.
    }
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await crowi.teardownForCli?.().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop());
  process.on('SIGINT', () => void stop());
}

main().catch((err: unknown) => {
  process.stderr.write(`realtime-test-harness fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
