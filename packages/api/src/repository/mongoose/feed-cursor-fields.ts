import { Types } from 'mongoose';

import type { FeedPosition } from 'src/service/feed-cursor';

/** The two columns a stored delivery cursor is kept in. */
export const cursorFields = (cursor: FeedPosition | null) => ({
  cursorUpdatedAt: cursor?.updatedAt ?? null,
  cursorId: cursor ? new Types.ObjectId(cursor.id) : null,
});

export const cursorOf = (row: Readonly<{ cursorUpdatedAt?: Date | null; cursorId?: Types.ObjectId | null }>): FeedPosition | null =>
  row.cursorId ? { updatedAt: row.cursorUpdatedAt ?? null, id: row.cursorId.toHexString() } : null;
