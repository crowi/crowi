import type { ActivityRepository } from 'src/repository/activity-repository';
import type { LikeRepository, LikeRow } from 'src/repository/like-repository';
import type { SeenRepository } from 'src/repository/seen-repository';
import type { UserProfileRow, UserRepository } from 'src/repository/user-repository';
import type { WatcherRepository } from 'src/repository/watcher-repository';

import { authorizeRelatedPageRead, type PageReadAuthorizer } from 'src/service/page-read-authorizer';

export type SeenUsersInput = Readonly<{ pageId: string; actorId: string; limit?: number }>;
export type SeenUsersListing = Readonly<{ users: readonly UserProfileRow[]; count: number }>;
export type SeenUsersResult = Readonly<{ kind: 'hidden' }> | (Readonly<{ kind: 'ok' }> & SeenUsersListing);
/** Builds the viewer list from already-authorized seen user ids; shared by the GET and the POST that records a view. */
export type ListSeenUsers = (input: Readonly<{ userIds: readonly string[]; limit?: number }>) => Promise<SeenUsersListing>;
export type GetSeenUsers = (input: SeenUsersInput) => Promise<SeenUsersResult>;

export const createSeenUsersLister =
  (deps: Readonly<{ users: Pick<UserRepository, 'findActiveByIds'> }>): ListSeenUsers =>
  async ({ userIds, limit }) => {
    const count = userIds.length;
    if (count === 0) return { users: [], count: 0 };
    // `limit` applies to the seen rows before inactive users are dropped, so a page can show fewer than `limit`.
    const ids = limit !== undefined ? userIds.slice(0, limit) : userIds;
    const users = await deps.users.findActiveByIds(ids);
    return { users, count };
  };

export const createSeenUsersService =
  (deps: Readonly<{ authorizer: PageReadAuthorizer; seen: Pick<SeenRepository, 'listUserIdsByPageId'>; listSeenUsers: ListSeenUsers }>): GetSeenUsers =>
  async ({ pageId, actorId, limit }) => {
    const gate = await authorizeRelatedPageRead(deps.authorizer, { pageId, actorId });
    if (gate.kind === 'hidden') return { kind: 'hidden' };
    const userIds = await deps.seen.listUserIdsByPageId(gate.pageId);
    return { kind: 'ok', ...(await deps.listSeenUsers({ userIds, limit })) };
  };

export type WatchStatusInput = Readonly<{ pageId: string; actorId: string }>;
export type WatchStatusResult = Readonly<{ kind: 'hidden' }> | Readonly<{ kind: 'ok'; watching: boolean }>;
export type GetWatchStatus = (input: WatchStatusInput) => Promise<WatchStatusResult>;

export const createWatchStatusService =
  (deps: Readonly<{ authorizer: PageReadAuthorizer; watchers: Pick<WatcherRepository, 'isWatching'> }>): GetWatchStatus =>
  async ({ pageId, actorId }) => {
    const gate = await authorizeRelatedPageRead(deps.authorizer, { pageId, actorId });
    if (gate.kind === 'hidden') return { kind: 'hidden' };
    return { kind: 'ok', watching: await deps.watchers.isWatching({ pageId: gate.pageId, userId: actorId }) };
  };

export type LikersInput = Readonly<{ pageId: string; actorId: string; limit?: number }>;
export type LikerRow = Readonly<{
  userId: string;
  username?: string | null;
  name?: string | null;
  image?: string | null;
  likedAt: Date | null;
}>;
export type LikersResult = Readonly<{ kind: 'hidden' }> | Readonly<{ kind: 'ok'; likers: readonly LikerRow[]; totalCount: number }>;
export type GetLikers = (input: LikersInput) => Promise<LikersResult>;

const idOrder = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// Newest like first, rows without a time last, equal times by ascending user id.
const compareLikers = (a: LikerRow, b: LikerRow): number => {
  if (a.likedAt && b.likedAt) {
    const left = a.likedAt.toISOString();
    const right = b.likedAt.toISOString();
    if (left !== right) return right.localeCompare(left);
    return idOrder(a.userId, b.userId);
  }
  if (a.likedAt) return -1;
  if (b.likedAt) return 1;
  return idOrder(a.userId, b.userId);
};

export const createLikersService =
  (
    deps: Readonly<{
      authorizer: PageReadAuthorizer;
      likes: Pick<LikeRepository, 'listByPageId'>;
      activities: Pick<ActivityRepository, 'listPageLikeTimestamps'>;
      users: Pick<UserRepository, 'findActiveByIds'>;
    }>,
  ): GetLikers =>
  async ({ pageId, actorId, limit }) => {
    const gate = await authorizeRelatedPageRead(deps.authorizer, { pageId, actorId });
    if (gate.kind === 'hidden') return { kind: 'hidden' };

    const rows = await deps.likes.listByPageId(gate.pageId);
    const totalCount = rows.length;
    if (totalCount === 0) return { kind: 'ok', likers: [], totalCount: 0 };

    const likedAt = new Map<string, Date | null>();
    const untimed: LikeRow[] = [];
    for (const row of rows) {
      if (row.createdAt !== null) likedAt.set(row.userId, row.createdAt);
      else untimed.push(row);
    }

    // Best effort for migrated rows with no time of their own: the newest like activity of that user.
    if (untimed.length > 0) {
      const activities = await deps.activities.listPageLikeTimestamps(
        gate.pageId,
        untimed.map((row) => row.userId),
      );
      for (const activity of activities) {
        if (activity.createdAt === null) continue;
        const existing = likedAt.get(activity.userId);
        if (!existing || activity.createdAt.getTime() > existing.getTime()) likedAt.set(activity.userId, activity.createdAt);
      }
      for (const row of untimed) {
        if (!likedAt.has(row.userId)) likedAt.set(row.userId, null);
      }
    }

    // Drop inactive users first, sort, and only then limit, so a limit never hides an active user behind an excluded one.
    const profiles = await deps.users.findActiveByIds(rows.map((row) => row.userId));
    const list: LikerRow[] = profiles.map((profile) => ({
      userId: profile.id,
      username: profile.username,
      name: profile.name,
      image: profile.image,
      likedAt: likedAt.get(profile.id) ?? null,
    }));
    list.sort(compareLikers);
    return { kind: 'ok', likers: limit !== undefined ? list.slice(0, limit) : list, totalCount };
  };
