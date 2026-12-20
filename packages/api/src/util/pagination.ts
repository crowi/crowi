export type Pagination = Readonly<{ prev: number | null; next: number | null; offset: number }>;
export type PaginationWindow = Readonly<{ offset: number; limit: number }>;

export const pagerFromHasNext = ({ offset, limit, hasNext }: PaginationWindow & { hasNext: boolean }): Pagination => ({
  prev: offset > 0 ? Math.max(0, offset - limit) : null,
  next: hasNext ? offset + limit : null,
  offset,
});

export const pagerByTotal = ({ offset, limit, total }: PaginationWindow & { total: number }): Pagination =>
  pagerFromHasNext({ offset, limit, hasNext: offset + limit < total });

export const pagerByFullPage = ({ offset, limit, length }: PaginationWindow & { length: number }): Pagination =>
  pagerFromHasNext({ offset, limit, hasNext: length === limit });
