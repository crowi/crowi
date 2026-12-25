import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { CollabSession, type SessionCallbacks } from './session';
import { frame, SYNC, SYNC_UPDATE } from './test-frames';

const fakes = vi.hoisted(() => ({
  providers: [] as unknown[],
  deliveries: [] as { editSeq: () => number; onDelivered: (seq: number) => void }[],
}));

vi.mock('./delivery', () => ({
  createTrackedSocket: (options: { editSeq: () => number; onDelivered: (seq: number) => void }) => {
    fakes.deliveries.push(options);
    return class {};
  },
}));

vi.mock('@hocuspocus/provider', async (importOriginal) => {
  class FakeWs {
    readyState = 1;
    private listeners: (() => void)[] = [];
    addEventListener(_type: string, listener: () => void) {
      this.listeners.push(listener);
    }
    close = vi.fn(() => {
      this.readyState = 2;
    });
    fireClose() {
      this.readyState = 3;
      for (const listener of this.listeners) listener();
    }
  }

  class FakeProvider {
    readonly document: Y.Doc;
    readonly awareness: Awareness | null;
    readonly ws = new FakeWs();
    readonly tokens: string[] = [];
    readonly stateless: string[] = [];
    destroyed = false;
    synced = false;
    socket = {
      status: 'connecting' as string,
      webSocket: this.ws as FakeWs | null,
      connect: vi.fn(async () => {}),
      stopConnectionAttempt: vi.fn(),
      emit: (_name: string, data: { event: { code: number } }) => this.deliverClose(data),
    };
    configuration = { websocketProvider: this.socket };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the fake takes the provider's whole configuration
    constructor(readonly config: any) {
      this.document = config.document;
      this.awareness = config.awareness === null ? null : new Awareness(config.document);
      fakes.providers.push(this);
      // As the library does, from inside the constructor.
      config.onStatus?.({ status: 'connecting' });
    }

    onMessage(event: { data: ArrayBuffer }) {
      // Only update frames are sent here: the payload follows the routing key, the type, the sync type and a length.
      const data = new Uint8Array(event.data);
      Y.applyUpdate(this.document, data.slice(data[0] + 4), this);
    }

    disconnect = vi.fn(() => {
      this.socket.webSocket?.close();
    });
    sendStateless(payload: string) {
      this.stateless.push(payload);
    }
    destroy() {
      this.destroyed = true;
      this.awareness?.destroy();
      this.ws.close();
    }

    /** The socket opens and the provider asks for a token. */
    open() {
      this.socket.status = 'connected';
      this.socket.webSocket = this.ws;
      this.ws.readyState = 1;
      this.config.onStatus({ status: 'connecting' });
      this.config.onStatus({ status: 'connected' });
      this.config.token().then(
        (token: string) => this.tokens.push(token),
        (error: unknown) => this.config.onAuthenticationFailed({ reason: `Failed to get token during sendToken(): ${error}` }),
      );
    }
    sync(scope = 'read-write') {
      this.config.onAuthenticated({ scope });
      // As the library does, only a change of `synced` is reported.
      if (this.synced) return;
      this.synced = true;
      this.config.onSynced({ state: true });
    }
    onClose() {
      this.synced = false;
    }
    private deliverClose(data: { event: { code: number } }) {
      this.forceClose();
      this.onClose();
      // Registered twice by the library.
      this.config.onClose?.(data);
      this.config.onClose?.(data);
    }
    /** How the library gives up on a socket that never reports its close: the status alone. */
    forceClose() {
      this.socket.status = 'disconnected';
      this.socket.webSocket = null;
      this.config.onStatus?.({ status: 'disconnected' });
    }
    drop(code = 1006) {
      this.deliverClose({ event: { code } });
    }
    receive(message: Record<string, unknown>) {
      this.config.onStateless({ payload: JSON.stringify(message) });
    }
  }

  return { ...(await importOriginal<object>()), HocuspocusProvider: FakeProvider };
});

interface Fake {
  document: Y.Doc;
  awareness: Awareness;
  ws: { close: ReturnType<typeof vi.fn>; fireClose(): void; readyState: number };
  tokens: string[];
  stateless: string[];
  destroyed: boolean;
  socket: {
    status: string;
    webSocket: unknown;
    connect: ReturnType<typeof vi.fn>;
    stopConnectionAttempt: ReturnType<typeof vi.fn>;
  };
  disconnect: ReturnType<typeof vi.fn>;
  onMessage(event: { data: ArrayBuffer }): void;
  config: {
    awareness?: null;
    token: () => Promise<string>;
    onSynced(data: { state: boolean }): void;
    onClose(data: unknown): void;
    onAuthenticationFailed(data: { reason: string }): void;
  };
  open(): void;
  sync(scope?: string): void;
  drop(code?: number): void;
  forceClose(): void;
  receive(message: Record<string, unknown>): void;
}

type Message = { type: string } & Record<string, unknown>;
type TokenAnswer = { wsToken: string; readonly: boolean } | Error;

let posted: Message[] = [];
let tokenAnswers: (TokenAnswer | Promise<TokenAnswer>)[] = [];
let tokenCount = 0;

const all = () => fakes.providers as Fake[];
const mains = () => all().filter((provider) => provider.config.awareness !== null);
const probes = () => all().filter((provider) => provider.config.awareness === null);
const main = () => mains().at(-1) as Fake;
const probe = () => probes().at(-1) as Fake;
const messages = (type: string) => posted.filter((message) => message.type === type);
const last = (type: string) => messages(type).at(-1);
const flush = () => vi.advanceTimersByTimeAsync(0);
const textOf = (doc: Y.Doc) => doc.getText('content').toString();
const type = (text: string, provider = main()) => provider.document.getText('content').insert(provider.document.getText('content').length, text);
const delivered = () => fakes.deliveries.at(-1) as (typeof fakes.deliveries)[number];

/** The content the server holds, written by somebody else. */
function serverDoc(text = 'hello'): Y.Doc {
  const doc = new Y.Doc();
  doc.getText('content').insert(0, text);
  return doc;
}

const load = (target: Fake, source: Y.Doc) => Y.applyUpdate(target.document, Y.encodeStateAsUpdate(source), target);

let server: Y.Doc;
let session: CollabSession;
let callbacks: { onReady: ReturnType<typeof vi.fn>; onReadonly: ReturnType<typeof vi.fn> };

async function begin() {
  callbacks = { onReady: vi.fn(), onReadonly: vi.fn() };
  session = new CollabSession({ url: 'ws://wiki/collab', pageId: 'page', user: { id: 'me', username: 'me' } }, callbacks as unknown as SessionCallbacks);
}

async function ready() {
  await begin();
  main().open();
  await flush();
  load(main(), server);
  main().sync();
  await flush();
}

/** Drop the connection and open it again, up to the point where the probe is waiting. */
async function reconnect() {
  main().drop();
  main().open();
  await flush();
}

/** Answer the probe with the server's content, and let its socket close. */
async function answerProbe(source: Y.Doc = server) {
  load(probe(), source);
  probe().config.onSynced({ state: true });
  probe().ws.fireClose();
  await vi.advanceTimersByTimeAsync(200);
}

beforeEach(() => {
  vi.useFakeTimers();
  fakes.providers.length = 0;
  fakes.deliveries.length = 0;
  posted = [];
  tokenAnswers = [];
  tokenCount = 0;
  server = serverDoc();
  vi.stubGlobal('webkit', {
    messageHandlers: {
      crowi: {
        postMessage: async (message: Message) => {
          if (message.type !== 'token') {
            posted.push(message);
            return undefined;
          }
          const answer = await (tokenAnswers.shift() ?? { wsToken: `token-${++tokenCount}`, readonly: false });
          if (answer instanceof Error) throw answer;
          return answer;
        },
      },
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('composition hold', () => {
  it('keeps remote updates out of the document until released, and includes them in the kept text', async () => {
    await ready();
    const editor = {};
    const live = callbacks.onReady.mock.calls[0][0];
    live.gate.hold(editor);
    const remote = new Y.Doc();
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(main().document));
    const before = Y.encodeStateVector(remote);
    remote.getText('content').insert(0, 'remote ');
    const update = Y.encodeStateAsUpdate(remote, before);

    main().onMessage({ data: frame(SYNC, SYNC_UPDATE, update).buffer as ArrayBuffer });
    expect(textOf(main().document)).toBe('hello');

    type(' mine');
    expect(last('sync')).toMatchObject({ unsent: true, text: 'remote hello mine' });

    live.gate.release(editor, 80);
    await vi.advanceTimersByTimeAsync(80);
    expect(textOf(main().document)).toBe('remote hello mine');
  });

  it('drops the queue on the next connection and keeps local changes', async () => {
    await ready();
    const gate = callbacks.onReady.mock.calls[0][0].gate;
    const suspend = vi.spyOn(gate, 'suspend');
    gate.hold({});
    const remote = serverDoc(' remote');
    main().onMessage({ data: frame(SYNC, SYNC_UPDATE, Y.encodeStateAsUpdate(remote)).buffer as ArrayBuffer });
    type(' local');
    expect(gate.hasHeld).toBe(true);

    await reconnect();

    expect(suspend).toHaveBeenCalled();
    expect(gate.hasHeld).toBe(false);
    expect(textOf(main().document)).toBe('hello local');
  });

  it('suspends on a failed authentication and disposes with a replaced document', async () => {
    await ready();
    const first = main();
    const gate = callbacks.onReady.mock.calls[0][0].gate;
    const suspend = vi.spyOn(gate, 'suspend');
    const dispose = vi.spyOn(gate, 'dispose');

    first.config.onAuthenticationFailed({ reason: 'permission denied' });
    expect(suspend).toHaveBeenCalled();
    expect(last('error')).toMatchObject({ message: 'auth failed: permission denied' });

    first.drop();
    await vi.advanceTimersByTimeAsync(500);
    first.open();
    await flush();
    await answerProbe(serverDoc('rebuilt'));
    expect(dispose).toHaveBeenCalled();

    const errors = messages('error').length;
    first.config.onAuthenticationFailed({ reason: 'late' });
    expect(messages('error')).toHaveLength(errors);
  });
});

describe('lineage check', () => {
  it('asks for a new token and syncs the same document again when the lineage is the same', async () => {
    await ready();
    await reconnect();

    expect(probe().document).not.toBe(main().document);
    await answerProbe();

    expect(main().tokens).toEqual(['token-1', 'token-2']);
    expect(mains()).toHaveLength(1);
    expect(messages('diverged')).toEqual([]);
  });

  it('replaces a diverged document, handing over unsaved text', async () => {
    await ready();
    type(' mine');
    const first = main();
    await reconnect();

    await answerProbe(serverDoc('rebuilt'));

    expect(last('diverged')).toMatchObject({ text: 'hello mine' });
    expect(first.destroyed).toBe(true);
    expect(first.tokens).toEqual(['token-1']);
    expect(mains()).toHaveLength(2);
  });

  it('says nothing about a diverged document without unsaved text', async () => {
    await ready();
    await reconnect();
    await answerProbe(serverDoc('rebuilt'));

    expect(messages('diverged')).toEqual([]);
    expect(mains()).toHaveLength(2);
  });

  it('is readonly while replacing until the new document is ready, and starts its counters again', async () => {
    await ready();
    type(' mine');
    delivered().onDelivered(1);
    await reconnect();
    await answerProbe(serverDoc('rebuilt'));

    expect(last('readonly')).toEqual({ type: 'readonly', readonly: false, replacing: true });
    await expect(session.save()).resolves.toEqual({ ok: false, code: 'NOT_READY' });
    expect(last('sync')).toMatchObject({ synced: false, unsent: false, text: null });

    main().open();
    await flush();
    load(main(), serverDoc('rebuilt'));
    main().sync();

    expect(last('readonly')).toEqual({ type: 'readonly', readonly: false, replacing: false });
    expect(callbacks.onReady).toHaveBeenCalledTimes(2);
    expect(delivered().editSeq()).toBe(0);
    type('!');
    expect(last('sync')).toMatchObject({ unsent: true, text: 'rebuilt!' });
  });

  it.each([
    ['times out', async () => vi.advanceTimersByTimeAsync(10_000)],
    ['is closed', async () => probe().config.onClose({ event: { code: 1006 } })],
    ['is refused', async () => probe().config.onAuthenticationFailed({ reason: 'no' })],
  ])('keeps the document and retries when the probe %s', async (_name, end) => {
    await ready();
    type(' mine');
    await reconnect();

    await end();
    probe().ws.fireClose();
    await vi.advanceTimersByTimeAsync(200);

    expect(messages('diverged')).toEqual([]);
    expect(mains()).toHaveLength(1);
    expect(main().disconnect).toHaveBeenCalled();
    expect(messages('error')).toEqual([]);
    main().drop();
    await vi.advanceTimersByTimeAsync(500);
    expect(main().socket.connect).toHaveBeenCalledOnce();
    expect(textOf(main().document)).toBe('hello mine');
  });

  it('returns the token only after the probe socket closed and 200ms passed', async () => {
    await ready();
    await reconnect();
    const socket = probe().ws;
    load(probe(), server);
    probe().config.onSynced({ state: true });
    probe().config.onClose({ event: { code: 1000 } });
    probe().config.onClose({ event: { code: 1000 } });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(main().tokens).toHaveLength(1);

    socket.fireClose();
    await vi.advanceTimersByTimeAsync(199);
    expect(main().tokens).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);

    expect(main().tokens).toEqual(['token-1', 'token-2']);
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it('does not wait for a probe that has no socket', async () => {
    await ready();
    await reconnect();
    probe().socket.webSocket = null;
    load(probe(), server);
    probe().config.onSynced({ state: true });
    await flush();

    expect(main().tokens).toHaveLength(2);
  });

  it('returns no token when the main socket closes during the probe', async () => {
    await ready();
    await reconnect();
    main().drop();
    await answerProbe();

    expect(main().tokens).toHaveLength(1);
    expect(main().disconnect).not.toHaveBeenCalled();
  });

  it('runs one probe at a time and ignores what an overtaken call finds', async () => {
    await ready();
    type(' mine');
    await reconnect();
    const stale = probe();

    main().open();
    await flush();
    expect(probes()).toHaveLength(1);
    stale.ws.fireClose();
    await vi.advanceTimersByTimeAsync(200);
    expect(probes()).toHaveLength(2);

    load(stale, serverDoc('rebuilt'));
    stale.config.onSynced({ state: true });
    await answerProbe();

    expect(messages('diverged')).toEqual([]);
    expect(main().tokens).toEqual(['token-1', 'token-3']);
  });

  it('ignores an overtaken token answer', async () => {
    await ready();
    let answer: (value: TokenAnswer) => void = () => {};
    tokenAnswers.push(new Promise<TokenAnswer>((resolve) => (answer = resolve)));
    await reconnect();
    main().open();
    await flush();
    answer(new Error('not found'));
    await flush();

    expect(messages('stopped')).toEqual([]);
    await answerProbe();
    expect(main().tokens).toHaveLength(2);
  });
});

describe('sync state', () => {
  it('counts only local transactions that change the text', async () => {
    await ready();
    const syncs = messages('sync').length;
    main().document.transact(() => {});
    load(main(), serverDoc('other'));
    expect(delivered().editSeq()).toBe(0);
    expect(messages('sync')).toHaveLength(syncs);

    type('a');
    expect(delivered().editSeq()).toBe(1);
    expect(last('sync')).toMatchObject({ synced: true, unsent: true });
  });

  it('drops the text once delivered and stays delivered after a disconnect', async () => {
    await ready();
    type('a');
    delivered().onDelivered(1);
    expect(last('sync')).toMatchObject({ synced: true, unsent: false, text: null });

    main().drop();
    expect(last('sync')).toMatchObject({ synced: false, unsent: false });
  });

  it('reports synced false on a failed authentication', async () => {
    await ready();
    main().config.onAuthenticationFailed({ reason: 'no' });

    expect(last('sync')).toMatchObject({ synced: false });
  });
});

describe('save', () => {
  const keepOnStop = () => {
    main().drop(4403);
    return last('stopped')?.keep;
  };

  it('sends crowi:save and clears unsaved when nothing was typed since', async () => {
    await ready();
    type('a');
    const saved = session.save();
    await expect(session.save()).resolves.toEqual({ ok: false, code: 'BUSY' });
    main().receive({ kind: 'crowi:save-ok', revisionId: 'r1' });

    await expect(saved).resolves.toEqual({ ok: true, revisionId: 'r1' });
    expect(main().stateless).toEqual(['{"kind":"crowi:save"}']);
    expect(keepOnStop()).toBe(false);
  });

  it('keeps unsaved when something was typed before the answer', async () => {
    await ready();
    type('a');
    const saved = session.save();
    type('b');
    main().receive({ kind: 'crowi:save-ok', revisionId: 'r1' });
    await saved;

    expect(keepOnStop()).toBe(true);
  });

  it('times out after 10s, and a late answer does not clear unsaved', async () => {
    await ready();
    type('a');
    const first = session.save();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(first).resolves.toEqual({ ok: false, code: 'TIMEOUT' });
    main().receive({ kind: 'crowi:save-ok', revisionId: 'r1' });
    const second = session.save();
    main().receive({ kind: 'crowi:save-ok', revisionId: 'r2' });
    await second;

    expect(keepOnStop()).toBe(true);
  });

  it('passes a save error on, and is not ready while offline or readonly', async () => {
    await ready();
    const failed = session.save();
    main().receive({ kind: 'crowi:save-error', code: 'CONFLICT', message: 'changed' });
    await expect(failed).resolves.toEqual({ ok: false, code: 'CONFLICT', message: 'changed' });

    main().sync('readonly');
    await expect(session.save()).resolves.toEqual({ ok: false, code: 'NOT_READY' });
    main().drop();
    await expect(session.save()).resolves.toEqual({ ok: false, code: 'NOT_READY' });
  });
});

describe('peers', () => {
  it('lists others once per person with sanitized colours', async () => {
    await ready();
    const awareness = main().awareness;
    const peer = (id: string, color: string) => ({ user: { id, username: id, name: id, image: null, color, colorLight: color } });
    awareness.states.set(101, peer('a', '#112233'));
    awareness.states.set(102, peer('a', '#112233'));
    awareness.states.set(103, peer('b', 'red;background:url(x)'));
    awareness.emit('change', [{ added: [101, 102, 103], updated: [], removed: [] }, 'remote']);

    const peers = last('peers')?.peers as { clientId: number; id: string; color: string }[];
    expect(peers.map((entry) => entry.id)).toEqual(['a', 'b']);
    expect(peers[1].color).toMatch(/^hsl\(\d+ 70% 55%\)$/);
    expect(Object.keys(peers[0])).toEqual(['clientId', 'id', 'username', 'name', 'image', 'color']);
  });
});

describe('server-ended and reloaded sessions', () => {
  it.each([
    ['unauthorized', true, false],
    ['unauthorized', false, true],
    ['insufficient scope', true, false],
    ['not found', true, true],
  ])('on "%s" with the edit delivered: %s, keeps the text: %s', async (answer, arrived, keep) => {
    await ready();
    type('a');
    if (arrived) delivered().onDelivered(1);
    tokenAnswers.push(new Error(answer));
    await reconnect();

    expect(last('stopped')).toMatchObject({ text: 'helloa', keep });
  });

  it('stops and turns readonly on 4403', async () => {
    await ready();
    type('a');
    delivered().onDelivered(1);
    main().drop(4403);

    expect(messages('stopped')).toEqual([{ type: 'stopped', reason: 'revoked', text: 'helloa', keep: true }]);
    expect(last('readonly')).toMatchObject({ readonly: true });
    expect(main().disconnect).toHaveBeenCalled();
  });

  it.each([4409, 4401])('leaves the reconnect after %i to the provider', async (code) => {
    await ready();
    const timers = vi.getTimerCount();
    main().drop(code);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(main().socket.connect).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBeLessThanOrEqual(timers);
    expect(messages('page-changed')).toEqual(code === 4409 ? [{ type: 'page-changed', reason: 'epoch-changed' }] : []);
  });

  it('reconnects and asks for a reread on force-reload, without a second one on the next sync', async () => {
    await ready();
    main().receive({ kind: 'crowi:force-reload', reason: 'page-renamed' });
    expect(main().ws.close).toHaveBeenCalled();
    main().drop();
    main().open();
    await flush();
    await answerProbe();
    main().sync();

    expect(messages('page-changed')).toEqual([{ type: 'page-changed', reason: 'page-renamed' }]);
  });

  it('does not ask for a second reread on the sync right after 4409', async () => {
    await ready();
    main().drop(4409);
    main().open();
    await flush();
    await answerProbe();
    main().sync();

    expect(messages('page-changed')).toEqual([{ type: 'page-changed', reason: 'epoch-changed' }]);
  });

  it('asks for a reread on every later sync, whether the lineage held or not', async () => {
    await ready();
    await reconnect();
    await answerProbe();
    main().sync();
    await reconnect();
    await answerProbe(serverDoc('rebuilt'));
    main().open();
    await flush();
    main().sync();

    expect(messages('page-changed').map((message) => message.reason)).toEqual(['reconnected', 'reconnected']);
  });

  it('replaces the document when a rename broke the lineage', async () => {
    await ready();
    main().receive({ kind: 'crowi:force-reload', reason: 'page-renamed' });
    main().drop();
    main().open();
    await flush();
    await answerProbe(serverDoc('rebuilt'));

    expect(mains()).toHaveLength(2);
    expect(last('page-changed')).toMatchObject({ reason: 'page-renamed' });
  });
});

describe('retries', () => {
  const failToken = () => tokenAnswers.push(new Error('token unavailable'));

  it('closes after a failed authentication and reconnects once, after a backoff', async () => {
    failToken();
    await begin();
    main().open();
    await flush();

    expect(last('error')).toEqual({ type: 'error', message: 'token unavailable' });
    expect(main().socket.stopConnectionAttempt).toHaveBeenCalled();
    expect(main().disconnect).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(400);
    expect(main().socket.connect).not.toHaveBeenCalled();
    main().drop();
    await vi.advanceTimersByTimeAsync(500);
    expect(main().socket.connect).toHaveBeenCalledOnce();
  });

  it('cancels the pending reconnect once authenticated', async () => {
    failToken();
    await begin();
    main().open();
    await flush();
    main().drop();
    main().sync();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(main().socket.connect).not.toHaveBeenCalled();
  });

  it('connects as soon as the close arrives when told to reconnect while waiting for it', async () => {
    failToken();
    await begin();
    main().open();
    await flush();
    session.reconnect();
    expect(main().socket.connect).not.toHaveBeenCalled();
    main().drop();
    await flush();

    expect(main().socket.connect).toHaveBeenCalledOnce();
  });

  it('treats a close that does not arrive within 3s as closed', async () => {
    failToken();
    await begin();
    main().open();
    await flush();
    await vi.advanceTimersByTimeAsync(3_000);
    await vi.advanceTimersByTimeAsync(500);

    expect(main().socket.connect).toHaveBeenCalledOnce();
    expect(last('sync')).toMatchObject({ synced: false });
  });

  it('leaves the reconnect to the provider when told to during the token callback', async () => {
    tokenAnswers.push(new Promise<TokenAnswer>(() => {}));
    await begin();
    main().open();
    await flush();
    session.reconnect();

    expect(main().socket.stopConnectionAttempt).toHaveBeenCalledOnce();
    expect(main().ws.close).toHaveBeenCalledOnce();
    main().drop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(main().socket.connect).not.toHaveBeenCalled();
  });

  it('syncs again after the library closed a dead socket without a close event', async () => {
    await ready();
    main().forceClose();
    expect(last('sync')).toMatchObject({ synced: false });
    main().open();
    await flush();
    await answerProbe();
    main().sync();

    expect(last('sync')).toMatchObject({ synced: true });
    const saved = session.save();
    main().receive({ kind: 'crowi:save-ok', revisionId: 'r1' });
    await expect(saved).resolves.toEqual({ ok: true, revisionId: 'r1' });
  });

  it('leaves no watchdog behind to close the next socket when the library gives up first', async () => {
    await ready();
    session.reconnect();
    main().forceClose();
    main().open();
    await flush();
    await answerProbe();
    main().sync();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(last('sync')).toMatchObject({ synced: true });
  });

  it('does not set a timer for a dropped connection', async () => {
    await ready();
    main().drop();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(main().socket.connect).not.toHaveBeenCalled();
  });

  it('retries a page that is not found before the first sync', async () => {
    tokenAnswers.push(new Error('not found'));
    await begin();
    main().open();
    await flush();
    main().drop();
    await vi.advanceTimersByTimeAsync(500);

    expect(messages('stopped')).toEqual([]);
    expect(last('error')).toMatchObject({ message: 'not found' });
    expect(main().socket.connect).toHaveBeenCalledOnce();
  });

  it.each([
    ['not found', 'gone'],
    ['unauthorized', 'unauthorized'],
    ['insufficient scope', 'forbidden'],
  ])('stops without retrying on "%s" after the first sync', async (answer, reason) => {
    await ready();
    tokenAnswers.push(new Error(answer));
    await reconnect();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(messages('stopped')).toEqual([{ type: 'stopped', reason, text: 'hello', keep: false }]);
    expect(main().socket.connect).not.toHaveBeenCalled();
    await expect(main().config.token()).rejects.toThrow();
  });

  it.each(['unauthorized', 'insufficient scope'])('only stops connecting on "%s" before the first sync', async (answer) => {
    tokenAnswers.push(new Error(answer));
    await begin();
    main().open();
    await flush();
    session.reconnect();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(messages('stopped')).toEqual([]);
    expect(main().disconnect).toHaveBeenCalled();
    expect(main().socket.connect).not.toHaveBeenCalled();
  });

  it('stopEditing stops as gone', async () => {
    await ready();
    session.stopEditing();

    expect(last('stopped')).toMatchObject({ reason: 'gone', keep: false });
    expect(last('readonly')).toMatchObject({ readonly: true });
  });
});
