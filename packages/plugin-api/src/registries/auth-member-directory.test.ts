import type { ExternalDirectoryFailureReason, ExternalGroupRole, ExternalMemberDirectory, ExternalMemberLookup, ExternalRoleListResult } from '../index';
import { createOAuth2Driver, createOidcDriver } from './auth';

const reason: ExternalDirectoryFailureReason = 'not-configured';
const groupRole: ExternalGroupRole = { id: '1', name: 'Editors' };
const lookup: ExternalMemberLookup = { kind: 'failed', reason };
const roleList: ExternalRoleListResult = { kind: 'ok', roles: [groupRole] };
const memberDirectory: ExternalMemberDirectory = {
  isConfigured: () => true,
  lookupMember: async () => lookup,
  listRoles: async () => roleList,
};

const oauth2Options = {
  buttonLabel: 'Example',
  authorizeUrl: 'https://example.com/authorize',
  tokenUrl: 'https://example.com/token',
  getClientConfig: () => null,
  fetchProfile: async () => ({ ok: false as const, reason: 'unused' }),
};
const oidcOptions = {
  buttonLabel: 'Example',
  discoveryUrl: 'https://example.com/.well-known/openid-configuration',
  getClientConfig: () => null,
};

describe('memberDirectory', () => {
  it.each([
    ['createOAuth2Driver', () => createOAuth2Driver({ ...oauth2Options, memberDirectory })],
    ['createOidcDriver', () => createOidcDriver({ ...oidcOptions, memberDirectory })],
  ])('is passed through by %s as is', (_name, build) => {
    expect(build().memberDirectory).toBe(memberDirectory);
  });

  it.each([
    ['createOAuth2Driver', () => createOAuth2Driver(oauth2Options)],
    ['createOidcDriver', () => createOidcDriver(oidcOptions)],
  ])('is absent from a driver %s builds without one', (_name, build) => {
    expect(build()).not.toHaveProperty('memberDirectory');
  });
});
