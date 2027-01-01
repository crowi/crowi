import { readFileSync } from 'node:fs';
import type { Extension } from '@hocuspocus/server';
import { containRejections, UNAWAITED_HOOKS } from '../unawaited-hooks';

describe('containRejections', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** An extension written as a class: its hooks sit on the prototype and use `this`. */
  class Relay {
    readonly priority = 1000;
    readonly seen: unknown[] = [];
    #instance = 'none';
    configured = '';
    async afterLoadDocument(instance: string) {
      this.#instance = instance;
      this.configured = this.#instance;
    }
    async onChange(payload: unknown) {
      this.seen.push(payload);
      this.configured ||= 'no';
      throw new TypeError('the text of the page');
    }
    onStateless() {
      throw new RangeError('not even a promise');
    }
    async onLoadDocument() {
      throw new Error('refuse the connection');
    }
  }

  it('keeps a hook nobody awaits from rejecting, and says which one failed without the message', async () => {
    const relay = new Relay();
    const contained = containRejections(relay as unknown as Extension);
    await expect(contained.onChange?.('payload' as never)).resolves.toBeUndefined();
    await expect(contained.onStateless?.({} as never)).resolves.toBeUndefined();
    expect(relay.seen).toEqual(['payload']);
    expect(warn.mock.calls.map(([line]) => line)).toEqual(['[crowi:collab] onChange failed (TypeError)', '[crowi:collab] onStateless failed (RangeError)']);
  });

  it('warns once a minute per hook', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const contained = containRejections(new Relay() as unknown as Extension);
    for (let i = 0; i < 3; i++) await contained.onChange?.({} as never);
    expect(warn).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_060_000);
    await contained.onChange?.({} as never);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('runs every hook on the extension itself, private fields and all', async () => {
    const relay = new Relay();
    const contained = containRejections(relay as unknown as Extension);
    await contained.afterLoadDocument?.('loaded' as never);
    await contained.onChange?.({} as never);
    expect(relay.configured).toBe('loaded');
  });

  it('leaves a hook whose failure means something as it is, and the rest of the extension', async () => {
    const contained = containRejections(new Relay() as unknown as Extension);
    await expect(contained.onLoadDocument?.({} as never)).rejects.toThrow('refuse the connection');
    expect(contained.priority).toBe(1000);
    expect(contained.onDisconnect).toBeUndefined();
  });
});

/** Every hook the installed engine runs has to be put on one side or the other. */
describe('the hooks of the installed @hocuspocus/server', () => {
  const source = readFileSync(require.resolve('@hocuspocus/server'), 'utf8');
  const names = (pattern: RegExp) => new Set([...source.matchAll(pattern)].map((match) => match[1]));

  // A failure of these is awaited by the engine and does something there; see `UNAWAITED_HOOKS` for the others.
  const AWAITED = [
    ...['onUpgrade', 'onRequest', 'onListen', 'onDestroy', 'onConnect', 'onAuthenticate', 'connected', 'onTokenSync'],
    ...['onCreateDocument', 'onLoadDocument', 'afterLoadDocument', 'beforeUnloadDocument', 'onStoreDocument', 'afterStoreDocument'],
    ...['beforeHandleMessage', 'afterHandleMessage', 'beforeSync', 'beforeHandleAwareness'],
  ];

  it('are all known', () => {
    const known = new Set<string>([...UNAWAITED_HOOKS, ...AWAITED]);
    const all = names(/\.hooks\(\s*"(\w+)"/g);
    expect(all.size).toBeGreaterThan(10);
    expect([...all].filter((name) => !known.has(name))).toEqual([]);
  });

  it('are contained wherever the engine starts them and goes on', () => {
    const started = names(/(?<!await |return )this\.hooks\(\s*"(\w+)"/g);
    expect(started.size).toBeGreaterThan(0);
    expect([...started].filter((name) => !(UNAWAITED_HOOKS as readonly string[]).includes(name))).toEqual([]);
  });
});
