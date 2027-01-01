/**
 * The draft publisher is a required dependency of the collab save (D-7): `createCollabServer` refuses to build
 * without one and forwards it verbatim to the save flow, the save flow never flips a draft's status itself, and a
 * publish failure leaves the saved Revision standing while the next save publishes the draft.
 *
 * `server.ts` imports `Hocuspocus` as a value, which pulls in `crossws`'s ESM-only bundle that Jest cannot load;
 * mocking `@hocuspocus/server` removes that single value import.
 */

jest.mock('@hocuspocus/server', () => ({
  Hocuspocus: jest.fn().mockImplementation(function stubHocuspocus(this: Record<string, unknown>, opts: Record<string, unknown>) {
    Object.assign(this, opts, { documents: new Map() });
  }),
}));

let lastCreateSaveFlowOpts: CreateSaveFlowOptions | null = null;
jest.mock('../save-flow', () => {
  const actual = jest.requireActual('../save-flow') as typeof import('../save-flow');
  return {
    ...actual,
    createSaveFlow: jest.fn((opts: CreateSaveFlowOptions) => {
      lastCreateSaveFlowOpts = opts;
      return actual.createSaveFlow(opts);
    }),
  };
});

import { Types } from 'mongoose';
import * as Y from 'yjs';
import { createCompactor } from '../compaction';
import { createContributorsTracker } from '../contributors';
import { createDocEpochStore } from '../doc-epoch';
import type { CollabAuthorizationPort, CollabDraftPublisher, CollabPersistencePort } from '../models';
import { CHECKPOINT_ORIGIN, type CreateSaveFlowOptions, createSaveFlow } from '../save-flow';
import { createCollabServer } from '../server';
import type { CollabWsTokenUtil } from '../types';
import { CONTENT_FIELD } from '../yjs-doc';
import { bindTestAccess, createTestAuthorization, createTestPersistence, createTestRechecker, makeFixtures } from './fixtures';
import { registerTestModels, type SmokeMongo, startInMemoryMongo, type TestModels } from './setup';

const stubWsTokenUtil: CollabWsTokenUtil = { verifyWsToken: () => null };
const stubPersistence = {} as CollabPersistencePort;
const stubAuthorization: CollabAuthorizationPort = {
  probe: async () => ({ kind: 'denied' }),
  readCollabAdmissionFacts: async () => null,
  checkCredential: async () => 'live',
};

describe('D-7: required dependency、inline fallback無し、publish失敗後の次save retry', () => {
  test('createCollabServer contains the failures of hooks the engine does not await: its own and an injected extension’s', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const engine = createCollabServer({
        persistence: stubPersistence,
        authorization: stubAuthorization,
        wsTokenUtil: stubWsTokenUtil,
        draftPublisher: jest.fn(),
        extensions: [{ onChange: () => Promise.reject(new TypeError('x')) }],
      });
      const configured = engine.hocuspocus as unknown as {
        extensions: Array<{ onChange: (payload: unknown) => Promise<void> }>;
        onChange: (payload: unknown) => Promise<void>;
        beforeSync: (payload: unknown) => Promise<void>;
      };
      await expect(configured.extensions[0].onChange({})).resolves.toBeUndefined();
      // No document in the payload: whatever a hook of the engine trips over stays inside as well.
      await expect(configured.onChange({})).resolves.toBeUndefined();
      await expect(configured.beforeSync({})).rejects.toThrow();
      expect(warn).toHaveBeenCalledTimes(2);
      await engine.shutdown();
    } finally {
      warn.mockRestore();
    }
  });

  test('a stored checkpoint a save applies to the live document is neither journalled nor taken for an unstored change', async () => {
    const appendJournal = jest.fn().mockResolvedValue(undefined);
    const docEpochs = createDocEpochStore();
    const beginCheckpoint = jest.fn().mockResolvedValue({ kind: 'gone' });
    const engine = createCollabServer({
      persistence: { appendJournal, beginCheckpoint, countJournal: async () => 0 } as unknown as CollabPersistencePort,
      authorization: stubAuthorization,
      wsTokenUtil: stubWsTokenUtil,
      draftPublisher: jest.fn(),
      docEpochs,
    });
    const document = Object.assign(new Y.Doc(), { name: 'page-1' });
    docEpochs.bindDocument(document, 0);
    const { onChange, beforeUnloadDocument } = engine.hocuspocus as unknown as Record<'onChange' | 'beforeUnloadDocument', (payload: unknown) => Promise<void>>;
    const change = (transactionOrigin: unknown) =>
      onChange({ documentName: 'page-1', document, update: new Uint8Array([0, 0]), context: {}, transactionOrigin });
    await change(CHECKPOINT_ORIGIN);
    await beforeUnloadDocument({ document });
    expect(appendJournal).not.toHaveBeenCalled();
    expect(beginCheckpoint).not.toHaveBeenCalled();
    // What another replica relayed is both, up to the moment the document is let go.
    await change({ source: 'redis' });
    await beforeUnloadDocument({ document });
    expect(appendJournal).toHaveBeenCalledTimes(1);
    expect(beginCheckpoint).toHaveBeenCalledTimes(1);
    await engine.shutdown();
  });

  describe('createCollabServer requires and forwards the draft publisher', () => {
    beforeEach(() => {
      lastCreateSaveFlowOpts = null;
    });

    it('forwards the injected draftPublisher verbatim to createSaveFlow', async () => {
      const draftPublisher: CollabDraftPublisher = jest.fn();
      const engine = createCollabServer({
        persistence: stubPersistence,
        authorization: stubAuthorization,
        wsTokenUtil: stubWsTokenUtil,
        draftPublisher,
        recheckTickMs: 0,
      });
      expect(lastCreateSaveFlowOpts?.draftPublisher).toBe(draftPublisher);
      await engine.shutdown();
    });

    it('refuses to build an engine or a save flow without a draft publisher', () => {
      expect(() =>
        createCollabServer({
          persistence: stubPersistence,
          authorization: stubAuthorization,
          wsTokenUtil: stubWsTokenUtil,
          draftPublisher: undefined as unknown as CollabDraftPublisher,
          recheckTickMs: 0,
        }),
      ).toThrow(/draftPublisher is required/);
      expect(() =>
        createSaveFlow({
          persistence: stubPersistence,
          compactor: { saveCheckpoint: jest.fn() },
          contributorsTracker: createContributorsTracker(),
          pageEventPublisher: { publish: jest.fn() },
          docEpochRevisions: createDocEpochStore(),
          draftPublisher: undefined as unknown as CollabDraftPublisher,
        }),
      ).toThrow(/draftPublisher is required/);
    });
  });

  describe('a draft publish failure never fails the save, and the next save retries it', () => {
    let memMongo: SmokeMongo;
    let models: TestModels;

    beforeAll(async () => {
      memMongo = await startInMemoryMongo();
      models = registerTestModels().models;
    });

    afterAll(async () => {
      await memMongo.stop();
    });

    it('runs no inline status write, keeps the saved Revision, and publishes on the next save', async () => {
      const fixtures = makeFixtures(models);
      const { pageId } = await fixtures.seedPage({ status: 'draft' });
      const user = await fixtures.seedUser();
      const persistence = createTestPersistence(models);
      const authorization = createTestAuthorization(models);
      const docEpochs = createDocEpochStore();
      const rechecker = createTestRechecker(authorization.port, docEpochs);
      const calls: string[] = [];
      let failNext = true;
      const draftPublisher: CollabDraftPublisher = async (id) => {
        calls.push(String(id));
        if (failNext) {
          failNext = false;
          throw new Error('publish failed');
        }
        await models.Page.collection.updateOne({ _id: id, status: 'draft' }, { $set: { status: 'published' } });
        return { status: 'committed' };
      };
      const flow = createSaveFlow({
        persistence: persistence.port,
        compactor: createCompactor({ persistence: persistence.port }),
        contributorsTracker: createContributorsTracker(),
        pageEventPublisher: { publish: jest.fn() },
        docEpochRevisions: docEpochs,
        draftPublisher,
      });

      const doc = new Y.Doc();
      docEpochs.bindDocument(doc, 0);
      const access = bindTestAccess(rechecker, { pageId, userId: user._id.toHexString(), epoch: 0, document: doc });

      doc.getText(CONTENT_FIELD).insert(0, 'first');
      const first = await flow.executeSave({ pageId, userId: user._id.toHexString(), access, document: doc });
      const afterFirst = await models.Page.collection.findOne({ _id: new Types.ObjectId(pageId) });
      expect(afterFirst?.status).toBe('draft');
      expect(String(afterFirst?.currentRevision)).toBe(first.revisionId);

      doc.getText(CONTENT_FIELD).insert(5, ' second');
      await flow.executeSave({ pageId, userId: user._id.toHexString(), access, document: doc });
      const afterSecond = await models.Page.collection.findOne({ _id: new Types.ObjectId(pageId) });
      expect(afterSecond?.status).toBe('published');
      expect(calls).toEqual([pageId, pageId]);
      await rechecker.stop();
    });
  });
});
