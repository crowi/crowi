import { authorizeBindingCookieOptions, planExternalScopeChoice, resolveSelectedScopes, scopeChoiceOptions } from './oauth-authorize-context';

const BOTH = ['pages:read', 'pages:write'];
const READ_WRITE_OPTIONS = { scopes: BOTH, preselect: 'read_write' };
const READ_ONLY = { scopes: ['pages:read'], preselect: 'read' };
const WRITE_ONLY = { scopes: ['pages:write'], preselect: 'read_write' as const };
const external = { source: 'cimd' as const };
const seeded = { source: 'seeded' as const };

describe('planExternalScopeChoice', () => {
  it('plans the external scope options and the preselected choice', () => {
    expect(planExternalScopeChoice(undefined, BOTH)).toEqual(READ_WRITE_OPTIONS);
    expect(planExternalScopeChoice('   ', BOTH)).toEqual(READ_WRITE_OPTIONS);
    expect(planExternalScopeChoice('pages:read', BOTH)).toEqual(READ_ONLY);
    expect(planExternalScopeChoice('pages:write', BOTH)).toEqual(READ_WRITE_OPTIONS);
    expect(planExternalScopeChoice('admin:read unknown', BOTH)).toEqual({ scopes: BOTH, preselect: 'read' });
    expect(planExternalScopeChoice('pages:read pages:write', ['pages:read'])).toEqual(READ_ONLY);
    expect(planExternalScopeChoice(undefined, ['pages:write'])).toEqual(WRITE_ONLY);
    expect(planExternalScopeChoice(undefined, [])).toBeNull();

    expect(scopeChoiceOptions(BOTH)).toEqual(['read', 'read_write']);
    expect(scopeChoiceOptions(READ_ONLY.scopes)).toEqual(['read']);
    expect(scopeChoiceOptions(WRITE_ONLY.scopes)).toEqual(['read_write']);
  });

  it('offers adding files together with writing pages, also to a request that names only one of them', () => {
    const all = [...BOTH, 'attachments:write'];
    for (const requested of ['pages:read pages:write', 'pages:write', 'pages:read attachments:write', undefined]) {
      expect([requested, planExternalScopeChoice(requested, all)]).toEqual([requested, { scopes: all, preselect: 'read_write' }]);
    }
    expect(planExternalScopeChoice('pages:read', all)).toEqual(READ_ONLY);
    const context = { scopes: all, scopePreselect: 'read_write' as const };
    expect(resolveSelectedScopes(context, external, undefined)).toEqual(all);
    expect(resolveSelectedScopes(context, external, 'pages:read')).toEqual(['pages:read']);
  });

  it('marks the binding cookie Secure in production only', () => {
    expect(authorizeBindingCookieOptions('production').secure).toBe(true);
    expect(authorizeBindingCookieOptions('development').secure).toBe(false);
  });

  it('grants only a choice the context offers, and all of a seeded context', () => {
    const both = { scopes: BOTH, scopePreselect: 'read' as const };
    expect(resolveSelectedScopes(both, external, undefined)).toEqual(['pages:read']);
    expect(resolveSelectedScopes(both, external, 'pages:read')).toEqual(['pages:read']);
    expect(resolveSelectedScopes(both, external, ' attachments:write pages:write  pages:read ')).toEqual(BOTH);
    for (const scope of ['pages:write', 'unknown', '  ', 'pages:read admin:read']) {
      expect([scope, resolveSelectedScopes(both, external, scope)]).toEqual([scope, null]);
    }
    expect(resolveSelectedScopes({ scopes: ['pages:read'], scopePreselect: 'read' }, external, 'pages:read pages:write attachments:write')).toBeNull();

    const writeOnly = { scopes: WRITE_ONLY.scopes, scopePreselect: WRITE_ONLY.preselect };
    expect(resolveSelectedScopes(writeOnly, external, 'pages:read pages:write attachments:write')).toEqual(['pages:write']);
    expect(resolveSelectedScopes(writeOnly, external, 'pages:read')).toBeNull();

    const cli = { scopes: BOTH, scopePreselect: null };
    expect(resolveSelectedScopes(cli, seeded, undefined)).toEqual(BOTH);
    expect(resolveSelectedScopes(cli, seeded, 'pages:write pages:read')).toEqual(BOTH);
    expect(resolveSelectedScopes(cli, seeded, 'pages:read')).toBeNull();
    expect(resolveSelectedScopes(cli, seeded, '')).toBeNull();
  });
});
