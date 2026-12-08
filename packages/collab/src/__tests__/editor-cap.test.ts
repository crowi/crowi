import type { WsTokenPayload } from '@crowi/api-contract';
import type { onAuthenticatePayload, onDisconnectPayload } from '@hocuspocus/server';
import { createCollabAuthorizationRechecker } from '../authorization';
import { createDocEpochStore } from '../doc-epoch';
import { createOnAuthenticate } from '../hooks/on-authenticate';
import { createOnDisconnect } from '../hooks/on-disconnect';
import type { CollabContext, CollabWsTokenUtil, EditorCapCounter } from '../types';
import { createTestAuthorization, makeFixtures, testVector, testCredential } from './fixtures';
import { registerTestModels, type SmokeMongo, startInMemoryMongo, type TestModels } from './setup';

/**
 * The editor cap, owned by the connection registry (D-2): the slot is keyed by the connection's server id, acquired
 * once at authentication and released exactly once by whichever path ends the connection — onDisconnect, a failure
 * after registration, an early socket close while authenticating, or a close while the acquire was in flight.
 */

interface CounterCall {
  method: 'tryAcquire' | 'release';
  slot: string;
}

function makeCounter(acquire: () => Promise<boolean> = async () => true): EditorCapCounter & { calls: CounterCall[] } {
  const calls: CounterCall[] = [];
  return {
    maxEditorsPerPage: 20,
    calls,
    async peek() {
      return { count: 0, cap: 20 };
    },
    async tryAcquire(_pageId, _userId, slot) {
      calls.push({ method: 'tryAcquire', slot });
      return { acquired: await acquire(), count: 1, cap: 20 };
    },
    async release(_pageId, _userId, slot) {
      calls.push({ method: 'release', slot });
    },
    async disconnect() {},
  };
}

const tokens = new Map<string, WsTokenPayload>();
const wsTokenUtil: CollabWsTokenUtil = { verifyWsToken: (token) => tokens.get(token) ?? null };

describe('editor cap ownership', () => {
  let memMongo: SmokeMongo;
  let models: TestModels;

  beforeAll(async () => {
    memMongo = await startInMemoryMongo();
    models = registerTestModels().models;
  });
  afterAll(async () => {
    await memMongo.stop();
  });

  const setup = async (counter: EditorCapCounter, peekReadonly = false) => {
    const fixtures = makeFixtures(models);
    const user = await fixtures.seedUser();
    const { pageId } = await fixtures.seedPage({ creator: user._id });
    const userId = user._id.toHexString();
    const authorization = createTestAuthorization(models);
    const rechecker = createCollabAuthorizationRechecker({
      authorization: authorization.port,
      docEpochs: createDocEpochStore(),
      editorCapCounter: counter,
      tickMs: 0,
    });
    const onAuthenticate = createOnAuthenticate({
      wsTokenUtil,
      authorization: authorization.port,
      rechecker,
      checkEditorCap: async () => ({ readonly: peekReadonly }),
    });
    const onDisconnect = createOnDisconnect({ rechecker });
    const token = (readonly = false) => {
      const value = `cap-${tokens.size}`;
      tokens.set(value, { userId, pageId, readonly, epoch: 0, av: testVector(pageId, userId), cred: testCredential, iat: 1, exp: 9_999_999_999 });
      return value;
    };
    const request = {};
    const auth = (value: string) =>
      onAuthenticate({
        documentName: pageId,
        token: value,
        requestParameters: new URLSearchParams(),
        request,
        connectionConfig: { readOnly: false, isAuthenticated: false },
        socketId: 'shared-socket',
        context: {},
      } as unknown as onAuthenticatePayload);
    const disconnect = (context: CollabContext | undefined) =>
      onDisconnect({ context, socketId: 'shared-socket' } as unknown as onDisconnectPayload<CollabContext>);
    return { pageId, rechecker, auth, disconnect, token, request };
  };

  test('two sessions multiplexed on one socket take two distinct slots and release each once', async () => {
    const counter = makeCounter();
    const { auth, disconnect, token } = await setup(counter);
    const first = await auth(token());
    const second = await auth(token());
    expect(first.connectionId).not.toBe(second.connectionId);
    await disconnect(first);
    await disconnect(first);
    await disconnect(second);
    expect(counter.calls).toEqual([
      { method: 'tryAcquire', slot: first.connectionId },
      { method: 'tryAcquire', slot: second.connectionId },
      { method: 'release', slot: first.connectionId },
      { method: 'release', slot: second.connectionId },
    ]);
  });

  test('a release that fails logs a fixed reason with the page and connection only, never the error text', async () => {
    const counter = makeCounter();
    counter.release = async () => {
      throw new Error('connect ECONNREFUSED redis://ops:hunter2@10.20.30.40:6379');
    };
    const { pageId, auth, disconnect, token } = await setup(counter);
    const context = await auth(token());
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(disconnect(context)).resolves.toBeUndefined();
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).toContain('editor slot release failed');
      expect(logged).toContain(pageId);
      expect(logged).toContain(context.connectionId);
      for (const secret of ['ECONNREFUSED', 'redis://', 'hunter2', '10.20.30.40']) expect(logged).not.toContain(secret);
    } finally {
      warn.mockRestore();
    }
  });

  test('a full cap admits the connection readonly and takes no slot; the peek alone does too', async () => {
    const counter = makeCounter(async () => false);
    const { auth, disconnect, token } = await setup(counter);
    const context = await auth(token());
    expect(context.readonly).toBe(true);
    await disconnect(context);
    expect(counter.calls.filter((call) => call.method === 'release')).toEqual([]);

    const peekCounter = makeCounter();
    const peeked = await setup(peekCounter, true);
    await expect(peeked.auth(peeked.token())).resolves.toMatchObject({ readonly: true });
    expect(peekCounter.calls).toEqual([]);
  });

  test('a readonly token never takes a slot', async () => {
    const counter = makeCounter();
    const { auth, token } = await setup(counter);
    await expect(auth(token(true))).resolves.toMatchObject({ readonly: true });
    expect(counter.calls).toEqual([]);
  });

  test('a socket that closes while the acquire is in flight releases the slot as soon as it is acquired', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let acquireStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      acquireStarted = resolve;
    });
    const counter = makeCounter(async () => {
      acquireStarted();
      await gate;
      return true;
    });
    const { auth, token, rechecker, request } = await setup(counter);
    const closed = rechecker.registerTransport(request, { close: jest.fn() });
    const pending = auth(token());
    await started;
    closed();
    release();
    await expect(pending).rejects.toThrow('not authorized');
    expect(counter.calls.map((call) => call.method)).toEqual(['tryAcquire', 'release']);
  });

  test('a transport that already closed refuses new authentication outright', async () => {
    const counter = makeCounter();
    const { auth, token, rechecker, request } = await setup(counter);
    rechecker.registerTransport(request, { close: jest.fn() })();
    await expect(auth(token())).rejects.toThrow('not authorized');
    expect(counter.calls).toEqual([]);
  });

  test('a disconnect without an authenticated context is a no-op', async () => {
    const counter = makeCounter();
    const { disconnect } = await setup(counter);
    await expect(disconnect(undefined)).resolves.toBeUndefined();
    expect(counter.calls).toEqual([]);
  });
});
