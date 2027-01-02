import { pagerByTotal, pagerFromHasNext } from './pagination';

type Row = {
  offset: number;
  limit: number;
  total: number;
  hasNext: boolean;
  prev: number | null;
  byTotal: number | null;
  fromHasNext: number | null;
};

const rows: Row[] = [
  { offset: 0, limit: 10, total: 0, hasNext: false, prev: null, byTotal: null, fromHasNext: null },
  { offset: 0, limit: 10, total: 10, hasNext: false, prev: null, byTotal: null, fromHasNext: null },
  { offset: 0, limit: 10, total: 11, hasNext: true, prev: null, byTotal: 10, fromHasNext: 10 },
  { offset: 3, limit: 10, total: 6, hasNext: false, prev: 0, byTotal: null, fromHasNext: null },
  { offset: 10, limit: 10, total: 10, hasNext: false, prev: 0, byTotal: null, fromHasNext: null },
  { offset: 20, limit: 10, total: 30, hasNext: false, prev: 10, byTotal: null, fromHasNext: null },
  { offset: 0, limit: 0, total: 3, hasNext: false, prev: null, byTotal: null, fromHasNext: null },
  { offset: 0, limit: 0, total: 0, hasNext: false, prev: null, byTotal: null, fromHasNext: null },
  { offset: 20, limit: 10, total: 4, hasNext: false, prev: 10, byTotal: null, fromHasNext: null },
];

describe('pagination', () => {
  it.each(rows)('computes both entrances for offset=$offset limit=$limit total=$total hasNext=$hasNext', (r) => {
    expect(pagerByTotal({ offset: r.offset, limit: r.limit, total: r.total })).toEqual({ prev: r.prev, next: r.byTotal, offset: r.offset });
    expect(pagerFromHasNext({ offset: r.offset, limit: r.limit, hasNext: r.hasNext })).toEqual({
      prev: r.prev,
      next: r.fromHasNext,
      offset: r.offset,
    });
  });
});
