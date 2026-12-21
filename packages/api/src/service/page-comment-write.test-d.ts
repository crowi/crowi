import type { ActivityReference } from 'src/repository/activity-repository';
import type { CommentPostInsert, CommentWriteReference, PageCommentRow } from 'src/repository/comment-repository';
import type { CommentPageSnapshot } from 'src/repository/page-repository';
import type { AuthorizePageComment } from 'src/service/page-comment-authorizer';
import type { AddPageComment, AddPageCommentInput, AddPageCommentResult, CommentPostEffects } from 'src/service/page-comment-write';

export const plainCommentInput: AddPageCommentInput = { pageId: 'a', revisionId: 'b', actorId: 'c', comment: 'x', commentPosition: -1 };

// @ts-expect-error the position is required by the service
export const inputWithoutPosition: AddPageCommentInput = { pageId: 'a', revisionId: 'b', actorId: 'c', comment: 'x' };

export const plainOutcome: AddPageCommentResult[] = [{ kind: 'hidden' }, { kind: 'ok', row: {} as PageCommentRow, newlyWatching: false }];

// @ts-expect-error an ok outcome carries a row
export const okWithoutRow: AddPageCommentResult = { kind: 'ok', newlyWatching: false };

export const plainReference: CommentWriteReference = { id: 'a' };
export const plainSnapshot: CommentPageSnapshot = { status: undefined, path: '/p' };

// @ts-expect-error a reference is an id only: no document rides along
export const documentReference: CommentWriteReference = { id: 'a', document: {} };

export const insert: CommentPostInsert = { pageId: 'a', revisionId: 'b', actorId: 'c', comment: 'x', commentPosition: 0 };

export const addComment = (service: AddPageComment) => service(plainCommentInput);

export const authorize = (authorizer: AuthorizePageComment) => authorizer({ pageId: 'a', revisionId: 'b', actorId: 'c' });

export const effects: CommentPostEffects = {
  startCommentCount: (reference: CommentWriteReference) => void reference,
  trackCommentActivity: (job: () => Promise<void>) => void job,
  startWatcherFanOut: (activity: ActivityReference) => void activity,
  emitCommentAdded: (reference: CommentWriteReference) => void reference,
};
