import { createDecoder, hasContent, readVarString, readVarUint, readVarUint8Array } from 'lib0/decoding';
import { applyAwarenessUpdate, Awareness as AwarenessState } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { guardInboundFrame, INBOUND_MESSAGE_TYPE, keepAliveFrame } from '../inbound-frame';

const SYNC = 0;
const { Awareness, QueryAwareness, Stateless, BroadcastStateless } = INBOUND_MESSAGE_TYPE;

/** A frame with a one-byte-per-char address, followed by the type bytes and a short payload. */
const frame = (address: string, ...typeAndRest: number[]): Uint8Array => new Uint8Array([address.length, ...Buffer.from(address), ...typeAndRest, 1, 65]);

const typeOf = (update: Uint8Array): number => {
  const decoder = createDecoder(update);
  readVarString(decoder);
  return readVarUint(decoder);
};

describe('guardInboundFrame', () => {
  it('classifies and neutralizes inbound frames', () => {
    for (const address of ['page', 'page\0session-1']) {
      // Plain and over-long encodings of the same type are judged alike.
      for (const broadcast of [[BroadcastStateless], [0x86, 0x00]]) {
        for (const readOnly of [true, false]) {
          const update = frame(address, ...broadcast);
          const original = new Uint8Array(update);
          expect(guardInboundFrame(update, readOnly)).toBe('refuse');
          expect(update).toEqual(original);
        }
      }
      for (const awareness of [[Awareness], [0x81, 0x00]]) {
        const update = frame(address, ...awareness);
        expect(guardInboundFrame(update, true)).toBe('neutralized');
        expect(typeOf(update)).toBe(QueryAwareness);
      }
      const passing: Array<[Uint8Array, boolean]> = [
        [frame(address, Awareness), false],
        [frame(address, 0x81, 0x00), false],
        [frame(address, Stateless), false],
        [frame(address, Stateless), true],
        [frame(address, SYNC), false],
        [frame(address, SYNC), true],
      ];
      for (const [update, readOnly] of passing) {
        const original = new Uint8Array(update);
        expect(guardInboundFrame(update, readOnly)).toBe('pass');
        expect(update).toEqual(original);
      }
    }

    // Cut off inside the address, before the type, and inside a multi-byte type.
    for (const bytes of [[], [4, 112, 97], [1, 112], [1, 112, 0x86]]) {
      const update = new Uint8Array(bytes);
      expect(guardInboundFrame(update, true)).toBe('pass');
      expect(update).toEqual(new Uint8Array(bytes));
    }
  });
});

describe('keepAliveFrame', () => {
  it('is an awareness update that changes nothing, addressed to the sender', () => {
    const decoder = createDecoder(keepAliveFrame('page\0session-1'));
    expect(readVarString(decoder)).toBe('page\0session-1');
    expect(readVarUint(decoder)).toBe(Awareness);
    const update = readVarUint8Array(decoder);
    expect(hasContent(decoder)).toBe(false);

    const doc = new Y.Doc();
    const awareness = new AwarenessState(doc);
    const seen: string[] = [];
    awareness.on('change', () => seen.push('change'));
    awareness.on('update', () => seen.push('update'));
    applyAwarenessUpdate(awareness, update, 'server');
    expect(seen).toEqual([]);
    awareness.destroy();
    doc.destroy();
  });
});
