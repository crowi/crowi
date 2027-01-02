/** The servers, the browsers and the database of the randomized collaboration test. */
import { HocuspocusProvider, type HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { type mongo, Types } from 'mongoose';
import { createClient } from 'redis';
import type { FuzzPageState } from 'src/collab/realtime-fuzz-test-support';
import { openSocket, type RealtimeHarness, spawnRealtimeHarness } from 'src/test/realtime-harness-client';
import { type RedisTcpRelay, startRedisRelay } from 'src/test/redis-tcp-relay';
import { INITIAL_API_CREDENTIAL_VERSION } from 'src/util/jwt';
import type WsWebSocket from 'ws';
import * as Y from 'yjs';
import { Violation } from './model';

/** Short enough to pass many times in a run, long enough for an operation to land inside them. */
const TIMES = { debounce: 150, maxDebounce: 600, tickMs: 300, graceMs: 150, retryMs: 100, redisMaxRetries: 1 } as const;

/** The wait before a checkpoint that did not land is tried again, the first time. */
export const RETRY_MS = TIMES.retryMs;

/** How long a document loaded while an external write is being announced cannot be saved. */
export const INVALIDATION_MS = TIMES.graceMs;

export class ServerGone extends Error {
  constructor(name: string) {
    super(`${name} is stopping or gone`);
  }
}

/** One api process, and its own way to Redis. */
export class Server {
  readonly failing = new Set<string>();
  slowed = false;
  /** Set before the test ends the process itself. */
  expected = false;
  gone = false;
  exit: number | string | null = null;

  private constructor(
    readonly name: string,
    readonly harness: RealtimeHarness,
    readonly pid: number,
    private readonly relay: RedisTcpRelay | null,
  ) {
    void harness.exited.then((exit) => {
      this.gone = true;
      this.exit = exit;
    });
  }

  static async start(name: string, redisUrl: string | null): Promise<Server> {
    const relay = redisUrl ? await startRedisRelay(redisUrl) : null;
    for (let attempt = 1; ; attempt += 1) {
      try {
        const harness = await spawnRealtimeHarness({ label: name, ...(relay ? { redisUrl: relay.url } : {}), ...TIMES });
        return new Server(name, harness, await harness.call<number>('fuzz.pid'), relay);
      } catch (err) {
        // The shared test MongoDB turns connections away for a moment when several suites start at once.
        if (attempt < 3) continue;
        await relay?.close();
        throw err;
      }
    }
  }

  get port(): number {
    return this.harness.port;
  }

  get hasRedis(): boolean {
    return this.relay !== null;
  }

  /** A call to a process that is gone would never be answered. */
  async call<T>(op: string, args: Record<string, unknown>): Promise<T> {
    if (this.gone) throw new ServerGone(this.name);
    try {
      return await this.harness.call<T>(op, args);
    } catch (err) {
      // On its way out it has left the database already.
      throw this.expected ? new ServerGone(this.name) : err;
    }
  }

  state(pageId: string): Promise<FuzzPageState> {
    return this.call<FuzzPageState>('fuzz.state', { pageId });
  }

  async fault(point: string, fault: { fail?: number; delayMs?: number }): Promise<void> {
    await this.call('fault', { point, ...fault });
    if (fault.fail) this.failing.add(point);
    if (fault.delayMs) this.slowed = true;
    this.faulted.add(point);
  }

  private readonly faulted = new Set<string>();

  async heal(): Promise<void> {
    for (const point of this.faulted) await this.call('fault', { point, fail: 0, delayMs: 0 });
    this.faulted.clear();
    this.failing.clear();
    this.slowed = false;
  }

  cutRedis(): void {
    this.relay?.cut();
  }

  restoreRedis(): void {
    this.relay?.restore();
  }

  async end(signal: 'SIGTERM' | 'SIGKILL'): Promise<void> {
    this.expected = true;
    if (!this.gone) process.kill(this.pid, signal);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), 20_000);
    });
    const ended = await Promise.race([this.harness.exited, late]);
    clearTimeout(timer);
    if (ended === 'late') process.kill(this.pid, 'SIGKILL');
    await this.relay?.close();
    if (ended === 'late') throw new Violation('crashed', `${this.name} was still running 20 s after ${signal}`);
  }
}

/**
 * The api processes of one page's servers. Starting one takes seconds, so they serve one schedule after another, and a
 * replacement is started ahead of the next restart.
 */
export class Fleet {
  private readonly slots: Server[] = [];
  private alone: Server | null = null;
  private readonly spare = new Map<boolean, Promise<Server>>();
  private count = 0;

  constructor(
    private readonly redisUrl: string,
    private readonly keepSpare: boolean,
  ) {}

  private start(redis: boolean): Promise<Server> {
    this.count += 1;
    return Server.start(`server-${this.count}${redis ? '' : '-without-redis'}`, redis ? this.redisUrl : null);
  }

  private async next(redis: boolean): Promise<Server> {
    const spare = this.spare.get(redis);
    this.spare.delete(redis);
    const server = await (spare ?? this.start(redis));
    return server.gone ? this.start(redis) : server;
  }

  async take(replicas: number, redis: boolean): Promise<Server[]> {
    if (!redis) {
      if (!this.alone || this.alone.gone) this.alone = await this.next(false);
      return [this.alone];
    }
    // The first one builds the collections; the others may then start together.
    for (let i = 0; i < replicas; i += 1) if (this.slots[i]?.gone) this.slots[i] = await this.next(true);
    if (this.slots.length === 0) this.slots.push(await this.next(true));
    const missing = Array.from({ length: Math.max(0, replicas - this.slots.length) }, () => this.next(true));
    this.slots.push(...(await Promise.all(missing)));
    return this.slots.slice(0, replicas);
  }

  async replace(old: Server): Promise<Server> {
    const server = await this.next(old.hasRedis);
    const at = this.slots.indexOf(old);
    if (at >= 0) this.slots[at] = server;
    else this.alone = server;
    return server;
  }

  /** Starts the process the next restart will use. */
  prepare(redis: boolean): void {
    if (!this.keepSpare || this.spare.has(redis)) return;
    const started = this.start(redis);
    started.catch(() => undefined);
    this.spare.set(redis, started);
  }

  async stop(): Promise<void> {
    const spares = await Promise.allSettled(this.spare.values());
    const all = [...this.slots, ...(this.alone ? [this.alone] : []), ...spares.flatMap((one) => (one.status === 'fulfilled' ? [one.value] : []))];
    await Promise.allSettled(all.filter((server) => !server.gone).map((server) => server.end('SIGTERM')));
  }
}

/** One browser tab: a document that outlives its connections, as in the web app, until the page is loaded again. */
export class Browser {
  readonly doc = new Y.Doc();
  readonly text = this.doc.getText('content');
  readonly answers: string[] = [];
  /** Typed or deleted here, and not confirmed yet. */
  readonly words = new Set<string>();
  readonly deletions = new Set<string>();
  /** Every word deleted here, confirmed or not. */
  readonly erased = new Set<string>();
  provider: HocuspocusProvider | null = null;
  private socket: HocuspocusProviderWebsocket | null = null;
  server: Server | null = null;
  /** The server said this document is over (its generation ended, or access did): the person has to load the page again. */
  stopped = false;
  everSynced = false;
  /** Something was typed while the connection was being made: the provider's count of unconfirmed changes misses it. */
  private uncounted = false;
  closes: number[] = [];

  constructor(
    readonly pageId: string,
    readonly epoch: number,
    private readonly token: string,
    readonly readonly: boolean,
  ) {}

  connect(server: Server): void {
    this.disconnect();
    this.server = server;
    this.uncounted = false;
    const socket = openSocket(server.port);
    this.socket = socket;
    const current = (): boolean => this.socket === socket;
    this.provider = new HocuspocusProvider({
      websocketProvider: socket,
      name: this.pageId,
      document: this.doc,
      token: this.token,
      onAuthenticationFailed: () => {
        if (!current()) return;
        this.stopped = true;
        this.disconnect();
      },
      onSynced: ({ state }) => {
        if (state && current()) this.everSynced = true;
      },
      // The server closes a document on its way out without closing the socket.
      onClose: ({ event }) => {
        if (!current()) return;
        this.closes.push(event.code);
        if (event.code === 4409 || event.code === 4403) this.stopped = true;
        this.disconnect();
      },
      onStateless: ({ payload }) => {
        if (!current()) return;
        if (payload.includes('crowi:force-reload')) {
          this.stopped = true;
          this.disconnect();
        } else {
          this.answers.push(payload);
        }
      },
    });
    this.provider.attach();
  }

  get connected(): boolean {
    return this.provider !== null;
  }

  get synced(): boolean {
    return this.provider?.isSynced === true;
  }

  /** Everything in this document has been confirmed by the server. */
  get confirmed(): boolean {
    if (!this.synced || this.provider?.hasUnsyncedChanges) return false;
    if (!this.uncounted) return true;
    this.uncounted = false;
    this.provider?.forceSync();
    return false;
  }

  edit(change: () => void): void {
    if (this.provider && !this.synced) this.uncounted = true;
    change();
  }

  disconnect(): void {
    const { provider, socket } = this;
    this.provider = null;
    this.socket = null;
    // A socket closed before it opened reports that as an error, to nobody by then.
    (socket?.webSocket as WsWebSocket | null | undefined)?.on('error', () => undefined);
    provider?.destroy();
    socket?.destroy();
  }

  destroy(): void {
    this.disconnect();
    this.doc.destroy();
  }
}

/** The relay's channels of a page that some process is subscribed to. */
export async function listenersOf(redisUrl: string, pageId: string): Promise<string[]> {
  const client = createClient({ url: redisUrl });
  client.on('error', () => undefined);
  await client.connect();
  try {
    return await client.pubSubChannels(`*:collab:${pageId}*`);
  } finally {
    await client.disconnect();
  }
}

export interface StoredPage {
  epoch: number;
  path: string;
  status: string;
  revisionId: string;
  body: string;
  /** What the writer of that body sent, when the one saved was merged from it. */
  sent: string | null;
  /** The text of the stored checkpoint, or null without one. */
  checkpoint: string | null;
  /** The text a server opening the page now starts from, the journal left aside. */
  base: string;
}

const epochOf = (row: mongo.Document): number => (typeof row.collabLifecycleVersion === 'number' ? row.collabLifecycleVersion : 0);

export class Store {
  constructor(private readonly db: mongo.Db) {}

  private get pages() {
    return this.db.collection('pages');
  }

  private get revisions() {
    return this.db.collection('revisions');
  }

  private get journal() {
    return this.db.collection('pageyjsupdates');
  }

  async makeUser(): Promise<string> {
    const _id = new Types.ObjectId();
    const name = `fuzz${_id.toHexString()}`;
    await this.db.collection('users').insertOne({
      _id,
      name,
      username: name,
      email: `${name}@example.com`,
      status: 2,
      admin: false,
      // A server does not boot while a user has none.
      apiCredentialVersion: INITIAL_API_CREDENTIAL_VERSION,
      createdAt: new Date(),
    });
    return _id.toHexString();
  }

  /** `words` are in the saved body, `ahead` in the checkpoint as well, `journal` in the journal only. */
  async makePage(userId: string, start: { body: string; checkpoint: boolean; ahead: string[]; journal: string[] }): Promise<string> {
    const pageId = new Types.ObjectId();
    const revisionId = new Types.ObjectId();
    const path = `/collab-fuzz/${pageId.toHexString()}`;
    const author = new Types.ObjectId(userId);
    const createdAt = new Date(Date.now() - 60_000);
    const doc = new Y.Doc();
    const text = doc.getText('content');
    text.insert(0, start.body.replace(/\r\n/g, '\n'));
    for (const word of start.ahead) text.insert(text.length, word);
    const checkpoint = start.checkpoint ? Buffer.from(Y.encodeStateAsUpdate(doc)) : null;
    const rows: Buffer[] = [];
    doc.on('update', (update: Uint8Array) => rows.push(Buffer.from(update)));
    for (const word of start.journal) text.insert(0, word);
    doc.destroy();
    if (rows.length > 0) {
      await this.journal.insertMany(rows.map((payload) => ({ pageId, payload, createdAt: new Date(), collabLifecycleVersion: 0 })));
    }
    await this.revisions.insertOne({ _id: revisionId, page: pageId, path, body: start.body, format: 'markdown', author, createdAt });
    await this.pages.insertOne({
      _id: pageId,
      path,
      status: 'published',
      grant: 1,
      creator: author,
      grantedUsers: [],
      redirectTo: null,
      revision: revisionId,
      currentRevision: revisionId,
      collabLifecycleVersion: 0,
      contentType: 'markdown',
      createdAt,
      updatedAt: createdAt,
      ...(checkpoint ? { yjsState: checkpoint, yjsCheckpointAt: createdAt } : {}),
    });
    return pageId.toHexString();
  }

  async page(pageId: string): Promise<StoredPage> {
    const row = await this.pages.findOne({ _id: new Types.ObjectId(pageId) });
    if (!row) throw new Error(`page ${pageId} is gone`);
    const revisionId = row.currentRevision ?? row.revision;
    const revision = await this.revisions.findOne({ _id: revisionId });
    const body = revision?.body as string;
    const bytes = (row.yjsState as { buffer?: Uint8Array } | null | undefined)?.buffer;
    let checkpoint: string | null = null;
    if (bytes && bytes.length > 0) {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, new Uint8Array(bytes));
      checkpoint = doc.getText('content').toString();
      doc.destroy();
    }
    return {
      epoch: epochOf(row),
      path: row.path as string,
      status: row.status as string,
      revisionId: String(revisionId),
      body,
      sent: typeof revision?.liveWriteBase === 'string' ? revision.liveWriteBase : null,
      checkpoint,
      // A checkpoint without text over a body with some is taken for a broken one.
      base: checkpoint || body.replace(/\r\n?/g, '\n'),
    };
  }

  async revision(id: string): Promise<{ body: string; parent: string | null } | null> {
    const row = await this.revisions.findOne({ _id: new Types.ObjectId(id) });
    if (!row) return null;
    return { body: row.body as string, parent: row.parentRevisionId ? String(row.parentRevisionId) : null };
  }

  /** The page's saved Revisions, newest first. */
  async history(pageId: string): Promise<string[]> {
    const rows = await this.revisions
      .find({ page: new Types.ObjectId(pageId) }, { projection: { _id: 1 } })
      .sort({ createdAt: -1, _id: -1 })
      .toArray();
    return rows.map((row) => String(row._id));
  }

  /** Revisions in the page's history that are not among `known` and that no other Revision was made on top of. */
  async strayRevisions(pageId: string, known: ReadonlySet<string>): Promise<string[]> {
    const rows = await this.revisions.find({ page: new Types.ObjectId(pageId) }, { projection: { parentRevisionId: 1 } }).toArray();
    const parents = new Set(rows.map((row) => String(row.parentRevisionId)));
    return rows.map((row) => String(row._id)).filter((id) => !known.has(id) && !parents.has(id));
  }

  async journalRows(pageId: string): Promise<Array<{ epoch: number; payload: Buffer }>> {
    const rows = await this.journal.find({ pageId: new Types.ObjectId(pageId) }).toArray();
    return rows.map((row) => ({ epoch: epochOf(row), payload: Buffer.from((row.payload as { buffer: Uint8Array }).buffer) }));
  }

  /** Leaves the rows of other generations, which the next load has to remove: once they are gone, nobody can tell whether it did. */
  async expireJournal(pageId: string, epoch: number): Promise<void> {
    const collabLifecycleVersion = epoch === 0 ? { $in: [0, null] } : epoch;
    await this.journal.deleteMany({ pageId: new Types.ObjectId(pageId), collabLifecycleVersion });
  }

  /** The body a write from outside stored, below the Revisions the editors have saved on top of it since. */
  async writtenBody(id: string): Promise<string | null> {
    let revision = await this.revision(id);
    while (revision?.parent) revision = await this.revision(revision.parent);
    return revision?.body ?? null;
  }

  async forget(pageId: string): Promise<void> {
    const _id = new Types.ObjectId(pageId);
    await this.journal.deleteMany({ pageId: _id });
    await this.revisions.deleteMany({ page: _id });
    await this.pages.deleteMany({ $or: [{ _id }, { path: { $regex: `^/(trash/)?collab-fuzz/${pageId}` } }] });
  }
}
