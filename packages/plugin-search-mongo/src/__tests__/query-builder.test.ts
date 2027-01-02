import type { SearchAuthorizationFilter, SearchQueryViewer } from '@crowi/plugin-api';

import {
  authorizationFilter,
  buildPageFilter,
  buildTimeSortedPageFilter,
  clampLimit,
  DEFAULT_LIMIT,
  escapeRegex,
  GRANT_OWNER,
  GRANT_PUBLIC,
  GRANT_RESTRICTED,
  GRANT_SPECIFIED,
  grantFilter,
  keywordRegex,
  MATCH_NONE,
  MAX_LIMIT,
  pageToSkip,
  pathPrefixFilter,
  typeFilter,
} from '../query-builder';

describe('clampLimit', () => {
  it('defaults when limit is missing / non-positive', () => {
    expect(clampLimit(undefined)).toBe(DEFAULT_LIMIT);
    expect(clampLimit(0)).toBe(DEFAULT_LIMIT);
    expect(clampLimit(-5)).toBe(DEFAULT_LIMIT);
  });

  it('passes through valid limits', () => {
    expect(clampLimit(10)).toBe(10);
  });

  it('caps at MAX_LIMIT (200)', () => {
    expect(clampLimit(1000)).toBe(MAX_LIMIT);
    expect(clampLimit(MAX_LIMIT)).toBe(MAX_LIMIT);
  });
});

describe('pageToSkip', () => {
  it('computes the zero-based skip from a 1-based page', () => {
    expect(pageToSkip(1, 50)).toBe(0);
    expect(pageToSkip(2, 50)).toBe(50);
    expect(pageToSkip(3, 20)).toBe(40);
  });

  it('treats missing / non-positive page as page 1', () => {
    expect(pageToSkip(undefined, 50)).toBe(0);
    expect(pageToSkip(0, 50)).toBe(0);
  });
});

describe('escapeRegex', () => {
  it('escapes regex metacharacters so the query matches literally', () => {
    expect(escapeRegex('a.b*c')).toBe('a\\.b\\*c');
    expect(escapeRegex('(x)[y]')).toBe('\\(x\\)\\[y\\]');
  });
});

describe('keywordRegex', () => {
  it('returns null for empty / whitespace queries', () => {
    expect(keywordRegex('')).toBeNull();
    expect(keywordRegex('   ')).toBeNull();
  });

  it('builds a case-insensitive substring regex', () => {
    const re = keywordRegex('Hello');
    expect(re).not.toBeNull();
    expect(re?.flags).toContain('i');
    expect(re?.test('say hello world')).toBe(true);
  });

  it('treats metacharacters literally', () => {
    const re = keywordRegex('a.b');
    expect(re?.test('a.b')).toBe(true);
    expect(re?.test('axb')).toBe(false);
  });
});

describe('grantFilter', () => {
  it('anonymous viewer: public only', () => {
    expect(grantFilter(undefined)).toEqual([{ grant: null }, { grant: GRANT_PUBLIC }]);
  });

  it('non-admin viewer: public OR creator OR shared', () => {
    const viewer: SearchQueryViewer = { id: 'u1', username: 'alice' };
    const or = grantFilter(viewer);
    expect(or).toContainEqual({ grant: GRANT_PUBLIC });
    expect(or).toContainEqual({ grant: GRANT_RESTRICTED, grantedUsers: 'u1' });
    expect(or).toContainEqual({ grant: GRANT_SPECIFIED, grantedUsers: 'u1' });
    expect(or).toContainEqual({ grant: GRANT_OWNER, grantedUsers: 'u1' });
    expect(or).toContainEqual({ grant: { $ne: GRANT_PUBLIC }, creator: 'u1' });
  });
});

describe('typeFilter', () => {
  it('portal: ends with slash, excludes /user/', () => {
    const f = typeFilter('portal');
    expect(f).toHaveProperty('$nor');
    const pathRe = (f.path as { $regex: RegExp }).$regex;
    expect(pathRe.test('/team/')).toBe(true);
    expect(pathRe.test('/team/page')).toBe(false);
  });

  it('user: /user/ prefix', () => {
    const f = typeFilter('user');
    const re = (f.path as { $regex: RegExp }).$regex;
    expect(re.test('/user/alice/notes')).toBe(true);
    expect(re.test('/team/alice')).toBe(false);
  });
});

describe('pathPrefixFilter', () => {
  it('anchors on the normalised prefix', () => {
    const re = (pathPrefixFilter('/team/eng/').path as { $regex: RegExp }).$regex;
    expect(re.test('/team/eng/roadmap')).toBe(true);
    expect(re.test('/team/design/roadmap')).toBe(false);
  });

  it('normalises a missing trailing slash', () => {
    const re = (pathPrefixFilter('/team/eng').path as { $regex: RegExp }).$regex;
    expect(re.test('/team/eng/roadmap')).toBe(true);
  });
});

describe('buildPageFilter', () => {
  const keyword = keywordRegex('plan');

  it('S-2 の redirect null・不在/空文字・非空の条件、marker/statusの条件を確認', () => {
    const filter = buildPageFilter({ keyword, matchPath: true, viewer: { id: 'u1', username: 'alice' } });
    const and = (filter as { $and: Array<Record<string, unknown>> }).$and;
    // Positive status: published or legacy-null (null also matches a missing field).
    expect(and).toContainEqual({ status: { $in: [null, 'published'] } });
    // `redirectTo: null` keeps null / missing and excludes every non-null value, '' included.
    expect(and).toContainEqual({ redirectTo: null });
    expect(JSON.stringify(and)).not.toContain('"redirectTo":{"$in"');
    // A page in an access transition is excluded; a missing marker reads as null.
    expect(and).toContainEqual({ accessPolicyTransition: null });
    // No status negation that would admit wip / deprecated / transitional statuses.
    expect(JSON.stringify(and)).not.toContain('$nin');
  });

  it('applies the path keyword when matchPath is true', () => {
    const filter = buildPageFilter({ keyword, matchPath: true });
    const and = (filter as { $and: Array<Record<string, unknown>> }).$and;
    expect(and.some((c) => 'path' in c && (c.path as { $regex?: unknown }).$regex === keyword)).toBe(true);
  });

  it('omits the path keyword when matchPath is false', () => {
    const filter = buildPageFilter({ keyword, matchPath: false });
    const and = (filter as { $and: Array<Record<string, unknown>> }).$and;
    expect(and.some((c) => 'path' in c && (c.path as { $regex?: unknown }).$regex === keyword)).toBe(false);
  });

  it('adds the grant $or for an anonymous viewer', () => {
    const filter = buildPageFilter({ keyword, matchPath: true });
    const and = (filter as { $and: Array<Record<string, unknown>> }).$and;
    expect(and).toContainEqual({ $or: [{ grant: null }, { grant: GRANT_PUBLIC }] });
  });

  it('D-5、同じidのadmin/non-adminが同じ条件になる入力契約', () => {
    // The viewer carries no admin flag; an administrator and a regular user
    // with the same id and authorization build the identical filter, with a
    // grant constraint on both.
    const asAdmin = { id: 'u1', username: 'root' } as SearchQueryViewer & { isAdmin?: boolean };
    asAdmin.isAdmin = true;
    const asUser: SearchQueryViewer = { id: 'u1', username: 'root' };
    const legacy: SearchAuthorizationFilter = { level: 'read', authority: 'legacy', allowedPolicyIds: [], allowedClaims: [], modelState: 'unavailable' };
    const adminFilter = buildPageFilter({ keyword, matchPath: true, viewer: asAdmin, authorization: legacy });
    const userFilter = buildPageFilter({ keyword, matchPath: true, viewer: asUser, authorization: legacy });
    expect(JSON.stringify(adminFilter)).toBe(JSON.stringify(userFilter));
    expect(JSON.stringify(adminFilter)).toContain('grant');
    expect(grantFilter(asAdmin)).toEqual(grantFilter(asUser));
  });
});

describe('authorizationFilter (D-4)', () => {
  const viewer: SearchQueryViewer = { id: 'u1', username: 'alice' };
  const model = (overrides: Partial<SearchAuthorizationFilter> = {}): SearchAuthorizationFilter => ({
    level: 'read',
    authority: 'model',
    allowedPolicyIds: [],
    allowedClaims: [],
    modelState: 'ready',
    ...overrides,
  });

  it('no viewer: public only, never widened by an authorization', () => {
    expect(authorizationFilter(undefined, model({ allowedPolicyIds: ['p1'] }))).toEqual({ $or: [{ grant: null }, { grant: GRANT_PUBLIC }] });
  });

  it('viewer without authorization: the legacy grant filter', () => {
    expect(authorizationFilter(viewer)).toEqual({ $or: grantFilter(viewer) });
  });

  it.each(['ready', 'unavailable'] as const)('legacy authority (%s): the legacy branch only, model sets never OR-ed in', (modelState) => {
    const filter = authorizationFilter(viewer, {
      ...model({ allowedPolicyIds: ['p1'], allowedClaims: [{ pageId: 'a', policyId: 'p2' }] }),
      authority: 'legacy',
      modelState,
    });
    expect(filter).toEqual({ $or: grantFilter(viewer) });
    expect(JSON.stringify(filter)).not.toContain('effectiveAccessPolicyId');
  });

  it('model ready: policy $in and one exact pair per claim, no grant branch', () => {
    const filter = authorizationFilter(viewer, model({ allowedPolicyIds: ['p1', 'p2'], allowedClaims: [{ pageId: 'a', policyId: 'p3' }] }));
    expect(filter).toEqual({ $or: [{ effectiveAccessPolicyId: { $in: ['p1', 'p2'] } }, { _id: 'a', effectiveAccessPolicyId: 'p3' }] });
    expect(JSON.stringify(filter)).not.toContain('grant');
  });

  it('model ready with empty sets: match none', () => {
    expect(authorizationFilter(viewer, model())).toEqual(MATCH_NONE);
  });

  it('model unavailable: throws instead of falling back to legacy', () => {
    expect(() => authorizationFilter(viewer, model({ modelState: 'unavailable' }))).toThrow(/unavailable/);
  });
});

describe('buildTimeSortedPageFilter', () => {
  const viewer = { id: 'u1', username: 'alice' };
  const after = { updatedAt: new Date('2026-05-01T00:00:00.000Z'), id: 'aaaaaaaaaaaaaaaaaaaaaaaa' };
  const bound = new Date('2026-06-01T00:00:00.000Z');

  it('adds a date condition, the upper bound and the keyset to the ordinary visibility filter', () => {
    const base = buildPageFilter({ keyword: null, matchPath: false, viewer, pathPrefix: '/team' });
    expect(buildTimeSortedPageFilter({ viewer, pathPrefix: '/team', updatedAtMax: bound, after })).toEqual({
      $and: [
        base,
        { updatedAt: { $type: 'date', $lte: bound } },
        { $or: [{ updatedAt: { $lt: after.updatedAt } }, { updatedAt: after.updatedAt, _id: { $lt: after.id } }] },
      ],
    });
  });

  it('requires a date even without a bound or a position, and keeps the lifecycle and authorization conditions', () => {
    const filter = buildTimeSortedPageFilter({});
    expect(filter).toEqual({ $and: [buildPageFilter({ keyword: null, matchPath: false }), { updatedAt: { $type: 'date' } }] });
    expect(() =>
      buildTimeSortedPageFilter({
        viewer,
        authorization: { level: 'read', authority: 'model', allowedPolicyIds: [], allowedClaims: [], modelState: 'unavailable' },
      }),
    ).toThrow(/unavailable/);
  });
});
