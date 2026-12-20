import { Types } from 'mongoose';

import type { CommentDocument, CommentModel } from 'src/models/comment';
import { isDeletedUserStatus, isPopulatedUser, isPopulatedUserRef, type PopulatedUserRef, toStringId } from 'src/util/ts-rest-helpers';

import type { CommentCreatorRow, CommentRepository, PageCommentRow } from '../comment-repository';

// The same predicate `resolvePageUser` used: a populated row that is deleted or has the identity keys is a user;
// any other truthy creator (an ObjectId, or a populated row with partial legacy fields) falls back to `String()`.
const toCreatorRow = (creator: unknown): CommentCreatorRow => {
  if (isPopulatedUserRef(creator) && (isDeletedUserStatus(creator.status) || isPopulatedUser(creator))) {
    const user: PopulatedUserRef = creator;
    return {
      kind: 'user',
      user: {
        id: toStringId(user._id),
        username: user.username,
        name: user.name,
        email: user.email,
        image: user.image,
        createdAt: user.createdAt,
        status: user.status,
      },
    };
  }
  return creator ? { kind: 'reference', value: String(creator) } : { kind: 'none' };
};

export const toCommentRow = (comment: CommentDocument): PageCommentRow => {
  const obj = comment.toObject() as { creator?: unknown };
  return {
    id: comment._id.toString(),
    pageId: comment.page.toString(),
    revisionId: comment.revision.toString(),
    creator: toCreatorRow(obj.creator),
    comment: comment.comment,
    ...(typeof comment.commentPosition === 'number' ? { commentPosition: comment.commentPosition } : {}),
    createdAt: comment.createdAt,
  };
};

export const createMongooseCommentRepository = (comments: CommentModel): CommentRepository => ({
  listByPageId: async (pageId) => (await comments.getCommentsByPageId(new Types.ObjectId(pageId))).map(toCommentRow),
  countByCreatorId: async (creatorId) => comments.countDocuments({ creator: new Types.ObjectId(creatorId) }),
});
