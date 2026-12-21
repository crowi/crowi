import type { AutocompleteResponse, ListPageChildrenResponse } from '@crowi/api-contract';

import type { PageAutocompleteCandidate, PageChildDescendantRow, PageRepository } from 'src/repository/page-repository';
import type { PageChildUpdaterRow, UserRepository } from 'src/repository/user-repository';
import type { AutocompletePages, RankedPageAutocompleteCandidate } from 'src/service/page-autocomplete';
import type { ListPageChildren, PageChildrenNode } from 'src/service/page-children';
import type { ChildSegmentGroup } from 'src/service/page-children-grouping';
import type { ListAccessBatch } from 'src/service/page-list-read-authorizer';
import type { NormalizedPageUserSource } from 'src/util/response-fields';

import type { handlePageAutocomplete, toPageAutocompleteResponse } from './page-autocomplete';
import type { handlePageChildren, toPageChildrenResponse } from './page-children';

// Compile-only checks: nothing here runs. `@ts-expect-error` lines must keep failing to compile.

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <T extends true>(): T | undefined => undefined;

// The mappers answer the public responses.
assertType<Equal<ReturnType<typeof toPageChildrenResponse>, ListPageChildrenResponse>>();
assertType<Equal<ReturnType<typeof handlePageChildren>, Promise<ListPageChildrenResponse>>>();
assertType<Equal<ReturnType<typeof toPageAutocompleteResponse>, AutocompleteResponse>>();
assertType<Equal<ReturnType<typeof handlePageAutocomplete>, Promise<AutocompleteResponse>>>();

// A node answers the access of its page and of its portal, each a value or null: neither can be left out.
export const withoutAccess: PageChildrenNode = {
  group: {} as ChildSegmentGroup,
  updater: null,
  pageAccess: null,
  // @ts-expect-error the portal access is required, null or a value
  portalAccess: undefined,
};

// A node may have no representative; a group's rows are the repository's own rows.
assertType<Equal<ChildSegmentGroup['representative'], PageChildDescendantRow | null>>();
assertType<Equal<ChildSegmentGroup['leaf'], PageChildDescendantRow | null>>();

// The stored time and editor leave the repository uninterpreted, and an id is a string.
assertType<Equal<PageChildDescendantRow['storedUpdatedAt'], unknown>>();
assertType<Equal<PageChildDescendantRow['storedUpdaterRef'], unknown>>();
assertType<Equal<PageAutocompleteCandidate['storedUpdatedAt'], unknown>>();
assertType<Equal<PageChildDescendantRow['id'], string>>();
assertType<Equal<PageAutocompleteCandidate['id'], string>>();

// The editor row is what the response mapper reads, both ways.
export const updaterToSource: NormalizedPageUserSource = {} as PageChildUpdaterRow;
export const sourceToUpdater: PageChildUpdaterRow = {} as NormalizedPageUserSource;

// The repository port takes a scope, a literal and an anchor, never a Mongo filter or a pattern.
declare const repository: PageRepository;
declare const scope: Parameters<PageRepository['listChildDescendants']>[1];
void repository.listChildDescendants('/a/', scope);
// @ts-expect-error the scope is required
void repository.listChildDescendants('/a/');
// @ts-expect-error a Mongo filter is not a list scope
void repository.listChildDescendants('/a/', { path: { $regex: '^/a' } });
// @ts-expect-error a pattern is not a literal prefix
void repository.listChildDescendants(/^\/a/, scope);
void repository.findAutocompleteCandidates('a', 'substring', scope);
void repository.findAutocompleteCandidates('a', 'prefix', scope);
// @ts-expect-error an anchor the port does not know
void repository.findAutocompleteCandidates('a', 'suffix', scope);
// @ts-expect-error a pattern is not a literal query
void repository.findAutocompleteCandidates(/a/i, 'prefix', scope);
// @ts-expect-error the scope is required
void repository.findAutocompleteCandidates('a', 'prefix');
// @ts-expect-error a lifecycle the scope does not know
void repository.listChildDescendants('/a/', { kind: 'legacy', authority: 'legacy', actorId: 'a', lifecycle: 'notification' });

// The editor lookup takes string ids.
declare const users: UserRepository;
void users.findPageChildUpdatersByIds(['a']);
// @ts-expect-error ids are strings, not ObjectIds or filters
void users.findPageChildUpdatersByIds([{ $in: [] }]);

// The services take an actor and a validated input; the depth is 1 or 2 and the actor an id string.
declare const listChildren: ListPageChildren;
void listChildren({ actorId: 'a', path: '/a', depth: 2, credential: { kind: 'web', scopes: new Set() } });
// @ts-expect-error a depth the sidebar does not ask for
void listChildren({ actorId: 'a', path: '/a', depth: 3, credential: { kind: 'web', scopes: new Set() } });
declare const autocomplete: AutocompletePages;
void autocomplete({ actorId: 'a', q: 'a', anchor: 'prefix', limit: 5 });
// @ts-expect-error the anchor is a word, not a Mongo anchor
void autocomplete({ actorId: 'a', q: 'a', anchor: '^', limit: 5 });
export const rankedRow: RankedPageAutocompleteCandidate = { candidate: { id: 'a', path: '/a', storedUpdatedAt: undefined }, leaf: 'a', score: 1 };

// An access batch of listed rows and one of sidebar rows are told apart; a listed row cannot be passed as a sidebar row.
declare const batchScope: ListAccessBatch['scope'];
export const listed: ListAccessBatch = { scope: batchScope, rows: [{ id: 'a', path: '/a', creator: null, lastUpdateUser: null }] };
export const sidebar: ListAccessBatch = { kind: 'children', scope: batchScope, rows: [] };
// @ts-expect-error a listed row is not a sidebar row
export const mixed: ListAccessBatch = { kind: 'children', scope: batchScope, rows: [{ id: 'a', path: '/a', creator: null, lastUpdateUser: null }] };
