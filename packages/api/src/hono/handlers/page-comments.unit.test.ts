import type { PageCommentRow } from 'src/repository/comment-repository';
import type { ListPageComments } from 'src/service/page-comments-read';

import { handlePageComments } from './page-comments';

const pageId = 'a'.repeat(24);
const actorId = 'b'.repeat(24);
const row: PageCommentRow = { id: 'c'.repeat(24), pageId, revisionId: 'd'.repeat(24), creator: { kind: 'reference', value: 'x' }, comment: 'hi' };

describe('handlePageComments', () => {
  it('answers 400 Invalid page_id without calling the service', async () => {
    const list = jest.fn();
    expect(await handlePageComments({ pageId: 'nope', actorId }, list)).toEqual({
      status: 400,
      body: { error: { code: 'INVALID_REQUEST', message: 'Invalid page_id' } },
    });
    expect(list).not.toHaveBeenCalled();
  });

  it('answers the shared 404 body when the page is hidden', async () => {
    const list: ListPageComments = async () => ({ kind: 'hidden' });
    expect(await handlePageComments({ pageId, actorId }, list)).toEqual({
      status: 404,
      body: { error: { code: 'PAGE_NOT_FOUND', message: 'Page not found' } },
    });
  });

  it('projects rows into the response comments', async () => {
    const list = jest.fn<ReturnType<ListPageComments>, Parameters<ListPageComments>>(async () => ({ kind: 'ok', comments: [row] }));
    const result = await handlePageComments({ pageId, actorId }, list);
    expect(list).toHaveBeenCalledWith({ pageId, actorId });
    expect(result).toEqual({
      status: 200,
      body: {
        comments: [
          { _id: row.id, page: pageId, creator: 'x', revision: row.revisionId, comment: 'hi', commentPosition: -1, createdAt: new Date(0).toISOString() },
        ],
      },
    });
  });

  it('lets a service failure through for the registration to handle', async () => {
    const failure = new Error('read failed');
    await expect(
      handlePageComments({ pageId, actorId }, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
  });
});
