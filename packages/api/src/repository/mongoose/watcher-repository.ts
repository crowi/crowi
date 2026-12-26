import { Types } from 'mongoose';

import type { WatcherModel } from 'src/models/watcher';

import type { WatcherRepository } from '../watcher-repository';

export const createMongooseWatcherRepository = (watcher: WatcherModel): WatcherRepository => ({
  // `target` is a Mixed path that is matched as an ObjectId, so both ids must be converted.
  isWatching: async ({ pageId, userId }) => {
    const row = await watcher.findByUserIdAndTargetId(new Types.ObjectId(userId), new Types.ObjectId(pageId));
    return row ? row.isWatching() : false;
  },
  setWatching: async ({ pageId, userId, watching }) => {
    await watcher.watchByPageId(new Types.ObjectId(userId), new Types.ObjectId(pageId), watching ? watcher.STATUS_WATCH : watcher.STATUS_IGNORE);
  },
});
