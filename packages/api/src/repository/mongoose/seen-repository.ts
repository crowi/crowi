import { Types } from 'mongoose';

import type { SeenModel } from 'src/models/seen';

import type { SeenRepository } from '../seen-repository';

export const createMongooseSeenRepository = (seen: SeenModel): SeenRepository => ({
  // No read option on purpose: a GET reads from the connection's default preference.
  listUserIdsByPageId: async (pageId) => (await seen.findByPageId(new Types.ObjectId(pageId))).map((row) => row.user.toString()),
  // The list responses count from the primary, so a view recorded just before is already included.
  countByPageIds: (pageIds) => seen.getCountsByPageIds([...pageIds], { readPreference: 'primary' }),
});
