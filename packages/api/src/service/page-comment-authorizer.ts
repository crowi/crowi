import type { CommentPageSnapshot } from 'src/repository/page-repository';

/**
 * Decides whether the actor may comment on the Page at a Revision the Page's snapshot can reach. Every refusal is the
 * same `hidden`; `snapshot` is the Page state the decision was made against, for the write to compare with later.
 */
export type AuthorizePageComment = (
  input: Readonly<{ pageId: string; revisionId: string; actorId: string }>,
) => Promise<{ kind: 'hidden' } | { kind: 'allowed'; pageId: string; revisionId: string; snapshot: CommentPageSnapshot }>;
