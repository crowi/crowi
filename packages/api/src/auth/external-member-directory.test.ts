import type { ExternalMemberDirectory } from '@crowi/plugin-api';
import { fakeAuthDriver, fakeMemberDirectory, useAuthRegistry } from 'src/test/role-sync-fixtures';
import { crowi } from 'src/test/setup';
import * as loggerModule from 'src/util/logger';
import {
  listExternalGroupRoles,
  listFederatedAuthProviders,
  lookupExternalMember,
  normalizeExternalMemberLookup,
  normalizeExternalRoleList,
  resolveMemberDirectory,
} from './external-member-directory';

const warn = jest.fn();

beforeEach(() => {
  warn.mockClear();
  jest.spyOn(loggerModule, 'createLogger').mockReturnValue({ warn, info: jest.fn(), error: jest.fn(), debug: jest.fn() });
});

afterEach(() => jest.restoreAllMocks());

const named = (overrides: Partial<ExternalMemberDirectory>) => ({ provider: 'fake', source: fakeMemberDirectory(overrides) });
const failed = (reason: string) => ({ kind: 'failed', reason });
const throws = () => {
  throw new Error('bot-token-secret');
};

describe('normalizeExternalMemberLookup', () => {
  it('keeps the three declared shapes and drops anything else a plugin adds', () => {
    expect(normalizeExternalMemberLookup({ kind: 'member', externalRoles: ['1', '2'], gate: 'pending', token: 'x' })).toEqual({
      kind: 'member',
      externalRoles: ['1', '2'],
      gate: 'pending',
    });
    expect(normalizeExternalMemberLookup({ kind: 'not-a-member', body: 'x' })).toEqual({ kind: 'not-a-member' });
    expect(normalizeExternalMemberLookup({ kind: 'failed', reason: 'rate-limited', body: 'x' })).toEqual(failed('rate-limited'));
  });

  it.each([
    undefined,
    null,
    'member',
    { kind: 'other' },
    { kind: 'failed', reason: 'because' },
    { kind: 'member', externalRoles: ['1'] },
    { kind: 'member', externalRoles: ['1'], gate: 'maybe' },
    { kind: 'member', gate: 'admitted' },
    { kind: 'member', externalRoles: 'abc', gate: 'admitted' },
    { kind: 'member', externalRoles: ['has space'], gate: 'admitted' },
    { kind: 'member', externalRoles: Array.from({ length: 251 }, (_, i) => String(i)), gate: 'admitted' },
  ])('reads %p as malformed', (value) => {
    expect(normalizeExternalMemberLookup(value)).toEqual(failed('malformed'));
  });
});

describe('normalizeExternalRoleList', () => {
  const list = (roles: unknown) => normalizeExternalRoleList({ kind: 'ok', roles });
  const many = (count: number) => Array.from({ length: count }, (_, i) => ({ id: String(i), name: `role ${i}` }));

  it('keeps up to 250 roles, with names of up to 100 code points', () => {
    expect(list(many(250))).toEqual({ kind: 'ok', roles: many(250) });
    const longest = [{ id: '1', name: '\u{1F600}'.repeat(100) }];
    expect(list(longest)).toEqual({ kind: 'ok', roles: longest });
    expect(normalizeExternalRoleList({ kind: 'failed', reason: 'auth-failed' })).toEqual(failed('auth-failed'));
  });

  it.each([
    ['251 roles', many(251)],
    ['a non-array', {}],
    ['a non-object role', ['1']],
    ['a bad id', [{ id: 'has space', name: 'a' }]],
    ['a missing name', [{ id: '1' }]],
    ['an empty name', [{ id: '1', name: '' }]],
    ['a name of 101 code points', [{ id: '1', name: '\u{1F600}'.repeat(101) }]],
  ])('reads %s as malformed', (_label, roles) => {
    expect(list(roles)).toEqual(failed('malformed'));
  });
});

describe('calling a plugin', () => {
  it('turns a throw into `unknown` and an unexpected value into `malformed`', async () => {
    expect(await lookupExternalMember(named({ lookupMember: async () => throws() }), '1')).toEqual(failed('unknown'));
    expect(await lookupExternalMember(named({ lookupMember: throws }), '1')).toEqual(failed('unknown'));
    expect(await lookupExternalMember(named({ lookupMember: async () => ({}) as never }), '1')).toEqual(failed('malformed'));
    expect(await listExternalGroupRoles(named({ listRoles: async () => throws() }))).toEqual(failed('unknown'));
    expect(await listExternalGroupRoles(named({ listRoles: async () => [] as never }))).toEqual(failed('malformed'));
  });

  it('logs a failure with the provider, the operation and the reason only', async () => {
    await lookupExternalMember(named({ lookupMember: async () => throws() }), '123456789012345678');
    await listExternalGroupRoles(named({ listRoles: async () => ({ kind: 'failed', reason: 'auth-failed' }) }));
    await lookupExternalMember(named({}), '123456789012345678');

    expect(warn.mock.calls).toEqual([
      ['external member directory lookup failed', { provider: 'fake', operation: 'lookupMember', reason: 'unknown' }],
      ['external member directory lookup failed', { provider: 'fake', operation: 'listRoles', reason: 'auth-failed' }],
    ]);
  });
});

describe('which providers offer a directory', () => {
  beforeEach(() => {
    const syncing = (memberDirectory?: ExternalMemberDirectory) => fakeAuthDriver({ syncsExternalRoles: true, memberDirectory });
    useAuthRegistry(crowi, {
      ready: syncing(fakeMemberDirectory()),
      'no-directory': syncing(),
      unconfigured: syncing(fakeMemberDirectory({ isConfigured: () => false })),
      broken: fakeAuthDriver({ syncsExternalRoles: true, memberDirectory: fakeMemberDirectory({ isConfigured: throws }), getClientConfig: throws }),
      plain: fakeAuthDriver({ memberDirectory: fakeMemberDirectory() }),
      password: { kind: 'credential', fields: [], verify: async () => ({ ok: false, reason: 'n/a' }) },
    });
  });

  it('resolves each registration', () => {
    const outcome = (name: string) => {
      const resolved = resolveMemberDirectory(crowi, name);
      return resolved.kind === 'unavailable' ? resolved.reason : resolved.kind;
    };
    expect(['missing', 'password', 'plain', 'no-directory', 'unconfigured', 'broken', 'ready'].map(outcome)).toEqual([
      'unknown-provider',
      'unknown-provider',
      'not-role-syncing',
      'no-directory',
      'not-configured',
      'not-configured',
      'ready',
    ]);
  });

  it('lists every redirect provider, even one whose settings cannot be read', () => {
    expect(listFederatedAuthProviders(crowi).map(({ name, configured, directory }) => [name, configured, directory])).toEqual([
      ['broken', false, 'unconfigured'],
      ['no-directory', false, 'absent'],
      ['plain', false, 'absent'],
      ['ready', false, 'configured'],
      ['unconfigured', false, 'unconfigured'],
    ]);
  });
});
