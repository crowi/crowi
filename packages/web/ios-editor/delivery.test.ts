import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTrackedSocket } from './delivery';
import { frame, SYNC, SYNC_STEP1, SYNC_STEP2, SYNC_UPDATE, syncStatus } from './test-frames';

const step1 = frame(SYNC, SYNC_STEP1, new Uint8Array([0]));
const step2 = frame(SYNC, SYNC_STEP2, new Uint8Array([0, 0]));
const update = frame(SYNC, SYNC_UPDATE, new Uint8Array([1, 2]));

class FakeWebSocket {
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  readyState: number = FakeWebSocket.OPEN;
  private listeners: ((event: { data: ArrayBuffer }) => void)[] = [];
  addEventListener(_type: string, listener: (event: { data: ArrayBuffer }) => void) {
    this.listeners.push(listener);
  }
  send() {}
  close() {
    this.readyState = FakeWebSocket.CLOSING;
  }
  receive(data: ArrayBuffer) {
    for (const listener of this.listeners) listener({ data });
  }
}

describe('createTrackedSocket', () => {
  let editSeq: number;
  let delivered: number[];
  let Socket: typeof WebSocket;
  const open = () => new Socket('ws://collab') as unknown as WebSocket & FakeWebSocket;

  beforeEach(() => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    editSeq = 0;
    delivered = [];
    Socket = createTrackedSocket({ editSeq: () => editSeq, onDelivered: (seq) => delivered.push(seq) });
  });

  const write = (socket: WebSocket, data: Uint8Array, seq: number) => {
    editSeq = seq;
    socket.send(data as Uint8Array<ArrayBuffer>);
  };

  it('moves nothing before the step 2 is acknowledged', () => {
    const socket = open();
    write(socket, update, 1);
    write(socket, step1, 1);
    write(socket, step2, 2);

    socket.receive(syncStatus(true));
    expect(delivered).toEqual([]);

    socket.receive(syncStatus(true));
    expect(delivered).toEqual([2]);
  });

  it('advances only to the counter of the acknowledged frame', () => {
    const socket = open();
    write(socket, step2, 1);
    write(socket, update, 2);
    write(socket, update, 3);
    editSeq = 9;

    socket.receive(syncStatus(true));
    socket.receive(syncStatus(true));

    expect(delivered).toEqual([1, 2]);
  });

  it('does not count a frame written to a closing socket', () => {
    const socket = open();
    write(socket, step2, 1);
    write(socket, update, 2);
    socket.readyState = FakeWebSocket.CLOSING;
    write(socket, update, 3);

    socket.receive(syncStatus(true));
    socket.receive(syncStatus(true));
    socket.receive(syncStatus(true));

    expect(delivered).toEqual([1, 2]);
  });

  it('stops at a refusal until a new socket delivers its step 2', () => {
    const first = open();
    write(first, step2, 1);
    write(first, update, 2);
    write(first, update, 3);
    first.receive(syncStatus(true));
    first.receive(syncStatus(false));
    first.receive(syncStatus(true));
    expect(delivered).toEqual([1]);

    const second = open();
    write(second, step2, 3);
    second.receive(syncStatus(true));
    expect(delivered).toEqual([1, 3]);
  });

  it('ignores an acknowledgement with an empty column, and drops the column with the socket', () => {
    const first = open();
    first.receive(syncStatus(true));
    write(first, step2, 4);

    const second = open();
    second.receive(syncStatus(true));

    expect(delivered).toEqual([]);
  });

  it('ignores what arrives after close()', () => {
    const socket = open();
    write(socket, step2, 1);
    socket.close();
    socket.receive(syncStatus(true));

    expect(delivered).toEqual([]);
  });
});
