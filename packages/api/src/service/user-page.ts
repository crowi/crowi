import type { BookmarkListMetadata, BookmarkRepository } from 'src/repository/bookmark-repository';
import type { CommentRepository } from 'src/repository/comment-repository';
import type { LikeRepository } from 'src/repository/like-repository';
import type { PageRepository } from 'src/repository/page-repository';
import type { UserProfileRow, UserRepository } from 'src/repository/user-repository';
import type { LegacyProfileBookmarkReader } from 'src/service/legacy-profile-bookmark-reader';
import { issuePageListScope, type PageListReadAuthorizer } from 'src/service/page-list-read-authorizer';
import { type EnrichedPageListRow, enrichPageListRows, type PageListRelationDependencies } from 'src/service/page-list-relations';
import { isViewableUserStatus } from 'src/service/user-profile-status';

export type UserPageInput = Readonly<{ username: string; actorId: string }>;

export type UserPageResult =
  | Readonly<{ kind: 'user-not-found' }>
  | Readonly<{
      kind: 'ok';
      user: UserProfileRow;
      createdPagesCount: number;
      bookmarksCount: number;
      likesCount: number;
      commentsCount: number;
      recentPages: readonly EnrichedPageListRow[];
      recentBookmarks: readonly (BookmarkListMetadata & { page: EnrichedPageListRow })[];
    }>;

export type GetUserPage = (input: UserPageInput) => Promise<UserPageResult>;

export type UserPageDependencies = PageListRelationDependencies &
  Readonly<{
    users: Pick<UserRepository, 'findByUsername'>;
    authorizer: PageListReadAuthorizer;
    pages: Pick<PageRepository, 'listByCreator'>;
    bookmarks: Pick<BookmarkRepository, 'countByUserId'>;
    likes: Pick<LikeRepository, 'countByUserId' | 'countByPageIds' | 'findLikedPageIds'>;
    comments: Pick<CommentRepository, 'countByCreatorId'>;
    recentBookmarks: LegacyProfileBookmarkReader;
  }>;

const RECENT_WINDOW = { limit: 10, offset: 0 } as const;

/**
 * A profile: the user, what they have created, bookmarked, liked and commented (all their own activity, counted
 * whoever looks), and their newest pages and bookmarks as the viewer may read them. Both recent lists are enriched in
 * one batch of relation reads, so a Page in both is read once.
 */
export const createUserPageService =
  (deps: UserPageDependencies): GetUserPage =>
  async ({ username, actorId }) => {
    const target = await deps.users.findByUsername(username);
    if (!target || !isViewableUserStatus(target.status)) return { kind: 'user-not-found' };

    const scope = await issuePageListScope(deps.authorizer, { actorId, lifecycle: 'live' });
    const [created, bookmarksCount, likesCount, commentsCount] = await Promise.all([
      deps.pages.listByCreator(target.id, scope, RECENT_WINDOW),
      deps.bookmarks.countByUserId(target.id),
      deps.likes.countByUserId(target.id),
      deps.comments.countByCreatorId(target.id),
    ]);

    const bookmarked = await deps.recentBookmarks({ ownerId: target.id, actorId, window: RECENT_WINDOW });
    const enriched = await enrichPageListRows(deps, [...created.rows, ...bookmarked.map(({ page }) => page)], actorId);
    // A Page in both lists keeps one entry here (the last): each bookmark is matched to its Page by id, never by position.
    const enrichedById = new Map(enriched.map((row) => [row.id, row]));
    const recentBookmarks = bookmarked.flatMap(({ page, ...metadata }) => {
      const row = enrichedById.get(page.id);
      return row ? [{ ...metadata, page: row }] : [];
    });
    return {
      kind: 'ok',
      user: target,
      createdPagesCount: created.total,
      bookmarksCount,
      likesCount,
      commentsCount,
      recentPages: enriched.slice(0, created.rows.length),
      recentBookmarks,
    };
  };
