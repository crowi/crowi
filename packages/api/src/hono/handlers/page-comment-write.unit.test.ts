import type { PageCommentRow } from 'src/repository/comment-repository';
import type { AddPageComment, AddPageCommentInput, DeletePageComment, DeletePageCommentInput } from 'src/service/page-comment-write';

import {
  handleAddPageComment,
  handleDeletePageComment,
  parseAddPageComment,
  parseDeletePageComment,
  toAddCommentError,
  toDeleteCommentError,
} from './page-comment-write';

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

describe('delete page comment handler', () => {
  const DELETE_INPUT: DeletePageCommentInput = { pageId: PAGE, commentId: 'e'.repeat(24), actorId: ACTOR };
  const NOT_FOUND = { error: { code: 'COMMENT_NOT_FOUND', message: 'Comment not found' } };

  describe('parseDeletePageComment', () => {
    it('passes a valid input through unchanged', () => {
      expect(parseDeletePageComment(DELETE_INPUT)).toEqual({ kind: 'ok', input: DELETE_INPUT });
    });

    it.each([
      ['page id', { pageId: 'nope' }],
      ['comment id', { commentId: 'A'.repeat(24) }],
      ['empty comment id', { commentId: '' }],
    ])('refuses an invalid %s with the exact 400 body', (_name, patch) => {
      expect(parseDeletePageComment({ ...DELETE_INPUT, ...patch })).toEqual({
        kind: 'invalid',
        body: { error: { code: 'INVALID_REQUEST', message: 'Invalid comment_id or page_id' } },
      });
    });
  });

  describe('handleDeletePageComment', () => {
    const answering =
      (kind: 'ok' | 'hidden' | 'forbidden'): DeletePageComment =>
      async () => ({ kind });

    it('maps ok, hidden and forbidden to 200, 404 and 403', async () => {
      expect(await handleDeletePageComment(DELETE_INPUT, answering('ok'))).toEqual({ status: 200, body: { ok: true } });
      expect(await handleDeletePageComment(DELETE_INPUT, answering('hidden'))).toEqual({ status: 404, body: NOT_FOUND });
      expect(await handleDeletePageComment(DELETE_INPUT, answering('forbidden'))).toEqual({
        status: 403,
        body: { error: { code: 'PAGE_NOT_GRANTED', message: 'Page is not granted for the user' } },
      });
    });

    it('hands the input to the service and lets its failure reach the caller', async () => {
      const calls: DeletePageCommentInput[] = [];
      await handleDeletePageComment(DELETE_INPUT, async (input) => (calls.push(input), { kind: 'ok' }));
      expect(calls).toEqual([DELETE_INPUT]);
      await expect(
        handleDeletePageComment(DELETE_INPUT, async () => {
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
    });
  });

  describe('toDeleteCommentError', () => {
    it.each(['Page not found', 'Page is not granted for the user'])('maps %j to the 404', (message) => {
      expect(toDeleteCommentError(new Error(message))).toEqual({ status: 404, body: NOT_FOUND });
    });

    it('maps any other message to 400, and an empty or missing one to the fallback', () => {
      expect(toDeleteCommentError(new Error('oops'))).toEqual({ status: 400, body: { error: { code: 'INVALID_REQUEST', message: 'oops' } } });
      for (const err of [new Error(''), {}, 'text']) {
        expect(toDeleteCommentError(err)).toEqual({ status: 400, body: { error: { code: 'INVALID_REQUEST', message: 'Failed to delete comment' } } });
      }
    });

    it('does not take a bare error name for a not-found', () => {
      const err = Object.assign(new Error('x'), { name: 'Crowi:Page:NotFound' });
      expect(toDeleteCommentError(err).status).toBe(400);
    });

    it('cannot read a message from null or undefined', () => {
      expect(() => toDeleteCommentError(null)).toThrow(TypeError);
      expect(() => toDeleteCommentError(undefined)).toThrow(TypeError);
    });
  });
});
