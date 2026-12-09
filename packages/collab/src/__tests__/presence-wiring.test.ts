import type { onDisconnectPayload } from '@hocuspocus/server';
import type { PresenceHooks } from '../presence';
import { markEditingOnConnected, wrapOnAuthenticateWithPresence, wrapOnDisconnectWithPresence } from '../presence-wiring';
import type { CollabContext } from '../types';
import { testVector, testCredential } from './fixtures';

/**
 * RFC-0005 — collab → presence wiring. A connection is marked editing once it is connected (its document loaded),
 * never during authentication, and unmarked after its disconnect hook ran. The signal is keyed by the connection's
 * server id, so two sessions of one user stay distinct.
 */

interface PresenceCall {
  method: 'markEditing' | 'unmarkEditing';
  pageId: string;
  userId: string;
  key: string;
}

function makeRecordingPresence(): PresenceHooks & { calls: PresenceCall[] } {
  const calls: PresenceCall[] = [];
  return {
    calls,
    async markEditing(pageId, userId, key) {
      calls.push({ method: 'markEditing', pageId, userId, key });
    },
    async unmarkEditing(pageId, userId, key) {
      calls.push({ method: 'unmarkEditing', pageId, userId, key });
    },
  };
}

const PAGE = '64b000000000000000000001';
const USER = '64b000000000000000000002';

const contextOf = (connectionId: string): CollabContext => ({
  pageId: PAGE,
  userId: USER,
  readonly: false,
  epoch: 0,
  av: testVector(PAGE, USER),
  connectionId,
  credential: testCredential,
});

const disconnectPayload = (context: CollabContext | undefined) => ({ context, socketId: 'socket-1' }) as unknown as onDisconnectPayload<CollabContext>;

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('collab → presence wiring', () => {
  test('authentication marks nothing: the compatibility wrapper only forwards the context', async () => {
    const presence = makeRecordingPresence();
    const wrapped = wrapOnAuthenticateWithPresence(async () => contextOf('c-1'), presence);
    await expect(wrapped({})).resolves.toMatchObject({ connectionId: 'c-1' });
    await settle();
    expect(presence.calls).toEqual([]);
  });

  test('connected marks editing under the connection id; two sessions of one user are distinct keys', async () => {
    const presence = makeRecordingPresence();
    const connected = markEditingOnConnected(presence);
    await connected({ context: contextOf('c-1') });
    await connected({ context: contextOf('c-2') });
    await settle();
    expect(presence.calls).toEqual([
      { method: 'markEditing', pageId: PAGE, userId: USER, key: 'c-1' },
      { method: 'markEditing', pageId: PAGE, userId: USER, key: 'c-2' },
    ]);
  });

  test('disconnect unmarks the same key after the base hook ran; an unauthenticated close unmarks nothing', async () => {
    const presence = makeRecordingPresence();
    let baseRan = false;
    const wrapped = wrapOnDisconnectWithPresence(async () => {
      baseRan = true;
    }, presence);
    await wrapped(disconnectPayload(contextOf('c-9')));
    await wrapped(disconnectPayload(undefined));
    await settle();
    expect(baseRan).toBe(true);
    expect(presence.calls).toEqual([{ method: 'unmarkEditing', pageId: PAGE, userId: USER, key: 'c-9' }]);
  });

  test('a throwing presence adapter never breaks the connection', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const throwing: PresenceHooks = {
      async markEditing() {
        throw new Error('redis down');
      },
      async unmarkEditing() {
        throw new Error('redis down');
      },
    };
    await expect(markEditingOnConnected(throwing)({ context: contextOf('c-1') })).resolves.toBeUndefined();
    await expect(wrapOnDisconnectWithPresence(async () => undefined, throwing)(disconnectPayload(contextOf('c-1')))).resolves.toBeUndefined();
    await settle();
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});
