import type { Comment as CommentJson } from '@crowi/api-contract';

import type { PageCommentRow } from 'src/repository/comment-repository';
import { toISOStringOrNull, toNormalizedPageUser } from 'src/util/response-fields';

export const COMMENT_POSITION_DEFAULT = -1;

export const toCommentResponse = (row: PageCommentRow): CommentJson => ({
  _id: row.id,
  page: row.pageId,
  creator:
    row.creator.kind === 'user'
      ? toNormalizedPageUser({ ...row.creator.user, createdAt: toISOStringOrNull(row.creator.user.createdAt) })
      : row.creator.kind === 'reference'
        ? row.creator.value
        : null,
  revision: row.revisionId,
  comment: row.comment,
  commentPosition: row.commentPosition ?? COMMENT_POSITION_DEFAULT,
  createdAt: toISOStringOrNull(row.createdAt) ?? new Date(0).toISOString(),
});
