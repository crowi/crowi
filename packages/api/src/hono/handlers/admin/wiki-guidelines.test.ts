import { WIKI_GUIDELINES_MAX_LENGTH } from '@crowi/api-contract';
import { app, crowi } from 'src/test/setup';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { DEFAULT_WIKI_GUIDELINES, WIKI_GUIDELINES_CONFIG_KEY } from 'src/util/wiki-guidelines';
import request from 'supertest';

const put = (token: string | null, guidelines: unknown) => {
  const req = request(app).put('/api/admin/wiki-guidelines');
  return (token ? req.set(authHeaders(token)) : req).send({ guidelines });
};
const get = (token: string) => request(app).get('/api/wiki-guidelines').set(authHeaders(token));
const storedValue = () => (crowi.getConfig() as { crowi?: Record<string, unknown> }).crowi?.[WIKI_GUIDELINES_CONFIG_KEY];

describe('PUT /api/admin/wiki-guidelines', () => {
  let adminToken: string;
  let userToken: string;
  let snapshot: ConfigRow[];

  beforeAll(async () => {
    snapshot = await snapshotCrowiConfig(crowi);
    adminToken = (await createTestUser({ name: 'Guidelines Admin', username: 'guidelinesAdmin', email: 'guidelines-admin@example.com', admin: true }))
      .accessToken;
    userToken = (await createTestUser({ name: 'Guidelines Normal', username: 'guidelinesNormal', email: 'guidelines-normal@example.com' })).accessToken;
  });

  afterAll(async () => {
    await restoreCrowiConfig(crowi, snapshot);
  });

  it('saves a text as custom, and a blank text resets it to the default as an empty stored value', async () => {
    const before = await snapshotCrowiConfig(crowi);
    const saved = await put(adminToken, '# Mine');
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({ guidelines: '# Mine', source: 'custom' });
    expect((await get(adminToken)).body).toEqual({ guidelines: '# Mine', source: 'custom' });

    const reset = await put(adminToken, '  \n ');
    expect(reset.body).toEqual({ guidelines: DEFAULT_WIKI_GUIDELINES, source: 'default' });
    expect((await get(adminToken)).body.source).toBe('default');
    expect(storedValue()).toBe('');

    // The only row this feature adds or changes is its own key.
    const after = await snapshotCrowiConfig(crowi);
    const beforeByKey = new Map(before.map((r) => [r.key, r.value]));
    const changed = after.filter((r) => beforeByKey.get(r.key) !== r.value).map((r) => r.key);
    expect(changed).toEqual([WIKI_GUIDELINES_CONFIG_KEY]);
  });

  it('stores the default text (even with surrounding whitespace) as an empty value', async () => {
    await put(adminToken, 'custom first');
    const res = await put(adminToken, `\n  ${DEFAULT_WIKI_GUIDELINES}\n\n`);
    expect(res.status).toBe(200);
    expect(res.body.source).toBe('default');
    expect(storedValue()).toBe('');
  });

  it('rejects a text over the limit with 400 and keeps the previous value; accepts exactly the limit', async () => {
    await put(adminToken, 'previous');
    const tooLong = await put(adminToken, 'あ'.repeat(WIKI_GUIDELINES_MAX_LENGTH + 1));
    expect(tooLong.status).toBe(400);
    expect(storedValue()).toBe('previous');

    const exact = await put(adminToken, 'あ'.repeat(WIKI_GUIDELINES_MAX_LENGTH));
    expect(exact.status).toBe(200);
    expect(exact.body.source).toBe('custom');
  });

  it('500 and unchanged memory when the Mongo write fails', async () => {
    await put(adminToken, 'kept');
    const Config = crowi.model('Config');
    const spy = jest.spyOn(Config, 'updateByParams').mockRejectedValue(new Error('mongo down'));
    try {
      const res = await put(adminToken, '   ');
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toContain('kept');
      expect(storedValue()).toBe('kept');
    } finally {
      spy.mockRestore();
      await put(adminToken, '');
    }
  });

  it('403 for a non-admin and 401 without credentials', async () => {
    expect((await put(userToken, 'x')).status).toBe(403);
    expect((await put(null, 'x')).status).toBe(401);
  });
});
