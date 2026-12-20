import type { PageListRowSource } from 'src/repository/page-repository';
import type { EnrichedPageListRow } from 'src/service/page-list-relations';
import type { ListUserPages, UserPageListResult } from 'src/service/user-page-list';
import { toPageListRowResponse } from 'src/util/page-list-response';
import { handleUserPageList, USER_NOT_FOUND_BODY } from './user-page-list';

const input = { actorId: 'a'.repeat(24), username: 'alice', limit: 30, offset: 0 } as const;
const listOver =
  (result: UserPageListResult): ListUserPages =>
  async () =>
    result;

const author = {
  id: 'c'.repeat(24),
  username: 'alice',
  name: 'Alice',
  email: 'alice@example.test',
  image: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  status: 2,
};
const row = (overrides: Partial<PageListRowSource> = {}): EnrichedPageListRow => ({
  id: 'b'.repeat(24),
  path: '/user/alice/a',
  creator: author,
  lastUpdateUser: null,
  commentCount: 0,
  createdAt: new Date('2026-01-02T00:00:00Z'),
  likerCount: 1,
  seenUsersCount: 2,
  isLiked: true,
  ...overrides,
});

describe('handleUserPageList', () => {
  it('answers 404 with the fixed user-not-found body', async () => {
    expect(await handleUserPageList(input, listOver({ kind: 'user-not-found' }))).toEqual({ status: 404, body: USER_NOT_FOUND_BODY });
    expect(USER_NOT_FOUND_BODY).toEqual({ error: { code: 'USER_NOT_FOUND', message: 'User not found' } });
  });

  it('answers 200 with the rows projected, the pager and the total, and no access field', async () => {
    const rows = [row()];
    const pager = { prev: null, next: 30, offset: 0 };
    const result = await handleUserPageList(input, listOver({ kind: 'ok', rows, total: 31, pager }));
    expect(result.status).toBe(200);
    if (result.status !== 200) return;
    expect(result.body.total).toBe(31);
    expect(result.body.pager).toEqual(pager);
    expect(result.body.pages).toEqual(rows.map(toPageListRowResponse));
    expect(Object.hasOwn(result.body.pages[0] as object, 'access')).toBe(false);
    expect(result.body.pages[0]).toMatchObject({
      _id: 'b'.repeat(24),
      path: '/user/alice/a',
      likerCount: 1,
      seenUsersCount: 2,
      isLiked: true,
      creator: { username: 'alice' },
    });
  });

  it('answers an empty list as 200', async () => {
    const result = await handleUserPageList(input, listOver({ kind: 'ok', rows: [], total: 0, pager: { prev: null, next: null, offset: 0 } }));
    expect(result).toEqual({ status: 200, body: { pages: [], pager: { prev: null, next: null, offset: 0 }, total: 0 } });
  });

  it('does not catch a failure of the service or of the projection', async () => {
    await expect(handleUserPageList(input, async () => Promise.reject(new Error('service')))).rejects.toThrow('service');
    const broken = {
      ...row(),
      revision: {
        id: 'x',
        path: '/x',
        author: {
          get id(): string {
            throw new Error('projection');
          },
        },
      },
    } as unknown as EnrichedPageListRow;
    await expect(handleUserPageList(input, listOver({ kind: 'ok', rows: [broken], total: 1, pager: { prev: null, next: null, offset: 0 } }))).rejects.toThrow(
      'projection',
    );
  });
});
