import { negotiateExternalScopes } from './negotiate-scopes';

describe('negotiateExternalScopes', () => {
  it('narrows requested scopes to the permitted set and falls back to the whole set', () => {
    const both = ['pages:read', 'pages:write'];
    const cases: Array<[string | undefined, string[], string[]]> = [
      ['pages:read admin:read unknown', both, ['pages:read']],
      ['pages:write pages:read pages:write', both, both],
      ['unknown', both, both],
      ['write', both, both],
      ['   ', both, both],
      ['', both, both],
      [undefined, both, both],
      ['pages:read pages:write', ['pages:read'], ['pages:read']],
      ['pages:write', ['pages:read'], ['pages:read']],
    ];
    for (const [requested, permitted, expected] of cases) {
      expect([requested, permitted, negotiateExternalScopes(requested, permitted)]).toEqual([requested, permitted, expected]);
    }
  });
});
