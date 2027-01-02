import { Readable } from 'node:stream';
import type { SearchDriver } from '@crowi/plugin-api';
import { Types } from 'mongoose';
import { readEveryoneRole } from 'src/models/role';
import type { PlannedPageCreation } from 'src/service/import/page-publication';
import { binding, hexOf } from 'src/test/authorization-fixtures';
import * as cutover from 'src/test/cutover-fixtures';
import { withSearchDriver } from 'src/test/feed-services';
import type { TestImportRun } from 'src/test/import-fixtures';
import { nthWrite, oid, type PageCreationActors, pageCreationWorld, raw, registerPageCreationHooks } from 'src/test/import-page-helpers';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import request from 'supertest';

/**
 * AC-21 to AC-24: at every point of an imported Page's creation, the real routes give its title, body and files to
 * nobody; from the publication on, only to the planned readers. Creator and administrator get nothing extra.
 */

const PAGE_PATH = '/import/zanzibarpath';
const BODY = 'zanzibarbody confidential';
const FILE_NAME = 'zanzibarfile.txt';
const FILE_BYTES = 'zanzibarbytes';
const SECRETS = ['zanzibarpath', 'zanzibarbody', 'zanzibarfile', 'zanzibarbytes'];

type Who = 'reader' | 'creator' | 'outsider' | 'admin' | 'noneUser' | 'suspended' | 'anonymous';
const DENIED: Who[] = ['creator', 'outsider', 'admin', 'noneUser', 'suspended', 'anonymous'];
const STATES = ['R-1', 'R-2', 'R-3', 'R-4', 'R-5', 'R-6', 'R-7', 'R-8'] as const;
const PUBLISHED = new Set(['R-6', 'R-7', 'R-8']);

describe('imported page publication: what each account can read and change', () => {
  const actors = {} as PageCreationActors;
  const world = pageCreationWorld(actors);
  const { plan, stopBefore } = world;
  registerPageCreationHooks(actors);

  const tokens = {} as Record<Exclude<Who, 'anonymous'>, string>;
  const ids = {} as Record<Exclude<Who, 'anonymous'>, Types.ObjectId>;
  let attachmentId: Types.ObjectId;

  beforeAll(async () => {
    const User = crowi.model('User');
    for (const who of ['reader', 'creator', 'outsider', 'admin', 'noneUser', 'suspended'] as const) {
      const made = await createTestUser({ name: `Imported ${who}`, username: `ipp-${who}`, email: `ipp-${who}@example.com`, admin: who === 'admin' });
      tokens[who] = made.accessToken;
      ids[who] = made.user._id as Types.ObjectId;
    }
    await User.updateOne({ _id: ids.suspended }, { $set: { status: User.STATUS_SUSPENDED } });
  });

  beforeEach(() => {
    actors.creator = { _id: ids.creator };
    actors.reader = { _id: ids.reader };
    actors.author = { _id: ids.outsider };
  });

  const headers = (who: Who) => (who === 'anonymous' ? {} : authHeaders(tokens[who]));
  const get = (who: Who, url: string) => request(app).get(url).set(headers(who));

  /** Plan the Page under `reader` manage with `noneUser` explicitly without access, and place its file beforehand. */
  async function arrange() {
    const planned = await plan({
      path: PAGE_PATH,
      body: BODY,
      own: [binding('user', ids.reader, 'manage'), binding('user', ids.noneUser, 'none')],
    });
    planned.run.futureActive.push(hexOf(ids.suspended));
    attachmentId = new Types.ObjectId();
    const filePath = `attachment/${planned.step.page.pageId}/${attachmentId.toHexString()}.txt`;
    const driver = crowi.getPlugins().active.storage;
    if (!driver) throw new Error('storage driver missing');
    await driver.put(filePath, Readable.from([Buffer.from(FILE_BYTES)]), { contentType: 'text/plain' });
    await raw('attachments').deleteMany({});
    await raw('attachments').insertOne({
      _id: attachmentId,
      page: oid(planned.step.page.pageId),
      creator: ids.reader,
      filePath,
      fileName: FILE_NAME,
      originalName: FILE_NAME,
      fileFormat: 'text/plain',
      fileSize: FILE_BYTES.length,
      createdAt: new Date('2019-03-05T06:07:08.009Z'),
    });
    return planned;
  }

  /** Stop the run at the state, or complete it. */
  async function reach(state: (typeof STATES)[number], run: TestImportRun, step: PlannedPageCreation) {
    const stops = {
      'R-2': nthWrite('pages'),
      'R-3': nthWrite('authorizationoperations'),
      'R-4': nthWrite('pageaccessgrants'),
      'R-5': nthWrite('pages', 2),
      'R-6': nthWrite('revisions', 2),
      'R-7': nthWrite('authorizationauditevents'),
    };
    if (state === 'R-1') return;
    if (state === 'R-8') {
      expect((await run.execute(step)).kind).toBe('applied');
      return;
    }
    await stopBefore(run, step, stops[state]);
  }

  /** A search backend that still names the Page, with the same time as its row, so hydration is what decides. */
  async function searchDriver(step: PlannedPageCreation): Promise<Partial<SearchDriver>> {
    const row = await raw('pages').findOne({ _id: oid(step.page.pageId) });
    const updatedAt = ((row?.updatedAt as Date | undefined) ?? new Date(step.seed.createdAt)).toISOString();
    return {
      supportsAuthorizationFilter: true,
      capabilities: async () => ({ timeSort: true }),
      query: async () => ({ total: 1, hits: [{ id: step.page.pageId, updatedAt }] }),
    } as Partial<SearchDriver>;
  }

  const definition = { schemaVersion: 1, match: [{ field: 'text', query: 'zanzibarbody' }], sort: { by: 'updatedAt', dir: 'desc' } };

  /** Every read surface of one account, as one list of named responses. */
  async function read(who: Who, step: PlannedPageCreation) {
    const { pageId } = step.page;
    const revisionId = step.seed.revisionId;
    const driver = await searchDriver(step);
    return cutover.withCutoverSnapshot(crowi, { mode: 'model' }, async () =>
      withSearchDriver(driver, async () => {
        const feed =
          who === 'anonymous'
            ? null
            : await request(app)
                .post('/api/feeds')
                .set(headers(who))
                .send({ name: `z-${who}-${Date.now()}`, definition });
        const feedId = feed?.body?._id ?? feed?.body?.id ?? feed?.body?.feed?.id;
        const responses = {
          byId: await get(who, `/api/pages?page_id=${pageId}`),
          byPath: await get(who, `/api/pages?path=${encodeURIComponent(step.page.path)}`),
          list: await get(who, '/api/pages/list?path=%2Fimport%2F'),
          search: await get(who, '/api/search?q=zanzibarbody'),
          preview: await request(app).post('/api/feeds/preview').set(headers(who)).send({ definition }),
          items: await get(who, `/api/feeds/${feedId ?? new Types.ObjectId()}/items`),
          revisions: await get(who, `/api/pages/${pageId}/revisions`),
          revision: await get(who, `/api/pages/revisions/${revisionId}`),
          history: await get(who, `/api/pages/${pageId}/history`),
          attachments: await get(who, `/api/pages/${pageId}/attachments`),
          attachmentMeta: await get(who, `/api/attachments/${attachmentId.toHexString()}/meta`),
          stream: await get(who, `/api/attachments/${attachmentId.toHexString()}`),
          original: await get(who, `/api/attachments/${attachmentId.toHexString()}/original`),
          download: await get(who, `/api/attachments/${attachmentId.toHexString()}/download`),
        };
        return responses;
      }),
    );
  }

  const textOf = (res: request.Response): string => `${res.text ?? ''}${Buffer.isBuffer(res.body) ? res.body.toString() : JSON.stringify(res.body ?? {})}`;
  const leaks = (responses: Awaited<ReturnType<typeof read>>) =>
    Object.entries(responses).flatMap(([name, res]) => {
      const text = textOf(res);
      return SECRETS.filter((secret) => text.includes(secret)).map((secret) => `${name}:${secret}`);
    });

  it.each(STATES)('gives nothing to anybody unplanned, and to the planned reader only after the publication (%s)', async (state) => {
    const { run, step } = await arrange();
    await reach(state, run, step);

    for (const who of DENIED) expect([state, who, leaks(await read(who, step))]).toEqual([state, who, []]);

    const planned = await read('reader', step);
    if (!PUBLISHED.has(state)) {
      expect([state, leaks(planned)]).toEqual([state, []]);
      return;
    }
    // The file, the page and its version are there for the planned reader once the publication landed.
    expect([planned.byId.status, textOf(planned.byId).includes('zanzibarbody')]).toEqual([200, true]);
    expect([planned.byPath.status, planned.stream.status, textOf(planned.stream).includes(FILE_BYTES)]).toEqual([200, 200, true]);
    expect(textOf(planned.list)).toContain('zanzibarpath');
    expect(textOf(planned.attachments)).toContain('zanzibarfile');
    expect(planned.download.status).toBe(200);
    if (state === 'R-8') {
      expect(textOf(planned.revisions)).toContain(step.seed.revisionId);
      expect(textOf(planned.revision)).toContain('zanzibarbody');
      expect(textOf(planned.search)).toContain('zanzibarpath');
      expect(textOf(planned.preview)).toContain('zanzibarpath');
      expect(textOf(planned.items)).toContain('zanzibarpath');
    }
  });

  it.each(['R-3', 'R-4', 'R-5'] as const)('lets nobody change, publish or cancel the unpublished Page, from any screen (%s)', async (state) => {
    const { run, step } = await arrange();
    await reach(state, run, step);
    const { pageId } = step.page;
    const revision_id = step.seed.revisionId;
    const snapshot = async () => [await raw('pages').find({}).toArray(), await raw('revisions').find({}).toArray(), await raw('comments').countDocuments({})];
    const before = await snapshot();

    await cutover.withCutoverSnapshot(crowi, { mode: 'model' }, async () => {
      for (const who of ['creator', 'reader', 'outsider', 'admin'] as const) {
        const send = (method: 'put' | 'post' | 'delete', url: string, body?: object) => request(app)[method](url).set(headers(who)).send(body);
        const attempts = [
          await send('put', '/api/pages', { page_id: pageId, revision_id, body: 'overwritten' }),
          await send('delete', '/api/pages', { page_id: pageId, revision_id }),
          await send('post', '/api/pages/like', { page_id: pageId }),
          await send('put', '/api/pages/grant', { page_id: pageId, grant: 4 }),
          await send('post', '/api/comments', { page_id: pageId, revision_id, comment: 'hello' }),
          await send('post', `/api/pages/${pageId}/creation/resume`),
          await send('delete', `/api/pages/${pageId}/creation`),
          await send('post', `/api/admin/access/creations/${pageId}/resume`),
          await send('delete', `/api/admin/access/creations/${pageId}`),
          await send('post', '/api/admin/access/recovery/sweep', {}),
        ];
        for (const res of attempts.slice(0, -1)) expect([who, res.status >= 400 || res.body?.ok === false, res.req.path]).toEqual([who, true, res.req.path]);
      }
      const recovery = await get('admin', '/api/admin/access/recovery');
      expect(recovery.status).toBe(200);
      for (const secret of SECRETS) expect(recovery.text).not.toContain(secret);
    });
    expect(await snapshot()).toEqual(before);
    expect((await raw('pages').findOne({ _id: oid(pageId) }))?.creationReceipt.state).toBe('prepared');
  });

  it('judges an inherited exact binding of a suspended person as the level they have once active again', async () => {
    const User = crowi.model('User');
    const returning = await createTestUser({ name: 'Returning', username: 'ipp-returning', email: 'ipp-returning@example.com' });
    const everyone = (await readEveryoneRole(crowi))!;
    const run = (
      await plan({
        path: '/import/held',
        own: [binding('role', everyone._id, 'read'), binding('user', returning.user._id, 'none'), binding('user', ids.reader, 'manage')],
      })
    ).run;
    expect((await run.run(run.plan[0] as PlannedPageCreation)).kind).toBe('applied');
    await User.updateOne({ _id: returning.user._id }, { $set: { status: User.STATUS_SUSPENDED } });
    const child = await run.page({ path: '/import/held/child', creatorId: ids.creator });
    run.futureActive.push(hexOf(returning.user._id as Types.ObjectId));

    run.overrides.set(hexOf(returning.user._id as Types.ObjectId), { userId: hexOf(returning.user._id as Types.ObjectId), expectedLevel: 'read' });
    await expect(run.execute(child)).resolves.toMatchObject({ kind: 'conflict', code: 'page-access-mismatch' });
    run.overrides.delete(hexOf(returning.user._id as Types.ObjectId));
    await raw('authorizationoperations').updateMany({ state: 'pending' }, { $set: { 'lease.until': new Date(0) } });
    expect((await run.execute(child)).kind).toBe('applied');

    const readChild = () =>
      cutover.withCutoverSnapshot(crowi, { mode: 'model' }, async () =>
        request(app).get('/api/pages').query({ page_id: child.page.pageId }).set(authHeaders(returning.accessToken)),
      );
    expect((await readChild()).status).toBeGreaterThanOrEqual(400);
    await User.updateOne({ _id: returning.user._id }, { $set: { status: User.STATUS_ACTIVE } });
    const active = await readChild();
    expect([active.status, textOf(active).includes('imported secret')]).toEqual([403, false]);
    await User.updateOne({ _id: returning.user._id }, { $set: { status: User.STATUS_DELETED } });
  });
});
