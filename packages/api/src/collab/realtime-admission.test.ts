import net from 'node:net';
import { Types } from 'mongoose';
import { collectionOf, makeUser, newId } from 'src/test/authorization-fixtures';
import { openClient, type RealtimeHarness, spawnRealtimeHarness, type TestClient, until } from 'src/test/realtime-harness-client';
import { REDIS_SMOKE_URLS, redisSmokeReachable, withRedisClient } from 'src/test/redis-smoke';
import { crowi } from 'src/test/setup';
import * as Y from 'yjs';

/**
 * D-3 / D-6 / D-7 with a real Hocuspocus engine: the one admission point of an editable delta, the drain of a normal
 * peer close, the journal stamped with the document's own epoch, the checkpoint merge across two replicas, and the
 * explicit save that lands its body in the checkpoint before the pointer moves.
 */

const pages = () => collectionOf('pages');
const revisions = () => collectionOf('revisions');
const journal = () => collectionOf('pageyjsupdates');

const decodeCheckpoint = (row: Record<string, unknown> | null): string => {
  const doc = new Y.Doc();
  const state = row?.yjsState as { buffer?: Buffer } | null | undefined;
  if (state?.buffer) Y.applyUpdate(doc, new Uint8Array(state.buffer));
  return doc.getText('content').toString();
};

const varUint = (value: number): number[] => {
  const out: number[] = [];
  let rest = value;
  while (rest > 0x7f) {
    out.push(0x80 | (rest & 0x7f));
    rest >>>= 7;
  }
  out.push(rest);
  return out;
};

/** A Hocuspocus sync frame built by hand, so a test can send one y-protocols sync type on its own. */
const syncFrame = (documentName: string, syncType: 0 | 1 | 2, payload: Uint8Array): Uint8Array => {
  const name = new TextEncoder().encode(documentName);
  const MESSAGE_TYPE_SYNC = 0;
  return new Uint8Array([...varUint(name.length), ...name, MESSAGE_TYPE_SYNC, syncType, ...varUint(payload.length), ...payload]);
};

/** A TCP relay in front of the test Redis, so a test can take Redis away from one engine and give it back. */
const startRedisRelay = async (target: string) => {
  const { hostname, port } = new URL(target);
  const sockets = new Set<net.Socket>();
  let down = false;
  let refused = 0;
  const server = net.createServer((inbound) => {
    inbound.on('error', () => undefined);
    if (down) {
      refused += 1;
      inbound.destroy();
      return;
    }
    const outbound = net.connect(Number(port), hostname);
    outbound.on('error', () => undefined);
    for (const socket of [inbound, outbound]) {
      sockets.add(socket);
      socket.on('close', () => {
        sockets.delete(socket);
        inbound.destroy();
        outbound.destroy();
      });
    }
    inbound.pipe(outbound).pipe(inbound);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const drop = () => {
    for (const socket of sockets) socket.destroy();
  };
  return {
    url: `redis://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    refused: () => refused,
    cut() {
      down = true;
      drop();
    },
    restore() {
      down = false;
    },
    async close() {
      drop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};

describe('admission, journal and checkpoints with a real engine (D-3, D-6, D-7)', () => {
  let harness: RealtimeHarness;
  let user: { _id: Types.ObjectId };
  const clients: TestClient[] = [];

  const seedPage = async (body = '', fields: Record<string, unknown> = {}) => {
    const pageId = newId();
    const revisionId = newId();
    const path = `/realtime-admission/${pageId.toHexString()}`;
    await revisions().insertOne({ _id: revisionId, page: pageId, path, body, format: 'markdown', author: user._id, createdAt: new Date() });
    await pages().insertOne({
      _id: pageId,
      path,
      status: 'published',
      grant: 1,
      creator: user._id,
      grantedUsers: [],
      redirectTo: null,
      revision: revisionId,
      currentRevision: revisionId,
      collabLifecycleVersion: 0,
      contentType: 'markdown',
      ...fields,
    });
    return pageId.toHexString();
  };

  const connect = async (on: RealtimeHarness, pageId: string, options: { readonly?: boolean } = {}) => {
    const token = await on.call<string>('mint', { pageId, userId: user._id.toHexString(), readonly: options.readonly ?? false });
    const client = openClient(on.port, pageId, token);
    clients.push(client);
    return client;
  };

  const serverText = async (on: RealtimeHarness, pageId: string) => (await on.call<{ text: string | null }>('document', { pageId })).text;
  const rows = (pageId: string) =>
    journal()
      .find({ pageId: new Types.ObjectId(pageId) })
      .toArray();
  const page = (pageId: string) => pages().findOne({ _id: new Types.ObjectId(pageId) });
  /** What `Page.updatePage` writes: a new Revision as the pointer, the Yjs lineage dropped, the epoch advanced. */
  const writeExternally = async (pageId: string, body: string) => {
    const row = await page(pageId);
    const revisionId = newId();
    await revisions().insertOne({
      _id: revisionId,
      page: new Types.ObjectId(pageId),
      path: row?.path,
      body,
      format: 'markdown',
      author: user._id,
      createdAt: new Date(),
    });
    await pages().updateOne(
      { _id: new Types.ObjectId(pageId) },
      { $set: { revision: revisionId, currentRevision: revisionId, yjsState: null, yjsCheckpointAt: null }, $inc: { collabLifecycleVersion: 1 } },
    );
  };

  const save = (client: TestClient) => client.provider.sendStateless(JSON.stringify({ kind: 'crowi:save' }));
  const saveResult = async (client: TestClient, from: number) => {
    await until(() => client.stateless.slice(from).some((payload) => payload.includes('crowi:save')), 10000, 'save answer');
    return JSON.parse(client.stateless.slice(from).find((payload) => payload.includes('crowi:save')) as string) as {
      kind: string;
      revisionId?: string;
      code?: string;
    };
  };
  const saveNow = async (client: TestClient) => {
    const from = client.stateless.length;
    save(client);
    return saveResult(client, from);
  };

  const resetFaults = async (on: RealtimeHarness) => {
    for (const point of [
      'authorization.probe',
      'authorization.readCollabAdmissionFacts',
      'persistence.appendJournal',
      'persistence.commitCheckpoint',
      'persistence.commitCheckpoint:after',
      'persistence.beginCheckpoint',
      'persistence.beginSave:after',
      'persistence.prepareRevision',
      'persistence.commitPointer',
      'persistence.pruneJournal',
      'persistence.readPage',
      'engine.invalidateDrain',
      'engine.beforeUnloadDocument',
    ]) {
      await on.call('fault', { point, hold: false, fail: 0, delayMs: 0, reset: true });
    }
    await on.call('decide', { clear: true, userId: user._id.toHexString() });
  };

  // The invalidation drain window never closes by the clock here: it ends when a test releases the held drain. A test
  // that restarts the engine spawns it with these options too, or every later test would run on the 100 ms default
  // grace, and a reconnect that lands after it would no longer be inside the drain.
  const harnessOptions = { retryMs: 200, graceMs: 600_000, drainDelayMs: 0 };

  beforeAll(async () => {
    user = await makeUser(crowi);
    harness = await spawnRealtimeHarness({ label: 'admission', ...harnessOptions });
  }, 90000);

  afterAll(async () => {
    await harness?.stop();
  }, 30000);

  afterEach(async () => {
    for (const client of clients.splice(0)) client.destroy();
    await resetFaults(harness);
  });

  describe('D-3: primary epoch不一致、別document世代、closed、DB失敗、type0/1/2、throw後queue', () => {
    it('a Page whose epoch moved under the document closes the connection with 4409 and applies nothing', async () => {
      const pageId = await seedPage('');
      const client = await connect(harness, pageId);
      await client.synced();
      await pages().updateOne({ _id: new Types.ObjectId(pageId) }, { $inc: { collabLifecycleVersion: 1 } });
      client.text.insert(0, 'refused');
      await until(() => client.closes.length > 0, 10000, 'closed');
      expect(client.closes).toEqual([4409]);
      expect(await rows(pageId)).toHaveLength(0);
      // The next document generation is materialised at the new epoch and never carries the refused frame.
      await until(async () => (await harness.call<{ connections: number }>('document', { pageId })).connections === 0, 10000, 'old generation drained');
      const fresh = await connect(harness, pageId);
      await fresh.synced();
      expect(fresh.text.toString()).toBe('');
      // Keep the journal row visible: the debounced checkpoint prunes what it folded.
      await harness.call('fault', { point: 'persistence.pruneJournal', hold: true, reset: true });
      fresh.text.insert(0, 'new generation');
      await until(async () => (await rows(pageId)).length === 1, 5000, 'new generation journalled');
      expect((await rows(pageId))[0].collabLifecycleVersion).toBe(1);
    });

    it('a state request (type 0) reads nothing at the admission; a sync reply (type 1) and an update (type 2) each read the primary Page once before they apply', async () => {
      const pageId = await seedPage('');
      const client = await connect(harness, pageId);
      await client.synced();
      const admissions = () => harness.call<number>('entered', { point: 'authorization.readCollabAdmissionFacts' });
      const send = (syncType: 0 | 1 | 2, payload: Uint8Array) => client.socket.send(syncFrame(client.provider.effectiveName, syncType, payload));
      // With the admission read held, the server still answers a state request: type 0 never waits on it.
      let answers = 0;
      client.provider.on('message', ({ event }: { event: MessageEvent }) => {
        const bytes = new Uint8Array(event.data as ArrayBuffer);
        let offset = 0;
        let nameLength = 0;
        for (let shift = 0; ; shift += 7) {
          const byte = bytes[offset++];
          nameLength |= (byte & 0x7f) << shift;
          if (byte < 0x80) break;
        }
        offset += nameLength;
        // A sync message (0) of type SyncStep2 (1) is the answer to a state request.
        if (bytes[offset] === 0 && bytes[offset + 1] === 1) answers += 1;
      });
      await harness.call('fault', { point: 'authorization.readCollabAdmissionFacts', hold: true });
      send(0, Y.encodeStateVector(new Y.Doc()));
      await until(() => answers > 0, 5000, 'type 0 answered while the admission read is held');
      await harness.call('fault', { point: 'authorization.readCollabAdmissionFacts', hold: false });
      // The provider's own sync reply to the server's state request goes through the admission; let it settle.
      await new Promise((resolve) => setTimeout(resolve, 200));
      const before = await admissions();
      const reply = new Y.Doc();
      reply.getText('content').insert(0, 'X');
      send(1, Y.encodeStateAsUpdate(reply));
      await until(async () => (await serverText(harness, pageId))?.includes('X') === true, 5000, 'type 1 applied');
      expect(await admissions()).toBe(before + 1);
      const update = new Y.Doc();
      update.getText('content').insert(0, 'Y');
      send(2, Y.encodeStateAsUpdate(update));
      await until(async () => (await serverText(harness, pageId))?.includes('Y') === true, 5000, 'type 2 applied');
      expect(await admissions()).toBe(before + 2);
      expect(client.closes).toEqual([]);
    });

    it('an admission read that fails closes with 1013; the frame and everything queued behind it are refused', async () => {
      const pageId = await seedPage('');
      const client = await connect(harness, pageId);
      await client.synced();
      await harness.call('fault', { point: 'authorization.readCollabAdmissionFacts', fail: 1 });
      client.text.insert(0, 'F');
      client.text.insert(1, 'G');
      await until(() => client.closes.length > 0, 10000, 'closed');
      expect(client.closes).toEqual([1013]);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await rows(pageId)).toHaveLength(0);
    });

    it('a readonly connection syncs without any admission read; its changes go to the readonly branch and are not applied', async () => {
      const pageId = await seedPage('seed');
      const before = await harness.call<number>('entered', { point: 'authorization.readCollabAdmissionFacts' });
      const viewer = await connect(harness, pageId, { readonly: true });
      await viewer.synced();
      expect(viewer.text.toString()).toBe('seed');
      viewer.text.insert(0, 'readonly edit ');
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await harness.call<number>('entered', { point: 'authorization.readCollabAdmissionFacts' })).toBe(before);
      expect(await serverText(harness, pageId)).toBe('seed');
      expect(viewer.closes).toEqual([]);
    });

    it('a connection the registry closed refuses its queued frames at the entry', async () => {
      const pageId = await seedPage('');
      const client = await connect(harness, pageId);
      await client.synced();
      await harness.call('fault', { point: 'authorization.readCollabAdmissionFacts', hold: true });
      client.text.insert(0, 'F');
      await until(async () => (await harness.call<number>('entered', { point: 'authorization.readCollabAdmissionFacts' })) > 0, 5000, 'admission held');
      client.text.insert(1, 'G');
      await harness.call('decide', { userId: user._id.toHexString(), read: 'deny-forbidden', edit: 'deny-forbidden' });
      await harness.call('recheck', { target: { pageId } });
      await until(() => client.closes.length > 0, 10000, 'closed');
      await harness.call('fault', { point: 'authorization.readCollabAdmissionFacts', hold: false });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await rows(pageId)).toHaveLength(0);
    });
  });

  describe('D-2/3: 実engineでFのprimary admission readをbarrier停止し後続Gをqueue→peer close→barrier解放。F/Gを適用・固定epoch journal・last-close checkpointへ保存し再load全文一致、onDisconnect後にcap解放1回。タブ終了/SPA遷移/token交換のprovider.destroy相当を再現し、強制失効closeではF/G拒否を対照検証', () => {
    it('frames held at the admission when the tab closes are applied, journalled at the document epoch, checkpointed and reloaded; the slot is released once', async () => {
      const pageId = await seedPage('');
      const before = (await harness.call<Array<{ method: string }>>('capCalls')).length;
      const client = await connect(harness, pageId);
      await client.synced();
      await harness.call('fault', { point: 'authorization.readCollabAdmissionFacts', hold: true, reset: true });
      // Keep the journal rows visible: the last-close checkpoint prunes what it folded.
      await harness.call('fault', { point: 'persistence.pruneJournal', hold: true, reset: true });
      client.text.insert(0, 'F');
      await until(async () => (await harness.call<number>('entered', { point: 'authorization.readCollabAdmissionFacts' })) > 0, 5000, 'F held');
      client.text.insert(1, 'G');
      await new Promise((resolve) => setTimeout(resolve, 50));
      // The tab goes away: an SPA navigation, a token swap or a closed tab all look like this.
      client.destroy();
      clients.splice(clients.indexOf(client), 1);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await harness.call('fault', { point: 'authorization.readCollabAdmissionFacts', hold: false });
      await until(async () => (await rows(pageId)).length >= 2, 10000, 'journalled');
      expect((await rows(pageId)).every((row) => row.collabLifecycleVersion === 0)).toBe(true);
      await until(async () => decodeCheckpoint(await page(pageId)) === 'FG', 10000, 'last-close checkpoint');
      await harness.call('fault', { point: 'persistence.pruneJournal', hold: false });
      const calls = (await harness.call<Array<{ method: string }>>('capCalls')).slice(before);
      await until(
        async () => (await harness.call<Array<{ method: string }>>('capCalls')).slice(before).filter((call) => call.method === 'release').length === 1,
        5000,
        'released',
      );
      expect(calls.filter((call) => call.method === 'tryAcquire')).toHaveLength(1);
      const reader = await connect(harness, pageId, { readonly: true });
      await reader.synced();
      expect(reader.text.toString()).toBe('FG');
    });

    it('contrast: a forced revocation while F is held refuses F and G', async () => {
      const pageId = await seedPage('');
      const client = await connect(harness, pageId);
      await client.synced();
      await harness.call('fault', { point: 'authorization.readCollabAdmissionFacts', hold: true, reset: true });
      client.text.insert(0, 'F');
      await until(async () => (await harness.call<number>('entered', { point: 'authorization.readCollabAdmissionFacts' })) > 0, 5000, 'F held');
      client.text.insert(1, 'G');
      await harness.call('decide', { userId: user._id.toHexString(), denied: true });
      await harness.call('recheck', { target: { userId: user._id.toHexString() } });
      await until(() => client.closes.length > 0, 10000, 'revoked');
      await harness.call('fault', { point: 'authorization.readCollabAdmissionFacts', hold: false });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await rows(pageId)).toHaveLength(0);
      expect(decodeCheckpoint(await page(pageId))).toBe('');
    });
  });

  describe('D-6/7: A checkpoint→B明示save→後続checkpointを止めjournalをTTL相当削除→engine再起動でB。保存中のC入力はRevision Bへ混ざらず、先行checkpoint Cも巻き戻さない。checkpoint障害/応答喪失ではpointer不変・save-ok無し、空本文saveはDB_ERRORでpointer不変', () => {
    it('input typed during the save stays out of the Revision; an earlier checkpoint is merged, not rolled back; the body survives the journal TTL and a restart', async () => {
      const pageId = await seedPage('');
      const client = await connect(harness, pageId);
      await client.synced();
      client.text.insert(0, 'A');
      await until(async () => (await serverText(harness, pageId)) === 'A', 5000, 'A applied');
      await harness.call('flushStores');
      await until(async () => decodeCheckpoint(await page(pageId)) === 'A', 5000, 'A checkpointed');
      client.text.insert(1, 'B');
      await until(async () => (await serverText(harness, pageId)) === 'AB', 5000, 'B applied');
      await harness.call('fault', { point: 'persistence.prepareRevision', hold: true, reset: true });
      const from = client.stateless.length;
      save(client);
      await until(async () => (await harness.call<number>('entered', { point: 'persistence.prepareRevision' })) > 0, 5000, 'save held');
      client.text.insert(2, 'C');
      await until(async () => (await serverText(harness, pageId)) === 'ABC', 5000, 'C applied');
      await harness.call('flushStores');
      await until(async () => decodeCheckpoint(await page(pageId)) === 'ABC', 5000, 'C checkpointed before the pointer');
      await harness.call('fault', { point: 'persistence.prepareRevision', hold: false });
      const result = await saveResult(client, from);
      expect(result.kind).toBe('crowi:save-ok');
      expect((await revisions().findOne({ _id: new Types.ObjectId(result.revisionId) }))?.body).toBe('AB');
      expect(String((await page(pageId))?.currentRevision)).toBe(result.revisionId);
      expect(decodeCheckpoint(await page(pageId))).toBe('ABC');

      // Later checkpoints stop, the journal expires, the engine restarts: the saved body is still the lineage.
      client.destroy();
      clients.splice(clients.indexOf(client), 1);
      await harness.call('fault', { point: 'persistence.beginCheckpoint', fail: 1000 });
      await journal().deleteMany({ pageId: new Types.ObjectId(pageId) });
      await harness.stop();
      harness = await spawnRealtimeHarness({ label: 'admission-restarted', ...harnessOptions });
      const reader = await connect(harness, pageId, { readonly: true });
      await reader.synced();
      expect(reader.text.toString()).toContain('AB');
    }, 120000);

    it('a checkpoint that fails or loses its answer leaves the pointer where it was and sends no save-ok', async () => {
      const pageId = await seedPage('base');
      const before = (await page(pageId))?.currentRevision;
      const client = await connect(harness, pageId);
      await client.synced();
      client.text.insert(4, ' edit');
      await until(async () => (await serverText(harness, pageId)) === 'base edit', 5000, 'applied');
      await harness.call('fault', { point: 'persistence.commitCheckpoint', fail: 3 });
      const from = client.stateless.length;
      save(client);
      const result = await saveResult(client, from);
      expect(result).toMatchObject({ kind: 'crowi:save-error', code: 'DB_ERROR' });
      expect(String((await page(pageId))?.currentRevision)).toBe(String(before));
    });

    it('an empty body save fails with DB_ERROR, leaves the pointer and the checkpoint where they were and sends no save-ok', async () => {
      const pageId = await seedPage('to be cleared');
      const before = (await page(pageId))?.currentRevision;
      const revisionCount = await revisions().countDocuments({ page: new Types.ObjectId(pageId) });
      const client = await connect(harness, pageId);
      await client.synced();
      client.text.insert(client.text.length, '!');
      await until(async () => (await serverText(harness, pageId)) === 'to be cleared!', 5000, 'edit applied');
      await harness.call('flushStores');
      await until(async () => decodeCheckpoint(await page(pageId)) === 'to be cleared!', 5000, 'edit checkpointed');
      client.text.delete(0, client.text.length);
      await until(async () => (await serverText(harness, pageId)) === '', 5000, 'cleared');
      const from = client.stateless.length;
      save(client);
      const result = await saveResult(client, from);
      expect(result).toMatchObject({ kind: 'crowi:save-error', code: 'DB_ERROR' });
      expect(client.stateless.slice(from).some((payload) => payload.includes('crowi:save-ok'))).toBe(false);
      expect(String((await page(pageId))?.currentRevision)).toBe(String(before));
      expect(await revisions().countDocuments({ page: new Types.ObjectId(pageId) })).toBe(revisionCount);
      expect(decodeCheckpoint(await page(pageId))).toBe('to be cleared!');
    });
  });

  describe('an external write to an open Page', () => {
    it('a client that reconnects inside the invalidation drain saves at once and after it, the old document never; a later write still CONFLICTs', async () => {
      const pageId = await seedPage('before');
      const old = await connect(harness, pageId);
      await old.synced();
      old.text.insert(0, 'unsaved ');
      await until(async () => (await serverText(harness, pageId)) === 'unsaved before', 5000, 'unsaved edit on the old document');
      await writeExternally(pageId, 'external');
      await harness.call('fault', { point: 'engine.invalidateDrain', hold: true, reset: true });
      await harness.call('invalidate', { pageIds: [pageId], reason: 'page-body-replaced' });
      await until(() => old.stateless.some((payload) => payload.includes('crowi:force-reload')), 5000, 'force-reload');

      // The force-reloaded client comes back while the drain is still open.
      const fresh = await connect(harness, pageId);
      await fresh.synced();
      expect(fresh.text.toString()).toBe('external');
      // The old document has left the page's generation. The new one is of the current one, drain or not.
      expect(await saveNow(old)).toMatchObject({ kind: 'crowi:save-error', code: 'CONFLICT' });
      expect(await saveNow(fresh)).toMatchObject({ kind: 'crowi:save-ok' });

      // What is typed into it is checkpointed during the drain too.
      fresh.text.insert(0, 'in the drain ');
      await until(async () => decodeCheckpoint(await page(pageId)) === 'in the drain external', 5000, 'checkpoint during the drain');
      fresh.text.delete(0, 'in the drain '.length);

      await harness.call('fault', { point: 'engine.invalidateDrain', hold: false });
      await until(
        async () => (await harness.call<Array<{ connections: number }>>('documentInstances', { pageId }))[0]?.connections === 0,
        10000,
        'old connection closed by the drain',
      );
      // The old document's last-close checkpoint runs after the drain recorded the new base: its text still stays out.
      await until(
        async () => {
          const [drained] = await harness.call<Array<{ unloadsSettled: number; destroyed: boolean }>>('documentInstances', { pageId });
          return drained.unloadsSettled > 0 && drained.destroyed;
        },
        10000,
        'old document unloaded',
      );
      await harness.call('flushStores');
      expect(decodeCheckpoint(await page(pageId))).not.toContain('unsaved');

      fresh.text.insert(0, 'after the drain ');
      await until(async () => (await serverText(harness, pageId)) === 'after the drain external', 5000, 'edit applied');
      const saved = await saveNow(fresh);
      expect(saved.kind).toBe('crowi:save-ok');
      expect(String((await page(pageId))?.currentRevision)).toBe(saved.revisionId);
      expect((await revisions().findOne({ _id: new Types.ObjectId(saved.revisionId) }))?.body).toBe('after the drain external');
      expect(decodeCheckpoint(await page(pageId))).not.toContain('unsaved');

      // Another writer replaces the body under the document: its next save is refused.
      fresh.text.insert(0, '!');
      await until(async () => (await serverText(harness, pageId))?.startsWith('!') === true, 5000, 'second edit applied');
      await writeExternally(pageId, 'raced');
      expect(await saveNow(fresh)).toMatchObject({ kind: 'crowi:save-error', code: 'CONFLICT' });
    }, 30000);
  });

  it('an edit that only the journal kept is checkpointed by opening the page, without further input', async () => {
    const pageId = await seedPage('body');
    const typing = await connect(harness, pageId);
    await typing.synced();
    await harness.call('fault', { point: 'persistence.commitCheckpoint', hold: true, reset: true });
    typing.text.insert(4, ' typed');
    await until(async () => (await rows(pageId)).length === 1, 5000, 'journalled');
    const [row] = await rows(pageId);
    await harness.call('fault', { point: 'persistence.commitCheckpoint', hold: false });
    typing.destroy();
    await until(async () => !(await harness.call<{ loaded: boolean }>('document', { pageId })).loaded, 10000, 'unloaded');
    // What a killed process leaves: the row, and no checkpoint.
    await pages().updateOne({ _id: new Types.ObjectId(pageId) }, { $set: { yjsState: null, yjsCheckpointAt: null } });
    await journal().deleteMany({ pageId: new Types.ObjectId(pageId) });
    await journal().insertOne(row);
    const reading = await connect(harness, pageId);
    await reading.synced();
    expect(reading.text.toString()).toBe('body typed');
    await until(async () => decodeCheckpoint(await page(pageId)) === 'body typed', 5000, 'checkpointed by the load');
  });

  it('an edit the journal refused is checkpointed without any further input, even when the first checkpoint fails too', async () => {
    const pageId = await seedPage('');
    const client = await connect(harness, pageId);
    await client.synced();
    await harness.call('fault', { point: 'persistence.appendJournal', fail: 1000 });
    await harness.call('fault', { point: 'persistence.commitCheckpoint', fail: 1 });
    client.text.insert(0, 'not journalled');
    await until(async () => decodeCheckpoint(await page(pageId)) === 'not journalled', 5000, 'checkpointed by the retry');
    expect(await rows(pageId)).toHaveLength(0);
    expect(client.closes).toEqual([]);
  });

  describe('engine shutdown', () => {
    it('returns only once a running store and the one queued behind it are in the checkpoint, and gives up on a store that never ends', async () => {
      const quiet = { debounce: 600_000, maxDebounce: 600_000 };
      const [slow, stuck] = await Promise.all([
        spawnRealtimeHarness({ label: 'shutdown-slow', ...quiet }),
        spawnRealtimeHarness({ label: 'shutdown-stuck', ...quiet, persistLimitMs: 300 }),
      ]);
      try {
        const startStore = async (on: RealtimeHarness, fault: Record<string, unknown>) => {
          const pageId = await seedPage('');
          const client = await connect(on, pageId);
          await client.synced();
          await on.call('fault', { point: 'persistence.commitCheckpoint', reset: true, ...fault });
          client.text.insert(0, 'one');
          await until(async () => (await serverText(on, pageId)) === 'one', 5000, 'first edit');
          await on.call('flushStores');
          await until(async () => (await on.call<number>('entered', { point: 'persistence.commitCheckpoint' })) === 1, 5000, 'store running');
          return { pageId, client };
        };

        const { pageId, client } = await startStore(slow, { delayMs: 200 });
        client.text.insert(3, ' two');
        await until(async () => (await serverText(slow, pageId)) === 'one two', 5000, 'edit during the store');
        await slow.call('engineShutdown');
        expect(decodeCheckpoint(await page(pageId))).toBe('one two');

        const held = await startStore(stuck, { hold: true });
        await stuck.call('engineShutdown');
        expect(decodeCheckpoint(await page(held.pageId))).toBe('');
      } finally {
        for (const client of clients.splice(0)) client.destroy();
        await Promise.all([slow.stop(), stuck.stop()]);
      }
    }, 60000);
  });

  describe('two replicas over a real Redis', () => {
    const redisUrl = REDIS_SMOKE_URLS.config;
    let a: RealtimeHarness;
    let b: RealtimeHarness;

    beforeAll(async () => {
      if (!redisSmokeReachable.config) throw new Error(`the test Redis at ${redisUrl} is not reachable: start it with docker compose up -d`);
      [a, b] = await Promise.all([
        spawnRealtimeHarness({ label: 'replica-a', redisUrl, retryMs: 1000, debounce: 600_000, maxDebounce: 600_000 }),
        spawnRealtimeHarness({ label: 'replica-b', redisUrl, retryMs: 1000, debounce: 600_000, maxDebounce: 600_000 }),
      ]);
    }, 120000);

    afterAll(async () => {
      await Promise.all([a?.stop(), b?.stop()]);
    }, 30000);

    afterEach(async () => {
      await Promise.all([resetFaults(a), resetFaults(b)]);
    });

    describe('D-3: admission後にdecision/共有pageId epochを変更しても旧document epochでappendし欠落/新epoch retagなし、Redis/local updateのstamp、readonly初期sync、ACKとDB保存を分離', () => {
      it('a decision change and an epoch move after admission neither retract the change nor retag its row; the ACK is not durability', async () => {
        const pageId = await seedPage('');
        const client = await connect(harness, pageId);
        await client.synced();
        const admissions = () => harness.call<number>('entered', { point: 'authorization.readCollabAdmissionFacts' });
        const viewer = await connect(harness, pageId, { readonly: true });
        await viewer.synced();
        const admittedBefore = await admissions();
        await harness.call('fault', { point: 'persistence.appendJournal', hold: true, reset: true });
        client.text.insert(0, 'admitted');
        await until(async () => (await harness.call<number>('entered', { point: 'persistence.appendJournal' })) > 0, 5000, 'append held');
        // The client has its acknowledgement, the journal row is not durable yet.
        await until(() => !client.provider.hasUnsyncedChanges, 5000, 'acked');
        expect(await rows(pageId)).toHaveLength(0);
        // The readonly viewer's initial sync read nothing at the admission; it receives the admitted change all the same.
        await until(() => viewer.text.toString() === 'admitted', 5000, 'relayed to the readonly viewer');
        expect(await admissions()).toBe(admittedBefore + 1);
        // The decision changes and the shared epoch moves while the append is in flight.
        await harness.call('decide', { userId: user._id.toHexString(), read: 'deny-forbidden', edit: 'deny-forbidden' });
        await pages().updateOne({ _id: new Types.ObjectId(pageId) }, { $inc: { collabLifecycleVersion: 1 } });
        await harness.call('fault', { point: 'persistence.appendJournal', hold: false });
        await until(async () => (await rows(pageId)).length === 1, 5000, 'row written');
        expect((await rows(pageId))[0].collabLifecycleVersion).toBe(0);
      });

      it('an update relayed over Redis is journalled on the receiving replica under its own document epoch, like a local one', async () => {
        const pageId = await seedPage('body');
        const onA = await connect(a, pageId);
        const onB = await connect(b, pageId);
        await Promise.all([onA.synced(), onB.synced()]);
        await b.call('fault', { point: 'persistence.appendJournal', hold: true, reset: true });
        onA.text.insert(0, 'from A');
        await until(() => onB.text.toString() === 'from Abody', 10000, 'relayed to B');
        await until(async () => (await b.call<number>('entered', { point: 'persistence.appendJournal' })) > 0, 5000, 'B append held');
        await until(async () => (await rows(pageId)).length === 1, 5000, 'A journalled');
        // The shared epoch moves while B's append of the relayed update is in flight.
        await pages().updateOne({ _id: new Types.ObjectId(pageId) }, { $inc: { collabLifecycleVersion: 1 } });
        await b.call('fault', { point: 'persistence.appendJournal', hold: false });
        await until(async () => (await rows(pageId)).length === 2, 5000, 'B journalled');
        expect((await rows(pageId)).map((row) => row.collabLifecycleVersion)).toEqual([0, 0]);
      }, 60000);
    });

    // The extension-redis smoke project has no MongoDB, and this case seeds Pages and reads journal rows.
    describe('D-3: 実Redis二engineのSyncStep2がconnection無しで届く、journal durable-before-broadcastを仮定しない', () => {
      it('a SyncStep2 relayed from the other replica reaches a document with no connection, and the relay does not wait for the journal', async () => {
        const pageId = await seedPage('');
        const onA = await connect(a, pageId);
        await onA.synced();
        await a.call('fault', { point: 'persistence.appendJournal', hold: true, reset: true });
        onA.text.insert(0, 'relayed before durable');
        await until(async () => (await a.call<number>('entered', { point: 'persistence.appendJournal' })) > 0, 5000, 'append held on A');
        expect(await rows(pageId)).toHaveLength(0);
        // B loads the document from the database (empty) and receives A's state over Redis: that reply has no connection.
        const onB = await connect(b, pageId);
        await onB.synced();
        await until(() => onB.text.toString() === 'relayed before durable', 10000, 'state relayed to B');
        expect(onB.closes).toEqual([]);
        // B journals the relayed update under its own document's epoch; A's own row is still held.
        expect((await rows(pageId)).every((row) => row.collabLifecycleVersion === 0)).toBe(true);
        const beforeRelease = (await rows(pageId)).length;
        await a.call('fault', { point: 'persistence.appendJournal', hold: false });
        await until(async () => (await rows(pageId)).length > beforeRelease, 5000, 'journalled after release');
        expect((await rows(pageId)).every((row) => (row.collabLifecycleVersion ?? 0) === 0)).toBe(true);
        onB.text.insert(0, '>');
        await until(() => onA.text.toString() === '>relayed before durable', 10000, 'B edit relayed to A');
        await until(async () => (await rows(pageId)).length > beforeRelease + 1, 5000, 'B edit journalled');
        expect((await rows(pageId)).every((row) => row.collabLifecycleVersion === 0)).toBe(true);
      }, 60000);
    });

    describe('D-6: 二engine+実Redis、Aのcheckpoint/prune後もBへの同期をbarrierで遅延、Bのstore-only/count checkpointでAの挿入・削除を保持。BがAより前にbeginしたCAS missと後にbeginしたmergeの両順序', () => {
      it.each([
        ['AC-16: B begins before A commits (B misses, then merges)', true],
        ['AC-16: B begins after A committed (B merges at once)', false],
      ])(
        '%s',
        async (_label, bFirst) => {
          const pageId = await seedPage('');
          const onA = await connect(a, pageId);
          const onB = await connect(b, pageId);
          await Promise.all([onA.synced(), onB.synced()]);
          onA.text.insert(0, 'hello world');
          await until(() => onB.text.toString() === 'hello world', 10000, 'relayed to B');
          onA.text.delete(5, 6);
          await until(async () => (await serverText(a, pageId)) === 'hello', 5000, 'deletion on A');
          // B has a store of its own pending: its client edits too.
          onB.text.insert(0, '>');
          await until(async () => (await serverText(b, pageId))?.startsWith('>') === true, 5000, 'edit on B');
          if (bFirst) {
            // B's checkpoint has begun from the stored bytes and is held before its write while A's checkpoint lands.
            await b.call('fault', { point: 'persistence.commitCheckpoint', hold: true, reset: true });
            await b.call('flushStores');
            await until(async () => (await b.call<number>('entered', { point: 'persistence.commitCheckpoint' })) === 1, 5000, 'B begun and held');
          }
          await a.call('flushStores');
          await until(async () => decodeCheckpoint(await page(pageId)).includes('hello'), 5000, 'A checkpointed');
          if (!bFirst) {
            await b.call('fault', { point: 'persistence.commitCheckpoint', reset: true });
            await b.call('flushStores');
            await until(async () => (await b.call<number>('entered', { point: 'persistence.commitCheckpoint' })) === 1, 5000, 'B stored after A');
          } else {
            await b.call('fault', { point: 'persistence.commitCheckpoint', hold: false });
            // B's write was pinned to the bytes it began from, which A has since replaced: it misses and begins again.
            await until(async () => (await b.call<number>('entered', { point: 'persistence.commitCheckpoint' })) >= 2, 10000, 'B missed and re-began');
          }
          await new Promise((resolve) => setTimeout(resolve, 500));
          onB.text.insert(onB.text.length, '!');
          await until(async () => (await serverText(b, pageId))?.endsWith('!') === true, 5000, 'B edit');
          await b.call('flushStores');
          await a.call('flushStores');
          await until(async () => decodeCheckpoint(await page(pageId)) === '>hello!', 10000, 'merged checkpoint keeps both replicas’ inserts and the deletion');
        },
        60000,
      );

      it('B syncs only after A checkpointed and pruned, and B’s store-only checkpoint keeps A’s insertion and deletion', async () => {
        const pageId = await seedPage('');
        const onA = await connect(a, pageId);
        await onA.synced();
        onA.text.insert(0, 'hello world');
        onA.text.delete(5, 6);
        await until(async () => (await serverText(a, pageId)) === 'hello', 5000, 'edits on A');
        // B's document cannot load until the barrier is released: nothing reaches B before A's checkpoint and prune.
        await b.call('fault', { point: 'persistence.readPage', hold: true, reset: true });
        const onB = await connect(b, pageId);
        await until(async () => (await b.call<number>('entered', { point: 'persistence.readPage' })) > 0, 5000, 'B load held');
        await a.call('flushStores');
        await until(async () => decodeCheckpoint(await page(pageId)) === 'hello', 10000, 'A checkpointed');
        await until(async () => (await rows(pageId)).length === 0, 10000, 'A pruned its journal');
        expect(onB.text.toString()).toBe('');
        await b.call('fault', { point: 'persistence.readPage', hold: false });
        await onB.synced();
        await until(() => onB.text.toString() === 'hello', 10000, 'B synced after the prune');
        onB.text.insert(0, '>');
        await until(async () => (await serverText(b, pageId)) === '>hello', 5000, 'edit on B');
        await b.call('flushStores');
        await until(async () => decodeCheckpoint(await page(pageId)) === '>hello', 10000, 'B store-only checkpoint keeps A’s insertion and deletion');
      }, 60000);

      it('a page nobody edited yet shows its body once on both replicas, and an edit on each reaches the other', async () => {
        const pageId = await seedPage('body');
        const [onA, onB] = await Promise.all([connect(a, pageId), connect(b, pageId)]);
        await Promise.all([onA.synced(), onB.synced()]);
        onA.text.insert(0, 'A ');
        onB.text.insert(onB.text.length, ' B');
        await until(
          () => onA.text.toString() === onB.text.toString() && onA.text.toString().includes('A ') && onA.text.toString().includes(' B'),
          10000,
          'exchanged',
        );
        expect(onA.text.toString()).toBe('A body B');
      });

      it('an edit made and closed on B while A is storing reaches the checkpoint, so it outlives the journal', async () => {
        const pageId = await seedPage('body');
        const onA = await connect(a, pageId);
        const onB = await connect(b, pageId);
        await Promise.all([onA.synced(), onB.synced()]);
        onA.text.insert(0, 'hello');
        await until(() => onB.text.toString() === 'hellobody', 10000, 'relayed to B');
        // A's store has written its checkpoint and not returned yet, so what it captured cannot include B's edit.
        await a.call('fault', { point: 'persistence.commitCheckpoint:after', hold: true, reset: true });
        await a.call('flushStores');
        await until(async () => (await a.call<number>('entered', { point: 'persistence.commitCheckpoint:after' })) === 1, 5000, 'A store held');
        await b.call('fault', { point: 'persistence.commitCheckpoint', reset: true });
        onB.text.insert(5, ' from B');
        await until(async () => (await serverText(b, pageId)) === 'hello from Bbody', 5000, 'edit on B');
        onB.destroy();
        await until(async () => (await b.call<number>('entered', { point: 'persistence.commitCheckpoint' })) === 1, 5000, 'B stored while A is still storing');
        const isLoaded = async (on: RealtimeHarness) => (await on.call<{ loaded: boolean }>('document', { pageId })).loaded;
        await until(async () => !(await isLoaded(b)), 10000, 'B unloaded');
        await a.call('fault', { point: 'persistence.commitCheckpoint:after', hold: false });
        onA.destroy();
        await until(async () => !(await isLoaded(a)), 10000, 'A unloaded');
        // The journal's one-hour TTL.
        await journal().deleteMany({ pageId: new Types.ObjectId(pageId) });
        const reopened = await connect(a, pageId);
        await reopened.synced();
        expect(reopened.text.toString()).toBe('hello from Bbody');
      }, 60000);
    });

    describe('notices of a write and a read from outside the editor', () => {
      it('a write reaches the editor on the other replica once; a read reaches nobody there', async () => {
        // Nobody edited the page yet, so each replica seeds its document from the revision body.
        const pageId = await seedPage('alpha\n\nbeta\n');
        const [onA, onB] = await Promise.all([connect(a, pageId), connect(b, pageId)]);
        await Promise.all([onA.synced(), onB.synced()]);
        const actor = { user: { id: user._id.toHexString(), username: 'reader', name: 'Reader', image: null }, toolName: 'Claude Code', via: 'pat' };
        const edits = (client: TestClient) => client.stateless.filter((payload) => payload.includes('crowi:live-edit'));
        const write = (body: string) =>
          a.call<{ kind: string }>('writeLive', { pageId, userId: user._id.toHexString(), body, expectedRevisionId: null, editVia: 'pat', actor });

        expect((await write('ALPHA\n\nbeta\n')).kind).toBe('saved');
        await until(() => edits(onB).length === 1 && onB.text.toString() === 'ALPHA\n\nbeta\n', 10000, 'notice relayed to B');
        await a.call('notifyLiveRead', { pageId, actor });
        await until(() => onA.stateless.some((payload) => payload.includes('crowi:live-read')), 10000, 'read notice on A');
        // A second write travels the same channel after the read notice would have.
        expect((await write('ALPHA\n\nBETA\n')).kind).toBe('saved');
        await until(() => edits(onB).length === 2, 10000, 'second notice relayed to B');

        expect(edits(onA)).toHaveLength(2);
        expect(onB.stateless.some((payload) => payload.includes('crowi:live-read'))).toBe(false);
      }, 60000);
    });

    /** The names of the people whose cursor `client` shows, its own included. */
    const people = (client: TestClient) =>
      [...(client.provider.awareness?.getStates().values() ?? [])]
        .map((state) => state.name as string | undefined)
        .filter(Boolean)
        .sort();

    it('a cursor crosses Redis once, and is gone everywhere as soon as its connection drops', async () => {
      const pageId = await seedPage('body');
      const [onA, onB] = await Promise.all([connect(a, pageId), connect(b, pageId)]);
      await Promise.all([onA.synced(), onB.synced()]);
      onB.provider.setAwarenessField('name', 'B');
      await until(() => people(onA).join() === 'B', 5000, 'B seen on A');

      await withRedisClient(redisUrl, async (monitor) => {
        const names: string[] = [];
        await monitor.pSubscribe(`*:collab:${pageId}:*`, (message) => {
          // Only an awareness message carries the state itself.
          if (message.includes('"name":"A"')) names.push(message);
        });
        onA.provider.setAwarenessField('name', 'A');
        await until(() => people(onB).join() === 'A,B', 5000, 'A seen on B');
        onB.text.insert(0, '!');
        await until(() => onA.text.toString() === '!body', 5000, 'whatever B sent back has arrived');
        expect(names).toHaveLength(1);
      });

      // The network goes away under A's only connection: the client says nothing, and its replica has no reader left.
      (onA.socket.webSocket as unknown as { terminate(): void }).terminate();
      await until(() => people(onB).join() === 'B', 3000, 'A gone from B');
    });

    describe('an external write while both replicas have the page open', () => {
      /** Resolves once whatever `a` and `b` had sent each other before the call has been received, answers included. */
      const settle = async (pair: { onA: TestClient; onB: TestClient }, mark: string) => {
        pair.onA.text.insert(0, `a${mark}`);
        await until(() => pair.onB.text.toString().includes(`a${mark}`), 10000, 'marker from A');
        pair.onB.text.insert(0, `b${mark}`);
        await until(() => pair.onA.text.toString().includes(`b${mark}`), 10000, 'marker from B');
      };
      const openOnBoth = async (body: string) => {
        const pageId = await seedPage(body);
        const [onA, onB] = await Promise.all([connect(a, pageId), connect(b, pageId)]);
        await Promise.all([onA.synced(), onB.synced()]);
        return { pageId, onA, onB };
      };
      const journalText = async (pageId: string, epoch: number) => {
        const doc = new Y.Doc();
        for (const row of await rows(pageId)) {
          if (row.collabLifecycleVersion === epoch) Y.applyUpdate(doc, new Uint8Array((row.payload as { buffer: Buffer }).buffer));
        }
        return JSON.stringify(doc.store.clients.size ? [...doc.store.clients.values()].flat().map((struct) => (struct as Y.Item).content) : []);
      };
      const channelsOf = (pageId: string) => withRedisClient(redisUrl, (client) => client.pubSubChannels(`*:collab:${pageId}*`));

      it('the document of the old body on B never mixes with the new one on A, in either direction, and B ends up on the new body', async () => {
        const marker = await openOnBoth('');
        const { pageId, onA, onB } = await openOnBoth('OLD body');
        onB.text.insert(0, 'typed on B ');
        await until(() => onA.text.toString() === 'typed on B OLD body', 10000, 'same generation relayed');
        const idle = await connect(b, pageId, { readonly: true });
        await idle.synced();

        await writeExternally(pageId, 'new body');
        await a.call('invalidate', { pageIds: [pageId], reason: 'page-body-replaced' });
        // The reload notice still reaches the readers on the other replica: it belongs to the old document.
        for (const client of [onA, onB]) {
          await until(() => client.stateless.some((payload) => payload.includes('crowi:force-reload')), 5000, 'force-reload');
        }
        const fresh = await connect(a, pageId);
        await fresh.synced();
        fresh.text.insert(0, 'fresh ');
        await settle(marker, '1');
        expect(await serverText(a, pageId)).toBe('fresh new body');
        expect(await serverText(b, pageId)).toBe('typed on B OLD body');

        // B's reader goes on typing into the old document: the connection is closed and the text goes nowhere.
        onB.text.insert(0, 'LATE ');
        await until(() => onB.closes.length > 0, 10000, 'stale editor closed');
        expect(onB.closes).toEqual([4409]);
        // A reader who types nothing is closed by the periodic re-check.
        expect(idle.closes).toEqual([]);
        await b.call('recheck', { target: { pageId } });
        await until(() => idle.closes.length > 0, 5000, 'stale reader closed');
        expect(idle.closes).toEqual([4409]);
        await settle(marker, '2');
        expect(fresh.text.toString()).toBe('fresh new body');
        await a.call('flushStores');
        await until(async () => decodeCheckpoint(await page(pageId)) === 'fresh new body', 5000, 'checkpoint of the new body');
        expect(await journalText(pageId, 1)).not.toMatch(/OLD|typed|LATE/);

        await until(async () => !(await b.call<{ loaded: boolean }>('document', { pageId })).loaded, 10000, 'old document unloaded on B');
        const back = await connect(b, pageId);
        await back.synced();
        await until(() => back.text.toString() === 'fresh new body', 10000, 'B on the new body');
        back.text.insert(0, 'again ');
        await until(() => fresh.text.toString() === 'again fresh new body', 10000, 'new generation relayed');
      }, 60000);

      it('a page closed, replaced, reopened and closed within the relay’s wait is let go; one reopened during its own wait is not', async () => {
        const pageId = await seedPage('body');
        const instancesOnA = () => a.call<Array<{ registered: boolean; destroyed: boolean }>>('documentInstances', { pageId });
        // The count is the replica's: a page of an earlier test may still be on its way out as well.
        const unloadWaiting = async (which: string) => {
          await until(async () => (await a.call<{ connections: number }>('document', { pageId })).connections === 0, 5000, `${which} closed`);
          await until(async () => (await a.call<number>('entered', { point: 'engine.beforeUnloadDocument' })) > 0, 5000, `${which} unload waiting`);
        };
        const first = await connect(a, pageId);
        await first.synced();
        // The first document waits in its unload for as long as the test wants.
        await a.call('fault', { point: 'engine.beforeUnloadDocument', hold: true, reset: true });
        first.destroy();
        await unloadWaiting('first');
        await writeExternally(pageId, 'new body');
        await a.call('invalidate', { pageIds: [pageId], reason: 'page-body-replaced' });
        const second = await connect(a, pageId);
        await second.synced();
        expect(second.text.toString()).toBe('new body');
        second.destroy();
        await until(async () => (await a.call<{ connections: number }>('document', { pageId })).connections === 0, 5000, 'second closed');
        await a.call('fault', { point: 'engine.beforeUnloadDocument', hold: false });
        await until(async () => (await instancesOnA()).every((one) => one.destroyed && !one.registered), 10000, 'both documents gone');
        await until(async () => (await channelsOf(pageId)).length === 0, 5000, 'unsubscribed');

        const third = await connect(a, pageId);
        await third.synced();
        await a.call('fault', { point: 'engine.beforeUnloadDocument', hold: true, reset: true });
        third.destroy();
        await unloadWaiting('third');
        const back = await connect(a, pageId);
        await back.synced();
        await a.call('fault', { point: 'engine.beforeUnloadDocument', hold: false });
        back.text.insert(0, 'still here ');
        await until(async () => (await serverText(a, pageId)) === 'still here new body', 5000, 'the reopened document is in use');
        expect(await a.call('document', { pageId })).toMatchObject({ loaded: true, connections: 1 });
      }, 60000);

      it('several writes in a row leave both replicas relaying the last body only, subscribed to nothing else', async () => {
        const { pageId } = await openOnBoth('body 0');
        for (const n of [1, 2, 3]) {
          await writeExternally(pageId, `body ${n}`);
          await Promise.all([a, b].map((on) => on.call('invalidate', { pageIds: [pageId], reason: 'page-body-replaced' })));
          const reopened = await Promise.all([connect(a, pageId), connect(b, pageId)]);
          await Promise.all(reopened.map((client) => client.synced()));
          // Each leaves an edit whose store is still due when the next write detaches its document.
          reopened.forEach((client, i) => client.text.insert(0, `${i}`));
        }
        for (const on of [a, b]) {
          await until(
            async () =>
              (await on.call<Array<{ registered: boolean; destroyed: boolean }>>('documentInstances', { pageId })).every(
                (one) => one.registered || one.destroyed,
              ),
            10000,
            'older documents destroyed',
          );
        }
        await until(async () => (await channelsOf(pageId)).length === 1, 5000, 'one channel left');
        const [lastA, lastB] = clients.slice(-2);
        lastA.text.insert(0, 'x');
        lastB.text.insert(0, 'y');
        await until(
          () => lastA.text.toString() === lastB.text.toString() && /^[xy01]{4}body 3$/.test(lastA.text.toString()),
          10000,
          'the last generation relays both ways',
        );
        for (const client of clients) client.destroy();
        await until(async () => (await channelsOf(pageId)).length === 0, 10000, 'unsubscribed after the last close');
      }, 60000);
    });

    it('an edit that reached a replica only through Redis is checkpointed by it at the last close, journal or not', async () => {
      const pageId = await seedPage('body');
      const onA = await connect(a, pageId);
      const onB = await connect(b, pageId);
      await Promise.all([onA.synced(), onB.synced()]);
      // A never gets to store it, as if it had been killed.
      await a.call('fault', { point: 'persistence.beginCheckpoint', hold: true, reset: true });
      onA.text.insert(0, 'typed on A ');
      await until(() => onB.text.toString() === 'typed on A body', 10000, 'relayed to B');
      await until(async () => (await rows(pageId)).length === 2, 5000, 'journalled on both');
      onA.destroy();
      await until(async () => (await a.call<number>('entered', { point: 'persistence.beginCheckpoint' })) === 1, 5000, 'A store held');
      // The page stays open on B, where nobody types, for longer than the journal keeps a row.
      await journal().deleteMany({ pageId: new Types.ObjectId(pageId) });
      onB.destroy();
      await until(async () => decodeCheckpoint(await page(pageId)) === 'typed on A body', 5000, 'checkpointed by B');
    });

    it('an edit neither replica could journal is in the checkpoint once everyone closed', async () => {
      const pageId = await seedPage('body');
      const onA = await connect(a, pageId);
      const onB = await connect(b, pageId);
      await Promise.all([onA.synced(), onB.synced()]);
      for (const replica of [a, b]) await replica.call('fault', { point: 'persistence.appendJournal', fail: 1000, reset: true });
      onA.text.insert(0, 'not journalled');
      await until(() => onB.text.toString() === 'not journalledbody', 10000, 'relayed to B');
      for (const replica of [a, b]) {
        await until(async () => (await replica.call<number>('entered', { point: 'persistence.appendJournal' })) === 1, 5000, 'append refused');
      }
      // B has no store due for an edit that came over Redis. A, where it was typed, has one.
      onB.destroy();
      onA.destroy();
      await until(async () => decodeCheckpoint(await page(pageId)) === 'not journalledbody', 10000, 'checkpointed at the last close');
      expect(await rows(pageId)).toHaveLength(0);
      // Both processes still answer.
      await Promise.all([serverText(a, pageId), serverText(b, pageId)]);
    });

    describe('saves from both replicas', () => {
      const bodyOf = async (id: string | undefined) => (await revisions().findOne({ _id: new Types.ObjectId(id) }))?.body as string;
      const openOnBoth = async (body: string, fields: Record<string, unknown> = {}) => {
        const pageId = await seedPage(body, fields);
        const [onA, onB] = await Promise.all([connect(a, pageId), connect(b, pageId)]);
        await Promise.all([onA.synced(), onB.synced()]);
        return { pageId, onA, onB };
      };

      it('each can save after the other, over and over, and every Revision carries what the other one saved', async () => {
        const { pageId, onA, onB } = await openOnBoth('body');
        const steps: Array<[TestClient, RealtimeHarness, string]> = [
          [onA, a, 'A1 '],
          [onB, b, 'B1 '],
          [onA, a, 'A2 '],
          [onB, b, 'B2 '],
        ];
        let expected = 'body';
        for (const [client, on, text] of steps) {
          client.text.insert(0, text);
          expected = text + expected;
          await until(async () => (await serverText(on, pageId)) === expected, 5000, `${text}on the server`);
          const saved = await saveNow(client);
          expect(saved.kind).toBe('crowi:save-ok');
          expect(await bodyOf(saved.revisionId)).toBe(expected);
          expect(String((await page(pageId))?.currentRevision)).toBe(saved.revisionId);
          await until(() => onA.text.toString() === expected && onB.text.toString() === expected, 5000, 'seen by both');
        }
        // A write from outside the editor still stops both.
        await writeExternally(pageId, 'external');
        for (const client of [onA, onB]) expect(await saveNow(client)).toMatchObject({ kind: 'crowi:save-error', code: 'CONFLICT' });
      }, 60000);

      it('two saves at the same moment both succeed, on a draft as well, and the last Revision has both texts', async () => {
        const { pageId, onA, onB } = await openOnBoth('body', { status: 'draft' });
        // Neither has the other's edit when its save begins: both are held before the checkpoint that precedes the pointer.
        for (const on of [a, b]) await on.call('fault', { point: 'persistence.beginSave:after', hold: true, reset: true });
        onA.text.insert(0, 'A ');
        onB.text.insert(4, ' B');
        const from = [onA.stateless.length, onB.stateless.length];
        save(onA);
        save(onB);
        for (const on of [a, b])
          await until(async () => (await on.call<number>('entered', { point: 'persistence.beginSave:after' })) === 1, 5000, 'save begun');
        for (const on of [a, b]) await on.call('fault', { point: 'persistence.beginSave:after', hold: false });
        const results = await Promise.all([saveResult(onA, from[0]), saveResult(onB, from[1])]);
        expect(results.map((result) => result.kind)).toEqual(['crowi:save-ok', 'crowi:save-ok']);
        expect(await bodyOf(String((await page(pageId))?.currentRevision))).toBe('A body B');
        // The one that lost the pointer left nothing in the history: the first Revision and at most one per save.
        expect(await revisions().countDocuments({ page: new Types.ObjectId(pageId) })).toBeLessThanOrEqual(3);
      }, 60000);

      /** A body sent from outside the editor (an AI tool, the CLI) to the process `on`, on top of the current Revision. */
      const writeFrom = async (on: RealtimeHarness, pageId: string, change: (body: string) => string) => {
        const expectedRevisionId = String((await page(pageId))?.currentRevision);
        const body = change(await bodyOf(expectedRevisionId));
        const written = await on.call<{ kind: string; revisionId?: string }>('writeLive', { pageId, userId: user._id.toHexString(), body, expectedRevisionId });
        expect(written.kind).toBe('saved');
        return bodyOf(written.revisionId);
      };

      it('writes from outside and saves from both editors take turns, nothing is lost or doubled, and nobody reloads', async () => {
        const { pageId, onA, onB } = await openOnBoth('one\n\ntwo\n\nthree\n');
        const seenByBoth = (text: string) => until(() => onA.text.toString() === text && onB.text.toString() === text, 10000, JSON.stringify(text));

        // Unsaved typing on B stays, and is in the Revision the write through A makes.
        onB.text.insert(onB.text.length, 'typed on B\n');
        await until(async () => (await serverText(a, pageId)).endsWith('typed on B\n'), 10000, 'relayed to A');
        expect(await writeFrom(a, pageId, (body) => body.replace('one', 'ONE'))).toBe('ONE\n\ntwo\n\nthree\ntyped on B\n');
        await seenByBoth('ONE\n\ntwo\n\nthree\ntyped on B\n');

        const saved = await saveNow(onB);
        expect(saved).toMatchObject({ kind: 'crowi:save-ok' });
        expect(await bodyOf(saved.revisionId)).toBe('ONE\n\ntwo\n\nthree\ntyped on B\n');

        expect(await writeFrom(b, pageId, (body) => body.replace('three', 'THREE'))).toBe('ONE\n\ntwo\n\nTHREE\ntyped on B\n');
        await seenByBoth('ONE\n\ntwo\n\nTHREE\ntyped on B\n');
        expect(await saveNow(onA)).toMatchObject({ kind: 'crowi:save-ok' });

        for (const client of [onA, onB]) {
          expect(client.stateless.some((payload) => payload.includes('crowi:force-reload'))).toBe(false);
          expect(client.closes).toEqual([]);
        }
        for (const client of clients.splice(0)) client.destroy();
        for (const on of [a, b]) await until(async () => !(await on.call<{ loaded: boolean }>('document', { pageId })).loaded, 10000, 'unloaded');
        const back = await connect(a, pageId);
        await back.synced();
        expect(back.text.toString()).toBe('ONE\n\ntwo\n\nTHREE\ntyped on B\n');
      }, 60000);

      it('while Redis is down, a write through one replica keeps what was saved on the other, and both show it once Redis returns', async () => {
        const relay = await startRedisRelay(redisUrl);
        const apart = await spawnRealtimeHarness({ label: 'replica-apart', redisUrl: relay.url, redisMaxRetries: 1, debounce: 600_000, maxDebounce: 600_000 });
        try {
          const pageId = await seedPage('one\n\ntwo\n');
          const [onApart, onB] = await Promise.all([connect(apart, pageId), connect(b, pageId)]);
          await Promise.all([onApart.synced(), onB.synced()]);
          relay.cut();

          onB.text.insert(onB.text.length, 'saved on B\n');
          await until(async () => (await serverText(b, pageId)).endsWith('saved on B\n'), 5000, 'typed on B');
          expect(await saveNow(onB)).toMatchObject({ kind: 'crowi:save-ok' });
          expect(onApart.text.toString()).toBe('one\n\ntwo\n');

          const text = 'ONE\n\ntwo\nsaved on B\n';
          expect(await writeFrom(apart, pageId, (body) => body.replace('one', 'ONE'))).toBe(text);
          await until(() => onApart.text.toString() === text, 5000, 'the editor beside the write sees both');

          relay.restore();
          await until(() => onB.text.toString() === text && onApart.text.toString() === text, 10000, 'converged');
          expect(await saveNow(onB)).toMatchObject({ kind: 'crowi:save-ok' });
          expect(await bodyOf(String((await page(pageId))?.currentRevision))).toBe(text);
        } finally {
          for (const client of clients.splice(0)) client.destroy();
          await apart.stop();
          await relay.close();
        }
      }, 60000);

      it('a page emptied on one replica and saved by someone on the other opens with the saved text’s lineage, unsaved edits included', async () => {
        const pageId = await seedPage('body');
        const onB = await connect(b, pageId);
        await onB.synced();
        const relay = await startRedisRelay(redisUrl);
        const apart = await spawnRealtimeHarness({ label: 'replica-apart', redisUrl: relay.url, redisMaxRetries: 1, debounce: 600_000, maxDebounce: 600_000 });
        try {
          const onA = await connect(apart, pageId);
          await onA.synced();
          relay.cut();
          onB.text.delete(0, 4);
          await until(async () => (await rows(pageId)).length === 1, 5000, 'deletion journalled');
          onA.text.insert(4, ' A');
          await until(async () => (await serverText(apart, pageId)) === 'body A', 5000, 'typed on A');
          const saved = await saveNow(onA);
          expect(saved.kind).toBe('crowi:save-ok');
          expect(await bodyOf(saved.revisionId)).toBe('body A');
          expect(decodeCheckpoint(await page(pageId))).toBe('body A');
          expect(await rows(pageId)).toHaveLength(2);
        } finally {
          for (const client of clients.splice(0)) client.destroy();
          await apart.stop();
          await relay.close();
        }
      }, 60000);
    });

    it('edits made while Redis is down are journalled at once, the process survives, and the replicas converge when Redis returns', async () => {
      const relay = await startRedisRelay(redisUrl);
      const cut = await spawnRealtimeHarness({ label: 'replica-cut', redisUrl: relay.url, redisMaxRetries: 1, debounce: 600_000, maxDebounce: 600_000 });
      try {
        const pageId = await seedPage('body');
        const onCut = await connect(cut, pageId);
        const onB = await connect(b, pageId);
        await Promise.all([onCut.synced(), onB.synced()]);
        onCut.text.insert(0, 'hello');
        await until(() => onB.text.toString() === 'hellobody', 10000, 'relayed to B');
        await until(async () => (await rows(pageId)).length === 2, 5000, 'journalled on both');

        // This is the one test with a third replica: each hears directly from the one a person is connected to.
        const shared = await seedPage('body');
        const readers = await Promise.all([a, b, cut].map((on) => connect(on, shared)));
        await Promise.all(readers.map((client) => client.synced()));
        readers[0].provider.setAwarenessField('name', 'A');
        readers[2].provider.setAwarenessField('name', 'C');
        for (const client of readers) await until(() => people(client).join() === 'A,C', 5000, 'seen on all three');
        readers[0].destroy();
        for (const client of readers.slice(1)) await until(() => people(client).join() === 'C', 3000, 'gone from the other two');

        const savedPage = await seedPage('body');
        const [saverB, saverCut] = await Promise.all([connect(b, savedPage), connect(cut, savedPage)]);
        await Promise.all([saverB.synced(), saverCut.synced()]);

        relay.cut();
        onCut.text.insert(5, ' offline');
        await until(async () => (await rows(pageId)).length === 3, 5000, 'journalled without Redis');
        // Another page opens as well: its body does not come from Redis.
        const latePage = await seedPage('late');
        const late = await connect(cut, latePage);
        await until(() => late.text.toString() === 'late', 5000, 'opened without Redis');
        late.text.insert(4, ' edit');
        // Every command queued on either client has been given up at least once by now.
        await until(() => relay.refused() >= 8, 10000, 'retries exhausted');
        expect(await serverText(cut, pageId)).toBe('hello offlinebody');
        onB.text.insert(0, 'B ');
        await until(async () => (await serverText(b, pageId)) === 'B hellobody', 5000, 'edit on B');

        // Saves keep each other's text although the replicas cannot hear each other: it comes from the stored checkpoint,
        // and reaches the saver's own document, so that the save after this one has it too.
        let text = 'body';
        for (const [client, on, typed] of [
          [saverB, b, 'B1 '],
          [saverCut, cut, 'C1 '],
          [saverB, b, 'B2 '],
          [saverCut, cut, 'C2 '],
          [saverCut, cut, 'C3 '],
        ] as Array<[TestClient, RealtimeHarness, string]>) {
          client.text.insert(client.text.length, typed);
          await until(async () => (await serverText(on, savedPage))?.endsWith(typed) === true, 5000, 'typed');
          const saved = await saveNow(client);
          expect(saved.kind).toBe('crowi:save-ok');
          const body = (await revisions().findOne({ _id: new Types.ObjectId(saved.revisionId) }))?.body as string;
          // Two edits at the same spot may land in either order; nothing may be missing or doubled.
          const parts = (value: string) => value.replace('body', '').trim().split(' ').filter(Boolean).sort();
          expect(parts(body)).toEqual([...parts(text), typed.trim()].sort());
          text = body;
          await until(() => client.text.toString() === body, 5000, 'the saver sees what it saved');
        }

        // Nobody types again: what was lost in the outage has to be exchanged by the reconnect itself.
        relay.restore();
        await until(() => onB.text.toString() === 'B hello offlinebody' && onCut.text.toString() === 'B hello offlinebody', 10000, 'converged');
        const lateOnB = await connect(b, latePage);
        await until(() => lateOnB.text.toString() === 'late edit', 10000, 'the page opened in the outage is relayed');
      } finally {
        for (const client of clients.splice(0)) client.destroy();
        await cut.stop();
        await relay.close();
      }
    }, 60000);
  });
});
