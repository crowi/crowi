/**
 * The bookkeeping of the relay: which channel a document joins, and when a channel is subscribed and left. Jest cannot
 * load `@hocuspocus/server`, so the message classes are stand-ins here; the real exchange over a real Redis is covered
 * by `realtime-admission.test.ts` and `extension-redis.smoke.test.ts`.
 */
const applied: Array<{ document: unknown; body: string }> = [];

/** The `update` event of a y-protocols `Awareness`. */
interface AwarenessChange {
  added?: number[];
  updated?: number[];
  removed?: number[];
}

jest.mock('@hocuspocus/server', () => {
  class OutgoingMessage {
    private text: string;
    constructor(name: string) {
      this.text = name;
    }
    private add(part: string) {
      this.text += `|${part}`;
      return this;
    }
    createSyncMessage = () => this;
    writeFirstSyncStepFor = () => this.add('state?');
    writeQueryAwareness = () => this.add('awareness?');
    createAwarenessUpdateMessage = (_awareness: unknown, clients: number[]) => this.add(`awareness:${clients.join(',')}`);
    writeBroadcastStateless = (payload: string) => this.add(`stateless:${payload}`);
    toUint8Array = () => Buffer.from(this.text);
  }
  class IncomingMessage {
    constructor(readonly body: Buffer) {}
    readVarString = () => this.body.toString().split('|')[0];
    writeVarString = () => undefined;
  }
  class MessageReceiver {
    constructor(
      private readonly message: IncomingMessage,
      private readonly origin: unknown,
    ) {}
    async apply(document: unknown, connection: unknown, reply: (message: Uint8Array) => void) {
      if (this.message.body.toString().includes('malformed')) throw new TypeError('malformed');
      expect(connection).toBeUndefined();
      expect(this.origin).toEqual({ source: 'redis' });
      applied.push({ document, body: this.message.body.toString() });
      // 4.0.0 applies a relayed awareness update with no origin, later versions with the one it was given.
      const change = this.message.body.toString().match(/relayed:(\{.*\})/);
      if (change) (document as { change: (change: AwarenessChange, origin: unknown) => void }).change(JSON.parse(change[1]), null);
      reply(Buffer.from('answer'));
    }
  }
  return { OutgoingMessage, IncomingMessage, MessageReceiver };
});

import type { Document } from '@hocuspocus/server';
import { createRedisRelay, type RelayRedisClient } from './redis-relay';

class FakeRedis implements RelayRedisClient {
  readonly log: string[] = [];
  readonly listeners: Array<[string, (...args: never[]) => void]> = [];
  down = false;
  private run(line: string): Promise<unknown> {
    this.log.push(line);
    return this.down ? Promise.reject(new Error('connect ECONNREFUSED redis.internal:6379')) : Promise.resolve(1);
  }
  publish = (channel: string, message: Buffer) => this.run(`${channel} <- ${message.subarray(1 + message[0]).toString()}`);
  subscribe = (channel: string) => this.run(`+${channel}`);
  unsubscribe = (channel: string) => this.run(`-${channel}`);
  disconnect = () => undefined;
  on = (event: string, listener: (...args: never[]) => void) => this.listeners.push([event, listener]);
  emit(event: string, ...args: unknown[]) {
    for (const [name, listener] of this.listeners) if (name === event) listener(...(args as never[]));
  }
  take = () => this.log.splice(0);
}

const setup = () => {
  const pub = new FakeRedis();
  const sub = new FakeRedis();
  const epochs = new Map<unknown, number>();
  const relay = createRedisRelay({ pub, sub, prefix: 'p', identifier: 'me', documentEpoch: (document) => epochs.get(document) });
  const load = async (epoch?: number) => {
    const destroyed: Array<() => void> = [];
    const listeners: Array<(change: AwarenessChange, origin: unknown) => void> = [];
    const document = {
      name: 'page',
      on: (_event: string, listener: () => void) => destroyed.push(listener),
      awareness: { on: (_event: string, listener: (change: AwarenessChange, origin: unknown) => void) => listeners.push(listener) },
      change: (change: AwarenessChange, origin: unknown) =>
        listeners.forEach((listener) => listener({ added: [], updated: [], removed: [], ...change }, origin)),
    } as unknown as Document & { change: (change: AwarenessChange, origin: unknown) => void };
    if (epoch !== undefined) epochs.set(document, epoch);
    await relay.afterLoadDocument?.({ document } as never);
    return { document, destroy: () => destroyed.forEach((listener) => listener()) };
  };
  const receive = async (from: string, channel: string, body: string) => {
    sub.emit('messageBuffer', Buffer.from(channel), Buffer.concat([Buffer.from([from.length]), Buffer.from(from + body)]));
    await new Promise((resolve) => setImmediate(resolve));
  };
  const change = (document: Document, source = 'connection') => relay.onChange?.({ document, transactionOrigin: { source } } as never);
  return { pub, sub, relay, load, receive, change };
};

beforeEach(() => {
  applied.length = 0;
});

describe('createRedisRelay', () => {
  it('a document speaks and listens only on the channel of its own generation', async () => {
    const { pub, sub, relay, load, receive, change } = setup();
    const old = await load(4);
    const next = await load(5);
    expect(sub.take()).toEqual(['+p:page:4', '+p:page:5']);
    expect(pub.take()).toEqual(['p:page:4 <- page|state?', 'p:page:4 <- page|awareness?', 'p:page:5 <- page|state?', 'p:page:5 <- page|awareness?']);

    await change(old.document);
    next.document.change({ added: [1], updated: [2] }, 'a connection');
    await relay.beforeBroadcastStateless?.({ document: old.document, payload: 'reload' } as never);
    expect(pub.take()).toEqual(['p:page:4 <- page|state?', 'p:page:5 <- page|awareness:1,2', 'p:page:4 <- page|stateless:reload']);

    await receive('other', 'p:page:4', 'page|late');
    expect(applied).toEqual([{ document: old.document, body: 'page|late' }]);
    // The answer goes back to the same generation.
    expect(pub.take()).toEqual(['p:page:4 <- answer']);

    // Nobody here is on the old generation any more: a late message of it reaches nobody.
    old.destroy();
    await receive('other', 'p:page:4', 'page|later');
    await change(old.document);
    expect(applied).toHaveLength(1);
    expect(pub.take()).toEqual([]);
  });

  it('ignores its own messages, and does not send on what came from Redis', async () => {
    const { pub, load, receive, change } = setup();
    const { document } = await load(0);
    pub.take();
    await receive('me', 'p:page:0', 'page|own');
    await change(document, 'redis');
    expect(applied).toEqual([]);
    expect(pub.take()).toEqual([]);
  });

  it('a page reloaded several times, and one reopened at the same generation, stays subscribed exactly where a document is', async () => {
    const { sub, load, receive } = setup();
    const first = await load(0);
    const second = await load(1);
    const third = await load(2);
    sub.take();
    // The late end of an older document leaves the newer ones alone.
    second.destroy();
    first.destroy();
    expect(sub.take()).toEqual(['-p:page:1', '-p:page:0']);

    // Reopened before the closing document is gone: the channel is left only when both are.
    const reopened = await load(2);
    sub.take();
    third.destroy();
    third.destroy();
    expect(sub.take()).toEqual([]);
    await receive('other', 'p:page:2', 'page|edit');
    expect(applied.map(({ document }) => document)).toEqual([reopened.document]);
    reopened.destroy();
    // Reopened after: the later SUBSCRIBE is the last word on the connection.
    await load(2);
    expect(sub.take()).toEqual(['-p:page:2', '+p:page:2']);
  });

  it('a replica speaks only for the people connected to it', async () => {
    const { pub, load, receive } = setup();
    const { document } = await load(0);
    pub.take();
    // What came over Redis is not sent back, whatever origin it was applied with.
    await receive('other', 'p:page:0', 'page|relayed:{"added":[7]}');
    document.change({ updated: [8] }, { source: 'redis' });
    // Nor is someone else's cursor taken away when it times out here, where its renewals may have been lost.
    document.change({ removed: [7] }, 'timeout');
    expect(pub.take()).toEqual(['p:page:0 <- answer']);

    document.change({ added: [1, 2] }, 'a connection');
    document.change({ updated: [1] }, 'a connection');
    expect(pub.take()).toEqual(['p:page:0 <- page|awareness:1,2', 'p:page:0 <- page|awareness:1']);
    // Their connection closed here. That holds for the last one too, when the document has no connection left.
    document.change({ removed: [1, 7] }, null);
    expect(pub.take()).toEqual(['p:page:0 <- page|awareness:1']);
    // The other one moved to another replica, which speaks for them from now on.
    await receive('other', 'p:page:0', 'page|relayed:{"updated":[2]}');
    document.change({ removed: [2] }, null);
    expect(pub.take()).toEqual(['p:page:0 <- answer']);
  });

  it('a document without a generation is not relayed, and that is said once', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { pub, sub, load, change } = setup();
      const { document } = await load();
      await change(document);
      await load();
      expect([...sub.take(), ...pub.take()]).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0])).toContain('@crowi/collab');
    } finally {
      warn.mockRestore();
    }
  });

  it('a page opened while Redis is away loads without it, whether the subscribe fails or hangs, and joins once Redis is there', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { sub, load, receive } = setup();
      sub.down = true;
      const refused = await load(1);
      const subscribe = sub.subscribe;
      sub.subscribe = () => new Promise(() => undefined);
      const hung = await load(2);
      sub.subscribe = subscribe;
      sub.down = false;
      sub.take();
      // The first connection this process ever gets may be this one.
      sub.emit('ready');
      expect(sub.take()).toEqual(['+p:page:1', '+p:page:2']);
      await receive('other', 'p:page:1', 'page|edit');
      await receive('other', 'p:page:2', 'page|edit');
      expect(applied.map(({ document }) => document)).toEqual([refused.document, hung.document]);
    } finally {
      warn.mockRestore();
    }
  });

  it('after an outage every live document, a detached one included, subscribes again and asks for what it missed', async () => {
    const { pub, sub, load } = setup();
    const old = await load(0);
    await load(1);
    sub.take();
    pub.take();
    sub.emit('ready');
    await new Promise((resolve) => setImmediate(resolve));
    expect(sub.take()).toEqual(['+p:page:0', '+p:page:1']);
    expect(pub.take()).toEqual(expect.arrayContaining(['p:page:0 <- page|state?', 'p:page:1 <- page|state?']));
    old.destroy();
    sub.emit('ready');
    expect(sub.take()).toEqual(['-p:page:0', '+p:page:1']);
  });

  it('a failing Redis and a malformed message reject nothing; an outage is reported once, without connection details', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { pub, load, receive, change } = setup();
      const { document } = await load(0);
      pub.down = true;
      await change(document);
      await change(document);
      pub.emit('error', new Error('connect ECONNREFUSED redis.internal:6379'));
      await new Promise((resolve) => setImmediate(resolve));
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0])).not.toMatch(/redis\.internal|page/);
      pub.down = false;
      pub.emit('ready');
      pub.emit('error', new Error('again'));
      expect(warn).toHaveBeenCalledTimes(2);
      await receive('other', 'p:page:0', 'page|malformed');
      expect(warn).toHaveBeenCalledTimes(3);
    } finally {
      warn.mockRestore();
    }
  });
});
