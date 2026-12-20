export type CommentCreatorProfile = Readonly<{
  id: string;
  username?: string | null;
  name?: string | null;
  email?: string | null;
  image?: string | null;
  createdAt?: Date | string | null;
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
  createdAt?: Date | string | null;
}>;

export type CommentRepository = Readonly<{
  /** Every comment of the page, newest `createdAt` first (the order of equal times is undefined). */
  listByPageId: (pageId: string) => Promise<readonly PageCommentRow[]>;
  /** How many comments `creatorId` wrote, on any Page. */
  countByCreatorId: (creatorId: string) => Promise<number>;
}>;
