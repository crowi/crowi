import { createDecoder, readVarString, readVarUint } from 'lib0/decoding';
import { createEncoder, toUint8Array, writeVarString, writeVarUint, writeVarUint8Array } from 'lib0/encoding';

/**
 * Message type numbers of the installed `@hocuspocus/server`, held here because this package's tests cannot load it at
 * runtime; `hocuspocus-inbound-frame-pin.test.ts` compares them with the installed bundle.
 */
export const INBOUND_MESSAGE_TYPE = { Awareness: 1, QueryAwareness: 3, Stateless: 5, BroadcastStateless: 6 } as const;

export type InboundFrameVerdict = 'pass' | 'neutralized' | 'refuse';

/**
 * Judge one raw frame before Hocuspocus handles it. `BroadcastStateless` is relayed by the library to every connection
 * without a hook, so it is refused from anyone. A readonly connection's awareness is relayed the same way, but closing
 * it would drop a legitimate viewer (its awareness is also its keep-alive), so its type byte is rewritten in place to
 * `QueryAwareness`, which a connection's receiver answers with nothing. `update` is the very array Hocuspocus reads
 * after the hook. A `'neutralized'` sender is owed `keepAliveFrame`.
 *
 * The decoding is the library's own (`lib0`), so an over-long varint can never be read one way here and another there.
 * A frame that cannot be read is left to the library.
 */
export function guardInboundFrame(update: Uint8Array, readOnly: boolean): InboundFrameVerdict {
  let typeAt: number;
  let type: number;
  try {
    const decoder = createDecoder(update);
    readVarString(decoder);
    typeAt = decoder.pos;
    type = readVarUint(decoder);
  } catch {
    return 'pass';
  }
  if (type === INBOUND_MESSAGE_TYPE.BroadcastStateless) return 'refuse';
  if (readOnly && type === INBOUND_MESSAGE_TYPE.Awareness) {
    update[typeAt] = INBOUND_MESSAGE_TYPE.QueryAwareness;
    return 'neutralized';
  }
  return 'pass';
}

/**
 * An awareness update that names no client, for the sender of a `'neutralized'` frame. The provider drops a socket it
 * has heard nothing on for 30 s, and on a document nobody edits the relayed echo of its own awareness is all a viewer
 * would hear. The provider neither answers this frame nor reports a change for it.
 */
export function keepAliveFrame(address: string): Uint8Array {
  const encoder = createEncoder();
  writeVarString(encoder, address);
  writeVarUint(encoder, INBOUND_MESSAGE_TYPE.Awareness);
  // The update's only content is its client count.
  writeVarUint8Array(encoder, new Uint8Array([0]));
  return toUint8Array(encoder);
}
