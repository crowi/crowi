import chatgpt from './__fixtures__/chatgpt-client-metadata.json';
import claudeAi from './__fixtures__/claude-ai-client-metadata.json';
import grok from './__fixtures__/grok-client-metadata.json';
import perplexity from './__fixtures__/perplexity-client-metadata.json';
import { type CimdClientId, parseCimdClientId } from './client-id';
import { type CimdRule, validateClientMetadataDocument } from './validate';

const target = (clientId: string) => parseCimdClientId(clientId) as CimdClientId;
const claude = target(claudeAi.client_id);
const validate = (patch: Record<string, unknown>) => validateClientMetadataDocument(claude, { ...claudeAi, ...patch });
const redirect = (path: string) => `https://claude.ai/${path}`;
const redirectOfBytes = (bytes: number) => redirect('a'.repeat(bytes - redirect('').length));

describe('validateClientMetadataDocument', () => {
  it('validates each field rule and accepts the ChatGPT and Claude.ai documents', () => {
    expect(validateClientMetadataDocument(target(chatgpt.client_id), chatgpt)).toEqual({
      ok: true,
      metadata: {
        clientId: chatgpt.client_id,
        host: 'chatgpt.com',
        name: 'ChatGPT',
        redirectUris: chatgpt.redirect_uris,
        grantTypes: ['authorization_code', 'refresh_token'],
        allowedScopes: ['pages:read', 'pages:write', 'attachments:write', 'feeds:read', 'feeds:write'],
      },
    });
    expect(validate({})).toMatchObject({ ok: true, metadata: { grantTypes: ['authorization_code', 'refresh_token'] } });

    const accepted: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ['no grant_types', { grant_types: undefined }, { grantTypes: ['authorization_code'] }],
      ['128 code points', { client_name: '𝔸'.repeat(128) }, { name: '𝔸'.repeat(128) }],
      ['markup is text', { client_name: '<b>x</b>' }, { name: '<b>x</b>' }],
      ['duplicated redirects', { redirect_uris: [redirect('b'), redirect('a'), redirect('b')] }, { redirectUris: [redirect('b'), redirect('a')] }],
      ['2048 byte redirect', { redirect_uris: [redirectOfBytes(2048)] }, {}],
      ['no response_types', { response_types: undefined }, {}],
      ['narrowed scope', { scope: 'openid pages:read admin:read' }, { allowedScopes: ['pages:read'] }],
    ];
    for (const [label, patch, expected] of accepted) {
      const result = validate(patch);
      expect([label, result.ok]).toEqual([label, true]);
      expect(result.ok && result.metadata).toMatchObject(expected);
    }

    const refused: Array<[CimdRule, string, Record<string, unknown>]> = [
      ['V-1', 'one character off', { client_id: `${claudeAi.client_id}x` }],
      ['V-1', 'missing client_id', { client_id: undefined }],
      ['V-2', 'missing name', { client_name: undefined }],
      ['V-2', 'blank name', { client_name: '   ' }],
      ['V-2', '129 code points', { client_name: 'a'.repeat(129) }],
      ['V-2', 'control character', { client_name: 'Claude\u0007' }],
      ['V-2', 'bidi control', { client_name: 'Claude\u202e' }],
      ['V-3', 'no redirects', { redirect_uris: [] }],
      ['V-3', 'six redirects', { redirect_uris: ['1', '2', '3', '4', '5', '6'].map(redirect) }],
      ['V-3', '2049 bytes', { redirect_uris: [redirectOfBytes(2049)] }],
      ['V-3', 'http', { redirect_uris: ['http://claude.ai/cb'] }],
      ['V-3', 'other host', { redirect_uris: ['https://evil.example.com/cb'] }],
      ['V-3', 'other port', { redirect_uris: ['https://claude.ai:8443/cb'] }],
      ['V-3', 'userinfo', { redirect_uris: ['https://a:b@claude.ai/cb'] }],
      ['V-3', 'fragment', { redirect_uris: ['https://claude.ai/cb#'] }],
      ['V-3', 'loopback', { redirect_uris: ['http://127.0.0.1/cb'] }],
      ['V-3', 'custom scheme', { redirect_uris: ['claude://claude.ai/cb'] }],
      ['V-3', 'not a url', { redirect_uris: ['/cb'] }],
      ['V-4', 'no authorization_code', { grant_types: ['refresh_token'] }],
      ['V-4', 'not an array', { grant_types: 'authorization_code' }],
      ['V-5', 'no code', { response_types: ['token'] }],
      ['V-6', 'secret only', { token_endpoint_auth_method: 'client_secret_basic' }],
      ['V-6', 'neither field', { token_endpoint_auth_method: undefined }],
      ['V-6', 'wrong type', { token_endpoint_auth_methods_supported: 'none' }],
      ['V-7', 'no MCP scope', { scope: 'openid profile' }],
      ['V-7', 'files without pages', { scope: 'attachments:write' }],
      ['V-7', 'not a string', { scope: ['pages:read'] }],
    ];
    for (const [reason, label, patch] of refused) {
      expect([label, validate(patch)]).toEqual([label, { ok: false, reason }]);
    }
  });

  it('keeps only the redirects on the document host and drops the rest', () => {
    const kept = (document: { client_id: string }) => {
      const result = validateClientMetadataDocument(target(document.client_id), document);
      return result.ok ? result.metadata.redirectUris : result.reason;
    };
    expect(kept(perplexity)).toEqual(['https://www.perplexity.ai/rest/connections/oauth_callback']);
    expect(kept(grok)).toEqual(['https://grok.com/connectors-oauth-exchange-code/']);

    const unusable = [
      'http://127.0.0.1/cb',
      'https://evil.example.com/cb',
      'https://a:b@claude.ai/cb',
      'https://claude.ai/cb#',
      'claude://claude.ai/cb',
      '/cb',
    ];
    expect(kept({ ...claudeAi, redirect_uris: [...unusable, redirect('cb')] } as typeof claudeAi)).toEqual([redirect('cb')]);
    expect(kept({ ...claudeAi, redirect_uris: unusable } as typeof claudeAi)).toBe('V-3');
    expect(validate({ redirect_uris: [redirect('cb'), 1] })).toEqual({ ok: false, reason: 'V-3' });
  });

  it('adding files comes with writing pages, whatever the document declares', () => {
    const scopes = (scope: string) => {
      const result = validate({ scope });
      return result.ok ? result.metadata.allowedScopes : result.reason;
    };
    expect(scopes('pages:read pages:write')).toEqual(['pages:read', 'pages:write', 'attachments:write']);
    expect(scopes('pages:read attachments:write')).toEqual(['pages:read']);
  });
});
