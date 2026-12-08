// Pin the signing secret before the api util resolves it.
process.env.WS_TOKEN_SECRET = process.env.WS_TOKEN_SECRET ?? 'test-ws-token-secret-base64-32bytes-=';

import path from 'node:path';
import type { SerializedAccessVectorV1, WsCredentialRef } from '@crowi/api-contract';
import { Types } from 'mongoose';
import * as Y from 'yjs';
import { createCompactor } from '../compaction';
import { createDocBaseRevisionStore } from '../doc-base-revision';
import { createDocEpochStore } from '../doc-epoch';
import { createOnAuthenticate } from '../hooks/on-authenticate';
import { createContributorsTracker } from '../contributors';
import { createOnChange } from '../hooks/on-change';
import { createOnLoadDocument } from '../hooks/on-load-document';
import { createOnStoreDocument } from '../hooks/on-store-document';
import { createInvalidatedPagesStore } from '../invalidation';
import type { CollabWsTokenUtil } from '../types';
import { CONTENT_FIELD } from '../yjs-doc';
import { createTestAuthorization, createTestPersistence, createTestRechecker, makeBroadcastDoc, makeFixtures, testVector, testCredential } from './fixtures';
import { registerTestModels, type SmokeMongo, startInMemoryMongo, type TestModels } from './setup';

/**
 * The hook chain end to end with the api's real wsToken signer: authenticate a signed token (its access vector
 * included), load the document, journal an edit, checkpoint it on store, and load it again from the checkpoint.
 */

const apiPkgPath = require.resolve('@crowi/api/package.json', { paths: [process.cwd(), __dirname] });
// eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports
const apiWsToken = require(path.join(path.dirname(apiPkgPath), 'dist', 'util', 'ws-token.js')) as {
  createWsTokenUtil(): {
    signWsToken(claims: { userId: string; pageId: string; readonly: boolean; epoch: number; av: SerializedAccessVectorV1; cred: WsCredentialRef }): {
      token: string;
    };
    verifyWsToken: CollabWsTokenUtil['verifyWsToken'];
  };
};

describe('@crowi/collab hook smoke', () => {
  let memMongo: SmokeMongo;
  let models: TestModels;

  beforeAll(async () => {
    memMongo = await startInMemoryMongo();
    models = registerTestModels().models;
  });
  afterAll(async () => {
    await memMongo.stop();
  });

  test('a signed token authenticates, an edit is journalled, the store checkpoints it and a reload restores it', async () => {
    const fixtures = makeFixtures(models);
    const user = await fixtures.seedUser();
    const userId = user._id.toHexString();
    const { pageId } = await fixtures.seedPage({ creator: user._id });
    await fixtures.seedRevision(pageId, 'seed body');
    const util = apiWsToken.createWsTokenUtil();
    const { token } = util.signWsToken({ userId, pageId, readonly: false, epoch: 0, av: testVector(pageId, userId), cred: testCredential });

    const persistence = createTestPersistence(models).port;
    const authorization = createTestAuthorization(models).port;
    const docEpochs = createDocEpochStore();
    const rechecker = createTestRechecker(authorization, docEpochs);
    const compactor = createCompactor({ persistence });
    const onAuthenticate = createOnAuthenticate({ wsTokenUtil: util, authorization, rechecker });
    const onLoad = createOnLoadDocument({
      persistence,
      docBaseRevisions: createDocBaseRevisionStore(),
      docEpochRevisions: docEpochs,
      invalidatedPages: createInvalidatedPagesStore(),
    });
    const onChange = createOnChange({ persistence, compactor, docEpochs, contributorsTracker: createContributorsTracker() });
    const onStore = createOnStoreDocument({ persistence, compactor, docEpochs });

    const context = await onAuthenticate({
      documentName: pageId,
      token,
      requestParameters: new URLSearchParams(),
      request: {},
      connectionConfig: { readOnly: false, isAuthenticated: false },
      socketId: 's',
      context: {},
    } as never);
    expect(context).toMatchObject({ userId, pageId, readonly: false, epoch: 0 });

    const document = makeBroadcastDoc();
    await onLoad({ documentName: pageId, document, instance: { documents: new Map() } } as never);
    expect(document.getText(CONTENT_FIELD).toString()).toBe('seed body');

    const updates: Uint8Array[] = [];
    document.on('update', (update: Uint8Array) => updates.push(update));
    document.getText(CONTENT_FIELD).insert(9, ' + edit');
    for (const update of updates) await onChange({ documentName: pageId, document, update, context } as never);
    expect(await fixtures.countPending(pageId)).toBe(1);

    await onStore({ documentName: pageId, document, lastContext: context } as never);
    expect(await fixtures.countPending(pageId)).toBe(0);

    const reloaded = makeBroadcastDoc();
    await onLoad({ documentName: pageId, document: reloaded, instance: { documents: new Map() } } as never);
    expect(reloaded.getText(CONTENT_FIELD).toString()).toBe('seed body + edit');
    const row = await models.Page.collection.findOne({ _id: new Types.ObjectId(pageId) });
    const checkpoint = new Y.Doc();
    Y.applyUpdate(checkpoint, new Uint8Array(row?.yjsState.buffer));
    expect(checkpoint.getText(CONTENT_FIELD).toString()).toBe('seed body + edit');
    await rechecker.stop();
  });

  test('a token signed without an access vector no longer verifies', () => {
    const util = apiWsToken.createWsTokenUtil();
    const { token } = (util.signWsToken as unknown as (claims: Record<string, unknown>) => { token: string })({
      userId: new Types.ObjectId().toHexString(),
      pageId: new Types.ObjectId().toHexString(),
      readonly: false,
      epoch: 0,
    });
    expect(util.verifyWsToken(token)).toBeNull();
  });
});
