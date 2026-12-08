/**
 * Unit test for the OAuth endpoint schemas. Run with `node --test`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { AuthorizeRequestSchema, DeviceAuthorizeRequestSchema, OAUTH_ERROR_CODES, OAuthErrorSchema } from './oauth-endpoints';

const authorizeBase = {
  client_id: 'crowi-cli',
  redirect_uri: 'http://127.0.0.1:1234/callback',
  scope: 'pages:read',
  code_challenge: 'abc',
  code_challenge_method: 'S256' as const,
};

describe('schemas/oauth-endpoints', () => {
  it('lists invalid_target as an OAuth error code', () => {
    assert.ok((OAUTH_ERROR_CODES as readonly string[]).includes('invalid_target'));
    assert.equal(OAuthErrorSchema.safeParse({ error: 'invalid_target' }).success, true);
  });

  it('AuthorizeRequestSchema accepts an optional string resource', () => {
    assert.equal(AuthorizeRequestSchema.safeParse(authorizeBase).success, true);
    const withResource = AuthorizeRequestSchema.safeParse({ ...authorizeBase, resource: 'https://wiki.example.com/api/mcp' });
    assert.equal(withResource.success, true);
    assert.equal(withResource.success && withResource.data.resource, 'https://wiki.example.com/api/mcp');
  });

  it('AuthorizeRequestSchema rejects a non-string resource', () => {
    assert.equal(AuthorizeRequestSchema.safeParse({ ...authorizeBase, resource: ['a', 'b'] }).success, false);
  });

  it('AuthorizeRequestSchema accepts an omitted or empty scope and rejects a non-string scope', () => {
    const { scope: _scope, ...withoutScope } = authorizeBase;
    assert.equal(AuthorizeRequestSchema.safeParse(withoutScope).success, true);
    assert.equal(AuthorizeRequestSchema.safeParse({ ...authorizeBase, scope: '' }).success, true);
    assert.equal(AuthorizeRequestSchema.safeParse({ ...authorizeBase, scope: ['pages:read'] }).success, false);
  });

  it('DeviceAuthorizeRequestSchema accepts a string resource so the handler can reject it', () => {
    assert.equal(DeviceAuthorizeRequestSchema.safeParse({ client_id: 'x', scope: 'pages:read', resource: 'https://a/b' }).success, true);
  });
});
