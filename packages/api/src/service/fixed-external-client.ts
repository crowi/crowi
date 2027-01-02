/**
 * External clients Crowi describes itself, because the service asks its user
 * for a client ID and does not accept the URL of its own metadata document.
 * Everything else about them is that of a metadata-document client: admitted by
 * the administrator's host list, limited to MCP and the scope cap, revocable.
 */
import { MUSE_CLIENT_HOST, MUSE_CLIENT_ID } from '@crowi/api-contract';

import { EXTERNAL_CLIENT_SCOPES } from './external-oauth-policy';
import type { ValidatedClientMetadata } from './oauth-cimd/validate';

const FIXED_EXTERNAL_CLIENTS: ReadonlyMap<string, ValidatedClientMetadata> = new Map([
  [
    MUSE_CLIENT_ID,
    {
      clientId: MUSE_CLIENT_ID,
      host: MUSE_CLIENT_HOST,
      name: 'Muse',
      // Muse tells users to register the first; its own metadata document names the second.
      redirectUris: ['https://agent.meta.ai/api/hatch/oauth/callback', 'https://muse.ai/api/hatch/oauth/callback'],
      grantTypes: ['authorization_code', 'refresh_token'],
      allowedScopes: [...EXTERNAL_CLIENT_SCOPES],
    },
  ],
]);

export const findFixedExternalClient = (clientId: string): ValidatedClientMetadata | null => FIXED_EXTERNAL_CLIENTS.get(clientId) ?? null;
