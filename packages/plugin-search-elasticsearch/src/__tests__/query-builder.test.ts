import type { SearchAuthorizationFilter } from '@crowi/plugin-api';
import { docToEsSource } from '../driver';
import {
  accessClaimKey,
  buildSearchBody,
  buildTimeSortedSearchBody,
  GRANT_PUBLIC,
  defaultKeywordQueryFields,
  defaultPhraseQueryFields,
} from '../query-builder';
import { parseQuery } from '../parse-query';

const baseArgs = {
  parsed: parseQuery(''),
  from: 0,
  size: 50,
};

const viewer = { id: 'user-id-123', username: 'alice' };

const auth = (overrides: Partial<SearchAuthorizationFilter> = {}): SearchAuthorizationFilter => ({
  level: 'read',
  authority: 'model',
  allowedPolicyIds: [],
  allowedClaims: [],
  modelState: 'ready',
  ...overrides,
});

type Clause = Record<string, unknown>;

/** The single authorization clause `buildSearchBody` appends to `bool.filter`. */
const authorizationClause = (authorization?: SearchAuthorizationFilter, forViewer: typeof viewer | null = viewer): Clause => {
  const body = buildSearchBody({ ...baseArgs, parsed: parseQuery('q'), viewer: forViewer ?? undefined, authorization });
  const filter = (body.query as { bool: { filter: Clause[] } }).bool.filter;
  expect(filter).toHaveLength(1);
  return filter[0];
};

const LEGACY_CLAUSE = {
  bool: {
    should: [
      { term: { grant: GRANT_PUBLIC } },
      { bool: { must_not: [{ exists: { field: 'grant' } }] } },
      { term: { username: 'alice' } },
      { term: { granted_users: 'user-id-123' } },
    ],
    minimum_should_match: 1,
  },
};

describe('buildSearchBody', () => {
  it('emits no _type or doc-type-prefixed fields (ES9 compat)', () => {
    const body = buildSearchBody({ ...baseArgs, parsed: parseQuery('hello'), viewer: { id: 'u1', username: 'alice' } });
    const wire = JSON.stringify(body);
    expect(wire).not.toContain('"_type"');
    expect(wire).not.toContain('"pages"');
  });

  it('combines keywords / phrases with bool must / must_not', () => {
    const body = buildSearchBody({
      ...baseArgs,
      parsed: parseQuery('hello world "exact phrase" -nope -"never"'),
      viewer: { id: 'u1', username: 'alice' },
    });
    const bool = (body.query as { bool: Record<string, unknown[]> }).bool;

    expect(bool.must).toContainEqual({
      multi_match: { query: 'hello world', fields: defaultKeywordQueryFields, operator: 'and' },
    });
    expect(bool.must).toContainEqual({
      multi_match: { type: 'phrase', query: 'exact phrase', fields: defaultPhraseQueryFields, operator: 'and' },
    });
    expect(bool.must_not).toContainEqual({
      multi_match: { query: 'nope', fields: defaultKeywordQueryFields, operator: 'or' },
    });
    expect(bool.must_not).toContainEqual({
      multi_match: { type: 'phrase', query: 'never', fields: defaultPhraseQueryFields, operator: 'or' },
    });
  });

  describe('grant filter', () => {
    it('limits anonymous viewers to public pages', () => {
      const body = buildSearchBody({ ...baseArgs, parsed: parseQuery('q') });
      const bool = (body.query as { bool: Record<string, unknown> }).bool;
      expect(bool.filter).toEqual(expect.arrayContaining([{ match: { grant: GRANT_PUBLIC } }]));
    });

    it('D-5、grant制約を省く枝がない', () => {
      // Every authenticated input yields a constraining clause; there is no
      // admin flag to switch it off.
      const inputs: Array<SearchAuthorizationFilter | undefined> = [
        undefined,
        auth({ authority: 'legacy', modelState: 'unavailable' }),
        auth({ authority: 'legacy' }),
        auth(),
        auth({ allowedPolicyIds: ['p1'] }),
      ];
      const asAdmin = { ...viewer, isAdmin: true } as typeof viewer;
      for (const authorization of inputs) {
        const clause = authorizationClause(authorization);
        expect(clause).toBeDefined();
        expect(authorizationClause(authorization, asAdmin)).toEqual(clause);
      }
      expect(authorizationClause(undefined, null)).toEqual({ match: { grant: GRANT_PUBLIC } });
    });

    it('non-admin sees public OR own-username OR shared-via-granted_users', () => {
      const body = buildSearchBody({
        ...baseArgs,
        parsed: parseQuery('q'),
        viewer: { id: 'user-id-123', username: 'alice' },
      });
      const bool = (body.query as { bool: Record<string, unknown> }).bool;
      const grantClause = (bool.filter as Array<{ bool?: { should: unknown[] } }>).find((c) => c.bool?.should);
      expect(grantClause).toEqual(LEGACY_CLAUSE);
    });

    it('D-4の全行、両枝をORしないこと、旧sourceとnullish grant、model-unavailable拒否', () => {
      const withSets = { allowedPolicyIds: ['p1'], allowedClaims: [{ pageId: 'a', policyId: 'p2' }] };
      // no viewer: public only
      expect(authorizationClause(auth(withSets), null)).toEqual({ match: { grant: GRANT_PUBLIC } });
      // viewer, no authorization: legacy (a missing grant field is a legacy public page)
      expect(authorizationClause(undefined)).toEqual(LEGACY_CLAUSE);
      // legacy authority, ready or unavailable: legacy only, never widened by the model sets
      for (const modelState of ['ready', 'unavailable'] as const) {
        const clause = authorizationClause(auth({ ...withSets, authority: 'legacy', modelState }));
        expect(clause).toEqual(LEGACY_CLAUSE);
        expect(JSON.stringify(clause)).not.toContain('effective_policy_id');
        expect(JSON.stringify(clause)).not.toContain('access_claim_key');
      }
      // model ready: model only; a source without the new fields cannot match
      const model = authorizationClause(auth(withSets));
      expect(model).toEqual({
        bool: {
          should: [{ terms: { effective_policy_id: ['p1'] } }, { terms: { access_claim_key: ['a:p2'] } }],
          minimum_should_match: 1,
        },
      });
      expect(JSON.stringify(model)).not.toContain('grant');
      expect(JSON.stringify(model)).not.toContain('username');
      // model ready, one empty branch omitted; both empty: match none
      expect(authorizationClause(auth({ allowedPolicyIds: ['p1'] }))).toEqual({
        bool: { should: [{ terms: { effective_policy_id: ['p1'] } }], minimum_should_match: 1 },
      });
      expect(authorizationClause(auth())).toEqual({ bool: { must_not: [{ match_all: {} }] } });
      // model unavailable: refused
      expect(() => buildSearchBody({ ...baseArgs, viewer, authorization: auth({ modelState: 'unavailable' }) })).toThrow(/unavailable/);
    });

    it('C-1 の1 claim / 2049 claim が単一 access_claim_key terms になり bool clause 数が同じ、全キー保持、claim別bool/termなし、別 page/policy と交差組を許可しない、D-2 の source key と一致', () => {
      const one = [{ pageId: 'a', policyId: 'p1' }];
      const many = Array.from({ length: 2049 }, (_, i) => ({ pageId: `page${i}`, policyId: `policy${i % 7}` }));
      const shape = (claims: typeof one) =>
        authorizationClause(auth({ allowedPolicyIds: ['direct'], allowedClaims: claims })) as { bool: { should: Clause[] } };

      const oneClause = shape(one);
      const manyClause = shape(many);
      expect(manyClause.bool.should).toHaveLength(oneClause.bool.should.length);
      expect(oneClause.bool.should).toHaveLength(2);

      const keys = (manyClause.bool.should[1] as { terms: { access_claim_key: string[] } }).terms.access_claim_key;
      expect(keys).toHaveLength(2049);
      expect(keys).toEqual(many.map((c) => `${c.pageId}:${c.policyId}`));
      // No per-claim bool / term clauses.
      const wire = JSON.stringify(manyClause);
      expect(wire.match(/"term"/g)).toBeNull();
      expect(wire.match(/"bool"/g)).toHaveLength(1);

      // Crossed pairs are not admitted: (a, p1) and (b, p2) do not yield (a, p2) or (b, p1).
      const crossed = shape([
        { pageId: 'a', policyId: 'p1' },
        { pageId: 'b', policyId: 'p2' },
      ]);
      const crossedKeys = (crossed.bool.should[1] as { terms: { access_claim_key: string[] } }).terms.access_claim_key;
      expect(crossedKeys).toEqual(['a:p1', 'b:p2']);
      expect(crossedKeys).not.toContain('a:p2');
      expect(crossedKeys).not.toContain('b:p1');
      // Page and policy ids never appear alone.
      expect(crossedKeys).not.toContain('a');
      expect(crossedKeys).not.toContain('p1');

      // The query encoding matches the key the indexer writes.
      const source = docToEsSource({ id: 'a', path: '/a', body: 'b', meta: { effective_policy_id: 'p1', access_claim_key: accessClaimKey('a', 'p1') } });
      expect(crossedKeys).toContain(source.access_claim_key);
    });
  });

  describe('type filter', () => {
    it('portal: must_not user-path + filter portal regex', () => {
      const body = buildSearchBody({ ...baseArgs, parsed: parseQuery(''), grants: { types: ['portal'] } });
      const bool = (body.query as { bool: Record<string, unknown[]> }).bool;
      expect(bool.must_not).toContainEqual({ prefix: { 'path.raw': '/user/' } });
      expect(bool.filter).toContainEqual({ regexp: { 'path.raw': '.*/' } });
    });

    it('public: must_not both user-path and portal-suffix path', () => {
      const body = buildSearchBody({ ...baseArgs, parsed: parseQuery(''), grants: { types: ['public'] } });
      const bool = (body.query as { bool: Record<string, unknown[]> }).bool;
      expect(bool.must_not).toEqual(expect.arrayContaining([{ prefix: { 'path.raw': '/user/' } }, { regexp: { 'path.raw': '.*/' } }]));
    });

    it('user: filter user-path prefix', () => {
      const body = buildSearchBody({ ...baseArgs, parsed: parseQuery(''), grants: { types: ['user'] } });
      const bool = (body.query as { bool: Record<string, unknown[]> }).bool;
      expect(bool.filter).toContainEqual({ prefix: { 'path.raw': '/user/' } });
    });

    it('multiple types are OR-combined via nested bool should', () => {
      const body = buildSearchBody({ ...baseArgs, parsed: parseQuery(''), grants: { types: ['portal', 'user'] } });
      const bool = (body.query as { bool: Record<string, unknown[]> }).bool;
      const orClause = (bool.filter as Array<{ bool?: { should?: unknown[] } }>).find((c) => c.bool?.should);
      expect(orClause).toBeDefined();
      expect((orClause!.bool!.should as unknown[]).length).toBe(2);
    });
  });

  it('appends pathPrefix as a prefix filter ending in one slash', () => {
    for (const pathPrefix of ['/team/eng/', '/team/eng']) {
      const body = buildSearchBody({ ...baseArgs, parsed: parseQuery(''), pathPrefix });
      const bool = (body.query as { bool: Record<string, unknown[]> }).bool;
      expect(bool.filter).toContainEqual({ prefix: { 'path.raw': '/team/eng/' } });
    }
  });

  it('matches a pathPrefix holding wildcard characters literally', () => {
    const body = buildSearchBody({ ...baseArgs, parsed: parseQuery(''), pathPrefix: '/a\\b*?/' });
    const bool = (body.query as { bool: Record<string, unknown[]> }).bool;
    expect(bool.filter).toContainEqual({ prefix: { 'path.raw': '/a\\b*?/' } });
    expect(JSON.stringify(bool.filter)).not.toContain('wildcard');
  });

  it('wraps base query with function_score when functionScore is set', () => {
    const body = buildSearchBody({
      ...baseArgs,
      parsed: parseQuery('q'),
      functionScore: {
        fieldValueFactor: { field: 'bookmark_count', modifier: 'log1p', factor: 1, missing: 0 },
        boostMode: 'sum',
      },
    });
    expect(body.query).toHaveProperty('function_score');
    const fs = (body.query as { function_score: Record<string, unknown> }).function_score;
    expect(fs.field_value_factor).toEqual({ field: 'bookmark_count', modifier: 'log1p', factor: 1, missing: 0 });
    expect(fs.boost_mode).toBe('sum');
  });

  it('ships highlight config so query() can derive snippet', () => {
    const body = buildSearchBody({ ...baseArgs, parsed: parseQuery('q') });
    expect(body.highlight).toMatchObject({
      pre_tags: ['<mark>'],
      post_tags: ['</mark>'],
      fields: { 'body.ja': {}, body: {} },
    });
  });

  it('paging sets from / size verbatim', () => {
    const body = buildSearchBody({ parsed: parseQuery(''), from: 100, size: 25 });
    expect(body).toMatchObject({ from: 100, size: 25 });
  });

  it('asks for an exact total (track_total_hits)', () => {
    expect(buildSearchBody({ ...baseArgs, viewer }).track_total_hits).toBe(true);
  });

  it('AC-9のkeyword/type/prefix/function_score/highlight維持', () => {
    const body = buildSearchBody({
      parsed: parseQuery('hello "exact phrase" -nope'),
      pathPrefix: '/team/eng/',
      viewer,
      authorization: auth({ authority: 'legacy', modelState: 'unavailable' }),
      grants: { types: ['portal'] },
      functionScore: { fieldValueFactor: { field: 'bookmark_count', modifier: 'log1p', factor: 2, missing: 0 }, boostMode: 'sum' },
      from: 50,
      size: 50,
    });
    const fs = (body.query as { function_score: { query: { bool: Record<string, Clause[]> }; boost_mode: string } }).function_score;
    expect(fs.boost_mode).toBe('sum');
    const bool = fs.query.bool;
    expect(bool.must).toEqual([
      { multi_match: { query: 'hello', fields: defaultKeywordQueryFields, operator: 'and' } },
      { multi_match: { type: 'phrase', query: 'exact phrase', fields: defaultPhraseQueryFields, operator: 'and' } },
    ]);
    expect(bool.must_not).toEqual([
      { multi_match: { query: 'nope', fields: defaultKeywordQueryFields, operator: 'or' } },
      { prefix: { 'path.raw': '/user/' } },
    ]);
    expect(bool.filter).toEqual([{ prefix: { 'path.raw': '/team/eng/' } }, { regexp: { 'path.raw': '.*/' } }, LEGACY_CLAUSE]);
    expect(body.sort).toEqual([{ _score: 'desc' }]);
    expect(body.highlight).toEqual({ pre_tags: ['<mark>'], post_tags: ['</mark>'], fields: { 'path.ja': {}, 'body.ja': {}, body: {} } });
    expect(body._source).toEqual(['path', 'bookmark_count', 'username', 'grant']);
    expect(body).toMatchObject({ from: 50, size: 50 });
  });
});

describe('buildTimeSortedSearchBody', () => {
  const after = { updatedAt: '2026-05-01T00:00:00.000Z', id: 'aaaaaaaaaaaaaaaaaaaaaaaa' };
  const filterOf = (body: { query: Record<string, unknown> }) => (body.query as { bool: { filter?: Clause[]; must_not?: Clause[] } }).bool;
  const eligibility = [{ exists: { field: 'updated_at' } }, { exists: { field: 'page_id' } }, { term: { feed_time_eligible: true } }];

  it('keeps the ranked search clauses and adds eligibility, the upper bound and the keyset position', () => {
    const parsed = parseQuery('hello -nope "a phrase"');
    const scope = { parsed, pathPrefix: '/team', viewer, authorization: auth({ allowedPolicyIds: ['p1'] }) };
    const ranked = filterOf(buildSearchBody({ ...scope, from: 0, size: 10 }));
    const body = buildTimeSortedSearchBody({ ...scope, size: 10, after, updatedAtMax: '2026-06-01T00:00:00.000Z' });
    const timed = filterOf(body);

    expect((body.query as { bool: { must: unknown } }).bool.must).toEqual(
      (buildSearchBody({ ...scope, from: 0, size: 10 }).query as { bool: { must: unknown } }).bool.must,
    );
    expect(timed.must_not).toEqual(ranked.must_not);
    expect(timed.filter).toEqual([...(ranked.filter ?? []), ...eligibility, { range: { updated_at: { lte: '2026-06-01T00:00:00.000Z' } } }]);
    expect(body).toMatchObject({
      size: 10,
      sort: [{ updated_at: 'desc' }, { page_id: 'desc' }],
      search_after: [Date.parse(after.updatedAt), after.id],
      track_total_hits: false,
      _source: ['path'],
    });
  });

  it('omits the position and the bound when they are not given', () => {
    const body = buildTimeSortedSearchBody({ parsed: parseQuery('hello'), viewer, size: 5 });
    expect(body.search_after).toBeUndefined();
    expect(filterOf(body).filter).toEqual([LEGACY_CLAUSE, ...eligibility]);
  });

  it('applies the model authorization sets and claims like the ranked search', () => {
    const authorization = auth({ allowedPolicyIds: ['p1'], allowedClaims: [{ pageId: 'g1', policyId: 'p2' }] });
    const body = buildTimeSortedSearchBody({ parsed: parseQuery('q'), viewer, authorization, size: 5 });
    expect(filterOf(body).filter?.[0]).toEqual(authorizationClause(authorization));
  });

  it('matches nothing without a positive term, and still rejects an unusable authorization', () => {
    const body = buildTimeSortedSearchBody({ parsed: parseQuery('-nope'), viewer, size: 5 });
    expect(filterOf(body).filter).toContainEqual({ bool: { must_not: [{ match_all: {} }] } });
    expect(() => buildTimeSortedSearchBody({ parsed: parseQuery('q'), viewer, authorization: auth({ modelState: 'unavailable' }), size: 5 })).toThrow(
      /unavailable/,
    );
  });
});
