import { createInMemoryRevisionListAuthorization, describeRevisionListRepositoryContract } from 'src/test/revision-list-repository-contract';

import {
  type AuthorizeRevisionList,
  createRevisionListService,
  type RevisionListPage,
  type RevisionListRepository,
  type RevisionListRow,
  type RevisionListWindow,
} from './revision-list';

const row = (id: string): RevisionListRow => ({ id, path: `/p/${id}`, author: null });
const input = { pageId: 'a'.repeat(24), actorId: 'b'.repeat(24) };

const serviceOver = (pages: (window: RevisionListWindow) => RevisionListPage) => {
  const listReachableRevisions = jest.fn(async (window: RevisionListWindow) => pages(window));
  const authorize: AuthorizeRevisionList = jest.fn(async () => ({ kind: 'allowed', repository: { listReachableRevisions } satisfies RevisionListRepository }));
  return { listRevisions: createRevisionListService(authorize), authorize, listReachableRevisions };
};

describe('revision list service', () => {
  it('does not read revisions after denied authorization', async () => {
    const listReachableRevisions = jest.fn();
    const authorize: AuthorizeRevisionList = async () => ({ kind: 'hidden' });
    const result = await createRevisionListService(authorize)({ ...input, limit: 10, offset: 0 });
    expect(result).toEqual({ kind: 'hidden' });
    expect(listReachableRevisions).not.toHaveBeenCalled();
  });

  it('propagates authorization and repository failures', async () => {
    const authFailure = new Error('authorization failed');
    await expect(
      createRevisionListService(async () => {
        throw authFailure;
      })({ ...input, limit: 1, offset: 0 }),
    ).rejects.toBe(authFailure);

    const readFailure = new Error('read failed');
    const failing = serviceOver(() => {
      throw readFailure;
    });
    await expect(failing.listRevisions({ ...input, limit: 1, offset: 0 })).rejects.toBe(readFailure);
  });

  it('derives the pager from the display window and lookahead flag', async () => {
    const cases: ReadonlyArray<{
      offset: number;
      limit: number;
      rows: RevisionListRow[];
      hasNext: boolean;
      pager: { prev: number | null; next: number | null };
    }> = [
      { offset: 0, limit: 5, rows: [], hasNext: false, pager: { prev: null, next: null } },
      { offset: 0, limit: 2, rows: [row('1'), row('2')], hasNext: true, pager: { prev: null, next: 2 } },
      { offset: 0, limit: 2, rows: [row('1'), row('2')], hasNext: false, pager: { prev: null, next: null } },
      { offset: 3, limit: 10, rows: [row('4')], hasNext: false, pager: { prev: 0, next: null } },
      { offset: 12, limit: 10, rows: [], hasNext: false, pager: { prev: 2, next: null } },
      { offset: 20, limit: 10, rows: [row('x')], hasNext: true, pager: { prev: 10, next: 30 } },
    ];
    for (const { offset, limit, rows, hasNext, pager } of cases) {
      const { listRevisions, listReachableRevisions } = serviceOver(() => ({ rows, hasNext }));
      const result = await listRevisions({ ...input, limit, offset });
      expect(result).toEqual({ kind: 'ok', rows, pager: { ...pager, offset } });
      expect(listReachableRevisions).toHaveBeenCalledTimes(1);
      expect(listReachableRevisions).toHaveBeenCalledWith({ offset, limit });
    }
  });
});

describeRevisionListRepositoryContract('in-memory fake', async (fixture) => ({
  authorize: createInMemoryRevisionListAuthorization(fixture),
  cleanup: async () => {},
}));
