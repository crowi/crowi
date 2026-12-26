import type { AuthDriver, OAuth2AuthDriver, OidcAuthDriver } from '@crowi/plugin-api';

import { classifyExternalRoles, EXTERNAL_ROLES_MAX, isRoleSyncingDriver, normalizeExternalRoles } from './external-roles';

const oauth2: OAuth2AuthDriver = {
  kind: 'oauth2',
  buttonLabel: 'OAuth2',
  authorizeUrl: 'https://idp.example.com/authorize',
  tokenUrl: 'https://idp.example.com/token',
  scopes: [],
  getClientConfig: () => null,
  fetchProfile: async () => ({ ok: false, reason: 'n/a' }),
};

const oidc: OidcAuthDriver = {
  kind: 'oidc',
  buttonLabel: 'OIDC',
  discoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
  scopes: [],
  pkce: true,
  getClientConfig: () => null,
  getConfiguration: async () => null,
};

const credential: AuthDriver = { kind: 'credential', fields: [], verify: async () => ({ ok: false, reason: 'n/a' }) };

const ids = (count: number) => Array.from({ length: count }, (_, i) => `role-${i}`);

describe('normalizeExternalRoles', () => {
  it('reads undefined as no report and an empty array as a report of no roles', () => {
    expect(normalizeExternalRoles(undefined)).toEqual({ kind: 'absent' });
    expect(normalizeExternalRoles([])).toEqual({ kind: 'report', roles: [] });
  });

  it('folds duplicates keeping the first occurrence order', () => {
    expect(normalizeExternalRoles(['b', 'a', 'b', '!~', 'a'])).toEqual({ kind: 'report', roles: ['b', 'a', '!~'] });
  });

  it('accepts the largest list and the longest id', () => {
    const longest = 'x'.repeat(256);
    expect(normalizeExternalRoles(ids(EXTERNAL_ROLES_MAX))).toEqual({ kind: 'report', roles: ids(EXTERNAL_ROLES_MAX) });
    expect(normalizeExternalRoles([longest])).toEqual({ kind: 'report', roles: [longest] });
  });

  it.each([
    ['null', null],
    ['a string', 'role-1'],
    ['an object', { 0: 'role-1', length: 1 }],
    ['251 entries', ids(EXTERNAL_ROLES_MAX + 1)],
    ['251 entries that fold into one', Array.from({ length: EXTERNAL_ROLES_MAX + 1 }, () => 'role-1')],
    ['a non-string entry', ['role-1', 2]],
    ['an empty entry', ['role-1', '']],
    ['an entry with a space', ['role-1', 'role 2']],
    ['a non-ASCII entry', ['role-1', 'ロール']],
    ['an entry with a trailing newline', ['role-1\n']],
    ['a 257-character entry', ['role-1', 'x'.repeat(257)]],
  ])('rejects %s as a whole, without dropping or truncating', (_label, raw) => {
    expect(normalizeExternalRoles(raw)).toEqual({ kind: 'invalid' });
  });
});

describe('classifyExternalRoles', () => {
  it.each([
    ['oauth2', oauth2],
    ['oidc', oidc],
  ])('normalises the report of a declaring %s driver', (_label, driver) => {
    const declaring: AuthDriver = { ...driver, syncsExternalRoles: true };
    expect(isRoleSyncingDriver(declaring)).toBe(true);
    expect(classifyExternalRoles(declaring, ['a', 'a'])).toEqual({ kind: 'report', roles: ['a'] });
    expect(classifyExternalRoles(declaring, null)).toEqual({ kind: 'invalid' });
  });

  it.each([
    ['an undeclared oauth2 driver', oauth2],
    ['an undeclared oidc driver', oidc],
    ['a credential driver', credential],
    ['a missing driver', undefined],
  ])('ignores whatever %s reports', (_label, driver) => {
    expect(isRoleSyncingDriver(driver)).toBe(false);
    expect(classifyExternalRoles(driver, ['a'])).toEqual({ kind: 'absent' });
    expect(classifyExternalRoles(driver, null)).toEqual({ kind: 'absent' });
  });
});
