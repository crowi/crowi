/**
 * Must register after registerRevisionRoutes in buildHonoApp — this route
 * relies on the /pages/* JWT middleware that registration installs, and
 * Hono composes middleware/handlers in registration order. Scope is
 * enforced explicitly via applyScope because JWT middleware alone
 * authenticates and does not check scope.
 */
import { mintArtifactUrlRoute } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import Debug from 'debug';
import { Types } from 'mongoose';

import {
  ARTIFACT_TOKEN_TTL_SECONDS,
  ARTIFACT_URL_ERROR_MESSAGES,
  type ArtifactUrlErrorReason,
  mintArtifactToken,
  resolveArtifactTokenKey,
} from 'src/artifact/delivery';
import { resolveArtifactPolicySnapshot } from 'src/artifact/policy';
import { resolveTargetRevision } from 'src/artifact/revision-lookup';
import type Crowi from 'src/crowi';
import { findRevisionOwnerRef } from 'src/service/page-access/revision-reachability';
import { authorizeRevisionPage } from 'src/service/page-authorization-read';
import { isValidObjectId } from 'src/util/ts-rest-helpers';

import type { CrowiHonoBindings } from '../app';
import { applyScope } from '../middleware/require-scope';
import { INTERNAL_ERROR_BODY, INVALID_PAGE_ID_BODY, PAGE_NOT_FOUND_BODY } from './_helpers/errors';

const debug = Debug('crowi:hono:handlers:artifact');

const artifactUrlUnavailableBody = (reason: ArtifactUrlErrorReason) => ({
  error: { code: 'ARTIFACT_URL_UNAVAILABLE' as const, reason, message: ARTIFACT_URL_ERROR_MESSAGES[reason] },
});

/** `ValidationErrorSchema` envelope for a malformed `revisionId` body field. */
const INVALID_REVISION_ID_BODY = {
  error: { code: 'VALIDATION_ERROR' as const, message: 'Invalid revision id' as const },
};

export const registerArtifactRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi) => {
  // Minting a URL grants the same effective read access as fetching the
  // page itself, so this must require the same scope explicitly —
  // otherwise a token scoped only to e.g. attachments:read could mint a
  // URL and read the full artifact body through it.
  applyScope(app, mintArtifactUrlRoute, 'pages:read');

  return app.openapi(mintArtifactUrlRoute, async (c) => {
    const user = c.get('user');
    const { id: pageId } = c.req.valid('param');
    const { revisionId } = c.req.valid('json');

    if (!isValidObjectId(pageId)) return c.json(INVALID_PAGE_ID_BODY, 400);
    // The URL/token is built from the normalized id, so a case-mismatched pair can never be minted.
    const normalizedPageId = new Types.ObjectId(pageId).toHexString();

    // Populated once target revision is resolved so errors can be classified
    // without logging details; used only for categorization, never in response.
    let resolvedRevisionId: string | undefined;
    try {
      // R-A: a named Revision's owner is read first (id and Page only) and must be this Page; then the Page is
      // authorized as version evidence; then the target is read under that very evidence. No body is read before
      // the authorization, and nothing after it substitutes a fresher Page.
      if (revisionId !== undefined && isValidObjectId(revisionId)) {
        const owner = await findRevisionOwnerRef(crowi, new Types.ObjectId(revisionId));
        if (owner.kind !== 'ok' || !owner.ref.page || owner.ref.page.toHexString() !== normalizedPageId) return c.json(PAGE_NOT_FOUND_BODY, 404);
      }
      const authorized = await authorizeRevisionPage(crowi, new Types.ObjectId(pageId), user._id, 'read', { lifecycle: 'any' });
      if (authorized.decision !== 'allow') return c.json(PAGE_NOT_FOUND_BODY, 404);
      const resolved = await resolveTargetRevision(crowi, revisionId, authorized, normalizedPageId);
      if (!resolved.ok) {
        // invalid-id is the only reason with its own status/body; 'not-found'
        // and 'pointerless' both collapse into PAGE_NOT_FOUND_BODY.
        if (resolved.reason === 'invalid-id') return c.json(INVALID_REVISION_ID_BODY, 400);
        return c.json(PAGE_NOT_FOUND_BODY, 404);
      }
      const targetRevision = resolved.revision;
      resolvedRevisionId = targetRevision._id.toString();

      if (targetRevision.contentType !== 'artifact') {
        // The specific reason is only ever the response body's own `reason`
        // field, never the debug log — the log's `outcome` stays a plain
        // ok/error status so it never grows a 3rd value future error
        // reasons would otherwise need to be added to.
        debug('mintArtifactUrl', { pageId: normalizedPageId, revisionId: resolvedRevisionId, outcome: 'error' });
        return c.json(artifactUrlUnavailableBody('NOT_AN_ARTIFACT'), 400);
      }

      // Resolved exactly once per request to avoid inconsistency if config changes mid-request.
      const snapshot = resolveArtifactPolicySnapshot(crowi);
      if (snapshot.deliveryMode === 'disabled') {
        debug('mintArtifactUrl', { pageId: normalizedPageId, revisionId: resolvedRevisionId, outcome: 'error' });
        return c.json(artifactUrlUnavailableBody('ARTIFACT_DELIVERY_NOT_CONFIGURED'), 422);
      }
      const key = resolveArtifactTokenKey();

      const nowMs = Date.now();
      const expiresAtMs = nowMs + ARTIFACT_TOKEN_TTL_SECONDS * 1000;
      const token = mintArtifactToken(key, { p: normalizedPageId, r: resolvedRevisionId, u: user._id.toString(), e: expiresAtMs });
      const url = `${snapshot.artifactOrigin}/api/artifact/${normalizedPageId}/${resolvedRevisionId}?t=${token}`;

      debug('mintArtifactUrl', { pageId: normalizedPageId, revisionId: resolvedRevisionId, outcome: 'ok' });
      return c.json({ url, expiresAt: new Date(expiresAtMs).toISOString() }, 200);
    } catch {
      // Log only the classification, never the caught error's message.
      debug('mintArtifactUrl', { pageId: normalizedPageId, revisionId: resolvedRevisionId, outcome: 'error' });
      return c.json(INTERNAL_ERROR_BODY, 500);
    }
  });
};
