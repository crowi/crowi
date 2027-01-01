/** Jest cannot load `@hocuspocus/server` (its `crossws` dependency is ESM-only), so the engine is a stand-in. */
jest.mock('@hocuspocus/server', () => ({
  Hocuspocus: class {
    documents = new Map();
    async unloadDocument() {}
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
