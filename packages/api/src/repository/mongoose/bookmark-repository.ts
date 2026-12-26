import { Types } from 'mongoose';

import type { BookmarkDocument, BookmarkModel } from 'src/models/bookmark';
import type { PageDocument } from 'src/models/page';
import { PAGE_LIST_PAGE_SELECT, PAGE_LIST_REVISION_SELECT } from 'src/util/page-list-projection';
import { toPageListRowSource } from 'src/util/page-response';
import { toBookmarkListMetadata } from 'src/util/ts-rest-helpers';

import type { BookmarkCandidate, BookmarkRepository } from '../bookmark-repository';

/** Joins the hono-level candidate authorizer with completion, for one request: a record is found only by the very candidate object locate returned. */
export type MongooseBookmarkCandidateStorage = Readonly<{
  getPage: (candidate: BookmarkCandidate) => PageDocument;
  markAuthorized: (candidate: BookmarkCandidate) => void;
}>;

type CandidateRecord = { bookmark: BookmarkDocument; page: PageDocument; authorized: boolean };

export const createMongooseBookmarkRepository = (bookmarks: BookmarkModel): BookmarkRepository & { candidateStorage: MongooseBookmarkCandidateStorage } => {
  const records = new WeakMap<BookmarkCandidate, CandidateRecord>();
  const recordOf = (candidate: BookmarkCandidate): CandidateRecord => {
    const record = records.get(candidate);
    if (!record) throw new Error('Unknown bookmark candidate');
    return record;
  };

  const candidateStorage: MongooseBookmarkCandidateStorage = {
    getPage: (candidate) => recordOf(candidate).page,
    markAuthorized: (candidate) => {
      recordOf(candidate).authorized = true;
    },
  };

  return {
    candidateStorage,
    countByUserId: async (userId) => bookmarks.countDocuments({ user: new Types.ObjectId(userId) }).exec(),
    locateWindowByUser: async ({ ownerId, window }) => {
      const stored = await bookmarks
        .find({ user: new Types.ObjectId(ownerId) })
        .sort({ createdAt: -1 })
        .skip(window.offset || 0)
        .limit(window.limit || 50)
        .exec();
      if (stored.length === 0) return [];

      const populated = await bookmarks.populate(stored, {
        path: 'page',
        select: PAGE_LIST_PAGE_SELECT,
        // Creator and lastUpdateUser come with the revision so the page row's avatar resolves.
        populate: [
          { path: 'revision', model: 'Revision', select: PAGE_LIST_REVISION_SELECT, populate: { path: 'author', model: 'User' } },
          { path: 'creator', model: 'User' },
          { path: 'lastUpdateUser', model: 'User' },
        ],
      });

      return populated.flatMap((bookmark) => {
        if (bookmark.page == null) return [];
        // The populate above resolved this Page; a bare reference here would break the contract, so it fails instead of being listed.
        if (bookmark.page instanceof Types.ObjectId) throw new Error('a bookmark Page was not populated');
        const page = bookmark.page;
        const candidate: BookmarkCandidate = { pageId: String(page._id) };
        records.set(candidate, { bookmark, page, authorized: false });
        return [candidate];
      });
    },
    completeReadable: async (authorized) =>
      authorized.flatMap((candidate) => {
        const record = recordOf(candidate);
        if (!record.authorized || !record.page.isPublic()) return [];
        return [{ ...toBookmarkListMetadata(record.bookmark.toObject()), page: toPageListRowSource(record.page) }];
      }),
  };
};
