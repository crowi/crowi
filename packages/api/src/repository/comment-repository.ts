import type { PageCommentActivitySubject } from 'src/repository/activity-repository';

export type CommentCreatorProfile = Readonly<{
  id: string;
  username?: string | null;
  name?: string | null;
  email?: string | null;
  image?: string | null;
  createdAt?: unknown;
  status?: number;
}>;

export type CommentCreatorRow =
  | Readonly<{ kind: 'user'; user: CommentCreatorProfile }>
  | Readonly<{ kind: 'reference'; value: string }>
  | Readonly<{ kind: 'none' }>;

export type PageCommentRow = Readonly<{
  id: string;
  pageId: string;
  revisionId: string;
  creator: CommentCreatorRow;
  comment: string;
  commentPosition?: number;
  /** As stored: a legacy row may hold a Date, a string, or a falsy value; the response mapper decides. */
  createdAt?: unknown;
}>;

export type CommentPostInsert = Readonly<{ pageId: string; revisionId: string; actorId: string; comment: string; commentPosition: number }>;

/**
 * A Comment this repository inserted for a post. Only the repository that returned one can read it again; a value built
 * by hand carries no Comment and is refused at run time.
 */
export type CommentWriteReference = Readonly<{ id: string }>;

/** A Comment of a page that a removal may be authorized against: its id and who wrote it (`null` when the row has no creator). */
export type CommentDeleteCandidate = Readonly<{ id: string; creatorId: string | null }>;

/** The Comment a removal took out, as the row held it just before: the reference its effects work on and the values its Activities are found by. */
export type RemovedComment = Readonly<{ reference: CommentWriteReference; subject: PageCommentActivitySubject }>;

export type CommentRepository = Readonly<{
  /** Every comment of the page, newest `createdAt` first (the order of equal times is undefined). */
  listByPageId: (pageId: string) => Promise<readonly PageCommentRow[]>;
  /** How many comments `creatorId` wrote, on any Page. */
  countByCreatorId: (creatorId: string) => Promise<number>;
  /** Inserts a new Comment without starting any of the effects a save used to start. Always a new row, even for identical content. */
  insertForPost: (input: CommentPostInsert) => Promise<CommentWriteReference>;
  /** Deletes exactly the row `insertForPost` returned `reference` for; any other row of the page stays. */
  discardPost: (reference: CommentWriteReference) => Promise<void>;
  /** Populates the creator of the inserted Comment itself; no new search is made. */
  populatePostCreator: (reference: CommentWriteReference) => Promise<void>;
  /** The inserted Comment, creator populated, as plain values. */
  readPostRow: (reference: CommentWriteReference) => PageCommentRow;
  /** The Comment `commentId` if it belongs to `pageId`; `null` for a missing Comment or one of another page. */
  findForDelete: (pageId: string, commentId: string) => Promise<CommentDeleteCandidate | null>;
  /**
   * Deletes the row `commentId` by its id alone, without starting any effect or emitting any event. `null` when the row
   * was already gone when it was read back just before the delete.
   */
  removeForDelete: (commentId: string) => Promise<RemovedComment | null>;
}>;
