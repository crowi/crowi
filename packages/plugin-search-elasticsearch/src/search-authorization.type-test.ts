/**
 * Consumer-side type check of the search authorization contract, compiled by
 * `type-check` against the published `@crowi/plugin-api` entry. A missing
 * export or any drift in a field, union member or optionality fails the
 * build.
 */
import type { SearchAuthorizationFilter, SearchQuery } from '@crowi/plugin-api';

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
