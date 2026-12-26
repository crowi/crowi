import type Crowi from 'src/crowi';
import { publishUserSignal } from 'src/notifications/publish';

/** Tells the owner's open screens that a feed was updated or deleted. Best effort: it may be lost or repeated. */
export type FeedChangeSignal = (input: Readonly<{ ownerId: string; feedId: string }>) => void;

export const createFeedChangeSignal =
  (crowi: Crowi): FeedChangeSignal =>
  ({ ownerId, feedId }) =>
    publishUserSignal(crowi, ownerId, { type: 'feed-changed', feedId });
