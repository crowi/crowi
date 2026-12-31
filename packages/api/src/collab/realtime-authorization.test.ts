import { Types } from 'mongoose';
import { collectionOf, makeUser, newId } from 'src/test/authorization-fixtures';
import { openClient, openSocket, type RealtimeHarness, spawnRealtimeHarness, type TestClient, until } from 'src/test/realtime-harness-client';
import { crowi } from 'src/test/setup';

/**
 * D-2 with a real Hocuspocus engine (`realtime-test-harness.ts`): connection identity, the editor slot, the last
 * definite decision under uncertain answers, the real WebSocket close on a definite loss, sustained co-editing under
 * re-checks, and the rename notification. Every client is a real `HocuspocusProvider` over a real socket.
 */

const pages = () => collectionOf('pages');
const revisions = () => collectionOf('revisions');
const journal = () => collectionOf('pageyjsupdates');

describe('realtime authorization with a real engine (D-2)', () => {
  let harness: RealtimeHarness;
  let user: { _id: Types.ObjectId };
  const clients: TestClient[] = [];

  const seedPage = async (body = 'seed', fields: Record<string, unknown> = {}) => {
    const pageId = newId();
    const revisionId = newId();
    const path = `/realtime-authz/${pageId.toHexString()}`;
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

  const connect = async (pageId: string, options: { readonly?: boolean; userId?: string; socket?: ReturnType<typeof openSocket> } = {}) => {
    const token = await harness.call<string>('mint', { pageId, userId: options.userId ?? user._id.toHexString(), readonly: options.readonly ?? false });
    const client = openClient(harness.port, pageId, token, { socket: options.socket });
    clients.push(client);
    return client;
  };

  // A re-check whose probe misses the 300 ms deadline keeps the previous decision, and the harness runs no periodic
  // re-check, so on a loaded test machine a single re-check can leave a loss unapplied forever. Production re-checks
  // every 15 s; re-checking stands in for that, but only after a re-check that ran past the deadline: a re-check that
  // answered in time must have applied its decision, so a missing close then still fails the test.
  const recheckUntil = async (target: unknown, done: () => boolean, label: string, timeoutMs = 10000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const started = Date.now();
      await harness.call('recheck', { target });
      const missedDeadline = Date.now() - started >= 300;
      const settle = Date.now() + 500;
      for (;;) {
        if (done()) return;
        if (Date.now() >= settle) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      if (!missedDeadline || Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    }
  };

  const serverText = async (pageId: string) => (await harness.call<{ text: string | null }>('document', { pageId })).text;
  type DocumentInstance = { registered: boolean; connections: number; unloadsSettled: number; destroyed: boolean; text: string };
  const instances = (pageId: string) => harness.call<DocumentInstance[]>('documentInstances', { pageId });

  beforeAll(async () => {
    user = await makeUser(crowi);
    harness = await spawnRealtimeHarness({ label: 'authz', deadlineMs: 300 });
  }, 90000);

  afterAll(async () => {
    await harness?.stop();
  }, 30000);

  afterEach(async () => {
    for (const client of clients.splice(0)) client.destroy();
    await harness.call('decide', { clear: true });
    await harness.call('decide', { clear: true, userId: user._id.toHexString() });
    for (const point of [
      'authorization.probe',
      'authorization.readCollabAdmissionFacts',
      'persistence.readPage',
      'persistence.pruneJournal',
      'cap.tryAcquire',
      'engine.afterLoadDocument',
      'engine.beforeUnloadDocument',
      'engine.invalidateDrain',
    ]) {
      await harness.call('fault', { point, hold: false, fail: 0, delayMs: 0, reset: true });
    }
    await harness.call('setCapFull', { full: false });
  });

  describe('D-2: 実Hocuspocusのpre-connected初期queue、tokenSync spread、同actor/page別session、multiplex', () => {
    it('admits edits a client sent before its authentication finished (the initial queue) and keeps the connection', async () => {
      const pageId = await seedPage('');
      await harness.call('fault', { point: 'authorization.probe', delayMs: 200 });
      const client = await connect(pageId);
      client.text.insert(0, 'typed before auth');
      await client.synced();
      await until(async () => (await serverText(pageId)) === 'typed before auth', 10000, 'initial queue applied');
      expect(client.closes).toEqual([]);
      expect(client.scopes).toEqual(['read-write']);
    });

    it('keeps accepting edits after a token sync copied the context', async () => {
      const pageId = await seedPage('');
      const client = await connect(pageId);
      await client.synced();
      client.text.insert(0, 'a');
      await until(async () => (await serverText(pageId)) === 'a', 10000, 'first edit');
      await client.provider.sendToken();
      await new Promise((resolve) => setTimeout(resolve, 100));
      client.text.insert(1, 'b');
      await until(async () => (await serverText(pageId)) === 'ab', 10000, 'edit after token sync');
      expect(client.closes).toEqual([]);
    });

    it('two sessions of one actor on one Page are distinct connections with distinct editor slots', async () => {
      const pageId = await seedPage('');
      const before = (await harness.call<Array<{ method: string; slot: string }>>('capCalls')).length;
      const a = await connect(pageId);
      const b = await connect(pageId);
      await Promise.all([a.synced(), b.synced()]);
      const acquired = (await harness.call<Array<{ method: string; slot: string }>>('capCalls')).slice(before).filter((call) => call.method === 'tryAcquire');
      expect(new Set(acquired.map((call) => call.slot)).size).toBe(2);
      a.text.insert(0, 'x');
      await until(() => b.text.toString() === 'x', 10000, 'relay between sessions');
    });

    it('a loss on one multiplexed session closes the shared socket for every session on it', async () => {
      const lost = await seedPage('');
      const other = await seedPage('');
      const socket = openSocket(harness.port);
      const a = await connect(lost, { socket });
      const b = await connect(other, { socket });
      await Promise.all([a.synced(), b.synced()]);
      await harness.call('decide', { userId: user._id.toHexString(), read: 'deny-forbidden', edit: 'deny-forbidden' });
      await recheckUntil({ pageId: lost }, () => a.closes.length > 0, 'shared socket closed');
      expect(a.closes).toContain(4403);
      expect(b.closes).toContain(4403);
      socket.destroy();
    });
  });

  describe('D-2: load/afterLoad Redis失敗、reused doc、早期close、acquire中close、double dispose、cap release-once', () => {
    const slots = async () => harness.call<Array<{ method: string; pageId: string; slot: string }>>('capCalls');
    const balance = (calls: Array<{ method: string; slot: string }>) => {
      const counts = new Map<string, number>();
      for (const call of calls) counts.set(call.slot, (counts.get(call.slot) ?? 0) + (call.method === 'tryAcquire' ? 1 : -1));
      return [...counts.values()];
    };

    it('a load that fails (onLoadDocument, afterLoadDocument) releases the slot once and never opens the document', async () => {
      for (const point of ['persistence.readPage', 'engine.afterLoadDocument']) {
        const pageId = await seedPage('');
        const before = (await slots()).length;
        await harness.call('fault', { point, fail: 1 });
        const client = await connect(pageId);
        await until(() => client.denied.length > 0 || client.closes.length > 0, 10000, `${point} refusal`);
        await until(async () => balance((await slots()).slice(before)).every((n) => n === 0), 5000, 'slot released');
        const calls = (await slots()).slice(before);
        expect({ point, releases: calls.filter((call) => call.method === 'release').length }).toEqual({ point, releases: 1 });
      }
    });

    it('a reused live document still re-authenticates every connection', async () => {
      const pageId = await seedPage('');
      const first = await connect(pageId);
      await first.synced();
      const before = await harness.call<number>('probeCalls');
      const second = await connect(pageId);
      await second.synced();
      expect(await harness.call<number>('probeCalls')).toBeGreaterThan(before);
      await harness.call('decide', { userId: user._id.toHexString(), denied: true });
      const refused = await connect(pageId);
      await until(() => refused.denied.length > 0, 10000, 'refused on a live document');
    });

    it('a socket that closes during authentication, or while the slot acquire is in flight, leaves no slot behind', async () => {
      const pageId = await seedPage('');
      const calls = async () => (await slots()).filter((call) => call.pageId === pageId);
      // The server learns of a close from its own socket event, which a busy machine delays.
      const serverSawClose = () => until(async () => (await harness.call<number>('openTransports')) === 0, 5000, 'server saw the close');
      await harness.call('fault', { point: 'authorization.probe', hold: true });
      const early = await connect(pageId);
      await until(async () => (await harness.call<number>('entered', { point: 'authorization.probe' })) > 0, 5000, 'probe entered');
      early.destroy();
      await serverSawClose();
      await harness.call('fault', { point: 'authorization.probe', hold: false });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await calls()).toEqual([]);

      await harness.call('fault', { point: 'cap.tryAcquire', hold: true, reset: true });
      const acquiring = await connect(pageId);
      await until(async () => (await harness.call<number>('entered', { point: 'cap.tryAcquire' })) > 0, 5000, 'acquire entered');
      acquiring.destroy();
      await serverSawClose();
      await harness.call('fault', { point: 'cap.tryAcquire', hold: false });
      await until(async () => (await calls()).some((call) => call.method === 'release'), 5000, 'late acquire released');
      expect(balance(await calls())).toEqual([0]);
    });

    it('a socket that closes while its document loads gives its slot back without waiting for the load', async () => {
      const pageId = await seedPage('');
      const methods = async () => (await slots()).filter((call) => call.pageId === pageId).map((call) => call.method);
      await harness.call('fault', { point: 'persistence.readPage', hold: true, reset: true });
      const client = await connect(pageId);
      await until(async () => (await harness.call<number>('entered', { point: 'persistence.readPage' })) > 0, 5000, 'load entered');
      expect(await methods()).toEqual(['tryAcquire']);
      client.destroy();
      await until(async () => (await methods()).length === 2, 5000, 'slot given back during the load');
      await harness.call('fault', { point: 'persistence.readPage', hold: false });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await methods()).toEqual(['tryAcquire', 'release']);
    });

    it('a server close followed by the peer close releases the slot exactly once', async () => {
      const pageId = await seedPage('');
      const before = (await slots()).length;
      const client = await connect(pageId);
      await client.synced();
      await harness.call('decide', { userId: user._id.toHexString(), read: 'deny-forbidden', edit: 'deny-forbidden' });
      await recheckUntil({ pageId }, () => client.closes.length > 0, 'closed');
      await new Promise((resolve) => setTimeout(resolve, 200));
      const calls = (await slots()).slice(before);
      expect(calls.filter((call) => call.method === 'release')).toHaveLength(1);
    });
  });

  describe('D-2: checking→allow、failed→allow、marker pending→allow/deny中の連続Yjs時計と最終全文', () => {
    it('keeps every keystroke while re-checks are slow, failing or pending, and closes only on the definite loss', async () => {
      const pageId = await seedPage('');
      const client = await connect(pageId);
      await client.synced();
      let typed = '';
      const type = async (n: number) => {
        for (let i = 0; i < n; i++) {
          const ch = String.fromCharCode(97 + (typed.length % 26));
          client.text.insert(client.text.length, ch);
          typed += ch;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      };
      // checking → allow: a slow probe.
      await harness.call('fault', { point: 'authorization.probe', delayMs: 150 });
      const slow = harness.call('recheck', { target: { pageId } });
      await type(20);
      await slow;
      // failed → allow: a probe that throws, then one that answers.
      await harness.call('fault', { point: 'authorization.probe', delayMs: 0, fail: 1 });
      await harness.call('recheck', { target: { pageId } });
      await type(20);
      // a deadline miss is failed too.
      await harness.call('fault', { point: 'authorization.probe', delayMs: 600 });
      await harness.call('recheck', { target: { pageId } });
      await type(20);
      await harness.call('fault', { point: 'authorization.probe', delayMs: 0 });
      // pending (a transition holds the Page) → allow.
      await harness.call('decide', { userId: user._id.toHexString(), read: 'pending', edit: 'pending' });
      await harness.call('recheck', { target: { pageId } });
      await type(20);
      await harness.call('decide', { clear: true, userId: user._id.toHexString() });
      await harness.call('recheck', { target: { pageId } });
      await type(20);
      await until(async () => (await serverText(pageId)) === typed, 10000, 'every keystroke applied');
      expect(client.closes).toEqual([]);
      // pending → deny closes.
      await harness.call('decide', { userId: user._id.toHexString(), read: 'deny-hidden', edit: 'deny-hidden' });
      await recheckUntil({ pageId }, () => client.closes.length > 0, 'closed on the loss');
      expect(client.closes).toEqual([4403]);
      // Everything admitted before the loss was kept: a fresh session loads it back.
      await harness.call('decide', { clear: true, userId: user._id.toHexString() });
      const reader = await connect(pageId, { readonly: true });
      await reader.synced();
      await until(() => reader.text.toString() === typed, 10000, 'reloaded text');
    });
  });

  describe('D-2: EDIT→READとREAD喪失、socket close event/code、queued frame停止、readonly再認証', () => {
    it('an editable connection that loses edit is closed; a readonly re-authentication follows the new decision', async () => {
      const pageId = await seedPage('');
      const client = await connect(pageId);
      await client.synced();
      await harness.call('decide', { userId: user._id.toHexString(), read: 'allow', edit: 'deny-forbidden' });
      await recheckUntil({ userId: user._id.toHexString() }, () => client.closes.length > 0, 'edit loss closed');
      expect(client.closes).toEqual([4403]);
      // Frames the client keeps sending after the close are never applied.
      client.text.insert(0, 'after close');
      await new Promise((resolve) => setTimeout(resolve, 200));

      const readonly = await connect(pageId, { readonly: true });
      await readonly.synced();
      expect(readonly.scopes).toEqual(['readonly']);
      expect(readonly.text.toString()).not.toContain('after close');
      // An editable token is refused while edit is denied: it is never downgraded silently.
      const editable = await connect(pageId);
      await until(() => editable.denied.length > 0, 10000, 'editable refused');
    });

    it('a read loss closes a readonly connection as well; a readonly connection survives an edit loss', async () => {
      const pageId = await seedPage('');
      const viewer = await connect(pageId, { readonly: true });
      await viewer.synced();
      await harness.call('decide', { userId: user._id.toHexString(), read: 'allow', edit: 'deny-forbidden' });
      await harness.call('recheck', { target: { pageId } });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(viewer.closes).toEqual([]);
      await harness.call('decide', { userId: user._id.toHexString(), read: 'deny-forbidden', edit: 'deny-forbidden' });
      await recheckUntil({ pageId }, () => viewer.closes.length > 0, 'read loss closed');
      expect(viewer.closes).toEqual([4403]);
    });

    it('a read loss whose first re-check fails still closes on the next re-check', async () => {
      const pageId = await seedPage('');
      const viewer = await connect(pageId, { readonly: true });
      await viewer.synced();
      await harness.call('decide', { userId: user._id.toHexString(), read: 'deny-forbidden', edit: 'deny-forbidden' });
      await harness.call('fault', { point: 'authorization.probe', fail: 1, reset: true });
      await harness.call('recheck', { target: { pageId } });
      expect(await harness.call('entered', { point: 'authorization.probe' })).toBeGreaterThan(0);
      await new Promise((resolve) => setTimeout(resolve, 200));
      // The failed re-check keeps the last definite decision: the connection stays open.
      expect(viewer.closes).toEqual([]);
      await recheckUntil({ pageId }, () => viewer.closes.length > 0, 'read loss closed');
      expect(viewer.closes).toEqual([4403]);
    });
  });

  describe('D-2/3: 4 editors各10 update/s+2 awareness/sを30秒、probe50ms、tick/failed復帰、全client/server本文一致・余計なcloseゼロ', () => {
    it('four editors typing with awareness for 30 seconds through slow and failing re-checks converge with no extra close', async () => {
      const pageId = await seedPage('');
      const editors = await Promise.all([0, 1, 2, 3].map(() => connect(pageId)));
      await Promise.all(editors.map((editor) => editor.synced()));
      await harness.call('fault', { point: 'authorization.probe', delayMs: 50 });
      const started = Date.now();
      let failures = 0;
      const ticker = setInterval(() => {
        failures += 1;
        void harness
          .call('fault', { point: 'authorization.probe', fail: failures % 3 === 0 ? 1 : 0, delayMs: 50 })
          .then(() => harness.call('recheck', { target: 'all' }));
      }, 1000);
      const typers = editors.map(async (editor, index) => {
        let n = 0;
        while (Date.now() - started < 30_000) {
          editor.text.insert(editor.text.length, String(index));
          n += 1;
          if (n % 5 === 0) editor.provider.awareness?.setLocalStateField('cursor', n);
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      });
      await Promise.all(typers);
      clearInterval(ticker);
      await harness.call('fault', { point: 'authorization.probe', fail: 0, delayMs: 0 });
      await until(
        async () => {
          const server = await serverText(pageId);
          return editors.every((editor) => editor.text.toString() === server);
        },
        20000,
        'all four converged',
      );
      const server = (await serverText(pageId)) ?? '';
      expect(server.length).toBeGreaterThan(4 * 200);
      for (const index of [0, 1, 2, 3]) expect(server.split(String(index)).length - 1).toBeGreaterThan(200);
      for (const editor of editors) expect(editor.closes).toEqual([]);
    }, 90000);
  });

  describe('D-2/4/8: Mongo fixtureのrenamePageCommandと実engine、editor B+viewer C+idle D、通知→旧doc detach、grace後の新tokenで編集再開。通知を欠落させたケースはpendingを含むepoch差をtickで検出し全旧socketが4409で閉じる', () => {
    it('the rename notification drains the old document; after the grace a fresh token edits the new epoch', async () => {
      const pageId = await seedPage('body');
      const editor = await connect(pageId);
      const viewer = await connect(pageId, { readonly: true });
      const idle = await connect(pageId);
      await Promise.all([editor.synced(), viewer.synced(), idle.synced()]);
      // The command runs in this process; its live-document notification reaches the engine.
      const Page = crowi.model('Page');
      const previous = crowi.collabAttachment;
      crowi.collabAttachment = {
        invalidatePages: (pageIds: string[], reason: string) => harness.call('invalidate', { pageIds, reason }) as Promise<void>,
        recheckConnections: async () => undefined,
        shutdown: async () => undefined,
      } as never;
      try {
        const { renamePageCommand } = await import('src/service/page-history/commands/rename');
        const page = await Page.findById(pageId);
        const outcome = await renamePageCommand(crowi, {
          page,
          fromPath: page.path,
          toPath: `${page.path}-renamed`,
          fromStatus: page.status ?? null,
          fromStatusPresent: page.status != null,
          operationId: `rt-rename-${pageId}`,
          actor: user._id,
          user,
          source: 'web',
          createRedirectPage: false,
        });
        expect(outcome.status).toBe('committed');
      } finally {
        crowi.collabAttachment = previous;
      }
      // Every live session — the editor, the viewer and the idle one — is told, and the old document is detached.
      await until(() => [editor, viewer, idle].every((client) => client.stateless.some((payload) => payload.includes('page-renamed'))), 10000, 'force-reload');
      // The registry no longer names the old document, so ask the instance itself: its connections are closed and its
      // unload has finished before a fresh session joins.
      await until(
        async () => {
          const [old] = await instances(pageId);
          return old.connections === 0 && old.unloadsSettled > 0 && old.destroyed;
        },
        10000,
        'old document drained',
      );
      // An edit on the old document after the rename is never admitted: its epoch is not the Page's any more.
      editor.text.insert(0, 'stale ');
      const fresh = await connect(pageId);
      await fresh.synced();
      // Keep the journal row visible: the debounced checkpoint prunes what it folded.
      await harness.call('fault', { point: 'persistence.pruneJournal', hold: true, reset: true });
      fresh.text.insert(0, 'after rename ');
      await until(async () => (await serverText(pageId))?.startsWith('after rename ') === true, 10000, 'edit on the new epoch');
      expect(await serverText(pageId)).not.toContain('stale');
      await until(
        async () => (await journal().countDocuments({ pageId: new Types.ObjectId(pageId), collabLifecycleVersion: 1 })) > 0,
        10000,
        'new-epoch journal',
      );
    });

    it('the drain of the old document never unloads the document that replaced it under the same name', async () => {
      const pageId = await seedPage('body');
      const old = await connect(pageId);
      await old.synced();
      await harness.call('fault', { point: 'engine.invalidateDrain', hold: true });
      await harness.call('invalidate', { pageIds: [pageId], reason: 'page-renamed' });
      const fresh = await connect(pageId);
      await fresh.synced();
      expect((await instances(pageId)).map(({ registered }) => registered)).toEqual([false, true]);
      // The held drain now closes the old document's connection, and its unload runs while the new one is registered.
      await harness.call('fault', { point: 'engine.invalidateDrain', hold: false });
      await until(
        async () => {
          const [drained] = await instances(pageId);
          return drained.connections === 0 && drained.unloadsSettled > 0;
        },
        10000,
        'old document drained and unloaded',
      );
      const [drained, replacement] = await instances(pageId);
      expect(drained).toMatchObject({ registered: false, destroyed: true });
      expect(replacement).toMatchObject({ registered: true, connections: 1, destroyed: false });
      fresh.text.insert(0, 'after drain ');
      await until(async () => (await serverText(pageId))?.startsWith('after drain ') === true, 10000, 'edit on the new document');
    });

    it('an unload already past its registry check when the page is invalidated leaves the new document registered', async () => {
      const pageId = await seedPage('body');
      const old = await connect(pageId);
      await old.synced();
      // The last client leaves; the unload stops inside its hooks while the old document is still registered.
      await harness.call('fault', { point: 'engine.beforeUnloadDocument', hold: true, reset: true });
      old.destroy();
      await until(async () => (await harness.call<number>('entered', { point: 'engine.beforeUnloadDocument' })) > 0, 10000, 'unload in its hooks');
      await harness.call('invalidate', { pageIds: [pageId], reason: 'page-renamed' });
      const fresh = await connect(pageId);
      await fresh.synced();
      expect((await instances(pageId)).map(({ registered }) => registered)).toEqual([false, true]);
      await harness.call('fault', { point: 'engine.beforeUnloadDocument', hold: false });
      await until(async () => (await instances(pageId))[0].unloadsSettled > 0, 10000, 'old unload settled');
      const [drained, replacement] = await instances(pageId);
      expect(drained).toMatchObject({ registered: false, destroyed: true });
      expect(replacement).toMatchObject({ registered: true, connections: 1, destroyed: false });
      fresh.text.insert(0, 'after unload ');
      await until(async () => (await serverText(pageId))?.startsWith('after unload ') === true, 10000, 'edit on the new document');
    });

    it('without the notification, the epoch re-check closes every old connection — pending included — with 4409', async () => {
      const pageId = await seedPage('body');
      const editor = await connect(pageId);
      const viewer = await connect(pageId, { readonly: true });
      const idle = await connect(pageId);
      await Promise.all([editor.synced(), viewer.synced(), idle.synced()]);
      // A rename landed in another process and its notification was lost.
      await pages().updateOne({ _id: new Types.ObjectId(pageId) }, { $inc: { collabLifecycleVersion: 1 }, $set: { path: `/realtime-authz/moved-${pageId}` } });
      await harness.call('decide', { userId: user._id.toHexString(), read: 'pending', edit: 'pending' });
      await recheckUntil('all', () => [editor, viewer, idle].every((client) => client.closes.length > 0), 'epoch closes');
      for (const client of [editor, viewer, idle]) expect(client.closes).toEqual([4409]);
    });
  });
});
