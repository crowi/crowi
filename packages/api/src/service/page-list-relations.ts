import type { LikeRepository } from 'src/repository/like-repository';
import type { PageListRowSource } from 'src/repository/page-repository';
import type { SeenRepository } from 'src/repository/seen-repository';

export type PageListRelationCounts = Readonly<{ likerCount: number; seenUsersCount: number; isLiked: boolean }>;
export type EnrichedPageListRow = PageListRowSource & PageListRelationCounts;

export type PageListRelationDependencies = Readonly<{
  likes: Pick<LikeRepository, 'countByPageIds' | 'findLikedPageIds'>;
  seen: Pick<SeenRepository, 'countByPageIds'>;
}>;

/**
 * Adds each row's like count, seen-user count and the actor's own like in a fixed three reads, however many rows
 * there are. A page with no entry has none (0, 0, not liked). Input order and rows sharing an id are kept.
 */
export async function enrichPageListRows(
  deps: PageListRelationDependencies,
  rows: readonly PageListRowSource[],
  actorId: string,
): Promise<readonly EnrichedPageListRow[]> {
  if (rows.length === 0) return [];
  const ids = [...new Set(rows.map((row) => row.id))];
  const [likeCounts, seenCounts, likedIds] = await Promise.all([
    deps.likes.countByPageIds(ids),
    deps.seen.countByPageIds(ids),
    deps.likes.findLikedPageIds(ids, actorId),
  ]);
  return rows.map((row) => ({
    ...row,
    likerCount: likeCounts.get(row.id) ?? 0,
    seenUsersCount: seenCounts.get(row.id) ?? 0,
    isLiked: likedIds.has(row.id),
  }));
}
