import type { PageAutocompleteCandidate } from 'src/repository/page-repository';
import type { RankedPageAutocompleteCandidate } from 'src/service/page-autocomplete';

import { handlePageAutocomplete, toPageAutocompleteResponse } from './page-autocomplete';

const ranked = (path: string, leaf: string, storedUpdatedAt: unknown = undefined, score = 10): RankedPageAutocompleteCandidate => {
  const candidate: PageAutocompleteCandidate = { id: `id:${path}`, path, storedUpdatedAt };
  return { candidate, leaf, score };
};

describe('toPageAutocompleteResponse', () => {
  const [a, b, c, d] = toPageAutocompleteResponse([
    ranked('/team/doc', 'doc', new Date('2026-01-02T03:04:05Z'), 7),
    ranked('doc', 'doc', '2026-02-03'),
    ranked('/', '', ''),
    ranked('/team/', 'team', null),
  ]).results;

  it('shows the leaf after the path only when it differs from the path and is not empty', () => {
    expect(a.display).toBe('/team/doc — doc');
    expect(b.display).toBe('doc');
    expect(c.display).toBe('/');
    expect(d.display).toBe('/team/ — team');
  });

  it('projects id, label and score', () => {
    expect(a).toMatchObject({ id: 'id:/team/doc', label: '/team/doc', score: 7 });
  });

  it('writes the stored time as toISOStringOrNull does: a date as ISO, a string as it is, an empty or missing value as null', () => {
    expect([a, b, c, d].map((r) => r.modifiedAt)).toEqual(['2026-01-02T03:04:05.000Z', '2026-02-03', null, null]);
    expect(toPageAutocompleteResponse([ranked('/x', 'x', undefined)]).results[0].modifiedAt).toBeNull();
  });

  it('answers an empty list as an empty result and carries no avatar', () => {
    expect(toPageAutocompleteResponse([])).toEqual({ results: [] });
    expect('avatar' in a).toBe(false);
  });

  it('reads the stored time of the rows it is given only', () => {
    const poison = {
      toString: () => {
        throw new Error('read');
      },
    };
    expect(() => toPageAutocompleteResponse([ranked('/x', 'x', new Date(0))])).not.toThrow();
    expect(() => toPageAutocompleteResponse([ranked('/x', 'x', poison)])).toThrow('read');
  });
});

describe('handlePageAutocomplete', () => {
  const input = { actorId: 'a', q: 'x', anchor: 'substring', limit: 1 } as const;

  it('maps what the service returns', async () => {
    expect(await handlePageAutocomplete(input, async () => [ranked('/x', 'x')])).toEqual({
      results: [{ id: 'id:/x', label: '/x', display: '/x — x', modifiedAt: null, score: 10 }],
    });
    expect(await handlePageAutocomplete(input, async () => [])).toEqual({ results: [] });
  });

  it('lets a failure of the service or of the mapping through', async () => {
    await expect(handlePageAutocomplete(input, async () => Promise.reject(new Error('service')))).rejects.toThrow('service');
    await expect(handlePageAutocomplete(input, async () => [ranked('/x', 'x', new Date(Number.NaN))])).rejects.toThrow(RangeError);
  });
});
