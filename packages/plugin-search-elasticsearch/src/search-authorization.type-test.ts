/**
 * Consumer-side type check of the search authorization contract, compiled by
 * `type-check` against the published `@crowi/plugin-api` entry. A missing
 * export or any drift in a field, union member or optionality fails the
 * build.
 */
import type { SearchAuthorizationFilter, SearchDriver, SearchDriverCapabilities, SearchPosition, SearchQuery } from '@crowi/plugin-api';

type Assert<T extends true> = T;
type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

type ExpectedSearchAuthorizationFilter = {
  level: 'read' | 'comment' | 'edit' | 'manage';
  authority: 'legacy' | 'model';
  allowedPolicyIds: string[];
  allowedClaims: Array<{ pageId: string; policyId: string }>;
  modelState: 'ready' | 'unavailable';
};

export type SearchAuthorizationPublicContract = Assert<Equals<SearchAuthorizationFilter, ExpectedSearchAuthorizationFilter>>;

export type SearchQueryAuthorizationContract = Assert<Equals<SearchQuery['authorization'], SearchAuthorizationFilter | undefined>>;

export type SearchPositionPublicContract = Assert<Equals<SearchPosition, { updatedAt: string; id: string }>>;

export type SearchQueryTimeSortContract = Assert<
  Equals<Pick<SearchQuery, 'sort' | 'after' | 'updatedAtMax'>, { sort?: 'relevance' | 'updatedAtDesc'; after?: SearchPosition; updatedAtMax?: string }>
>;

export type SearchDriverCapabilitiesContract = Assert<
  Equals<SearchDriverCapabilities, { timeSort?: boolean; indexLagMs?: number; timeSortUnavailableReason?: 'rebuild-required' | 'not-configured' }>
>;

/** A driver written before the time sort existed still satisfies the interface. */
export type SearchDriverBackwardCompatibility = Assert<Pick<SearchDriver, 'index' | 'remove' | 'query'> extends SearchDriver ? true : false>;
