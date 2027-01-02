import type { CommentRepository, PageCommentRow } from 'src/repository/comment-repository';

import { authorizeRelatedPageRead, type PageReadAuthorizer } from 'src/service/page-read-authorizer';

export type PageCommentsInput = Readonly<{ pageId: string; actorId: string }>;
export type PageCommentsResult = Readonly<{ kind: 'hidden' }> | Readonly<{ kind: 'ok'; comments: readonly PageCommentRow[] }>;
export type ListPageComments = (input: PageCommentsInput) => Promise<PageCommentsResult>;

export const createPageCommentsService =
  (deps: Readonly<{ authorizer: PageReadAuthorizer; comments: Pick<CommentRepository, 'listByPageId'> }>): ListPageComments =>
  async ({ pageId, actorId }) => {
    const gate = await authorizeRelatedPageRead(deps.authorizer, { pageId, actorId });
    if (gate.kind === 'hidden') return { kind: 'hidden' };
    return { kind: 'ok', comments: await deps.comments.listByPageId(gate.pageId) };
  };
