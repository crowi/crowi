import { type HocuspocusProvider, MessageType } from '@hocuspocus/provider';
import { messageYjsSyncStep1, messageYjsUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';

/**
 * Holds the server's document updates back from the Y.Doc while an editor is composing text with an input method.
 *
 * A remote change inside the text node being composed makes CodeMirror rewrite that node, and the browser then
 * duplicates the composed characters or overwrites others. Holding the messages in front of the one Y.Doc (instead of
 * giving the editor a second one) leaves local edits, undo and `transaction.local` as they are.
 */
export class CollabInboundGate {
  private readonly holders = new Set<object>();
  private readonly releaseTimers = new Map<object, ReturnType<typeof setTimeout>>();
  private queue: MessageEvent[] = [];
  private suspended = false;
  private disposed = false;

  constructor(private readonly deliver: (event: MessageEvent) => void) {}

  receive(event: MessageEvent): void {
    if (this.disposed) return;
    if (this.holders.size > 0 && this.mustWait(event)) this.queue.push(event);
    else this.deliver(event);
  }

  hold(editor: object): void {
    if (this.disposed) return;
    this.cancelRelease(editor);
    this.holders.add(editor);
  }

  /** Always deferred: the callers are DOM events and view teardown, where dispatching into the editor is not allowed. */
  release(editor: object, delayMs: number): void {
    if (!this.holders.has(editor)) return;
    this.cancelRelease(editor);
    this.releaseTimers.set(
      editor,
      setTimeout(() => {
        this.releaseTimers.delete(editor);
        this.holders.delete(editor);
        if (this.holders.size === 0 && !this.suspended) this.drain();
      }, delayMs),
    );
  }

  get hasHeld(): boolean {
    return this.queue.length > 0;
  }

  /** The held Yjs updates, for reading the document's full text without writing into an editor that is composing. */
  heldUpdates(): Uint8Array[] {
    return this.queue.flatMap((event) => {
      const frame = parseFrame(event);
      return frame.update ? [frame.update] : [];
    });
  }

  /**
   * The connection is gone. Replaying now would mark the provider synced while it is offline; the queue is kept only
   * for `heldUpdates` until the next connection drops it.
   */
  suspend(): void {
    this.suspended = true;
  }

  /** A new sync handshake fetches the same content again. */
  drop(): void {
    this.queue = [];
    this.suspended = false;
  }

  /** The provider and its document are being destroyed: nothing is delivered from here on. */
  dispose(): void {
    this.disposed = true;
    for (const editor of this.releaseTimers.keys()) this.cancelRelease(editor);
    this.holders.clear();
    this.queue = [];
  }

  private drain(): void {
    const held = this.queue;
    this.queue = [];
    for (const event of held) {
      try {
        this.deliver(event);
      } catch (err) {
        console.error('[collab] held message failed to apply', err);
      }
    }
  }

  private cancelRelease(editor: object): void {
    clearTimeout(this.releaseTimers.get(editor));
    this.releaseTimers.delete(editor);
  }

  private mustWait(event: MessageEvent): boolean {
    const { type, syncType } = parseFrame(event);
    switch (type) {
      // The server asking for our content changes nothing here, and the reply carries offline edits out.
      case MessageType.Sync:
        return syncType !== messageYjsSyncStep1;
      // An acknowledgement overtaking the held step 2 would report the document synced before it is.
      case MessageType.SyncStatus:
        return this.queue.length > 0;
      case MessageType.CLOSE:
        this.keepUpdatesOnly();
        return false;
      default:
        return false;
    }
  }

  /**
   * The server closed this document but left the socket open, so nothing fetches the held changes again: keep them,
   * in a form that does not report the closed provider synced when it is replayed. A step 2 and an update carry the
   * same payload, and an acknowledgement would also mark it synced.
   */
  private keepUpdatesOnly(): void {
    this.queue = this.queue.flatMap((event) => {
      const { type, syncTypeOffset } = parseFrame(event);
      if (type !== MessageType.Sync) return [];
      const data = new Uint8Array(event.data as ArrayBuffer).slice();
      data[syncTypeOffset] = messageYjsUpdate;
      return [{ data: data.buffer } as MessageEvent];
    });
  }
}

/** The parts of a Hocuspocus frame the gate reads: routing key, message type and, for Sync, its type and payload. */
function parseFrame(event: MessageEvent): { type: number; syncType: number; syncTypeOffset: number; update: Uint8Array | null } {
  const data = new Uint8Array(event.data as ArrayBuffer);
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
  if (type !== MessageType.Sync) return { type, syncType: -1, syncTypeOffset: -1, update: null };
  const syncTypeOffset = offset;
  const syncType = readVarUint();
  if (syncType === messageYjsSyncStep1) return { type, syncType, syncTypeOffset, update: null };
  const length = readVarUint();
  return { type, syncType, syncTypeOffset, update: data.subarray(offset, offset + length) };
}

/** The document's text as it will be once what the gate holds is applied, leaving `doc` itself untouched. */
export function textWithHeld(doc: Y.Doc, gate: CollabInboundGate | null): string {
  const held = gate?.heldUpdates() ?? [];
  if (held.length === 0) return doc.getText('content').toString();
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  for (const update of held) Y.applyUpdate(copy, update);
  const text = copy.getText('content').toString();
  copy.destroy();
  return text;
}

/** Routes the provider's incoming messages through a gate. Call right after constructing the provider. */
export function installCollabInboundGate(provider: Pick<HocuspocusProvider, 'onMessage'>): CollabInboundGate {
  const gate = new CollabInboundGate(provider.onMessage.bind(provider));
  provider.onMessage = (event) => gate.receive(event);
  return gate;
}
