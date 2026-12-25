import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import * as searchWork from 'src/service/page-search-work';
import { captureWarnings } from 'src/test/capture-warnings';
import { createJwtUtil } from 'src/util/jwt';
import { app, crowi } from 'src/test/setup';
import { authHeaders, bearerAuthHeaders, createPageViaApi, createTestUser, idempotentAuthHeaders } from 'src/test/test-helpers';
import request from 'supertest';
import PageEvent from './page';

const page = { _id: new Types.ObjectId(), path: '/secret-title', revision: { _id: new Types.ObjectId(), body: 'body' } };
const user = { _id: new Types.ObjectId() };

/** Emits a save whose every side effect is `work`, waits for all of them, and returns what was logged. */
async function saveWith(work: () => Promise<unknown>, sync: () => Promise<unknown>, saved: unknown = page) {
  const warnings = captureWarnings();
  jest.spyOn(searchWork, 'requestPageSearchSync').mockImplementation(sync as never);
  const running: Promise<unknown>[] = [];
  const crowi = {
    model: () => ({ createBySavedPage: work, createByPageUpdate: work, findByUserIdAndTargetId: work, create: work, writeState: work }),
    isMongoConnected: () => true,
    getSearcher: () => ({}),
    trackSideEffect: (effect: Promise<unknown>) => running.push(effect),
  };
  new PageEvent(crowi as unknown as Crowi).onUpdate(saved, user, 0, true);
  await Promise.all(running);
  return warnings;
}

describe('what follows a page save', () => {
  it('logs each part that failed with the page id, without the page or the text of the error', async () => {
    const fail = async () => {
      throw new Error('http://user:password@search:9200 is down');
    };
    const records = await saveWith(fail, fail);

    expect(records.map((record) => record.message).sort()).toEqual([
      'a page could not be indexed for search',
      'marking the page as read failed after a page was saved',
      'notifying the watchers failed after a page was saved',
      'registering backlinks failed after a page was saved',
      'watching the page failed after a page was saved',
    ]);
    for (const record of records) expect(record.data).toMatchObject({ pageId: String(page._id), errorName: expect.any(String) });
    expect(JSON.stringify(records)).not.toMatch(/password|secret-title/);
  });

  it('does not take a move, which carries no body, for a failure to register backlinks', async () => {
    const records = await saveWith(
      async () => undefined,
      async () => ({ kind: 'acked' }),
      { ...page, revision: new Types.ObjectId() },
    );
    expect(records).toEqual([]);
  });

  it.each([
    [null, 'SEARCH_INDEX_NOT_CONFIRMED'],
    ['SEARCH_INDEX_WRITE_FAILED', 'SEARCH_INDEX_WRITE_FAILED'],
  ])('logs a page whose earlier index write is still open (%s)', async (code, reason) => {
    const [record] = await saveWith(
      async () => undefined,
      async () => ({ kind: 'held', code }),
    );
    expect(record.data).toEqual({ pageId: String(page._id), reason });
  });

  it('logs the fixed reason when the search index refuses the page', async () => {
    const [record, ...rest] = await saveWith(
      async () => undefined,
      async () => ({ kind: 'failed', reason: 'SEARCH_INDEX_WRITE_FAILED' }),
    );
    expect(rest).toEqual([]);
    expect(record.data).toEqual({ pageId: String(page._id), reason: 'SEARCH_INDEX_WRITE_FAILED' });
  });

  it('logs nothing when all of it worked', async () => {
    expect(
      await saveWith(
        async () => undefined,
        async () => ({ kind: 'acked' }),
      ),
    ).toEqual([]);
  });
});

describe('a save and the author read state', () => {
  let author: Awaited<ReturnType<typeof createTestUser>>;

  beforeAll(async () => {
    author = await createTestUser({ name: 'Read Saver', username: 'readSaver', email: 'read-saver@example.com' });
  });

  const rowOf = async (pageId: string) => {
    await crowi.drainSideEffects();
    return crowi.model('PageRead').findOne({ user: author.user._id, page: pageId }).lean();
  };
  const currentRevision = async (pageId: string) => String((await crowi.model('Page').findById(pageId).lean())?.revision);
  const update = async (pageId: string, headers: Record<string, string>, body: string) => {
    const res = await request(app)
      .put('/api/pages')
      .set(headers)
      .send({ page_id: pageId, body, revision_id: await currentRevision(pageId) });
    expect(res.status).toBe(200);
  };

  it('marks the revision a web save wrote, on create and on update', async () => {
    const { _id } = await createPageViaApi(author.accessToken, '/read-on-save/web', 'one');
    expect(String((await rowOf(_id))?.lastReadRevisionId)).toBe(await currentRevision(_id));

    await update(_id, authHeaders(author.accessToken), 'two');
    const row = await rowOf(_id);
    expect(String(row?.lastReadRevisionId)).toBe(await currentRevision(_id));
    expect(row?.readAt).toBeInstanceOf(Date);
    expect(await crowi.model('PageReadBaseline').countDocuments({ user: author.user._id })).toBe(0);
  });

  it('marks nothing for a save made with an OAuth or a personal access token', async () => {
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const { token, tokenHash } = PersonalAccessToken.generateToken();
    await PersonalAccessToken.create({ tokenHash, userId: author.user._id, name: 'read on save', scopes: ['pages:write'] });
    const oauth = createJwtUtil(crowi).signOauthAccessToken({ user: author.user, scopes: ['pages:write'], clientId: 'crowi-cli' });

    for (const [index, headers] of [bearerAuthHeaders(oauth), bearerAuthHeaders(token)].entries()) {
      const res = await request(app)
        .post('/api/pages')
        .set({ ...idempotentAuthHeaders(''), ...headers })
        .send({ path: `/read-on-save/token-${index}`, body: 'one' });
      expect(res.status).toBe(200);
      const pageId = res.body.page._id as string;
      await update(pageId, { ...idempotentAuthHeaders(''), ...headers }, 'two');
      expect(await rowOf(pageId)).toBeNull();
    }
    expect(await crowi.model('Page').countDocuments({ path: /^\/read-on-save\/token-/ })).toBe(2);
  });

  it('marks nothing for a page in the trash', async () => {
    const pageId = new Types.ObjectId();
    crowi.event('Page').emit('update', { _id: pageId, status: 'deleted', revision: { _id: new Types.ObjectId() } }, author.user, undefined, true);
    expect(await rowOf(String(pageId))).toBeNull();
  });
});
