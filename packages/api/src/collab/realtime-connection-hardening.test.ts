import { Types } from 'mongoose';
import { collectionOf, makeUser, newId } from 'src/test/authorization-fixtures';
import { openClient, type RealtimeHarness, sendRawFrame, spawnRealtimeHarness, type TestClient, until } from 'src/test/realtime-harness-client';
import { crowi } from 'src/test/setup';

/**
 * What a collab connection may push to the others, who lands in a Revision's contributors, and what closes a
 * connection whose credential was revoked — against a real engine (`realtime-test-harness.ts`).
 */

const pages = () => collectionOf('pages');
const revisions = () => collectionOf('revisions');

const BROADCAST_STATELESS = 6;

describe('realtime connection hardening with a real engine', () => {
  let harness: RealtimeHarness;
  let owner: { _id: Types.ObjectId };
  const clients: TestClient[] = [];

  const seedPage = async (body = 'seed') => {
    const pageId = newId();
    const revisionId = newId();
    const path = `/realtime-hardening/${pageId.toHexString()}`;
    await revisions().insertOne({ _id: revisionId, page: pageId, path, body, format: 'markdown', author: owner._id, createdAt: new Date() });
    await pages().insertOne({
      _id: pageId,
      path,
      status: 'published',
      grant: 1,
      creator: owner._id,
      grantedUsers: [],
      redirectTo: null,
      revision: revisionId,
      currentRevision: revisionId,
      collabLifecycleVersion: 0,
      contentType: 'markdown',
    });
    return pageId.toHexString();
  };

  const connect = async (pageId: string, options: { readonly?: boolean; userId?: string; cred?: unknown } = {}) => {
    const token = await harness.call<string>('mint', {
      pageId,
      userId: options.userId ?? owner._id.toHexString(),
      readonly: options.readonly ?? false,
      cred: options.cred,
    });
    const client = openClient(harness.port, pageId, token);
    clients.push(client);
    return client;
  };

  const serverText = async (pageId: string) => (await harness.call<{ text: string | null }>('document', { pageId })).text;

  /**
   * Send a save and wait for its reply. The server handles one connection's frames in order, so the reply also shows
   * that everything this client sent before it was handled, and that nothing relayed to it earlier is still in flight.
   */
  const save = async (client: TestClient) => {
    const replies = () => client.stateless.filter((payload) => payload.includes('crowi:save-'));
    const before = replies().length;
    client.provider.sendStateless(JSON.stringify({ kind: 'crowi:save' }));
    await until(() => replies().length > before, 10000, 'save reply');
    return JSON.parse(replies()[before]) as { kind: string; revisionId?: string; code?: string };
  };

  const issuePat = async (userId: Types.ObjectId, scopes: string[] = ['pages:write']) => {
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const { tokenHash } = PersonalAccessToken.generateToken();
    const row = await PersonalAccessToken.create({ tokenHash, userId, name: 'realtime-hardening', scopes });
    return { row, cred: { kind: 'pat', tokenId: row._id.toString() } };
  };

  const recheck = (pageId: string) => harness.call('recheck', { target: { pageId } });

  const stateOf = (viewer: TestClient, target: TestClient) => viewer.provider.awareness?.getStates().get(target.doc.clientID);

  beforeAll(async () => {
    owner = await makeUser(crowi);
    harness = await spawnRealtimeHarness({ label: 'hardening', deadlineMs: 300 });
  }, 90000);

  afterAll(async () => {
    await harness?.stop();
  }, 30000);

  afterEach(async () => {
    for (const client of clients.splice(0)) client.destroy();
    for (const point of ['authorization.probe', 'authorization.checkCredential']) {
      await harness.call('fault', { point, hold: false, fail: 0, delayMs: 0, reset: true });
    }
  });

  it('a client broadcast frame reaches no other connection and closes the sender', async () => {
    const pageId = await seedPage();
    const editor = await connect(pageId);
    const viewer = await connect(pageId, { readonly: true });
    await Promise.all([editor.synced(), viewer.synced()]);

    sendRawFrame(viewer, pageId, BROADCAST_STATELESS, JSON.stringify({ kind: 'crowi:force-reload', reason: 'external-edit' }));
    await until(() => editor.stateless.length > 0 || viewer.closes.length > 0, 10000, 'broadcast relayed or refused');
    await save(editor);

    expect(editor.stateless.filter((payload) => payload.includes('crowi:force-reload'))).toEqual([]);
    await until(() => viewer.closes.length > 0, 10000, 'sender closed');
    expect(viewer.closes).toEqual([4403]);
  });

  it('awareness from a readonly connection is dropped without closing it', async () => {
    const pageId = await seedPage();
    const other = await makeUser(crowi);
    const editor = await connect(pageId);
    const viewer = await connect(pageId, { readonly: true });
    await Promise.all([editor.synced(), viewer.synced()]);

    viewer.provider.awareness?.setLocalStateField('user', { id: other._id.toHexString(), color: 'red;position:fixed' });
    expect(await save(viewer)).toMatchObject({ kind: 'crowi:save-error', code: 'READONLY' });
    await save(editor);
    expect(stateOf(editor, viewer)).toBeUndefined();

    editor.provider.awareness?.setLocalStateField('user', { id: owner._id.toHexString() });
    await until(() => stateOf(viewer, editor)?.user !== undefined, 10000, 'editor state reaches the viewer');
    expect(viewer.closes).toEqual([]);
  });

  it('a lone readonly connection keeps receiving from the server', async () => {
    const pageId = await seedPage();
    const viewer = await connect(pageId, { readonly: true });
    await viewer.synced();
    await save(viewer);

    // The provider drops a socket it hears nothing on, and a viewer's own awareness renewals are all that is sent here.
    let received = 0;
    viewer.socket.on('message', () => received++);
    viewer.provider.awareness?.setLocalStateField('user', { id: owner._id.toHexString() });
    await until(() => received > 0, 5000, 'a frame answering the viewer awareness');
    expect(viewer.closes).toEqual([]);
  });

  it('contributors are the users whose edits were accepted', async () => {
    const pageId = await seedPage('');
    const [idle, viewer, typist, third] = await Promise.all([0, 1, 2, 3].map(() => makeUser(crowi)));
    const saver = await connect(pageId);
    const idleEditor = await connect(pageId, { userId: idle._id.toHexString() });
    const readonly = await connect(pageId, { userId: viewer._id.toHexString(), readonly: true });
    const editing = await connect(pageId, { userId: typist._id.toHexString() });
    await Promise.all([saver, idleEditor, readonly, editing].map((client) => client.synced()));

    const claimed = { id: third._id.toHexString() };
    idleEditor.provider.awareness?.setLocalStateField('user', claimed);
    readonly.provider.awareness?.setLocalStateField('user', claimed);
    await until(() => stateOf(saver, idleEditor)?.user !== undefined, 10000, 'idle editor state');
    await save(readonly);
    editing.text.insert(0, 'typed by an editor');
    await until(async () => (await serverText(pageId)) === 'typed by an editor', 10000, 'edit applied');

    const reply = await save(saver);
    expect(reply.kind).toBe('crowi:save-ok');
    const revision = await revisions().findOne({ _id: new Types.ObjectId(reply.revisionId) });
    expect((revision?.contributors ?? []).map(String)).toEqual([typist._id.toHexString()]);
  });

  it('a revoked personal access token closes its collab connection', async () => {
    const pageId = await seedPage();
    const { row, cred } = await issuePat(owner._id);
    const client = await connect(pageId, { cred });
    await client.synced();
    await recheck(pageId);
    expect(client.closes).toEqual([]);

    await row.updateOne({ revokedAt: new Date() });
    await recheck(pageId);
    await until(() => client.closes.length > 0, 5000, 'revoked token closed');
    expect(client.closes).toEqual([4401]);
  });

  it('a moved session generation closes the connection', async () => {
    const pageId = await seedPage();
    const user = await makeUser(crowi);
    const client = await connect(pageId, { userId: user._id.toHexString() });
    await client.synced();

    await crowi.model('User').updateOne({ _id: user._id }, { $set: { authVersion: 1 } });
    await recheck(pageId);
    await until(() => client.closes.length > 0, 5000, 'stale session closed');
    expect(client.closes).toEqual([4401]);

    // A token already minted for the old generation opens nothing.
    const stale = await connect(pageId, { userId: user._id.toHexString(), cred: { kind: 'web', authVersion: 0 } });
    await until(() => stale.denied.length > 0, 5000, 'stale token refused');
  });

  it('an unreadable credential keeps the connection', async () => {
    const pageId = await seedPage('');
    const { row, cred } = await issuePat(owner._id);
    const client = await connect(pageId, { cred });
    await client.synced();
    await row.updateOne({ revokedAt: new Date() });

    await harness.call('fault', { point: 'authorization.checkCredential', fail: 1 });
    await recheck(pageId);
    client.text.insert(0, 'still editing');
    await until(async () => (await serverText(pageId)) === 'still editing', 10000, 'edit applied');
    expect(client.closes).toEqual([]);

    // A slow answer past the deadline is unknown too.
    await harness.call('fault', { point: 'authorization.checkCredential', delayMs: 600 });
    await recheck(pageId);
    expect(client.closes).toEqual([]);
  });

  it('a revoked credential closes even when the probe fails; a token sync of another credential closes with 4401', async () => {
    const pageId = await seedPage();
    const { row, cred } = await issuePat(owner._id);
    const revoked = await connect(pageId, { cred });
    await revoked.synced();
    await row.updateOne({ revokedAt: new Date() });
    await harness.call('fault', { point: 'authorization.probe', fail: 1 });
    await recheck(pageId);
    await until(() => revoked.closes.length > 0, 5000, 'closed despite the failed probe');
    expect(revoked.closes).toEqual([4401]);

    const late = await issuePat(owner._id);
    const slow = await connect(pageId, { cred: late.cred });
    await slow.synced();
    await late.row.updateOne({ revokedAt: new Date() });
    await harness.call('fault', { point: 'authorization.probe', delayMs: 600 });
    await recheck(pageId);
    await until(() => slow.closes.length > 0, 5000, 'closed despite the probe deadline');
    expect(slow.closes).toEqual([4401]);
    await harness.call('fault', { point: 'authorization.probe', delayMs: 0 });

    const session = await connect(pageId);
    await session.synced();
    const other = await issuePat(owner._id);
    session.provider.configuration.token = await harness.call<string>('mint', { pageId, userId: owner._id.toHexString(), cred: other.cred });
    await session.provider.sendToken();
    await until(() => session.closes.length > 0, 5000, 'token sync of another credential closed');
    expect(session.closes).toEqual([4401]);
  });
});
