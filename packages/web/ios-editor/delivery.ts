/**
 * Tracks which local edits the server has taken. The server answers every step 2 and update frame with one
 * `SyncStatus`, in the order the frames were written to the socket, so a column of the edit counter at each write
 * turns those answers into "everything up to edit N has arrived".
 */
import { MessageType } from '@hocuspocus/provider';
import { messageYjsSyncStep2, messageYjsUpdate } from 'y-protocols/sync';

interface SentFrame {
  editSeq: number;
  isStep2: boolean;
}

type Frame = { kind: 'sync'; isStep2: boolean } | { kind: 'status'; applied: boolean } | null;

/** Reads the routing key, message type and, for Sync and SyncStatus, the one value that matters here. */
function readFrame(data: Uint8Array): Frame {
  let offset = 0;
  const readVarUint = (): number => {
    let value = 0;
    let scale = 1;
    let byte = 0;
    do {
      byte = data[offset++] ?? 0;
      value += (byte & 0x7f) * scale;
      scale *= 0x80;
    } while (byte & 0x80);
    return value;
  };
  // The routing key comes first: its byte length, then its bytes.
  const addressLength = readVarUint();
  offset += addressLength;
  const type = readVarUint();
  // A SyncStatus value is a signed varint of 0 or 1, which is a single byte.
  if (type === MessageType.SyncStatus) return { kind: 'status', applied: data[offset] === 1 };
  if (type !== MessageType.Sync) return null;
  const syncType = readVarUint();
  if (syncType === messageYjsSyncStep2) return { kind: 'sync', isStep2: true };
  return syncType === messageYjsUpdate ? { kind: 'sync', isStep2: false } : null;
}

/** The column of one socket. A new socket gets a new tracker, which drops whatever was never answered. */
export class DeliveryTracker {
  private readonly column: SentFrame[] = [];
  private step2Delivered = false;
  private refused = false;

  sent(frame: Uint8Array, editSeq: number): void {
    const read = readFrame(frame);
    if (read?.kind === 'sync') this.column.push({ editSeq, isStep2: read.isStep2 });
  }

  /** The edit counter delivery has reached, or `undefined` when this message does not move it. */
  received(data: ArrayBuffer): number | undefined {
    const read = readFrame(new Uint8Array(data));
    if (read?.kind !== 'status') return undefined;
    const head = this.column.shift();
    if (!head) return undefined;
    // A refused edit is never stepped over: only the next socket, whose step 2 resends everything, can deliver it.
    if (!read.applied) this.refused = true;
    if (this.refused) return undefined;
    if (head.isStep2) this.step2Delivered = true;
    // Frames queued while offline go out before the step 2, with the counter of that moment: they prove nothing.
    return this.step2Delivered ? head.editSeq : undefined;
  }
}

export function createTrackedSocket({ editSeq, onDelivered }: { editSeq: () => number; onDelivered: (seq: number) => void }): typeof WebSocket {
  return class extends WebSocket {
    readonly tracker = new DeliveryTracker();
    closedByScript = false;

    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      this.addEventListener('message', (event) => {
        if (this.closedByScript) return;
        const seq = this.tracker.received((event as MessageEvent).data as ArrayBuffer);
        if (seq !== undefined) onDelivered(seq);
      });
    }

    override send(data: Parameters<WebSocket['send']>[0]): void {
      // A frame written to a socket that is not open goes nowhere.
      const open = this.readyState === WebSocket.OPEN;
      super.send(data);
      if (open) this.tracker.sent(data as Uint8Array, editSeq());
    }

    override close(code?: number, reason?: string): void {
      this.closedByScript = true;
      super.close(code, reason);
    }
  };
}
