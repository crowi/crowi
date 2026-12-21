import type { AuthProfileInspection } from '../index';
import { createOAuth2Driver } from './auth';

const options = {
  buttonLabel: 'Example',
  authorizeUrl: 'https://example.com/authorize',
  tokenUrl: 'https://example.com/token',
  getClientConfig: () => null,
  fetchProfile: async () => ({ ok: false as const, reason: 'unused' }),
};

const inspection: AuthProfileInspection = {
  result: { ok: false, reason: 'unused' },
  group: { kind: 'not-a-member' },
  requiredExternalRoles: ['1'],
};

describe('inspectProfile', () => {
  it('is passed through by createOAuth2Driver as is', () => {
    const inspectProfile = async () => inspection;

    expect(createOAuth2Driver({ ...options, inspectProfile }).inspectProfile).toBe(inspectProfile);
  });

  it('is absent from a driver built without one', () => {
    expect(createOAuth2Driver(options)).not.toHaveProperty('inspectProfile');
  });
});
