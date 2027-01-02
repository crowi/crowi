import { isExplicitPermissionScope, ISSUABLE_SCOPES } from '@crowi/api-contract';

import { crowi } from 'src/test/setup';
import type { OAuthClientModel } from 'src/models/oauth-client';
import { runOAuthClientSeed } from 'src/util/oauth-client-seed';

/**
 * RFC-0010 Phase 3 — crowi-cli seed is idempotent.
 * RFC-0016 Phase 0 — crowi-ios seed (trusted first-party) is idempotent and
 * does not disturb crowi-cli.
 */
describe('runOAuthClientSeed', () => {
  const OAuthClient = () => crowi.model('OAuthClient') as OAuthClientModel;

  beforeEach(async () => {
    await OAuthClient().deleteMany({ clientId: { $in: ['crowi-cli', 'crowi-ios', 'crowi-mcp'] } });
  });

  afterAll(async () => {
    await OAuthClient().deleteMany({ clientId: { $in: ['crowi-cli', 'crowi-ios', 'crowi-mcp'] } });
    // Other suites expect the seeded rows to exist.
    await runOAuthClientSeed(crowi);
  });

  it('seeds the crowi-cli public client with issuable scopes + loopback redirects', async () => {
    await runOAuthClientSeed(crowi);
    const client = await OAuthClient().findByClientId('crowi-cli');
    expect(client).toMatchObject({ source: 'seeded', status: 'active' });
    expect(client).not.toBeNull();
    expect(client?.type).toBe('public');
    expect(client?.secretHash).toBeNull();
    expect(client?.firstParty).toBe(true);
    expect(client?.trusted).toBe(false);
    expect(client?.redirectUris).toEqual(['http://127.0.0.1', 'http://localhost']);
    expect(client?.allowedScopes).toEqual([...ISSUABLE_SCOPES]);
    expect(client?.allowedScopes).not.toContain('admin:read');
  });

  it('is idempotent — a second run leaves exactly one row untouched', async () => {
    await runOAuthClientSeed(crowi);
    const first = await OAuthClient().findByClientId('crowi-cli');
    await runOAuthClientSeed(crowi);
    const count = await OAuthClient().countDocuments({ clientId: 'crowi-cli' });
    const second = await OAuthClient().findByClientId('crowi-cli');
    expect(count).toBe(1);
    expect(second?._id.toString()).toBe(first?._id.toString());
    expect(second?.createdAt.getTime()).toBe(first?.createdAt.getTime());
  });

  it('seeds crowi-ios with page-access:propose and no role scopes (public, trusted, custom-scheme redirect)', async () => {
    await runOAuthClientSeed(crowi);
    const client = await OAuthClient().findByClientId('crowi-ios');
    expect(client).toMatchObject({ source: 'seeded', status: 'active' });
    expect(client).not.toBeNull();
    expect(client?.type).toBe('public');
    expect(client?.secretHash).toBeNull();
    expect(client?.firstParty).toBe(true);
    expect(client?.trusted).toBe(true);
    expect(client?.redirectUris).toEqual(['crowi-ios://callback']);
    expect(client?.allowedScopes).toEqual(ISSUABLE_SCOPES.filter((scope) => !isExplicitPermissionScope(scope) || scope === 'page-access:propose'));
    expect(client?.allowedScopes).toContain('page-access:propose');
    expect(client?.allowedScopes).not.toContain('roles:read');
    expect(client?.allowedScopes).not.toContain('roles:propose');
    expect(client?.allowedScopes).not.toContain('admin:read');
  });

  it('crowi-ios seed is idempotent and leaves crowi-cli untouched', async () => {
    await runOAuthClientSeed(crowi);
    const cliFirst = await OAuthClient().findByClientId('crowi-cli');
    const iosFirst = await OAuthClient().findByClientId('crowi-ios');

    await runOAuthClientSeed(crowi);

    const cliCount = await OAuthClient().countDocuments({ clientId: 'crowi-cli' });
    const iosCount = await OAuthClient().countDocuments({ clientId: 'crowi-ios' });
    const cliSecond = await OAuthClient().findByClientId('crowi-cli');
    const iosSecond = await OAuthClient().findByClientId('crowi-ios');

    expect(cliCount).toBe(1);
    expect(iosCount).toBe(1);
    expect(cliSecond?._id.toString()).toBe(cliFirst?._id.toString());
    expect(cliSecond?.createdAt.getTime()).toBe(cliFirst?.createdAt.getTime());
    expect(iosSecond?._id.toString()).toBe(iosFirst?._id.toString());
    expect(iosSecond?.createdAt.getTime()).toBe(iosFirst?.createdAt.getTime());
  });

  it('seeds crowi-mcp once with the contract values and keeps an operator edit', async () => {
    await runOAuthClientSeed(crowi);
    const client = await OAuthClient().findByClientId('crowi-mcp');
    expect(client).toMatchObject({
      name: 'MCP client (Claude Code, Codex, etc.)',
      type: 'public',
      secretHash: null,
      firstParty: true,
      trusted: false,
      source: 'seeded',
      status: 'active',
    });
    expect(client?.redirectUris).toEqual(['http://127.0.0.1', 'http://localhost']);
    expect(client?.allowedScopes).toEqual(['pages:read', 'pages:write', 'attachments:write', 'feeds:read', 'feeds:write']);

    await OAuthClient().updateOne({ clientId: 'crowi-mcp' }, { $set: { name: 'Edited by operator' } });
    await runOAuthClientSeed(crowi);
    expect(await OAuthClient().countDocuments({ clientId: 'crowi-mcp' })).toBe(1);
    expect((await OAuthClient().findByClientId('crowi-mcp'))?.name).toBe('Edited by operator');
  });

  describe('explicit permission scopes on an existing crowi-cli row', () => {
    const PRE_EXPLICIT = [
      'read',
      'write',
      'pages:read',
      'pages:write',
      'comments:read',
      'comments:write',
      'bookmarks:read',
      'bookmarks:write',
      'attachments:read',
      'attachments:write',
      'notifications:read',
      'notifications:write',
      'profile:read',
      'profile:write',
    ];
    const NEW_SCOPES = ['page-access:propose', 'roles:read', 'roles:propose'];
    const FEED_SCOPES = ['feeds:read', 'feeds:write'];

    const insertCli = (allowedScopes: string[]) =>
      OAuthClient().create({
        clientId: 'crowi-cli',
        name: 'Crowi CLI',
        type: 'public',
        secretHash: null,
        redirectUris: ['http://127.0.0.1', 'http://localhost'],
        allowedScopes,
        firstParty: true,
        trusted: false,
        source: 'seeded',
        status: 'active',
      });

    it('adds the three scopes to a row that has exactly the 14 earlier scopes, once', async () => {
      await insertCli(PRE_EXPLICIT);
      await runOAuthClientSeed(crowi);
      const first = await OAuthClient().findByClientId('crowi-cli');
      expect(first?.allowedScopes).toEqual([...PRE_EXPLICIT, ...NEW_SCOPES, ...FEED_SCOPES]);

      await runOAuthClientSeed(crowi);
      const second = await OAuthClient().findByClientId('crowi-cli');
      expect(second?.allowedScopes).toEqual([...PRE_EXPLICIT, ...NEW_SCOPES, ...FEED_SCOPES]);
    });

    it('adds only the feed scopes to a row an operator narrowed or extended', async () => {
      await insertCli(['pages:read']);
      await runOAuthClientSeed(crowi);
      expect((await OAuthClient().findByClientId('crowi-cli'))?.allowedScopes).toEqual(['pages:read', ...FEED_SCOPES]);

      await OAuthClient().deleteMany({ clientId: 'crowi-cli' });
      await insertCli([...PRE_EXPLICIT, 'roles:read']);
      await runOAuthClientSeed(crowi);
      expect((await OAuthClient().findByClientId('crowi-cli'))?.allowedScopes).toEqual([...PRE_EXPLICIT, 'roles:read', ...FEED_SCOPES]);
    });

    it('does not widen crowi-ios beyond page-access:propose', async () => {
      await runOAuthClientSeed(crowi);
      await runOAuthClientSeed(crowi);
      const ios = await OAuthClient().findByClientId('crowi-ios');
      expect(ios?.allowedScopes).not.toContain('roles:read');
      expect(ios?.allowedScopes).not.toContain('roles:propose');
    });

    describe('extends only an untouched crowi-ios row with page-access:propose', () => {
      const insertIos = (allowedScopes: string[], overrides: { firstParty?: boolean; trusted?: boolean } = {}) =>
        OAuthClient().create({
          clientId: 'crowi-ios',
          name: 'Crowi for iOS',
          type: 'public',
          secretHash: null,
          redirectUris: ['crowi-ios://callback'],
          allowedScopes,
          firstParty: overrides.firstParty ?? true,
          trusted: overrides.trusted ?? true,
          source: 'seeded',
          status: 'active',
        });

      it('adds the scope once to a row with exactly the 14 earlier scopes', async () => {
        await insertIos(PRE_EXPLICIT);
        await runOAuthClientSeed(crowi);
        expect((await OAuthClient().findByClientId('crowi-ios'))?.allowedScopes).toEqual([...PRE_EXPLICIT, 'page-access:propose', ...FEED_SCOPES]);
        await runOAuthClientSeed(crowi);
        expect((await OAuthClient().findByClientId('crowi-ios'))?.allowedScopes).toEqual([...PRE_EXPLICIT, 'page-access:propose', ...FEED_SCOPES]);
      });

      it('does not add it to an admin-edited row or a non-first-party / non-trusted row', async () => {
        await insertIos(['pages:read']);
        await runOAuthClientSeed(crowi);
        expect((await OAuthClient().findByClientId('crowi-ios'))?.allowedScopes).toEqual(['pages:read', ...FEED_SCOPES]);

        await OAuthClient().deleteMany({ clientId: 'crowi-ios' });
        await insertIos(PRE_EXPLICIT, { trusted: false });
        await runOAuthClientSeed(crowi);
        expect((await OAuthClient().findByClientId('crowi-ios'))?.allowedScopes).toEqual([...PRE_EXPLICIT, ...FEED_SCOPES]);

        await OAuthClient().deleteMany({ clientId: 'crowi-ios' });
        await insertIos(PRE_EXPLICIT, { firstParty: false });
        await runOAuthClientSeed(crowi);
        expect((await OAuthClient().findByClientId('crowi-ios'))?.allowedScopes).toEqual(PRE_EXPLICIT);
      });
    });
  });

  describe('feed scopes on seeded first-party rows', () => {
    const FEED_SCOPES = ['feeds:read', 'feeds:write'];
    const insert = (clientId: string, overrides: Record<string, unknown> = {}) =>
      OAuthClient().create({
        clientId,
        name: clientId,
        type: 'public',
        secretHash: null,
        redirectUris: ['http://127.0.0.1'],
        allowedScopes: ['pages:read'],
        firstParty: true,
        trusted: false,
        source: 'seeded',
        status: 'active',
        ...overrides,
      });
    const scopesOf = async (clientId: string) => (await OAuthClient().findByClientId(clientId))?.allowedScopes;

    afterEach(async () => {
      await OAuthClient().deleteMany({ clientId: 'feed-seed-other' });
    });

    it('creates new rows with them', async () => {
      await runOAuthClientSeed(crowi);
      for (const clientId of ['crowi-cli', 'crowi-ios']) {
        expect(await scopesOf(clientId)).toEqual(expect.arrayContaining(FEED_SCOPES));
      }
    });

    it('adds them to existing rows, restores removed ones and is otherwise a no-op', async () => {
      await insert('crowi-cli');
      await insert('crowi-ios', { trusted: true });
      await runOAuthClientSeed(crowi);
      for (const clientId of ['crowi-cli', 'crowi-ios']) {
        expect(await scopesOf(clientId)).toEqual(['pages:read', ...FEED_SCOPES]);
      }

      await OAuthClient().updateOne({ clientId: 'crowi-cli' }, { $pull: { allowedScopes: 'feeds:write' } });
      await runOAuthClientSeed(crowi);
      await runOAuthClientSeed(crowi);
      expect(await scopesOf('crowi-cli')).toEqual(['pages:read', ...FEED_SCOPES]);
      expect(await scopesOf('crowi-ios')).toEqual(['pages:read', ...FEED_SCOPES]);
    });

    it('leaves another clientId and a row that is not seeded first-party alone', async () => {
      await insert('feed-seed-other');
      await insert('crowi-cli', { firstParty: false });
      await insert('crowi-ios');
      // `updateOne` skips the hook that forbids a first-party `cimd` row, so only `source` differs.
      await OAuthClient().updateOne({ clientId: 'crowi-ios' }, { source: 'cimd' });
      await runOAuthClientSeed(crowi);
      for (const clientId of ['feed-seed-other', 'crowi-cli', 'crowi-ios']) {
        expect(await scopesOf(clientId)).toEqual(['pages:read']);
      }
    });
  });
});
