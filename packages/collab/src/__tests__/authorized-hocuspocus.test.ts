/** Jest cannot load `@hocuspocus/server` (its `crossws` dependency is ESM-only), so the engine is a stand-in. */
jest.mock('@hocuspocus/server', () => ({
  Hocuspocus: class {
    documents = new Map();
    unloadingDocuments = new Map();
    debouncer = { isCurrentlyExecuting: () => false, isDebounced: () => false };
    shouldUnloadDocument(document: { getConnectionsCount(): number }) {
      return document.getConnectionsCount() === 0;
    }
    async unloadDocument(document: { name: string; isDestroyed: boolean }) {
      if (!this.shouldUnloadDocument(document as never)) return;
      this.documents.delete(document.name);
      document.isDestroyed = true;
    }
  },
}));

import type { Document } from '@hocuspocus/server';
import { AuthorizedHocuspocus } from '../authorized-hocuspocus';

describe('AuthorizedHocuspocus.releaseDetached', () => {
  const documentThat = (destroy: () => void) =>
    ({ name: 'page', isDestroyed: false, getConnectionsCount: () => 0, saveMutex: { isLocked: () => false }, destroy }) as unknown as Document;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

  it('destroys a detached document and leaves a registered one alone', async () => {
    const engine = new AuthorizedHocuspocus({}, {} as never);
    const destroyed = jest.fn();
    const document = documentThat(destroyed);
    engine.documents.set('page', document);
    engine.releaseDetached(document);
    await settle();
    expect(destroyed).not.toHaveBeenCalled();
    engine.documents.set('page', documentThat(jest.fn()));
    engine.releaseDetached(document);
    await settle();
    expect(destroyed).toHaveBeenCalledTimes(1);
  });

  it('destroys a document that is detached right after the call, when nothing else asks for it again', async () => {
    const engine = new AuthorizedHocuspocus({}, {} as never);
    const destroyed = jest.fn();
    const document = documentThat(destroyed);
    engine.documents.set('page', document);
    engine.releaseDetached(document);
    engine.documents.delete('page');
    await settle();
    expect(destroyed).toHaveBeenCalledTimes(1);
  });

  it('a failure is reported by its kind only, and never becomes an unhandled rejection', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const engine = new AuthorizedHocuspocus({}, {} as never);
      engine.releaseDetached(
        documentThat(() => {
          throw new TypeError('the text of the page');
        }),
      );
      await settle();
      expect(unhandled).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0])).toContain('TypeError');
      expect(String(warn.mock.calls[0])).not.toContain('the text');
    } finally {
      process.off('unhandledRejection', unhandled);
      warn.mockRestore();
    }
  });
});

describe('AuthorizedHocuspocus, changes no store is due for', () => {
  /** An engine whose one document has such changes until the checkpoint they are handed to is released. */
  const setup = (connections: number) => {
    let left = true;
    let release!: () => void;
    const stored = new Promise<void>((resolve) => {
      release = resolve;
    });
    const storeLeftovers = jest.fn(() => {
      if (!left) return null;
      left = false;
      return stored;
    });
    const engine = new AuthorizedHocuspocus({}, { storeLeftovers } as never);
    const document = { name: 'page', getConnectionsCount: () => connections, saveMutex: { isLocked: () => false } } as unknown as Document;
    engine.documents.set('page', document);
    return { engine, document, storeLeftovers, release };
  };
  const pending = async (promise: Promise<unknown>) =>
    (await Promise.race([promise.then(() => false), new Promise((resolve) => setTimeout(() => resolve(true), 50))])) === true;

  it('are stored before the document is unloaded', async () => {
    const { engine, document, release } = setup(0);
    const unloading = engine.unloadDocument(document);
    expect(await pending(unloading)).toBe(true);
    expect(engine.documents.has('page')).toBe(true);
    release();
    await unloading;
    expect(engine.documents.has('page')).toBe(false);
  });

  it('are stored at shutdown, while the document still has connections as well', async () => {
    const { engine, storeLeftovers, release } = setup(1);
    const settling = engine.settleStores(() => false);
    expect(await pending(settling)).toBe(true);
    release();
    await settling;
    expect(storeLeftovers.mock.results[0].value).toBeInstanceOf(Promise);
  });

  it('are left alone when someone is still connected', async () => {
    const { engine, document, storeLeftovers } = setup(1);
    await engine.unloadDocument(document);
    expect(storeLeftovers).not.toHaveBeenCalled();
  });

  it('are stored again when another replica’s edit arrives while they are, but not without end', async () => {
    const storeLeftovers = jest.fn<Promise<void> | null, []>(() => Promise.resolve());
    storeLeftovers.mockReturnValueOnce(Promise.resolve()).mockReturnValueOnce(Promise.resolve()).mockReturnValueOnce(null);
    const engine = new AuthorizedHocuspocus({}, { storeLeftovers } as never);
    await engine.storeLeftovers({} as Document);
    expect(storeLeftovers).toHaveBeenCalledTimes(3);
    await engine.storeLeftovers({} as Document);
    expect(storeLeftovers).toHaveBeenCalledTimes(8);
  });
});

/** Upstream keeps one unload per page name, and hands it to whoever asks for another document of that name. */
describe('AuthorizedHocuspocus.unloadDocument while an earlier document of the page is being unloaded', () => {
  /** An engine with upstream's unload by name; `beforeUnload` stands for the hooks, the relay's wait among them. */
  const setup = (beforeUnload: () => Promise<void>) => {
    const engine = new AuthorizedHocuspocus({}, { storeLeftovers: () => null } as never);
    const unloading = new Map<string, Promise<void>>();
    const unload = jest.fn(async (document: Document) => {
      if (!engine.shouldUnloadDocument(document)) return;
      const running = unloading.get(document.name);
      if (running) return running;
      const own = (async () => {
        await beforeUnload();
        if (!engine.shouldUnloadDocument(document)) return;
        engine.documents.delete(document.name);
        document.destroy();
      })();
      unloading.set(document.name, own);
      await own;
      unloading.delete(document.name);
    });
    Object.assign(engine, { unloadingDocuments: unloading });
    const upstream = Object.getPrototypeOf(AuthorizedHocuspocus.prototype) as { unloadDocument: unknown };
    const original = upstream.unloadDocument;
    upstream.unloadDocument = unload;
    const document = () => {
      const made = {
        name: 'page',
        readers: 0,
        isDestroyed: false,
        getConnectionsCount: () => made.readers,
        saveMutex: { isLocked: () => false },
        destroy: () => {
          made.isDestroyed = true;
        },
      };
      return made as unknown as Document & { readers: number };
    };
    return { engine, unload, document, restore: () => void (upstream.unloadDocument = original) };
  };
  const gate = () => {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { opened, open };
  };

  it('unloads the document that replaced it as well', async () => {
    const first = gate();
    const { engine, document, restore } = setup(() => first.opened);
    try {
      const old = document();
      engine.documents.set('page', old);
      const oldUnload = engine.unloadDocument(old);
      // Into its hooks.
      await new Promise((resolve) => setImmediate(resolve));
      const next = document();
      engine.documents.set('page', next);
      const nextUnload = engine.unloadDocument(next);
      first.open();
      await Promise.all([oldUnload, nextUnload]);
      expect(engine.documents.has('page')).toBe(false);
      expect([old.isDestroyed, next.isDestroyed]).toEqual([true, true]);
    } finally {
      restore();
    }
  });

  it('leaves it alone when someone came back in the meantime', async () => {
    const first = gate();
    const { engine, document, restore } = setup(() => first.opened);
    try {
      const old = document();
      engine.documents.set('page', old);
      const oldUnload = engine.unloadDocument(old);
      // Into its hooks.
      await new Promise((resolve) => setImmediate(resolve));
      const next = document();
      engine.documents.set('page', next);
      const nextUnload = engine.unloadDocument(next);
      next.readers = 1;
      first.open();
      await Promise.all([oldUnload, nextUnload]);
      expect(engine.documents.get('page')).toBe(next);
      expect(next.isDestroyed).toBe(false);
    } finally {
      restore();
    }
  });

  it('does not ask for ever when the earlier unload never leaves the name', async () => {
    const { engine, unload, document, restore } = setup(async () => undefined);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const stuck = document();
      engine.documents.set('page', stuck);
      engine.unloadingDocuments.set('page', Promise.resolve());
      await engine.unloadDocument(stuck);
      expect(unload.mock.calls.length).toBeLessThanOrEqual(5);
      expect(engine.documents.get('page')).toBe(stuck);
      expect(warn).toHaveBeenCalledTimes(1);
      // An unload of its own that was called off is not tried again either.
      unload.mockClear();
      engine.unloadingDocuments.clear();
      unload.mockImplementation(async () => undefined);
      await engine.unloadDocument(stuck);
      expect(unload).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      restore();
    }
  });
});
