import Crowi from 'src/crowi';
import { Types, Document, Model, Schema, model } from 'mongoose';
import { PAGE_LIST_PAGE_SELECT, PAGE_LIST_REVISION_SELECT } from 'src/util/page-list-projection';
import Debug from 'debug';
import type { PageDocument } from './page';
import { UserDocument } from './user';

export interface BookmarkDocument extends Document {
  _id: Types.ObjectId;
  page: Types.ObjectId | PageDocument;
  user: Types.ObjectId | any;
  createdAt: Date;
}
export interface BookmarkModel extends Model<BookmarkDocument> {
  populatePage(bookmarks: BookmarkDocument[], requestUser: Pick<UserDocument, '_id'>, opts?: { publicOnly?: boolean }): Promise<BookmarkDocument[]>;
  findByPageIdAndUserId(pageId: Types.ObjectId, userId: Types.ObjectId): Promise<BookmarkDocument | null>;
  findByUserId(
    userId: Types.ObjectId,
    option: { limit?: number; offset?: number },
    requestUser: Pick<UserDocument, '_id'>,
  ): Promise<{
    meta: { total: number; limit: number; offset: number };
    data: BookmarkDocument[];
  }>;
  countByPageId(pageId: Types.ObjectId): Promise<number>;
  getCountsByPageIds(pageIds: Types.ObjectId[]): Promise<Map<string, number>>;
  findByUser(user: any, option: any): Promise<BookmarkDocument[]>;
  add(page: any, user: any): Promise<BookmarkDocument>;
  removeBookmarksByPageId(pageId: Types.ObjectId): any;
  removeBookmark(page: any, user: any): any;
}

export default (crowi: Crowi) => {
  const debug = Debug('crowi:models:Bookmark');
  const BookmarkEvent = crowi.event('Bookmark');

  const BookmarkSchema = new Schema<BookmarkDocument, BookmarkModel>({
    page: { type: Schema.Types.ObjectId, ref: 'Page', index: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    createdAt: { type: Date, default: Date.now },
  });
  BookmarkSchema.index({ page: 1, user: 1 }, { unique: true });
  BookmarkSchema.index({ user: 1, createdAt: -1 });

  /**
   * Populate each bookmark's Page and keep only the bookmarks whose Page `requestUser` may read — every status a
   * reader can reach (trash included), a foreign draft and a redirect stub never. A bookmark whose Page is gone is
   * dropped before anything is decided. `publicOnly` further keeps public Pages only.
   */
  BookmarkSchema.statics.populatePage = async function (
    bookmarks: BookmarkDocument[],
    requestUser: Pick<UserDocument, '_id'>,
    opts: { publicOnly?: boolean } = {},
  ) {
    const populatedBookmarks = await Bookmark.populate(bookmarks, {
      path: 'page',
      select: PAGE_LIST_PAGE_SELECT,
      // Populate creator / lastUpdateUser alongside the revision so the
      // page-row avatar resolves (mirrors the /pages/list listing); without
      // them the bookmark list renders an empty placeholder ring.
      populate: [
        { path: 'revision', model: 'Revision', select: PAGE_LIST_REVISION_SELECT, populate: { path: 'author', model: 'User' } },
        { path: 'creator', model: 'User' },
        { path: 'lastUpdateUser', model: 'User' },
      ],
    });

    const withPage = populatedBookmarks.filter((bookmark) => bookmark.page != null);
    const pages = withPage.map((bookmark) => bookmark.page as PageDocument);
    if (pages.length === 0) return [];

    // Loaded on use: the authorization service reads Page rows through the Page model, which this model sits beside.
    const { authorizePagesRead } = await import('src/service/page-authorization-read');
    const decisions = await authorizePagesRead(crowi, pages, requestUser._id, 'read', { lifecycle: 'any' });
    return withPage.filter((bookmark) => {
      const page = bookmark.page as PageDocument;
      if (decisions.get(String(page._id)) !== 'allow') return false;
      return !opts.publicOnly || page.isPublic();
    });
  };

  // Bookmark チェック用
  BookmarkSchema.statics.findByPageIdAndUserId = function (pageId, userId) {
    return Bookmark.findOne({ page: pageId, user: userId }).exec();
  };

  /**
   * One page of a user's bookmarks, as seen by `requestUser`: public Pages the requester may read. `total` counts
   * the stored bookmark rows, not the readable ones — paging runs over the rows, and a page of results may come
   * back shorter than `limit`.
   *
   * Kept for plugins that call it through the declared Bookmark model. Core's own lists (the profile, the user's and
   * my bookmark lists) read through the Bookmark repository and the bookmark list service instead.
   */
  BookmarkSchema.statics.findByUserId = async function (userId, option: { limit?: number; offset?: number }, requestUser: Pick<UserDocument, '_id'>) {
    const limit = option.limit || 50;
    const offset = option.offset || 0;

    const finder = Bookmark.find({ user: userId })
      .sort({ createdAt: -1 })
      .skip(offset)
      .limit(limit)
      .exec()
      .then((bookmarks) => Bookmark.populatePage(bookmarks, requestUser, { publicOnly: true }));

    const counter = Bookmark.countDocuments({ user: userId }).exec();

    const [bookmarks, count] = await Promise.all([finder, counter]);

    return {
      meta: {
        total: count,
        limit: limit,
        offset: offset,
      },
      data: bookmarks,
    };
  };

  // Bookmark count
  BookmarkSchema.statics.countByPageId = async function (pageId) {
    const count = await Bookmark.countDocuments({ page: pageId });

    return count;
  };

  /**
   * Bulk-fetch bookmark counts for many pages in a single Mongo aggregate.
   * Avoids the N+1 round-trip pattern that callers fall into when they
   * call `countByPageId` once per page (e.g. search hit lists). Pages
   * with zero bookmarks are absent from the returned map; callers should
   * default to 0.
   */
  BookmarkSchema.statics.getCountsByPageIds = async function (pageIds: Types.ObjectId[]): Promise<Map<string, number>> {
    if (pageIds.length === 0) return new Map();
    const result: Array<{ _id: Types.ObjectId; count: number }> = await Bookmark.aggregate([
      { $match: { page: { $in: pageIds } } },
      { $group: { _id: '$page', count: { $sum: 1 } } },
    ]);
    return new Map(result.map((r) => [r._id.toString(), r.count]));
  };

  BookmarkSchema.statics.findByUser = async function (user, option) {
    const requestUser: UserDocument | null = option.requestUser || null;

    const limit = option.limit || 50;
    const offset = option.offset || 0;
    const populatePage = option.populatePage || false;

    const bookmarks = await Bookmark.find({ user: user._id }).sort({ createdAt: -1 }).skip(offset).limit(limit).exec();

    if (!populatePage) {
      return bookmarks;
    }

    // Populated Pages are only ever handed out for a requester they were authorized for.
    if (!requestUser) throw new Error('Bookmark.findByUser: populatePage requires requestUser');
    return Bookmark.populatePage(bookmarks, requestUser);
  };

  BookmarkSchema.statics.add = async function (page, user) {
    const newBookmark = new (Bookmark as any)({ page, user, createdAt: Date.now() });

    try {
      const Bookmark = await newBookmark.save();
      BookmarkEvent.emit('create', page._id);
      return Bookmark;
    } catch (err: any) {
      if (err.code === 11000) {
        // duplicate key (dummy response of new object)
        return newBookmark;
      }
      debug('Bookmark.save failed', err);
      throw err;
    }
  };

  BookmarkSchema.statics.removeBookmarksByPageId = async function (pageId) {
    try {
      const data = await Bookmark.deleteMany({ page: pageId });
      BookmarkEvent.emit('delete', pageId);
      return data;
    } catch (err) {
      debug('Bookmark.remove failed (removeBookmarkByPage)', err);
      throw err;
    }
  };

  BookmarkSchema.statics.removeBookmark = async function (page, user) {
    try {
      const data = await Bookmark.findOneAndDelete({ page, user });
      BookmarkEvent.emit('delete', page);
      return data;
    } catch (err) {
      debug('Bookmark.findOneAndDelete failed', err);
      throw err;
    }
  };

  const Bookmark = model<BookmarkDocument, BookmarkModel>('Bookmark', BookmarkSchema);

  return Bookmark;
};
