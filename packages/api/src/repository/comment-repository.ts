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
}>;
