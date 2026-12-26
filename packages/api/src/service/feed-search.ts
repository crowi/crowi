import type { FeedKeywordUnavailableCode } from '@crowi/api-contract';
import type { SearchAuthorizationFilter, SearchDriver, SearchHits, SearchQueryViewer } from '@crowi/plugin-api';

import type { DatedFeedPosition, PageListRowSource, PageRepository } from 'src/repository/page-repository';
import { type FeedPosition, positionOfPageRow } from 'src/service/feed-cursor';
import { type FeedKeywordPlan, type FeedQueryPlan, keywordPathHint, updatedAtLowerBound } from 'src/service/feed-query-plan';
import type { PageListReadScope } from 'src/service/page-list-read-scope';
import { isValidObjectId } from 'src/util/object-id';

/**
 * RFC-0027 — keyword feeds. The search driver supplies candidate positions newest first; which of them are returned is
 * decided by reading the Pages themselves, so nothing the driver says about a page reaches a response.
 */

export const FEED_SEARCH_PAGE_SIZE = 200;
export const FEED_SEARCH_MAX_CALLS = 5;

// Sorts above every page id: `(upperBound, this)` is a position no page stands at.
const MAX_PAGE_ID = 'f'.repeat(24);
const MAX_DATE_MS = 8_640_000_000_000_000;

export type FeedKeywordAvailability = Readonly<{ available: true; indexLagMs: number }> | Readonly<{ available: false; reason: FeedKeywordUnavailableCode }>;

/** The search driver's view of an issued list scope, or null when the scope was refused. */
export type FeedSearchViewerResolver = (
  scope: PageListReadScope,
  username: string,
) => Readonly<{ viewer: SearchQueryViewer; authorization: SearchAuthorizationFilter }> | null;

export type KeywordFeedEvaluationInput = Readonly<{
  driver: SearchDriver;
  availability: Extract<FeedKeywordAvailability, { available: true }>;
  scope: PageListReadScope;
  viewer: SearchQueryViewer;
  authorization: SearchAuthorizationFilter;
  plan: FeedQueryPlan;
  keyword: FeedKeywordPlan;
  now: Date;
  cursor?: FeedPosition;
  since?: FeedPosition;
  limit: number;
  pages: Pick<PageRepository, 'findFeedCandidates' | 'findReadableFeedPositions'>;
}>;

export type KeywordFeedEvaluationResult = Readonly<{
  rows: readonly PageListRowSource[];
  next?: FeedPosition;
  newest?: FeedPosition;
}>;

/** The search side of an evaluation failed. Carries no query, page or driver detail. */
export class FeedKeywordUnavailableError extends Error {
  constructor() {
    super('keyword feed evaluation is unavailable');
  }
}

const UNAVAILABLE_MESSAGES: Record<FeedKeywordUnavailableCode, string> = {
  unsupported: 'The active search driver does not support keyword feeds.',
  'rebuild-required': 'Keyword feeds require a rebuilt search index. Ask an administrator to run crowi-admin rebuild search.',
  'not-configured': 'Configure the active search driver to enable keyword feeds.',
  unreachable: 'The search engine is unavailable. Try again or contact an administrator.',
};

export const feedKeywordUnavailableMessage = (reason: FeedKeywordUnavailableCode): string => UNAVAILABLE_MESSAGES[reason];

const unavailable = (reason: FeedKeywordUnavailableCode): FeedKeywordAvailability => ({ available: false, reason });

export async function getFeedKeywordAvailability(driver: SearchDriver | null | undefined): Promise<FeedKeywordAvailability> {
  if (!driver) return unavailable('not-configured');
  if (driver.supportsAuthorizationFilter !== true || !driver.capabilities) return unavailable('unsupported');
  let capabilities: Awaited<ReturnType<NonNullable<SearchDriver['capabilities']>>>;
  try {
    capabilities = await driver.capabilities();
  } catch {
    return unavailable('unreachable');
  }
  if (capabilities.timeSort !== true) {
    const reason = capabilities.timeSortUnavailableReason;
    return unavailable(reason === 'rebuild-required' || reason === 'not-configured' ? reason : 'unsupported');
  }
  const indexLagMs = capabilities.indexLagMs ?? 0;
  // A lag that is not a usable number of milliseconds breaks the driver contract.
  if (!Number.isSafeInteger(indexLagMs) || indexLagMs < 0 || indexLagMs > MAX_DATE_MS) return unavailable('unreachable');
  return { available: true, indexLagMs };
}

const compare = (a: DatedFeedPosition, b: DatedFeedPosition): number => {
  const byTime = a.updatedAt.getTime() - b.updatedAt.getTime();
  if (byTime !== 0) return byTime;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
};

const broken = (): never => {
  throw new FeedKeywordUnavailableError();
};

const readPosition = (value: unknown): DatedFeedPosition => {
  const { updatedAt, id } = (value ?? {}) as { updatedAt?: unknown; id?: string };
  if (typeof updatedAt !== 'string' || !isValidObjectId(id)) return broken();
  const at = new Date(updatedAt);
  if (Number.isNaN(at.getTime()) || at.toISOString() !== updatedAt) return broken();
  return { updatedAt: at, id };
};

type DriverPage = Readonly<{ hits: readonly DatedFeedPosition[]; next?: DatedFeedPosition }>;

/** A response that breaks the order or continuation contract would skip or repeat pages, so none of it is used. */
const readDriverPage = (response: SearchHits, after: DatedFeedPosition | undefined, upperBound: Date): DriverPage => {
  if (!Array.isArray(response?.hits) || response.hits.length > FEED_SEARCH_PAGE_SIZE) return broken();
  const ids = new Set<string>();
  let previous = after;
  const hits = response.hits.map((hit) => {
    const position = readPosition(hit);
    if (position.updatedAt > upperBound || (previous && compare(position, previous) >= 0) || ids.has(position.id)) return broken();
    ids.add(position.id);
    previous = position;
    return position;
  });
  const next = response.next === undefined ? undefined : readPosition(response.next);
  const last = hits.at(-1);
  if (hits.length === FEED_SEARCH_PAGE_SIZE) {
    if (!next || !last || compare(next, last) !== 0) return broken();
  } else if (next && (next.updatedAt > upperBound || (last && compare(next, last) > 0) || (after && compare(next, after) >= 0))) {
    return broken();
  }
  return { hits, ...(next ? { next } : {}) };
};

export async function evaluateKeywordFeed(input: KeywordFeedEvaluationInput): Promise<KeywordFeedEvaluationResult> {
  const { driver, availability, scope, viewer, authorization, plan, keyword, now, cursor, since, limit, pages } = input;
  // Only dated pages are searched, and an undated cursor stands past the last of them.
  if (cursor && cursor.updatedAt === null) return { rows: [] };
  const upperBound = new Date(now.getTime() - availability.indexLagMs);
  const requested = cursor?.updatedAt ? { updatedAt: cursor.updatedAt, id: cursor.id } : undefined;
  const floor = since?.updatedAt ? { updatedAt: since.updatedAt, id: since.id } : undefined;
  if (floor && compare(floor, { updatedAt: upperBound, id: MAX_PAGE_ID }) >= 0) return { rows: [] };

  const bounds = { upperBound, ...(cursor ? { cursor } : {}), ...(since ? { since } : {}) };
  const pathPrefix = keywordPathHint(plan);
  const notBefore = updatedAtLowerBound(plan);
  // The walk only gets older, so the first position outside this range ends it.
  const inRange = (position: DatedFeedPosition): boolean => (!floor || compare(position, floor) > 0) && (!notBefore || position.updatedAt >= notBefore);
  const rows: PageListRowSource[] = [];
  const examined: DatedFeedPosition[] = [];

  const search = async (after: DatedFeedPosition | undefined): Promise<DriverPage> => {
    let response: SearchHits;
    try {
      response = await driver.query({
        q: keyword.query,
        viewer,
        authorization,
        ...(pathPrefix ? { pathPrefix } : {}),
        sort: 'updatedAtDesc',
        updatedAtMax: upperBound.toISOString(),
        limit: FEED_SEARCH_PAGE_SIZE,
        ...(after ? { after: { updatedAt: after.updatedAt.toISOString(), id: after.id } } : {}),
      });
    } catch {
      return broken();
    }
    return readDriverPage(response, after, upperBound);
  };

  const finish = (next?: FeedPosition): KeywordFeedEvaluationResult => {
    // A scan that found nothing yet still gives a poller a watermark: nothing at or below `upperBound` is skipped by it.
    let newest: FeedPosition | undefined;
    if (!cursor) newest = rows.length > 0 ? positionOfPageRow(rows[0]) : next && { updatedAt: upperBound, id: MAX_PAGE_ID };
    return { rows, ...(next ? { next } : {}), ...(newest ? { newest } : {}) };
  };

  /**
   * Where to continue when the search calls ran out. A position leaves only if the reader may read the Page that stands
   * there now, so the furthest such one is taken; what lies between it and the point reached is searched again.
   */
  const safeContinuation = async (reached: DatedFeedPosition): Promise<DatedFeedPosition> => {
    const lastRow = rows.at(-1);
    const last = lastRow ? (positionOfPageRow(lastRow) as DatedFeedPosition) : undefined;
    if (last && compare(last, reached) === 0) return reached;
    const eligible = (position: DatedFeedPosition) => compare(position, reached) >= 0 && (!last || compare(position, last) <= 0);
    const candidates = [...new Map(examined.filter(eligible).map((position) => [`${position.updatedAt.getTime()}:${position.id}`, position])).values()];
    const readable = await pages.findReadableFeedPositions({ scope, candidates, ...bounds });
    const safe = [...readable.filter(eligible), ...(last ? [last] : [])].sort(compare);
    return safe[0] ?? broken();
  };

  let after: DatedFeedPosition | undefined = requested;
  for (let call = 0; call < FEED_SEARCH_MAX_CALLS; call++) {
    const { hits, next } = await search(after);
    examined.push(...hits, ...(next ? [next] : []));
    const candidates = hits.filter(inRange);
    const reachedEnd = candidates.length < hits.length || (next !== undefined && !inRange(next));
    const found = candidates.length === 0 ? [] : await pages.findFeedCandidates({ scope, plan, candidates, ...bounds });
    const rowById = new Map(found.map((row) => [row.id, row]));
    for (const [index, candidate] of candidates.entries()) {
      const row = rowById.get(candidate.id);
      // A row at another time than the index reported is a stale entry.
      if (!(row?.updatedAt instanceof Date) || row.updatedAt.getTime() !== candidate.updatedAt.getTime()) continue;
      rows.push(row);
      if (rows.length === limit) {
        const more = index < candidates.length - 1 || (next !== undefined && !reachedEnd);
        return finish(more ? candidate : undefined);
      }
    }
    if (reachedEnd || !next) return finish();
    after = next;
  }
  return finish(await safeContinuation(after as DatedFeedPosition));
}
