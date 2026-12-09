/**
 * Unit test for the OAuth endpoint schemas. Run with `node --test`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  AuthorizeContextRequestSchema,
  AuthorizeDenyRequestSchema,
  AuthorizeRequestSchema,
  DeviceAuthorizeRequestSchema,
  OAUTH_ERROR_CODES,
  OAuthErrorSchema,
} from './oauth-endpoints';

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

  it('AuthorizeContextRequestSchema accepts an optional string resource', () => {
    assert.equal(AuthorizeContextRequestSchema.safeParse(authorizeBase).success, true);
    const withResource = AuthorizeContextRequestSchema.safeParse({ ...authorizeBase, resource: 'https://wiki.example.com/api/mcp' });
    assert.equal(withResource.success, true);
    assert.equal(withResource.success && withResource.data.resource, 'https://wiki.example.com/api/mcp');
  });

  it('AuthorizeContextRequestSchema rejects a non-string resource', () => {
    assert.equal(AuthorizeContextRequestSchema.safeParse({ ...authorizeBase, resource: ['a', 'b'] }).success, false);
  });

  it('AuthorizeContextRequestSchema accepts an omitted or empty scope and rejects a non-string scope', () => {
    const { scope: _scope, ...withoutScope } = authorizeBase;
    assert.equal(AuthorizeContextRequestSchema.safeParse(withoutScope).success, true);
    assert.equal(AuthorizeContextRequestSchema.safeParse({ ...authorizeBase, scope: '' }).success, true);
    assert.equal(AuthorizeContextRequestSchema.safeParse({ ...authorizeBase, scope: ['pages:read'] }).success, false);
  });

  it('authorize request schemas take a raw request for the context and a handle for approval', () => {
    const { scope: _scope, ...withoutScope } = authorizeBase;
    assert.equal(AuthorizeContextRequestSchema.safeParse({ ...withoutScope, resource: 'https://wiki.example.com/api/mcp' }).success, true);
    assert.equal(AuthorizeContextRequestSchema.safeParse({ ...authorizeBase, resource: 1 }).success, false);

    assert.equal(AuthorizeRequestSchema.safeParse(authorizeBase).success, false);
    assert.equal(AuthorizeRequestSchema.safeParse({ context: 'handle' }).success, true);
    assert.deepEqual(AuthorizeRequestSchema.parse({ context: 'handle', scope: 'pages:read' }), { context: 'handle', scope: 'pages:read' });

    assert.equal(AuthorizeDenyRequestSchema.safeParse({ client_id: 'crowi-cli', redirect_uri: 'http://127.0.0.1/cb' }).success, false);
    assert.deepEqual(AuthorizeDenyRequestSchema.parse({ context: 'handle', redirect_uri: 'http://127.0.0.1/cb' }), { context: 'handle' });
  });

  it('DeviceAuthorizeRequestSchema accepts a string resource so the handler can reject it', () => {
    assert.equal(DeviceAuthorizeRequestSchema.safeParse({ client_id: 'x', scope: 'pages:read', resource: 'https://a/b' }).success, true);
  });
});
