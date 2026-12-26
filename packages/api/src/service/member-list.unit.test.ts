import type { MemberListPage, MemberListRepository, MemberListSearch } from 'src/repository/member-list-repository';
import { createInMemoryMemberListRepository, describeMemberListRepositoryContract } from 'src/test/member-list-repository-contract';

import { createMemberListService } from './member-list';

const serviceOver = (page: (search: MemberListSearch) => MemberListPage | Promise<MemberListPage>) => {
  const searchActive = jest.fn(async (search: MemberListSearch) => page(search));
  const members: Pick<MemberListRepository, 'searchActive'> = { searchActive };
  return { listMembers: createMemberListService({ members }), searchActive };
};

const row = (id: string) => ({ id, username: id, name: id });

describe('member list service', () => {
  it.each([
    [undefined, undefined],
    ['', undefined],
    ['  \t ', undefined],
    ['  alice  ', 'alice'],
    ['ml  group', 'ml  group'],
    [' 日本語 ', '日本語'],
    ['.*(x)\\z', '.*(x)\\z'],
  ])('normalizes q %j to %j once and forwards the requested window', async (q, forwarded) => {
    const { listMembers, searchActive } = serviceOver(() => ({ rows: [], total: 0 }));
    await listMembers({ q, limit: 7, offset: 3 });
    expect(searchActive).toHaveBeenCalledTimes(1);
    const sent = searchActive.mock.calls[0][0];
    expect(sent).toEqual({ ...(forwarded === undefined ? {} : { q: forwarded }), limit: 7, offset: 3 });
    expect('q' in sent).toBe(forwarded !== undefined);
  });

  it.each([
    [0, 2, 0, null, null],
    [0, 2, 5, null, 2],
    [2, 2, 5, 0, 4],
    [1, 2, 3, 0, null],
    [4, 2, 5, 2, null],
    [9, 2, 5, 7, null],
  ])('calculates the pager for offset %i, limit %i, total %i as prev %j, next %j', async (offset, limit, total, prev, next) => {
    const rows = [row('a')];
    const { listMembers } = serviceOver(() => ({ rows, total }));
    const result = await listMembers({ limit, offset });
    expect(result).toEqual({ rows, total, pager: { prev, next, offset } });
    expect(result.rows).toBe(rows);
  });

  it('keeps concurrent results independent', async () => {
    const { listMembers } = serviceOver(async ({ q }) => ({ rows: [row(q ?? 'all')], total: q === 'many' ? 50 : 1 }));
    const [many, one] = await Promise.all([listMembers({ q: 'many', limit: 10, offset: 0 }), listMembers({ q: 'one', limit: 10, offset: 0 })]);
    expect(many.pager.next).toBe(10);
    expect(one.pager.next).toBeNull();
    expect(many.rows[0].id).toBe('many');
    expect(one.rows[0].id).toBe('one');
  });

  it('propagates a repository rejection as the same error', async () => {
    const failure = new Error('read failed');
    const { listMembers } = serviceOver(() => {
      throw failure;
    });
    await expect(listMembers({ limit: 1, offset: 0 })).rejects.toBe(failure);
  });
});

describeMemberListRepositoryContract('in-memory fake', async (fixture) => ({
  repository: createInMemoryMemberListRepository(fixture),
  cleanup: async () => undefined,
}));
