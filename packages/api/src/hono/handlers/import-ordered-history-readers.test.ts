import type { SearchDriver } from '@crowi/plugin-api';
import { Types } from 'mongoose';
import { readEveryoneRole } from 'src/models/role';
import type { PlannedRevisionAppend } from 'src/service/import/ordered-history';
import type { PlannedPageCreation } from 'src/service/import/page-publication';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { binding, collectionOf, hexOf, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { asModelAuthority, withSearchDriver } from 'src/test/feed-services';
import { EXECUTION_AT, TestImportRun } from 'src/test/import-fixtures';
import { interceptWrites, oid, raw } from 'src/test/import-page-helpers';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import request from 'supertest';

/** What the ordinary readers show of an imported Page while its later versions are appended, and after. */

type Account = Awaited<ReturnType<typeof createTestUser>>;

describe('imported ordered history readers', () => {
  const accounts = {} as Record<'author' | 'creator' | 'reader' | 'second' | 'denied' | 'ancestor' | 'suspended', Account>;
  const tokens = {} as Record<'reader' | 'denied' | 'ancestor', string>;
  let everyoneId: Types.ObjectId;

  const issueToken = async (account: Account): Promise<string> => {
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const { token, tokenHash } = PersonalAccessToken.generateToken();
    await PersonalAccessToken.create({ tokenHash, userId: account.user._id, name: `import-readers-${tokenHash.slice(0, 12)}`, scopes: ['pages:read'] });
    return token;
  };

  beforeAll(async () => {
    for (const name of ['author', 'creator', 'reader', 'second', 'denied', 'ancestor', 'suspended'] as const) {
      accounts[name] = await createTestUser({ name: `Readers ${name}`, username: `imr-${name}`, email: `imr-${name}@example.com` });
    }
    await crowi.model('User').updateOne({ _id: accounts.suspended.user._id }, { $set: { status: crowi.model('User').STATUS_SUSPENDED } });
    for (const name of ['reader', 'denied', 'ancestor'] as const) tokens[name] = await issueToken(accounts[name]);
    everyoneId = (await readEveryoneRole(crowi))!._id;
  });

  afterEach(async () => {
    setRequestAuthorityForTests(crowi, null);
    await raw('revisions').deleteMany({});
    await raw('pages').deleteMany({});
    await collectionOf('authorizationoperations').deleteMany({});
    await collectionOf('authorizationauditevents').deleteMany({});
    await resetNonRootPolicies();
  });

  async function planned(
    path: string,
    own: ReturnType<typeof binding>[],
    appends: { createdAt?: string; dateKnown?: boolean }[],
    seedBody = 'seed-walrus-body',
  ) {
    const run = new TestImportRun(crowi);
    const { user } = accounts.author;
    const author = (await crowi.model('User').findById(user._id))!;
    await run.run(
      run.mapPerson({
        userId: hexOf(user._id),
        username: author.username,
        name: author.name,
        email: author.email,
        status: author.status as number,
        admin: false,
      }),
    );
    const page = await run.page({ path, creatorId: accounts.creator.user._id, authorId: user._id, own, body: seedBody });
    expect((await run.run(page)).kind).toBe('applied');
    const steps = appends.map((options, index) => run.revision(page, { ...options, body: `append-${index}-walrus-body` }));
    return { run, page, steps };
  }

  /** Carry the append on by `writes` of its six writes, then stop before the next one. */
  async function advance(run: TestImportRun, step: PlannedRevisionAppend, writes: number) {
    const stopped = interceptWrites({ at: writes + 1, when: 'before' });
    await run.execute(step).finally(stopped.restore);
  }

  const get = (url: string, account?: Account) => {
    const req = request(app).get(url);
    return account ? req.set(authHeaders(account.accessToken)) : req;
  };
  const callMcp = async (token: string, name: string, args: Record<string, unknown>) => {
    const res = await request(app)
      .post('/api/mcp')
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', `Bearer ${token}`)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    const sse = String(res.headers['content-type']).includes('text/event-stream');
    const rpc = sse ? JSON.parse((res.text.split('\n').find((line) => line.startsWith('data:')) as string).slice('data:'.length)) : res.body;
    return JSON.stringify(rpc);
  };
  /** A search engine that answers this Page whoever asks: the API has to decide what the caller may see. */
  const searching = (page: PlannedPageCreation): Partial<SearchDriver> => ({
    supportsAuthorizationFilter: true,
    capabilities: async () => ({ timeSort: true }),
    query: async () => ({ total: 1, hits: [{ id: page.page.pageId, path: page.page.path, updatedAt: EXECUTION_AT }] }),
  });

  /** Every read surface's answer about this Page, as one text per surface. */
  async function surfaces(page: PlannedPageCreation, revisionIds: string[], account: Account | undefined, token: string | undefined) {
    const { pageId, path } = page.page;
    const definition = { schemaVersion: 1, match: [{ field: 'path', op: 'exact', values: [path] }], sort: { by: 'updatedAt', dir: 'desc' } };
    const answers: [string, number, string][] = [];
    const add = async (name: string, pending: request.Test) => {
      const res = await pending;
      answers.push([name, res.status, res.text]);
    };
    await withSearchDriver(searching(page), async () => {
      await add('page', get(`/api/pages?page_id=${pageId}`, account));
      await add('list', get(`/api/pages/list?path=${encodeURIComponent(`${path.slice(0, path.lastIndexOf('/'))}/`)}`, account));
      for (const id of revisionIds) await add(`detail:${id}`, get(`/api/pages/revisions/${id}`, account));
      await add('batch', get(`/api/pages/revisions?ids=${revisionIds.join(',')}`, account));
      await add('versions', get(`/api/pages/${pageId}/revisions`, account));
      await add('history', get(`/api/pages/${pageId}/history`, account));
      await add('changes', get(`/api/pages/${pageId}/changes?base_revision_id=${revisionIds[0]}`, account));
      await add('attachments', get(`/api/pages/${pageId}/attachments`, account));
      const preview = request(app).post('/api/feeds/preview');
      await add('feed-preview', (account ? preview.set(authHeaders(account.accessToken)) : preview).send({ definition }));
      if (account && account !== accounts.suspended) {
        const feed = await request(app).post('/api/feeds').set(authHeaders(account.accessToken)).send({ name: 'imported', definition });
        await add('feed-items', get(`/api/feeds/${feed.body.feed.id}/items`, account));
      }
      if (token) {
        for (const id of revisionIds) answers.push([`mcp-revision:${id}`, 200, await callMcp(token, 'crowi_get_revision', { id })]);
        answers.push(['mcp-search', 200, await callMcp(token, 'crowi_search_pages', { q: 'walrus' })]);
      }
    });
    return answers;
  }

  it('shows nothing of a staged version, and the current one at every later stop (R-2 to R-7)', async () => {
    await asModelAuthority(async () => {
      const { run, page, steps } = await planned('/imr-private/page', [binding('user', accounts.reader.user._id, 'manage')], [{}, {}]);
      const [first, second] = steps;
      expect((await run.run(first)).kind).toBe('applied');
      const ids = [page.seed.revisionId, first.revision.revisionId, second.revision.revisionId];

      // R-n stands after n - 1 writes.
      for (const nth of [2, 3, 4, 5, 6, 7]) {
        if (nth < 7) await advance(run, second, 1);
        else expect((await run.run(second)).kind).toBe('applied');
        const staged = nth === 2;
        const current = staged ? 'append-0-walrus-body' : 'append-1-walrus-body';
        const answers = await surfaces(page, ids, accounts.reader, tokens.reader);
        const shown = answers.find(([name]) => name === 'page')!;
        expect([nth, shown[1]]).toEqual([nth, 200]);
        // While the pointer's version is still staged (R-3) its readers see it as the current one.
        expect(JSON.parse(shown[2]).page.revision.body).toBe(current);
        // Every surface does answer a reader: the refusals below are about who asks, not a surface that shows nothing.
        const text = (name: string) => answers.find(([answered]) => answered === name)![2];
        expect(text(`mcp-revision:${page.seed.revisionId}`)).toContain('seed-walrus-body');
        for (const name of ['mcp-search', 'feed-preview', 'feed-items']) expect([nth, name, text(name).includes(page.page.path)]).toEqual([nth, name, true]);
        if (staged) {
          // A direct id does not reach a version that is only staged.
          for (const [name, status, text] of answers) expect([name, status, text.includes('append-1-walrus-body')]).toEqual([name, status, false]);
          expect(answers.find(([name]) => name === `detail:${second.revision.revisionId}`)![1]).toBe(404);
        }
      }
    });
  });

  it('refuses every surface to whoever the final policy leaves out, at every stop', async () => {
    await asModelAuthority(async () => {
      const exact = await planned(
        '/imr-deny/page',
        [binding('user', accounts.reader.user._id, 'manage'), binding('user', accounts.denied.user._id, 'none'), binding('role', everyoneId, 'read')],
        [{}],
      );
      // The ancestor's own text is its readers', so it carries none of the markers looked for below.
      const root = await planned(
        '/imr-ancestor',
        [binding('user', accounts.reader.user._id, 'manage'), binding('user', accounts.ancestor.user._id, 'read')],
        [],
        'ancestor portal',
      );
      const nested = await planned('/imr-ancestor/page', [binding('user', accounts.reader.user._id, 'manage')], [{}]);
      expect(root.page.page.path).toBe('/imr-ancestor');
      const targets = [
        {
          ...exact,
          readers: [
            [accounts.denied, tokens.denied],
            [accounts.suspended, undefined],
            [undefined, undefined],
          ] as const,
        },
        {
          ...nested,
          readers: [
            [accounts.ancestor, tokens.ancestor],
            [accounts.suspended, undefined],
            [undefined, undefined],
          ] as const,
        },
      ];
      for (const { run, page, steps, readers } of targets) {
        const [step] = steps;
        const ids = [page.seed.revisionId, step.revision.revisionId];
        // R-n stands after n - 1 writes.
        for (const nth of [2, 3, 4, 5, 6, 7]) {
          if (nth < 7) await advance(run, step, 1);
          else expect((await run.run(step)).kind).toBe('applied');
          for (const [account, token] of readers) {
            for (const [name, status, text] of await surfaces(page, ids, account, token)) {
              const leaked = ['walrus-body', 'seed-walrus'].filter((word) => text.includes(word));
              expect([nth, account?.user.username, name, status, leaked]).toEqual([nth, account?.user.username, name, status, []]);
              if (name === 'page') expect([401, 403, 404]).toContain(status);
            }
          }
        }
      }
    });
  });

  it('returns the planned bodies, ids, authors and dates in history order, and lists carry no body (AC-11)', async () => {
    await asModelAuthority(async () => {
      const { run, page, steps } = await planned(
        '/imr-values/page',
        [binding('user', accounts.reader.user._id, 'manage')],
        [{ createdAt: '2001-02-03T04:05:06.007Z', dateKnown: false }, { createdAt: '2000-01-01T00:00:00.000Z' }],
      );
      for (const step of steps) expect((await run.run(step)).kind).toBe('applied');
      const planOf = [page.seed, ...steps.map((step) => step.revision)];
      const ids = planOf.map((revision) => revision.revisionId);
      const newestFirst = [...ids].reverse();
      const bodies = ['seed-walrus-body', 'append-0-walrus-body', 'append-1-walrus-body'];
      const authorId = hexOf(accounts.author.user._id);

      const current = await get(`/api/pages?page_id=${page.page.pageId}`, accounts.reader);
      expect(current.body.page.revision).toMatchObject({ _id: ids[2], body: bodies[2], createdAt: planOf[2].createdAt });
      expect(current.body.page.lastUpdateUser._id).toBe(authorId);

      for (const [index, revision] of planOf.entries()) {
        const detail = await get(`/api/pages/revisions/${revision.revisionId}`, accounts.reader);
        expect(detail.status).toBe(200);
        const body = detail.body.revision;
        expect([body.body, body.createdAt, body.dateKnown ?? true, body.author._id]).toEqual([bodies[index], revision.createdAt, revision.dateKnown, authorId]);
      }

      const batch = await get(`/api/pages/revisions?ids=${ids.join(',')}`, accounts.reader);
      expect(batch.body.revisions.map((entry: { _id: string }) => entry._id)).toEqual(newestFirst);
      expect(batch.body.revisions.map((entry: { body: string }) => entry.body)).toEqual([...bodies].reverse());

      const versions = await get(`/api/pages/${page.page.pageId}/revisions`, accounts.reader);
      expect(versions.body.revisions.map((entry: { _id: string }) => entry._id)).toEqual(newestFirst);
      expect(versions.body.revisions.map((entry: { createdAt: string }) => entry.createdAt)).toEqual([...planOf].reverse().map((entry) => entry.createdAt));
      expect(versions.body.revisions.map((entry: { dateKnown?: boolean }) => entry.dateKnown ?? true)).toEqual([true, false, true]);
      expect(versions.text).not.toContain('walrus-body');

      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const history = await get(`/api/pages/${page.page.pageId}/history?limit=1${cursor ? `&cursor=${cursor}` : ''}`, accounts.reader);
        expect(history.status).toBe(200);
        expect(history.text).not.toContain('walrus-body');
        seen.push(...history.body.entries.map((entry: { revisionId: string }) => entry.revisionId));
        cursor = history.body.nextCursor ?? undefined;
      } while (cursor);
      expect(seen).toEqual(newestFirst);
    });
  });

  it('takes the next number on an ordinary edit after a version dated at the execution time (AC-12)', async () => {
    await asModelAuthority(async () => {
      const { run, page, steps } = await planned(
        '/imr-edit/page',
        [binding('user', accounts.reader.user._id, 'manage'), binding('user', accounts.second.user._id, 'read')],
        [{ createdAt: EXECUTION_AT }],
      );
      expect((await run.run(steps[0])).kind).toBe('applied');
      await crowi.drainSideEffects();
      expect(await crowi.model('Notification').countDocuments({})).toBe(0);

      const res = await request(app)
        .put('/api/pages')
        .set(authHeaders(accounts.reader.accessToken))
        .send({ page_id: page.page.pageId, body: `edited @${accounts.second.user.username}` });
      expect(res.status).toBe(200);
      await crowi.drainSideEffects();

      const edited = res.body.page.revision._id as string;
      const stored = await raw('pages').findOne({ _id: oid(page.page.pageId) });
      expect(String(stored!.revision)).toBe(edited);
      expect(stored!.historySequence).toBe(3);
      expect(await crowi.model('Notification').countDocuments({ user: accounts.second.user._id })).toBe(1);
      const versions = await get(`/api/pages/${page.page.pageId}/revisions`, accounts.reader);
      expect(versions.body.revisions.map((entry: { _id: string }) => entry._id)).toEqual([edited, steps[0].revision.revisionId, page.seed.revisionId]);
      const changes = await get(`/api/pages/${page.page.pageId}/changes?base_revision_id=${steps[0].revision.revisionId}`, accounts.reader);
      expect(changes.status).toBe(200);
      expect(changes.text).toContain('append-0-walrus-body');
    });
  });
});
