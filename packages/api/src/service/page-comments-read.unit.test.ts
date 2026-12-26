import type { PageCommentRow } from 'src/repository/comment-repository';
import type { PageReadAuthorizer } from 'src/service/page-read-authorizer';
import { createInMemoryCommentRepository, describeCommentRepositoryContract } from 'src/test/page-relations-repository-contract';

import { createPageCommentsService } from './page-comments-read';

const input = { pageId: 'a'.repeat(24), actorId: 'b'.repeat(24) };
const AUTHORIZED = 'c'.repeat(24);
const row: PageCommentRow = { id: 'd'.repeat(24), pageId: AUTHORIZED, revisionId: 'e'.repeat(24), creator: { kind: 'none' }, comment: 'hi' };

describe('page comments service', () => {
  const refusals: ReadonlyArray<[string, PageReadAuthorizer]> = [
    ['hidden', async () => ({ kind: 'hidden' })],
    ['forbidden', async () => ({ kind: 'forbidden' })],
    [
      'a rejected authorization',
      async () => {
        throw new Error('boom');
      },
    ],
  ];

  it.each(refusals)('does not read comments after %s', async (_label, authorizer) => {
    const listByPageId = jest.fn();
    expect(await createPageCommentsService({ authorizer, comments: { listByPageId } })(input)).toEqual({ kind: 'hidden' });
    expect(listByPageId).not.toHaveBeenCalled();
  });

  it('reads once for the authorized page and returns the rows untouched', async () => {
    const authorizer = jest.fn<ReturnType<PageReadAuthorizer>, Parameters<PageReadAuthorizer>>(async () => ({ kind: 'allowed', pageId: AUTHORIZED }));
    const listByPageId = jest.fn(async () => [row]);
    expect(await createPageCommentsService({ authorizer, comments: { listByPageId } })(input)).toEqual({ kind: 'ok', comments: [row] });
    expect(authorizer).toHaveBeenCalledTimes(1);
    expect(listByPageId).toHaveBeenCalledTimes(1);
    expect(listByPageId).toHaveBeenCalledWith(AUTHORIZED);
  });
});

describeCommentRepositoryContract('in-memory fake', async (fixture) => ({ repository: createInMemoryCommentRepository(fixture), cleanup: async () => {} }));
