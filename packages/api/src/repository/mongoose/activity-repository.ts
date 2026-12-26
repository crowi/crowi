import { Types } from 'mongoose';

import { type ActivityDocument, type ActivityModel, type PageCommentActivitySource, pageCommentParameters } from 'src/models/activity';
import type { CommentDocument } from 'src/models/comment';
import ActivityDefine from 'src/util/activity-define';

import type { ActivityReference, ActivityRepository } from '../activity-repository';

/** Joins the references this repository hands out with the Documents they stand for, so a later step works on the same Document. */
export type MongooseActivityStorage = Readonly<{
  get: (reference: ActivityReference) => ActivityDocument;
}>;

const pageLikeFilter = (pageId: string, actorId: string) => ({
  user: new Types.ObjectId(actorId),
  target: new Types.ObjectId(pageId),
  targetModel: ActivityDefine.MODEL_PAGE,
  action: ActivityDefine.ACTION_LIKE,
});

/** The repository's own operations that a document-holding caller (the legacy Comment save hook) needs beyond the port. */
export type MongooseActivityDocumentOperations = Readonly<{
  /** Saves the COMMENT Activity of a Comment as its stored document holds it (refs may be populated or missing), without starting the fan-out. */
  savePageCommentFromDocument: (source: Pick<CommentDocument, '_id' | 'page' | 'creator'>) => Promise<ActivityReference>;
  /** The COMMENT Activities of a Comment as its stored document holds it (refs may be populated or missing); what a legacy `remove` event carries. */
  findPageCommentActivitiesFromDocument: (source: PageCommentActivitySource) => Promise<readonly ActivityReference[]>;
}>;

export const createMongooseActivityRepository = (
  activities: ActivityModel,
): ActivityRepository & { activityStorage: MongooseActivityStorage } & MongooseActivityDocumentOperations => {
  const documents = new WeakMap<ActivityReference, ActivityDocument>();
  const activityStorage: MongooseActivityStorage = {
    get: (reference) => {
      const document = documents.get(reference);
      if (!document) throw new Error('Unknown activity reference');
      return document;
    },
  };
  const issue = (document: ActivityDocument): ActivityReference => {
    const reference: ActivityReference = Object.freeze({ id: document._id.toHexString() });
    documents.set(reference, document);
    return reference;
  };

  // The references `findPageComment*` returned: `deletePageCommentActivities` removes nothing else.
  const foundComment = new WeakSet<ActivityReference>();
  // No read preference is named: the connection's default decides, as it did for `Activity.find` in `removeByParameters`.
  const findPageCommentActivitiesFromDocument: MongooseActivityDocumentOperations['findPageCommentActivitiesFromDocument'] = async (source) =>
    (await activities.find(pageCommentParameters(source))).map((document) => {
      const reference = issue(document);
      foundComment.add(reference);
      return reference;
    });

  const savePageCommentFromDocument: MongooseActivityDocumentOperations['savePageCommentFromDocument'] = async (source) =>
    issue(await activities.createCommentForService(source));

  return {
    activityStorage,
    savePageCommentFromDocument,
    findPageCommentActivitiesFromDocument,
    findPageCommentActivities: ({ commentId, pageId, creatorId }) =>
      findPageCommentActivitiesFromDocument({
        _id: new Types.ObjectId(commentId),
        page: pageId == null ? pageId : new Types.ObjectId(pageId),
        creator: creatorId == null ? creatorId : new Types.ObjectId(creatorId),
      }),
    deletePageCommentActivities: async (found) => {
      if (found.length === 0) return;
      for (const reference of found) {
        if (!foundComment.has(reference)) throw new Error('Unknown comment activity reference');
      }
      const ids = found.map((reference) => activityStorage.get(reference)._id);
      await activities.deleteMany({ _id: { $in: ids } }).exec();
    },
    savePageComment: (pageId, actorId, commentId) =>
      savePageCommentFromDocument({ _id: new Types.ObjectId(commentId), page: new Types.ObjectId(pageId), creator: new Types.ObjectId(actorId) }),
    listPageLikeTimestamps: async (pageId, userIds) => {
      const rows = await activities
        .find({
          target: new Types.ObjectId(pageId),
          targetModel: ActivityDefine.MODEL_PAGE,
          action: ActivityDefine.ACTION_LIKE,
          user: { $in: userIds.map((id) => new Types.ObjectId(id)) },
        })
        .select('user createdAt')
        .lean();
      // Legacy rows may hold `0` or an empty string; they carry no usable time.
      return rows.map((row) => ({ userId: String(row.user), createdAt: row.createdAt ? (row.createdAt as Date) : null }));
    },
    savePageLike: async (pageId, actorId) => issue(await activities.createLikeForService(new Types.ObjectId(pageId), new Types.ObjectId(actorId))),
    // No read preference is named: the connection's default decides, as it did for `Activity.find` in `removeByParameters`.
    findPageLikes: async (pageId, actorId) => (await activities.find(pageLikeFilter(pageId, actorId))).map(issue),
    deletePageLikes: async (pageId, actorId, found) => {
      if (found.length === 0) return;
      const ids = found.map((reference) => activityStorage.get(reference)._id);
      await activities.deleteMany({ ...pageLikeFilter(pageId, actorId), _id: { $in: ids } }).exec();
    },
  };
};
