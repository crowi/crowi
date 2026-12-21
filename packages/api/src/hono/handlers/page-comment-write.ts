import type { AddCommentResponse, DeleteCommentResponse } from '@crowi/api-contract';
import Debug from 'debug';

import type { AddPageComment, AddPageCommentInput, DeletePageComment, DeletePageCommentInput } from 'src/service/page-comment-write';
import { COMMENT_POSITION_DEFAULT, toCommentResponse } from 'src/util/comment-response';
import { isValidObjectId } from 'src/util/object-id';

import { invalidRequestBody, PAGE_NOT_FOUND_BODY, PAGE_NOT_GRANTED_BODY } from './_helpers/errors';

const debug = Debug('crowi:hono:handlers:page-comment-write');

export type AddPageCommentHttpInput = Omit<AddPageCommentInput, 'commentPosition'> & Readonly<{ commentPosition?: number }>;

export type AddPageCommentHttpResult = { status: 404; body: typeof PAGE_NOT_FOUND_BODY } | { status: 200; body: AddCommentResponse };
export type AddPageCommentErrorResult = { status: 404; body: typeof PAGE_NOT_FOUND_BODY } | { status: 400; body: ReturnType<typeof invalidRequestBody> };

export const parseAddPageComment = (
  input: AddPageCommentHttpInput,
): { kind: 'ok'; input: AddPageCommentInput } | { kind: 'invalid'; body: ReturnType<typeof invalidRequestBody> } => {
  if (!isValidObjectId(input.pageId) || !isValidObjectId(input.revisionId)) {
    return { kind: 'invalid', body: invalidRequestBody('Invalid page_id or revision_id') };
  }
  return { kind: 'ok', input: { ...input, commentPosition: input.commentPosition ?? COMMENT_POSITION_DEFAULT } };
};

// A failure of the service or the projection is not caught here: the route's catch maps it with `toAddCommentError`.
export const handleAddPageComment = async (input: AddPageCommentInput, addPageComment: AddPageComment): Promise<AddPageCommentHttpResult> => {
  const result = await addPageComment(input);
  if (result.kind === 'hidden') return { status: 404, body: PAGE_NOT_FOUND_BODY };
  return { status: 200, body: { comment: toCommentResponse(result.row), newlyWatching: result.newlyWatching } };
};

export const toAddCommentError = (err: unknown): AddPageCommentErrorResult => {
  const error = err as Error;
  debug('Error adding comment:', error.message);
  if (error.message === 'Page not found') return { status: 404, body: PAGE_NOT_FOUND_BODY };
  return { status: 400, body: invalidRequestBody(error.message || 'Failed to add comment') };
};

export const COMMENT_NOT_FOUND_BODY = {
  error: { code: 'COMMENT_NOT_FOUND' as const, message: 'Comment not found' as const },
};

export type DeletePageCommentHttpResult =
  | { status: 200; body: DeleteCommentResponse }
  | { status: 403; body: typeof PAGE_NOT_GRANTED_BODY }
  | { status: 404; body: typeof COMMENT_NOT_FOUND_BODY };
export type DeletePageCommentErrorResult = { status: 400; body: ReturnType<typeof invalidRequestBody> } | { status: 404; body: typeof COMMENT_NOT_FOUND_BODY };

export const parseDeletePageComment = (
  input: DeletePageCommentInput,
): { kind: 'ok'; input: DeletePageCommentInput } | { kind: 'invalid'; body: ReturnType<typeof invalidRequestBody> } => {
  if (!isValidObjectId(input.commentId) || !isValidObjectId(input.pageId)) {
    return { kind: 'invalid', body: invalidRequestBody('Invalid comment_id or page_id') };
  }
  return { kind: 'ok', input };
};

// A failure of the service is not caught here: the route's catch maps it with `toDeleteCommentError`.
export const handleDeletePageComment = async (input: DeletePageCommentInput, deletePageComment: DeletePageComment): Promise<DeletePageCommentHttpResult> => {
  const result = await deletePageComment(input);
  if (result.kind === 'hidden') return { status: 404, body: COMMENT_NOT_FOUND_BODY };
  if (result.kind === 'forbidden') return { status: 403, body: PAGE_NOT_GRANTED_BODY };
  return { status: 200, body: { ok: true } };
};

export const toDeleteCommentError = (err: unknown): DeletePageCommentErrorResult => {
  const error = err as Error;
  debug('Error deleting comment:', error.message);
  // An unreadable Page answers as a missing one, so the reply does not confirm that it exists.
  if (error.message === 'Page not found' || error.message === 'Page is not granted for the user') return { status: 404, body: COMMENT_NOT_FOUND_BODY };
  return { status: 400, body: invalidRequestBody(error.message || 'Failed to delete comment') };
};
