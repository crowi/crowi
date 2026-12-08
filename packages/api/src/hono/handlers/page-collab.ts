/**
 * `GET /pages/:id/yjs-token` — the Hocuspocus connection token (RFC-0003), minted only from a fresh collab
 * authorization probe of the primary Page (RFC-0026).
 *
 * Auth is shared with the `page` / `page-preview` / `presence` resources: the `revision` handler already applies
 * `createJwtAuth(crowi)` to `/pages/*`, so this handler does not install it again.
 *
 * The response follows the probe:
 *
 *  - 400 INVALID_PAGE_ID for an id that is not a 24-char hex ObjectId.
 *  - 404 PAGE_NOT_FOUND for a missing, redirect or malformed Page, a missing or inactive actor, a read denial, and
 *    a deleted, artifact or another user's draft Page — existence is never leaked.
 *  - 500 INTERNAL_ERROR when the read is pending (a transition holds the Page), the database failed or the
 *    authorization state kept changing: nothing is minted from an undecided read.
 *  - 403 INSUFFICIENT_SCOPE for a credential without `pages:read`.
 *  - 200 with a token signing the probe's whole access vector and epoch. An actor who may read but not edit (or
 *    whose edit is pending), a credential without `pages:write`, and a full editor cap all get a readonly token.
 */
import { getYjsTokenRoute, PAGE_OPERATION_REQUIREMENTS, scopeSatisfies } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import Debug from 'debug';

import { ArtifactInternalError } from 'src/artifact/ingest';
import type Crowi from 'src/crowi';
import { probeCollabAccess } from 'src/collab/authorization';
import { checkEditorCap } from 'src/util/collab-cap';
import { isValidObjectId } from 'src/util/ts-rest-helpers';
import { credentialRefOf } from 'src/util/ws-credential';
import { createWsTokenUtil } from 'src/util/ws-token';

import type { CrowiHonoBindings } from '../app';
import { applyScope } from '../middleware/require-scope';

import { INTERNAL_ERROR_BODY, INVALID_PAGE_ID_BODY, PAGE_NOT_FOUND_BODY } from './_helpers/errors';

const debug = Debug('crowi:hono:handlers:page-collab');

export const registerPageCollabRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi) => {
  // The handler captures the signing util at construction time, so a test that changes the secret must set it before
  // the app is built.
  const wsTokenUtil = createWsTokenUtil();
  applyScope(app, getYjsTokenRoute, PAGE_OPERATION_REQUIREMENTS.readContent.scope);

  return app.openapi(getYjsTokenRoute, async (c) => {
    const user = c.get('user');
    const { id: pageId } = c.req.valid('param');
    const userId = user._id.toString();

    if (!isValidObjectId(pageId)) {
      return c.json(INVALID_PAGE_ID_BODY, 400);
    }

    let probe: Awaited<ReturnType<typeof probeCollabAccess>>;
    try {
      probe = await probeCollabAccess(crowi, pageId, userId);
    } catch {
      debug('getYjsToken: the authorization probe could not be completed');
      return c.json(INTERNAL_ERROR_BODY, 500);
    }
    if (probe.kind !== 'versioned') return c.json(PAGE_NOT_FOUND_BODY, 404);
    const { decisions, facts } = probe;
    if (decisions.read === 'pending') return c.json(INTERNAL_ERROR_BODY, 500);
    if (decisions.read !== 'allow') return c.json(PAGE_NOT_FOUND_BODY, 404);
    if (facts.status === 'deleted' || facts.contentType === 'artifact') return c.json(PAGE_NOT_FOUND_BODY, 404);
    if (facts.status === 'draft' && facts.creatorId !== userId) return c.json(PAGE_NOT_FOUND_BODY, 404);

    try {
      // The credential caps the account: without the edit scope the connection is readonly whatever the account may do.
      const canWrite = scopeSatisfies(PAGE_OPERATION_REQUIREMENTS.editContent.scope, c.get('authScopes') ?? new Set());
      const readonly = !canWrite || decisions.edit !== 'allow' || (await checkEditorCap(crowi, pageId)).readonly;
      const { token, expiresAt } = wsTokenUtil.signWsToken({ userId, pageId, readonly, epoch: facts.epoch, av: probe.av, cred: credentialRefOf(c) });
      return c.json({ wsToken: token, pageId, expiresAt: expiresAt.toISOString(), readonly }, 200);
    } catch (err) {
      debug('wsToken signing failed:', (err as Error).message);
      return c.json(INTERNAL_ERROR_BODY, 500);
    }
  });
};
