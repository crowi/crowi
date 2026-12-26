import { Types } from 'mongoose';

import type { SeenDocument, SeenModel } from 'src/models/seen';

import type { SeenRepository } from '../seen-repository';

const toSeenUserIds = (rows: readonly SeenDocument[]): readonly string[] => rows.map((row) => row.user.toString());

export const createMongooseSeenRepository = (seen: SeenModel): SeenRepository => ({
  // No read option on purpose: a GET reads from the connection's default preference.
  listUserIdsByPageId: async (pageId) => toSeenUserIds(await seen.findByPageId(new Types.ObjectId(pageId))),
  // The read-back of a write this same request just made must see that write.
  listUserIdsAfterWrite: async (pageId) => toSeenUserIds(await seen.findByPageId(new Types.ObjectId(pageId), { readPreference: 'primary' })),
  add: async (pageId, actorId) => {
    const { document, inserted } = await seen.add(new Types.ObjectId(pageId), new Types.ObjectId(actorId));
    return { inserted, rowPresent: document != null };
  },
  removeByPageId: (pageId) => seen.removeByPageId(new Types.ObjectId(pageId)),
  // The list responses count from the primary, so a view recorded just before is already included.
  countByPageIds: (pageIds) => seen.getCountsByPageIds([...pageIds], { readPreference: 'primary' }),
});
