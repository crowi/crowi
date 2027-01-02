/**
 * `admin.ai-integrations`: the external MCP client policy, the OAuth client
 * inventory and its revoke action, and the connections of a client
 * (RFC-0022 §9, §10.2).
 *
 * Auth: admin web session only, via `createJwtAdminRequired(crowi)` on
 * `/admin/ai-integrations/*` + the bare path.
 */
import type {
  AdminUserRef,
  AiIntegrationClient,
  AiIntegrationConnection,
  AiIntegrationRefusalReason,
  AiIntegrationSettingsResponse,
} from '@crowi/api-contract';
import { adminAiIntegrationsRoutes } from '@crowi/api-contract';
import Debug from 'debug';
import type { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import type { OAuthClientDocument } from 'src/models/oauth-client';
import type { OAuthRefreshTokenDocument } from 'src/models/oauth-refresh-token';
import {
  type ExternalOAuthPolicy,
  ExternalOAuthPolicyChangedError,
  ExternalOAuthPolicyValidationError,
  externalOAuthPolicyRevision,
  isHostAllowed,
  readExternalOAuthPolicy,
  saveExternalOAuthPolicy,
} from 'src/service/external-oauth-policy';
import { toOAuthClientResolution } from 'src/service/oauth-client-record';
import { readUserNames } from 'src/service/page-access/active-roles';
import { buildMcpBinding, buildProtectedResourceMetadataUrl } from 'src/util/oauth-resource';

import type { CrowiRouteApp } from '../../app';
import { createJwtAdminRequired } from '../../middleware/admin';
import { INTERNAL_ERROR_BODY } from '../_helpers/errors';

const debug = Debug('crowi:hono:handlers:admin:ai-integrations');

export const AI_INTEGRATION_CLIENT_LIST_LIMIT = 200;
export const AI_INTEGRATION_CONNECTION_LIST_LIMIT = 500;

const NOT_FOUND_BODY = { error: { code: 'NOT_FOUND' as const, message: 'No such external client' } };

const refusedBody = (reason: AiIntegrationRefusalReason) => ({
  error: { code: 'CONFLICT' as const, message: 'The change was refused', reason },
});

const invalidFieldBody = (field: string) => ({
  error: { code: 'VALIDATION_ERROR' as const, message: 'Invalid request', details: { fieldErrors: { [field]: ['invalid'] }, formErrors: [] } },
});

/** Host of a `client_id` for logs; the full URL is never logged. */
const logHost = (clientId: string): string => {
  try {
    return new URL(clientId).hostname;
  } catch {
    return '-';
  }
};

const logFailure = (route: string, err: unknown) => debug('%s failed: %s', route, err instanceof Error ? err.name : typeof err);

const toSettingsResponse = (crowi: Crowi, policy: ExternalOAuthPolicy): AiIntegrationSettingsResponse => {
  // Built from the configured public URL only, never from request headers.
  const binding = buildMcpBinding(crowi);
  const protectedResourceMetadataUrl = buildProtectedResourceMetadataUrl(crowi);
  return {
    policy,
    revision: externalOAuthPolicyRevision(policy),
    endpoints: binding && protectedResourceMetadataUrl ? { issuer: binding.issuer, mcpUrl: binding.resource, protectedResourceMetadataUrl } : null,
  };
};

type UserNames = Awaited<ReturnType<typeof readUserNames>>;

const toUserRef = (userNames: UserNames, id: Types.ObjectId): AdminUserRef => {
  const user = userNames[id.toString()];
  return { id: id.toString(), name: user?.name ?? null, username: user?.username ?? null };
};

const toNullableUserRef = (userNames: UserNames, id: Types.ObjectId | null): AdminUserRef | null => (id ? toUserRef(userNames, id) : null);

const toIso = (date: Date | null | undefined): string | null => date?.toISOString() ?? null;

const actorIds = (doc: OAuthClientDocument): Types.ObjectId[] => [doc.requestedBy, doc.revokedBy].filter((id): id is Types.ObjectId => id != null);

type ClientCounts = { connections: number; users: number; lastIssuedAt: Date };

/** The newer of two optional dates. */
const latest = (a: Date | null | undefined, b: Date | null | undefined): Date | null => {
  if (!a) return b ?? null;
  if (!b) return a;
  return a > b ? a : b;
};

const toClientResponse = (
  doc: OAuthClientDocument,
  userNames: UserNames,
  counts: ClientCounts | undefined,
  policy: ExternalOAuthPolicy,
): AiIntegrationClient => {
  const external = doc.source === 'cimd';
  return {
    clientId: doc.clientId,
    source: doc.source,
    status: doc.status,
    displayName: external ? (doc.approvedName ?? null) : doc.name,
    metadataHost: doc.metadataHost ?? null,
    redirectUris: [...(external ? doc.approvedRedirectUris : doc.redirectUris)],
    // What the OAuth boundary allows, which for an MCP-only client is not simply the stored list.
    allowedScopes: [...(toOAuthClientResolution(doc)?.allowedScopes ?? doc.allowedScopes)],
    requestedBy: toNullableUserRef(userNames, doc.requestedBy),
    revokedBy: toNullableUserRef(userNames, doc.revokedBy),
    revokedAt: toIso(doc.revokedAt),
    lastAuthorizedAt: toIso(doc.lastAuthorizedAt),
    // A first-party row records no use of its own, so the tokens it issued stand in.
    lastUsedAt: toIso(latest(doc.lastUsedAt, counts?.lastIssuedAt)),
    createdAt: doc.createdAt.toISOString(),
    connectionCount: counts?.connections ?? 0,
    connectedUserCount: counts?.users ?? 0,
    blockedByPolicy: external && !isHostAllowed(policy, doc.metadataHost ?? null),
  };
};

/** One connection per (family, user); `tips` are newest first, so the first of each group supplies its current values. */
const groupConnections = (tips: OAuthRefreshTokenDocument[]): OAuthRefreshTokenDocument[] => {
  const latest = new Map<string, OAuthRefreshTokenDocument>();
  for (const tip of tips) {
    const key = JSON.stringify([tip.familyId, tip.userId.toString()]);
    if (!latest.has(key)) latest.set(key, tip);
  }
  return [...latest.values()];
};

const toConnectionResponse = (tip: OAuthRefreshTokenDocument, userNames: UserNames): AiIntegrationConnection => ({
  user: toUserRef(userNames, tip.userId),
  resource: tip.resource ?? null,
  scopes: [...tip.scopes],
  authorizedAt: (tip.authorizedAt ?? tip.createdAt).toISOString(),
  lastRefreshedAt: tip.createdAt.toISOString(),
  expiresAt: tip.expiresAt.toISOString(),
});

export const registerAdminAiIntegrationsRoutes = (app: CrowiRouteApp, crowi: Crowi) => {
  app.use('/admin/ai-integrations/*', createJwtAdminRequired(crowi));
  app.use('/admin/ai-integrations', createJwtAdminRequired(crowi));

  const OAuthClient = crowi.model('OAuthClient');
  const OAuthRefreshToken = crowi.model('OAuthRefreshToken');

  return app
    .openapi(adminAiIntegrationsRoutes.getAiIntegrationSettingsRoute, async (c) => {
      try {
        return c.json(toSettingsResponse(crowi, await readExternalOAuthPolicy(crowi)), 200);
      } catch (err) {
        logFailure('getSettings', err);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminAiIntegrationsRoutes.updateAiIntegrationPolicyRoute, async (c) => {
      const { revision, ...policy } = c.req.valid('json');
      try {
        return c.json(toSettingsResponse(crowi, await saveExternalOAuthPolicy(crowi, policy, revision)), 200);
      } catch (err) {
        if (err instanceof ExternalOAuthPolicyChangedError) return c.json(refusedBody('policy-changed'), 409);
        if (err instanceof ExternalOAuthPolicyValidationError) return c.json(invalidFieldBody(err.field), 400);
        logFailure('updatePolicy', err);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminAiIntegrationsRoutes.listAiIntegrationClientsRoute, async (c) => {
      try {
        const now = new Date();
        const rows = await OAuthClient.listForInventory(AI_INTEGRATION_CLIENT_LIST_LIMIT + 1);
        const truncated = rows.length > AI_INTEGRATION_CLIENT_LIST_LIMIT;
        // A row the OAuth boundary cannot use is not something an administrator can act on.
        const docs = rows.slice(0, AI_INTEGRATION_CLIENT_LIST_LIMIT).filter((doc) => toOAuthClientResolution(doc) !== null);
        const [counts, userNames, policy] = await Promise.all([
          OAuthRefreshToken.countActiveByClients(
            docs.map((doc) => doc.clientId),
            now,
          ),
          readUserNames(crowi, docs.flatMap(actorIds)),
          readExternalOAuthPolicy(crowi),
        ]);
        return c.json({ clients: docs.map((doc) => toClientResponse(doc, userNames, counts.get(doc.clientId), policy)), truncated }, 200);
      } catch (err) {
        logFailure('listClients', err);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminAiIntegrationsRoutes.revokeAiIntegrationClientRoute, async (c) => {
      const { clientId } = c.req.valid('json');
      try {
        const result = await OAuthClient.revokeCimdClient(clientId, c.get('user')._id);
        debug('revokeClient host=%s result=%s', logHost(clientId), result.ok ? 'ok' : result.reason);
        if (!result.ok) {
          return result.reason === 'not_found' ? c.json(NOT_FOUND_BODY, 404) : c.json(refusedBody('wrong-state'), 409);
        }
        return c.json({ clientId, status: 'revoked' as const }, 200);
      } catch (err) {
        logFailure('revokeClient', err);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminAiIntegrationsRoutes.listAiIntegrationConnectionsRoute, async (c) => {
      const { clientId } = c.req.valid('query');
      try {
        const rows = await OAuthRefreshToken.listActiveByClient(clientId, new Date(), AI_INTEGRATION_CONNECTION_LIST_LIMIT + 1);
        const truncated = rows.length > AI_INTEGRATION_CONNECTION_LIST_LIMIT;
        const tips = groupConnections(rows.slice(0, AI_INTEGRATION_CONNECTION_LIST_LIMIT));
        const userNames = await readUserNames(
          crowi,
          tips.map((tip) => tip.userId),
        );
        return c.json({ connections: tips.map((tip) => toConnectionResponse(tip, userNames)), truncated }, 200);
      } catch (err) {
        logFailure('listConnections', err);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    });
};
