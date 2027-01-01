/**
 * The jest side of `src/collab/realtime-test-harness.ts`: spawn one harness process on the test file's own database,
 * speak its line protocol, and drive real `HocuspocusProvider` clients against it.
 */
import { type ChildProcessByStdio, spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import WsWebSocket from 'ws';
import * as Y from 'yjs';

// @ts-ignore set by crowi-environment.js
const TEST_MONGO_URI = global.MONGO_URI as string;

export interface RealtimeHarness {
  readonly port: number;
  readonly label: string;
  call<T = unknown>(op: string, args?: Record<string, unknown>): Promise<T>;
  stop(): Promise<void>;
  /** The exit code or the signal, once the process is gone. */
  readonly exited: Promise<number | string | null>;
  stderr(): string;
}

export interface SpawnRealtimeHarnessOptions {
  label?: string;
  redisUrl?: string;
  /** Reconnects after which a Redis command issued during an outage fails (ioredis `maxRetriesPerRequest`). */
  redisMaxRetries?: number;
  tickMs?: number;
  deadlineMs?: number;
  graceMs?: number;
  /** When the scheduled drain starts, if not after the grace (see `CROWI_RT_DRAIN_DELAY_MS` in the harness). */
  drainDelayMs?: number;
  debounce?: number;
  maxDebounce?: number;
  retryMs?: number;
  /** How long the engine's shutdown waits for running stores. */
  persistLimitMs?: number;
}

export function spawnRealtimeHarness(options: SpawnRealtimeHarnessOptions = {}): Promise<RealtimeHarness> {
  const label = options.label ?? 'rt';
  return new Promise((resolve, reject) => {
    const harnessPath = path.join(__dirname, '..', 'collab', 'realtime-test-harness.ts');
    const tsconfig = path.join(__dirname, '..', '..', 'tsconfig.json');
    const proc: ChildProcessByStdio<Writable, Readable, Readable> = spawn(process.execPath, [require.resolve('tsx/cli'), '--tsconfig', tsconfig, harnessPath], {
      env: {
        ...process.env,
        CROWI_RT_MONGO_URI: TEST_MONGO_URI,
        CROWI_RT_LABEL: label,
        ...(options.redisUrl ? { CROWI_RT_REDIS_URL: options.redisUrl } : {}),
        ...(options.redisMaxRetries !== undefined ? { CROWI_RT_REDIS_MAX_RETRIES: String(options.redisMaxRetries) } : {}),
        ...(options.tickMs !== undefined ? { CROWI_RT_TICK_MS: String(options.tickMs) } : {}),
        ...(options.deadlineMs !== undefined ? { CROWI_RT_DEADLINE_MS: String(options.deadlineMs) } : {}),
        ...(options.graceMs !== undefined ? { CROWI_RT_GRACE_MS: String(options.graceMs) } : {}),
        ...(options.drainDelayMs !== undefined ? { CROWI_RT_DRAIN_DELAY_MS: String(options.drainDelayMs) } : {}),
        ...(options.debounce !== undefined ? { CROWI_RT_DEBOUNCE: String(options.debounce) } : {}),
        ...(options.maxDebounce !== undefined ? { CROWI_RT_MAX_DEBOUNCE: String(options.maxDebounce) } : {}),
        ...(options.persistLimitMs !== undefined ? { CROWI_RT_PERSIST_LIMIT_MS: String(options.persistLimitMs) } : {}),
        ...(options.retryMs !== undefined ? { CROWI_RT_RETRY_MS: String(options.retryMs) } : {}),
      },
      stdio: ['pipe', 'pipe', process.env.CROWI_RT_DEBUG_STDERR ? 'inherit' : 'pipe'],
    });
    let stderr = '';
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    // Writing to a process that just died; its exit is what fails the calls.
    proc.stdin.on('error', () => undefined);
    const pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
    let nextId = 1;
    let ready = false;
    const exited = new Promise<number | string | null>((done) => proc.once('exit', (code, signal) => done(code ?? signal)));
    const rl = readline.createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line);
      } catch {
        return;
      }
      if (!ready && parsed.ready === true) {
        ready = true;
        clearTimeout(timer);
        resolve({
          port: parsed.port as number,
          label,
          exited,
          stderr: () => stderr,
          call<T>(op: string, args: Record<string, unknown> = {}) {
            const id = nextId++;
            return new Promise<T>((res, rej) => {
              pending.set(id, { resolve: res as (value: unknown) => void, reject: rej });
              proc.stdin.write(`${JSON.stringify({ id, op, args })}\n`);
            });
          },
          stop() {
            return new Promise<void>((done) => {
              const kill = setTimeout(() => {
                proc.kill('SIGKILL');
                done();
              }, 10000);
              proc.once('exit', () => {
                clearTimeout(kill);
                done();
              });
              proc.kill('SIGTERM');
            });
          },
        });
        return;
      }
      const id = parsed.id as number | undefined;
      if (id === undefined) return;
      const waiter = pending.get(id);
      if (!waiter) return;
      pending.delete(id);
      if (parsed.ok) waiter.resolve(parsed.result);
      else waiter.reject(new Error(String(parsed.error)));
    });
    proc.once('exit', (code) => {
      for (const waiter of pending.values()) waiter.reject(new Error(`harness ${label} exited (${code})`));
      if (!ready) reject(new Error(`realtime harness ${label} exited before ready (code=${code}): ${stderr}`));
    });
    const timer = setTimeout(() => {
      if (ready) return;
      proc.kill('SIGKILL');
      reject(new Error(`realtime harness ${label} not ready within 60s: ${stderr}`));
    }, 60000);
  });
}

/**
 * A socket that connects exactly once: a close the server sends is final for the test, instead of the provider
 * reconnecting with the same token behind the test's back.
 */
export function openSocket(port: number): HocuspocusProviderWebsocket {
  const socket = new HocuspocusProviderWebsocket({
    url: `ws://127.0.0.1:${port}`,
    WebSocketPolyfill: WsWebSocket as unknown as typeof WebSocket,
    autoConnect: false,
    maxAttempts: 1,
    delay: 1000,
  });
  const connect = socket.connect.bind(socket);
  let connected = false;
  socket.connect = async () => {
    if (connected) return;
    connected = true;
    return connect();
  };
  // A refused connection rejects here as well as closing the socket, which is what the tests look at.
  socket.connect().catch(() => undefined);
  return socket;
}

export interface TestClient {
  readonly provider: HocuspocusProvider;
  readonly socket: HocuspocusProviderWebsocket;
  readonly doc: Y.Doc;
  readonly text: Y.Text;
  readonly closes: number[];
  readonly scopes: string[];
  readonly denied: string[];
  readonly stateless: string[];
  synced(): Promise<void>;
  destroy(): void;
}

/**
 * One editor: its own socket unless `socket` is shared (multiplexed sessions). The socket does not reconnect, so a
 * close the server sends is observed and stays observed.
 */
export function openClient(port: number, pageId: string, token: string, options: { socket?: HocuspocusProviderWebsocket } = {}): TestClient {
  const doc = new Y.Doc();
  const socket = options.socket ?? openSocket(port);
  const closes: number[] = [];
  const scopes: string[] = [];
  const denied: string[] = [];
  const stateless: string[] = [];
  socket.on('close', ({ event }: { event: { code: number } }) => closes.push(event.code));
  const provider = new HocuspocusProvider({
    websocketProvider: socket,
    name: pageId,
    document: doc,
    token,
    onAuthenticated: ({ scope }) => scopes.push(scope),
    onAuthenticationFailed: ({ reason }) => denied.push(reason),
    onStateless: ({ payload }) => stateless.push(payload),
  });
  provider.attach();
  return {
    provider,
    socket,
    doc,
    text: doc.getText('content'),
    closes,
    scopes,
    denied,
    stateless,
    synced: () =>
      new Promise<void>((resolve) => {
        if (provider.isSynced) return resolve();
        provider.on('synced', ({ state }: { state: boolean }) => {
          if (state) resolve();
        });
      }),
    destroy: () => {
      provider.destroy();
      if (!options.socket) socket.destroy();
      doc.destroy();
    },
  };
}

const varUint = (value: number): number[] => (value < 0x80 ? [value] : [(value % 0x80) | 0x80, ...varUint(Math.floor(value / 0x80))]);
const varString = (value: string): number[] => {
  const bytes = Buffer.from(value, 'utf8');
  return [...varUint(bytes.length), ...bytes];
};

/** Send one hand-built frame on the client's socket, for message types the provider has no method for. */
export function sendRawFrame(client: TestClient, pageId: string, type: number, payload: string): void {
  const socket = client.socket.webSocket;
  if (!socket) throw new Error('sendRawFrame: the socket is not open');
  socket.send(new Uint8Array([...varString(pageId), ...varUint(type), ...varString(payload)]));
}

export async function until(predicate: () => boolean | Promise<boolean>, timeoutMs = 10000, label = 'condition'): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
