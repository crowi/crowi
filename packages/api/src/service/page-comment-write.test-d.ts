import type { ActivityReference, PageCommentActivitySubject } from 'src/repository/activity-repository';
import type { CommentDeleteCandidate, CommentPostInsert, CommentWriteReference, PageCommentRow, RemovedComment } from 'src/repository/comment-repository';
import type { CommentPageSnapshot } from 'src/repository/page-repository';
import type { AuthorizePageComment, AuthorizePageCommentDelete, CommentRemovalLevel, PageCommentDeleteScope } from 'src/service/page-comment-authorizer';
import type {
  AddPageComment,
  AddPageCommentInput,
  AddPageCommentResult,
  CommentDeleteEffects,
  CommentPostEffects,
  DeletePageComment,
  DeletePageCommentInput,
  DeletePageCommentResult,
} from 'src/service/page-comment-write';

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

export const plainDeleteInput: DeletePageCommentInput = { pageId: 'a', commentId: 'b', actorId: 'c' };
// @ts-expect-error the comment id is required
export const deleteWithoutComment: DeletePageCommentInput = { pageId: 'a', actorId: 'c' };

export const plainDeleteScope: PageCommentDeleteScope = { kind: 'allowed', pageId: 'a', purpose: 'comment-delete' };
// @ts-expect-error a scope is for a removal only
export const readScope: PageCommentDeleteScope = { kind: 'allowed', pageId: 'a', purpose: 'relation-write' };

export const plainDeleteCandidate: CommentDeleteCandidate = { id: 'a', creatorId: null };
export const plainCommentActivitySubject: PageCommentActivitySubject = { commentId: 'a', pageId: undefined, creatorId: null };
export const plainRemovedComment: RemovedComment = { reference: plainReference, subject: plainCommentActivitySubject };
export const plainDeleteOutcome: DeletePageCommentResult[] = [{ kind: 'ok' }, { kind: 'hidden' }, { kind: 'forbidden' }];
// @ts-expect-error an outcome is one of ok, hidden and forbidden
export const unknownOutcome: DeletePageCommentResult = { kind: 'gone' };

export const level: CommentRemovalLevel = 'manage';
export const deleteComment = (service: DeletePageComment) => service(plainDeleteInput);
export const authorizeDelete = (authorizer: AuthorizePageCommentDelete) => authorizer.authorizeRemoval(plainDeleteScope, level);

export const deleteEffects: CommentDeleteEffects = {
  startCommentCount: (reference: CommentWriteReference) => void reference,
  trackCommentActivityRemoval: (job: () => Promise<void>) => void job,
  emitRemovedActivity: (activity: ActivityReference) => void activity,
  emitCommentRemoved: (reference: CommentWriteReference) => void reference,
};
