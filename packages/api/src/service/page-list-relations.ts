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
 * The like count, seen-user count and the actor's own like of each page, in a fixed three reads however many pages
 * there are. Every read starts before the first await. A page with no entry has none (0, 0, not liked); with no
 * actor the own-like read is skipped and nothing is liked; with no pages nothing is read.
 */
export async function readPageRelationCounts(
  deps: PageListRelationDependencies,
  pageIds: readonly string[],
  actorId: string | null,
): Promise<(pageId: string) => PageListRelationCounts> {
  if (pageIds.length === 0) return () => ({ likerCount: 0, seenUsersCount: 0, isLiked: false });
  const ids = [...new Set(pageIds)];
  const [likeCounts, seenCounts, likedIds] = await Promise.all([
    deps.likes.countByPageIds(ids),
    deps.seen.countByPageIds(ids),
    actorId === null ? Promise.resolve<ReadonlySet<string>>(new Set()) : deps.likes.findLikedPageIds(ids, actorId),
  ]);
  return (pageId) => ({ likerCount: likeCounts.get(pageId) ?? 0, seenUsersCount: seenCounts.get(pageId) ?? 0, isLiked: likedIds.has(pageId) });
}

/**
 * Adds each row's like count, seen-user count and the actor's own like (see `readPageRelationCounts`). Input order
 * and rows sharing an id are kept.
 */
export async function enrichPageListRows(
  deps: PageListRelationDependencies,
  rows: readonly PageListRowSource[],
  actorId: string,
): Promise<readonly EnrichedPageListRow[]> {
  if (rows.length === 0) return [];
  const relationsOf = await readPageRelationCounts(
    deps,
    rows.map((row) => row.id),
    actorId,
  );
  return rows.map((row) => ({ ...row, ...relationsOf(row.id) }));
}
