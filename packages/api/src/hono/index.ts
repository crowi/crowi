/**
 * RFC-0006 Phase 3+ — Hono application bootstrap.
 *
 * `buildHonoApp(crowi)` returns the runtime `OpenAPIHono` chain that
 * serves `/api/*` requests. Each migrated resource adds its handlers
 * by calling `registerXRoutes(...)` against the running chain.
 *
 * **Client type placement**: the typed client's public type
 * (`CrowiApiClient`, built by `createClient(...)`) lives entirely in
 * `@crowi/api-contract/client` (option 2 — see the file header there);
 * `@crowi/api` does not re-export it. The contract package builds a
 * no-op Hono chain over the same `createRoute(...)` definitions that
 * the real handlers below consume, so the inferred type matches the
 * runtime shape without `@crowi/api` having to be built before
 * `@crowi/api-contract`.
 */
import { randomUUID } from 'node:crypto';
import type { Context, Next } from 'hono';
import { requestId } from 'hono/request-id';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { attachMcp } from '../mcp/attach';
import { createDispatchAuthMiddleware } from '../mcp/dispatch';
import { createPluginContext } from '../plugin/plugin-context';
import { makePluginRouterScope } from '../plugin/registries';
import { createMongooseActivityRepository } from '../repository/mongoose/activity-repository';
import { createMongooseBacklinkRepository } from '../repository/mongoose/backlink-repository';
import { createMongooseBookmarkRepository } from '../repository/mongoose/bookmark-repository';
import { createMongooseCommentEffects } from '../adapters/mongoose/comment-effects';
import { createMongooseCommentRepository, toCommentRow } from '../repository/mongoose/comment-repository';
import { createMongooseFeedRepository } from '../repository/mongoose/feed-repository';
import { createMongooseLikeRepository } from '../repository/mongoose/like-repository';
import { createMongooseMemberListRepository } from '../repository/mongoose/member-list-repository';
import { createMongoosePageRepository } from '../repository/mongoose/page-repository';
import { createMongooseRevisionRepository } from '../repository/mongoose/revision-repository';
import { createMongooseSeenRepository } from '../repository/mongoose/seen-repository';
import { createMongooseUserRepository } from '../repository/mongoose/user-repository';
import { createMongooseWatcherRepository } from '../repository/mongoose/watcher-repository';
import { createAuthTestResultStoreGetter } from '../service/auth-test-sign-in-store';
import { createBacklinkListService } from '../service/backlink-list';
import { createBookmarkListServices } from '../service/bookmark-list';
import { createCreatorPageListService } from '../service/creator-page-list';
import { createPageAutocompleteService } from '../service/page-autocomplete';
import { createPageChildrenService } from '../service/page-children';
import { createFederatedHandoffStore } from '../service/federated-handoff';
import { createFeedServices } from '../service/feed';
import { createFeedChangeSignal } from '../service/feed-change-signal';
import { createFeedNotificationServices } from '../service/feed-notification';
import { createFeedDeliveryServices } from '../service/feed-delivery';
import { isPageReadableByEveryone } from '../plugin/plugin-context';
import { createMongooseFeedDeliveryRepository } from '../repository/mongoose/feed-delivery-repository';
import { createMongooseFeedNotificationPrefRepository } from '../repository/mongoose/feed-notification-pref-repository';
import { createMongooseFeedNotificationRepository } from '../repository/mongoose/feed-notification-repository';
import { createPageReadServices } from '../service/page-read';
import { createMongoosePageReadRepository } from '../repository/mongoose/page-read-repository';
import { registerPageReadRoutes } from './handlers/page-read';
import { createMemberListService } from '../service/member-list';
import { requireRevisionReaderSnapshot } from '../service/page-access/revision-reachability';
import { createPageCommentsService } from '../service/page-comments-read';
import { createLikersService, createSeenUsersLister, createSeenUsersService, createWatchStatusService } from '../service/page-relations-read';
import { createPathListService } from '../service/page-list';
import { createPageChangeViewService } from '../service/page-change-view';
import { createPageViewService, type RecordRecentlyViewedPage } from '../service/page-view';
import { createRevisionDetailService, createRevisionsByIdsService } from '../service/revision-detail';
import { createRevisionListService } from '../service/revision-list';
import { createUserPageService } from '../service/user-page';
import { createUserPageListServices } from '../service/user-page-list';
import type { ComputeRevisionRenderArtifacts } from '../service/revision-render-artifacts';
import { createAuthRegistrationTerminal } from '../services/auth-registration';
import { computeRevisionRenderArtifactsAsync, resolvePendingRenderNodes } from '../util/page-response';
import { resolveRedisKeyspaceIfEnabled } from '../util/redis-keyspace';
import { createHonoApp, createJwtAuth } from './app';
import { registerAccessTokenRoutes } from './handlers/access-token';
import { registerActivationRoutes } from './handlers/activation';
import { registerBatchMoveRoutes } from './handlers/batch-move';
import { registerBatchMoveReverseRoute } from './handlers/batch-move-reverse';
import { createAdminAuthorizationDispatcher } from '../service/page-access/admin-operations';
import { registerAdminAccessRoutes } from './handlers/admin/access';
import { registerAdminAppRoutes } from './handlers/admin/app';
import { registerAdminAiIntegrationsRoutes } from './handlers/admin/ai-integrations';
import { registerAdminArtifactRoutes } from './handlers/admin/artifact';
import { registerAdminAuthRoutes } from './handlers/admin/auth';
import { registerAdminAuthProvidersRoutes } from './handlers/admin/auth-providers';
import { registerAdminAuthTestSignInRoutes } from './handlers/admin/auth-test-sign-in';
import { registerAdminFeedDeletionRoutes } from './handlers/admin/feed-deletion';
import { registerAdminMailRoutes } from './handlers/admin/mail';
import { registerPageDeletionRoutes } from './handlers/admin/page-deletion';
import { registerAdminPasswordSignInRoutes } from './handlers/admin/password-sign-in';
import { registerAdminPluginsRoutes } from './handlers/admin/plugins';
import { registerAccessChangeApprovalRoutes } from './handlers/access-change-approval';
import { registerAccessChangePlanRoutes } from './handlers/access-change-plans';
import { registerAccessChangeRestoreRoutes } from './handlers/access-change-restore';
import { registerAccessRoleRoutes } from './handlers/access-roles';
import { registerAdminRolesRoutes } from './handlers/admin/roles';
import { registerAdminSearchRoutes } from './handlers/admin/search';
import { registerAdminSearchMissRoutes } from './handlers/admin/search-misses';
import { registerAdminSecurityRoutes } from './handlers/admin/security';
import { registerAdminWikiGuidelinesRoutes } from './handlers/admin/wiki-guidelines';
import { registerAdminStorageRoutes } from './handlers/admin/storage';
import { registerAdminUsersRoutes } from './handlers/admin/users';
import { registerAdminCryptoRoutes } from './handlers/admin-crypto';
import { registerAppRoutes } from './handlers/app';
import { registerArtifactRoutes } from './handlers/artifact';
import { registerEmbeddedArtifactRoutes } from './handlers/artifact-embedded';
import { registerArtifactStreamRoutes } from './handlers/artifact-stream';
import { registerAttachmentRoutes } from './handlers/attachment';
import { registerAttachmentStreamRoutes } from './handlers/attachment-stream';
import { registerAttachmentUploadUrlRoutes } from './handlers/attachment-upload-url';
import { registerAutocompleteRoutes } from './handlers/autocomplete';
import { registerBacklinkRoutes } from './handlers/backlink';
import { registerWikiGuidelinesRoutes } from './handlers/wiki-guidelines';
import { registerBookmarkRoutes } from './handlers/bookmark';
import { registerCommentRoutes } from './handlers/comment';
import { registerDraftRoutes } from './handlers/draft';
import { registerEmailChangeRoutes } from './handlers/email-change';
import { registerFederatedAuthRoutes } from './handlers/federated-auth';
import { registerFederatedRegistrationRoutes } from './handlers/federated-registration';
import { registerFeedRoutes } from './handlers/feed';
import { registerFeedNotificationRoutes } from './handlers/feed-notification';
import { registerFeedSlackRoutes } from './handlers/feed-slack';
import { registerHealthRoutes } from './handlers/health';
import { registerInstallerRoutes } from './handlers/installer';
import { registerInviteAcceptRoutes } from './handlers/invite-accept';
import { registerMeRoutes } from './handlers/me';
import { registerMeTwoFactorRoutes } from './handlers/me-two-factor';
import { registerMePasskeyRoutes } from './handlers/me-passkeys';
import { registerMemberListRoutes } from './handlers/member-list-route';
import { registerNotificationRoutes } from './handlers/notification';
import { registerOAuthRoutes } from './handlers/oauth';
import { registerOAuthSessionRoutes } from './handlers/oauth-session';
import { registerMcpConnectionRoutes } from './handlers/mcp-connection';
import { registerPageRoutes } from './handlers/page';
import { registerPageAccessRoutes } from './handlers/page-access';
import { registerPageCollabRoutes } from './handlers/page-collab';
import { registerPageHistoryRoutes } from './handlers/page-history';
import { registerPagePreviewRoutes } from './handlers/page-preview';
import { registerPageSectionRoutes } from './handlers/page-section';
import { registerPasswordResetRoutes } from './handlers/password-reset';
import { registerPresenceRoutes } from './handlers/presence';
import { registerRevisionRoutes } from './handlers/revision';
import { registerSearchRoutes } from './handlers/search';
import { registerSelfAccessRoutes } from './handlers/self-access';
import { registerTokenAuthRoutes } from './handlers/token-auth';
import { registerTwoFactorRoutes } from './handlers/two-factor';
import { registerPasskeyAuthRoutes } from './handlers/passkeys';
import { registerUserRoutes } from './handlers/user';
import { createAstNegotiation } from './middleware/ast-negotiation';
import { installBodyLimits } from './middleware/body-limit';
import { createCors } from './middleware/cors';
import { createRequestScope, REQUEST_ID_HEADER } from './middleware/request-scope';
import { createSecurityHeaders } from './middleware/security-headers';
import { createFeedRoleReader } from '../adapters/mongoose/feed-role-reader';
import { createFeedSearchViewer, createPageListAccessAuthorizer, createPageListReadAuthorizer } from '../adapters/mongoose/page-list-read-authorizer';
import { createBookmarkCandidateReadAuthorizer } from '../adapters/mongoose/page-candidate-read-authorizer';
import { createPageReadAuthorizer } from '../adapters/mongoose/page-read-authorizer';
import { createPageCommentAuthorizer, createPageCommentDeleteAuthorizer } from '../adapters/mongoose/page-comment-authorizer';
import { createPageLikeEffects } from '../adapters/mongoose/page-like-effects';
import { createPageLikeService } from 'src/service/page-like';
import { createPageCommentDeleteService, createPageCommentWriteService } from 'src/service/page-comment-write';
import { autoWatchPage } from 'src/util/auto-watch';
import { createPageSeenWriteService } from 'src/service/page-seen-write';
import { createWatchStatusWriteService } from 'src/service/page-watch-write';
import { createPageChangeViewAuthorizer } from '../adapters/mongoose/page-change-view-authorizer';
import { createPageRevisionReadAuthorizer } from '../adapters/mongoose/revision-list-authorizer';

export type { CrowiHonoBindings } from './app';
export { createHonoApp, createJwtAdminRequired, createJwtAuth, defaultHook, honoOnError } from './app';

/**
 * RFC-0013 Phase 0 — call every loaded plugin's `registerRoutes(scope,
 * ctx)` with a per-plugin scope bound to `app`. The scope mounts each
 * route at `/plugins/<name>/<path>`; non-`public` routes get a per-path
 * `createJwtAuth` install (see `makePluginRouterScope`).
 *
 * This runs from `buildHonoApp` rather than `PluginManager.activate`
 * because the Hono app does not exist at boot-time activation. If the
 * PluginManager has not bootstrapped (e.g. a unit harness that builds the
 * app without `crowi.init()`), there are simply no plugins to mount.
 *
 * Each plugin's `registerRoutes` call is isolated in its own try/catch —
 * same policy as `PluginManager`'s `activate()`/`reconfigure()`/`deactivate()`
 * isolation (feature-plugin-registration-isolation): one plugin's mount-time
 * throw must not prevent other plugins' routes, or the rest of `buildHonoApp`,
 * from being registered. This is a distinct failure mode from an `activate()`
 * failure — the plugin already activated successfully (its driver
 * registrations are live), only its HTTP routes fail to mount — so it is
 * *not* recorded in `PluginManager.getFailedPlugins()` and stays in
 * `getLoadedPlugins()`.
 *
 * feature-renderer-plugin-boundary Phase 1 — this loop is also where a
 * plugin's staged `addStylesheet(...)` paths (registered earlier,
 * during `registerRenderer` at `PluginManager.activate()` time) get
 * published to the public `rendererStylesheets` manifest: a successful
 * `registerRoutes` commits that SAME plugin's pending stylesheets
 * (`RendererRegistryImpl.commitStylesheets`), a throw drops them
 * wholesale (`dropPendingStylesheets`). A plugin with no `registerRoutes`
 * at all never reaches either call (the `continue` above), so its
 * pending stylesheets are never published — the manifest never
 * advertises a path with no mounted route to serve it.
 */
const mountPluginRoutes = (app: ReturnType<typeof createHonoApp>, crowi: Crowi): void => {
  const manager = crowi.pluginManager;
  if (!manager) return;
  const rendererRegistry = crowi.renderer?.registry;
  for (const plugin of manager.getLoadedPlugins()) {
    if (!plugin.registerRoutes) continue;
    try {
      const scope = makePluginRouterScope(app, crowi, plugin.name);
      const ctx = createPluginContext(plugin, crowi, manager);
      plugin.registerRoutes(scope, ctx);
      rendererRegistry?.commitStylesheets(plugin.name);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[crowi:plugin:${plugin.name}] registerRoutes failed; this plugin's HTTP routes are not mounted: ${message}`);
      rendererRegistry?.dropPendingStylesheets(plugin.name);
    }
  }
};

/**
 * Build the Hono application chain.
 *
 * Each `registerXRoutes(...)` adds its routes to the same app and returns it.
 * The types of the routes are not accumulated here (see `CrowiRouteApp` in
 * `./app`); the contract's `CrowiApiClient` carries them.
 *
 * Order doesn't affect routing (Hono dispatches by `method + path`) but
 * we keep it aligned with the contract stub chain in
 * `packages/api-contract/src/client.ts` so the two are easy to eyeball
 * for drift.
 */
export const buildHonoApp = (crowi: Crowi) => {
  const base = createHonoApp();
  // Registered before any middleware so probes answer without request-ID / request-log / CORS work on every poll.
  registerHealthRoutes(base, crowi);
  // RFC-0025 §9 Phase 2 — canonical request ID + request-scope ALS.
  // Installed FIRST, outermost of every other app-wide middleware: every
  // module-logger record produced downstream (security headers, CORS,
  // AST negotiation, plugin/route/MCP dispatch, `honoOnError`) must fall
  // inside the same `AsyncLocalStorage.run()` continuation to carry this
  // request's canonical ID. Hono's own `requestId()` validates/preserves
  // an inbound `X-Request-Id` or generates one; `createRequestScope()`
  // reads that value into the ALS scope and owns the response-start /
  // error diagnostics (`hono/middleware/request-scope.ts`).
  base.use('*', requestId({ headerName: REQUEST_ID_HEADER, limitLength: 128 }));
  base.use('*', createRequestScope());
  // RFC-0006 Phase 6 Sub-batch D — Hono is the sole HTTP host, so
  // this CORS apply is the only CORS layer in the process. The Express
  // bridge that previously also ran `cors()` is gone.
  //
  // `app.use('*', ...)` mutates the underlying Hono instance — it
  // doesn't extend the typed openapi chain — so we install before
  // any `register*Routes(...)` calls.
  // Registered BEFORE CORS on purpose: Hono's cors middleware answers an
  // OPTIONS preflight by returning its own 204 without calling `next()`, so a
  // security-header middleware installed after it would never run for
  // preflights. Outside-in, this one still sets its header on the way back out.
  base.use('*', createSecurityHeaders());
  base.use('*', createCors(crowi));
  // MCP tool dispatch hands its already-authenticated caller to `createJwtAuth`
  // through this; it must run before any route auth (plugin routes included), and
  // before the body limit, which replaces the `Request` the caller is keyed by.
  base.use('*', createDispatchAuthMiddleware());
  // After CORS so a split-origin web app can read the 413, and before every route that reads a body.
  installBodyLimits(base);
  // RFC-0023 §9 — read `X-Crowi-Ast-Version` once, app-wide, into a
  // typed context variable. Installed right after CORS (not on a path
  // prefix) so the 4 `renderedAst` emitting handlers all see it without
  // any double-install-on-the-same-prefix hazard.
  base.use('*', createAstNegotiation());
  // RFC-0013 Phase 0 — mount plugin-contributed HTTP routes. Each loaded
  // plugin's `registerRoutes(scope, ctx)` is called here (NOT at boot-time
  // activation, where the Hono app does not exist yet) with a per-plugin
  // scope that side-effect-mutates `base`'s underlying instance at
  // `/plugins/<name>/<path>`. Routes are plain Hono routes — they do not
  // extend the typed openapi chain (same pattern as `attachMcp`), so the
  // call is for its side effect and the chain continues from `base`.
  // Mounted near the public-route group: plugin webhooks (e.g. Slack
  // events) are `public` and authenticate themselves out-of-band.
  mountPluginRoutes(base, crowi);
  const withApp = registerAppRoutes(base, crowi);
  const withInstaller = registerInstallerRoutes(withApp, crowi);
  const withTokenAuth = registerTokenAuthRoutes(withInstaller, crowi);
  const withTwoFactor = registerTwoFactorRoutes(withTokenAuth, crowi);
  const withPasskeys = registerPasskeyAuthRoutes(withTwoFactor, crowi);
  // RFC-0014 phase 1/2 — the handoff-code store MUST be a single shared
  // instance across BOTH route families below: the in-memory fallback
  // backend (no REDIS_URL) holds its record `Map` in-process, so two
  // independently-constructed instances would be invisible to each other
  // — a code phase 2's registration submit issues would never be found by
  // phase 1's `/auth/handoff` redemption endpoint. The Redis-backed
  // instance has no such constraint (Redis itself is the shared state),
  // but constructing once here keeps both backends' wiring identical.
  const federatedHandoffStore = createFederatedHandoffStore({ redisClient: crowi.redis, keyspace: resolveRedisKeyspaceIfEnabled(crowi) });
  // One getter for the callback that writes a test sign-in result and the admin route that reads it, for
  // the same reason as the handoff store above.
  const getAuthTestResultStore = createAuthTestResultStoreGetter(crowi);
  // RFC-0014 phase 1 — federated (OAuth2/OIDC) sign-in flow skeleton.
  // Registered right after tokenAuth to mirror the contract client chain
  // (`packages/api-contract/src/client.ts`). Phase 2's registration
  // terminal replaces Phase 1's always-decline default so an unknown
  // federated identity reaches the registration screen instead of a
  // `registration_unavailable` login error.
  const withFederatedAuth = registerFederatedAuthRoutes(withPasskeys, crowi, {
    terminal: createAuthRegistrationTerminal(crowi),
    handoffStore: federatedHandoffStore,
    getAuthTestResultStore,
  });
  // RFC-0014 phase 2 — federated registration screen + JIT provisioning.
  // Public (the grant token is the credential) — mounted right after the
  // federated-auth route family it completes. Shares `federatedHandoffStore`
  // with Phase 1 (see the comment above) so an Open-mode registration's
  // issued code is redeemable at the SAME `/auth/handoff` endpoint.
  const withFederatedRegistration = registerFederatedRegistrationRoutes(withFederatedAuth, crowi, federatedHandoffStore);
  // Public invite-acceptance (token is the credential) — register before
  // the auth-gated me/user routes.
  const withInviteAccept = registerInviteAcceptRoutes(withFederatedRegistration, crowi);
  // Public self-service password reset (token is the credential).
  const withPasswordReset = registerPasswordResetRoutes(withInviteAccept, crowi);
  // Public account activation (email confirmation; token is the credential).
  const withActivation = registerActivationRoutes(withPasswordReset, crowi);
  // Public email-change confirmation (token is the credential).
  const withEmailChange = registerEmailChangeRoutes(withActivation, crowi);
  const withMe = registerMeRoutes(withEmailChange, crowi);
  // RFC-0010 Phase 2 — PAT management (`/me/access-tokens`). MUST follow
  // `registerMeRoutes`: it rides that handler's broad `/me/*` jwtAuth
  // apply rather than installing its own (avoids a second User.findById).
  const withAccessToken = registerAccessTokenRoutes(withMe, crowi);
  // Self-service OAuth session (refresh-token rotation-chain tip) list/revoke
  // (`/me/oauth-sessions`). Also rides `registerMeRoutes`'s broad `/me/*`
  // jwtAuth apply, so it registers right after `registerAccessTokenRoutes`
  // for the same reason.
  const withOAuthSession = registerOAuthSessionRoutes(withAccessToken, crowi);
  // Self-service two-factor settings (`/me/two-factor*`), also on the `/me/*` jwtAuth apply.
  const withMeTwoFactor = registerMeTwoFactorRoutes(withOAuthSession, crowi);
  // `/me/mcp-connection`, on the same `/me/*` jwtAuth apply.
  const withMcpConnection = registerMcpConnectionRoutes(withMeTwoFactor, crowi);
  // RFC-0010 Phase 3/4 — OAuth authorization-server endpoints. `/oauth/token`,
  // `/oauth/revoke`, `/.well-known/oauth-authorization-server`,
  // `/oauth/device/authorize` and `GET /oauth/device` are public;
  // `/oauth/authorize/context`, `/oauth/authorize`, `/oauth/authorize/deny` and `/oauth/device/verify` install their own per-path
  // `createJwtAuth` (no prefix overlap with any other handler's broad apply,
  // so they are self-contained).
  const withMePasskeys = registerMePasskeyRoutes(withMcpConnection, crowi);
  const withOAuth = registerOAuthRoutes(withMePasskeys, crowi);
  // The repositories below are built once, before the first register call that takes them, and shared by the user page
  // lists and the page relation reads.
  const userRepository = createMongooseUserRepository(crowi.model('User'));
  const likeRepository = createMongooseLikeRepository(crowi.model('Like'));
  const seenRepository = createMongooseSeenRepository(crowi.model('Seen'));
  const watcherRepository = createMongooseWatcherRepository(crowi.model('Watcher'));
  const activityRepository = createMongooseActivityRepository(crowi.model('Activity'));
  const pageRepository = createMongoosePageRepository(crowi.model('Page'), crowi);
  const pageReadRepository = createMongoosePageReadRepository(crowi.model('PageRead'), crowi.model('PageReadBaseline'));
  const pageListReadAuthorizer = createPageListReadAuthorizer(crowi);
  const commentRepository = createMongooseCommentRepository(crowi.model('Comment'));
  const bookmarkRepository = createMongooseBookmarkRepository(crowi.model('Bookmark'));
  const bookmarkAuthorizer = createBookmarkCandidateReadAuthorizer(crowi, bookmarkRepository.candidateStorage);
  const bookmarkListServices = createBookmarkListServices({
    users: userRepository,
    bookmarks: bookmarkRepository,
    bookmarkAuthorizer,
    likes: likeRepository,
    seen: seenRepository,
  });
  const userPageListServices = createUserPageListServices({
    users: userRepository,
    authorizer: pageListReadAuthorizer,
    pages: pageRepository,
    likes: likeRepository,
    seen: seenRepository,
  });
  const getUserPage = createUserPageService({
    users: userRepository,
    authorizer: pageListReadAuthorizer,
    pages: pageRepository,
    bookmarks: bookmarkRepository,
    bookmarkAuthorizer,
    likes: likeRepository,
    comments: commentRepository,
    seen: seenRepository,
  });
  const withUser = registerUserRoutes(withOAuth, crowi, { ...userPageListServices, getUserPage, listUserBookmarks: bookmarkListServices.listUserBookmarks });
  const listMembers = createMemberListService({ members: createMongooseMemberListRepository(crowi.model('User')) });
  const withMemberList = registerMemberListRoutes(withUser, crowi, listMembers);
  const withBookmark = registerBookmarkRoutes(withMemberList, crowi, bookmarkListServices.listMyBookmarks);
  const pageReadAuthorizers = createPageReadAuthorizer(crowi, pageRepository.viewStorage, pageRepository.mutationStorage);
  const pageReadAuthorizer = pageReadAuthorizers.authorizeRelated;
  const revisionModel = crowi.model('Revision');
  const backlinkRepository = createMongooseBacklinkRepository(crowi.model('Backlink'), crowi.model('Page'), revisionModel, crowi.model('User'));
  const listBacklinks = createBacklinkListService({ authorizer: pageReadAuthorizer, listAuthorizer: pageListReadAuthorizer, backlinks: backlinkRepository });
  const withBacklink = registerBacklinkRoutes(withBookmark, crowi, listBacklinks);
  const withWikiGuidelines = registerWikiGuidelinesRoutes(withBacklink, crowi);
  // The reads below are built once, before the first register call that takes them (comment registers ahead of
  // page and presence).
  const listSeenUsers = createSeenUsersLister({ users: userRepository });
  const pageRelationReads = {
    getSeenUsers: createSeenUsersService({ authorizer: pageReadAuthorizer, seen: seenRepository, listSeenUsers }),
    getWatchStatus: createWatchStatusService({ authorizer: pageReadAuthorizer, watchers: watcherRepository }),
    getLikers: createLikersService({
      authorizer: pageReadAuthorizer,
      likes: likeRepository,
      activities: activityRepository,
      users: userRepository,
    }),
    listPageComments: createPageCommentsService({ authorizer: pageReadAuthorizer, comments: commentRepository }),
  };
  const commentEffects = createMongooseCommentEffects(crowi, commentRepository.commentStorage, activityRepository.activityStorage);
  const addPageComment = createPageCommentWriteService({
    authorizer: createPageCommentAuthorizer(crowi),
    pages: pageRepository,
    comments: commentRepository,
    activities: activityRepository,
    effects: commentEffects,
    autoWatch: (pageId, actorId) => autoWatchPage(crowi.model('Watcher'), new Types.ObjectId(actorId), new Types.ObjectId(pageId)),
  });
  const deletePageComment = createPageCommentDeleteService({
    authorizer: createPageCommentDeleteAuthorizer(crowi),
    comments: commentRepository,
    activities: activityRepository,
    effects: commentEffects,
  });
  const withComment = registerCommentRoutes(
    withWikiGuidelines,
    crowi,
    { listPageComments: pageRelationReads.listPageComments, toCommentRow },
    { addPageComment, deletePageComment },
  );
  // Revision MUST register before page / page-preview / pageCollab /
  // presence: it owns the `app.use('/pages/*', createJwtAuth(crowi))`
  // broad apply, and the downstream `/pages/*` handlers rely on that
  // already-installed middleware (Hono does not dedupe middleware by
  // reference — re-installing would cost a second JWT verify +
  // User.findById per request).
  const revisionRepository = createMongooseRevisionRepository(revisionModel, () => requireRevisionReaderSnapshot(crowi));
  const pageRevisionReadAuthorizer = createPageRevisionReadAuthorizer(crowi);
  const computeRenderArtifacts: ComputeRevisionRenderArtifacts = ({ storedMeta, storedAst, body, actor, storedRendererVersion, pageId }) =>
    computeRevisionRenderArtifactsAsync(crowi, storedMeta, storedAst, body, actor, storedRendererVersion, pageId);
  const withRevision = registerRevisionRoutes(withComment, crowi, {
    listRevisions: createRevisionListService({ authorizer: pageRevisionReadAuthorizer, revisions: revisionRepository }),
    getRevision: createRevisionDetailService({ authorizer: pageRevisionReadAuthorizer, revisions: revisionRepository, computeRenderArtifacts }),
    getRevisionsByIds: createRevisionsByIdsService({ authorizer: pageRevisionReadAuthorizer, revisions: revisionRepository }),
    getPageChangeView: createPageChangeViewService({
      authorizer: createPageChangeViewAuthorizer(crowi),
      revisions: revisionRepository,
      computeRenderArtifacts,
      resolvePendingRenderNodes: (storedAst, actor, pageId) => resolvePendingRenderNodes(crowi, storedAst, actor, pageId),
    }),
  });
  // RFC-0021 Phase 3 — registered between revision and page so it reuses the
  // `/pages/*` auth apply revision installs, and so its `{pageId}/history` path
  // is matched before the bare `/pages` CRUD routes.
  const withPageHistory = registerPageHistoryRoutes(withRevision, crowi);
  const getPageView = createPageViewService({
    authorizer: pageReadAuthorizers.authorizeView,
    pages: pageRepository,
    readCallerAccess: pageReadAuthorizers.readCallerAccess,
    likes: likeRepository,
    seen: seenRepository,
    computeRenderArtifacts,
  });
  // The recently-viewed list is a Redis sorted set; a missing Redis makes `add` a no-op.
  const recordRecentlyViewedPage: RecordRecentlyViewedPage = async (actorId, pageId) => {
    await crowi.lru.add(actorId, pageId);
  };
  const pageListAccessAuthorizer = createPageListAccessAuthorizer(crowi, pageRepository.listStorage);
  const listPagesByPath = createPathListService({
    authorizer: pageListReadAuthorizer,
    access: pageListAccessAuthorizer,
    pages: pageRepository,
    likes: likeRepository,
    seen: seenRepository,
    computeRenderArtifacts,
    backlinks: backlinkRepository,
  });
  const listPagesByCreator = createCreatorPageListService({
    users: userRepository,
    authorizer: pageListReadAuthorizer,
    pages: pageRepository,
    access: pageListAccessAuthorizer,
    likes: likeRepository,
    seen: seenRepository,
  });
  const listPageChildren = createPageChildrenService({
    authorizer: pageListReadAuthorizer,
    pages: pageRepository,
    users: userRepository,
    access: pageListAccessAuthorizer,
  });
  const autocompletePages = createPageAutocompleteService({ authorizer: pageListReadAuthorizer, pages: pageRepository });
  const writes = {
    setPageLike: createPageLikeService({
      authorizer: pageReadAuthorizers.authorizeMutation,
      pages: pageRepository,
      likes: likeRepository,
      seen: seenRepository,
      activities: activityRepository,
      ...createPageLikeEffects(crowi, activityRepository.activityStorage),
    }),
    setWatchStatus: createWatchStatusWriteService({ authorizer: pageReadAuthorizer, watchers: watcherRepository }),
    markPageSeen: createPageSeenWriteService({ authorizer: pageReadAuthorizer, pages: pageRepository, seen: seenRepository, listSeenUsers }),
  };
  const withPage = registerPageRoutes(
    withPageHistory,
    crowi,
    {
      ...pageRelationReads,
      getPageView,
      recordRecentlyViewedPage,
      listPagesByPath,
      listPagesByCreator,
      listPageChildren,
    },
    writes,
  );
  const withPageRead = registerPageReadRoutes(
    withPage,
    crowi,
    createPageReadServices({ authorizer: pageListReadAuthorizer, pages: pageRepository, reads: pageReadRepository }),
  );
  // A Page's access policy rides on the same `/pages/*` JWT apply.
  const withPageAccess = registerPageAccessRoutes(withPageRead, crowi);
  const withBatchMove = registerBatchMoveRoutes(withPageAccess, crowi);
  const withBatchMoveReverse = registerBatchMoveReverseRoute(withBatchMove, crowi);
  const withPagePreview = registerPagePreviewRoutes(withBatchMoveReverse, crowi);
  // `/pages/section` is one fixed segment, so no `/pages/{id}` route can shadow it.
  const withPageSection = registerPageSectionRoutes(withPagePreview, crowi);
  // pageCollab (RFC-0003 wsToken) + presence (RFC-0005 token + likers)
  // both attach `/pages/{id}/<suffix>` endpoints under the shared
  // jwtAuth apply. presence depends on the same prefix as pageCollab
  // so we keep them grouped; their relative order is irrelevant to
  // routing (Hono dispatches by method+path) but mirrors the spec
  // chain in `packages/api-contract/src/client.ts`.
  const withPageCollab = registerPageCollabRoutes(withPageSection, crowi);
  const withPresence = registerPresenceRoutes(withPageCollab, crowi, { getLikers: pageRelationReads.getLikers });
  // Batch 6 — draft / autocomplete / attachment (RFC-0004). draft +
  // `/pages/autocomplete` ride on the revision-owned `/pages/*` jwtAuth
  // apply (same dedupe-avoidance rationale as page / page-preview /
  // pageCollab / presence). autocomplete installs jwtAuth on the
  // singleton `/users/autocomplete` literal itself; attachment installs
  // `createAttachmentAuth` + rate-limit on `/attachments/*`
  // (feature-auth-cookie-fallback-scope — header-only except GET/HEAD on
  // the by-id / original / by-key delivery routes, see
  // `middleware/auth.ts`'s doc comment). Rate limiting wraps the two
  // autocomplete endpoints (60/min) and `uploadAttachment` (20/min).
  const withDraft = registerDraftRoutes(withPresence, crowi);
  const withAutocomplete = registerAutocompleteRoutes(withDraft, crowi, autocompletePages);
  const withAttachment = registerAttachmentRoutes(withAutocomplete, crowi);
  // Signed-URL upload: begin (`/pages/:pageId/attachment-uploads`) rides on
  // the revision-owned `/pages/*` jwtAuth apply; the PUT
  // (`/attachment-uploads/:token`) is authorized by its token alone.
  const withAttachmentUpload = registerAttachmentUploadUrlRoutes(withAttachment, crowi);
  // RFC-0006 Phase 6 Sub-batch D — raw streaming attachment routes
  // (`GET /attachments/by-key/:key`, `GET /attachments/:id`). Hono
  // native via `Readable.toWeb`, no Express bridge. Registers
  // alongside the JSON attachment routes; the literal `:id{24-hex}`
  // pattern keeps them disjoint from `/attachments/upload` /
  // `/attachments/:id/meta`. Mutates the underlying instance
  // (returns `app` unchanged-as-type). Installs NO auth of its own —
  // it relies entirely on `registerAttachmentRoutes`'s broad
  // `/attachments/*` `createAttachmentAuth` apply above, which MUST stay
  // registered first (feature-auth-cookie-fallback-scope: a second
  // `createAttachmentAuth` install on a literal path here would run
  // credential resolution twice per request — see the doc comment in
  // `attachment-stream.ts`).
  registerAttachmentStreamRoutes(withAttachment, crowi);
  // Artifact routes must register after registerRevisionRoutes
  // to inherit the /pages/* JWT middleware.
  const withArtifact = registerArtifactRoutes(withAttachmentUpload, crowi);
  registerArtifactStreamRoutes(withArtifact, crowi);
  const withEmbeddedArtifact = registerEmbeddedArtifactRoutes(withArtifact, crowi);
  // Batch 7 — search. Singleton literal path `/search` (OUTSIDE the
  // revision-owned `/pages/*` apply). The handler installs jwtAuth on
  // the literal path itself, same single-route install pattern as
  // `/users/autocomplete`. No rate limit.
  const withSearch = registerSearchRoutes(withEmbeddedArtifact, crowi);
  // RFC-0027 — customized feeds. Shares the Page repository instance: caller access finds each row's evidence in it.
  const feedRepository = createMongooseFeedRepository(crowi.model('Feed'));
  const feedNotificationRepository = createMongooseFeedNotificationRepository(crowi.model('FeedNotification'));
  const feedServices = createFeedServices({
    feeds: feedRepository,
    feedNotifications: feedNotificationRepository,
    pages: pageRepository,
    users: userRepository,
    authorizer: pageListReadAuthorizer,
    access: pageListAccessAuthorizer,
    reads: pageReadRepository,
    revisions: revisionRepository,
    relations: { likes: likeRepository, seen: seenRepository },
    roleReader: createFeedRoleReader(crowi),
    search: { getDriver: () => crowi.getSearcher(), resolveViewer: createFeedSearchViewer() },
    signal: createFeedChangeSignal(crowi),
  });
  const feedDeliveryShared = {
    feeds: feedRepository,
    settings: feedNotificationRepository,
    users: userRepository,
    revisions: revisionRepository,
    readUserLang: async (userId: string): Promise<string | null> =>
      (await crowi.model('User').findById(userId).select('lang').lean<{ lang?: string | null }>().exec())?.lang ?? null,
    evaluate: feedServices.evaluateFeedForDelivery,
    isReadableByEveryone: (pageId: string) => isPageReadableByEveryone(crowi, pageId),
    getSlackDriver: () => crowi.pluginRegistries?.feedDigest?.get('slack') ?? null,
    getSlackChannelDirectory: () => crowi.pluginRegistries?.feedChannel?.get('slack') ?? null,
    roleReader: createFeedRoleReader(crowi),
    baseUrl: () => crowi.getBaseUrl(),
  };
  const feedDeliveryRepository = createMongooseFeedDeliveryRepository(crowi.model('FeedDelivery'));
  const feedNotificationPrefRepository = createMongooseFeedNotificationPrefRepository(crowi.model('FeedNotificationPref'));
  const feedNotificationServices = createFeedNotificationServices({
    ...feedDeliveryShared,
    prefs: feedNotificationPrefRepository,
    deliveries: feedDeliveryRepository,
  });
  crowi.feedDeliveryServices = createFeedDeliveryServices({
    ...feedDeliveryShared,
    deliveries: feedDeliveryRepository,
    prefs: feedNotificationPrefRepository,
    notifications: {
      createFeedDigest: async ({ userId, ...input }) => String((await crowi.model('Notification').createFeedDigest({ ...input, user: userId }))._id),
      removeFeedDigest: ({ id, userId }) => crowi.model('Notification').removeFeedDigest({ id, user: userId }),
      createFeedPaused: async ({ userId, ...input }) => {
        await crowi.model('Notification').createFeedPaused({ ...input, user: userId });
      },
    },
    now: () => new Date(),
    leaseOwner: randomUUID(),
  });
  const withFeedRoutes = registerFeedRoutes(withSearch, crowi, feedServices, feedNotificationServices);
  const withFeedNotification = registerFeedNotificationRoutes(withFeedRoutes, feedNotificationServices);
  const withFeed = registerFeedSlackRoutes(withFeedNotification, crowi, { feedServices });
  // Batch 8 — adminCrypto. Two literal paths under `/admin/crypto/*`,
  // admin-only (first time `createJwtAdminRequired` lands on Hono).
  const withAdminCrypto = registerAdminCryptoRoutes(withFeed, crowi);
  const withPageDeletion = registerPageDeletionRoutes(withAdminCrypto, crowi);
  const withAdminFeedDeletion = registerAdminFeedDeletionRoutes(withPageDeletion, crowi, feedServices, feedNotificationServices);
  // Batch 9 — the 8 admin sub-contracts (app / auth / security / mail /
  // storage / search / users / plugins). Each handler installs
  // `createJwtAdminRequired(crowi)` broadly on its `/admin/<sub>/*`
  // prefix + the bare `/admin/<sub>` path. No prefix overlap between
  // sub-contracts (every one owns a distinct second-segment literal),
  // so the broad apply pattern is safe.
  const withAdminApp = registerAdminAppRoutes(withAdminFeedDeletion, crowi);
  const withAdminAuth = registerAdminAuthRoutes(withAdminApp, crowi);
  const withAdminPasswordSignIn = registerAdminPasswordSignInRoutes(withAdminAuth, crowi);
  const withAdminAuthProviders = registerAdminAuthProvidersRoutes(withAdminPasswordSignIn, crowi);
  const withAdminAuthTestSignIn = registerAdminAuthTestSignInRoutes(withAdminAuthProviders, crowi, { getAuthTestResultStore });
  const withAdminSecurity = registerAdminSecurityRoutes(withAdminAuthTestSignIn, crowi);
  const withAdminWikiGuidelines = registerAdminWikiGuidelinesRoutes(withAdminSecurity, crowi);
  const withAdminAiIntegrations = registerAdminAiIntegrationsRoutes(withAdminWikiGuidelines, crowi);
  const withAdminMail = registerAdminMailRoutes(withAdminAiIntegrations, crowi);
  const withAdminStorage = registerAdminStorageRoutes(withAdminMail, crowi);
  const withAdminSearch = registerAdminSearchRoutes(withAdminStorage, crowi);
  const withAdminSearchMisses = registerAdminSearchMissRoutes(withAdminSearch, crowi);
  const withAdminUsers = registerAdminUsersRoutes(withAdminSearchMisses, crowi);
  const withAdminPlugins = registerAdminPluginsRoutes(withAdminUsers, crowi);
  const withAdminArtifact = registerAdminArtifactRoutes(withAdminPlugins, crowi);
  // RFC-0026 — Role and access administration. One dispatcher serves both, so a mutation begun on one
  // and the sweep run from the other resume operations with the same resumers and ports.
  const adminAuthorizationDispatcher = createAdminAuthorizationDispatcher(crowi);
  const withAdminRoles = registerAdminRolesRoutes(withAdminArtifact, crowi, adminAuthorizationDispatcher);
  const withAdminAccess = registerAdminAccessRoutes(withAdminRoles, crowi, adminAuthorizationDispatcher);
  // Read-only Role routes for an admin's token (`roles:read`); the raw admin routes above stay Web-session-only.
  const withAccessRolesOnly = registerAccessRoleRoutes(withAdminAccess, crowi);
  // The caller's own access overview (`pages:read`); the Role routes above are for an admin.
  const withAccessRoles = registerSelfAccessRoutes(withAccessRolesOnly, crowi);
  // Permission-change plans. Auth is installed on both the bare path and `/*` (a `/*` apply alone does not match
  // `POST /access-change-plans`), once, ahead of the routes' own body limit.
  withAccessRoles.use('/access-change-plans', createJwtAuth(crowi));
  withAccessRoles.use('/access-change-plans/*', createJwtAuth(crowi));
  const withAccessChangePlans = registerAccessChangePlanRoutes(withAccessRoles, crowi);
  // The Web approval of those plans shares their auth and body limit and runs on the same dispatcher as the admin routes.
  const withAccessChangeApproval = registerAccessChangeApprovalRoutes(withAccessChangePlans, crowi, adminAuthorizationDispatcher);
  const withAccessChangeRestore = registerAccessChangeRestoreRoutes(withAccessChangeApproval, crowi);
  const withNotification = registerNotificationRoutes(withAccessChangeRestore, crowi, feedDeliveryShared.roleReader);

  // RFC-0011 — built-in MCP server. `/mcp` is a normal Hono route (not a
  // WS upgrade), so it is attached here alongside the other handler
  // registration rather than in the post-`buildServer` WS-attach phase.
  // It mounts `app.all('/mcp', …)` under `createMcpAuth(crowi)`
  // (feature-auth-cookie-fallback-scope — no cookie, no web-session Bearer;
  // see `mcp/auth.ts`) + a per-user rate limit; each tool dispatches
  // in-process to the existing scoped routes (`honoApp.request`). `/mcp` is
  // JSON-RPC, not a REST contract, so it is intentionally NOT added to the
  // OpenAPI document.
  // `attachMcp` mutates the underlying Hono instance (it does not extend
  // the typed openapi chain), so it is called for its side-effect.
  attachMcp(withNotification, crowi);

  // RFC-0006 Phase 6 — expose the runtime OpenAPI 3.1 document at
  // `/api/openapi.json` and the Scalar API Reference UI at
  // `/api/docs`. The doc is built from the handlers actually
  // registered above (vs. the bare scaffold in
  // `packages/api-contract/scripts/generate-openapi.ts` which emits the
  // commit-tracked artefact), so admins always see the live shape.
  //
  // `.doc31` / `.get` register these routes on the same Hono instance, so
  // their return values are not needed.
  //
  // Scalar (`@scalar/hono-api-reference`) is ESM-only with a `.js`
  // extension, which Jest's CJS runtime cannot statically parse. We
  // dynamic-import it from a lazy wrapper middleware so test files
  // that boot the api process don't trip a transform error. The
  // handler is registered eagerly; the import only runs on the first
  // `GET /api/docs` request.
  withNotification.doc31('/openapi.json', {
    openapi: '3.1.0',
    info: {
      title: 'Crowi API',
      description: 'API for Crowi - Markdown-based Wiki Application',
      version: '2.0.0',
    },
  });

  // Scalar's middleware is typed for a bare `Env`; our bindings carry
  // `Variables: { user: UserDocument }`. The two are compatible at
  // runtime (the handler ignores `c.var.user`), so we cast the import
  // result to a binding-agnostic shape to keep the chain clean.
  type LooseMiddleware = (c: Context, next: Next) => Promise<Response | void>;
  let scalarHandler: LooseMiddleware | null = null;
  withNotification.get('/docs', async (c, next) => {
    if (scalarHandler == null) {
      const { Scalar } = await import('@scalar/hono-api-reference');
      scalarHandler = Scalar({ url: '/api/openapi.json' }) as unknown as LooseMiddleware;
    }
    return scalarHandler(c as Context, next);
  });

  return withNotification;
};
