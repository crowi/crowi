import type { Feed, FeedItemsResponse, FeedResponseDefinition, FeedSchemaResponse, FeedSummary, FeedUserRef } from '@crowi/api-contract';
import { FEED_LIMITS } from '@crowi/api-contract';
import { makePage } from './factories';

export const LONG_FEED_NAME = 'n'.repeat(FEED_LIMITS.maxNameLength);
export const LONG_FEED_PATH = `/${'p'.repeat(FEED_LIMITS.maxPathValueLength - 1)}`;

export const FEED_OWNER: FeedUserRef = { id: 'u1', username: 'alice', name: 'Alice' };
export const DELETED_FEED_USER: FeedUserRef = { id: 'u9', username: '', name: '', deleted: true };

export function makeFeedResponseDefinition(overrides: Partial<FeedResponseDefinition> = {}): FeedResponseDefinition {
  return {
    schemaVersion: 1,
    match: [{ field: 'path', op: 'prefix', values: ['/projects'] }],
    sort: { by: 'updatedAt', dir: 'desc' },
    ...overrides,
  };
}

export function makeFeedSummary(overrides: Partial<FeedSummary> = {}): FeedSummary {
  return {
    id: 'feed-1',
    owner: FEED_OWNER,
    name: 'Daily reports',
    description: 'Reports of the team',
    visibility: 'private',
    createdAt: '2026-05-01T00:00:00.000Z',
    updatedAt: '2026-05-01T00:00:00.000Z',
    ...overrides,
  };
}

export function makeFeed(overrides: Partial<Feed> = {}): Feed {
  return { ...makeFeedSummary(), version: 0, definition: makeFeedResponseDefinition(), ...overrides };
}

/** One page of `GET /feeds/{id}/items` (or the preview). */
export function makeFeedPage(count = 1, overrides: Partial<FeedItemsResponse> = {}): FeedItemsResponse {
  return {
    items: Array.from({ length: count }, (_, i) => ({ ...makePage({ _id: `page-${i + 1}`, path: `/docs/${i + 1}` }), access: null })),
    ...overrides,
  };
}

export function makeFeedSchemaResponse(overrides: Partial<FeedSchemaResponse> = {}): FeedSchemaResponse {
  const fields = ['path', 'depth', 'author', 'author.roles', 'lastUpdater', 'createdAt', 'updatedAt', 'type', 'text'] as const;
  return {
    schemaVersion: 1,
    description: 'feeds',
    sort: { by: 'updatedAt', dir: 'desc' },
    limits: { ...FEED_LIMITS },
    withinUnits: ['h', 'd', 'w'],
    visibility: { values: ['private', 'workspace'], default: 'private', disclosure: 'server disclosure' },
    conditions: fields.map((field) =>
      field === 'author.roles' || field === 'text' ? { field, available: false, unavailableReason: 'later' } : { field, available: true },
    ),
    roles: [],
    createdAtMeaning: 'created',
    ...overrides,
  };
}

/** The schema of a wiki under page access policies, listing `roles` as the ones the reader can select. */
export function makeRoleSchemaResponse(roles: FeedSchemaResponse['roles'] = FEED_ROLES, overrides: Partial<FeedSchemaResponse> = {}): FeedSchemaResponse {
  const schema = makeFeedSchemaResponse(overrides);
  return { ...schema, conditions: schema.conditions.map((doc) => (doc.field === 'author.roles' ? { field: doc.field, available: true } : doc)), roles };
}

export const FEED_ROLES: FeedSchemaResponse['roles'] = [
  { id: 'a'.repeat(24), name: 'Design' },
  { id: 'b'.repeat(24), name: 'Platform' },
];
