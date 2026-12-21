import { Types } from 'mongoose';

import type { CommentDocument, CommentModel } from 'src/models/comment';
import { isDeletedUserStatus, isPopulatedUser, isPopulatedUserRef, type PopulatedUserRef, toStringId } from 'src/util/ts-rest-helpers';

import type { CommentCreatorRow, CommentRepository, CommentWriteReference, PageCommentRow } from '../comment-repository';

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

/** Joins the references this repository hands out with the Documents they stand for, so a later step works on the same Document. */
export type MongooseCommentStorage = Readonly<{
  issue: (document: CommentDocument) => CommentWriteReference;
  get: (reference: CommentWriteReference) => CommentDocument;
}>;

export const createMongooseCommentRepository = (comments: CommentModel): CommentRepository & { commentStorage: MongooseCommentStorage } => {
  const documents = new WeakMap<CommentWriteReference, CommentDocument>();
  const commentStorage: MongooseCommentStorage = {
    issue: (document) => {
      const reference: CommentWriteReference = Object.freeze({ id: document._id.toHexString() });
      documents.set(reference, document);
      return reference;
    },
    get: (reference) => {
      const document = documents.get(reference);
      if (!document) throw new Error('Unknown comment reference');
      return document;
    },
  };

  return {
    commentStorage,
    listByPageId: async (pageId) => (await comments.getCommentsByPageId(new Types.ObjectId(pageId))).map(toCommentRow),
    countByCreatorId: async (creatorId) => comments.countDocuments({ creator: new Types.ObjectId(creatorId) }),
    insertForPost: async ({ pageId, revisionId, actorId, comment, commentPosition }) => {
      const document = new comments({
        page: new Types.ObjectId(pageId),
        creator: new Types.ObjectId(actorId),
        revision: new Types.ObjectId(revisionId),
        comment,
        commentPosition,
      });
      // The service starts the count, Activity and event itself once the page state is confirmed; the save hooks stand down for this save only.
      document.$locals.skipServiceCommentPostEffects = true;
      try {
        await document.save();
      } finally {
        delete document.$locals.skipServiceCommentPostEffects;
      }
      return commentStorage.issue(document);
    },
    discardPost: async (reference) => {
      await comments.deleteOne({ _id: commentStorage.get(reference)._id }).exec();
    },
    populatePostCreator: async (reference) => {
      await commentStorage.get(reference).populate('creator');
    },
    readPostRow: (reference) => toCommentRow(commentStorage.get(reference)),
    findForDelete: async (pageId, commentId) => {
      const found = await comments.findOne({ _id: new Types.ObjectId(commentId), page: new Types.ObjectId(pageId) }).exec();
      if (!found) return null;
      return { id: found._id.toHexString(), creatorId: found.creator != null ? String(found.creator) : null };
    },
    removeForDelete: async (commentId) => {
      const removed = await comments.removeCommentForService(new Types.ObjectId(commentId));
      if (!removed) return null;
      return {
        reference: commentStorage.issue(removed),
        subject: {
          commentId: removed._id.toHexString(),
          pageId: removed.page == null ? removed.page : String(removed.page),
          creatorId: removed.creator == null ? removed.creator : String(removed.creator),
        },
      };
    },
  };
};
