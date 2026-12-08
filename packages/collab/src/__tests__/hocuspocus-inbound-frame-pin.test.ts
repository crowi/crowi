import { readFileSync } from 'node:fs';
import path from 'node:path';
import { INBOUND_MESSAGE_TYPE } from '../inbound-frame';

/**
 * `guardInboundFrame` rewrites a frame's type byte inside `beforeHandleMessage`. That works only while the installed
 * `@hocuspocus/server` keeps the premises below. This package cannot load the server at runtime (see
 * `hocuspocus-close-connections-pin.test.ts`), so both runtime bundles are read as text.
 */
const distDir = path.dirname(require.resolve('@hocuspocus/server'));

describe.each(['hocuspocus-server.cjs', 'hocuspocus-server.esm.js'])('installed server keeps the in-place frame premises (%s)', (bundle) => {
  const source = readFileSync(path.join(distDir, bundle), 'utf8');
  const between = (from: string, to: string): string => {
    const start = source.indexOf(from);
    const end = source.indexOf(to, start + from.length);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    return source.slice(start, end);
  };

  it('hands the hook the very array the receiver reads, and reads the type only after the hook', () => {
    const loop = between('async processMessages()', 'this.messageQueue.shift();\n\t\t}\n\t}');
    expect(loop).toMatch(/const rawUpdate = this\.messageQueue\.at\(0\);\s*const message = new IncomingMessage\(rawUpdate\);/);
    expect(loop).toMatch(
      /await this\.callbacks\.beforeHandleMessage\(this, rawUpdate\);\s*await new MessageReceiver\(message\)\.apply\(this\.document, this\);/,
    );
    // Only the address is read before the hook.
    expect(loop.slice(0, loop.indexOf('beforeHandleMessage'))).not.toMatch(/message\.readVar(Uint|Uint8Array)\(/);

    // A Uint8Array is not copied on its way into the decoder.
    const incoming = between('var IncomingMessage = class', 'get encoder()');
    expect(incoming).toMatch(/if \(!\(input instanceof Uint8Array\)\) input = new Uint8Array\(input\);\s*this\.decoder = [^;]*createDecoder[^;]*\(input\);/);

    // The hook payload's `update` is that array, not a copy.
    const hook = between('instance.beforeHandleMessage((connection, update) =>', 'instance.beforeSync(');
    expect(hook).toMatch(/[,{]\s*update\s*\n/);

    const apply = between('async apply(document, connection, reply)', 'switch (type)');
    expect(apply).toMatch(/const type = message\.readVarUint\(\);/);
  });

  it('answers a QueryAwareness without a reply callback with nothing', () => {
    expect(source).toMatch(/case MessageType\.QueryAwareness:\s*this\.applyQueryAwarenessMessage\(document, connection, reply\);\s*break;/);
    const method = between('applyQueryAwarenessMessage(document, connection, reply) {', '\n\t}');
    expect(method).toMatch(/if \(reply\) reply\(/);
    expect(method).not.toMatch(/\.send\(/);
  });

  it('passes the received array through to the connection, queued frames included', () => {
    const handle = between('this.handleMessage = (data) =>', 'this.incomingMessageQueue[rawKey] === void 0');
    expect(handle).toMatch(/connection\.handleMessage\(data\);/);
    expect(source).toMatch(/this\.incomingMessageQueue\[rawKey\]\.push\(data\);/);
    expect(source).toMatch(/this\.incomingMessageQueue\[rawKey\]\?\.forEach\(\(input\) => \{\s*connection\.handleMessage\(input\);/);
  });

  it('numbers the message types as the guard does', () => {
    for (const [name, value] of Object.entries(INBOUND_MESSAGE_TYPE)) {
      expect(source).toContain(`MessageType[MessageType["${name}"] = ${value}] = "${name}";`);
    }
  });
});
