import type { Extension } from '@hocuspocus/server';

/**
 * The hooks Hocuspocus starts without anyone awaiting them. A rejection there is an unhandled one and ends the api
 * process, so none may leave them.
 *
 *   - `onConfigure`: called and forgotten by the constructor.
 *   - `onChange`, `onAwarenessUpdate`, `beforeBroadcastStateless`: called and forgotten, for every update.
 *   - `onStateless`: awaited by a callback that the message loop itself does not await.
 *   - `onDisconnect`: the same, and the document's last store and unload come after it, so they would be skipped too.
 *   - `afterUnloadDocument`: awaited by an unload nobody awaits.
 *
 * In all the others a rejection is an answer, which containing it would turn into consent: it refuses a connection
 * (`onConnect`, `onAuthenticate`, `connected`), a load (`onCreateDocument`, `onLoadDocument`, `afterLoadDocument`) or a
 * message (`beforeHandleMessage`, `beforeSync`, `onTokenSync`), which closes the connection, or it keeps the document
 * in memory (`onStoreDocument`, `afterStoreDocument`, `beforeUnloadDocument`).
 */
export const UNAWAITED_HOOKS = [
  'onConfigure',
  'onChange',
  'onAwarenessUpdate',
  'beforeBroadcastStateless',
  'onStateless',
  'onDisconnect',
  'afterUnloadDocument',
] as const;

/** A hook that fails does so for every keystroke. */
const WARN_INTERVAL_MS = 60_000;

type Hook = (payload: unknown) => unknown;

/** The unawaited hooks `source` has, each in a version that never rejects. */
export function containedHooks(source: object): Partial<Extension> {
  const contained: Record<string, Hook> = {};
  for (const name of UNAWAITED_HOOKS) {
    const hook = (source as Record<string, unknown>)[name];
    if (typeof hook !== 'function') continue;
    let warnedAt = Number.NEGATIVE_INFINITY;
    contained[name] = async (payload) => {
      try {
        await (hook as Hook).call(source, payload);
      } catch (err) {
        if (Date.now() - warnedAt < WARN_INTERVAL_MS) return;
        warnedAt = Date.now();
        console.warn(`[crowi:collab] ${name} failed (${err instanceof Error ? err.name : 'unknown error'})`);
      }
    };
  }
  return contained as Partial<Extension>;
}

/** The same extension with its unawaited hooks contained. Every other hook still runs on the extension itself. */
export function containRejections(extension: Extension): Extension {
  const contained = containedHooks(extension) as Record<PropertyKey, unknown>;
  return new Proxy(extension, {
    get(target, property) {
      if (Object.hasOwn(contained, property)) return contained[property];
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
