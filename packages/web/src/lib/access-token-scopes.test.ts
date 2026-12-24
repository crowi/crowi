// @vitest-environment node
import { ISSUABLE_SCOPES, isExplicitPermissionScope } from '@crowi/api-contract';
import { describe, expect, it } from 'vitest';

import { isScopeImplied, minimalScopes, uncheckScope } from './access-token-scopes';

// Explicit permission scopes (`roles:read`, `roles:propose`, `page-access:propose`) are covered by neither umbrella.
const EXPLICIT = ISSUABLE_SCOPES.filter(isExplicitPermissionScope);
const RESOURCE_READS = ISSUABLE_SCOPES.filter((s) => s.endsWith(':read') && !isExplicitPermissionScope(s));
const RESOURCE_WRITES = ISSUABLE_SCOPES.filter((s) => s.endsWith(':write'));

describe('isScopeImplied (AC-9)', () => {
  it('umbrella read covers every resource read but no write', () => {
    const selected = new Set(['read']);
    for (const s of RESOURCE_READS) expect(isScopeImplied(s, selected)).toBe(true);
    for (const s of RESOURCE_WRITES) expect(isScopeImplied(s, selected)).toBe(false);
    for (const s of EXPLICIT) expect(isScopeImplied(s, selected)).toBe(false);
    expect(isScopeImplied('write', selected)).toBe(false);
  });

  it('a scope never implies itself', () => {
    expect(isScopeImplied('read', new Set(['read']))).toBe(false);
    expect(isScopeImplied('pages:write', new Set(['pages:write']))).toBe(false);
  });

  it('umbrella write covers every other issuable scope apart from the explicit ones, including umbrella read', () => {
    const selected = new Set(['write']);
    for (const s of ISSUABLE_SCOPES) {
      expect(isScopeImplied(s, selected)).toBe(s !== 'write' && !isExplicitPermissionScope(s));
    }
  });

  it('a resource write covers only the same resource read', () => {
    const selected = new Set(['pages:write']);
    expect(isScopeImplied('pages:read', selected)).toBe(true);
    expect(isScopeImplied('comments:read', selected)).toBe(false);
    expect(isScopeImplied('read', selected)).toBe(false);
  });
});

describe('uncheckScope (AC-9)', () => {
  it('unchecking write keeps everything it covered as explicit selections', () => {
    const next = uncheckScope('write', new Set(['read', 'write']));
    expect([...next].sort()).toEqual(ISSUABLE_SCOPES.filter((s) => s !== 'write' && !isExplicitPermissionScope(s)).sort());
  });

  it('unchecking read promotes the resource reads', () => {
    const next = uncheckScope('read', new Set(['read']));
    expect([...next].sort()).toEqual([...RESOURCE_READS].sort());
  });

  it('unchecking a scope that covers nothing only removes it', () => {
    const next = uncheckScope('pages:read', new Set(['pages:read', 'comments:read']));
    expect([...next]).toEqual(['comments:read']);
  });

  it('does not mutate the input', () => {
    const selected = new Set(['write']);
    uncheckScope('write', selected);
    expect([...selected]).toEqual(['write']);
  });
});

describe('minimalScopes (AC-9)', () => {
  it('drops scopes another selected scope satisfies, in catalog order', () => {
    expect(minimalScopes(new Set(['pages:write', 'pages:read']))).toEqual(['pages:write']);
    expect(minimalScopes(new Set(['read', ...RESOURCE_READS]))).toEqual(['read']);
    expect(minimalScopes(new Set(['profile:read', 'comments:write', 'pages:read']))).toEqual(['pages:read', 'comments:write', 'profile:read']);
  });

  it('keeps both umbrellas, since the display-only write-covers-read rule is not used here', () => {
    expect(minimalScopes(new Set(['write', 'read']))).toEqual(['read', 'write']);
  });

  it('returns an empty list for an empty selection', () => {
    expect(minimalScopes(new Set())).toEqual([]);
  });
});
