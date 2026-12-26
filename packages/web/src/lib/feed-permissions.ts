import type { FeedVisibility } from '@crowi/api-contract';

export type FeedActor = { id: string; admin?: boolean };
export type FeedPermissionTarget = { owner: { id: string }; visibility: FeedVisibility };

export function canEditFeed(actor: FeedActor, feed: FeedPermissionTarget): boolean {
  return actor.id === feed.owner.id;
}

export function canDeleteFeedAsOwner(actor: FeedActor, feed: FeedPermissionTarget): boolean {
  return actor.id === feed.owner.id;
}

/**
 * An administrator may delete someone else's feed that they can see and that is not private; the owner deletes their
 * own as the owner. Whether a restricted feed includes the administrator is the server's to decide.
 */
export function canDeleteFeedAsAdmin(actor: FeedActor, feed: FeedPermissionTarget): boolean {
  return actor.admin === true && feed.visibility !== 'private' && feed.owner.id !== actor.id;
}
