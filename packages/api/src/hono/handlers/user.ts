/**
 * RFC-0006 Phase 4 Batch 2 — `user` resource Hono port.
 *
 * Replaces `packages/api/src/routes/ts-rest/user.ts`. Four endpoints,
 * all behind `createJwtAuth(crowi)` applied broadly to `/user/*`:
 *
 *   GET /user/:username             — profile + recent activity
 *   GET /user/:username/bookmarks   — paginated bookmarks
 *   GET /user/:username/pages       — paginated created (creator-rooted) pages
 *   GET /user/:username/subpages    — paginated /user/:username/* pages (path-rooted)
 *
 * Wire-format parity is preserved. The legacy handlers checked `req.user`
 * manually and returned `AUTHENTICATION_REQUIRED`; the middleware does
 * that uniformly now so the per-handler guard goes away. The 404 envelope
 * (`USER_NOT_FOUND`) covers "no document" and non-viewable accounts
 * (deleted / invited / registered). Active *and* suspended users are shown:
 * a suspended author is gone, but the pages they wrote stay browseable under
 * /user/<username>/..., so hiding only the profile is a broken link, not
 * privacy.
 *
 * The `pages` (creator-rooted) and `subpages` (path-rooted) endpoints are
 * deliberately different sets: `pages` is "pages this user wrote" (any
 * path); `subpages` is "pages that live under /user/<username>/" (any
 * creator). Both respect the same `visiblePageStatusOr` + grant policy —
 * see `findSubpagesByUserNamespace` (`src/models/page.ts`) for the
 * subpages-specific query.
 */
import { getUserBookmarksRoute, getUserPageRoute, getUserPagesRoute, getUserSubpagesRoute } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import Debug from 'debug';

import type Crowi from 'src/crowi';
import type { BookmarkDocument } from 'src/models/bookmark';
import type { GetUserPage } from 'src/service/user-page';
import type { UserPageListServices } from 'src/service/user-page-list';
import { isViewableUserStatus } from 'src/service/user-profile-status';
import { pagerByTotal } from 'src/util/pagination';

import type { CrowiHonoBindings } from '../app';
import { createJwtAuth } from '../middleware/auth';
import { applyScope } from '../middleware/require-scope';

import { bookmarksToResponseList } from './_helpers/bookmark-response';
import { INTERNAL_ERROR_BODY } from './_helpers/errors';
import { handleUserPage } from './user-page';
import { handleUserPageList, USER_NOT_FOUND_BODY } from './user-page-list';

const debug = Debug('crowi:hono:handlers:user');

export const registerUserRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(
  app: E,
  crowi: Crowi,
  services: UserPageListServices & Readonly<{ getUserPage: GetUserPage }>,
) => {
  const User = crowi.model('User');
  const Bookmark = crowi.model('Bookmark');

  // Every `/user/*` endpoint requires auth. Apply the middleware
  // broadly so each route below sees `c.get('user')` populated. The
  // member directory (the sibling plural `/users`) registers its own auth in
  // `member-list-route.ts`.
  app.use('/user/*', createJwtAuth(crowi));

  // RFC-0010 — the four routes that
  // return page rows require BOTH `profile:read` (resolving `{username}` is a
  // profile-namespace lookup) and `pages:read` (the payload lists page
  // resources). Two `applyScope` calls on the SAME route register two
  // independent `requireScope` middlewares on the same method+routing-path;
  // Hono runs them in registration order via `next()`, so either guard failing
  // short-circuits — the stack is AND, not OR. This relies on `applyScope`
  // registering on `route.getRoutingPath()` (not the OpenAPI `{username}`
  // form) so it actually matches the real request path.
  applyScope(app, getUserPageRoute, 'profile:read');
  applyScope(app, getUserPageRoute, 'pages:read');
  applyScope(app, getUserBookmarksRoute, 'profile:read');
  applyScope(app, getUserBookmarksRoute, 'pages:read');
  applyScope(app, getUserPagesRoute, 'profile:read');
  applyScope(app, getUserPagesRoute, 'pages:read');
  applyScope(app, getUserSubpagesRoute, 'profile:read');
  applyScope(app, getUserSubpagesRoute, 'pages:read');

  return app
    .openapi(getUserPageRoute, async (c) => {
      const currentUser = c.get('user');
      const { username } = c.req.valid('param');

      debug('getUserPage called with:', { username, currentUserId: currentUser._id });

      try {
        const result = await handleUserPage({ username, actorId: currentUser._id.toHexString() }, services.getUserPage);
        return result.status === 200 ? c.json(result.body, 200) : c.json(result.body, 404);
      } catch (err) {
        const error = err as Error;
        debug('Error fetching user page:', error.message, error.stack);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(getUserBookmarksRoute, async (c) => {
      const currentUser = c.get('user');
      const { username } = c.req.valid('param');
      const { limit, offset } = c.req.valid('query');

      debug('getUserBookmarks called with:', { username, limit, offset, currentUserId: currentUser._id });

      try {
        const targetUser = await User.findUserByUsername(username);
        if (!targetUser || !isViewableUserStatus(targetUser.status)) {
          return c.json(USER_NOT_FOUND_BODY, 404);
        }

        const bookmarkResult = await Bookmark.findByUserId(targetUser._id, { limit, offset }, currentUser);
        const bookmarks = (bookmarkResult.data as BookmarkDocument[]).filter((bookmark) => bookmark.page);
        const total = bookmarkResult.meta.total;

        return c.json(
          {
            bookmarks: await bookmarksToResponseList(crowi, bookmarks, currentUser),
            pager: pagerByTotal({ offset, limit, total }),
            total,
          },
          200,
        );
      } catch (err) {
        const error = err as Error;
        debug('Error fetching user bookmarks:', error.message, error.stack);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(getUserPagesRoute, async (c) => {
      const currentUser = c.get('user');
      const { username } = c.req.valid('param');
      const { limit, offset } = c.req.valid('query');

      debug('getUserPages called with:', { username, limit, offset, currentUserId: currentUser._id });

      try {
        const result = await handleUserPageList({ actorId: currentUser._id.toString(), username, limit, offset }, services.listUserPages);
        return result.status === 200 ? c.json(result.body, 200) : c.json(result.body, 404);
      } catch (err) {
        const error = err as Error;
        debug('Error fetching user pages:', error.message, error.stack);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(getUserSubpagesRoute, async (c) => {
      const currentUser = c.get('user');
      const { username } = c.req.valid('param');
      const { limit, offset } = c.req.valid('query');

      debug('getUserSubpages called with:', { username, limit, offset, currentUserId: currentUser._id });

      try {
        const result = await handleUserPageList({ actorId: currentUser._id.toString(), username, limit, offset }, services.listUserSubpages);
        return result.status === 200 ? c.json(result.body, 200) : c.json(result.body, 404);
      } catch (err) {
        const error = err as Error;
        debug('Error fetching user subpages:', error.message, error.stack);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    });
};
