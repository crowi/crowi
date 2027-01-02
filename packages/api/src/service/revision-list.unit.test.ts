import type { RevisionListPage, RevisionListRow, RevisionListWindow, RevisionReadScope, RevisionRepository } from 'src/repository/revision-repository';
import type { PageRevisionReadAuthorizer } from 'src/service/page-revision-read-authorizer';
import { createInMemoryRevisionRepository, describeRevisionListRepositoryContract } from 'src/test/revision-list-repository-contract';

import { createRevisionListService } from './revision-list';

const row = (id: string): RevisionListRow => ({ id, path: `/p/${id}`, author: null });
const input = { pageId: 'a'.repeat(24), actorId: 'b'.repeat(24) };
const scope: RevisionReadScope = { pageId: input.pageId, canonicalRevisionIds: ['c'.repeat(24), 'd'.repeat(24)] };

const serviceOver = (pages: (window: RevisionListWindow) => RevisionListPage) => {
  const listReachable = jest.fn(async (_scope: RevisionReadScope, window: RevisionListWindow) => pages(window));
  const revisions: Pick<RevisionRepository, 'listReachable'> = { listReachable };
  const authorizer = jest.fn<ReturnType<PageRevisionReadAuthorizer>, Parameters<PageRevisionReadAuthorizer>>(async () => ({ kind: 'allowed', scope }));
  return { listRevisions: createRevisionListService({ authorizer, revisions }), authorizer, listReachable };
};

describe('revision list service', () => {
  it('does not read revisions after denied authorization', async () => {
    const listReachable = jest.fn();
    const authorizer: PageRevisionReadAuthorizer = jest.fn(async () => ({ kind: 'hidden' }));
    const result = await createRevisionListService({ authorizer, revisions: { listReachable } })({ ...input, limit: 10, offset: 0 });
    expect(result).toEqual({ kind: 'hidden' });
    expect(authorizer).toHaveBeenCalledTimes(1);
    expect(authorizer).toHaveBeenCalledWith(input);
    expect(listReachable).not.toHaveBeenCalled();
  });

  it('propagates authorization and repository failures', async () => {
    const authFailure = new Error('authorization failed');
    const listReachable = jest.fn();
    await expect(
      createRevisionListService({
        authorizer: async () => {
          throw authFailure;
        },
        revisions: { listReachable },
      })({ ...input, limit: 1, offset: 0 }),
    ).rejects.toBe(authFailure);
    expect(listReachable).not.toHaveBeenCalled();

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
      const { listRevisions, authorizer, listReachable } = serviceOver(() => ({ rows, hasNext }));
      const result = await listRevisions({ ...input, limit, offset });
      expect(result).toEqual({ kind: 'ok', rows, pager: { ...pager, offset } });
      expect(authorizer).toHaveBeenCalledTimes(1);
      expect(authorizer).toHaveBeenCalledWith(input);
      expect(listReachable).toHaveBeenCalledTimes(1);
      expect(listReachable.mock.calls[0][0]).toBe(scope);
      expect(listReachable).toHaveBeenCalledWith(scope, { offset, limit });
    }
  });
});

describeRevisionListRepositoryContract('in-memory fake', async (fixture) => ({
  repository: createInMemoryRevisionRepository(fixture),
  cleanup: async () => {},
}));
