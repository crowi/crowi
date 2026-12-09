import type { WsTokenPayload } from '@crowi/api-contract';
import type { onAuthenticatePayload } from '@hocuspocus/server';
import { Types } from 'mongoose';
import { createOnAuthenticate, createOnTokenSync } from '../hooks/on-authenticate';
import type { CollabWsTokenUtil } from '../types';
import { createTestAuthorization, createTestRechecker, makeFixtures, testVector, testCredential } from './fixtures';
import { registerTestModels, type SmokeMongo, startInMemoryMongo, type TestModels } from './setup';

/**
 * D-1: authentication is a full re-authentication. An unexpired token whose vector or epoch no longer matches a fresh
 * probe is refused; so is a lost read, an editable token without a fresh edit allow, a deleted or artifact Page and
 * another user's draft. The connection is admitted with its final readonly and a server-minted id.
 */

const tokens = new Map<string, WsTokenPayload>();
const wsTokenUtil: CollabWsTokenUtil = { verifyWsToken: (token) => tokens.get(token) ?? null };

const mint = (claims: Omit<WsTokenPayload, 'iat' | 'exp'>): string => {
  const token = `t-${tokens.size}-${Math.random().toString(36).slice(2)}`;
  tokens.set(token, { ...claims, iat: 1, exp: 9_999_999_999 });
  return token;
};

const payload = (documentName: string, token: string) =>
  ({
    documentName,
    token,
    requestParameters: new URLSearchParams(),
    request: {},
    connectionConfig: { readOnly: false, isAuthenticated: false },
    socketId: 'socket-1',
    context: {},
  }) as unknown as onAuthenticatePayload;

describe('D-1: 未期限切れstale token、read/edit loss、draft作者、artifact/deleted', () => {
  let memMongo: SmokeMongo;
  let models: TestModels;

  beforeAll(async () => {
    memMongo = await startInMemoryMongo();
    models = registerTestModels().models;
  });
  afterAll(async () => {
    await memMongo.stop();
  });

  const setup = async (pageOverrides: Record<string, unknown> = {}) => {
    const fixtures = makeFixtures(models);
    const user = await fixtures.seedUser();
    const userId = user._id.toHexString();
    const { pageId } = await fixtures.seedPage({ creator: user._id, ...pageOverrides });
    const authorization = createTestAuthorization(models);
    const rechecker = createTestRechecker(authorization.port);
    const onAuthenticate = createOnAuthenticate({ wsTokenUtil, authorization: authorization.port, rechecker });
    const token = (overrides: Partial<WsTokenPayload> = {}) =>
      mint({
        userId,
        pageId,
        readonly: false,
        epoch: (pageOverrides.collabLifecycleVersion as number) ?? 0,
        av: testVector(pageId, userId),
        cred: testCredential,
        ...overrides,
      });
    return { pageId, userId, authorization, rechecker, onAuthenticate, token };
  };

  test('a current token admits an editable connection with a fixed server id, epoch and vector', async () => {
    const { pageId, userId, onAuthenticate, token, rechecker } = await setup({ collabLifecycleVersion: 2 });
    const data = payload(pageId, token({ epoch: 2 }));
    const context = await onAuthenticate(data);
    expect(context).toMatchObject({ userId, pageId, readonly: false, epoch: 2, av: testVector(pageId, userId) });
    expect(context.connectionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(data.connectionConfig.readOnly).toBe(false);
    expect(rechecker.accessFor(context).current()).toMatchObject({ open: true, readonly: false });
  });

  test('an unexpired token whose vector moved since minting is refused', async () => {
    const { pageId, onAuthenticate, token, authorization } = await setup();
    const stale = token();
    authorization.controls.vectorVersion += 1;
    await expect(onAuthenticate(payload(pageId, stale))).rejects.toThrow('not authorized');
  });

  test('an unexpired token minted before a lifecycle transition is refused', async () => {
    const { pageId, onAuthenticate, token } = await setup();
    const stale = token({ epoch: 0 });
    await models.Page.collection.updateOne({ _id: new Types.ObjectId(pageId) }, { $set: { collabLifecycleVersion: 1 } });
    await expect(onAuthenticate(payload(pageId, stale))).rejects.toThrow('not authorized');
  });

  test('a lost read, a pending read, a hidden denial or a failed probe is refused; a lost edit refuses an editable token', async () => {
    const { pageId, onAuthenticate, token, authorization } = await setup();
    for (const decide of [
      () => ({ read: 'deny-forbidden' as const, edit: 'deny-forbidden' as const }),
      () => ({ read: 'pending' as const, edit: 'pending' as const }),
      () => 'denied' as const,
      () => 'throw' as const,
      () => ({ read: 'allow' as const, edit: 'deny-forbidden' as const }),
    ]) {
      authorization.controls.decide = decide;
      await expect(onAuthenticate(payload(pageId, token()))).rejects.toThrow('not authorized');
    }
  });

  test('a readonly token is admitted readonly when only read is allowed', async () => {
    const { pageId, onAuthenticate, token, authorization } = await setup();
    authorization.controls.decide = () => ({ read: 'allow', edit: 'deny-forbidden' });
    const data = payload(pageId, token({ readonly: true }));
    await expect(onAuthenticate(data)).resolves.toMatchObject({ readonly: true });
    expect(data.connectionConfig.readOnly).toBe(true);
  });

  test('a deleted or artifact Page, another user’s draft, a token of another Page or no token at all is refused', async () => {
    for (const overrides of [{ status: 'deleted' }, { contentType: 'artifact' }, { status: 'draft', creator: new Types.ObjectId() }]) {
      const { pageId, onAuthenticate, token } = await setup(overrides);
      await expect(onAuthenticate(payload(pageId, token()))).rejects.toThrow('not authorized');
    }
    const { pageId, onAuthenticate, token } = await setup();
    await expect(onAuthenticate(payload(new Types.ObjectId().toHexString(), token()))).rejects.toThrow('not authorized');
    await expect(onAuthenticate(payload(pageId, ''))).rejects.toThrow('not authorized');
  });

  test('the draft’s own author is admitted', async () => {
    const { pageId, onAuthenticate, token } = await setup({ status: 'draft' });
    await expect(onAuthenticate(payload(pageId, token()))).resolves.toMatchObject({ readonly: false });
  });

  test('a token sync never replaces the fixed identity; an invalid token closes the connection', async () => {
    const { pageId, userId, onAuthenticate, token, authorization, rechecker } = await setup();
    const context = await onAuthenticate(payload(pageId, token()));
    const onTokenSync = createOnTokenSync({ wsTokenUtil, authorization: authorization.port, rechecker });
    await expect(onTokenSync({ token: token(), context: { ...context } })).resolves.toBeUndefined();
    expect(rechecker.accessFor(context).current()).toMatchObject({ open: true, readonly: false, epoch: 0 });
    await expect(
      onTokenSync({
        token: mint({
          userId: new Types.ObjectId().toHexString(),
          pageId,
          readonly: false,
          epoch: 0,
          av: testVector(pageId, userId),
          cred: testCredential,
        }),
        context: { ...context },
      }),
    ).rejects.toThrow('not authorized');
    expect(rechecker.accessFor(context).current().open).toBe(false);
  });

  test('refuses a revoked credential and closes on a token sync of another credential', async () => {
    const { pageId, userId, onAuthenticate, token, authorization, rechecker } = await setup();
    const asked: Array<[string, string]> = [];
    for (const answer of ['revoked', 'throw'] as const) {
      authorization.controls.credential = () => answer;
      await expect(onAuthenticate(payload(pageId, token()))).rejects.toThrow('not authorized');
    }
    authorization.controls.credential = (actor, _cred, scope) => {
      asked.push([actor, scope]);
      return 'live';
    };
    await onAuthenticate(payload(pageId, token({ readonly: true })));
    const context = await onAuthenticate(payload(pageId, token()));
    expect(asked).toEqual([
      [userId, 'pages:read'],
      [userId, 'pages:write'],
    ]);
    expect(context.credential).toEqual(testCredential);

    const closed: number[] = [];
    const transport = { close: (code: number) => closed.push(code) };
    const request = {};
    rechecker.registerTransport(request, transport);
    const onSocket = await onAuthenticate({ ...payload(pageId, token()), request } as never);
    const onTokenSync = createOnTokenSync({ wsTokenUtil, authorization: authorization.port, rechecker });
    await onTokenSync({ token: token(), context: { ...onSocket } });
    expect(closed).toEqual([]);
    await expect(onTokenSync({ token: token({ cred: { kind: 'web', authVersion: 1 } }), context: { ...onSocket } })).rejects.toThrow('not authorized');
    expect(closed).toEqual([4401]);
    expect(rechecker.accessFor(onSocket).current().open).toBe(false);
  });
});
