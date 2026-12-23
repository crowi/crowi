import type { FeedVisibility } from '@crowi/api-contract';

export type FeedActor = { id: string; admin?: boolean };
export type FeedPermissionTarget = { owner: { id: string }; visibility: FeedVisibility };

export function canEditFeed(actor: FeedActor, feed: FeedPermissionTarget): boolean {
  return actor.id === feed.owner.id;
}

export function canDeleteFeedAsOwner(actor: FeedActor, feed: FeedPermissionTarget): boolean {
  return actor.id === feed.owner.id;
}

/** An administrator may only delete someone else's workspace feed; the owner deletes their own as the owner. */
export function canDeleteFeedAsAdmin(actor: FeedActor, feed: FeedPermissionTarget): boolean {
  return actor.admin === true && feed.visibility === 'workspace' && feed.owner.id !== actor.id;
}
