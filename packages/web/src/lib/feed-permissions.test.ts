import { describe, expect, it } from 'vitest';

import { canDeleteFeedAsAdmin, canDeleteFeedAsOwner, canEditFeed, type FeedActor, type FeedPermissionTarget } from './feed-permissions';

const feed = (visibility: 'private' | 'workspace'): FeedPermissionTarget => ({ owner: { id: 'owner' }, visibility });
const owner: FeedActor = { id: 'owner' };
const ownerAdmin: FeedActor = { id: 'owner', admin: true };
const admin: FeedActor = { id: 'admin', admin: true };
const member: FeedActor = { id: 'member', admin: false };

describe('feed permissions', () => {
  it.each([
    ['owner, private', owner, 'private', true, false],
    ['owner, workspace', owner, 'workspace', true, false],
    ['admin who owns it', ownerAdmin, 'workspace', true, false],
    ['admin, workspace', admin, 'workspace', false, true],
    ['admin, private', admin, 'private', false, false],
    ['member, workspace', member, 'workspace', false, false],
    ['member, private', member, 'private', false, false],
  ] as const)('%s', (_name, actor, visibility, mine, asAdmin) => {
    expect(canEditFeed(actor, feed(visibility))).toBe(mine);
    expect(canDeleteFeedAsOwner(actor, feed(visibility))).toBe(mine);
    expect(canDeleteFeedAsAdmin(actor, feed(visibility))).toBe(asAdmin);
  });
});
