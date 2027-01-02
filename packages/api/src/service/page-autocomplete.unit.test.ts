import type { PageAutocompleteCandidate } from 'src/repository/page-repository';
import type { PageListReadAuthorizer } from 'src/service/page-list-read-authorizer';
import type { PageListReadScope } from 'src/service/page-list-read-scope';
import { createInMemoryPageAutocompleteRepository, describePageAutocompleteRepositoryContract } from 'src/test/page-list-repository-contract';

import { createPageAutocompleteService, pathLeaf, rankPageAutocompleteCandidates } from './page-autocomplete';

describePageAutocompleteRepositoryContract('fake', async (fixture) => ({
  repository: createInMemoryPageAutocompleteRepository(fixture),
  cleanup: async () => undefined,
}));

const candidate = (path: string, storedUpdatedAt: unknown = undefined): PageAutocompleteCandidate => ({ id: `id:${path}`, path, storedUpdatedAt });
const ranked = (paths: string[], q: string, limit: number) =>
  rankPageAutocompleteCandidates(
    paths.map((path) => candidate(path)),
    q,
    limit,
  ).map((r) => [r.candidate.path, r.score]);

describe('pathLeaf', () => {
  it.each([
    ['/a/b', 'b'],
    ['/a/b/', 'b'],
    ['/a/b//', 'b'],
    ['/a', 'a'],
    ['a', 'a'],
    ['/', ''],
    ['', ''],
    ['//', ''],
  ])('%j has the leaf %j', (path, leaf) => expect(pathLeaf(path)).toBe(leaf));
});

describe('rankPageAutocompleteCandidates', () => {
  const paths = ['/other', '/f-o-o/x', '/afoo/x', '/bar/foo-value', '/foobar', '/foo', 'foo'];

  it('scores the whole path and the leaf, best first, a tie ordered by path', () => {
    expect(ranked(paths, 'foo', 10)).toEqual([
      ['foo', 380],
      ['/foo', 365],
      ['/bar/foo-value', 315],
      ['/foobar', 315],
      ['/afoo/x', 230],
      ['/f-o-o/x', 130],
    ]);
  });

  it('drops a candidate that does not score, and slices after ranking: the last-listed best candidate survives limit 1', () => {
    expect(ranked(['/other', '/foobar', 'foo'], 'foo', 1)).toEqual([['foo', 380]]);
    expect(ranked(['/other'], 'foo', 10)).toEqual([]);
  });

  it('gives a root or trailing-slash path its own leaf', () => {
    const [root] = rankPageAutocompleteCandidates([candidate('/')], '/', 5);
    expect(root.leaf).toBe('');
    const [slash] = rankPageAutocompleteCandidates([candidate('/a/foo/')], 'foo', 5);
    expect(slash.leaf).toBe('foo');
  });

  it('never reads or changes the stored time, so an invalid or throwing value ranks like any other', () => {
    const throwing = {
      get updatedAt(): never {
        throw new Error('read');
      },
    };
    const withValues = [
      candidate('/foo', new Date(Number.NaN)),
      candidate('/foobar', throwing),
      candidate('/foo-x', {
        toString: () => {
          throw new Error('read');
        },
      }),
    ];
    const plain = [candidate('/foo'), candidate('/foobar'), candidate('/foo-x')];
    const order = (list: readonly PageAutocompleteCandidate[]) => rankPageAutocompleteCandidates(list, 'foo', 10).map((r) => r.candidate.path);
    expect(order(withValues)).toEqual(order(plain));
  });

  it('does not change its input', () => {
    const input = Object.freeze(paths.map((path) => Object.freeze(candidate(path))));
    expect(() => rankPageAutocompleteCandidates(input, 'foo', 3)).not.toThrow();
  });
});

const ACTOR = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const scopeOf = (actorId: string, lifecycle: 'live' | 'any' = 'live'): PageListReadScope => ({ kind: 'legacy', authority: 'legacy', actorId, lifecycle });
const build = (authorizer?: PageListReadAuthorizer, found: readonly PageAutocompleteCandidate[] = []) => {
  const issue =
    authorizer ??
    jest.fn<ReturnType<PageListReadAuthorizer>, Parameters<PageListReadAuthorizer>>(async ({ actorId, lifecycle }) => scopeOf(actorId, lifecycle));
  const findAutocompleteCandidates = jest.fn(async (_q: string, _anchor: 'substring' | 'prefix', _scope: PageListReadScope, _wanted?: number) => found);
  return { autocomplete: createPageAutocompleteService({ authorizer: issue, pages: { findAutocompleteCandidates } }), issue, findAutocompleteCandidates };
};

describe('createPageAutocompleteService', () => {
  it('issues one live scope, passes the query, anchor and that very scope to the candidate scan once, and ranks what it returns', async () => {
    const { autocomplete, issue, findAutocompleteCandidates } = build(undefined, [candidate('/other'), candidate('/foo')]);
    const results = await autocomplete({ actorId: ACTOR, q: 'foo', anchor: 'prefix', limit: 5 });
    expect(results.map((r) => r.candidate.path)).toEqual(['/foo']);
    expect(issue).toHaveBeenCalledTimes(1);
    expect(issue).toHaveBeenCalledWith({ actorId: ACTOR, lifecycle: 'live' });
    expect(findAutocompleteCandidates).toHaveBeenCalledTimes(1);
    const [q, anchor, scope, wanted] = findAutocompleteCandidates.mock.calls[0];
    expect([q, anchor, wanted]).toEqual(['foo', 'prefix', 5]);
    expect(scope).toBe(await (issue as jest.Mock).mock.results[0].value);
  });

  it('scans nothing when the authorizer rejects, or issues a scope for another actor or lifecycle', async () => {
    const rejecting = build(async () => Promise.reject(new Error('unresolved')));
    await expect(rejecting.autocomplete({ actorId: ACTOR, q: 'x', anchor: 'substring', limit: 1 })).rejects.toThrow('unresolved');
    for (const issued of [scopeOf('bbbbbbbbbbbbbbbbbbbbbbbb'), scopeOf(ACTOR, 'any')]) {
      const wrong = build(async () => issued);
      await expect(wrong.autocomplete({ actorId: ACTOR, q: 'x', anchor: 'substring', limit: 1 })).rejects.toThrow();
      expect(wrong.findAutocompleteCandidates).not.toHaveBeenCalled();
    }
  });

  it('a denied scope is an ordinary empty result, and a scan failure propagates', async () => {
    const denied = build(async ({ actorId }) => ({ kind: 'denied', authority: 'legacy', actorId, lifecycle: 'live' }));
    expect(await denied.autocomplete({ actorId: ACTOR, q: 'x', anchor: 'substring', limit: 1 })).toEqual([]);
    const failing = build();
    failing.findAutocompleteCandidates.mockRejectedValueOnce(new Error('scan'));
    await expect(failing.autocomplete({ actorId: ACTOR, q: 'x', anchor: 'substring', limit: 1 })).rejects.toThrow('scan');
  });
});
