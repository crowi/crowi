import type { CommentPageSnapshot } from 'src/repository/page-repository';

/**
 * Decides whether the actor may comment on the Page at a Revision the Page's snapshot can reach. Every refusal is the
 * same `hidden`; `snapshot` is the Page state the decision was made against, for the write to compare with later.
 */
export type AuthorizePageComment = (
  input: Readonly<{ pageId: string; revisionId: string; actorId: string }>,
) => Promise<{ kind: 'hidden' } | { kind: 'allowed'; pageId: string; revisionId: string; snapshot: CommentPageSnapshot }>;

/** What the Page read allowed a comment removal under; only the authorizer that issued one can decide on it. */
export type PageCommentDeleteScope = Readonly<{ kind: 'allowed'; pageId: string; purpose: 'comment-delete' }>;
/** Removing your own comment needs `comment` on the Page; removing anyone else's needs `manage`. */
export type CommentRemovalLevel = 'comment' | 'manage';
export type CommentRemovalDecision = 'allow' | 'hidden' | 'forbidden';

/** Two steps on one Page snapshot: whether the actor can read the Page, then whether they may remove the Comment at `level`. */
export type AuthorizePageCommentDelete = Readonly<{
  read: (input: Readonly<{ pageId: string; actorId: string }>) => Promise<{ kind: 'hidden' } | PageCommentDeleteScope>;
  authorizeRemoval: (scope: PageCommentDeleteScope, level: CommentRemovalLevel) => Promise<CommentRemovalDecision>;
}>;
