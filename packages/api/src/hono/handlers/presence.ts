/**
 * RFC-0006 Phase 4 Batch 5 — `presence` resource Hono port.
 *
 * Replaces `packages/api/src/routes/ts-rest/presence.ts`. Two endpoints:
 *
 *   GET /pages/:id/presence-token — RFC-0005 viewer presence wsToken
 *   GET /pages/:id/likers         — RFC-0005 Phase 3 liker list
 *
 * Auth shared with `page` / `page-preview` / `pageCollab`: the
 * `revision` handler installs `createJwtAuth(crowi)` broadly on
 * `/pages/*` (see `packages/api/src/hono/handlers/revision.ts`); this
 * handler relies on register order (`revision -> page -> page-preview ->
 * pageCollab -> presence -> notification` in `buildHonoApp`) and does
 * NOT re-install jwtAuth — Hono does not dedupe middleware references.
 *
 * Behaviour parity (wire-format / authorisation), both endpoints:
 *
 *  - 401 if no Authorization header (`createJwtAuth`).
 *  - 400 INVALID_PAGE_ID for non-hex `:id`.
 *  - 404 PAGE_NOT_FOUND for missing-or-not-granted (existence leak
 *    guard collapses both — same as collab / page resources).
 *  - 500 INTERNAL_ERROR on signing / DB exception.
 *
 * Unlike `pageCollab`, there is no draft-author gate: presence is
 * read-only viewer tracking, so any user with read grant can appear in
 * the viewer list. A non-author already gets the 404 from
 * `loadGrantedPage` when the page is private.
 */
import { getLikersRoute, getPresenceTokenRoute, PAGE_OPERATION_REQUIREMENTS } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import Debug from 'debug';

import type Crowi from 'src/crowi';
import type { GetLikers } from 'src/service/page-relations-read';
import { createPresenceTokenUtil } from 'src/util/presence-token';
import { isValidObjectId, loadGrantedPage } from 'src/util/ts-rest-helpers';
import { credentialRefOf } from 'src/util/ws-credential';

import type { CrowiHonoBindings } from '../app';
import { applyScope } from '../middleware/require-scope';

import { INTERNAL_ERROR_BODY, INVALID_PAGE_ID_BODY, PAGE_NOT_FOUND_BODY } from './_helpers/errors';
import { handleLikers } from './page-relations-read';

const debug = Debug('crowi:hono:handlers:presence');

export const registerPresenceRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi, reads: Readonly<{ getLikers: GetLikers }>) => {
  const Page = crowi.model('Page');

  // Resolve / sign helper once per server (closure-captures the secret).
  // Same construction-time-capture caveat as `pageCollab`: tests pin
  // `WS_TOKEN_SECRET` before importing `src/test/setup`.
  const presenceTokenUtil = createPresenceTokenUtil();
  applyScope(app, getPresenceTokenRoute, PAGE_OPERATION_REQUIREMENTS.readContent.scope);
  applyScope(app, getLikersRoute, PAGE_OPERATION_REQUIREMENTS.readContent.scope);

  return (
    app
      // --------------------------------------------------------------
      // GET /pages/:id/presence-token
      // --------------------------------------------------------------
      .openapi(getPresenceTokenRoute, async (c) => {
        const user = c.get('user');
        const { id: pageId } = c.req.valid('param');

        debug('getPresenceToken called', { pageId, userId: user._id.toString() });

        if (!isValidObjectId(pageId)) {
          return c.json(INVALID_PAGE_ID_BODY, 400);
        }

        const loaded = await loadGrantedPage(Page, pageId, user);
        if ('error' in loaded) {
          return c.json(PAGE_NOT_FOUND_BODY, 404);
        }

        try {
          const userId = user._id.toString();
          const { token, expiresAt } = presenceTokenUtil.signPresenceToken({ userId, pageId, cred: credentialRefOf(c) });

          return c.json(
            {
              token,
              pageId,
              selfUserId: userId,
              expiresAt: expiresAt.toISOString(),
            },
            200,
          );
        } catch (err) {
          debug('presence token signing failed:', (err as Error).message);
          return c.json(INTERNAL_ERROR_BODY, 500);
        }
      })
      // --------------------------------------------------------------
      // GET /pages/:id/likers — liked-by list (RFC-0005 Phase 3). Ordering, the `likedAt`
      // fallback and `limit` semantics live in the likers service.
      // --------------------------------------------------------------
      .openapi(getLikersRoute, async (c) => {
        const user = c.get('user');
        const { id: pageId } = c.req.valid('param');
        const { limit } = c.req.valid('query');

        debug('getLikers called', { pageId, limit, userId: user._id.toString() });

        try {
          const result = await handleLikers({ pageId, actorId: user._id.toString(), limit }, reads.getLikers);
          if (result.status === 400) return c.json(result.body, 400);
          if (result.status === 404) return c.json(result.body, 404);
          return c.json(result.body, 200);
        } catch (err) {
          debug('getLikers failed:', (err as Error).message);
          return c.json(INTERNAL_ERROR_BODY, 500);
        }
      })
  );
};
