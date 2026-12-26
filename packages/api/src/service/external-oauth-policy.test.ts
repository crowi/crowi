import { crowi } from 'src/test/setup';

import {
  DEFAULT_EXTERNAL_OAUTH_POLICY,
  EXTERNAL_CLIENT_SCOPES,
  EXTERNAL_OAUTH_POLICY_KEY,
  ExternalOAuthPolicyValidationError,
  type ExternalOAuthPolicy,
  permittedExternalScopes,
  readExternalOAuthPolicy,
  readPermittedExternalScopes,
  saveExternalOAuthPolicy,
} from './external-oauth-policy';

describe('external OAuth policy', () => {
  const Config = () => crowi.model('Config');
  const filter = { ns: 'crowi', key: EXTERNAL_OAUTH_POLICY_KEY };
  const writeRaw = (value: string) => Config().collection.updateOne(filter, { $set: { value } }, { upsert: true });

  // A row that is not JSON would stop the next boot's config load.
  afterEach(async () => {
    jest.restoreAllMocks();
    await Config().deleteMany(filter);
  });

  it('reads the policy from the database with defaults and a closed fallback', async () => {
    expect(await readExternalOAuthPolicy(crowi)).toEqual({ enabled: false, allowedHosts: [], scopeCap: 'read_write' });
    expect(DEFAULT_EXTERNAL_OAUTH_POLICY).toEqual({ enabled: false, allowedHosts: [], scopeCap: 'read_write' });

    const valid = { enabled: true, allowedHosts: ['chatgpt.com'], scopeCap: 'read_write' };
    for (const broken of [
      '{not json',
      JSON.stringify([valid]),
      'null',
      JSON.stringify({ ...valid, enabled: 'true' }),
      JSON.stringify({ ...valid, allowedHosts: [1] }),
      JSON.stringify({ ...valid, scopeCap: 'all' }),
    ]) {
      await writeRaw(broken);
      expect([broken, await readExternalOAuthPolicy(crowi)]).toEqual([broken, { enabled: false, allowedHosts: [], scopeCap: 'read' }]);
      await Config().deleteMany(filter);
    }

    // Written behind the config service's back: no in-process snapshot is consulted.
    await writeRaw(JSON.stringify(valid));
    expect(await readExternalOAuthPolicy(crowi)).toEqual(valid);
    await writeRaw(JSON.stringify({ ...valid, scopeCap: 'read' }));
    expect(await readPermittedExternalScopes(crowi)).toEqual(['pages:read', 'feeds:read']);

    jest.spyOn(Config(), 'findOne').mockImplementation(() => {
      throw new Error('db down');
    });
    await expect(readExternalOAuthPolicy(crowi)).rejects.toThrow('db down');
  });

  it('validates and normalizes the policy before saving', async () => {
    const saved = await saveExternalOAuthPolicy(crowi, { enabled: true, allowedHosts: [' ChatGPT.com ', 'chatgpt.com'], scopeCap: 'read' });
    expect(saved).toEqual({ enabled: true, allowedHosts: ['chatgpt.com'], scopeCap: 'read' });
    expect(await readExternalOAuthPolicy(crowi)).toEqual(saved);

    const base: ExternalOAuthPolicy = { enabled: false, allowedHosts: [], scopeCap: 'read_write' };
    const invalid: Array<Partial<Record<keyof ExternalOAuthPolicy, unknown>>> = [
      ...['10.0.0.1', '[::1]', '*.example.com', 'example.com:8443', 'example.com/path', 'localhost', 'a@example.com', '-a.example.com'].map((host) => ({
        allowedHosts: [host],
      })),
      { allowedHosts: Array.from({ length: 101 }, (_, i) => `h${i}.example.com`) },
      { scopeCap: 'admin' },
      { enabled: 'true' },
    ];
    for (const patch of invalid) {
      await expect(saveExternalOAuthPolicy(crowi, { ...base, ...patch } as ExternalOAuthPolicy)).rejects.toBeInstanceOf(ExternalOAuthPolicyValidationError);
    }
    expect(await readExternalOAuthPolicy(crowi)).toEqual(saved);

    const readWrite = ['pages:read', 'pages:write', 'attachments:write', 'feeds:read', 'feeds:write'];
    expect(EXTERNAL_CLIENT_SCOPES).toEqual(readWrite);
    expect(permittedExternalScopes({ ...base, scopeCap: 'read_write' })).toEqual(readWrite);
    expect(permittedExternalScopes({ ...base, scopeCap: 'read' })).toEqual(['pages:read', 'feeds:read']);
  });
});
