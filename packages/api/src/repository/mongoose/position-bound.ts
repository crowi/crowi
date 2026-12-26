import { Types } from 'mongoose';

import type { FeedPosition } from 'src/service/feed-cursor';

/**
 * The bound of RFC-0027 §5.3 over `(updatedAt desc, _id desc)`. `$lt` / `$gt` never match null or missing, so the
 * undated tail is named explicitly (`updatedAt: null` matches both).
 */
export const positionBoundFilter = (position: FeedPosition, direction: 'older' | 'newer'): Record<string, unknown> => {
  const id = new Types.ObjectId(position.id);
  const at = position.updatedAt;
  if (direction === 'older') {
    if (at === null) return { updatedAt: null, _id: { $lt: id } };
    return { $or: [{ updatedAt: { $lt: at } }, { updatedAt: at, _id: { $lt: id } }, { updatedAt: null }] };
  }
  if (at === null) return { $or: [{ updatedAt: { $ne: null } }, { updatedAt: null, _id: { $gt: id } }] };
  return { $or: [{ updatedAt: { $gt: at } }, { updatedAt: at, _id: { $gt: id } }] };
};
