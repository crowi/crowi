import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { CollabInboundGate, installCollabInboundGate } from './collab-inbound-gate';

const SYNC = 0;
const AWARENESS = 1;
const STATELESS = 5;
const CLOSE = 7;
const SYNC_STATUS = 8;
const STEP1 = 0;
const STEP2 = 1;
const UPDATE = 2;

function varUint(value: number): number[] {
  const bytes: number[] = [];
  let rest = value;
  while (rest > 0x7f) {
    bytes.push(0x80 | (rest % 0x80));
    rest = Math.floor(rest / 0x80);
  }
  bytes.push(rest);
  return bytes;
}

function message(type: number, ...body: number[]): MessageEvent {
  // A routing key longer than 127 bytes would need a two-byte length, so use one.
  const address = [...new TextEncoder().encode(`${'p'.repeat(130)}\0session`)];
  return { data: new Uint8Array([...varUint(address.length), ...address, ...varUint(type), ...body]).buffer } as MessageEvent;
}

describe('CollabInboundGate', () => {
  let delivered: MessageEvent[];
  let gate: CollabInboundGate;
  const editor = {};

  beforeEach(() => {
    vi.useFakeTimers();
    delivered = [];
    gate = new CollabInboundGate((event) => delivered.push(event));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('delivers everything at once while nothing is composing', () => {
    const all = [message(SYNC, UPDATE), message(SYNC_STATUS, 1), message(SYNC, STEP2, 0), message(AWARENESS)];
    for (const event of all) gate.receive(event);
    expect(delivered).toEqual(all);
  });

  it('holds document updates while composing and replays them in order on release', () => {
    const step2 = message(SYNC, STEP2);
    const update = message(SYNC, UPDATE);
    const ack = message(SYNC_STATUS, 1);
    gate.hold(editor);
    for (const event of [step2, update, ack]) gate.receive(event);
    expect(delivered).toEqual([]);
    gate.release(editor, 80);
    vi.advanceTimersByTime(79);
    expect(delivered).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(delivered).toEqual([step2, update, ack]);
  });

  it('lets awareness, stateless, the step 1 request and acknowledgements with nothing held pass', () => {
    const passing = [message(AWARENESS), message(STATELESS), message(SYNC, STEP1), message(SYNC_STATUS, 1)];
    gate.hold(editor);
    for (const event of passing) gate.receive(event);
    expect(delivered).toEqual(passing);
  });

  it('keeps holding when the next composition starts before the release delay', () => {
    gate.hold(editor);
    gate.receive(message(SYNC, UPDATE));
    gate.release(editor, 80);
    vi.advanceTimersByTime(50);
    gate.hold(editor);
    vi.advanceTimersByTime(1000);
    expect(delivered).toEqual([]);
  });

  it('waits for every composing editor', () => {
    const other = {};
    gate.hold(editor);
    gate.hold(other);
    gate.receive(message(SYNC, UPDATE));
    gate.release(editor, 0);
    vi.advanceTimersByTime(0);
    expect(delivered).toEqual([]);
    gate.release(other, 0);
    vi.advanceTimersByTime(0);
    expect(delivered).toHaveLength(1);
  });

  it('does not replay after a disconnect, and drops the queue when the socket reconnects', () => {
    gate.hold(editor);
    gate.receive(message(SYNC, UPDATE, 0));
    gate.suspend();
    gate.release(editor, 0);
    vi.advanceTimersByTime(0);
    expect(delivered).toEqual([]);
    gate.drop();
    gate.hold(editor);
    gate.release(editor, 0);
    vi.advanceTimersByTime(0);
    expect(delivered).toEqual([]);
  });

  it('hands out what it holds as updates, without delivering it', () => {
    gate.hold(editor);
    gate.receive(message(SYNC, STEP2, 2, 7, 8));
    gate.receive(message(SYNC_STATUS, 1));
    gate.receive(message(SYNC, UPDATE, 1, 9));
    expect(gate.heldUpdates()).toEqual([new Uint8Array([7, 8]), new Uint8Array([9])]);
    expect(delivered).toEqual([]);
  });

  it('delivers, stores and schedules nothing once disposed', () => {
    gate.hold(editor);
    gate.receive(message(SYNC, UPDATE, 0));
    gate.release(editor, 0);
    gate.dispose();
    gate.receive(message(AWARENESS));
    gate.hold(editor);
    gate.release(editor, 0);
    vi.advanceTimersByTime(1000);
    expect(delivered).toEqual([]);
    expect(gate.heldUpdates()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  const realProvider = () => {
    const socket = new HocuspocusProviderWebsocket({ url: 'ws://127.0.0.1:1', autoConnect: false });
    const document = new Y.Doc();
    const provider = new HocuspocusProvider({ websocketProvider: socket, name: 'page', document });
    const real = installCollabInboundGate(provider);
    const frame = (type: number, ...body: number[]) => {
      const name = [...new TextEncoder().encode('page')];
      provider.onMessage({ data: new Uint8Array([...varUint(name.length), ...name, ...varUint(type), ...body]).buffer } as MessageEvent);
    };
    const remote = new Y.Doc();
    remote.getText('content').insert(0, 'from a peer');
    const update = Y.encodeStateAsUpdate(remote);
    const step2 = () => frame(SYNC, STEP2, ...varUint(update.length), ...update);
    const destroy = () => {
      provider.destroy();
      socket.destroy();
    };
    return { provider, document, gate: real, frame, step2, destroy };
  };

  it('holds back a real provider: the document changes only on release', () => {
    const real = realProvider();
    real.gate.hold(editor);
    real.step2();
    expect(real.document.getText('content').toString()).toBe('');
    expect(real.provider.synced).toBe(false);
    real.gate.release(editor, 0);
    vi.advanceTimersByTime(0);
    expect(real.document.getText('content').toString()).toBe('from a peer');
    expect(real.provider.synced).toBe(true);
    real.destroy();
  });

  it('keeps what it held when the server closes the document, without reporting it synced', () => {
    const real = realProvider();
    real.gate.hold(editor);
    real.step2();
    real.frame(SYNC_STATUS, 1);
    // An empty close reason.
    real.frame(CLOSE, 0);
    real.gate.release(editor, 0);
    vi.advanceTimersByTime(0);
    expect(real.document.getText('content').toString()).toBe('from a peer');
    expect(real.provider.synced).toBe(false);
    real.destroy();
  });
});
