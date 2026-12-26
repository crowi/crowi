export type Pagination = Readonly<{ prev: number | null; next: number | null; offset: number }>;
export type PaginationWindow = Readonly<{ offset: number; limit: number }>;

export const pagerFromHasNext = ({ offset, limit, hasNext }: PaginationWindow & { hasNext: boolean }): Pagination => ({
  prev: offset > 0 ? Math.max(0, offset - limit) : null,
  next: hasNext ? offset + limit : null,
  offset,
});

/** `limit=0` asks for every row, so there is no next page. */
export const pagerByTotal = ({ offset, limit, total }: PaginationWindow & { total: number }): Pagination =>
  pagerFromHasNext({ offset, limit, hasNext: limit > 0 && offset + limit < total });
