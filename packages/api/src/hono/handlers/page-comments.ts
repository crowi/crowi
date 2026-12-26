import type { Comment as CommentJson } from '@crowi/api-contract';

import type { ListPageComments, PageCommentsInput } from 'src/service/page-comments-read';
import { toCommentResponse } from 'src/util/comment-response';

import { invalidRequestBody, PAGE_NOT_FOUND_BODY } from './_helpers/errors';
import { handleRelatedPageRead } from './_helpers/related-page-read';

export type PageCommentsHttpResult =
  | { status: 400; body: ReturnType<typeof invalidRequestBody> }
  | { status: 404; body: typeof PAGE_NOT_FOUND_BODY }
  | { status: 200; body: { comments: CommentJson[] } };

// Service and projection failures are not caught here: the registration keeps one try/catch around this call and `c.json`.
export const handlePageComments = (input: PageCommentsInput, listPageComments: ListPageComments): Promise<PageCommentsHttpResult> =>
  handleRelatedPageRead(input, listPageComments, invalidRequestBody('Invalid page_id'), (result) => ({ comments: result.comments.map(toCommentResponse) }));
