import { pagerByFullPage, pagerByTotal, pagerFromHasNext } from './pagination';

type Row = {
  offset: number;
  limit: number;
  length: number;
  total: number;
  hasNext: boolean;
  prev: number | null;
  full: number | null;
  byTotal: number | null;
  fromHasNext: number | null;
};

const rows: Row[] = [
  { offset: 0, limit: 10, length: 0, total: 0, hasNext: false, prev: null, full: null, byTotal: null, fromHasNext: null },
  { offset: 0, limit: 10, length: 10, total: 10, hasNext: false, prev: null, full: 10, byTotal: null, fromHasNext: null },
  { offset: 0, limit: 10, length: 10, total: 11, hasNext: true, prev: null, full: 10, byTotal: 10, fromHasNext: 10 },
  { offset: 3, limit: 10, length: 3, total: 6, hasNext: false, prev: 0, full: null, byTotal: null, fromHasNext: null },
  { offset: 10, limit: 10, length: 0, total: 10, hasNext: false, prev: 0, full: null, byTotal: null, fromHasNext: null },
  { offset: 20, limit: 10, length: 10, total: 30, hasNext: false, prev: 10, full: 30, byTotal: null, fromHasNext: null },
  { offset: 0, limit: 0, length: 0, total: 0, hasNext: false, prev: null, full: 0, byTotal: null, fromHasNext: null },
  { offset: 20, limit: 10, length: 0, total: 4, hasNext: false, prev: 10, full: null, byTotal: null, fromHasNext: null },
];

describe('pagination', () => {
  it.each(rows)('computes the three entrances for offset=$offset limit=$limit length=$length total=$total hasNext=$hasNext', (r) => {
    expect(pagerByFullPage({ offset: r.offset, limit: r.limit, length: r.length })).toEqual({ prev: r.prev, next: r.full, offset: r.offset });
    expect(pagerByTotal({ offset: r.offset, limit: r.limit, total: r.total })).toEqual({ prev: r.prev, next: r.byTotal, offset: r.offset });
    expect(pagerFromHasNext({ offset: r.offset, limit: r.limit, hasNext: r.hasNext })).toEqual({
      prev: r.prev,
      next: r.fromHasNext,
      offset: r.offset,
    });
  });
});
