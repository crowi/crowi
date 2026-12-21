import type { PageCommentRow } from 'src/repository/comment-repository';
import type { AddPageComment, AddPageCommentInput } from 'src/service/page-comment-write';

import { handleAddPageComment, parseAddPageComment, toAddCommentError } from './page-comment-write';

const PAGE = 'a'.repeat(24);
const REVISION = 'b'.repeat(24);
const ACTOR = 'c'.repeat(24);
const INPUT: AddPageCommentInput = { pageId: PAGE, revisionId: REVISION, actorId: ACTOR, comment: 'hello', commentPosition: 2 };
const ROW: PageCommentRow = {
  id: 'd'.repeat(24),
  pageId: PAGE,
  revisionId: REVISION,
  creator: { kind: 'reference', value: ACTOR },
  comment: 'hello',
  commentPosition: 2,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
};

describe('add page comment handler', () => {
  describe('parseAddPageComment', () => {
    it('fills the default position when none is given and keeps a given one, including 0 and a negative', () => {
      const { commentPosition: _omit, ...withoutPosition } = INPUT;
      expect(parseAddPageComment(withoutPosition)).toEqual({ kind: 'ok', input: { ...withoutPosition, commentPosition: -1 } });
      expect(parseAddPageComment({ ...INPUT, commentPosition: 0 })).toEqual({ kind: 'ok', input: { ...INPUT, commentPosition: 0 } });
      expect(parseAddPageComment({ ...INPUT, commentPosition: -5 })).toEqual({ kind: 'ok', input: { ...INPUT, commentPosition: -5 } });
    });

    it.each([
      ['page id', { pageId: 'nope' }],
      ['revision id', { revisionId: 'A'.repeat(24) }],
    ])('refuses an invalid %s with the exact 400 body', (_name, patch) => {
      expect(parseAddPageComment({ ...INPUT, ...patch })).toEqual({
        kind: 'invalid',
        body: { error: { code: 'INVALID_REQUEST', message: 'Invalid page_id or revision_id' } },
      });
    });
  });

  describe('handleAddPageComment', () => {
    it('hands the input to the service and projects the row as the 200 body', async () => {
      const calls: AddPageCommentInput[] = [];
      const addPageComment: AddPageComment = async (input) => (calls.push(input), { kind: 'ok', row: ROW, newlyWatching: true });
      const result = await handleAddPageComment(INPUT, addPageComment);
      expect(calls).toEqual([INPUT]);
      expect(result).toEqual({
        status: 200,
        body: {
          comment: { _id: ROW.id, page: PAGE, creator: ACTOR, revision: REVISION, comment: 'hello', commentPosition: 2, createdAt: '2026-01-01T00:00:00.000Z' },
          newlyWatching: true,
        },
      });
    });

    it('answers 404 for a hidden page', async () => {
      expect(await handleAddPageComment(INPUT, async () => ({ kind: 'hidden' }))).toEqual({
        status: 404,
        body: { error: { code: 'PAGE_NOT_FOUND', message: 'Page not found' } },
      });
    });

    it('lets a failure of the service reach the caller', async () => {
      await expect(
        handleAddPageComment(INPUT, async () => {
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
    });

    it('lets a failure of the projection reach the caller', async () => {
      const broken = { ...ROW, creator: null } as unknown as PageCommentRow;
      await expect(handleAddPageComment(INPUT, async () => ({ kind: 'ok', row: broken, newlyWatching: false }))).rejects.toThrow();
    });
  });

  describe('toAddCommentError', () => {
    it('maps Page not found to 404', () => {
      expect(toAddCommentError(new Error('Page not found'))).toEqual({ status: 404, body: { error: { code: 'PAGE_NOT_FOUND', message: 'Page not found' } } });
    });

    it('maps any other message to 400 INVALID_REQUEST with that message, and an empty one to the default', () => {
      expect(toAddCommentError(new Error('bad thing'))).toEqual({ status: 400, body: { error: { code: 'INVALID_REQUEST', message: 'bad thing' } } });
      expect(toAddCommentError(new Error(''))).toEqual({ status: 400, body: { error: { code: 'INVALID_REQUEST', message: 'Failed to add comment' } } });
    });

    it('cannot map a value with no message to read', () => {
      expect(() => toAddCommentError(null)).toThrow(TypeError);
    });
  });
});
