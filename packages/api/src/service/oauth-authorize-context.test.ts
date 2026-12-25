import { authorizeBindingCookieOptions, planExternalScopeChoice, resolveSelectedScopes, scopeChoiceOptions } from './oauth-authorize-context';

const BOTH = ['pages:read', 'pages:write'];
const READ_WRITE_OPTIONS = { scopes: BOTH, preselect: 'read_write' };
const READ_ONLY = { scopes: ['pages:read'], preselect: 'read' };
const WRITE_ONLY = { scopes: ['pages:write'], preselect: 'read_write' as const };
const external = { source: 'cimd' as const };
const seeded = { source: 'seeded' as const };

const ALL = ['pages:read', 'pages:write', 'attachments:write', 'feeds:read', 'feeds:write'];
const ALL_READ = ['pages:read', 'feeds:read'];

describe('planExternalScopeChoice', () => {
  it('offers both choices with the feed scopes and narrows to what the client holds', () => {
    expect(planExternalScopeChoice(undefined, ALL)).toEqual({ scopes: ALL, preselect: 'read_write' });
    expect(planExternalScopeChoice('pages:write', ALL)).toEqual({
      scopes: ['pages:read', 'pages:write', 'attachments:write', 'feeds:read'],
      preselect: 'read_write',
    });
    expect(planExternalScopeChoice('attachments:write', ALL)).toEqual({
      scopes: ['pages:read', 'pages:write', 'attachments:write', 'feeds:read'],
      preselect: 'read_write',
    });
    expect(planExternalScopeChoice('feeds:write', ALL)).toEqual({ scopes: ['pages:read', 'feeds:read', 'feeds:write'], preselect: 'read_write' });
    expect(planExternalScopeChoice(ALL_READ.join(' '), ALL)).toEqual({ scopes: ALL_READ, preselect: 'read' });

    expect(scopeChoiceOptions(ALL)).toEqual(['read', 'read_write']);
    expect(scopeChoiceOptions(BOTH)).toEqual(['read', 'read_write']);
    expect(scopeChoiceOptions(['feeds:read', 'feeds:write'])).toEqual(['read', 'read_write']);
    expect(scopeChoiceOptions(['feeds:read'])).toEqual(['read']);
    expect(scopeChoiceOptions(['feeds:write'])).toEqual(['read_write']);

    const context = { scopes: ALL, scopePreselect: 'read' as const };
    expect(resolveSelectedScopes(context, external, ALL_READ.join(' '))).toEqual(ALL_READ);
    expect(resolveSelectedScopes(context, external, ALL.join(' '))).toEqual(ALL);
    expect(resolveSelectedScopes(context, external, BOTH.join(' '))).toBeNull();
    // A client that does not hold the feed scopes is granted only the page scopes it has.
    const pagesOnly = { scopes: BOTH, scopePreselect: 'read' as const };
    expect(resolveSelectedScopes(pagesOnly, external, ALL_READ.join(' '))).toEqual(['pages:read']);
    expect(resolveSelectedScopes(pagesOnly, external, ALL.join(' '))).toEqual(BOTH);
  });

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
    expect(resolveSelectedScopes(context, external, ALL_READ.join(' '))).toEqual(['pages:read']);
  });

  it('marks the binding cookie Secure in production only', () => {
    expect(authorizeBindingCookieOptions('production').secure).toBe(true);
    expect(authorizeBindingCookieOptions('development').secure).toBe(false);
  });

  it('grants only a choice the context offers, and all of a seeded context', () => {
    const both = { scopes: BOTH, scopePreselect: 'read' as const };
    expect(resolveSelectedScopes(both, external, undefined)).toEqual(['pages:read']);
    expect(resolveSelectedScopes(both, external, 'feeds:read pages:read')).toEqual(['pages:read']);
    expect(resolveSelectedScopes(both, external, ' feeds:write pages:write attachments:write  feeds:read pages:read ')).toEqual(BOTH);
    for (const scope of ['pages:write', 'pages:read', 'pages:read pages:write', 'unknown', '  ', 'pages:read admin:read']) {
      expect([scope, resolveSelectedScopes(both, external, scope)]).toEqual([scope, null]);
    }
    expect(resolveSelectedScopes({ scopes: ['pages:read'], scopePreselect: 'read' }, external, ALL.join(' '))).toBeNull();

    const writeOnly = { scopes: WRITE_ONLY.scopes, scopePreselect: WRITE_ONLY.preselect };
    expect(resolveSelectedScopes(writeOnly, external, ALL.join(' '))).toEqual(['pages:write']);
    expect(resolveSelectedScopes(writeOnly, external, ALL_READ.join(' '))).toBeNull();

    const cli = { scopes: BOTH, scopePreselect: null };
    expect(resolveSelectedScopes(cli, seeded, undefined)).toEqual(BOTH);
    expect(resolveSelectedScopes(cli, seeded, 'pages:write pages:read')).toEqual(BOTH);
    expect(resolveSelectedScopes(cli, seeded, 'pages:read')).toBeNull();
    expect(resolveSelectedScopes(cli, seeded, '')).toBeNull();
  });
});
