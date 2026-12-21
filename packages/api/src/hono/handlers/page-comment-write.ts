import type { AddCommentResponse } from '@crowi/api-contract';
import Debug from 'debug';

import type { AddPageComment, AddPageCommentInput } from 'src/service/page-comment-write';
import { COMMENT_POSITION_DEFAULT, toCommentResponse } from 'src/util/comment-response';
import { isValidObjectId } from 'src/util/object-id';

import { invalidRequestBody, PAGE_NOT_FOUND_BODY } from './_helpers/errors';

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
