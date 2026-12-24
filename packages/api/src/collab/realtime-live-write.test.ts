import { Types } from 'mongoose';
import { collectionOf, makeUser, newId } from 'src/test/authorization-fixtures';
import { openClient, type RealtimeHarness, spawnRealtimeHarness, type TestClient, until } from 'src/test/realtime-harness-client';
import { crowi } from 'src/test/setup';

/**
 * A write from outside the editor into a document a real `HocuspocusProvider` client is typing in
 * (`realtime-test-harness.ts` runs the engine).
 */

const SEED = 'alpha\n\nbeta\n\ngamma\n';

const revisions = () => collectionOf('revisions');

describe('a live write with a real engine', () => {
  let harness: RealtimeHarness;
  let user: { _id: Types.ObjectId };
  let writer: { _id: Types.ObjectId };
  const clients: TestClient[] = [];

  /** A page with one editor on it who has typed after `beta` and not saved. */
  const seedEditedPage = async () => {
    const pageId = newId();
    const revisionId = newId();
    const path = `/realtime-live-write/${pageId.toHexString()}`;
    await revisions().insertOne({ _id: revisionId, page: pageId, path, body: SEED, format: 'markdown', author: user._id, createdAt: new Date() });
    await collectionOf('pages').insertOne({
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
    });
    const hex = pageId.toHexString();
    const token = await harness.call<string>('mint', { pageId: hex, userId: user._id.toHexString(), readonly: false });
    const client = openClient(harness.port, hex, token);
    clients.push(client);
    await client.synced();
    client.text.insert(client.text.toString().indexOf('beta') + 'beta'.length, ' typed');
    await until(async () => (await serverText(hex))?.includes('beta typed') ?? false, 10000, 'typing applied');
    return { pageId: hex, revisionId: revisionId.toHexString(), client };
  };

  const serverText = async (pageId: string) => (await harness.call<{ text: string | null }>('document', { pageId })).text;
  const revisionCount = (pageId: string) => revisions().countDocuments({ page: new Types.ObjectId(pageId) });
  const writeLive = (pageId: string, body: string, expectedRevisionId: string) =>
    harness.call<{ kind: string; revisionId: string }>('writeLive', { pageId, userId: writer._id.toHexString(), body, expectedRevisionId, editVia: 'pat' });

  beforeAll(async () => {
    user = await makeUser(crowi);
    writer = await makeUser(crowi);
    harness = await spawnRealtimeHarness({ label: 'live-write' });
  }, 90000);

  afterAll(async () => {
    await harness?.stop();
  }, 30000);

  afterEach(() => {
    for (const client of clients.splice(0)) client.destroy();
  });

  it('merges into the document without reloading the editor, and the next human save builds on it', async () => {
    const { pageId, revisionId, client } = await seedEditedPage();

    const result = await writeLive(pageId, SEED.replace('gamma', 'GAMMA'), revisionId);

    expect(result.kind).toBe('saved');
    const merged = 'alpha\n\nbeta typed\n\nGAMMA\n';
    await until(() => client.text.toString() === merged, 10000, 'change delivered');
    expect(await revisions().findOne({ _id: new Types.ObjectId(result.revisionId) })).toMatchObject({ body: merged, editVia: 'pat' });
    expect(await revisionCount(pageId)).toBe(2);

    client.provider.sendStateless(JSON.stringify({ kind: 'crowi:save' }));
    await until(() => client.stateless.some((payload) => payload.includes('crowi:save-ok')), 10000, 'human save');
    const saved = client.stateless.find((payload) => payload.includes('crowi:save-ok')) as string;
    const next = await revisions().findOne({ _id: new Types.ObjectId((JSON.parse(saved) as { revisionId: string }).revisionId) });
    expect(String(next?.parentRevisionId)).toBe(result.revisionId);
    expect(client.stateless.some((payload) => payload.includes('crowi:force-reload'))).toBe(false);
    expect(client.closes).toEqual([]);
  });

  it('leaves the document, the connection and the history alone when the change overlaps the typing', async () => {
    const { pageId, revisionId, client } = await seedEditedPage();

    const result = await writeLive(pageId, SEED.replace('beta', 'BETA'), revisionId);

    expect(result.kind).toBe('conflict');
    expect(await serverText(pageId)).toBe('alpha\n\nbeta typed\n\ngamma\n');
    expect(client.text.toString()).toBe('alpha\n\nbeta typed\n\ngamma\n');
    expect(await revisionCount(pageId)).toBe(1);
    expect(client.stateless.some((payload) => payload.includes('crowi:force-reload'))).toBe(false);
    expect(client.closes).toEqual([]);
  });

  it("keeps the editor's input through a second write that continues from what the writer sent", async () => {
    const { pageId, revisionId, client } = await seedEditedPage();
    const sent = SEED.replace('gamma', 'GAMMA');
    const first = await writeLive(pageId, sent, revisionId);

    const second = await writeLive(pageId, sent.replace('alpha', 'ALPHA'), first.revisionId);

    expect(second.kind).toBe('saved');
    await until(() => client.text.toString() === 'ALPHA\n\nbeta typed\n\nGAMMA\n', 10000, 'both changes delivered');
    expect(client.closes).toEqual([]);
  });

  describe('notices to the editor', () => {
    const actorFor = (who: { _id: Types.ObjectId }) => ({
      user: { id: who._id.toHexString(), username: 'someone', name: 'Someone', image: null },
      toolName: 'Claude Code',
      via: 'pat',
    });
    const notices = (client: TestClient, kind: string) => client.stateless.filter((payload) => (JSON.parse(payload) as { kind: string }).kind === kind);
    const connect = async (pageId: string, who: { _id: Types.ObjectId }, readonly = false) => {
      const token = await harness.call<string>('mint', { pageId, userId: who._id.toHexString(), readonly });
      const client = openClient(harness.port, pageId, token);
      clients.push(client);
      await client.synced();
      return client;
    };

    it('a write reaches the editor and a read-only connection once; no change and a refused overlap reach nobody', async () => {
      const { pageId, client } = await seedEditedPage();
      const viewer = await connect(pageId, user, true);
      const send = (body: string) =>
        harness.call<{ kind: string }>('writeLive', {
          pageId,
          userId: writer._id.toHexString(),
          body,
          expectedRevisionId: null,
          editVia: 'pat',
          actor: actorFor(writer),
        });

      expect((await send(SEED.replace('beta', 'BETA'))).kind).toBe('conflict');
      expect((await send('alpha\n\nbeta typed\n\ngamma\n')).kind).toBe('saved');
      expect((await send('alpha\n\nbeta typed\n\nGAMMA\n')).kind).toBe('saved');
      await until(() => notices(viewer, 'crowi:live-edit').length > 0 && notices(client, 'crowi:live-edit').length > 0, 10000, 'notices delivered');

      for (const connection of [client, viewer]) {
        const [notice, ...rest] = notices(connection, 'crowi:live-edit');
        expect(rest).toEqual([]);
        expect(JSON.parse(notice)).toMatchObject({ actor: actorFor(writer), total: 1 });
        expect(notice).not.toContain('GAMMA');
      }
    });

    it("a read reaches only the reader's own connections", async () => {
      const { pageId, client: readersEditor } = await seedEditedPage();
      const othersEditor = await connect(pageId, writer);

      await harness.call('notifyLiveRead', { pageId, actor: actorFor(user) });
      await harness.call('notifyLiveRead', { pageId, actor: actorFor(writer) });
      // Each connection hears its own user's read; one sent to the wrong user would have arrived first.
      await until(() => notices(othersEditor, 'crowi:live-read').length > 0 && notices(readersEditor, 'crowi:live-read').length > 0, 10000, 'reads delivered');

      expect(notices(readersEditor, 'crowi:live-read').map((payload) => JSON.parse(payload).actor.user.id)).toEqual([user._id.toHexString()]);
      expect(notices(othersEditor, 'crowi:live-read').map((payload) => JSON.parse(payload).actor.user.id)).toEqual([writer._id.toHexString()]);
    });
  });
});
