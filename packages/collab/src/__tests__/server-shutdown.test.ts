/** `@hocuspocus/server` is mocked because Jest cannot load `crossws`, the ESM-only package it imports. */
jest.mock('@hocuspocus/server', () => ({
  Hocuspocus: jest.fn().mockImplementation(function stubHocuspocus(this: Record<string, unknown>, opts: Record<string, unknown>) {
    Object.assign(this, opts, { documents: new Map() });
  }),
}));

const stop = jest.fn();
jest.mock('../authorization', () => {
  const actual = jest.requireActual('../authorization') as typeof import('../authorization');
  return {
    ...actual,
    createCollabAuthorizationRechecker: (...args: Parameters<typeof actual.createCollabAuthorizationRechecker>) => ({
      ...actual.createCollabAuthorizationRechecker(...args),
      stop,
    }),
  };
});

import type { CollabPersistencePort } from '../models';
import { createCollabServer } from '../server';

describe('engine shutdown', () => {
  it('returns at its limit when the editor slots cannot be released, as while Redis is away', async () => {
    stop.mockReturnValue(new Promise(() => undefined));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const engine = createCollabServer({
        persistence: {} as CollabPersistencePort,
        authorization: { probe: async () => ({ kind: 'denied' }), readCollabAdmissionFacts: async () => null, checkCredential: async () => 'live' },
        wsTokenUtil: { verifyWsToken: () => null },
        draftPublisher: jest.fn(),
        recheckTickMs: 0,
      });
      await engine.shutdown();
      expect(stop).toHaveBeenCalledTimes(1);
      // Everything was stored; only the release is outstanding.
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
