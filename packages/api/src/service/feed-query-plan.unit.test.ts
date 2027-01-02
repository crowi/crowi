import type { FeedCondition } from '@crowi/api-contract';

import { compileFeedQueryPlan, FeedPlanValidationError, type FeedQueryPlan, keywordPathHint } from './feed-query-plan';

const READER = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const NOW = new Date('2026-06-15T12:00:00.000Z');

const compile = (match: FeedCondition[], exclude?: FeedCondition[], roleMembers: ReadonlyMap<string, readonly string[]> = new Map()): FeedQueryPlan =>
  compileFeedQueryPlan({
    roleMembers,
    definition: { schemaVersion: 1, match, ...(exclude ? { exclude } : {}), sort: { by: 'updatedAt', dir: 'desc' } },
    readerId: READER,
    now: NOW,
  });

describe('compileFeedQueryPlan', () => {
  it('compiles paths into raw exact values and trailing-slash-free segments', () => {
    const plan = compile([
      { field: 'path', op: 'exact', values: ['/a/b/'] },
      { field: 'path', op: 'glob', values: ['/user/*/memo/'] },
      { field: 'path', op: 'prefix', values: ['/', '/x'] },
    ]);
    expect(plan.match).toEqual([
      { kind: 'path', values: [{ op: 'exact', path: '/a/b/' }] },
      { kind: 'path', values: [{ op: 'glob', segments: ['user', '*', 'memo'] }] },
      {
        kind: 'path',
        values: [
          { op: 'prefix', segments: [] },
          { op: 'prefix', segments: ['x'] },
        ],
      },
    ]);
  });

  it('compiles depth, types and users, resolving the viewer to the reader without duplicates', () => {
    const plan = compile(
      [
        { field: 'depth', min: 2 },
        { field: 'author', users: [OTHER, READER], viewer: true },
        { field: 'lastUpdater', viewer: true },
      ],
      [{ field: 'type', in: ['user', 'user', 'portal'] }],
    );
    expect(plan.match).toEqual([
      { kind: 'depth', min: 2 },
      { kind: 'user', field: 'creator', userIds: [OTHER, READER] },
      { kind: 'user', field: 'lastUpdateUser', userIds: [READER] },
    ]);
    expect(plan.exclude).toEqual([{ kind: 'pageType', types: ['user', 'portal'] }]);
  });

  it('compiles instants to Dates and within relative to now', () => {
    const plan = compile([
      { field: 'createdAt', after: '2026-01-01T00:00:00+09:00', before: '2026-02-01T00:00:00Z' },
      { field: 'updatedAt', after: { within: '2w' } },
      { field: 'updatedAt', after: { within: '1h' } },
    ]);
    expect(plan.match).toEqual([
      { kind: 'time', field: 'createdAt', after: new Date('2025-12-31T15:00:00Z'), before: new Date('2026-02-01T00:00:00Z') },
      { kind: 'time', field: 'updatedAt', after: new Date('2026-06-01T12:00:00Z') },
      { kind: 'time', field: 'updatedAt', after: new Date('2026-06-15T11:00:00Z') },
    ]);
  });

  const errorOf = (run: () => unknown): FeedPlanValidationError => {
    try {
      run();
    } catch (err) {
      expect(err).toBeInstanceOf(FeedPlanValidationError);
      return err as FeedPlanValidationError;
    }
    throw new Error('did not throw');
  };

  it('unions the members of every role with users and the viewer, and keeps an empty set as a clause', () => {
    const [dev, ops, gone] = ['d', 'e', 'f'].map((c) => c.repeat(24));
    const members = new Map([
      [dev, [OTHER, READER]],
      [ops, [OTHER]],
    ]);
    const plan = compile(
      [{ field: 'author', users: [OTHER], viewer: true, roles: [dev, ops] }],
      [
        { field: 'author', roles: [gone] },
        { field: 'author', roles: [dev] },
      ],
      members,
    );
    expect(plan.match).toEqual([{ kind: 'user', field: 'creator', userIds: [OTHER, READER] }]);
    expect(plan.exclude).toEqual([
      { kind: 'user', field: 'creator', userIds: [] },
      { kind: 'user', field: 'creator', userIds: [OTHER, READER] },
    ]);
  });

  it('keeps the keyword beside the Page clauses, with the place it stood at', () => {
    const path: FeedCondition = { field: 'path', op: 'prefix', values: ['/a'] };
    expect(compile([path, { field: 'text', query: '  hello world ' }])).toEqual({
      match: [{ kind: 'path', values: [{ op: 'prefix', segments: ['a'] }] }],
      exclude: [],
      keyword: { query: 'hello world', matchIndex: 1 },
    });
    expect(compile([{ field: 'text', query: 'only' }])).toEqual({ match: [], exclude: [], keyword: { query: 'only', matchIndex: 0 } });
    expect(compile([path])).not.toHaveProperty('keyword');
  });

  it('hints the deepest path prefix that keeps every selectable page under it', () => {
    const hint = (...values: ['exact' | 'prefix' | 'glob', string][]) =>
      keywordPathHint(compile(values.map(([op, value]) => ({ field: 'path', op, values: [value] }))));
    expect(hint(['prefix', '/team'])).toBeUndefined();
    expect(hint(['prefix', '/'])).toBeUndefined();
    expect(hint(['glob', '/user/*/memo'])).toBe('/user');
    expect(hint(['glob', '/*/memo'])).toBeUndefined();
    expect(hint(['exact', '/a/b/c'])).toBe('/a/b');
    expect(hint(['exact', '/a/x'], ['exact', '/a/y'])).toBe('/a');
    expect(hint(['exact', '/a/x'], ['exact', '/b/y'])).toBeUndefined();
    const types = compile([{ field: 'type', in: ['user'] }], [{ field: 'path', op: 'prefix', values: ['/a/b'] }]);
    expect(keywordPathHint(types)).toBeUndefined();
  });

  it('rejects a misplaced or unusable text, a non-id user or role and a stored expectedRoleIds with the clause path', () => {
    const path: FeedCondition = { field: 'path', op: 'prefix', values: ['/a'] };
    expect(errorOf(() => compile([{ field: 'text', query: 'x' }, path, { field: 'text', query: 'y' }])).path).toBe('match.2.field');
    for (const query of ['a\nb', '   ', 'x'.repeat(201)]) expect(errorOf(() => compile([{ field: 'text', query }])).path).toBe('match.0.query');
    expect(errorOf(() => compile([path], [{ field: 'text', query: 'x' }])).path).toBe('exclude.0.field');
    expect(errorOf(() => compile([{ field: 'author', roles: ['admins'] }])).path).toBe('match.0.roles.0');
    expect(errorOf(() => compile([path], [{ field: 'author', viewer: true, roles: ['admins'] }])).path).toBe('exclude.0.roles.0');
    expect(errorOf(() => compile([{ field: 'author', roles: [READER], expectedRoleIds: [READER] }])).path).toBe('match.0.expectedRoleIds');
    expect(errorOf(() => compile([{ field: 'author', users: ['alice'] }])).path).toBe('match.0.users.0');
  });

  it('leaves no database operator or RegExp in a plan', () => {
    const plan = compile(
      [
        { field: 'path', op: 'glob', values: ['/a.b/*'] },
        { field: 'author', viewer: true },
        { field: 'updatedAt', before: '2026-01-01T00:00:00Z' },
      ],
      [{ field: 'depth', max: 3 }],
    );
    const walk = (value: unknown): void => {
      expect(value).not.toBeInstanceOf(RegExp);
      if (value === null || typeof value !== 'object' || value instanceof Date) return;
      for (const [key, child] of Object.entries(value)) {
        expect(key.startsWith('$')).toBe(false);
        walk(child);
      }
    };
    walk(plan);
    expect(plan.exclude).toEqual([{ kind: 'depth', max: 3 }]);
  });
});
