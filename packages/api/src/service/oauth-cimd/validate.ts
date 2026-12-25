/** Validation of a fetched client metadata document (RFC-0022 §5.3). */
import { EXTERNAL_CLIENT_SCOPES, externalScopesOf } from '../external-oauth-policy';
import type { CimdClientId } from './client-id';

const MAX_NAME_CODE_POINTS = 128;
const MAX_REDIRECT_URIS = 5;
const MAX_REDIRECT_URI_BYTES = 2048;

export type CimdGrantType = 'authorization_code' | 'refresh_token';

export interface ValidatedClientMetadata {
  clientId: string;
  host: string;
  name: string;
  redirectUris: string[];
  grantTypes: CimdGrantType[];
  allowedScopes: string[];
}

/** `reason` names the failed rule and never carries a value from the document. */
export type CimdRule = 'V-1' | 'V-2' | 'V-3' | 'V-4' | 'V-5' | 'V-6' | 'V-7';
export type CimdValidationResult = { ok: true; metadata: ValidatedClientMetadata } | { ok: false; reason: CimdRule };

const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');

/** Control characters and bidirectional controls, which could disguise a name on screen. */
const isForbiddenNameCodePoint = (code: number): boolean =>
  code <= 0x1f ||
  (code >= 0x7f && code <= 0x9f) ||
  code === 0x061c ||
  code === 0x200e ||
  code === 0x200f ||
  (code >= 0x202a && code <= 0x202e) ||
  (code >= 0x2066 && code <= 0x2069);

const isAcceptableName = (name: string): boolean => {
  const characters = [...name];
  return (
    name.trim() !== '' &&
    characters.length <= MAX_NAME_CODE_POINTS &&
    !characters.some((character) => isForbiddenNameCodePoint(character.codePointAt(0) as number))
  );
};

const isAcceptableRedirectUri = (uri: string, target: CimdClientId): boolean => {
  if (Buffer.byteLength(uri, 'utf8') > MAX_REDIRECT_URI_BYTES || uri.includes('#')) return false;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && url.username === '' && url.password === '' && url.host === target.url.host;
};

export function validateClientMetadataDocument(target: CimdClientId, document: Record<string, unknown>): CimdValidationResult {
  const fail = (reason: CimdRule): CimdValidationResult => ({ ok: false, reason });
  const {
    client_id: clientId,
    client_name: name,
    redirect_uris: redirectUris,
    grant_types: grantTypes,
    response_types: responseTypes,
    token_endpoint_auth_method: authMethod,
    token_endpoint_auth_methods_supported: authMethods,
    scope,
  } = document;

  if (clientId !== target.clientId) return fail('V-1');
  if (typeof name !== 'string' || !isAcceptableName(name)) return fail('V-2');
  if (!isStringArray(redirectUris)) return fail('V-3');
  // Services list callbacks of their other hosts and of local tools too. A code only ever goes to the document's own host.
  const usableRedirectUris = [...new Set(redirectUris.filter((uri) => isAcceptableRedirectUri(uri, target)))];
  if (usableRedirectUris.length < 1 || usableRedirectUris.length > MAX_REDIRECT_URIS) return fail('V-3');
  if (grantTypes !== undefined && !(isStringArray(grantTypes) && grantTypes.includes('authorization_code'))) return fail('V-4');
  if (responseTypes !== undefined && !(isStringArray(responseTypes) && responseTypes.includes('code'))) return fail('V-5');
  if (authMethod !== undefined && typeof authMethod !== 'string') return fail('V-6');
  if (authMethods !== undefined && !isStringArray(authMethods)) return fail('V-6');
  if (authMethod !== 'none' && !authMethods?.includes('none')) return fail('V-6');
  if (scope !== undefined && typeof scope !== 'string') return fail('V-7');
  const allowedScopes = scope === undefined ? [...EXTERNAL_CLIENT_SCOPES] : externalScopesOf(scope.split(/\s+/));
  if (allowedScopes.length === 0) return fail('V-7');

  return {
    ok: true,
    metadata: {
      clientId: target.clientId,
      host: target.host,
      name,
      redirectUris: usableRedirectUris,
      grantTypes: grantTypes?.includes('refresh_token') ? ['authorization_code', 'refresh_token'] : ['authorization_code'],
      allowedScopes,
    },
  };
}
