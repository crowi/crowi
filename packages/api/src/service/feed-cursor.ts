import { FEED_CURSOR_PREFIX, type FeedCursor } from '@crowi/api-contract';

import type { PageListRowSource } from 'src/repository/page-repository';
import { isValidObjectId } from 'src/util/object-id';

/** A position in `(updatedAt desc, _id desc)` order. `updatedAt: null` is the tail of Pages without one. */
export type FeedPosition = Readonly<{ updatedAt: Date | null; id: string }>;

export class FeedCursorDecodeError extends Error {}

const PAYLOAD = new RegExp(`^${FEED_CURSOR_PREFIX}\\|(u|0|-?[1-9][0-9]{0,15})\\|([0-9a-f]{24})$`);

export function encodeFeedCursor(position: FeedPosition): FeedCursor {
  const stamp = position.updatedAt === null ? 'u' : String(position.updatedAt.getTime());
  return Buffer.from(`${FEED_CURSOR_PREFIX}|${stamp}|${position.id}`, 'utf8').toString('base64url');
}

export function decodeFeedCursor(cursor: FeedCursor): FeedPosition {
  const reject = (): never => {
    throw new FeedCursorDecodeError('is not a valid cursor');
  };
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) return reject();
  const bytes = Buffer.from(cursor, 'base64url');
  // Buffer ignores stray bits and padding, so only a canonical encoding round-trips.
  if (bytes.toString('base64url') !== cursor) return reject();
  const match = PAYLOAD.exec(bytes.toString('utf8'));
  if (!match) return reject();
  const [, stamp, id] = match;
  if (!isValidObjectId(id)) return reject();
  if (stamp === 'u') return { updatedAt: null, id };
  const updatedAt = new Date(Number(stamp));
  if (Number.isNaN(updatedAt.getTime())) return reject();
  return { updatedAt, id };
}

/** A legacy string `updatedAt` is not a position: the feed selection does not return such Pages. */
export function positionOfPageRow(row: Pick<PageListRowSource, 'id' | 'updatedAt'>): FeedPosition {
  return { updatedAt: row.updatedAt instanceof Date ? row.updatedAt : null, id: row.id };
}
