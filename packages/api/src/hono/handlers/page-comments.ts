import type { Comment as CommentJson } from '@crowi/api-contract';

import type { ListPageComments, PageCommentsInput } from 'src/service/page-comments-read';
import { toCommentResponse } from 'src/util/comment-response';
import { isValidObjectId } from 'src/util/object-id';

import { invalidRequestBody, PAGE_NOT_FOUND_BODY } from './_helpers/errors';

export type PageCommentsHttpResult =
  | { status: 400; body: ReturnType<typeof invalidRequestBody> }
  | { status: 404; body: typeof PAGE_NOT_FOUND_BODY }
  | { status: 200; body: { comments: CommentJson[] } };

// Service and projection failures are not caught here: the registration keeps one try/catch around this call and `c.json`.
export const handlePageComments = async (input: PageCommentsInput, listPageComments: ListPageComments): Promise<PageCommentsHttpResult> => {
  if (!isValidObjectId(input.pageId)) return { status: 400, body: invalidRequestBody('Invalid page_id') };
  const result = await listPageComments(input);
  if (result.kind === 'hidden') return { status: 404, body: PAGE_NOT_FOUND_BODY };
  return { status: 200, body: { comments: result.comments.map(toCommentResponse) } };
};
