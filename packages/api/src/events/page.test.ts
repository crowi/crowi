import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import * as searchWork from 'src/service/page-search-work';
import { captureWarnings } from 'src/test/capture-warnings';
import PageEvent from './page';

const page = { _id: new Types.ObjectId(), path: '/secret-title', revision: { body: 'body' } };
const user = { _id: new Types.ObjectId() };

/** Emits a save whose every side effect is `work`, waits for all of them, and returns what was logged. */
async function saveWith(work: () => Promise<unknown>, sync: () => Promise<unknown>, saved: unknown = page) {
  const warnings = captureWarnings();
  jest.spyOn(searchWork, 'requestPageSearchSync').mockImplementation(sync as never);
  const running: Promise<unknown>[] = [];
  const crowi = {
    model: () => ({ createBySavedPage: work, createByPageUpdate: work, findByUserIdAndTargetId: work, create: work }),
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
