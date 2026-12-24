import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { AuthContext } from 'src/hono/middleware/auth';
import { resolveLiveActor } from './live-actor';
import type { OAuthClientResolution } from './oauth-client-record';
import * as resolver from './oauth-client-resolver';

const crowi = {} as Crowi;
const user = { _id: new Types.ObjectId(), username: 'alice', name: 'Alice', image: '/avatar.png' };
const oauth = (clientId: string): AuthContext => ({ kind: 'oauth', clientId, expiresAt: 0 });
const pat: AuthContext = { kind: 'pat', tokenId: 'tok' };

const client = (fields: Partial<OAuthClientResolution>): OAuthClientResolution => ({
  clientId: 'crowi-cli',
  displayName: 'Crowi CLI',
  metadataHost: null,
  redirectUris: [],
  allowedScopes: [],
  grantTypes: [],
  type: 'public',
  source: 'seeded',
  trusted: true,
  firstParty: true,
  status: 'active',
  mcpOnly: false,
  ...fields,
});

let lookup: jest.SpiedFunction<typeof resolver.resolveOAuthClient>;
beforeEach(() => {
  lookup = jest.spyOn(resolver, 'resolveOAuthClient');
});

const toolName = async (authContext: AuthContext, mcpUserAgent?: string | null) =>
  (await resolveLiveActor(crowi, { user, authContext, mcpUserAgent })).toolName;

describe('resolveLiveActor', () => {
  it('names Claude Code and Codex from the User-Agent of an MCP request, whatever the credential', async () => {
    expect(await toolName(pat, 'claude-code/2.1.0 (cli)')).toBe('Claude Code');
    expect(await toolName(oauth('https://example.com/client.json'), 'claude-code/2.1.0')).toBe('Claude Code');
    expect(await toolName(pat, 'codex_cli_rs/0.40.0')).toBe('Codex');
    expect(lookup).not.toHaveBeenCalled();
  });

  it('never names a request that did not come through MCP by its User-Agent', async () => {
    expect(await toolName(pat)).toBeNull();
    expect(await toolName({ kind: 'web', via: 'header' })).toBeNull();
  });

  it.each([
    [
      'an external client',
      client({ clientId: 'https://claude.ai/oauth/client.json', displayName: 'Claude', source: 'cimd', metadataHost: 'claude.ai' }),
      'Claude',
    ],
    ['crowi-cli', client({}), 'Crowi CLI'],
    ['crowi-ios', client({ clientId: 'crowi-ios', displayName: 'Crowi for iOS' }), 'Crowi for iOS'],
    ['crowi-mcp', client({ clientId: 'crowi-mcp', displayName: 'Crowi MCP', mcpOnly: true }), null],
    ['a name past 128 code points', client({ displayName: '😀'.repeat(129) }), null],
    ['a name of 128 code points', client({ displayName: '😀'.repeat(128) }), '😀'.repeat(128)],
  ])('names an OAuth request of %s by its client', async (_label, record, expected) => {
    lookup.mockResolvedValueOnce({ ok: true, client: record });
    expect(await toolName(oauth(record.clientId), 'other-agent/1.0')).toBe(expected);
  });

  it('names nobody when the client cannot be read', async () => {
    lookup.mockResolvedValueOnce({ ok: false, reason: 'unknown' });
    expect(await toolName(oauth('gone'))).toBeNull();
    lookup.mockRejectedValueOnce(new Error('db down'));
    expect(await toolName(oauth('crowi-cli'))).toBeNull();
  });

  it('carries the user as the editors see people, and how the write was authenticated', async () => {
    expect(await resolveLiveActor(crowi, { user, authContext: pat })).toEqual({
      user: { id: user._id.toString(), username: 'alice', name: 'Alice', image: '/avatar.png' },
      toolName: null,
      via: 'pat',
    });
    const blank = await resolveLiveActor(crowi, { user: { ...user, name: '  ', image: '' }, authContext: { kind: 'web', via: 'header' } });
    expect(blank.user).toMatchObject({ name: 'alice', image: null });
    expect(blank.via).toBe('web');
  });
});
